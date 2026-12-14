/**
 * 贸易单证确定性 API —— 逐行对齐旧系统 routes/quotations.js 中的单证端点。
 *
 * 单证是报价版本配套快照：内容经服务端必填校验后按 sha256 key 幂等写入；
 * 存储层同 key 重放返回原记录，不提供修改接口（版本不可变）。
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { renderTradeDocumentPdf } from '@firefly/domain';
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

export async function createTradeDocumentForQuote(
  repository: Repository,
  principal: Parameters<Repository['getCompany']>[0],
  companyId: string,
  quoteId: string,
  rawBody: unknown,
) {
  const quote = await requireQuote(repository, principal, companyId, quoteId);
  const data = documentBodySchema.parse(rawBody);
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
  if (['INVOICE', 'PACKING'].includes(data.type) && !data.shipmentRef) throw new AppError(422, 'SHIPMENT_REQUIRED', '请填写本批出运依据');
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
  const key = createHash('sha256')
    .update(JSON.stringify([quote.id, data]))
    .digest('hex');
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
  return quote;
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

  app.post(base, { preHandler: write }, async (request) => {
    const params = quoteParams.parse(request.params);
    const { document } = await createTradeDocumentForQuote(repository, request.user, params.companyId, params.id, request.body);
    return { document };
  });
}
