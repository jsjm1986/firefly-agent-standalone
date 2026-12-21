/**
 * 正式外贸单证 PDF 生成器（pdf-lib）。
 *
 * 面向海外买家的英文正式商务单证（Quotation / Proforma Invoice / Commercial Invoice /
 * Packing List / Sales Contract）。金额、单价、条款全部原样取自不可变报价版本与单证快照，
 * 本模块仅做确定性排版，不执行任何金额重算。
 */
import { tradeAmountInWords } from '@firefly/shared';
import fontkit from '@pdf-lib/fontkit';
import { createFont } from 'fonteditor-core';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { brotliDecompressSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

export type TradeDocumentPdfInput = {
  document: {
    id: string;
    type: string;
    createdAt?: string;
    orderRef?: string | null;
    shipmentRef?: string | null;
    shipmentTotal?: string | null;
    packages?: number | null;
    netKg?: string | null;
    grossKg?: string | null;
    marks?: string | null;
    bank?: string | null;
    terms?: string | null;
    items?: Array<{
      description?: string;
      quantity?: string | number;
      unit?: string;
      unitPrice?: string | number | null;
      amount?: string | number | null;
    }>;
  };
  version: {
    revision: number;
    seller?: { name?: string } | Record<string, unknown>;
    customer?: { name?: string } | Record<string, unknown>;
    input: {
      simulation?: boolean;
      currency?: string;
      term?: string;
      validUntil?: string;
      route?: Record<string, unknown>;
      conditions?: { payment?: string; leadTime?: string; exclusions?: string };
    };
    result?: {
      computedTotal?: string | null;
      items?: Array<{
        description?: string;
        quantity?: string | number;
        unit?: string;
        unitPrice?: string | number | null;
        amount?: string | number | null;
      }>;
    };
  };
};

const DOC_TITLES: Record<string, string> = {
  QUOTATION: 'COMMERCIAL QUOTATION',
  PI: 'PROFORMA INVOICE',
  INVOICE: 'COMMERCIAL INVOICE',
  PACKING: 'PACKING LIST',
  CONTRACT: 'SALES CONTRACT',
};

const TERM_PLACE_KEY: Record<string, string> = {
  EXW: 'origin',
  FCA: 'handover',
  FOB: 'loadingPort',
  CFR: 'destinationPort',
  CIF: 'destinationPort',
  CPT: 'destinationPlace',
  CIP: 'destinationPlace',
};

/**
 * 内嵌 Noto Sans SC（OFL 许可，字形子集化存储于 assets/fonts/*.ttf.br，运行时 brotli 解压）。
 * StandardFonts 仅支持 WinAnsi 字符集——中文公司名/品名会被静默吞掉，
 * 因此载荷含非 Latin-1 字符时切换内嵌字体渲染，保证正式单证内容零丢失。
 */
let cachedCjkFonts: { regular: Uint8Array; bold: Uint8Array } | null | undefined;

function loadCjkFontBytes(): { regular: Uint8Array; bold: Uint8Array } | null {
  if (cachedCjkFonts !== undefined) return cachedCjkFonts;
  try {
    const read = (name: string) => brotliDecompressSync(readFileSync(new URL(`../../assets/fonts/${name}`, import.meta.url)));
    cachedCjkFonts = { regular: read('NotoSansSC-Regular.ttf.br'), bold: read('NotoSansSC-Bold.ttf.br') };
  } catch {
    cachedCjkFonts = null;
  }
  return cachedCjkFonts;
}

function needsUnicode(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 255) return true;
  }
  return false;
}

/**
 * 用 fonteditor-core 把 9.9MB 的 Noto 字库按本文档实际用到的字符现场子集化（通常 20-60KB），
 * 再由 pdf-lib 原样嵌入。fontkit 自带的 subset:true 会随机丢字形（cmap 重建缺陷），不可使用。
 */
function subsetFontForDocument(ttf: Uint8Array, codepoints: number[]): Uint8Array {
  const ab = ttf.buffer.slice(ttf.byteOffset, ttf.byteOffset + ttf.byteLength) as ArrayBuffer;
  const font = createFont(ab, { type: 'ttf', subset: codepoints, compound2simple: true });
  const out = font.write({ type: 'ttf' }) as ArrayBuffer;
  return new Uint8Array(out);
}

/** 文档字符集：可打印 ASCII 全量（模板固定文案）+ 载荷中出现的全部字符（含 CJK）。 */
function documentCodepoints(payloadText: string): number[] {
  const codes = new Set<number>();
  for (let c = 32; c <= 126; c++) codes.add(c);
  for (let c = 160; c <= 255; c++) codes.add(c); // Latin-1 补充（模板固定符号如中点 ·、货币符号等）
  for (const ch of payloadText) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 32) codes.add(code);
  }
  return [...codes].sort((a, b) => a - b);
}

/**
 * unicode 模式内嵌字体可渲染全字符集，仅归一空白；
 * 降级模式（字体缺失时）维持旧行为：非 Latin-1 字符替换为空格避免编码异常。
 */
function safePdfText(raw: unknown, unicode = false): string {
  const s = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (unicode) return s.replace(/\s{2,}/g, ' ').trim();
  const ascii = s.replace(/®/g, '(R)').replace(/[—–]/g, '-').replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  let out = '';
  for (const ch of ascii) {
    const code = ch.codePointAt(0) ?? 32;
    if (code >= 32 && code <= 255) out += ch;
    else out += ' ';
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number, unicode = false): string[] {
  const clean = safePdfText(text, unicode);
  if (!clean) return [''];
  // 中文不以空格分词：unicode 模式下把 CJK 连续段拆成逐字符断行机会，避免整段溢出。
  const words: string[] = [];
  if (unicode) {
    for (const token of clean.split(' ')) {
      if (!token) continue;
      if (font.widthOfTextAtSize(token, size) <= maxWidth) {
        words.push(token);
        continue;
      }
      let piece = '';
      for (const ch of token) {
        if (piece && font.widthOfTextAtSize(piece + ch, size) > maxWidth) {
          words.push(piece);
          piece = ch;
        } else piece += ch;
      }
      if (piece) words.push(piece);
    }
  } else words.push(...clean.split(' ').filter(Boolean));
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export async function renderTradeDocumentPdf(payload: TradeDocumentPdfInput): Promise<Uint8Array> {
  const { document: doc, version } = payload;
  const pdf = await PDFDocument.create();
  // 载荷含非 Latin-1 字符（中文公司名/品名/港口等）时切换内嵌 CJK 字体；
  // 字体资源缺失时静默降级回 Helvetica+字符剥离，宁可难看不可崩溃。
  const unicode = needsUnicode(JSON.stringify(payload));
  let font: PDFFont;
  let bold: PDFFont;
  let unicodeActive = false;
  const cjkBytes = unicode ? loadCjkFontBytes() : null;
  if (unicode && cjkBytes) {
    try {
      pdf.registerFontkit(fontkit);
      const codepoints = documentCodepoints(JSON.stringify(payload));
      font = await pdf.embedFont(subsetFontForDocument(cjkBytes.regular, codepoints));
      bold = await pdf.embedFont(subsetFontForDocument(cjkBytes.bold, codepoints));
      unicodeActive = true;
    } catch {
      font = await pdf.embedFont(StandardFonts.Helvetica);
      bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    }
  } else {
    font = await pdf.embedFont(StandardFonts.Helvetica);
    bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  }
  const safe = (raw: unknown) => safePdfText(raw, unicodeActive);
  const wrap = (text: string, f: PDFFont, size: number, maxWidth: number) => wrapText(text, f, size, maxWidth, unicodeActive);

  const pageWidth = 595.28; // A4
  const pageHeight = 841.89;
  const marginX = 48;
  const contentWidth = pageWidth - marginX * 2;

  const indigo = rgb(0.184, 0.243, 0.561); // #2f3e8f 靛蓝印泥
  const ink = rgb(0.118, 0.129, 0.149); // #1e2126
  const muted = rgb(0.431, 0.451, 0.482); // #6e737b
  const lineColor = rgb(0.851, 0.843, 0.812); // #d9d7cf
  const headerBg = rgb(0.957, 0.953, 0.937); // #f4f3ef

  let page: PDFPage = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - 48;

  const ensureSpace = (needed: number) => {
    if (y - needed < 56) {
      page = pdf.addPage([pageWidth, pageHeight]);
      y = pageHeight - 48;
    }
  };

  // 顶部靛蓝单证标线
  page.drawRectangle({ x: marginX, y: y - 4, width: contentWidth, height: 4, color: indigo });
  y -= 28;

  const title = DOC_TITLES[doc.type] ?? safe(doc.type || 'TRADE DOCUMENT');
  page.drawText(title, { x: marginX, y, size: 18, font: bold, color: indigo });

  const stamp = version.input.simulation ? 'SIMULATION / EXERCISE' : 'OFFICIAL DOCUMENT';
  const stampWidth = bold.widthOfTextAtSize(stamp, 8);
  page.drawRectangle({
    x: pageWidth - marginX - stampWidth - 14,
    y: y - 2,
    width: stampWidth + 14,
    height: 16,
    borderColor: indigo,
    borderWidth: 0.8,
  });
  page.drawText(stamp, { x: pageWidth - marginX - stampWidth - 7, y: y + 3, size: 8, font: bold, color: indigo });
  y -= 24;

  // 元信息行
  const dateText = doc.createdAt ? safe(doc.createdAt).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const sellerName = safe((version.seller as { name?: string } | undefined)?.name) || 'Seller';
  const buyerName = safe((version.customer as { name?: string } | undefined)?.name) || 'Buyer';
  const term = safe(version.input.term || '');
  const placeKey = TERM_PLACE_KEY[term] ?? 'origin';
  const namedPlace = safe(version.input.route?.[placeKey] ?? '');
  const currency = safe(version.input.currency || 'USD');

  const metaPairs: Array<[string, string]> = [
    ['Document No.', safe(doc.id).slice(0, 18)],
    ['Quote Revision', `V${version.revision}`],
    ['Date', dateText],
    [
      term === 'SERVICE' ? 'Service Delivery' : 'Incoterms (R) 2020',
      term === 'SERVICE' ? namedPlace : [term, namedPlace].filter(Boolean).join(' ') || '-',
    ],
    ['Seller', sellerName],
    ['Buyer', buyerName],
  ];
  if (doc.orderRef) metaPairs.push(['Order Reference', safe(doc.orderRef)]);
  if (doc.shipmentRef) metaPairs.push([term === 'SERVICE' ? 'Delivery Reference' : 'Shipment Reference', safe(doc.shipmentRef)]);
  if (doc.type === 'QUOTATION' && version.input.validUntil) metaPairs.push(['Valid Until', safe(version.input.validUntil)]);

  for (let i = 0; i < metaPairs.length; i += 2) {
    ensureSpace(22);
    const left = metaPairs[i]!;
    const right = metaPairs[i + 1];
    page.drawText(left[0], { x: marginX, y, size: 8, font: bold, color: muted });
    page.drawText(left[1].slice(0, 42), { x: marginX + 92, y, size: 9.5, font, color: ink });
    if (right) {
      page.drawText(right[0], { x: marginX + contentWidth / 2 + 8, y, size: 8, font: bold, color: muted });
      page.drawText(right[1].slice(0, 40), { x: marginX + contentWidth / 2 + 100, y, size: 9.5, font, color: ink });
    }
    y -= 17;
  }

  y -= 10;
  page.drawLine({ start: { x: marginX, y }, end: { x: pageWidth - marginX, y }, thickness: 0.75, color: lineColor });
  y -= 18;

  // 商品明细表格
  const items = doc.items ?? version.result?.items ?? [];
  const isPacking = doc.type === 'PACKING';

  page.drawRectangle({ x: marginX, y: y - 5, width: contentWidth, height: 20, color: headerBg });
  page.drawText('Description of Goods', { x: marginX + 6, y: y + 2, size: 8.5, font: bold, color: ink });
  page.drawText('Quantity', { x: marginX + 270, y: y + 2, size: 8.5, font: bold, color: ink });
  if (!isPacking) {
    page.drawText(`Unit Price (${currency})`, { x: marginX + 350, y: y + 2, size: 8.5, font: bold, color: ink });
    page.drawText(`Amount (${currency})`, { x: marginX + 432, y: y + 2, size: 8.5, font: bold, color: ink });
  }
  y -= 20;

  for (const item of items) {
    const descLines = wrap(item.description ?? '-', font, 9, 250);
    const rowHeight = Math.max(20, descLines.length * 13 + 8);
    ensureSpace(rowHeight + 10);

    descLines.forEach((line, idx) => {
      page.drawText(line, { x: marginX + 6, y: y - idx * 13, size: 9, font, color: ink });
    });

    const qtyText = safe(`${item.quantity ?? ''} ${item.unit ?? ''}`);
    page.drawText(qtyText, { x: marginX + 270, y, size: 9, font, color: ink });

    if (!isPacking) {
      const unitPriceText = safe(item.unitPrice ?? '-');
      const amountText = safe(item.amount ?? '-');
      page.drawText(unitPriceText, { x: marginX + 350, y, size: 9, font, color: ink });
      page.drawText(amountText, { x: marginX + 432, y, size: 9, font: bold, color: ink });
    }

    y -= rowHeight;
    page.drawLine({ start: { x: marginX, y: y + 6 }, end: { x: pageWidth - marginX, y: y + 6 }, thickness: 0.5, color: lineColor });
  }

  y -= 10;
  ensureSpace(90);

  if (isPacking) {
    const packingRows: Array<[string, string]> = [
      ['Total Packages', safe(doc.packages ?? '-')],
      ['Net / Gross Weight (kg)', `${safe(doc.netKg ?? '-')} / ${safe(doc.grossKg ?? '-')}`],
      ['Shipping Marks', safe(doc.marks ?? '-')],
    ];
    for (const [label, value] of packingRows) {
      page.drawText(label, { x: marginX, y, size: 9, font: bold, color: muted });
      page.drawText(value, { x: marginX + 140, y, size: 9.5, font, color: ink });
      y -= 16;
    }
  } else {
    const totalText = `${currency} ${safe(doc.shipmentTotal ?? version.result?.computedTotal ?? '-')}`;
    const totalLabel = `TOTAL AMOUNT (${term || 'NET'})`;
    const totalW = bold.widthOfTextAtSize(totalText, 12);
    page.drawText(totalLabel, { x: marginX + 250, y, size: 9.5, font: bold, color: muted });
    page.drawText(totalText, { x: pageWidth - marginX - totalW, y, size: 12, font: bold, color: indigo });
    y -= 24;
    const words = tradeAmountInWords(currency, doc.shipmentTotal ?? version.result?.computedTotal);
    if (words) {
      for (const line of wrap('SAY TOTAL: ' + words, bold, 8.5, contentWidth)) {
        ensureSpace(15);
        page.drawText(line, { x: marginX, y, size: 8.5, font: bold, color: ink });
        y -= 13;
      }
      y -= 6;
    }
  }

  // 贸易条款与备注
  const notes: Array<[string, string]> = [];
  if (!isPacking && version.input.conditions?.payment) notes.push(['Payment Terms', safe(version.input.conditions.payment)]);
  if (!isPacking && version.input.conditions?.leadTime) notes.push(['Delivery / Lead Time', safe(version.input.conditions.leadTime)]);
  if (doc.type === 'PI' && doc.bank) notes.push(['Beneficiary / Bank Instructions', safe(doc.bank)]);
  if (doc.type === 'CONTRACT' && doc.terms) notes.push(['Agreed Contract Terms', safe(doc.terms)]);
  if (version.input.conditions?.exclusions) notes.push(['Exclusions', safe(version.input.conditions.exclusions)]);

  for (const [label, value] of notes) {
    const wrapped = wrap(value, font, 9, contentWidth - 150);
    ensureSpace(wrapped.length * 13 + 12);
    page.drawText(label, { x: marginX, y, size: 8.5, font: bold, color: muted });
    wrapped.forEach((line, idx) => {
      page.drawText(line, { x: marginX + 150, y: y - idx * 13, size: 9, font, color: ink });
    });
    y -= Math.max(18, wrapped.length * 13 + 6);
  }

  // 页脚
  const pages = pdf.getPages();
  pages.forEach((p, idx) => {
    p.drawLine({ start: { x: marginX, y: 38 }, end: { x: pageWidth - marginX, y: 38 }, thickness: 0.5, color: lineColor });
    p.drawText(`Generated from immutable quote snapshot V${version.revision} · Firefly Trade Desk`, {
      x: marginX,
      y: 25,
      size: 7.5,
      font,
      color: muted,
    });
    const pgLabel = `Page ${idx + 1} / ${pages.length}`;
    p.drawText(pgLabel, {
      x: pageWidth - marginX - font.widthOfTextAtSize(pgLabel, 7.5),
      y: 25,
      size: 7.5,
      font,
      color: muted,
    });
  });

  return pdf.save();
}
