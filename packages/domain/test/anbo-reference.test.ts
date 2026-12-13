/**
 * anbo-reference 测试 —— 锁定旧系统 `demo/anbo-reference.js` 移植语义：
 * referenceBuyers/referenceMarket 归档引用、prepareAnbo 幂等（case-index 锚点 + 并发锁）、
 * isAnboSpace 空间判定、connectTrainingCase 训练商机。
 * 内存 stub 按旧 memory-repository 返回形状实现（createMarketAnalysis→{analysis,evidence}、
 * createDiscoveryJob→{job,leads}、collectLeads→{customers}）。
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  isAnboSpace,
  referenceBuyers,
  referenceMarket,
  prepareAnbo,
  connectTrainingCase,
  type AnboPrincipal,
  type AnboReferenceRepository,
} from '../src/demo/anbo-reference.js';

const ANBO_TENANT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const principal: AnboPrincipal = { tenantId: ANBO_TENANT, userId: 'demo-user', role: 'OWNER' };
const company = { id: 'company-anbo', legalName: '四川安玻电力科技有限公司' };

/* eslint-disable @typescript-eslint/no-explicit-any */
class RefStub implements AnboReferenceRepository {
  [method: string]: any;
  sources: any[] = [];
  profiles: any[] = [];
  markets: any[] = [];
  jobs: any[] = [];
  leads = new Map<string, any>();
  customers: any[] = [];
  channels: any[] = [];
  conversations: any[] = [];
  messages: any[] = [];
  opportunities: any[] = [];
  quoteVersions: any[] = [];

  constructor(withProfile = true) {
    if (withProfile) this.profiles.push({ id: 'profile-1', companyId: company.id });
    this.listSources = async (_p: any, companyId: string) => this.sources.filter((s) => s.companyId === companyId);
    this.createSource = async (_p: any, input: any) => {
      const row = { id: randomUUID(), ...input };
      this.sources.push(row);
      return row;
    };
    this.getLatestProfile = async () => this.profiles.at(-1) ?? null;
    this.listMarketAnalyses = async (_p: any, companyId: string) => this.markets.filter((m) => m.companyId === companyId);
    this.createMarketAnalysis = async (_p: any, input: any) => {
      const analysis = { id: randomUUID(), companyId: input.companyId, version: 1, status: 'COMPLETED', ...input };
      delete analysis.evidence;
      this.markets.push(analysis);
      const evidence = (input.evidence ?? []).map((item: any) => ({ ...item, id: randomUUID(), marketAnalysisId: analysis.id }));
      return { analysis, evidence };
    };
    this.listCompanyDiscoveryJobs = async (_p: any, companyId: string) => this.jobs.filter((j) => j.companyId === companyId);
    this.createDiscoveryJob = async (_p: any, input: any) => {
      const job = { id: randomUUID(), companyId: input.companyId, status: 'COMPLETED', ...input };
      delete job.leads;
      this.jobs.push(job);
      const leads = (input.leads ?? []).map((lead: any) => {
        const existing = [...this.leads.values()].find((item) => item.dedupeKey === lead.dedupeKey);
        if (existing) return { ...existing, discoveryJobId: job.id };
        const row = { ...lead, id: randomUUID(), discoveryJobId: job.id, status: 'CANDIDATE' };
        this.leads.set(row.id, row);
        return row;
      });
      return { job, leads };
    };
    this.listDiscoveryLeads = async (_p: any, jobId: string) => [...this.leads.values()].filter((l) => l.discoveryJobId === jobId);
    this.collectLeads = async (_p: any, companyId: string, leadIds: string[]) => {
      const customers: any[] = [];
      for (const leadId of leadIds) {
        const lead = this.leads.get(leadId);
        if (!lead) continue;
        const existing = this.customers.find((c) => c.dedupeKey === lead.dedupeKey);
        if (existing) {
          customers.push(existing);
          continue;
        }
        const customer = {
          id: randomUUID(),
          companyId,
          sourceLeadId: lead.id,
          legalName: lead.legalName,
          domain: lead.domain,
          countryCode: lead.countryCode,
          buyerType: lead.buyerType,
          dedupeKey: lead.dedupeKey,
          status: 'VERIFYING',
          profile: { ...lead.profile },
          contacts: lead.contacts ?? [],
        };
        this.customers.push(customer);
        customers.push(customer);
      }
      return { customers, tasks: [], createdCount: customers.length, existingCount: 0 };
    };
    this.listCustomers = async (_p: any, companyId: string) => this.customers.filter((c) => c.companyId === companyId);
    this.getCustomer = async (_p: any, id: string) => this.customers.find((c) => c.id === id) ?? null;
    this.updateCustomer = async (_p: any, id: string, patch: any) => {
      const customer = this.customers.find((c) => c.id === id);
      if (!customer) return null;
      Object.assign(customer, patch);
      return customer;
    };
    this.createCustomerChannel = async (_p: any, input: any) => {
      const row = { id: randomUUID(), ...input };
      this.channels.push(row);
      return row;
    };
    this.ensureConversation = async (_p: any, companyId: string, customerId: string) => {
      const existing = this.conversations.find((c) => c.customerId === customerId);
      if (existing) return existing;
      const row = { id: randomUUID(), companyId, customerId, state: 'NEW' };
      this.conversations.push(row);
      return row;
    };
    this.getCustomerConversation = async (_p: any, customerId: string) =>
      this.conversations.find((c) => c.customerId === customerId) ?? null;
    this.createConversationMessage = async (_p: any, input: any) => {
      const row = { id: randomUUID(), ...input };
      this.messages.push(row);
      return row;
    };
    this.listConversationMessages = async (_p: any, conversationId: string) =>
      this.messages.filter((m) => m.conversationId === conversationId);
    this.createCustomerMemory = async (_p: any, customerId: string, entry: any) => {
      const customer = this.customers.find((c) => c.id === customerId);
      if (!customer) return null;
      customer.profile.communicationMemory = [...(customer.profile.communicationMemory ?? []), entry];
      return customer.profile.communicationMemory;
    };
    this.createQuoteVersion = async (input: any) => {
      const found = this.quoteVersions.find((v) => v.idempotencyKey === input.idempotencyKey);
      if (found) return { version: found.version, replayed: true };
      const row = { ...input, revision: this.quoteVersions.length + 1 };
      this.quoteVersions.push(row);
      return { version: row, replayed: false };
    };
    this.listOpportunities = async (_p: any, companyId: string) => this.opportunities.filter((o) => o.companyId === companyId);
    this.createOpportunity = async (_p: any, input: any) => {
      const row = { id: randomUUID(), status: 'ACTIVE', stage: 'NEED_DISCOVERY', ...input };
      this.opportunities.push(row);
      return row;
    };
  }
}

describe('isAnboSpace 空间判定', () => {
  it('公开演练租户 + 安玻法人名 → true', () => {
    expect(isAnboSpace(principal, company)).toBe(true);
  });
  it('其他租户/其他企业/空值 → false', () => {
    expect(isAnboSpace({ tenantId: 'other' }, company)).toBe(false);
    expect(isAnboSpace(principal, { legalName: '别的公司' })).toBe(false);
    expect(isAnboSpace(null, company)).toBe(false);
    expect(isAnboSpace(principal, null)).toBe(false);
  });
});

describe('referenceBuyers 归档买方引用', () => {
  it('无条件返回全部公开买方（6 家），dedupeKey 稳定', () => {
    const buyers = referenceBuyers({}, 1000);
    expect(buyers).toHaveLength(6);
    expect(buyers[0]?.dedupeKey).toMatch(/^[0-9a-f]{64}$/);
    expect(buyers.every((b) => b.profile['sourceType'] === 'ARCHIVE')).toBe(true);
  });
  it('buyerSegments 别名组匹配：EPC 命中「输电工程承包商」（KEC/Kalpataru，IN）', () => {
    const buyers = referenceBuyers({ buyerSegments: ['EPC'] }, 100);
    expect(buyers).toHaveLength(2);
    expect(buyers.every((b) => b.countryCode === 'IN')).toBe(true);
  });
  it('buyerSegments 直接包含匹配：「电网」命中 3 家电网业主', () => {
    const buyers = referenceBuyers({ buyerSegments: ['电网'] }, 100);
    expect(buyers).toHaveLength(3);
  });
  it('countries 过滤与 count 截断', () => {
    expect(referenceBuyers({ countries: ['IN'] }, 100)).toHaveLength(2);
    expect(referenceBuyers({}, 1)).toHaveLength(1);
    expect(referenceBuyers({ countries: ['CN'] }, 100)).toHaveLength(0);
  });
});

describe('referenceMarket WITS 归档市场', () => {
  it('priorityCountries 按 2024 进口额降序，第一名 SA 得分 100', () => {
    const result = referenceMarket({ regions: ['全球'] });
    const countries = result.analysis.priorityCountries;
    expect(countries.length).toBe(120);
    expect(countries[0].countryCode).toBe('SA');
    expect(countries[0].score).toBe(100);
    expect(countries[0].rationale).toContain('2024 年 HS 854610 报告进口额');
    expect(countries[0].countryNameZh).toBeTruthy();
    // 分数随排位递减
    expect(countries[1].score).toBeLessThan(100);
  });
  it('同比变化 rationale：与 2023 年相比增加/减少百分比', () => {
    const result = referenceMarket({});
    const sa = result.analysis.priorityCountries.find((r: any) => r.countryCode === 'SA');
    expect(sa.rationale).toMatch(/与 2023 年相比(增加|减少) [\d.]+%。/);
  });
  it('scope countries 过滤生效', () => {
    const result = referenceMarket({ countries: ['SA', 'IN'] });
    const codes = result.analysis.priorityCountries.map((r: any) => r.countryCode);
    expect(codes.sort()).toEqual(['IN', 'SA']);
  });
  it('evidence 覆盖全部 series，confidence 1，WITS 标题', () => {
    const result = referenceMarket({});
    expect(result.evidence).toHaveLength(3);
    expect(result.evidence.every((e: any) => e.confidence === 1 && e.sourceTitle.startsWith('世界银行 WITS · '))).toBe(true);
  });
  it('买方引用挂进对应国家（SA 有沙特电力 entryRequirements/buyerReferences）', () => {
    const result = referenceMarket({});
    const sa = result.analysis.priorityCountries.find((r: any) => r.countryCode === 'SA');
    expect(sa.buyerReferences.some((b: any) => String(b.name).includes('Saudi Electricity'))).toBe(true);
    expect(sa.entryRequirements.length).toBeGreaterThan(0);
  });
});

describe('prepareAnbo 幂等与数据链', () => {
  it('非安玻空间 → enabled:false，无任何写入', async () => {
    const stub = new RefStub();
    const result = await prepareAnbo(stub, { tenantId: 'other-tenant' }, company);
    expect(result).toEqual({ enabled: false });
    expect(stub.sources).toHaveLength(0);
    expect(stub.customers).toHaveLength(0);
  });

  it('首遍准备：市场/演练任务/会话/记忆/报价/归档任务全链创建', async () => {
    const stub = new RefStub();
    const result = await prepareAnbo(stub, principal, company);
    expect(result.enabled).toBe(true);
    expect(result.cases).toBe(5);
    // 归档市场分析
    expect(stub.markets).toHaveLength(1);
    expect(stub.markets[0].modelName).toBe('anbo-business-archive-2026-11-r1');
    expect(stub.markets[0].modelProvider).toBe('archive');
    // 演练获客任务（5 条 .invalid 线索）+ 公开归档任务（6 条公开买方）
    expect(stub.jobs).toHaveLength(2);
    const exercise = stub.jobs.find((j) => j.modelName === 'anbo-business-archive-2026-11-r1-cases');
    const broad = stub.jobs.find((j) => j.modelName === 'anbo-business-archive-2026-11-r1');
    expect(exercise).toBeTruthy();
    expect(broad).toBeTruthy();
    const exerciseLeads = await stub.listDiscoveryLeads(principal, exercise.id);
    expect(exerciseLeads).toHaveLength(5);
    expect(exerciseLeads.every((l: any) => String(l.domain).endsWith('.invalid'))).toBe(true);
    expect(exerciseLeads.every((l: any) => l.profile.sourceType === 'EXERCISE')).toBe(true);
    // 5 个演练客户、5 条会话、5 条 INBOUND 消息、5 条渠道
    expect(stub.customers).toHaveLength(5);
    expect(stub.conversations).toHaveLength(5);
    expect(stub.messages).toHaveLength(5);
    expect(stub.messages.every((m: any) => m.direction === 'INBOUND' && String(m.externalReference).startsWith('anbo-exercise:'))).toBe(
      true,
    );
    expect(stub.channels).toHaveLength(5);
    expect(stub.channels.every((c: any) => c.type === 'EMAIL' && String(c.address).startsWith('case@'))).toBe(true);
    // VERIFYING → ACTIVE
    expect(stub.customers.every((c: any) => c.status === 'ACTIVE')).toBe(true);
    // 客户记忆（AN-S01 为「需求」类型）
    const s01 = stub.customers.find((c: any) => c.countryCode === 'MY');
    expect(s01.profile.communicationMemory).toHaveLength(1);
    expect(s01.profile.communicationMemory[0].text).toContain('500 kV 线路项目需 600 片 210 kN');
    // AN-S01 报价快照幂等创建
    expect(stub.quoteVersions).toHaveLength(1);
    expect(stub.quoteVersions[0].idempotencyKey).toBe('anbo-case-math-2026-v1');
    expect(stub.quoteVersions[0].candidate.immutable).toBe(true);
    expect(stub.quoteVersions[0].candidate.seller.name).toBe('四川安玻电力科技有限公司');
    // case-index 幂等锚点
    expect(stub.sources.some((s) => s.kind === 'case-index' && s.title === '安玻公开案例索引')).toBe(true);
  }, 30_000);

  it('幂等：第二遍走 case-index 锚点早退，不产生任何重复数据', async () => {
    const stub = new RefStub();
    await prepareAnbo(stub, principal, company);
    const before = {
      sources: stub.sources.length,
      customers: stub.customers.length,
      messages: stub.messages.length,
      jobs: stub.jobs.length,
      markets: stub.markets.length,
      channels: stub.channels.length,
      conversations: stub.conversations.length,
      quotes: stub.quoteVersions.length,
    };
    const second = await prepareAnbo(stub, principal, company);
    expect(second).toEqual({ enabled: true });
    expect(stub.sources.length).toBe(before.sources);
    expect(stub.customers.length).toBe(before.customers);
    expect(stub.messages.length).toBe(before.messages);
    expect(stub.jobs.length).toBe(before.jobs);
    expect(stub.markets.length).toBe(before.markets);
    expect(stub.channels.length).toBe(before.channels);
    expect(stub.conversations.length).toBe(before.conversations);
    expect(stub.quoteVersions.length).toBe(before.quotes);
  }, 30_000);

  it('并发调用共享在途 Promise（同企业只准备一次）', async () => {
    const stub = new RefStub();
    const [r1, r2] = await Promise.all([prepareAnbo(stub, principal, company), prepareAnbo(stub, principal, company)]);
    expect(r1.enabled).toBe(true);
    expect(r2.enabled).toBe(true);
    expect(stub.customers).toHaveLength(5);
    expect(stub.jobs).toHaveLength(2);
    expect(stub.messages).toHaveLength(5);
  }, 30_000);

  it('无画像时早退 enabled:true，不建市场/任务', async () => {
    const stub = new RefStub(false);
    const result = await prepareAnbo(stub, principal, company);
    expect(result).toEqual({ enabled: true });
    expect(stub.markets).toHaveLength(0);
    expect(stub.customers).toHaveLength(0);
  });
});

describe('connectTrainingCase 训练商机', () => {
  async function seeded() {
    const stub = new RefStub();
    await prepareAnbo(stub, principal, company);
    return stub;
  }

  it('缺少 11 月 24 日承诺消息 → 不创建商机（当前案例数据即此情形）', async () => {
    const stub = await seeded();
    await connectTrainingCase(stub, principal, company.id);
    expect(stub.opportunities).toHaveLength(0);
  });

  it('注入承诺消息后创建演练商机，且幂等', async () => {
    const stub = await seeded();
    const sample = stub.customers.find((c: any) => c.countryCode === 'MY');
    const conversation = stub.conversations.find((c: any) => c.customerId === sample.id);
    stub.messages.push({
      id: 'injected',
      conversationId: conversation.id,
      direction: 'INBOUND',
      externalReference: 'anbo-exercise:my-technical-review-inbound',
      originalText: 'Our line engineering team will review on 24 November and revert.',
    });
    await connectTrainingCase(stub, principal, company.id);
    expect(stub.opportunities).toHaveLength(1);
    const opportunity = stub.opportunities[0];
    expect(opportunity.title).toBe('演练 · 马来西亚 500 kV 线路替代型号技术评审');
    expect(opportunity.customerId).toBe(sample.id);
    expect(opportunity.demandConfirmed).toBe(true);
    expect(opportunity.customerWillingNextStep).toBe(true);
    expect(opportunity.nextStepAt).toBe('2026-11-23T02:00:00.000Z');
    expect(opportunity.modelName).toBe('anbo-training-technical-review');
    // 幂等：已有商机不再创建
    await connectTrainingCase(stub, principal, company.id);
    expect(stub.opportunities).toHaveLength(1);
  }, 30_000);
});
