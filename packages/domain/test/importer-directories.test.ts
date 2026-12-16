import { expect, it } from 'vitest';
import { reverseCanada } from '../src/intelligence/reverse-canada.js';
import { reverseUkTrader } from '../src/intelligence/reverse-uk.js';
import { inspectSourcing } from '../src/research/sourcing-signals.js';
const input = { country: 'CA', hsCode: '841330', signal: new AbortController().signal };
it('只接收同税号官方年度名录，去重并保留原始年份和地点', async () => {
  const row = '<tr><td>Atlas Inc.</td><td>Toronto</td><td>Ontario</td><td>M5V 2T6</td></tr>';
  const html =
    '<h1>841330 - Pumps - Canadian Importers Database (CID)</h1><table><caption>Major Canadian importers in 2024</caption><thead><tr><th>Company name</th><th>City</th><th>Province</th><th>Postal code</th></tr></thead><tbody>' +
    row +
    row +
    row.replace('M5V 2T6', 'unknown') +
    '</tbody></table>';
  const read = async (s: string, country = 'CA') => (await reverseCanada({ ...input, country }, async () => new Response(s))).rows;
  expect(await read(html)).toEqual([
    expect.objectContaining({
      buyer: 'Atlas Inc.',
      date: '2024',
      scope: 'CATEGORY',
      period: 'YEAR',
      sourceName: 'ISED · Toronto · Ontario · M5V 2T6',
    }),
  ]);
  for (const bad of [html.replace('841330', '841331'), html.replace('2024', '2099'), html.replace('City', 'Region')])
    expect(await read(bad)).toEqual([]);
  expect(await read(html, 'US')).toEqual([]);
});
it('定向查询只传公开编号和税号，在本地严格核对名称、商品编号及月份', async () => {
  const d = new Date();
  const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const r = {
    TraderId: 33,
    Trader: { TraderId: 33, CompanyName: 'ATLAS LTD' },
    MonthId: Number(m.replace('-', '')),
    CommodityId: 8,
    Commodity: { CommodityId: 8, Hs6Code: '841330', Cn8Code: '84133000' },
  };
  let sent = '';
  const out = await reverseUkTrader({ ...input, country: 'GB' }, { company: 'Atlas Ltd', ukTraderId: '33' }, async (url) => {
    sent = String(url);
    return Response.json({
      value: [
        r,
        r,
        { ...r, TraderId: 88 },
        { ...r, MonthId: 209901 },
        { ...r, Trader: { ...r.Trader, CompanyName: 'Atlas Ltd UK' } },
        { ...r, CommodityId: 10 },
        { ...r, Commodity: { ...r.Commodity, Hs6Code: '841331' } },
      ],
    });
  });
  expect(sent).not.toMatch(/atlas/i);
  expect(out.rows).toEqual([expect.objectContaining({ date: m, period: 'MONTH', buyerId: 'HMRC-33', scope: 'CATEGORY' })]);
});
it('企业招募供应商仅作为准入入口', async () => {
  const website = 'https://www.example.de/einkauf/';
  const res = await inspectSourcing(
    {
      fetch: async () => ({
        text: 'Atlas GmbH. Lieferant werden. Ihre Bewerbung als Lieferant für unsere Einkaufsabteilung.',
        canonicalUrl: website,
        title: 'Einkauf',
        warnings: [],
      }),
    },
    { ...input, country: 'DE', website, company: 'Atlas GmbH', product: 'consulting', keyword: 'Beratung' },
  );
  expect(res.signals.map((x) => x.kind)).toContain('SUPPLIER_ENTRY');
  expect(res.signals.some((x) => x.kind === 'RFQ')).toBe(false);
});

it('供应商门户的注册说明能形成准入线索，不升级为询价，暂停和第三方注册说明不采信', async () => {
  const website = 'https://www.atlas.ca/suppliers';
  const read = async (text: string) =>
    inspectSourcing(
      { fetch: async () => ({ canonicalUrl: website, title: 'Suppliers', text, warnings: [] }) },
      { ...input, website, country: 'CA', product: 'training', keyword: 'training', company: 'Atlas Inc.' },
    );
  const note = 'The supplier portal explains how to register as a potential supplier.';
  const report = await read(note);
  expect(report.signals.map((s) => s.kind)).toEqual(['SUPPLIER_ENTRY']);
  expect((await read('Registration suspended, please register as a potential supplier later.')).signals).toHaveLength(0);
  expect((await read('We act on behalf of our clients to register as a potential supplier.')).signals).toHaveLength(0);
});
