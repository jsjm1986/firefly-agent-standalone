import { it, expect, vi } from 'vitest';
import type { PurchaseRecord, SupplyTrace, CustomsMarket } from '@firefly/shared';
import {
  purchaseCycle,
  historyOf,
  orderCycles,
  traceTransactions,
  customsSnapshot,
  purchaseSource,
} from '../src/workflows/purchase-history.js';
import { eligibleAddresses, hunterVerifier, verifyAddresses } from '../src/workflows/mailbox-check.js';

const now = Date.parse('2026-10-21');
const dates = ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01'];
const order = (date: string): PurchaseRecord => ({
  kind: 'CONTRACT',
  origin: 'PUBLIC',
  country: 'GB',
  date,
  buyer: 'Alpha',
  supplier: 'Beta',
  product: 'Consulting',
  url: 'https://agency.gov.uk/tender',
  scope: 'PRODUCT',
  ref: 'PO-' + date,
});

it('同日分批去重、离群间隔和缺数据不推测，过期窗口不自动滚至下个周期', () => {
  expect(purchaseCycle('CONTRACT', [...dates, dates[0]!], now)).toMatchObject({ intervalDays: 31, state: 'REVIEW', dates });
  expect(purchaseCycle('CONTRACT', dates, Date.parse('2026-10-10'))?.state).toBe('UPCOMING');
  expect(purchaseCycle('CONTRACT', dates, Date.parse('2026-12-10'))?.state).toBe('EXPIRED');
  expect(purchaseCycle('CONTRACT', [...dates.slice(0, 2), dates[0]!, '2030-01-01'], now)).toBeUndefined();
  expect(purchaseCycle('CONTRACT', [dates[0]!, ...dates.slice(2)], now)).toBeUndefined();
});
it('买方、国家、单据号与买卖方向一致，排除授标、非公开补充、零部件和同单冲突', () => {
  const make = (rows: PurchaseRecord[]) => historyOf(rows, 'Alpha', 'GB', [], now);
  expect(make(dates.map(order)).cycle?.state).toBe('REVIEW');
  expect(make(dates.map((d) => ({ ...order(d), ref: 'one' }))).rows).toEqual([]);
  for (const patch of [
    { buyer: 'Other' },
    { supplier: 'Alpha' },
    { country: 'BR' },
    { scope: 'CATEGORY' },
    { origin: 'DOCUMENT' },
    { kind: 'AWARD' },
  ])
    expect(make(dates.map((d) => ({ ...order(d), ...patch }) as PurchaseRecord)).cycle).toBeUndefined();
  const { origin: _, scope: __, ...base } = order(dates[0]!);
  const input = { ...base, companyId: '31001' };
  expect(purchaseSource.safeParse(input).success).toBe(true);
  for (const extra of [
    { origin: 'PUBLIC' },
    { url: 'http://localhost' },
    { amount: 100 },
    { url: 'https://docs.org/?token=x' },
    { supplier: 'Alpha' },
  ])
    expect(purchaseSource.safeParse({ ...input, ...extra }).success).toBe(false);
});
it('本方真实履约按同客户同商品最终出运日估计复购，拆批和未交付订单不重复计次', () => {
  const orders = dates.map((date) => ({
    customerId: 'c',
    shipped: true,
    goods: [{ description: 'Cable' }, { description: 'Cable' }],
    entries: [
      { type: 'SHIPMENT', final: false, occurredOn: '2026-01-01' },
      { type: 'SHIPMENT', final: true, occurredOn: date },
    ],
  }));
  expect(orderCycles(orders as never, now)).toMatchObject([{ customerId: 'c', product: 'Cable', cycle: { dates, state: 'REVIEW' } }]);
  expect(orderCycles(orders.map((o, i) => ({ ...o, customerId: String(i % 2) })) as never, now)).toEqual([]);
  expect(orderCycles(orders.map((o, i) => ({ ...o, shipped: i < 2 })) as never, now)).toEqual([]);
});
it('滚动读取新合同时保留旧合同，项目买方与供货企业的采购历史分别统计', async () => {
  const trace = {
    reportId: 't',
    country: 'GB',
    buyer: 'Alpha',
    product: 'Consulting',
    candidates: [{ company: 'Beta', priority: 'CHECK', evidence: [] }],
  } as unknown as SupplyTrace;
  const reader = { inspectBuyerTransactions: vi.fn(async () => ({ rows: [order(dates[3]!)], gaps: [] })) };
  const prior = { ...trace, buyerPurchases: historyOf(dates.slice(0, 3).map(order), 'Alpha', 'GB', [], now) };
  await traceTransactions([trace], reader, {}, [], 0, new Map(), [prior]);
  expect(trace.buyerPurchases?.rows).toHaveLength(4);
  expect(trace.candidates[0]!.purchases?.rows).toHaveLength(0);
});
it('国别月度统计复用以日期和 HS 为界，数据中断保留上轮且不冒充已刷新', async () => {
  const old: CustomsMarket = {
    country: 'BR',
    hsCode: '841370',
    checkedAt: new Date().toISOString(),
    gaps: [],
    series: [{ source: 'API', partner: 'WORLD', mirror: false, url: 'https://example.org', months: [{ month: '2025-01', usd: 500 }] }],
  };
  const inspectCustomsMarket = vi.fn(async () => {
    throw Error('missing');
  });
  const scan = (hs: string) => customsSnapshot({ inspectCustomsMarket }, ['BR'], hs, [old], 0);
  expect(await scan('')).toEqual([]);
  expect(await scan('841370')).toEqual([old]);
  expect(inspectCustomsMarket).not.toHaveBeenCalled();
  expect((await scan('841371'))[0]?.series).toEqual([]);
  old.checkedAt = '2020-02-01';
  const saved = (await scan('841370'))[0]!;
  expect(saved.checkedAt).toBe(old.checkedAt);
  expect(saved.gaps.join('')).toContain('保留上次');
});
it('显式选中且官网列名的邮箱才提交，退信、跨企业和泛收地址不能成为可投递证明', async () => {
  const email = 'anna@alpha.co.uk';
  const rows = [
    {
      candidates: [
        {
          priority: 'CHECK',
          identityChecked: true,
          website: 'https://alpha.co.uk',
          company: 'Alpha',
          country: 'GB',
          assurance: [
            {
              job: 'CORROBORATED',
              mail: 'DOMAIN',
              email,
              name: 'Anna Jones',
              urls: ['https://alpha.co.uk/team'],
              checkedAt: new Date().toISOString(),
            },
            {
              job: 'LISTED',
              mail: 'DOMAIN',
              email: 'contact@alpha.co.uk',
              name: 'Anna Jones',
              urls: ['https://alpha.co.uk/team'],
              checkedAt: new Date().toISOString(),
            },
            {
              job: 'LISTED',
              mail: 'DOMAIN',
              email: 'lisa@another.org',
              name: 'Lisa Jones',
              urls: ['https://alpha.co.uk/team'],
              checkedAt: new Date().toISOString(),
            },
            { job: 'CONFLICT', mail: 'DOMAIN', email: 'other@alpha.co.uk' },
            { job: 'LISTED', mail: 'BOUNCED', email: 'blocked@alpha.co.uk' },
          ],
        },
      ],
    },
  ] as SupplyTrace[];
  expect([...eligibleAddresses(rows)]).toEqual([email]);
  const good = {
    email,
    status: 'valid',
    smtp_check: true,
    smtp_server: true,
    verification: { date: new Date().toISOString().slice(0, 10), status: 'valid' },
    accept_all: false,
    block: false,
    webmail: false,
    mx_records: true,
    disposable: false,
  };
  const request = vi.fn(async () => Response.json({ data: good }));
  const check = hunterVerifier('test', request);
  expect((await verifyAddresses(rows, [], check)).size).toBe(0);
  expect((await verifyAddresses(rows, [email, email, 'unrelated@other.org'], check)).get(email)?.status).toBe('VALID');
  expect(request).toHaveBeenCalledTimes(1);
  for (const [patch, result] of [
    [{ accept_all: true }, 'RISKY'],
    [{ email: 'b@other.net' }, 'UNKNOWN'],
    [{ status: 'invalid' }, 'INVALID'],
    [{ block: true }, 'UNKNOWN'],
    [{ smtp_check: null }, 'UNKNOWN'],
    [{ smtp_server: false }, 'UNKNOWN'],
    [{ verification: null }, 'UNKNOWN'],
    [{ verification: { date: '2020-01-01', status: 'valid' } }, 'UNKNOWN'],
    [{ verification: { date: '2099-01-01', status: 'valid' } }, 'UNKNOWN'],
    [{ verification: { date: new Date().toISOString().slice(0, 10), status: 'invalid' } }, 'UNKNOWN'],
  ] as const) {
    expect((await hunterVerifier('test', async () => Response.json({ data: { ...good, ...patch } }))(email)).status).toBe(result);
  }
});

it('外部核验遇到处理中可重查，沿用服务实际检查日并且不在网址泄露密钥', async () => {
  const email = 'lena@alpha.co.uk',
    key = 'demo-token-for-test';
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const request = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({
      data: {
        email,
        status: 'valid',
        mx_records: true,
        smtp_server: true,
        smtp_check: true,
        block: false,
        disposable: false,
        webmail: false,
        accept_all: false,
        verification: { date: day, status: 'valid' },
      },
    }),
  );
  request.mockResolvedValueOnce(new Response(null, { status: 202 }));
  expect(await hunterVerifier(key, request as typeof fetch)(email)).toMatchObject({ status: 'VALID', checkedAt: day + 'T00:00:00.000Z' });
  expect(request).toHaveBeenCalledTimes(2);
  for (const [url, opts] of request.mock.calls) {
    expect(String(url)).not.toContain(key);
    expect(new Headers(opts?.headers).get('X-API-KEY')).toBe(key);
  }
});
