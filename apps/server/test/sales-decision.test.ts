import { describe, expect, it } from 'vitest';
import { commercialReadiness } from '../src/workflows/profile-readiness.js';
import { categoryMarkets } from '../src/workflows/category-markets.js';
import { buyerNameRelevance } from '../src/workflows/historical-buyers.js';
import { strategyForText, reviewDate } from '../src/workflows/response-strategy.js';
import {
  assertSalesRecipient,
  chooseSalesChannel,
  customerSalesPlan,
  salesBasis,
  purchaseChecks,
  decideSales,
  type SalesContext,
} from '../src/workflows/sales-decision.js';
import type { Claim, Customer, CustomerChannel } from '../src/db/types.js';
import type { PurchaseRecord, SupplyTrace } from '@firefly/shared';
import { marketMatchBlocker } from '../src/workflows/market-selection.js';
import type { ProcurementReader } from '../src/workflows/procurement-evidence.js';

const product = '数据清洗服务';
const fact = (category: string, claimText: string, extra: Partial<Claim> = {}) =>
  ({
    product,
    category,
    claimText,
    evidenceSourceId: 'source',
    evidenceExcerpt: claimText,
    status: 'APPROVED',
    sensitive: false,
    ...extra,
  }) as Claim;
const base = [fact('CORE_PRODUCT', product), fact('APPLICATION', '用于零售企业数据分析')];
const facts = [...base, fact('交付', '支持私有化部署，交付周期 2 周', { sensitive: true }), fact('案例', '支持多语数据集成')];
const customer = {
  legalName: 'Alpha Ltd',
  countryCode: 'GB',
  domain: 'alpha.co.uk',
  status: 'READY_FOR_OUTREACH',
  profile: { linkedProducts: [product] },
} as Customer;
const ctx: SalesContext = { facts, targets: [{ country: 'GB', product, reportId: 'R' }], traces: [] };
const mailbox = 'head@alpha.co.uk';
function trace(): SupplyTrace {
  return {
    country: 'GB',
    product,
    reportId: 'R',
    candidates: [
      {
        company: 'Alpha Ltd',
        website: 'https://alpha.co.uk',
        priority: 'CHECK',
        identityChecked: true,
        review: { fit: 'POTENTIAL', demand: 'CURRENT', missing: [] },
        buyerLink: { evidence: 'RFQ', people: [{ mail: 'CHECKED', email: mailbox }] },
      },
    ],
  } as unknown as SupplyTrace;
}
describe('从企业原文到客户动作', () => {
  it('用途可用于研究，核准公开价值和交付依据才可自动开发，询价另查条款', () => {
    expect(commercialReadiness(base, product, false, false)).toMatchObject({
      research: true,
      matching: false,
      outreach: false,
      quotation: false,
    });
    expect(
      commercialReadiness(
        [...base, fact('交付', '交付周期未知'), fact('案例', '支持多语翻译', { product: '其他产品' })],
        product,
        true,
        true,
      ).outreach,
    ).toBe(false);
    expect(commercialReadiness(facts, product, true, false)).toMatchObject({ outreach: true, quotation: false });
    expect(commercialReadiness(facts, product, true, true).quotation).toBe(true);
    expect(commercialReadiness([...base, ...facts.slice(2).map((f) => ({ ...f, sensitive: true }))], product, true, true).outreach).toBe(
      false,
    );
  });
  it('主动开发、资料不足和暂停市场分别处理', () => {
    expect(decideSales(ctx, customer).route).toBe('PROSPECT');
    expect(decideSales({ ...ctx, facts: base }, customer).route).toBe('REVIEW');
    expect(decideSales({ ...ctx, registered: ctx.targets, targets: [] }, customer).route).toBe('HOLD');
  });
  it('工作台仅披露同一买方、产品、有效市场的负责人证据，历史名录与当前需求分开', () => {
    const t = trace();
    const check = () => purchaseChecks({ ...ctx, traces: [t] }, customer)[0]!;
    expect(check().demand).toBe('有在期依据');
    expect(check().people[0]?.mail).toContain('收件待核');
    t.candidates[0]!.buyerLink!.evidence = 'IMPORT_LIST';
    t.candidates[0]!.review!.demand = 'HISTORY';
    expect(check().demand).toBe('仅历史记录');
    t.stale = true;
    expect(check()).toMatchObject({ people: [], demand: '待核验' });
    t.stale = false;
    t.candidates[0]!.website = 'https://alpha.io';
    expect(check().people).toEqual([]);
    t.product = '其他服务';
    expect(check()).toBeUndefined();
  });
  it('同买方、在期项目和有效个人工作邮箱一一对应，审批前重读地址', () => {
    const t = trace();
    const plan = () => decideSales({ ...ctx, traces: [t] }, customer);
    const channels = ['other@alpha.co.uk', mailbox].map(
      (address, i) => ({ address, type: 'EMAIL', id: String(i), verificationStatus: 'VERIFIED' }) as CustomerChannel,
    );
    expect(plan()).toMatchObject({ route: 'RFQ', address: mailbox });
    expect(chooseSalesChannel(plan(), channels)?.id).toBe('1');
    expect(chooseSalesChannel({ route: 'PROSPECT', reason: '' }, channels)).toBeUndefined();
    expect(() => assertSalesRecipient(plan(), channels[0]!.address)).toThrow('负责人');
    t.candidates[0]!.buyerLink!.people[0]!.mail = 'DOMAIN';
    expect(plan().route).toBe('HOLD');
    t.candidates[0]!.buyerLink!.people[0]!.mail = 'CHECKED';
    t.candidates[0]!.website = 'https://beta.co.uk';
    expect(plan().route).toBe('HOLD');
    t.stale = true;
    expect(() => assertSalesRecipient(plan(), mailbox)).toThrow('过期');
  });
  it('进口名录进入培育，不当成首联或当前需求，其他产品的项目不串用', () => {
    const t = trace();
    const c = t.candidates[0]!;
    c.review!.demand = 'HISTORY';
    c.buyerLink!.evidence = 'IMPORT_LIST';
    expect(decideSales({ ...ctx, traces: [t] }, customer).route).toBe('NURTURE');
    t.product = '其他产品';
    expect(decideSales({ ...ctx, traces: [t] }, customer).route).toBe('PROSPECT');
    expect(buyerNameRelevance('Alpha Pumps Ltd', 'industrial heat pumps')).toBeGreaterThan(
      buyerNameRelevance('Industrial Ltd', 'industrial heat pumps'),
    );
  });
  it('采购反馈按来信日期处理月底、半年、引用、冲突及退订', () => {
    const when = '2026-08-31T10:00:00Z';
    expect(strategyForText('半年后再联系', when)?.dueAt).toBe('2027-02-28T10:00:00.000Z');
    expect(strategyForText('Please contact me in six months.', when)?.dueAt).toBe('2027-02-28T10:00:00.000Z');
    expect(reviewDate('Thanks\n> contact me in six months', when)).toBeUndefined();
    expect(reviewDate('check back in 2 weeks or follow up in 3 weeks', when)).toBeUndefined();
    expect(strategyForText('unsubscribe, contact me in six months', when)).toBeUndefined();
    expect(strategyForText('We are testing another option', when)?.action).toBe('wait');
    expect(strategyForText('We are happy with our supplier.', when)?.action).toBe('wait');
    expect(strategyForText('Please send certificates', when)?.next).toContain('有效期');
    expect(strategyForText('Please quote for a new project', when)?.action).toBe('reply');
  });
  it('官方品类补查校验来源、国家、税号和日期，不能授权另一个国家或绕过卖方资料', async () => {
    const row = {
      country: 'CA',
      period: 'YEAR',
      kind: 'SHIPMENT',
      origin: 'PUBLIC',
      buyer: 'Buyer A',
      scope: 'CATEGORY',
      date: '2025',
      ref: 'CID-1',
      hsCode: '848180',
      url: 'https://ised-isde.canada.ca/app/ixb/cid-bdic/productReport.html?hsCode=848180',
    } as PurchaseRecord;
    const list = async (rows: PurchaseRecord[]) =>
      categoryMarkets(
        { inspectHistoricalBuyers: async () => ({ rows, gaps: [] }) } as unknown as ProcurementReader,
        '848180',
        ['CA'],
        new Date('2026-01-01'),
      );
    const categories = await list([row, row]);
    expect(categories).toMatchObject([{ count: 1, latestPeriod: '2025', countryCode: 'CA' }]);
    expect(
      await list([
        { ...row, date: '2031' },
        { ...row, hsCode: '111111' },
        { ...row, date: '2019' },
        { ...row, url: row.url.replace('.ca/', '.ca.example/') },
        { ...row, country: 'GB' },
      ]),
    ).toEqual([]);
    const report = {
      modelMode: 'live',
      analysis: { categoryMarkets: categories, sourceStatus: 'TO_CONFIRM' },
      scope: { hsCode: '848180' },
    } as Parameters<typeof marketMatchBlocker>[0];
    expect(marketMatchBlocker(report, 'CA')).toBeUndefined();
    expect(marketMatchBlocker(report, 'GB')?.code).toBe('MARKET_SOURCE_REQUIRED');
    report.scope['informationReadiness'] = { state: 'EXPLORATORY' };
    expect(marketMatchBlocker(report, 'CA')?.code).toBe('MARKET_PRODUCT_EVIDENCE_REQUIRED');
  });
});

describe('跨行业销售约束', () => {
  it('历史采购不会因标点和公司后缀变化降级成普通开发；集团同域名不可合并', () => {
    const t = trace(),
      c = t.candidates[0]!;
    c.review!.demand = 'HISTORY';
    c.buyerLink!.evidence = 'IMPORT_LIST';
    c.purchases = {
      rows: [],
      gaps: [],
      checkedAt: '2026-01-02',
      cycle: { state: 'UPCOMING', reviewAt: '2027-01-02' } as NonNullable<typeof c.purchases>['cycle'],
    };
    const context = { ...ctx, traces: [t] };
    expect(customerSalesPlan(context, { ...customer, legalName: 'Alpha Limited.' }).products[0]).toMatchObject({
      route: 'NURTURE',
      reviewAt: '2027-01-02',
    });
    expect(decideSales(context, { ...customer, legalName: 'Alpha Europe Ltd' }).route).toBe('HOLD');
    expect(purchaseChecks(context, { ...customer, legalName: 'Alpha Europe Ltd' })[0]?.people).toEqual([]);
    expect(decideSales({ ...context, blockedCountries: ['GB'] }, customer).route).toBe('HOLD');
  });
  it('一条交期不能充当公开优势，货物与服务都需要可核对的独立卖点', () => {
    for (const name of [product, '工业阀门', '定制研发', '物流服务']) {
      const items = [...base, fact('交付', '交付周期 7 天')].map((f) => ({ ...f, product: name }));
      expect(commercialReadiness(items, name, true, true).outreach).toBe(false);
      expect(commercialReadiness([...items, { ...fact('案例', '支持多语验收报告'), product: name }], name, true, true).outreach).toBe(true);
    }
  });
  it('同客户多产品分别核对，多个项目不借用同一邮箱；项目变动撤回旧审批依据', () => {
    const t = trace(),
      context = { ...ctx, traces: [t] };
    const plan = customerSalesPlan(context, { ...customer, profile: { linkedProducts: [product, '物流服务'] } });
    expect(plan.decision.route).toBe('HOLD');
    expect(plan.products.map((p) => p.route)).toEqual(['RFQ', 'REVIEW']);
    expect(decideSales({ ...ctx, traces: [t, trace()] }, customer).route).toBe('HOLD');
    const fingerprint = () =>
      salesBasis(context, customer, decideSales(context, customer), { id: 'a', address: mailbox } as CustomerChannel);
    const a = fingerprint();
    t.candidates[0]!.buyerLink!.evidenceUrl = 'https://alpha.co.uk/project2';
    expect(fingerprint()).not.toBe(a);
  });
  it('丢单原因只影响同一客户和产品', () => {
    const outcomes = [
      { customerId: 'a', title: product, demandSummary: '', lostReason: '预算不足', status: 'LOST', updatedAt: '2026-01-01' },
    ];
    expect(decideSales({ ...ctx, outcomes }, { ...customer, id: 'a' }).reason).toContain('预算');
    expect(decideSales({ ...ctx, outcomes }, { ...customer, id: 'b' }).route).toBe('PROSPECT');
  });
  it('当前报价、证书与后续复查同时保留，未来请求、退订和历史引用不能触发即时报价', () => {
    const at = '2026-08-31T10:00:00Z';
    for (const s of ['请今天报价，两个月后再联系。', 'Please send a quotation today and follow up in two months.']) {
      expect(strategyForText(s, at)).toMatchObject({ action: 'reply', quote: true, dueAt: '2026-10-31T10:00:00.000Z' });
    }
    expect(strategyForText('请报价并提供证书和样品，两个月后再联系', at)?.tasks).toHaveLength(3);
    expect(strategyForText('下个月再报价', at)?.action).toBe('wait');
    expect(strategyForText('Unsubscribe. Please quote today', at)).toBeUndefined();
    expect(strategyForText('Subject: Please quote today\nfollow up in two months', at)?.action).toBe('wait');
    expect(reviewDate('contact us on 2025-01-01', at)).toBeUndefined();
  });
});

it('总联络地址仅展示同域、同国、近期可回查的转接线索，不能补作采购人或自动首联', () => {
  const t = trace(),
    c = t.candidates[0]!,
    context = { ...ctx, traces: [t] };
  c.buyerLink!.evidence = 'IMPORT_LIST';
  c.buyerLink!.people = [];
  c.review!.demand = 'HISTORY';
  const source = 'https://alpha.co.uk/about';
  const known = {
    kind: 'PUBLIC_INBOX',
    email: 'sales@alpha.co.uk',
    countryCode: 'GB',
    sourceUrl: source,
    sourceExcerpt: 'Sales',
    anchorUrl: source,
    checkedAt: new Date().toISOString(),
    mx: 'FOUND',
  } as const;
  c.findings = [
    known,
    { ...known, email: 'sales@beta.co.uk' },
    { ...known, mx: 'UNKNOWN' },
    { ...known, checkedAt: '2000-01-01' },
    { ...known, countryCode: 'DE' },
    { ...known, purpose: 'PROJECT_ONLY' },
  ];
  const plan = customerSalesPlan(context, customer);
  expect(plan.checks[0]?.switchboards).toEqual([expect.objectContaining({ address: known.email })]);
  expect(plan.checks[0]?.people).toEqual([]);
  expect(plan.decision.route).toBe('NURTURE');
  t.stale = true;
  expect(customerSalesPlan(context, customer).checks[0]?.switchboards).toEqual([]);
});
