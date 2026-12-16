import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { PurchaseRecord } from '@firefly/shared';
import { htmlToText } from '../source/website-fetcher.js';

const exhibit = z.object({
  _id: z.string(),
  _source: z.object({
    form: z.literal('8-K'),
    file_type: z.string().regex(/^EX-10(?:\.\d+)?$/),
    ciks: z.tuple([z.string().regex(/^\d{10}$/)]),
    adsh: z.string().regex(/^\d{10}-\d\d-\d{6}$/),
    file_date: z.iso.date(),
    file_description: z.string().nullish(),
  }),
});
let next = 0;
async function read(url: string, signal: AbortSignal, fetcher: typeof fetch) {
  const start = Math.max(Date.now(), next);
  next = start + 350;
  await delay(start - Date.now(), undefined, { signal });
  const response = await fetcher(url, {
    redirect: 'error',
    signal,
    headers: { 'User-Agent': 'Firefly Research (https://github.com/jsjm1986/firefly-agent-standalone)' },
  });
  const reader = response.body?.getReader();
  if (!response.ok || !reader || Number(response.headers.get('content-length')) > 2500000) {
    await reader?.cancel();
    throw Error();
  }
  const decoder = new TextDecoder();
  let size = 0,
    text = '';
  for (;;) {
    const part = await reader.read();
    if (part.done) return text + decoder.decode();
    size += part.value.byteLength;
    if (size > 2500000) {
      await reader.cancel();
      throw Error();
    }
    text += decoder.decode(part.value, { stream: true });
  }
}
const escape = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
const states = new Set(
  'Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming|District of Columbia'.split(
    '|',
  ),
);
// Read the direction of each obligation independently. Reciprocal offtake
// agreements can have the same two companies trading different products.
function parties(raw: string, term: string, filed: string) {
  const text = htmlToText(raw)
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ');
  const head = text.slice(0, 1800).split(/\b(?:WHEREAS|RECITALS)\b/i)[0]!;
  if (
    !/\b(?:supply|purchase|offtake|procurement|services|sale)\b.{0,65}\bagreement\b/i.test(head) ||
    /\b(?:non[- ]binding|amendment|restated|form of|loan|credit|merger|securities|equity|stock|asset purchase|real estate|license agreement)\b/i.test(
      head,
    )
  )
    return;
  const stamp = head.match(/\b(?:dated|executed|entered into) (?:as of |on )?([A-Z][a-z]+ \d{1,2}, 20\d\d)\b/);
  if (!stamp) return;
  const dt = new Date(stamp[1] + ' UTC');
  if (!Number.isFinite(dt.valueOf()) || dt.toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' }) !== stamp[1]) return;
  const date = dt.toISOString().slice(0, 10);
  if (date > filed || Date.parse(filed) - dt.valueOf() > 366 * 86400000) return;
  const intro = head.split(/\bbetween /i)[1] ?? '';
  const sides = [
    ...intro.matchAll(
      /(?:^|,? and )([A-Za-z0-9][\w&.,' -]{1,110}?), an? ([A-Za-z ]{3,26}?) (?:limited liability company|corporation|limited partnership) \((?:the )?"\s*([A-Za-z][\w -]{0,35}?)\s*"\)/g,
    ),
  ];
  if (sides.length !== 2 || sides[0]![1] === sides[1]![1] || sides[0]![3] === sides[1]![3]) return;
  if (sides.some((s) => !new RegExp(escape(s[1]!) + '\\s*(?:By\\s*:\\s*)?/s/\\s*[a-z]', 'i').test(text))) return;
  const product = new RegExp('\\b' + escape(term) + '\\b', 'i');
  const matches = [];
  for (const [buyer, supplier] of [
    [sides[0]!, sides[1]!],
    [sides[1]!, sides[0]!],
  ] as const) {
    if (!states.has(buyer[2]!)) continue;
    const direction = new RegExp(
      '\\b' + escape(buyer[3]!) + ' shall purchase from ' + escape(supplier[3]!) + '\\b,? (?:all of |all )?(?:the )?([^.;]{1,120})',
      'g',
    );
    for (const m of text.matchAll(direction)) {
      const item = m[1]!.split(/ (?:\(|required |for |and |at |as |pursuant )/)[0]!.trim();
      if (!item || item.length > 55 || /\b(?:except|excluding|subject to|other than|option)\b/i.test(item)) continue;
      const definition = text
        .match(new RegExp('" *' + escape(item) + ' *" means ([^.;]{1,200})'))?.[1]
        ?.split(/(?:except|excluding|to the extent|other than)/i)[0];
      if (product.test(item) || (definition && product.test(definition))) {
        matches.push({ buyer: buyer[1]!, supplier: supplier[1]!, date });
        break;
      }
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export async function reverseSec(
  input: { country: string; keyword: string; product: string; signal: AbortSignal },
  fetcher: typeof fetch = fetch,
) {
  const rows: PurchaseRecord[] = [],
    gaps: string[] = [];
  const term = (input.keyword.trim() || input.product.trim()).replace(/\s+/g, ' ').toLowerCase();
  if (input.country !== 'US' || !/^[a-z0-9][a-z0-9 &-]{2,74}$/.test(term) || !/[a-z]/.test(term))
    return { rows, gaps: ['SEC 企业合同检索需要明确的英文产品词'] };
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20500)]);
  const today = new Date().toISOString().slice(0, 10);
  const startdt = String(Number(today.slice(0, 4)) - 2) + '-01-01';
  const q = new URLSearchParams({
    q: '"' + term + '" AND "buyer" AND "seller" AND "shall purchase"',
    forms: '8-K',
    dateRange: 'custom',
    startdt,
    enddt: today,
  });
  try {
    const json = await read('https://efts.sec.gov/LATEST/search-index?' + q, signal, fetcher);
    const hits = z.object({ hits: z.object({ hits: z.array(z.unknown()) }) }).parse(JSON.parse(json)).hits.hits;
    const seen = new Set<string>();
    const changes: { url: string; title: string; filed: string; cik: string }[] = [];
    const originals = new Map<string, { filed: string; cik: string }>();
    const normalize = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    for (const hit of hits) {
      const parsed = exhibit.safeParse(hit);
      if (!parsed.success) continue;
      const {
        _id,
        _source: { adsh, ciks, file_date, file_description },
      } = parsed.data;
      const name = _id.slice(adsh.length + 1);
      if (
        !_id.startsWith(adsh + ':') ||
        !/^[\w-][\w.-]{0,100}\.html?$/i.test(name) ||
        file_date < startdt ||
        file_date > today ||
        seen.has(_id)
      )
        continue;
      seen.add(_id);
      if (seen.size > 3 || signal.aborted) {
        gaps.push('SEC 每次最多核验三份附件，未覆盖全部披露');
        break;
      }
      const url = 'https://www.sec.gov/Archives/edgar/data/' + Number(ciks[0]) + '/' + adsh.replaceAll('-', '') + '/' + name;
      try {
        const raw = await read(url, signal, fetcher);
        const title = file_description ?? '';
        if (/\b(?:amendment|amended|restated|termination)\b/i.test(title)) {
          changes.push({ url, title: ' ' + normalize(title) + ' ', filed: file_date, cik: ciks[0] });
          continue;
        }
        const pair = parties(raw, term, file_date);
        if (pair) originals.set(url, { filed: file_date, cik: ciks[0] });
        if (pair && !rows.some((r) => r.buyer === pair.buyer && r.supplier === pair.supplier && r.date === pair.date))
          rows.push({
            ...pair,
            contractBasis: 'AGREEMENT',
            kind: 'CONTRACT',
            country: 'US',
            scope: 'PRODUCT',
            origin: 'PUBLIC',
            product: term,
            ref: 'SEC-' + adsh + '-' + name,
            url,
            sourceName: 'SEC EDGAR · 企业采购协议，合同载明日期，未证实下单或交付',
          });
      } catch {
        gaps.push('SEC 部分合同原文暂不可用');
      }
    }
    // A subsequent exhibit is a reason to review, never a second order.
    changes.sort((a, b) => b.filed.localeCompare(a.filed));
    for (const row of rows) {
      const origin = originals.get(row.url)!;
      const change = changes.find(
        (c) =>
          c.cik === origin.cik &&
          c.filed > origin.filed &&
          [row.buyer, row.supplier].every((s) => c.title.includes(' ' + normalize(s) + ' ')),
      );
      if (change) row.laterDisclosure = { filed: change.filed, url: change.url };
    }
    if (!rows.length) gaps.push('SEC 披露中暂未核实双方签署及产品采购方向');
  } catch {
    gaps.push('SEC 企业合同查询暂不可用');
  }
  return { rows, gaps: [...new Set(gaps)] };
}
