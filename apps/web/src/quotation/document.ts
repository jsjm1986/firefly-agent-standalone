/**
 * 贸易单证 HTML 生成 —— 逐句移植旧系统 firefly-webapp TradePage 的 exportDoc。
 *
 * 单证正文是面向海外买家的英文文档；数据全部来自服务端不可变版本快照与
 * 服务端已校验的单证记录，前端只做排版，不补充任何金额计算。
 */
import { asString, isRecord, pick } from '../utils/parse';
import { DOC_TYPE_EN, TERM_META, type QuoteInput, type QuoteVersionSnapshot, type TradeDocument } from './types';

const esc = (value: unknown): string =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

function docDate(input: string | undefined): string {
  if (!input) return '';
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return input;
  return date.toISOString().slice(0, 10);
}

/** 生成单证 HTML（完整文档，供预览 iframe 与下载）。 */
export function buildDocumentHtml(doc: TradeDocument, version: QuoteVersionSnapshot): string {
  const type = doc.type;
  const q: QuoteInput = version.input;
  const items = doc.items ?? (Array.isArray(version.result?.items) ? version.result.items : []);
  const packing = type === 'PACKING';
  const sellerName = isRecord(version.seller) ? asString(pick(version.seller, 'name')) : '';
  const customerName = isRecord(version.customer) ? asString(pick(version.customer, 'name')) : '';

  const list = (name: string, val: unknown): string => (val ? `<p><b>${esc(name)}</b>　${esc(val)}</p>` : '');
  const rows = items
    .map(
      (item) =>
        `<tr><td>${esc(item.description)}</td><td>${esc(item.quantity)} ${esc(item.unit)}</td>${
          packing ? '' : `<td>${esc(item.unitPrice ?? '')}</td><td>${esc(item.amount ?? '')}</td>`
        }</tr>`,
    )
    .join('');
  const table = `<table><tr><th>Goods</th><th>Quantity / unit</th>${packing ? '' : '<th>Unit price</th><th>Amount</th>'}</tr>${rows}</table>`;

  const placeKey = TERM_META[q.term]?.place ?? 'origin';
  const namedPlace = asString((q.route as unknown as Record<string, unknown>)[placeKey]);

  return [
    '<!doctype html><meta charset="utf-8">',
    `<title>${esc(DOC_TYPE_EN[type] ?? type)}</title>`,
    '<style>body{font:16px/1.6 system-ui,sans-serif;max-width:840px;margin:60px auto;padding:20px;color:#1d1e22}h1{color:#2f3e8f}td,th{padding:9px;text-align:left;border-bottom:1px solid #ddd}table{width:100%}</style>',
    `<small>${q.simulation ? 'EXERCISE · ' : ''}DRAFT</small>`,
    `<h1>${esc(DOC_TYPE_EN[type] ?? type)}</h1>`,
    list('Document', doc.id),
    list('Quote version', `V${version.revision}`),
    list('Date', docDate(doc.createdAt)),
    list('Seller', sellerName),
    list('Buyer', customerName),
    list('Order reference', doc.orderRef),
    list(q.term === 'SERVICE' ? 'Delivery' : 'Shipment', doc.shipmentRef),
    table,
    packing
      ? list('Packages', doc.packages) + list('Shipping marks', doc.marks) + list('Net / gross kg', `${doc.netKg} / ${doc.grossKg}`)
      : list('Total', `${q.currency} ${asString(doc.shipmentTotal ?? version.result?.computedTotal)}`),
    q.term === 'SERVICE' ? list('Service Delivery', namedPlace) : list('Incoterms® 2020', `${q.term} ${namedPlace}`),
    type === 'QUOTATION' ? list('Valid until', q.validUntil) : '',
    !packing ? list('Payment terms', q.conditions?.payment) + list('Lead time', q.conditions?.leadTime) : '',
    type === 'PI' ? list('Payment instructions', doc.bank) : '',
    type === 'CONTRACT' ? list('Agreed terms', doc.terms) : '',
  ].join('');
}

/** 触发浏览器下载单证 HTML 文件。文件名中文 + 版本号 + 单证短 id（对齐旧系统）。 */
export function downloadDocumentHtml(doc: TradeDocument, version: QuoteVersionSnapshot, typeZh: string): void {
  const html = buildDocumentHtml(doc, version);
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${typeZh}-V${version.revision}-${doc.id.slice(0, 8)}.html`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- 单证表单的服务端同构校验（契约 trade-documents.ts 422 规则） ----------
 * 前端先行校验以减少无谓往返；服务端错误仍以错误协议中文消息为准。 */

export interface DocumentFormData {
  type: TradeDocument['type'];
  orderRef: string;
  shipmentRef: string;
  packages: string;
  grossKg: string;
  netKg: string;
  marks: string;
  terms: string;
  bank: string;
}

export function emptyDocumentForm(): DocumentFormData {
  return { type: 'QUOTATION', orderRef: '', shipmentRef: '', packages: '', grossKg: '', netKg: '', marks: '', terms: '', bank: '' };
}

/** 返回首条校验错误消息（中文，与服务端文案一致），通过时返回空串。 */
export function validateDocumentForm(data: DocumentFormData): string {
  if (['INVOICE', 'PACKING', 'CONTRACT'].includes(data.type) && !data.orderRef.trim()) return '请先填写真实订单或双方确认记录';
  if (['INVOICE', 'PACKING'].includes(data.type) && !data.shipmentRef.trim()) return '请填写本批交付依据';
  if (
    data.type === 'PACKING' &&
    (!data.marks.trim() ||
      !/^\d+$/.test(data.packages.trim()) ||
      Number(data.packages) < 1 ||
      !Number.isFinite(Number(data.netKg)) ||
      Number(data.netKg) <= 0 ||
      !Number.isFinite(Number(data.grossKg)) ||
      Number(data.grossKg) < Number(data.netKg))
  ) {
    return '请填写实际件数、唛头和正确的净重与毛重';
  }
  if (data.type === 'CONTRACT' && !data.terms.trim()) return '请填写双方已确认的合同条款依据';
  return '';
}
