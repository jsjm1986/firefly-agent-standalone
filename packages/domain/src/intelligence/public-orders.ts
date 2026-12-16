import { z } from 'zod';
import type { PurchaseRecord } from '@firefly/shared';

// Fixed official feeds. Each has a real PO and line key; category lists, invoices
// and annual vendor totals do not qualify. Only request the fields used below.
const feeds = [
  {
    agency: 'City of Atlanta',
    id: 'US-GA-ATL',
    endpoint: 'https://atlanta.data.socrata.com/resource/2btc-kzrd.json',
    website: 'https://www.atlantaga.gov/government/departments/procurement',
    po: 'po_number',
    line: 'line',
    date: 'creation_date',
    seller: 'supplier',
    item: 'item_description',
    amount: 'purchase_order_line_amount',
    extra: [],
  },
  {
    agency: 'State of Vermont',
    id: 'US-VT',
    endpoint: 'https://data.vermont.gov/resource/8ewu-igdm.json',
    website: 'https://bgs.vermont.gov/purchasing-contracting/contact-us',
    po: 'po_id',
    line: 'line',
    date: 'po_date',
    seller: 'vendor_name',
    item: 'item_long_descr',
    amount: 'merchandise_amt',
    extra: ['business_unit', 'business_unit_descr', 'po_qty'],
  },
  {
    agency: 'City of Baton Rouge and Parish of East Baton Rouge',
    id: 'US-LA-EBR',
    endpoint: 'https://data.brla.gov/resource/2ung-w7t4.json',
    website: 'https://www.brla.gov/358/Purchasing',
    po: 'source_document',
    line: 'item_number',
    date: 'input_date',
    seller: 'vendor_name_1',
    item: 'item_description',
    amount: 'item_total_cost',
    extra: [
      'record_type',
      'source_doc_type',
      'source_doc_status_description',
      'dept_name',
      'item_quantity_ordered',
      'item_unit_of_mea',
      'item_unit_cost',
    ],
  },
] as const;
const safe = (v: unknown) => (typeof v === 'string' ? v.normalize('NFKC').replace(/\s+/g, ' ').trim() : '');
function decimal(raw: unknown) {
  const s = safe(raw)
    .replace(/^(?:\[\$\]|\$)/, '')
    .trim();
  if (!/^(?:\d{1,13}|\d{1,3}(?:,\d{3}){1,4})(?:\.\d{1,6})?$/.test(s)) return;
  const value = Number(s.replaceAll(',', ''));
  return value > 0 && value <= Number.MAX_SAFE_INTEGER / 100 ? value : undefined;
}
const code = /^[\da-z][a-z\d./-]{0,62}$/i;
export async function publicOrders(input: { country: string; keyword: string; signal: AbortSignal }, fetcher: typeof fetch = fetch) {
  const term = safe(input.keyword).toLowerCase();
  if (input.country !== 'US' || !/^[a-z0-9][a-z0-9 &-]{2,64}$/.test(term) || !/[a-z]/.test(term))
    return { rows: [], gaps: ['采购单查询需要公开英文品类词'] };
  const stem = term.replace(/([a-z]{3,})s$/, (word) => (/(ss|us|is)$/i.test(word) ? word : word.slice(0, -1)));
  const itemPattern = new RegExp('(?:^|[^a-z0-9])' + stem.replace(/ +/g, '[ -]+') + 's?(?:$|[^a-z0-9])', 'i');
  const today = new Date().toISOString().slice(0, 10),
    since = new Date(Date.now() - 1095 * 86400000).toISOString().slice(0, 10);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(19000)]);
  const parts = await Promise.all(
    feeds.map(async (f) => {
      const rows = new Map<string, PurchaseRecord>(),
        bad = new Set<string>(),
        gaps: string[] = [];
      const fields = [f.po, f.line, f.date, f.seller, f.item, f.amount, ...f.extra].join(',');
      const q = new URLSearchParams({
        $select: fields,
        $where: f.date + " >= '" + since + "' AND upper(" + f.item + ") like '%" + stem.toUpperCase().replace(/ +/g, '%') + "%'",
        $order: f.date + ' DESC, ' + f.po + ', ' + f.line,
        $limit: '120',
      });
      try {
        const res = await fetcher(f.endpoint + '?' + q, { signal, redirect: 'error', headers: { accept: 'application/json' } });
        if (!res.ok || !res.body || Number(res.headers.get('content-length')) > 1500000) throw Error();
        const reader = res.body.getReader(),
          decoder = new TextDecoder();
        let raw = '',
          bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > 1500000) {
            await reader.cancel();
            throw Error();
          }
          raw += decoder.decode(value, { stream: true });
        }
        const list: unknown = JSON.parse(raw + decoder.decode());
        if (!Array.isArray(list) || list.length > 120) throw Error();
        if (list.length === 120) gaps.push(f.agency + ' 仅核对最近 120 个候选行');
        for (const record of list) {
          if (!record || typeof record !== 'object') continue;
          const date = safe(record[f.date]).split('T')[0]!,
            po = safe(record[f.po]),
            line = safe(record[f.line]),
            supplier = safe(record[f.seller]),
            product = safe(record[f.item]),
            amount = decimal(record[f.amount]);
          if (
            !code.test(po) ||
            !code.test(line) ||
            !z.iso.date().safeParse(date).success ||
            date < since ||
            date > today ||
            !amount ||
            supplier.length < 2 ||
            supplier.length > 220 ||
            /^(?:unknown|various|not available|redacted|n\/a|multiple vendors)$/i.test(supplier) ||
            supplier.toLowerCase() === f.agency.toLowerCase() ||
            product.length > 1000 ||
            !itemPattern.test(product) ||
            /@|https?:|(?:\b(?:void|cancelled|canceled|refund|excluded|not included|not required|credit memo)\b)/i.test(
              product + ' ' + supplier,
            )
          )
            continue;
          const dept = safe(record.business_unit);
          if (f.id === 'US-VT' && !code.test(dept)) continue;
          const orderKey = (f.id === 'US-VT' ? dept + '/' : '') + po;
          const ref = f.id + ':' + orderKey + ':' + line;
          const query = new URLSearchParams({
            $select: fields,
            [f.po]: po,
            [f.line]: line,
            ...(f.id === 'US-VT' ? { business_unit: dept } : {}),
          });
          const url = f.endpoint + '?' + query;
          const entry: PurchaseRecord = {
            kind: 'CONTRACT',
            scope: 'CATEGORY',
            origin: 'PUBLIC',
            country: 'US',
            buyer: f.agency,
            buyerId: f.id,
            supplier,
            ref,
            product,
            date,
            amount,
            currency: 'USD',
            url,
            website: f.website,
            sourceName: '美国地方公共采购单',
            orderLine: {
              number: po,
              line,
              unitCode: f.id === 'US-VT' ? dept : undefined,
              department: safe(record.business_unit_descr || record.dept_name).slice(0, 125) || undefined,
            },
          };
          if (f.id === 'US-LA-EBR') {
            if (
              record.record_type !== 'D' ||
              record.source_doc_type !== 'P' ||
              !/^(closed|open)$/i.test(safe(record.source_doc_status_description))
            ) {
              bad.add(ref);
              continue;
            }
            const qty = decimal(record.item_quantity_ordered),
              price = decimal(record.item_unit_cost),
              unit = safe(record.item_unit_of_mea);
            if (!qty || !price || Math.abs(qty * price - amount) > 0.011 || !/^[a-z][a-z ./-]{0,25}$/i.test(unit)) {
              bad.add(ref);
              continue;
            }
            entry.quantity = qty;
            entry.unit = unit;
            entry.orderLine!.unitPrice = price;
          }
          if (f.id === 'US-VT') entry.orderLine!.reportedCount = decimal(record.po_qty);
          const old = rows.get(ref);
          if (old && JSON.stringify(old) !== JSON.stringify(entry)) bad.add(ref);
          rows.set(ref, entry);
        }
        for (const ref of bad) rows.delete(ref);
        if (bad.size) gaps.push(f.agency + ' 存在金额、状态或单据行冲突，已排除');
      } catch {
        return { rows: [], gaps: [f.agency + ' 采购单接口未能核实'] };
      }
      return { rows: [...rows.values()], gaps };
    }),
  );
  return {
    rows: parts.flatMap((p) => p.rows),
    gaps: [
      ...parts.flatMap((p) => p.gaps),
      '美国地方采购单为近三年公开行项目，日期按原始建单或登记日，金额按行列示。品类词命中不证明规格、签约、履约、进口或在采。',
    ],
  };
}
