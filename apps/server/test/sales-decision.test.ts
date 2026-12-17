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
  salesDraftHint,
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
    expect(decideSales(ctx, customer)).toMatchObject({ route: 'PROSPECT', product });
    expect(decideSales(ctx, customer).block).toBeUndefined();
    expect(decideSales({ ...ctx, facts: base }, customer)).toMatchObject({ route: 'REVIEW', block: 'PROFILE_NOT_READY' });
    expect(decideSales({ ...ctx, registered: ctx.targets, targets: [] }, customer)).toMatchObject({
      route: 'HOLD',
      block: 'MARKET_NOT_CONFIRMED',
    });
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
    const context = { ...ctx, traces: [t] };
    const plan = () => decideSales(context, customer);
    const channels = ['other@alpha.co.uk', mailbox].map(
      (address, i) => ({ address, type: 'EMAIL', id: String(i), verificationStatus: 'VERIFIED' }) as CustomerChannel,
    );
    expect(plan()).toMatchObject({ route: 'RFQ', address: mailbox });
    expect(plan().block).toBeUndefined();
    expect(chooseSalesChannel(plan(), channels)?.id).toBe('1');
    expect(chooseSalesChannel({ route: 'PROSPECT', reason: '' }, channels)).toBeUndefined();
    expect(() => assertSalesRecipient(plan(), channels[0]!.address)).toThrow('负责人');
    const rfqBasis = salesBasis(context, customer, plan(), channels[1]!);
    t.candidates[0]!.buyerLink!.people[0]!.mail = 'DOMAIN';
    expect(plan()).toMatchObject({ route: 'HOLD', block: 'RFQ_INCOMPLETE' });
    t.candidates[0]!.buyerLink!.people[0]!.mail = 'CHECKED';
    t.candidates[0]!.website = 'https://beta.co.uk';
    expect(plan()).toMatchObject({ route: 'HOLD', block: 'IDENTITY_CONFLICT' });
    t.stale = true;
    expect(plan()).toMatchObject({ route: 'PROSPECT' });
    expect(plan().address).toBeUndefined();
    expect(plan().evidence).toBeUndefined();
    expect(() => assertSalesRecipient(plan(), mailbox)).not.toThrow();
    expect(salesBasis(context, customer, plan(), channels[1]!)).not.toBe(rfqBasis);
  });
  it('进口名录作为主动开发依据，不当成首联或当前需求，其他产品的项目不串用', () => {
    const t = trace();
    const c = t.candidates[0]!;
    c.review!.demand = 'HISTORY';
    c.buyerLink!.evidence = 'IMPORT_LIST';
    const decision = decideSales({ ...ctx, traces: [t] }, customer);
    expect(decision).toMatchObject({ route: 'PROSPECT', evidence: { basis: ['品类进口名录'], tenders: [] } });
    expect(decision.address).toBeUndefined();
    expect(decision.reason).toContain('不得声称');
    t.product = '其他产品';
    const other = decideSales({ ...ctx, traces: [t] }, customer);
    expect(other.route).toBe('PROSPECT');
    expect(other.evidence).toBeUndefined();
    expect(buyerNameRelevance('Alpha Pumps Ltd', 'industrial heat pumps')).toBeGreaterThan(
      buyerNameRelevance('Industrial Ltd', 'industrial heat pumps'),
    );
  });
  it('相互冲突的采购证据仍暂停首联', () => {
    const t = trace();
    t.candidates[0]!.review!.demand = 'CONFLICT';
    expect(decideSales({ ...ctx, traces: [t] }, customer)).toMatchObject({ route: 'HOLD', block: 'DEMAND_CONFLICT' });
  });
  it('我方产品依据不完整的研究暂停单独标记', () => {
    const t = trace();
    t.candidates[0]!.sourcingReview = { sellerReady: false, route: 'PAUSE' } as NonNullable<
      (typeof t.candidates)[number]['sourcingReview']
    >;
    expect(decideSales({ ...ctx, traces: [t] }, customer)).toMatchObject({ route: 'HOLD', block: 'SELLER_EVIDENCE_GAP' });
  });
  it('投标记录只认公开或引用来源，我方附件不计入依据', () => {
    const t = trace();
    const c = t.candidates[0]!;
    c.review = { fit: 'REVIEW', demand: 'UNKNOWN', missing: ['x'] };
    c.buyerLink = { evidence: 'NONE', people: [] };
    c.evidence = [{ origin: 'REFERENCE', role: 'BIDDER' }] as unknown as typeof c.evidence;
    t.buyer = 'Da Nang PC';
    t.demands = [{ noticeId: 'T-1', title: 'Open tender', url: 'https://example.test/t1', deadline: '2099-01-01' }];
    const decision = decideSales({ ...ctx, traces: [t] }, customer, new Date('2026-12-17T00:00:00Z'));
    expect(decision).toMatchObject({ route: 'PROSPECT', evidence: { basis: ['历史投标/授标'] } });
    expect(decision.evidence?.tenders.map((x) => x.noticeId)).toEqual(['T-1']);
    c.evidence = [{ origin: 'DOCUMENT', role: 'BIDDER' }] as unknown as typeof c.evidence;
    expect(decideSales({ ...ctx, traces: [t] }, customer, new Date('2026-12-17T00:00:00Z')).evidence).toBeUndefined();
  });
  it('过期证据不作依据，但排除规则无论新旧都暂停首联', () => {
    const t = trace();
    t.stale = true;
    t.candidates[0]!.excludedByRule = true;
    expect(decideSales({ ...ctx, traces: [t] }, customer)).toMatchObject({
      route: 'HOLD',
      block: 'CUSTOMER_EXCLUDED',
      reason: '该客户在排除、暂缓或限制联系名单中，请核对后再联系',
    });
    const plain = trace();
    plain.stale = true;
    expect(decideSales({ ...ctx, traces: [plain] }, customer).route).toBe('PROSPECT');
  });
  it('排除规则命中的有效证据同样暂停首联', () => {
    const t = trace();
    t.candidates[0]!.excludedByRule = true;
    expect(decideSales({ ...ctx, traces: [t] }, customer)).toMatchObject({
      route: 'HOLD',
      block: 'CUSTOMER_EXCLUDED',
      reason: '该客户在排除、暂缓或限制联系名单中，请核对后再联系',
    });
  });
  it('核验中的客户先完成核验，证据保留待生效', () => {
    const verifying = { ...customer, status: 'VERIFYING' } as Customer;
    const d = decideSales({ ...ctx, traces: [trace()] }, verifying);
    expect(d).toMatchObject({ route: 'REVIEW', block: 'CUSTOMER_VERIFYING', product });
    expect(d.reason).toContain('核验');
    const active = decideSales({ ...ctx, traces: [trace()] }, { ...customer, status: 'ACTIVE' } as Customer);
    expect(active.block).not.toBe('CUSTOMER_VERIFYING');
  });

  it('同产品同国家的采购证据跨报告版本沿用', () => {
    const t = { ...trace(), reportId: 'OLD' };
    const decision = decideSales({ ...ctx, traces: [t] }, customer);
    expect(decision).toMatchObject({ route: 'RFQ', address: mailbox });
  });
  it('同国同产品的公开招标可作为有同类历史证据企业的联系背景', () => {
    const vnCustomer = {
      legalName: 'Truong Viet JSC',
      countryCode: 'VN',
      domain: 'truongviet.test',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: [product] },
    } as Customer;
    const vnCtx: SalesContext = {
      facts,
      targets: [{ country: 'VN', product, reportId: 'R' }],
      traces: [
        {
          country: 'VN',
          product,
          reportId: 'R',
          buyer: 'Da Nang PC',
          demands: [
            { noticeId: 'IB-131', title: 'Gói thầu 131', url: 'https://example.test/131', deadline: '2026-12-28' },
            { noticeId: 'IB-130', title: 'Gói thầu 130', url: 'https://example.test/130', deadline: '2026-12-28' },
          ],
          candidates: [
            {
              company: 'Truong Viet JSC',
              website: 'https://truongviet.test',
              priority: 'CHECK',
              identityChecked: true,
              review: { fit: 'REVIEW', demand: 'HISTORY', missing: ['x'] },
              buyerLink: { evidence: 'IMPORT_LIST', people: [] },
            },
          ],
        } as unknown as SupplyTrace,
      ],
    };
    const early = decideSales(vnCtx, vnCustomer, new Date('2026-12-17T00:00:00Z'));
    expect(early.route).toBe('PROSPECT');
    expect(early.evidence?.basis).toEqual(['品类进口名录']);
    expect(early.evidence?.tenders.map((t) => t.noticeId)).toEqual(['IB-130', 'IB-131']);
    expect(early.evidence?.tenders[0]?.owner).toBe('Da Nang PC');
    const hint = salesDraftHint(early);
    expect(hint).toContain('Gói thầu 130');
    expect(hint).toContain('询问对方是否参与以及需要哪些型号');
    expect(hint).toContain('不得声称我方产品已满足该项目规格');
    expect(hint).toContain('不得声称对方参与投标');
    expect(hint).not.toContain('说明我方可为该项目供货');
    const late = decideSales(vnCtx, vnCustomer, new Date('2026-12-29T00:00:00Z'));
    expect(late.evidence?.tenders).toEqual([]);
    const otherCustomer = { ...vnCustomer, legalName: 'Other VN Co', domain: 'other.test' } as Customer;
    expect(decideSales(vnCtx, otherCustomer, new Date('2026-12-17T00:00:00Z')).evidence).toBeUndefined();
    vnCtx.traces[0]!.stale = true;
    expect(decideSales(vnCtx, vnCustomer, new Date('2026-12-17T00:00:00Z')).evidence).toBeUndefined();
  });
  it('无公开依据标签的匹配不生成开发依据，也不借用招标背景', () => {
    const t = trace();
    const c = t.candidates[0]!;
    c.review = { fit: 'REVIEW', demand: 'UNKNOWN', missing: ['x'] };
    c.buyerLink = { evidence: 'NONE', people: [] };
    const tenderTrace = {
      country: 'GB',
      product,
      reportId: 'R',
      buyer: 'Da Nang PC',
      demands: [{ noticeId: 'GB-1', title: 'Live tender', url: 'https://example.test/gb1', deadline: '2099-01-01' }],
      candidates: [],
    } as unknown as SupplyTrace;
    const decision = decideSales({ ...ctx, traces: [t, tenderTrace] }, customer, new Date('2026-12-17T00:00:00Z'));
    expect(decision.route).toBe('PROSPECT');
    expect(decision.evidence).toBeUndefined();
    expect(decision.reason).toBe('主动开发。只询问采购意向，不得声称客户正在采购');
  });
  it('招标可与历史证据分处不同采购跟踪，空采购方不渲染逗号', () => {
    const vnCustomer = {
      legalName: 'Truong Viet JSC',
      countryCode: 'VN',
      domain: 'truongviet.test',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: [product] },
    } as Customer;
    const contractor = {
      company: 'Truong Viet JSC',
      website: 'https://truongviet.test',
      priority: 'CHECK',
      identityChecked: true,
      review: { fit: 'REVIEW', demand: 'HISTORY', missing: ['x'] },
      buyerLink: { evidence: 'IMPORT_LIST', people: [] },
    };
    const vnCtx: SalesContext = {
      facts,
      targets: [{ country: 'VN', product, reportId: 'R' }],
      traces: [
        {
          country: 'VN',
          product,
          reportId: 'R',
          buyer: '',
          basis: 'HISTORY',
          demands: [],
          candidates: [contractor],
        } as unknown as SupplyTrace,
        {
          country: 'VN',
          product,
          reportId: 'R',
          buyer: 'Da Nang PC',
          demands: [{ noticeId: 'IB-130', title: 'Gói thầu 130', url: 'https://example.test/130', deadline: '2026-12-28' }],
          candidates: [],
        } as unknown as SupplyTrace,
      ],
    };
    const decision = decideSales(vnCtx, vnCustomer, new Date('2026-12-17T00:00:00Z'));
    expect(decision.route).toBe('PROSPECT');
    expect(decision.evidence?.tenders.map((t) => t.noticeId)).toEqual(['IB-130']);
    expect(decision.evidence?.tenders[0]?.owner).toBe('Da Nang PC');
    expect(
      salesDraftHint({
        route: 'PROSPECT',
        reason: '',
        evidence: {
          basis: ['品类进口名录'],
          tenders: [{ noticeId: 'IB-130', title: 'Gói thầu 130', url: '', deadline: '2026-12-28', owner: '' }],
        },
      }),
    ).toContain('（截止 2026-12-28）');
  });
  it('产品族证据跨报告版本流向已确认系列', () => {
    const family = '钢化玻璃绝缘子';
    const series = '标准型钢化玻璃绝缘子';
    const seriesFacts = [
      fact('CORE_PRODUCT', series, { product: series }),
      fact('APPLICATION', '输电线路绝缘', { product: series }),
      fact('交付', '交付周期 30 天', { product: series }),
      fact('案例', '出口越南电网项目案例', { product: series }),
    ];
    const vnTrace = {
      country: 'VN',
      product: family,
      reportId: 'OLD',
      buyer: 'Da Nang PC',
      demands: [{ noticeId: 'IB-130', title: 'Gói thầu 130', url: 'https://example.test/130', deadline: '2099-01-01' }],
      candidates: [
        {
          company: 'Truong Viet JSC',
          website: 'https://truongviet.test',
          priority: 'CHECK',
          identityChecked: true,
          review: { fit: 'REVIEW', demand: 'HISTORY', missing: ['x'] },
          buyerLink: { evidence: 'IMPORT_LIST', people: [] },
        },
      ],
    } as unknown as SupplyTrace;
    const vnCtx: SalesContext = { facts: seriesFacts, targets: [{ country: 'VN', product: series, reportId: 'NEW' }], traces: [vnTrace] };
    const mk = (linked: string[]) =>
      ({
        legalName: 'Truong Viet JSC',
        countryCode: 'VN',
        domain: 'truongviet.test',
        status: 'READY_FOR_OUTREACH',
        profile: { linkedProducts: linked },
      }) as Customer;
    for (const c of [mk([family]), mk([series])]) {
      const d = decideSales(vnCtx, c, new Date('2026-12-17T00:00:00Z'));
      expect(d).toMatchObject({ route: 'PROSPECT', product: series });
      expect(d.evidence?.basis).toEqual(['品类进口名录']);
      expect(d.evidence?.tenders.map((t) => t.noticeId)).toEqual(['IB-130']);
    }
  });
  it('兄弟系列之间不互借采购证据', () => {
    const series = '标准型钢化玻璃绝缘子';
    const other = '耐污型钢化玻璃绝缘子';
    const otherFacts = [
      fact('CORE_PRODUCT', other, { product: other }),
      fact('APPLICATION', '重污秽区输电', { product: other }),
      fact('交付', '交付周期 30 天', { product: other }),
      fact('案例', '出口越南电网项目案例', { product: other }),
    ];
    const vnTrace = {
      country: 'VN',
      product: series,
      reportId: 'R1',
      candidates: [
        {
          company: 'Truong Viet JSC',
          website: 'https://truongviet.test',
          priority: 'CHECK',
          identityChecked: true,
          review: { fit: 'REVIEW', demand: 'HISTORY', missing: ['x'] },
          buyerLink: { evidence: 'IMPORT_LIST', people: [] },
        },
      ],
    } as unknown as SupplyTrace;
    const vnCustomer = {
      legalName: 'Truong Viet JSC',
      countryCode: 'VN',
      domain: 'truongviet.test',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: [other] },
    } as Customer;
    const vnCtx: SalesContext = { facts: otherFacts, targets: [{ country: 'VN', product: other, reportId: 'R2' }], traces: [vnTrace] };
    const d = decideSales(vnCtx, vnCustomer);
    expect(d.route).toBe('PROSPECT');
    expect(d.evidence).toBeUndefined();
  });
  it('我方事实不外推至整个产品族', () => {
    const family = '钢化玻璃绝缘子';
    const series = '标准型钢化玻璃绝缘子';
    const familyFacts = [
      fact('CORE_PRODUCT', family, { product: family }),
      fact('APPLICATION', '输电线路绝缘', { product: family }),
      fact('交付', '交付周期 30 天', { product: family }),
      fact('案例', '出口越南电网项目案例', { product: family }),
    ];
    const vnCustomer = {
      legalName: 'Truong Viet JSC',
      countryCode: 'VN',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: [family] },
    } as Customer;
    const vnCtx: SalesContext = { facts: familyFacts, targets: [{ country: 'VN', product: series, reportId: 'NEW' }], traces: [] };
    expect(decideSales(vnCtx, vnCustomer)).toMatchObject({ route: 'REVIEW', block: 'PROFILE_NOT_READY', product: series });
  });
  it('目标市场缺口区分研究失效与未确认', () => {
    const series = '标准型钢化玻璃绝缘子';
    const vnCustomer = {
      legalName: 'Truong Viet JSC',
      countryCode: 'VN',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: [series] },
    } as Customer;
    const vnCtx: SalesContext = {
      facts,
      targets: [],
      registered: [{ product: series, country: 'VN' }],
      traces: [],
    };
    expect(decideSales({ ...vnCtx, eligible: [{ product: series, country: 'VN', reportId: 'NEW' }] }, vnCustomer)).toMatchObject({
      route: 'HOLD',
      block: 'MARKET_NOT_CONFIRMED',
    });
    expect(decideSales({ ...vnCtx, eligible: [] }, vnCustomer)).toMatchObject({ route: 'HOLD', block: 'MARKET_RESEARCH_OUTDATED' });
    expect(decideSales(vnCtx, vnCustomer)).toMatchObject({ route: 'HOLD', block: 'MARKET_NOT_CONFIRMED' });
  });
  it('系列客户按产品族痕迹看到在查的历史记录', () => {
    const family = '钢化玻璃绝缘子';
    const series = '标准型钢化玻璃绝缘子';
    const vnTrace = {
      country: 'VN',
      product: family,
      reportId: 'OLD',
      candidates: [
        {
          company: 'Truong Viet JSC',
          website: 'https://truongviet.test',
          priority: 'CHECK',
          identityChecked: true,
          review: { fit: 'REVIEW', demand: 'HISTORY', missing: ['x'] },
          buyerLink: { evidence: 'IMPORT_LIST', people: [] },
        },
      ],
    } as unknown as SupplyTrace;
    const vnCustomer = {
      legalName: 'Truong Viet JSC',
      countryCode: 'VN',
      domain: 'truongviet.test',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: [series] },
    } as Customer;
    const vnCtx: SalesContext = { facts, targets: [{ country: 'VN', product: series, reportId: 'NEW' }], traces: [vnTrace] };
    expect(purchaseChecks(vnCtx, vnCustomer)[0]?.demand).toBe('仅历史记录');
  });
  it('拟稿提示按路由和证据生成', () => {
    expect(salesDraftHint({ route: 'RFQ', reason: '' })).toContain('不承诺投标或报价');
    expect(salesDraftHint({ route: 'PROSPECT', reason: '' })).toBe('只了解需求，不得声称对方正在采购。');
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
  it('历史采购按标点和后缀归一后作为开发依据；集团同域名不合并证据', () => {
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
      route: 'PROSPECT',
      reviewAt: '2027-01-02',
    });
    const group = decideSales(context, { ...customer, legalName: 'Alpha Europe Ltd' });
    expect(group.route).toBe('PROSPECT');
    expect(group.evidence).toBeUndefined();
    expect(purchaseChecks(context, { ...customer, legalName: 'Alpha Europe Ltd' })[0]?.people).toEqual([]);
    expect(decideSales({ ...context, blockedCountries: ['GB'] }, customer)).toMatchObject({ route: 'HOLD', block: 'MARKET_BLOCKED' });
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
  expect(plan.decision.route).toBe('PROSPECT');
  expect(plan.decision.address).toBeUndefined();
  t.stale = true;
  expect(customerSalesPlan(context, customer).checks[0]?.switchboards).toEqual([]);
});
