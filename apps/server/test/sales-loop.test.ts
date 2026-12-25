import { describe, expect, it } from 'vitest';
import { outreachOutcomes, salesUnlocks } from '../src/workflows/sales-loop.js';
import type { SalesContext } from '../src/workflows/sales-decision.js';
import type { Claim, Customer } from '../src/db/types.js';
import type { SupplyTrace } from '@firefly/shared';
import { createTestApp, registerUser } from './helpers/app.js';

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
const facts = [fact('CORE_PRODUCT', product), fact('APPLICATION', '用于零售企业数据分析')];
const candidate = (company: string, extra: Record<string, unknown> = {}) =>
  ({
    company,
    website: '',
    priority: 'CHECK',
    identityChecked: true,
    review: { fit: 'REVIEW', demand: 'UNKNOWN', missing: [] },
    findings: [],
    ...extra,
  }) as Record<string, unknown>;
const vnTrace = (candidates: Record<string, unknown>[], stale = false) =>
  ({ country: 'VN', product, reportId: 'R', buyer: '', demands: [], candidates, stale }) as unknown as SupplyTrace;

describe('销售闭环解锁清单', () => {
  it('研究候选含过期跟踪，按市场版本缺口聚合并单列过期证据', () => {
    const traces = [vnTrace([candidate('C1'), candidate('C2')]), vnTrace([candidate('C3')], true)];
    const unlocks = salesUnlocks({ facts, targets: [], traces }, []);
    const market = unlocks.find((u) => u.block === 'MARKET_NOT_CONFIRMED');
    expect(market).toMatchObject({ count: 3, customers: 0, candidates: 3, country: 'VN', product, link: '/market?country=VN' });
    expect(market?.action).toContain('确认目标市场 VN');
    expect(market?.sample).toHaveLength(3);
    expect(unlocks.find((u) => u.block === 'EVIDENCE_STALE')).toMatchObject({ count: 1, customers: 0, candidates: 1 });
  });
  it('未确认市场提示在有效研究中确认，研究失效单列卡点', () => {
    const traces = [{ ...vnTrace([candidate('C1')]), product: '钢化玻璃绝缘子' }];
    const confirmed = salesUnlocks(
      { facts, targets: [], traces, eligible: [{ product: '标准型钢化玻璃绝缘子', country: 'VN', reportId: 'NEW' }] },
      [],
    ).find((u) => u.block === 'MARKET_NOT_CONFIRMED');
    expect(confirmed?.action).toContain('在「标准型钢化玻璃绝缘子」的市场研究中确认');
    const outdated = salesUnlocks({ facts, targets: [], traces, eligible: [{ product, country: 'GB', reportId: 'R' }] }, []).find(
      (u) => u.block === 'MARKET_RESEARCH_OUTDATED',
    );
    expect(outdated).toMatchObject({ count: 1, country: 'VN', product: '钢化玻璃绝缘子', link: '/market?country=VN' });
    expect(outdated?.action).toBe('先更新「钢化玻璃绝缘子」在 VN 的市场研究');
  });
  it('客户资料缺开发依据时给出动作并推荐已核准系列', () => {
    const beta = {
      legalName: 'Beta Co',
      countryCode: 'GB',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: ['数据清洗'] },
    } as Customer;
    const unlocks = salesUnlocks({ facts, targets: [], traces: [] }, [beta]);
    const item = unlocks.find((u) => u.block === 'PROFILE_NOT_READY');
    expect(item).toMatchObject({ count: 1, customers: 1, candidates: 0, link: '/library?tab=profile' });
    expect(item?.action).toContain('或改用已核准系列：数据清洗服务');
  });
  it('已联系过的客户不在首联池时，候选同样不重复计数', () => {
    const alpha = {
      legalName: 'Alpha Ltd',
      countryCode: 'GB',
      domain: 'alpha.co.uk',
      status: 'ACTIVE',
      profile: { linkedProducts: [product] },
    } as Customer;
    const traces = [{ ...vnTrace([candidate('Alpha Ltd', { website: 'https://alpha.co.uk' })], true), country: 'GB' }] as SupplyTrace[];
    expect(salesUnlocks({ facts, targets: [], traces }, [], new Date(), [alpha])).toEqual([]);
  });
  it('同名候选不重复计入已有客户', () => {
    const alpha = {
      legalName: 'Alpha Ltd',
      countryCode: 'GB',
      domain: 'alpha.co.uk',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: [product] },
    } as Customer;
    const traces = [{ ...vnTrace([candidate('Alpha Ltd', { website: 'https://alpha.co.uk' })]), country: 'GB' }] as SupplyTrace[];
    const item = salesUnlocks({ facts, targets: [], traces }, [alpha]).find((u) => u.block === 'MARKET_NOT_CONFIRMED');
    expect(item).toMatchObject({ count: 1, customers: 1, candidates: 0 });
  });
  it('已排除的客户和候选不进解锁清单', () => {
    const off = {
      legalName: 'Off Ltd',
      countryCode: 'GB',
      status: 'DISQUALIFIED',
      profile: { linkedProducts: [product] },
    } as Customer;
    const traces = [vnTrace([candidate('Excluded Co', { excludedByRule: true })])];
    const unlocks = salesUnlocks({ facts, targets: [], traces }, [off]);
    expect(unlocks).toEqual([]);
  });
  it('卡点按影响数量排序', () => {
    const beta = {
      legalName: 'Beta Co',
      countryCode: 'GB',
      status: 'READY_FOR_OUTREACH',
      profile: { linkedProducts: ['数据清洗'] },
    } as Customer;
    const traces = [vnTrace([candidate('C1'), candidate('C2'), candidate('C3')])];
    const unlocks = salesUnlocks({ facts, targets: [], traces }, [beta]);
    expect(unlocks[0]?.block).toBe('MARKET_NOT_CONFIRMED');
    expect(unlocks.map((u) => u.count)).toEqual([...unlocks.map((u) => u.count)].sort((a, b) => b - a));
  });
});

describe('首联效果归因', () => {
  it('按证据依据聚合已发、回复、退信、商机与成交，忽略未执行或无依据记录', async () => {
    const { app, repository: r } = await createTestApp();
    try {
      const u = await registerUser(app);
      const p = u.principal;
      const id = u.company.id;
      const [row1] = await r.createCustomerIntake(p, id, [{ legalName: 'One Ltd', countryCode: 'VN' }], false);
      const [row2] = await r.createCustomerIntake(p, id, [{ legalName: 'Two Ltd', countryCode: 'VN' }], false);
      const c1 = row1!.customerId,
        c2 = row2!.customerId;
      const conv1 = await r.ensureConversation(p, id, c1);
      const conv2 = await r.ensureConversation(p, id, c2);
      const startedAt = new Date(Date.now() - 3600_000).toISOString();
      const sales = { route: 'PROSPECT', basis: ['品类进口名录'], tenders: [] };
      await r.updateWorkspaceRecord(p, id, 'DISPATCH', 'd1', { state: 'EXECUTED', startedAt, kind: 'outreach', customerId: c1, sales });
      await r.updateWorkspaceRecord(p, id, 'DISPATCH', 'd2', {
        state: 'EXECUTED',
        startedAt,
        kind: 'outreach',
        customerId: c2,
        sales: { route: 'PROSPECT', basis: [], tenders: [] },
      });
      await r.updateWorkspaceRecord(p, id, 'DISPATCH', 'd3', { state: 'SENDING', startedAt, kind: 'outreach', customerId: c1, sales });
      await r.updateWorkspaceRecord(p, id, 'DISPATCH', 'd4', { state: 'EXECUTED', startedAt, kind: 'outreach', customerId: c1 });
      await r.createConversationMessage(p, {
        companyId: id,
        customerId: c1,
        conversationId: conv1.id,
        channelId: 'ch',
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Re: hello',
        chineseText: '回复',
        occurredAt: new Date().toISOString(),
      });
      await r.updateWorkspaceRecord(p, id, 'OUTREACH_SEQUENCE', c2, { status: 'STOPPED_BOUNCE' });
      const opp = await r.createOpportunity(p, {
        companyId: id,
        customerId: c2,
        conversationId: conv2.id,
        title: '试点订单',
        ownerUserId: p.userId,
        demandSummary: '',
        customerNextStep: '确认样品',
        sellerNextStep: '寄样',
        nextStepAt: new Date().toISOString(),
        demandConfirmed: true,
        customerWillingNextStep: true,
        quantityOrTimelineConfirmed: false,
        technicalFitVerified: false,
        decisionChain: [],
        missingConditions: [],
        riskSummary: '',
        modelProvider: 'test',
        modelName: 'test',
        modelMode: 'live',
      });
      await r.updateOpportunity(p, opp.id, { status: 'WON' });
      const rows = await outreachOutcomes(r, p, id);
      expect(rows).toHaveLength(2);
      expect(rows.find((o) => o.basis === '品类进口名录')).toMatchObject({
        sent: 1,
        replied: 1,
        bounced: 0,
        opportunities: 0,
        won: 0,
      });
      expect(rows.find((o) => o.basis === '无公开依据')).toMatchObject({
        sent: 1,
        replied: 0,
        bounced: 1,
        opportunities: 1,
        won: 1,
      });
    } finally {
      await app.close();
    }
  });
});
