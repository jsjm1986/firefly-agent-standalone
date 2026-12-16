import { z } from 'zod';
import { parse } from 'tldts';
import type { PurchaseRecord } from '@firefly/shared';
import { directory } from '../market/market-scope.js';

type Scope = { country: string; product: string; keyword: string; hsCode?: string };
const aliases = {
  kind: 'kind|type|record type|transaction type|document type|记录类型|类型|交易类型|单据类型|业务类型',
  country:
    'country|country code|buyer country|buyer country code|importer country|consignee country|country of import|采购方国家|买方国家|买家国家|进口商国家|收货人国家|进口国|国家代码|国家',
  buyer:
    'buyer|buyer name|importer|importer name|consignee|consignee name|purchaser|contracting authority|买方|买家|买方名称|买家名称|采购方|采购人|采购方名称|进口商|进口商名称|收货人',
  supplier:
    'supplier|supplier name|seller|seller name|exporter|exporter name|shipper|shipper name|vendor|contractor|卖方|卖家|卖方名称|供应商|供货方|供应商名称|出口商|出口商名称|发货人|承包方',
  buyerId:
    'buyer id|buyer registration|buyer tax id|importer id|consignee id|买方登记号|采购方登记号|买方税号|买方注册号|进口商税号|采购方税号|买方统一社会信用代码',
  supplierId:
    'supplier id|seller id|supplier registration|supplier tax id|exporter id|shipper id|卖方登记号|供应商登记号|卖方税号|供应商税号|卖方注册号|供应商注册号|出口商税号|供应商统一社会信用代码',
  date: 'date|transaction date|日期|交易日期|单据日期',
  ref: 'ref|reference|reference no|document id|document number|document no|单据编号|单据号|编号|交易编号',
  product:
    'product|product name|product description|goods|goods description|description of goods|description|item|item name|commodity|contract subject|产品|产品名称|品名|商品名称|货物名称|货描|商品描述|货物描述|合同标的|标的|采购标的',
  hsCode: 'hs code|hs|hs编码|hs税号|海关编码|商品编码|海关商品编码',
  quantity: 'quantity|qty|trade quantity|shipment quantity|数量|交易数量|出运数量|采购数量',
  unit: 'unit|unit of measure|quantity unit|uom|计量单位|数量单位|单位',
  amount: 'amount|total amount|value|contract value|货值|合同金额|金额|交易金额',
  currency: 'currency|currency code|币种|货币|货币代码',
  url: 'url|source url|source link|source|evidence url|public url|来源|来源链接|来源网址|公开链接|来源url|原文链接|证据链接|原文网址',
  status: 'status|contract status|shipment status|状态|交易状态|合同状态|货运状态',
  direction: 'direction|trade flow|flow|买卖方向|贸易方向|交易方向|进出口',
  fake: 'demo|mock|simulated|is demo|is simulated|exercise|is test|is fake|is sample|模拟|测试|演示',
};
type Field = keyof typeof aliases;
type Row = Partial<Record<Field, string>>;
type Kind = 'SHIPMENT' | 'CONTRACT';
const norm = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const key = (s: string) => norm(s).replaceAll(' ', '');
const fields = new Map<string, { field: Field; kind?: Kind }>();
function register(field: Field, names: string, kind?: Kind) {
  for (const name of names.split('|')) fields.set(key(name), { field, kind });
}
for (const field of Object.keys(aliases) as Field[]) register(field, aliases[field]);
register(
  'date',
  '签约日|签约日期|签订日期|合同日期|合同签订日期|合同签约日期|contract date|signature date|signed date|date signed|contract signature date',
  'CONTRACT',
);
register(
  'date',
  '出运日|出运日期|装运日期|装船日期|提单日期|发货日期|进口日期|到港日期|shipment date|shipping date|bill of lading date|arrival date|import date|shipped on',
  'SHIPMENT',
);
register('ref', '合同编号|合同号|contract id|contract no|contract number|contract ref', 'CONTRACT');
register(
  'ref',
  '提单号|提单编号|运单号|报关单号|bill of lading|bill of lading no|bill of lading number|bl no|bl number|shipment id|shipment no',
  'SHIPMENT',
);
const countries = new Map<string, string>();
for (const d of directory) for (const name of [d.code, d.name, d.en]) countries.set(key(name), d.code);
for (const [code, names] of Object.entries({
  GB: '英国|UK|United Kingdom',
  US: '美国|USA|United States',
  AE: '阿联酋|UAE',
  KR: '韩国|South Korea',
  RU: '俄罗斯|Russia',
  TR: '土耳其|Turkey',
}))
  for (const name of names.split('|')) countries.set(key(name), code);
const currencies = new Set(Intl.supportedValuesOf('currency'));
const synthetic =
  /(?:^|[^a-z])(?:demo|simulated|mock|synthetic|test|example|fake|exercise|fixture)(?:$|[^a-z])|模拟数据|模拟交易|测试数据|演示|样例|示例|演练/iu;

// JSON.parse silently overwrites repeated object keys. Reject such files before
// accepting a potentially overwritten buyer, date, or source reference.
function jsonRows(raw: string): unknown[] {
  const data = JSON.parse(raw);
  const stack = new Array<Set<string>>();
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gu)) {
    const value = token[0];
    if (value === '{') stack.push(new Set());
    else if (value === '}') stack.pop();
    else if (value.endsWith(':')) {
      const field = JSON.parse(value.slice(0, -1));
      if (stack.at(-1)?.has(field)) throw new Error();
      stack.at(-1)?.add(field);
    }
  }
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') throw new Error();
  const wrappers = ['rows', 'records', 'data'].filter((k) => Array.isArray(data[k]));
  if (!wrappers.length) return [data];
  if (
    wrappers.length > 1 ||
    Object.entries(data).some(
      ([k, value]) => k !== wrappers[0] && (synthetic.test(String(value)) || (fields.get(key(k))?.field === 'fake' && !!value)),
    )
  )
    throw new Error();
  return data[wrappers[0]!];
}

function publicUrl(raw: string) {
  if (!/^https:\/\//i.test(raw) || /[\s\\#]/u.test(raw) || raw.length > 1000) return;
  try {
    const u = new URL(raw);
    const domain = parse(u.hostname);
    if (
      !domain.isIcann ||
      domain.isIp ||
      !domain.domain ||
      /^(?:example\.(?:org|com|net)|localhost\.run|nip\.io|sslip\.io)$/.test(domain.domain) ||
      u.port ||
      u.username ||
      u.password ||
      (u.pathname === '/' && !u.search) ||
      /(?:token|signature|credential|password|secret|auth|session|api[_-]?key|access[_-]?key)/i.test(decodeURIComponent(u.search)) ||
      /(?:^|\/)(?:login|admin|private|logout)(?:\/|$)/i.test(decodeURIComponent(u.pathname))
    )
      return;
    return u.href;
  } catch {
    return;
  }
}

// Never repair a missing spreadsheet cell by borrowing one from the next line.
// Quoted CSV fields may contain delimiters, doubled quotes or newlines.
function* delimited(input: string, separator: string) {
  let cells: string[] = [],
    cell = '',
    quoted = false,
    closed = false;
  for (let i = 0; i <= input.length; i++) {
    const ch = input[i] ?? '\n';
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (input[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (ch === separator || ch === '\n') {
      cells.push(cell.trim());
      cell = '';
      closed = false;
      if (ch === '\n') {
        if (cells.some(Boolean)) yield cells;
        cells = [];
      }
    } else if (ch === '"' && !cell.trim() && !closed) {
      quoted = true;
      cell = '';
    } else if (ch === '"' || (closed && ch.trim())) throw new Error();
    else cell += ch;
  }
  if (quoted) throw new Error();
}

function dateOf(raw: string, excel: boolean) {
  if (excel && /^\d{5}$/.test(raw)) return new Date((Number(raw) - 25569) * 86400000).toISOString().slice(0, 10);
  const m = /^(\d{4})[-/.年](\d\d?)[-/.月](\d\d?)日?$/.exec(raw);
  const iso = m ? [m[1], m[2]!.padStart(2, '0'), m[3]!.padStart(2, '0')].join('-') : raw;
  return z.iso.date().safeParse(iso).data;
}
const code = (s?: string) => s?.replace(/[.\s-]/g, '') ?? '';
const idOk = (s: string) =>
  /^[\p{L}\d][\p{L}\d .\-/:_]{1,119}$/u.test(s) && !/^(?:unknown|na|null|redacted|未公开|未知|无|保密)$/i.test(key(s));
function mentions(product: string, term: string) {
  const target = norm(term);
  if (target.length < 2 || !/\p{L}/u.test(target)) return false;
  const line = norm(product);
  return /^\p{Script=Han}+$/u.test(target) ? line.includes(target) : (' ' + line + ' ').includes(' ' + target + ' ');
}

export function parsePurchaseImport(text: string, scope: Scope): { rows: PurchaseRecord[]; gaps: string[] } {
  const gaps = new Set<string>();
  const matches = new Map<string, PurchaseRecord>();
  const owners = new Map<string, string>(),
    conflicts = new Set<string>();
  const market = countries.get(key(scope.country));
  const hs = code(scope.hsCode);
  const today = new Date().toISOString().slice(0, 10);
  let count = 0;
  const target = hs && /^\d{6,12}$/.test(hs) ? hs : '';
  if (!market || !norm(scope.product)) return { rows: [], gaps: ['请指定采购方国家和产品。'] };
  const raw = text
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/\r\n?/g, '\n');
  if (!raw || raw.length > 500000) return { rows: [], gaps: ['采购记录为空或超过 50 万字符，请分批导入。'] };

  function take(headers: string[], cells: string[], excel = false) {
    if (++count > 10000) throw new Error();
    if (cells.length !== headers.length || cells.length > 100 || cells.some((v) => /^[=+@]|^-\D|[\x00-\x08\x0b-\x1f]/.test(v))) {
      gaps.add('存在列数不一致、错位或公式行，已跳过。');
      return;
    }
    const row: Row = {};
    const kinds = new Set<Kind>();
    for (let i = 0; i < headers.length; i++) {
      const field = fields.get(key(headers[i]!));
      if (!field) continue;
      if (row[field.field] !== undefined) {
        gaps.add('存在重复或方向不明的列名，已跳过。');
        return;
      }
      row[field.field] = cells[i]!.trim().replace(/\s+/gu, ' ');
      if (field.kind) kinds.add(field.kind);
    }
    if (!row.country || !row.date || !row.buyer || !row.supplier || !row.product || !row.ref || !row.url) {
      gaps.add('缺少采购方国家、日期、买方、卖方、产品、单据编号或来源链接。');
      return;
    }
    if (countries.get(key(row.country)) !== market) return;
    if (row.kind) {
      if (/^(contract|signedcontract|合同|签约|采购合同|已签合同)$/i.test(key(row.kind))) kinds.add('CONTRACT');
      else if (/^(shipment|shipping|import|billoflading|bl|提单|货运|出运|运输|进口|海关)$/i.test(key(row.kind))) kinds.add('SHIPMENT');
      else {
        gaps.add('仅接受已签合同或货运记录。');
        return;
      }
    }
    const kind = [...kinds][0];
    if (!kind || kinds.size !== 1) {
      gaps.add('交易类型缺失，或单据与日期类型不一致。');
      return;
    }
    if (
      (row.fake && !/^(false|否|0|no)$/i.test(row.fake)) ||
      cells.some((v, i) =>
        fields.get(key(headers[i]!))?.field === 'product'
          ? /模拟数据|测试数据|演示数据|样例数据|\b(?:demo|mock|test|sample) (?:transaction|record|data)\b/i.test(v)
          : synthetic.test(v),
      ) ||
      (row.status &&
        !/^(active|signed|executed|shipped|delivered|completed|complete|cleared|已签约|已签订|已完成|已发货|已出运|已交付|已清关|生效)$/i.test(
          row.status,
        )) ||
      (row.direction && !/^(import|buy|purchase|进口|采购|买入)$/i.test(row.direction))
    ) {
      gaps.add('模拟、未确认成交、撤销或买卖方向不符的记录已跳过。');
      return;
    }
    const date = dateOf(row.date, excel);
    const url = publicUrl(row.url);
    if (!date || date > today || !url) {
      gaps.add('日期无效、未来日期或非公开 HTTPS 明细链接已跳过。');
      return;
    }
    const { buyer, supplier, ref, product, buyerId, supplierId } = row;
    if (
      !idOk(ref) ||
      (buyerId && !idOk(buyerId)) ||
      (supplierId && !idOk(supplierId)) ||
      (buyerId && supplierId && key(buyerId) === key(supplierId)) ||
      key(buyer) === key(supplier) ||
      [buyer, supplier].some(
        (s) =>
          s.length > 350 ||
          key(s).length < 2 ||
          !/\p{L}/u.test(s) ||
          /@|https?:|^(?:n\/?a|unknown|withheld|redacted|confidential|to order|未公开|未知|保密)$/iu.test(s),
      ) ||
      product.length > 1200 ||
      norm(product).length < 2
    ) {
      gaps.add('单据编号、企业名称或买卖双方登记号不明确，已跳过。');
      return;
    }
    const hsCode = code(row.hsCode);
    if (hsCode && !/^\d{6,12}$/.test(hsCode)) {
      gaps.add('HS 编码格式无效，已跳过。');
      return;
    }
    const doc = kind + '|' + ref.toLowerCase();
    const owner = [key(buyer), key(supplier), key(buyerId ?? ''), key(supplierId ?? ''), date].join('|');
    if (owners.has(doc) && owners.get(doc) !== owner) conflicts.add(doc);
    owners.set(doc, owner);
    const codeConflict = !!(target && hsCode && target.slice(0, 6) !== hsCode.slice(0, 6));
    const exact = mentions(product, scope.product) && !codeConflict;
    const category = mentions(product, scope.keyword) || !!(target && hsCode && !codeConflict);
    if (codeConflict && (category || mentions(product, scope.product))) {
      gaps.add('品名与指定 HS 六位编码冲突，已跳过，请核实归类。');
      return;
    }
    if (!exact && !category) return;
    if (/\b(?:excluding|excluded|not included|except for)\b|不含|不包括|除外/iu.test(product)) return;
    const amount = Number(row.amount?.replaceAll(',', ''));
    const currency = row.currency?.toUpperCase();
    if (
      (row.amount || row.currency) &&
      (!currency ||
        !currencies.has(currency) ||
        !row.amount ||
        !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,6})?$/.test(row.amount) ||
        !(amount > 0 && amount <= Number.MAX_SAFE_INTEGER))
    ) {
      gaps.add('金额与币种须同时有效，已跳过异常记录。');
      return;
    }
    // Quantity belongs to this line, never a package count or a guessed unit.
    const quantity = Number(row.quantity?.replaceAll(',', ''));
    const unit = row.unit?.normalize('NFKC').trim();
    const hasQuantity =
      !!unit &&
      /^[\p{L}][\p{L}\d .·/²³-]{0,29}$/u.test(unit) &&
      !/^(?:na|n\/a|unknown|none|null|未知|不详)$/i.test(unit) &&
      /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,6})?$/.test(row.quantity ?? '') &&
      quantity > 0 &&
      quantity <= Number.MAX_SAFE_INTEGER;
    if ((row.quantity || row.unit) && !hasQuantity) gaps.add('数量和单位不完整或无效，已忽略数量，保留其余记录。');
    const id = doc + '|' + norm(product);
    const prior = matches.get(id);
    if (
      prior &&
      (prior.quantity !== (hasQuantity ? quantity : undefined) ||
        prior.unit !== (hasQuantity ? unit : undefined) ||
        prior.amount !== (currency ? amount : undefined) ||
        prior.currency !== (currency || undefined) ||
        prior.hsCode !== (hsCode || undefined))
    )
      conflicts.add(doc);
    matches.set(id, {
      kind,
      ref,
      date,
      buyer,
      supplier,
      product,
      country: market!,
      url,
      origin: 'DOCUMENT',
      scope: exact ? 'PRODUCT' : 'CATEGORY',
      ...(buyerId ? { buyerId } : {}),
      ...(supplierId ? { supplierId } : {}),
      ...(hsCode ? { hsCode } : {}),
      ...(hasQuantity ? { quantity, unit } : {}),
      ...(currency ? { currency, amount } : {}),
    });
  }
  try {
    if (raw.startsWith('[工作表]')) {
      let headers: string[] | undefined,
        skip = false;
      for (const line of raw.split('\n')) {
        if (line.startsWith('[工作表]')) {
          headers = undefined;
          skip = synthetic.test(line);
          continue;
        }
        if (skip || !line.trim()) continue;
        const cells = line.split(' | ').map((v) => v.trim());
        if (!headers) headers = cells;
        else take(headers, cells, true);
      }
    } else if (/^[\[{]/.test(raw)) {
      for (const row of jsonRows(raw)) {
        if (
          !row ||
          typeof row !== 'object' ||
          Array.isArray(row) ||
          Object.values(row).some(
            (v) => v !== null && (typeof v === 'object' || (typeof v === 'number' && Math.abs(v) > Number.MAX_SAFE_INTEGER)),
          )
        ) {
          gaps.add('JSON 含非扁平记录，已跳过。');
          continue;
        }
        take(
          Object.keys(row),
          Object.values(row).map((v) => String(v ?? '').trim()),
        );
      }
    } else {
      const first = raw.split('\n', 1)[0]!;
      const separator = first.includes('\t') ? '\t' : first.includes(';') ? ';' : ',';
      let headers: string[] | undefined;
      for (const cells of delimited(raw, separator)) {
        if (!headers) headers = cells;
        else take(headers, cells);
      }
    }
  } catch {
    return { rows: [], gaps: ['文件格式错误或超过 10000 行，请检查分隔符、引号和 JSON 结构。'] };
  }
  if (conflicts.size) gaps.add('同一单据的主体、日期或金额存在冲突，已整单排除。');
  const rows = [...matches.values()]
    .filter((row) => !conflicts.has(row.kind + '|' + row.ref.toLowerCase()))
    .sort((a, b) => b.date.localeCompare(a.date));
  if (!rows.length) gaps.add('未找到符合指定市场和产品范围的采购记录。');
  return { rows, gaps: [...gaps] };
}
