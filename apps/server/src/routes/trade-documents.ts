/**
 * 贸易单证确定性 API —— 逐行对齐旧系统 routes/quotations.js 中的单证端点。
 *
 * 单证是报价版本配套快照：内容经服务端必填校验后按 sha256 key 幂等写入；
 * 存储层同 key 重放返回原记录，不提供修改接口（版本不可变）。
 */
import { zipSync } from 'fflate';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { renderTradeDocumentPdf } from '@firefly/domain';
import { withLiveSellerName } from '../lib/seller-name.js';
import { getCompanyBank, renderBankText } from '../lib/company-bank.js';
import type { QuoteVersion, Repository } from '../db/types.js';
import { authenticate, requireRole } from '../auth/index.js';
import { listTradeOrders, orderDocumentReferences } from './trade-orders.js';

export type TradeDocumentRoutesContext = {
  repository: Repository;
};

const quoteParams = z.object({ companyId: z.string().uuid(), id: z.string().uuid() });
const docPdfParams = z.object({ companyId: z.string().uuid(), id: z.string().uuid(), docId: z.string().uuid() });
const text = z.string().trim().max(4000).default('');
export const tradeDocumentInputSchema = z.object({
  type: z.enum(['QUOTATION', 'PI', 'INVOICE', 'PACKING', 'CONTRACT']),
  orderRef: text,
  shipmentRef: text,
  orderId: z.string().uuid().optional(),
  packages: text,
  grossKg: text,
  netKg: text,
  marks: text,
  terms: text,
  bank: text,
});
const documentBodySchema = tradeDocumentInputSchema;

/** 单证准备段——解析、校验、订单引用归集与收款账户注入的纯化提取。
 * 审批预演与正式执行共用同一准备逻辑：批准前呈现的就是执行时校验的结果（反漂移）。 */
export async function prepareTradeDocumentData(
  repository: Repository,
  principal: Parameters<Repository['getCompany']>[0],
  companyId: string,
  quoteId: string,
  rawBody: unknown,
) {
  const quote = await requireQuote(repository, principal, companyId, quoteId);
  const data = documentBodySchema.parse(rawBody);
  const service = (quote['input'] as { term?: string })?.term === 'SERVICE';
  if (service && data.type === 'PACKING') throw new AppError(422, 'SERVICE_NO_PACKING', '服务交付无需装箱单，请选择其他单证');
  if (!data.orderId && data.orderRef && ['INVOICE', 'PACKING'].includes(data.type)) {
    const order = (await listTradeOrders(repository, principal, companyId)).find(
      (o) => o.orderRef.normalize('NFKC').toLowerCase() === data.orderRef.normalize('NFKC').toLowerCase(),
    );
    if (order) data.orderId = order.id;
  }
  if (data.orderId)
    Object.assign(data, await orderDocumentReferences(repository, principal, companyId, quote, data.orderId, data.shipmentRef));
  if (['INVOICE', 'PACKING', 'CONTRACT'].includes(data.type) && !data.orderRef)
    throw new AppError(422, 'ORDER_REQUIRED', '请先填写真实订单或双方确认记录');
  if (['INVOICE', 'PACKING'].includes(data.type) && !data.shipmentRef)
    throw new AppError(422, 'SHIPMENT_REQUIRED', service ? '请填写服务交付依据' : '请填写本批出运依据');
  if (
    data.type === 'PACKING' &&
    (!data.marks ||
      !/^\d+$/.test(data.packages) ||
      Number(data.packages) < 1 ||
      !Number.isFinite(Number(data.netKg)) ||
      Number(data.netKg) <= 0 ||
      !Number.isFinite(Number(data.grossKg)) ||
      Number(data.grossKg) < Number(data.netKg))
  ) {
    throw new AppError(422, 'PACKING_REQUIRED', '请填写实际件数、唛头和正确的净重与毛重');
  }
  if (data.type === 'CONTRACT' && !data.terms) throw new AppError(422, 'TERMS_REQUIRED', '请填写双方已确认的合同条款依据');
  // PI/INVOICE 是收款票据：银行信息缺省时先注入企业收款账户档案；
  // 档案亦缺则硬拦截——缺收款账户的单证对客户是不可付款的废件，宁可不出单也不放行走账风险。
  if (['PI', 'INVOICE'].includes(data.type) && !data.bank) {
    const companyBank = await getCompanyBank(repository, principal, companyId);
    if (companyBank) data.bank = renderBankText(companyBank);
  }
  if (['PI', 'INVOICE'].includes(data.type) && !data.bank)
    throw new AppError(
      422,
      'BANK_REQUIRED',
      '形式发票/商业发票是向客户收款的依据，必须填写完整收款银行账户信息（受益人名称、开户行、SWIFT/BIC、账号）。请直接吩咐「登记企业收款账户」补录后再生成本单。',
    );
  const key = createHash('sha256')
    .update(JSON.stringify([quote.id, data]))
    .digest('hex');
  return { quote, data, key };
}

export async function createTradeDocumentForQuote(
  repository: Repository,
  principal: Parameters<Repository['getCompany']>[0],
  companyId: string,
  quoteId: string,
  rawBody: unknown,
) {
  const { quote, data, key } = await prepareTradeDocumentData(repository, principal, companyId, quoteId, rawBody);
  const quoteInput = quote['input'] as { simulation?: unknown } | undefined;
  return repository.atomic(principal, 'document:' + key, async () => {
    const document = await repository.createTradeDocument(principal, companyId, {
      ...data,
      key,
      versionId: quote.id,
      revision: quote.revision,
      status: 'DRAFT',
      simulation: Boolean(quoteInput?.simulation),
    });
    await repository.appendAudit(principal, {
      action: 'trade_document.saved',
      entityType: 'trade_document',
      entityId: document.id,
      after: { versionId: quote.id, type: data.type, shipment: data.shipmentRef },
    });
    return { document, quote };
  });
}

function quoteNotFound(): AppError {
  return new AppError(404, 'QUOTE_NOT_FOUND', '未找到可访问的报价版本');
}

async function requireQuote(
  repository: Repository,
  principal: Parameters<Repository['getCompany']>[0],
  companyId: string,
  quoteId: string,
): Promise<QuoteVersion> {
  const company = await repository.getCompany(principal, companyId);
  if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '未找到可访问的企业');
  const quote = (await repository.listQuoteVersions(principal.tenantId, companyId)).find((item) => item.id === quoteId);
  if (!quote) throw quoteNotFound();
  // 历史手填演练报价可能未标记，导出时补齐展示标识，不改写不可变快照。
  const input = quote['input'] as Record<string, unknown> | undefined;
  let projected = quote;
  if (typeof input?.['customerId'] === 'string' && !input['simulation']) {
    const customer = await repository.getCustomer(principal, input['customerId']);
    if (customer?.companyId === companyId && (customer.profile?.['sourceType'] === 'EXERCISE' || customer.domain?.endsWith('.invalid')))
      projected = { ...quote, input: { ...input, simulation: true } };
  }
  // 注册事实读时投射：外文注册名在册即以现值覆盖快照署名（更正链生效到既有版本链）。
  return withLiveSellerName(projected, company);
}

export async function registerTradeDocumentRoutes(app: FastifyInstance, context: TradeDocumentRoutesContext): Promise<void> {
  const repository = context.repository;
  const base = '/api/v1/companies/:companyId/quotations/:id/documents';
  const write = requireRole('OWNER', 'ADMIN', 'OPERATOR');

  app.get(base, { preHandler: authenticate }, async (request) => {
    const params = quoteParams.parse(request.params);
    const version = await requireQuote(repository, request.user, params.companyId, params.id);
    return { items: await repository.listTradeDocuments(request.user, params.companyId, version.id) };
  });

  app.get(`${base}/:docId/pdf`, { preHandler: authenticate }, async (request, reply) => {
    const params = docPdfParams.parse(request.params);
    const version = await requireQuote(repository, request.user, params.companyId, params.id);
    const docs = await repository.listTradeDocuments(request.user, params.companyId, version.id);
    const doc = docs.find((item) => item.id === params.docId);
    if (!doc) throw new AppError(404, 'TRADE_DOCUMENT_NOT_FOUND', '未找到对应的贸易单证');
    const pdfBytes = await renderTradeDocumentPdf({
      document: doc as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['document'],
      version: version as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['version'],
    });
    const safeType = String(doc.type || 'DOCUMENT').replace(/[^A-Z0-9_-]/gi, '');
    const filename = `${safeType}-V${version.revision}-${doc.id.slice(0, 8)}.pdf`;
    reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `attachment; filename="${filename}"`)
      .header('cache-control', 'private, no-store');
    return reply.send(Buffer.from(pdfBytes));
  });

  // 附件预览：不落单证记录。已签发同类单证则渲染其真身（与发送件同一份内容），
  // 否则按不可变版本现场渲染——内容完全由版本派生，仅单证日期取当下。
  app.get(`${base}/preview`, { preHandler: authenticate }, async (request, reply) => {
    const params = quoteParams.parse(request.params);
    const query = z.object({ type: z.enum(['QUOTATION', 'PI']).default('QUOTATION') }).parse(request.query ?? {});
    const version = await requireQuote(repository, request.user, params.companyId, params.id);
    const docs = await repository.listTradeDocuments(request.user, params.companyId, version.id);
    const existing = docs
      .filter((d) => String(d.type) === query.type)
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
    const doc = existing ?? { id: 'preview', type: query.type, createdAt: new Date().toISOString() };
    const pdfBytes = await renderTradeDocumentPdf({
      document: doc as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['document'],
      version: version as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['version'],
    });
    reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `inline; filename="${query.type}-V${version.revision}-preview.pdf"`)
      .header('cache-control', 'private, no-store');
    return reply.send(Buffer.from(pdfBytes));
  });

  app.post(base + '/bundle', { preHandler: authenticate }, async (request, reply) => {
    const { companyId, id } = quoteParams.parse(request.params);
    const version = await requireQuote(repository, request.user, companyId, id);
    const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(25) }).parse(request.body);
    const docs = await repository.listTradeDocuments(request.user, companyId, id);
    const picked = docs.filter((d) => ids.includes(d.id));
    if (picked.length !== new Set(ids).size)
      throw new AppError(404, 'TRADE_DOCUMENT_NOT_FOUND', '部分单证不属于当前报价版本，请重新选择。');
    const files: Record<string, Uint8Array> = {};
    for (const doc of picked) {
      const type = String(doc.type).replace(/[^A-Z_]/g, '');
      files[type + '-V' + version.revision + '-' + doc.id + '.pdf'] = await renderTradeDocumentPdf({
        document: doc as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['document'],
        version: version as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['version'],
      });
    }
    const archive = zipSync(files, { level: 0 });
    await repository.appendAudit(request.user, {
      action: 'trade_document.bundle_exported',
      entityType: 'quotation',
      entityId: id,
      after: { companyId, ids: [...new Set(ids)] },
    });
    return reply
      .header('content-type', 'application/zip')
      .header('cache-control', 'private, no-store')
      .header('content-disposition', 'attachment; filename="documents-V' + version.revision + '.zip"')
      .send(Buffer.from(archive));
  });
  app.post(base, { preHandler: write }, async (request) => {
    const params = quoteParams.parse(request.params);
    const { document } = await createTradeDocumentForQuote(repository, request.user, params.companyId, params.id, request.body);
    return { document };
  });
}
