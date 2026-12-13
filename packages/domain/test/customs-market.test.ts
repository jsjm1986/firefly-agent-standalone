import { describe, expect, it, vi } from 'vitest';
import { inspectCustomsMarket } from '../src/intelligence/customs-market.js';

const input = { country: 'BR', hsCode: '854610', signal: new AbortController().signal };
const iso = (n: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + n, 1)).toISOString().slice(0, 7);
};
const entry = (n: number, changes = {}) => ({
  subHeadingCode: '854610',
  year: iso(n).slice(0, 4),
  monthNumber: iso(n).slice(5),
  metricCIF: '203135',
  metricFOB: '162141',
  metricKG: '89155',
  ...changes,
});
const common = { typeCode: 'C', freqCode: 'M', classificationSearchCode: 'HS', isOriginalClassification: true };
const periods = [
  { ...common, reporterCode: 704, period: 202312 },
  { ...common, reporterCode: 156, period: 202412 },
];
const un = (mirror = false, changes = {}) => ({
  ...common,
  period: mirror ? '202412' : '202312',
  reporterCode: mirror ? 156 : 704,
  partnerCode: mirror ? 704 : 0,
  partner2Code: 0,
  flowCode: mirror ? 'X' : 'M',
  customsCode: 'C00',
  motCode: 0,
  cmdCode: '854610',
  primaryValue: mirror ? 1937472 : 261525.438,
  netWgt: mirror ? 936967 : null,
  ...changes,
});
const response = (data: unknown) => Response.json({ data });
describe('月度海关市场取证', () => {
  it('核验巴西 SH6 月度进口的计价、重复月份、未来月份及数值边界', async () => {
    const fetcher = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) =>
      response({
        list: [
          entry(-2),
          entry(-1, { metricKG: null }),
          entry(0),
          entry(1),
          entry(-3, { metricCIF: '-1' }),
          entry(-4, { subHeadingCode: '841370' }),
          entry(-5),
          entry(-5),
          entry(-6, { metricCIF: '0', metricKG: '0' }),
        ],
      }),
    );
    const out = await inspectCustomsMarket(input, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toMatchObject({
      flow: 'import',
      monthDetail: true,
      filters: [{ filter: 'subHeading', values: ['854610'] }],
      details: ['subHeading'],
    });
    expect(out.series).toMatchObject([
      {
        mirror: false,
        partner: 'WORLD',
        months: [
          { month: iso(-6), usd: 0, kg: 0 },
          { month: iso(-2), usd: 203135, kg: 89155 },
          { month: iso(-1), usd: 203135 },
        ],
      },
    ]);
    expect(out.series[0]!.months.at(-1)?.kg).toBeUndefined();
    expect(out.gaps.join('')).toContain('重复');
  });
  it('从已发布目录分别核实越南进口与中国对越出口，仅保留该流向和 HS6，链接可追溯', async () => {
    const fetcher = vi.fn(async (raw: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(raw));
      if (url.pathname.includes('getDA')) return response([...periods, { ...common, reporterCode: 704, period: 209901 }]);
      return response([un(false), un(true), un(false, { cmdCode: '854620' }), un(true, { partnerCode: 76 })]);
    });
    const out = await inspectCustomsMarket({ ...input, country: 'vn' }, fetcher);
    expect(out.series).toMatchObject([
      { mirror: false, partner: 'WORLD', months: [{ month: '2023-12', usd: 261525.438 }] },
      { mirror: true, partner: 'CN', months: [{ month: '2024-12', usd: 1937472, kg: 936967 }] },
    ]);
    expect(out.series[1]?.url).toContain('partnerCode=704');
    expect(out.series[1]?.url).toContain('flowCode=X');
    expect(out.gaps.join('')).toMatch(/出口镜像.*历史/);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it.each([
    { motCode: 1 },
    { customsCode: 'C01' },
    { partner2Code: 76 },
    { reporterCode: 76 },
    { period: '202311' },
    { freqCode: 'A' },
    { primaryValue: null },
    { flowCode: 'X' },
    { partnerCode: 156 },
    { cmdCode: '854620' },
  ])('排除错误口径 %o', async (bad) => {
    const out = await inspectCustomsMarket({ ...input, country: 'VN' }, async (u) =>
      response(String(u).includes('getDA') ? [periods[0]] : [un(false, bad)]),
    );
    expect(out.series).toEqual([]);
    expect(out.gaps.length).toBeGreaterThan(0);
  });
  it('巴西本地接口不可用时可降级到 UN 同一商品，估算重量不作真实重量', async () => {
    const out = await inspectCustomsMarket({ ...input, hsCode: '010121' }, async (raw) => {
      const url = String(raw);
      if (url.includes('mdic')) throw new Error();
      if (url.includes('getDA')) return response([{ ...common, reporterCode: 76, period: 202312 }]);
      return response([un(false, { reporterCode: 76, cmdCode: '010121', isNetWgtEstimated: true, netWgt: 123 })]);
    });
    expect(out.series[0]?.months).toEqual([{ month: '2023-12', usd: 261525.438 }]);
    expect(out.gaps.join('')).toContain('Comex Stat');
  });
  it('限制额外查询并保留部分成功结果，不用 0 填补限流月份', async () => {
    const out = await inspectCustomsMarket({ ...input, country: 'VN' }, async (raw) => {
      const u = String(raw);
      if (u.includes('getDA')) return response(periods);
      if (u.includes('flowCode=M')) return new Response(null, { status: 429, headers: { 'Retry-After': '90' } });
      return response([un(true)]);
    });
    expect(out.series).toMatchObject([{ mirror: true, months: [{ usd: 1937472 }] }]);
    expect(out.gaps.join('')).toContain('限流');
  });
  it('异常编码与取消的请求不外查', async () => {
    const fetcher = vi.fn(async () => response([]));
    for (const change of [{ country: 'ZZ' }, { hsCode: '01010' }, { hsCode: 'AB1234' }, { signal: AbortSignal.abort() }])
      expect((await inspectCustomsMarket({ ...input, ...change }, fetcher)).series).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
