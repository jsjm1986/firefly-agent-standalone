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
