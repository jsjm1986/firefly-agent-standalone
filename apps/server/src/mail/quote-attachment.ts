/**
 * 报价单附件解析——邮件中心直发与草稿复核送发共享同一份逻辑。
 *
 * 纪律：
 * - 版本必须属于当前客户（跨客户错发在解析期即 404）；
 * - assertQuoteSendable 守卫演练单/过期单；
 * - 单证 find-or-create——已签发渲染既有，未签发按不可变版本落正式记录后渲染；
 * - PDF 服务端实时渲染，附件字节不可能被客户端篡改。
 */
import { renderTradeDocumentPdf } from '@firefly/domain';
import { withLiveSellerName } from '../lib/seller-name.js';
import type { Principal } from '@firefly/shared';
import { notFound } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { MailAttachment } from './smtp-imap.js';
import type { DraftQuoteAttachment } from '../db/types.js';
import { createTradeDocumentForQuote } from '../routes/trade-documents.js';
import { assertQuoteSendable } from '../routes/trade-orders.js';

export type ResolvedQuoteAttachment = {
  attachment: MailAttachment;
  quoteVersionId: string;
  terms: Record<string, unknown>;
};

export async function resolveQuoteAttachment(
  repository: Repository,
  principal: Principal,
  companyId: string,
  customerId: string,
  quoteAttachment: DraftQuoteAttachment,
): Promise<ResolvedQuoteAttachment> {
  const versions = await repository.listQuoteVersions(principal.tenantId, companyId);
  const rawVersion = versions.find((v) => v.id === quoteAttachment.quoteVersionId);
  if (!rawVersion || (rawVersion.input as Record<string, unknown> | undefined)?.['customerId'] !== customerId)
    throw notFound('当前客户的正式报价版本');
  // 发送即正式单证——注册事实读时投射与单证路由同源（外文注册名现值优先）。
  const company = await repository.getCompany(principal, companyId);
  const version = withLiveSellerName(rawVersion, company);
  const terms = version.input as Record<string, unknown>;
  await assertQuoteSendable(repository, principal, companyId, terms);
  const existingDocs = await repository.listTradeDocuments(principal, companyId, version.id);
  const desiredType: 'QUOTATION' | 'PI' =
    quoteAttachment.documentType ?? (existingDocs.some((d) => String(d.type) === 'PI') ? 'PI' : 'QUOTATION');
  let targetDoc = existingDocs
    .filter((d) => String(d.type) === desiredType)
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
  if (!targetDoc) {
    const created = await createTradeDocumentForQuote(repository, principal, companyId, version.id, { type: desiredType });
    targetDoc = created.document;
  }
  const pdfBytes = await renderTradeDocumentPdf({
    document: targetDoc as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['document'],
    version: version as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['version'],
  });
  return {
    attachment: {
      filename: `${desiredType}-V${version.revision}-${targetDoc.id.slice(0, 8)}.pdf`,
      contentType: 'application/pdf',
      content: Buffer.from(pdfBytes),
    },
    quoteVersionId: version.id,
    terms,
  };
}
