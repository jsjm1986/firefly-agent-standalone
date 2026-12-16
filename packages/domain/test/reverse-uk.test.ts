import { expect, it, vi } from 'vitest';
import { reverseUk } from '../src/intelligence/reverse-uk.js';
import { createPublicProcurement } from '../src/intelligence/public-procurement.js';

it('HMRC 企业月度名录按 CN8 去重，拒绝错配、未来、未结束月份和个人', async () => {
  const date = new Date(),
    m = (delta: number) =>
      Number(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - delta, 1)).toISOString().slice(0, 7).replace('-', ''));
  const trader = { TraderId: 1, CompanyName: 'An Example PLC' };
  const valid = { Trader: trader, TraderId: 1, CommodityId: 123, MonthId: m(1) };
  const fetcher = vi.fn(async (url: string) => {
    if (!url.startsWith('https://api.uktradeinfo.com/')) throw Error('down');
    return Response.json({
      value: url.includes('Commodity?')
        ? [{ CommodityId: 123, Hs6Code: '842199', Cn8Code: '84219900' }]
        : [
            valid,
            valid,
            { ...valid, MonthId: m(0) },
            { ...valid, MonthId: m(-1) },
            { ...valid, MonthId: m(30) },
            { ...valid, TraderId: 2 },
            { ...valid, CommodityId: 44 },
            { ...valid, Trader: { ...trader, CompanyName: 'John Doe' } },
          ],
    });
  });
  const input = { country: 'GB', hsCode: '842199', product: 'filter', keyword: 'filter', signal: AbortSignal.timeout(3000) };
  const result = await createPublicProcurement(fetcher as typeof fetch).inspectHistoricalBuyers(input);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({
    buyer: trader.CompanyName,
    period: 'MONTH',
    supplier: '',
    origin: 'PUBLIC',
    scope: 'CATEGORY',
    hsCode: '84219900',
  });
  expect(result.rows[0]?.date).toMatch(/^\d{4}-\d{2}$/);
  fetcher.mockClear();
  expect((await reverseUk({ ...input, hsCode: '8421' }, fetcher as typeof fetch)).rows).toHaveLength(0);
  expect(fetcher).not.toHaveBeenCalled();
});

it('单个细分税号不可用时，继续导入后续税号并保留缺口', async () => {
  const date = new Date();
  const MonthId = Number(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).toISOString().slice(0, 7).replace('-', ''));
  const result = await reverseUk({ country: 'GB', hsCode: '842199', signal: AbortSignal.timeout(3000) }, async (input) => {
    const url = String(input);
    if (url.includes('Commodity?'))
      return Response.json({ value: [1, 2].map((id) => ({ CommodityId: id, Hs6Code: '842199', Cn8Code: '8421990' + id })) });
    if (url.includes('eq%201%20')) return new Response(null, { status: 503 });
    return Response.json({ value: [{ CommodityId: 2, MonthId, TraderId: 78, Trader: { TraderId: 78, CompanyName: 'Second Ltd' } }] });
  });
  expect(result.rows.map((r) => r.hsCode)).toEqual(['84219902']);
  expect(result.gaps.join()).toContain('84219901 未查全');
});

it('保留原始三条 CN8，补查较靠后的相关细分品类，不把排除词当匹配，也不传企业关键词', async () => {
  const catalog = [
    'Taps for sinks',
    'Heating valves',
    'Pipes',
    'Valves (excl. ball valves)',
    'Butterfly valves',
    'Ball and plug valves for pipes',
  ];
  const requests: string[] = [];
  const now = new Date();
  const MonthId = Number(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7).replace('-', ''));
  const result = await reverseUk(
    { country: 'GB', hsCode: '848180', keyword: 'ball valves', product: 'Sensitive Brand', signal: AbortSignal.timeout(3500) },
    async (value) => {
      const url = String(value);
      requests.push(url);
      if (url.includes('Commodity?'))
        return Response.json({
          value: catalog.map((description, i) => ({
            CommodityId: i + 1,
            Hs6Code: '848180',
            Cn8Code: '8481800' + i,
            Cn8LongDescription: description,
          })),
        });
      const CommodityId = Number(/eq%20(\d+)%20/.exec(url)![1]);
      return Response.json({ value: [{ CommodityId, MonthId, TraderId: 23, Trader: { TraderId: 23, CompanyName: 'Buyer Ltd' } }] });
    },
  );
  expect(result.rows.map((r) => r.hsCode)).toEqual(['84818000', '84818001', '84818002', '84818005']);
  expect(result.rows.every((r) => r.scope === 'CATEGORY')).toBe(true);
  expect(requests.join(',')).not.toMatch(/sensitive|brand|ball|valves/i);
});
