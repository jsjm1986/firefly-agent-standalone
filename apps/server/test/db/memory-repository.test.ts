/**
 * MemoryRepository 核心行为抽样测试：
 * 租户隔离、claim 决策、草稿状态机、报价版本幂等/不可变、
 * 客户记忆乐观并发（MEMORY_CHANGED / MEMORY_REPLACED）、邮箱连接 CRUD、客户录入去重。
 */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MemoryRepository } from '../../src/db/memory-repository.js';
import type { Customer, Principal } from '../../src/db/types.js';

const owner: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'owner@example.com', role: 'OWNER' };
const outsider: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'other@example.com', role: 'OWNER' };

async function setupCompany(repo: MemoryRepository, p: Principal = owner) {
  await repo.bootstrapPrincipal(p, '测试租户');
  return repo.createCompany(p, { legalName: '测试制造有限公司', displayName: '测试制造' });
}

async function setupCustomer(repo: MemoryRepository, companyId: string, p: Principal = owner): Promise<Customer> {
  await repo.createCustomerIntake(
    p,
    companyId,
    [{ legalName: 'ACME Grid', countryCode: 'BR', contact: 'Ana', email: 'ana@acme.example' }],
    false,
  );
  const customers = await repo.listCustomers(p, companyId);
  return customers[0]!;
}

describe('MemoryRepository · 租户隔离', () => {
  it('跨租户读取返回 null / 空数组，不泄露存在性', async () => {
    const repo = new MemoryRepository();
    const company = await setupCompany(repo);
    const customer = await setupCustomer(repo, company.id);
    expect(await repo.getCustomer(outsider, customer.id)).toBeNull();
    expect(await repo.listCustomers(outsider, company.id)).toEqual([]);
    expect(await repo.getCompany(outsider, company.id)).toBeNull();
    expect(await repo.listCompanies(outsider)).toEqual([]);
    // 同租户可见
    expect((await repo.getCustomer(owner, customer.id))?.legalName).toBe('ACME Grid');
  });

  it('审计事件按租户隔离', async () => {
    const repo = new MemoryRepository();
    await setupCompany(repo);
    await repo.appendAudit(owner, { action: 'test.action', entityType: 'company' });
    expect(await repo.listAudit(outsider, 10)).toEqual([]);
    expect(await repo.listAudit(owner, 10)).toHaveLength(1);
  });
});

describe('MemoryRepository · 客户录入去重', () => {
  it('按 legalName+countryCode 幂等合并，preview 不落库', async () => {
    const repo = new MemoryRepository();
    const company = await setupCompany(repo);
    const preview = await repo.createCustomerIntake(owner, company.id, [{ legalName: 'ACME Grid', countryCode: 'BR' }], true);
    expect(preview[0]!.action).toBe('CREATE');
    expect(await repo.listCustomers(owner, company.id)).toEqual([]);
    await repo.createCustomerIntake(owner, company.id, [{ legalName: 'ACME Grid', countryCode: 'BR' }], false);
    const again = await repo.createCustomerIntake(owner, company.id, [{ legalName: 'ACME Grid', countryCode: 'BR' }], false);
    expect(again[0]!.action).toBe('EXISTING');
    expect(await repo.listCustomers(owner, company.id)).toHaveLength(1);
    const withContact = await repo.createCustomerIntake(
      owner,
      company.id,
      [{ legalName: 'ACME Grid', countryCode: 'BR', contact: 'Ana', email: 'ana@acme.example' }],
      false,
    );
    expect(withContact[0]!.action).toBe('ADD_CONTACT');
    const customers = await repo.listCustomers(owner, company.id);
    expect(customers[0]!.contacts).toHaveLength(1);
  });
});

describe('MemoryRepository · claim 决策', () => {
  it('decideClaim 更新状态并记录 comment 审批（对齐 PG claim_approvals）；跨租户返回 null 且不记录', async () => {
    const repo = new MemoryRepository();
    const company = await setupCompany(repo);
    const { claims } = await repo.createProfile(owner, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake-1',
      modelMode: 'simulated',
      profile: { summary: 'x' },
      claims: [{ category: '产能', claimText: '年产 500 万片', confidence: 0.9, sensitive: false }],
    });
    expect(claims[0]!.status).toBe('PENDING');
    const decided = await repo.decideClaim(owner, claims[0]!.id, 'APPROVED', '已核实');
    expect(decided?.status).toBe('APPROVED');
    // 审批记录：comment / 决策人 / 租户齐全，与 PG claim_approvals 行形状对称
    expect(repo.claimApprovals).toHaveLength(1);
    expect(repo.claimApprovals[0]).toMatchObject({
      tenantId: owner.tenantId,
      claimId: claims[0]!.id,
      decision: 'APPROVED',
      comment: '已核实',
      decidedBy: owner.userId,
    });
    expect(repo.claimApprovals[0]!.decidedAt).toBeTruthy();
    // 无 comment → null；跨租户与未知 claim 返回 null 且不产生审批记录
    await repo.decideClaim(owner, claims[0]!.id, 'REJECTED');
    expect(repo.claimApprovals).toHaveLength(2);
    expect(repo.claimApprovals[1]!.comment).toBeNull();
    expect(await repo.decideClaim(outsider, claims[0]!.id, 'APPROVED', '不应记录')).toBeNull();
    expect(await repo.decideClaim(owner, randomUUID(), 'APPROVED', '不应记录')).toBeNull();
    expect(repo.claimApprovals).toHaveLength(2);
  });
});

describe('MemoryRepository · 触达草稿状态机', () => {
  async function draftFixture(repo: MemoryRepository) {
    const company = await setupCompany(repo);
    const customer = await setupCustomer(repo, company.id);
    const channel = await repo.createCustomerChannel(owner, {
      companyId: company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'sales@acme.example',
      displayName: 'ACME',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const input = {
      companyId: company.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      targetLanguage: 'en',
      subject: 'Hello',
      chineseText: '中文稿',
      localizedText: 'localized',
      rationale: ['r'],
      warnings: [],
      evidenceClaimIds: [],
      modelProvider: 'fake',
      modelName: 'fake-1',
      modelMode: 'simulated',
      parentDraftId: null,
    };
    return { company, customer, channel, input };
  }

  it('DRAFT→REVIEWED→COPIED→EXECUTED 顺序流转，错误前置状态返回 null', async () => {
    const repo = new MemoryRepository();
    const { input } = await draftFixture(repo);
    const draft = await repo.createOutreachDraft(owner, input);
    expect(draft.status).toBe('DRAFT');
    // 仓储层是 CAS（校验当前状态=expectedStatus），不负责链路顺序；链路约束在路由层
    expect(await repo.transitionOutreachDraft(owner, draft.id, 'REVIEWED', 'EXECUTED')).toBeNull();
    const reviewed = await repo.transitionOutreachDraft(owner, draft.id, 'DRAFT', 'REVIEWED');
    expect(reviewed?.status).toBe('REVIEWED');
    expect(reviewed?.reviewedBy).toBe(owner.userId);
    expect(reviewed?.reviewedAt).toBeTruthy();
    const copied = await repo.transitionOutreachDraft(owner, draft.id, 'REVIEWED', 'COPIED');
    expect(copied?.copiedAt).toBeTruthy();
    const executed = await repo.transitionOutreachDraft(owner, draft.id, 'COPIED', 'EXECUTED', {
      externalReference: 'ref-1',
      executionNote: '已手动发送',
    });
    expect(executed?.executedAt).toBeTruthy();
    expect(executed?.externalReference).toBe('ref-1');
    // 跨租户不可见
    expect(await repo.transitionOutreachDraft(outsider, draft.id, 'EXECUTED', 'REVIEWED')).toBeNull();
  });

  it('新版本使父草稿 SUPERSEDED，版本号按客户+渠道递增', async () => {
    const repo = new MemoryRepository();
    const { input } = await draftFixture(repo);
    const first = await repo.createOutreachDraft(owner, input);
    const second = await repo.createOutreachDraft(owner, { ...input, parentDraftId: first.id });
    expect(second.version).toBe(2);
    expect((await repo.getOutreachDraft(owner, first.id))?.status).toBe('SUPERSEDED');
    expect((await repo.getOutreachDraft(owner, second.id))?.version).toBe(2);
  });
});

describe('MemoryRepository · 报价版本幂等与不可变语义', () => {
  it('幂等键重放返回原版本；内容变化抛 409；revision 递增', async () => {
    const repo = new MemoryRepository();
    const tenantId = randomUUID();
    const companyId = randomUUID();
    const candidate = { id: randomUUID(), createdAt: new Date().toISOString(), input: { currency: 'USD' } };
    const first = await repo.createQuoteVersion({
      tenantId,
      companyId,
      actorId: 'u1',
      idempotencyKey: 'k-1',
      requestHash: 'h-1',
      candidate,
    });
    expect(first.replayed).toBe(false);
    expect(first.version.revision).toBe(1);
    const replay = await repo.createQuoteVersion({
      tenantId,
      companyId,
      actorId: 'u1',
      idempotencyKey: 'k-1',
      requestHash: 'h-1',
      candidate,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.version.revision).toBe(1);
    await expect(
      repo.createQuoteVersion({ tenantId, companyId, actorId: 'u1', idempotencyKey: 'k-1', requestHash: 'h-changed', candidate }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: '请求内容已变化，请重新提交',
    });
    const second = await repo.createQuoteVersion({
      tenantId,
      companyId,
      actorId: 'u1',
      idempotencyKey: 'k-2',
      requestHash: 'h-2',
      candidate: { ...candidate, id: randomUUID() },
    });
    expect(second.version.revision).toBe(2);
    const versions = await repo.listQuoteVersions(tenantId, companyId);
    expect(versions.map((v) => v.revision)).toEqual([2, 1]);
    // 其他租户/企业互不影响
    expect(await repo.listQuoteVersions(randomUUID(), companyId)).toEqual([]);
  });
});

describe('MemoryRepository · 客户记忆乐观并发', () => {
  const entry = () => ({ key: randomUUID(), sourceMessageId: randomUUID(), kind: '需求', text: '需要 U170 报价', author: 'u1' });

  it('expected 不匹配抛 MEMORY_CHANGED；key 重复幂等；replaces 失效抛 MEMORY_REPLACED', async () => {
    const repo = new MemoryRepository();
    const company = await setupCompany(repo);
    const customer = await setupCustomer(repo, company.id);
    const first = entry();
    const memory1 = await repo.createCustomerMemory(owner, customer.id, first, 0);
    expect(memory1).toHaveLength(1);
    // key 重复 → 幂等返回原数组
    const again = await repo.createCustomerMemory(owner, customer.id, first, 0);
    expect(again).toHaveLength(1);
    // expected 错误 → MEMORY_CHANGED
    await expect(repo.createCustomerMemory(owner, customer.id, entry(), 0)).rejects.toMatchObject({
      code: 'MEMORY_CHANGED',
      statusCode: 409,
    });
    // 正常追加 replaces 第一条
    const second = { ...entry(), replaces: memory1![0]!.id };
    const memory2 = await repo.createCustomerMemory(owner, customer.id, second, 1);
    expect(memory2).toHaveLength(2);
    // 再试图 replaces 已被取代的原记忆 → MEMORY_REPLACED
    await expect(repo.createCustomerMemory(owner, customer.id, { ...entry(), replaces: memory1![0]!.id }, 2)).rejects.toMatchObject({
      code: 'MEMORY_REPLACED',
    });
    // 跨租户返回 null
    expect(await repo.createCustomerMemory(outsider, customer.id, entry(), 2)).toBeNull();
  });
});

describe('MemoryRepository · 邮箱连接 CRUD', () => {
  it('upsert 合并字段、按 stateHash 查找、internal 更新', async () => {
    const repo = new MemoryRepository();
    const company = await setupCompany(repo);
    const created = await repo.upsertEmailConnection(owner, {
      companyId: company.id,
      provider: 'ZOHO',
      domain: 'anbo.example.com',
      primarySender: 'sales@anbo.example.com',
      replyAddress: 'sales@anbo.example.com',
      dkimSelector: 'zmail',
      status: 'DOMAIN_PENDING',
    });
    expect(created.status).toBe('DOMAIN_PENDING');
    expect(created.replyAddress).toBe('sales@anbo.example.com');
    const updated = await repo.upsertEmailConnection(owner, {
      ...created,
      status: 'OAUTH_PENDING',
      oauthStateHash: 'hash-1',
      oauthStateExpiresAt: new Date(Date.now() + 600000).toISOString(),
    });
    expect(updated.id).toBe(created.id);
    expect(updated.domain).toBe('anbo.example.com');
    expect(await repo.getEmailConnection(outsider, company.id)).toBeNull();
    const found = await repo.findEmailConnectionByOAuthStateHash('hash-1');
    expect(found?.id).toBe(created.id);
    const connected = await repo.updateEmailConnectionInternal(created.id, {
      status: 'CONNECTED',
      providerAccountId: 'acc-1',
      oauthStateHash: null,
    });
    expect(connected?.status).toBe('CONNECTED');
    expect(connected?.oauthStateHash).toBeNull();
    expect(await repo.findEmailConnectionByOAuthStateHash('hash-1')).toBeNull();
    expect(await repo.updateEmailConnectionInternal(randomUUID(), { status: 'ERROR' })).toBeNull();
    // replyAddress / lastInboundCount roundtrip：两实现契约对称，内存实现原样保留
    const synced = await repo.updateEmailConnectionInternal(created.id, { lastInboundCount: 5, replyAddress: 'inbox@anbo.example.com' });
    expect(synced?.lastInboundCount).toBe(5);
    expect(synced?.replyAddress).toBe('inbox@anbo.example.com');
    const reread = await repo.getEmailConnection(owner, company.id);
    expect(reread?.lastInboundCount).toBe(5);
    expect(reread?.replyAddress).toBe('inbox@anbo.example.com');
  });
});

describe('MemoryRepository · 用量配额', () => {
  it('超限抛 USAGE_LIMIT_EXCEEDED（含首次扣减），周期内累计', async () => {
    const repo = new MemoryRepository();
    await setupCompany(repo);
    const periodStart = new Date().toISOString();
    const counter = await repo.consumeUsage(owner, 'AI_ACTION', 3, 5, periodStart, new Date(Date.now() + 86400000).toISOString());
    expect(counter.used).toBe(3);
    const more = await repo.consumeUsage(owner, 'AI_ACTION', 2, 5, periodStart, new Date(Date.now() + 86400000).toISOString());
    expect(more.used).toBe(5);
    await expect(repo.consumeUsage(owner, 'AI_ACTION', 1, 5, periodStart, new Date(Date.now() + 86400000).toISOString())).rejects.toThrow(
      'USAGE_LIMIT_EXCEEDED',
    );
    await expect(
      repo.consumeUsage(owner, 'DISCOVERY_LEAD', 30, 20, periodStart, new Date(Date.now() + 86400000).toISOString()),
    ).rejects.toThrow('USAGE_LIMIT_EXCEEDED');
  });

  it('同一时刻的不同写法归一到同一计数器（对齐 PG timestamptz 语义）', async () => {
    const repo = new MemoryRepository();
    await setupCompany(repo);
    const end = new Date(Date.now() + 86400000).toISOString();
    // 2026-12-01T08:00:00+08:00 与 2026-12-01T00:00:00.000Z 是同一时刻
    const first = await repo.consumeUsage(owner, 'AI_ACTION', 1, 5, '2026-12-01T08:00:00+08:00', end);
    expect(first.periodStart).toBe('2026-12-01T00:00:00.000Z');
    const second = await repo.consumeUsage(owner, 'AI_ACTION', 1, 5, '2026-12-01T00:00:00.000Z', end);
    expect(second.used).toBe(2);
    const counters = await repo.getUsageCounters(owner, '2026-12-01T08:00:00+08:00');
    expect(counters.find((x) => x.metric === 'AI_ACTION')?.used).toBe(2);
  });
});

describe('MemoryRepository · 会话联动', () => {
  it('最新入站消息使回复草稿 SUPERSEDED、跟进计划 CANCELLED、会话 NEEDS_REPLY', async () => {
    const repo = new MemoryRepository();
    const company = await setupCompany(repo);
    const customer = await setupCustomer(repo, company.id);
    const channel = await repo.createCustomerChannel(owner, {
      companyId: company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'sales@acme.example',
      displayName: 'ACME',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const conversation = await repo.ensureConversation(owner, company.id, customer.id);
    const msgInput = {
      companyId: company.id,
      conversationId: conversation.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      originalText: 'text',
      chineseText: '译文',
      externalReference: null,
    };
    await repo.createConversationMessage(owner, {
      ...msgInput,
      direction: 'OUTBOUND',
      origin: 'MANUAL_IMPORT',
      occurredAt: new Date(Date.now() - 3600000).toISOString(),
    });
    const replyDraft = await repo.createReplyDraft(owner, {
      companyId: company.id,
      conversationId: conversation.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      targetLanguage: 'en',
      subject: null,
      chineseText: '回复中文',
      localizedText: 'reply',
      rationale: [],
      communicationSummary: '摘要',
      missingInformation: [],
      recommendedNextAction: '下一步',
      warnings: [],
      modelProvider: 'fake',
      modelName: 'fake-1',
      modelMode: 'simulated',
      parentDraftId: null,
    });
    const plan = await repo.replaceOpenFollowUpPlan(owner, {
      companyId: company.id,
      customerId: customer.id,
      conversationId: conversation.id,
      ownerUserId: owner.userId,
      priority: 'HIGH',
      reason: 'REPLY_ACTION',
      dueAt: new Date(Date.now() + 86400000).toISOString(),
      suggestedChannelId: channel.id,
      suggestedChannelType: 'EMAIL',
      communicationSummary: '摘要',
      enterpriseSignalSummary: '信号',
      enterpriseSignalObservedAt: null,
      missingInformation: [],
      riskAssessment: '风险',
      recommendedAction: '动作',
      messageGoal: '目标',
      rationale: [],
      modelProvider: 'fake',
      modelName: 'fake-1',
      modelMode: 'simulated',
    });
    await repo.createConversationMessage(owner, {
      ...msgInput,
      direction: 'INBOUND',
      origin: 'MANUAL_IMPORT',
      occurredAt: new Date().toISOString(),
    });
    expect((await repo.getReplyDraft(owner, replyDraft.id))?.status).toBe('SUPERSEDED');
    expect((await repo.getFollowUpPlan(owner, plan.id))?.status).toBe('CANCELLED');
    expect((await repo.getConversation(owner, conversation.id))?.state).toBe('NEEDS_REPLY');
    // externalReference 幂等
    const ref = 'ext-1';
    const m1 = await repo.createConversationMessage(owner, {
      ...msgInput,
      direction: 'INBOUND',
      origin: 'MANUAL_IMPORT',
      externalReference: ref,
      occurredAt: new Date().toISOString(),
    });
    const m2 = await repo.createConversationMessage(owner, {
      ...msgInput,
      direction: 'INBOUND',
      origin: 'MANUAL_IMPORT',
      externalReference: ref,
      occurredAt: new Date().toISOString(),
    });
    expect(m2.id).toBe(m1.id);
  });
});
