import { createHash } from 'node:crypto';
import type { PurchaseRecord } from '@firefly/shared';
import { htmlToText } from '../source/website-fetcher.js';

const clean = (s: string) => htmlToText(s).replace(/\s+/gu, ' ').trim();
const provinces = new Set([
  'Alberta',
  'British Columbia',
  'Manitoba',
  'New Brunswick',
  'Newfoundland and Labrador',
  'Northwest Territories',
  'Nova Scotia',
  'Nunavut',
  'Ontario',
  'Prince Edward Island',
  'Quebec',
  'Saskatchewan',
  'Yukon',
]);
const note = '加拿大 ISED 仅公布该税号主要进口商的年度名单，覆盖不全。无法确认单笔交易、数量、金额、最终用户或当前采购意向。';
export async function reverseCanada(input: { country: string; hsCode?: string; signal: AbortSignal }, fetcher: typeof fetch = fetch) {
  const rows: PurchaseRecord[] = [];
  const code = input.hsCode;
  if (input.country !== 'CA' || !code || !/^\d{6}$/.test(code)) return { rows, gaps: ['加拿大进口商名录需要六位 HS 编码'] };
  const url = 'https://ised-isde.canada.ca/app/ixb/cid-bdic/productReport.html?hsCode=' + code;
  try {
    const res = await fetcher(url, { signal: AbortSignal.any([input.signal, AbortSignal.timeout(15000)]), redirect: 'error' });
    if (!res.ok || Number(res.headers.get('content-length')) > 2500000) throw Error();
    const html = (await res.text()).replace(/<!--[\s\S]*?-->/g, '');
    if (html.length > 2500000) throw Error();
    const title = clean(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? '');
    if (!title.startsWith(code + ' - ') || !title.includes('Canadian Importers Database')) throw Error();
    const product = title.slice(9).split(' - Canadian Importers Database')[0]!.trim();
    const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
      .map((m) => m[1]!)
      .filter((t) => /Major Canadian importers.*?in 20\d\d/i.test(clean(t.match(/<caption\b[^>]*>([\s\S]*?)<\/caption>/i)?.[1] ?? '')));
    const table = tables[0] ?? '';
    const year = clean(table.match(/<caption\b[^>]*>([\s\S]*?)<\/caption>/i)?.[1] ?? '').match(/\bin (20\d\d)\b/i)?.[1];
    if (
      !product ||
      tables.length !== 1 ||
      !year ||
      Number(year) >= new Date().getUTCFullYear() ||
      !/Company name.*City Province Postal code/i.test(clean(table.slice(0, table.indexOf('</thead>'))))
    )
      throw Error();
    const seen = new Set<string>();
    const gaps = [note];
    for (const line of table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...line[1]!.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => clean(m[1]!));
      const [buyer, city, province, zip] = cells;
      if (
        cells.length !== 4 ||
        !buyer ||
        buyer.length < 3 ||
        buyer.length > 300 ||
        !city ||
        !province ||
        !provinces.has(province) ||
        !zip ||
        !/^[A-Z]\d[A-Z]\s?\d[A-Z]\d$/i.test(zip) ||
        /@|https?:|[<>]/i.test(buyer)
      )
        continue;
      const hash = createHash('sha256').update(cells.join('|')).digest('hex').slice(0, 16);
      const ref = ['CID', year, code, hash].join('-');
      if (seen.has(ref)) continue;
      seen.add(ref);
      rows.push({
        origin: 'PUBLIC',
        country: 'CA',
        period: 'YEAR',
        kind: 'SHIPMENT',
        scope: 'CATEGORY',
        buyer,
        ref,
        hsCode: code,
        supplier: '',
        product,
        date: year,
        url,
        sourceName: 'ISED · ' + city + ' · ' + province + ' · ' + zip,
      });
      if (rows.length >= 300) {
        gaps.push('加拿大名录仅取前 300 个有效条目');
        break;
      }
    }
    if (!rows.length) gaps.push('未取得有完整地区和邮编的加拿大企业记录');
    return { rows, gaps };
  } catch {
    return { rows: [] as PurchaseRecord[], gaps: ['加拿大进口商名录暂不可用，或税号、年份和表格列无法核对'] };
  }
}
