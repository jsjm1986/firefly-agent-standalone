/**
 * AnboDemoRepository 的内存 stub —— 实现种子逻辑依赖的最小写入接口语义，
 * 仅供 domain 级测试使用（存储无关验证）。
 */
import { randomUUID } from 'node:crypto';
import type { AnboDemoRepository, DemoPrincipal, DemoRecord } from '../src/demo/anbo-demo.js';

export class MemoryDemoRepository implements AnboDemoRepository {
  [method: string]: unknown;
  tables = new Map<string, Map<string, DemoRecord>>();

  constructor() {
    const self = this;
    const table = (name: string): Map<string, DemoRecord> => {
      if (!this.tables.has(name)) this.tables.set(name, new Map());
      return this.tables.get(name) as Map<string, DemoRecord>;
    };
    const create = (name: string) => async (_p: DemoPrincipal, input: Record<string, unknown>) => {
      const record = { id: randomUUID(), version: 1, status: 'DRAFT', ...input } as DemoRecord;
      table(name).set(record.id, record);
      return record;
    };
    const listWhere = (name: string, key: string) => async (_p: DemoPrincipal, id: string) =>
      [...table(name).values()].filter((r) => r[key] === id);
    const update = (name: string) => async (_p: DemoPrincipal, id: string, input: Record<string, unknown>) => {
      const record = table(name).get(id);
      if (!record) return null;
      Object.assign(record, input);
      return record;
    };

    this.listCompanies = async () => [...table('companies').values()];
    this.createCompany = create('companies');
    this.listSources = listWhere('sources', 'companyId');
    this.createSource = create('sources');
    this.getLatestProfile = async (_p: DemoPrincipal, companyId: string) =>
      [...table('profiles').values()].filter((r) => r['companyId'] === companyId).at(-1) ?? null;
    this.createProfile = async (_p: DemoPrincipal, input: Record<string, unknown>) => {
      const record = { id: randomUUID(), version: 1, ...input } as DemoRecord;
      table('profiles').set(record.id, record);
      // 与旧语义一致：画像与事实一起创建，返回体带 claims 供逐条审批。
      const claimInputs =
        (input['claims'] as Array<Record<string, unknown>> | undefined) ??
        ((input['profile'] as Record<string, unknown> | undefined)?.['intelligenceItems'] as Array<Record<string, unknown>> | undefined) ??
        [];
      const claims = claimInputs.map((claim, i) => {
        const record2 = {
          id: `claim-${record.id}-${i}`,
          profileId: record.id,
          status: 'PENDING',
          claimText: claim['claimText'] ?? claim['statement'] ?? '',
          category: claim['category'] ?? 'general',
          ...claim,
        } as DemoRecord;
        table('claims').set(record2.id, record2);
        return record2;
      });
      return { ...record, claims };
    };
    this.listClaims = async (_p: DemoPrincipal, profileId: string) =>
      [...table('claims').values()].filter((r) => r['profileId'] === profileId);
    this.decideClaim = async (_p: DemoPrincipal, claimId: string, decision: string) => {
      const record = table('claims').get(claimId);
      if (!record) return null;
      record['status'] = decision;
      return record;
    };
    this.getLatestMarketAnalysis = async (_p: DemoPrincipal, companyId: string) =>
      [...table('markets').values()].filter((r) => r['companyId'] === companyId).at(-1) ?? null;
    this.createMarketAnalysis = create('markets');
    this.listCompanyDiscoveryJobs = listWhere('discoveryJobs', 'companyId');
    this.createDiscoveryJob = async (_p: DemoPrincipal, input: Record<string, unknown>) => {
      const record = { id: randomUUID(), ...input } as DemoRecord;
      table('discoveryJobs').set(record.id, record);
      // 与旧语义一致：返回 { job, leads }，线索由存储层分配 id。
      const leads = ((input['leads'] as DemoRecord[] | undefined) ?? []).map((lead) => {
        const stored = { ...lead, id: lead.id ?? randomUUID(), jobId: record.id };
        table('discoveryLeads').set(stored.id, stored);
        return stored;
      });
      const job = { ...record };
      delete (job as Record<string, unknown>)['leads'];
      return { job, leads };
    };
    this.listDiscoveryLeads = listWhere('discoveryLeads', 'jobId');
    this.collectLeads = async (_p: DemoPrincipal, companyId: string, leadIds: string[]) => {
      const customers: DemoRecord[] = [];
      for (const leadId of leadIds) {
        const lead = table('discoveryLeads').get(leadId);
        const existing = [...table('customers').values()].find((c) => c['dedupeKey'] === lead?.['dedupeKey']);
        if (existing) {
          customers.push(existing);
          continue;
        }
        const customer = {
          id: randomUUID(),
          companyId,
          status: 'NEW',
          legalName: lead?.['legalName'],
          domain: lead?.['domain'],
          countryCode: lead?.['countryCode'],
          buyerType: lead?.['buyerType'],
          dedupeKey: lead?.['dedupeKey'],
          fitScore: lead?.['fitScore'],
          intentScore: lead?.['intentScore'],
          reachabilityScore: lead?.['reachabilityScore'],
          contacts: lead?.['contacts'] ?? [],
        } as DemoRecord;
        table('customers').set(customer.id, customer);
        customers.push(customer);
      }
      return { customers };
    };
    this.listCustomers = listWhere('customers', 'companyId');
    this.updateCustomer = update('customers');
    this.listCustomerChannels = listWhere('customerChannels', 'customerId');
    this.createCustomerChannel = create('customerChannels');
    this.listConversations = listWhere('conversations', 'companyId');
    this.ensureConversation = async (_p: DemoPrincipal, companyId: string, customerId: string) => {
      const existing = [...table('conversations').values()].find((c) => c['customerId'] === customerId);
      if (existing) return existing;
      const record = { id: randomUUID(), companyId, customerId, state: 'NEW' } as DemoRecord;
      table('conversations').set(record.id, record);
      return record;
    };
    this.updateConversation = update('conversations');
    this.listConversationMessages = listWhere('messages', 'conversationId');
    this.createConversationMessage = create('messages');
    this.listOutreachDrafts = listWhere('outreachDrafts', 'companyId');
    this.createOutreachDraft = create('outreachDrafts');
    // 与旧语义一致：乐观并发条件更新 transition(p, id, expected, next, patch?)，状态不符返回 null。
    this.transitionOutreachDraft = async (
      _p: DemoPrincipal,
      draftId: string,
      expected: string,
      next: string,
      patch?: Record<string, unknown>,
    ) => {
      const record = table('outreachDrafts').get(draftId);
      if (!record || record['status'] !== expected) return null;
      record['status'] = next;
      Object.assign(record, patch ?? {});
      return record;
    };
    this.listReplyDrafts = async (p: DemoPrincipal, id: string) => {
      // 支持 companyId 或 conversationId 两种过滤
      const all = [...table('replyDrafts').values()];
      return all.filter((r) => r['companyId'] === id || r['conversationId'] === id);
    };
    this.createReplyDraft = create('replyDrafts');
    this.transitionReplyDraft = async (
      _p: DemoPrincipal,
      draftId: string,
      expected: string,
      next: string,
      patch?: Record<string, unknown>,
    ) => {
      const record = table('replyDrafts').get(draftId);
      if (!record || record['status'] !== expected) return null;
      record['status'] = next;
      Object.assign(record, patch ?? {});
      return record;
    };
    this.listFollowUpPlans = listWhere('followUpPlans', 'companyId');
    this.replaceOpenFollowUpPlan = async (_p: DemoPrincipal, input: Record<string, unknown>) => {
      for (const plan of table('followUpPlans').values()) {
        if (plan['customerId'] === input['customerId'] && plan['status'] === 'OPEN') plan['status'] = 'REPLACED';
      }
      const record = { id: randomUUID(), status: 'OPEN', ...input } as DemoRecord;
      table('followUpPlans').set(record.id, record);
      return record;
    };
    this.listCustomerTasks = listWhere('customerTasks', 'customerId');
    this.decideCustomerTask = async (_p: DemoPrincipal, taskId: string, decision: string) => {
      const record = table('customerTasks').get(taskId);
      if (!record) return null;
      record['status'] = decision;
      return record;
    };
    this.listOpportunities = listWhere('opportunities', 'companyId');
    this.getActiveCustomerOpportunity = async (_p: DemoPrincipal, customerId: string) =>
      [...table('opportunities').values()].find(
        (o) => o['customerId'] === customerId && ['ACTIVE', 'ON_HOLD'].includes(String(o['status'])),
      ) ?? null;
    this.createOpportunity = async (_p: DemoPrincipal, input: Record<string, unknown>) => {
      const record = { id: randomUUID(), status: 'ACTIVE', stage: 'NEED_DISCOVERY', ...input } as DemoRecord;
      table('opportunities').set(record.id, record);
      return record;
    };
    this.updateOpportunity = update('opportunities');
    this.createOpportunityTask = create('opportunityTasks');
    this.decideOpportunityTask = async (_p: DemoPrincipal, taskId: string, decision: string) => {
      const record = table('opportunityTasks').get(taskId);
      if (!record) return null;
      record['status'] = decision;
      return record;
    };
    this.getLatestReviewSnapshot = async (_p: DemoPrincipal, companyId: string) =>
      [...table('reviews').values()].filter((r) => r['companyId'] === companyId).at(-1) ?? null;
    this.createReviewSnapshot = create('reviews');
    this.appendAudit = async (_p: DemoPrincipal, input: Record<string, unknown>) => {
      const record = { id: randomUUID(), ...input } as DemoRecord;
      table('audits').set(record.id, record);
      return record;
    };
    void self;
  }

  count(tableName: string): number {
    return this.tables.get(tableName)?.size ?? 0;
  }

  all(tableName: string): DemoRecord[] {
    return [...(this.tables.get(tableName)?.values() ?? [])];
  }
}
