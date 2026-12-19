/** 工作流测试装配：MemoryRepository + FakeModelGateway + MemoryWorkflowRunner，无网络无数据库。 */
import { randomUUID } from 'node:crypto';
import { FakeModelGateway } from '@firefly/domain';
import { MemoryRepository } from '../../src/db/memory-repository.js';
import { MemoryWorkflowRunner, type WorkflowRunSnapshot } from '../../src/workflows/runner.js';
import { createWorkflowDefinitions, type WorkflowDeps } from '../../src/workflows/definitions.js';
import type { Customer, CustomerChannel, Principal } from '../../src/db/types.js';

export type WorkflowFixture = {
  repository: MemoryRepository;
  modelGateway: FakeModelGateway;
  runner: MemoryWorkflowRunner;
  principal: Principal;
};

/** 核心工作流装配；模型网关可注入定制（默认裸 FakeModelGateway —— 契约对齐后无需任何桥接）。 */
export function createWorkflowFixture(
  deps: Partial<Omit<WorkflowDeps, 'repository' | 'modelGateway'>> = {},
  modelGateway: FakeModelGateway = new FakeModelGateway(),
): WorkflowFixture {
  const repository = new MemoryRepository();
  const runner = new MemoryWorkflowRunner();
  for (const definition of createWorkflowDefinitions({ repository, modelGateway, ...deps })) runner.register(definition);
  const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'owner@test.example', role: 'OWNER' };
  return { repository, modelGateway, runner, principal };
}

/**
 * 在同一 repository 上用指定网关重建运行器装配（竞态/定制网关注入用）。
 * 注意：MemoryWorkflowRunner 的定义在注册时捕获 repository 闭包，
 * 只替换 fixture.repository 字段不会影响已注册定义 —— 必须用本函数重建。
 */
export function rebuildFixtureWithGateway(fixture: WorkflowFixture, modelGateway: FakeModelGateway): WorkflowFixture {
  const runner = new MemoryWorkflowRunner();
  for (const definition of createWorkflowDefinitions({ repository: fixture.repository, modelGateway })) runner.register(definition);
  return { repository: fixture.repository, modelGateway, runner, principal: fixture.principal };
}

export async function waitForWorkflow(runner: MemoryWorkflowRunner, runId: string): Promise<WorkflowRunSnapshot> {
  // 预算与 vitest testTimeout(20s) 对齐：300×5ms=1.5s 的隐含上限在全量负载（GC/串行排队）下
  // 远低于健康工作流的真实墙钟耗时——「工作流执行超时」是测试装置假象而非产品超时。
  for (let index = 0; index < 2000; index += 1) {
    const snapshot = await runner.queryRun(runId);
    if (['completed', 'failed', 'cancelled'].includes(snapshot.status)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('工作流执行超时');
}

/** 启动并等待终结态；input 自动补齐 userId。 */
export async function runWorkflow(fixture: WorkflowFixture, name: string, input: Record<string, unknown>): Promise<WorkflowRunSnapshot> {
  const started = await fixture.runner.startWorkflow(
    name,
    { userId: fixture.principal.userId, ...input },
    { tenantId: fixture.principal.tenantId },
  );
  return waitForWorkflow(fixture.runner, started.runId);
}

/** 创建企业 + 画像，并按需批准全部事实主张。 */
export async function seedCompanyWithProfile(fixture: WorkflowFixture, options: { approveClaims?: boolean } = {}) {
  const { repository, principal } = fixture;
  const company = await repository.createCompany(principal, {
    legalName: '工作流测试制造有限公司',
    displayName: '工作流测试',
    countryCode: 'CN',
  });
  const created = await repository.createProfile(principal, {
    companyId: company.id,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    profile: { companySummary: { zh: '测试画像' } },
    claims: [
      { category: 'core_product', claimText: '主营产品为钢化玻璃绝缘子', confidence: 0.95, sensitive: false },
      { category: 'factory_scale', claimText: '生产基地超过16000平方米', confidence: 0.9, sensitive: false },
    ],
  } as never);
  if (options.approveClaims !== false) {
    for (const claim of created.claims) await repository.decideClaim(principal, claim.id, 'APPROVED');
  }
  return { company, profile: created.profile, claims: created.claims };
}

/** 上传一份已解析企业资料（含 chunk）。 */
export async function seedParsedSource(
  fixture: WorkflowFixture,
  companyId: string,
  text = '主营玻璃绝缘子 220kV IEC 标准型式试验报告齐全',
) {
  return fixture.repository.createSource(
    fixture.principal,
    {
      companyId,
      kind: 'PDF',
      title: '产品与资质手册',
      mimeType: 'application/pdf',
      sha256: `${Math.random().toString(36).slice(2)}`.padEnd(64, 'x').slice(0, 64),
      extractedText: text,
    } as never,
    [text],
  );
}

/** 市场研究 + 获客 job + 采集，产出真实客户（对齐既有 workflow-review 测试的种子路径）。 */
export async function seedCollectedCustomer(
  fixture: WorkflowFixture,
  companyId: string,
  options: { countryCode?: string; legalName?: string; domain?: string } = {},
): Promise<Customer> {
  const { repository, principal } = fixture;
  const profile = await repository.getLatestProfile(principal, companyId);
  if (!profile) throw new Error('seedCollectedCustomer 需要先创建画像');
  const market = await repository.createMarketAnalysis(principal, {
    companyId,
    profileVersionId: profile.id,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    scope: {},
    analysis: {},
    evidence: [],
  } as never);
  const countryCode = options.countryCode ?? 'ES';
  const domain = options.domain ?? 'alpha-grid.example';
  const { leads } = await repository.createDiscoveryJob(principal, {
    companyId,
    marketAnalysisId: market.analysis.id,
    mode: 'ICP',
    criteria: {},
    targetCount: 1,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    leads: [
      {
        legalName: options.legalName ?? 'Alpha Grid',
        domain,
        countryCode,
        buyerType: '输电EPC',
        fitScore: 90,
        intentScore: 80,
        reachabilityScore: 70,
        dedupeKey: `${countryCode}:${domain}`,
        profile: {},
        evidence: [],
        contacts: [],
      },
    ],
  } as never);
  const collected = await repository.collectLeads(
    principal,
    companyId,
    leads.map((lead) => lead.id),
    null,
  );
  return collected.customers[0]!;
}

/** 给客户挂一个 EMAIL 渠道。 */
export async function seedEmailChannel(
  fixture: WorkflowFixture,
  companyId: string,
  customer: Customer,
  options: { type?: string; address?: string } = {},
): Promise<CustomerChannel> {
  return fixture.repository.createCustomerChannel(fixture.principal, {
    companyId,
    customerId: customer.id,
    contactId: null,
    type: options.type ?? 'EMAIL',
    scope: 'COMPANY',
    address: options.address ?? `info@${customer.domain ?? 'example.com'}`,
    displayName: '测试联系人',
    verificationStatus: 'VERIFIED',
    sourceUrl: null,
  } as never);
}

/** 建会话并写入消息；返回会话与消息。 */
export async function seedConversationWithMessages(
  fixture: WorkflowFixture,
  companyId: string,
  customer: Customer,
  channel: CustomerChannel,
  messages: Array<{ direction: 'INBOUND' | 'OUTBOUND'; originalText: string; chineseText: string; occurredAt?: string }>,
) {
  const { repository, principal } = fixture;
  const conversation = await repository.ensureConversation(principal, companyId, customer.id);
  const created = [];
  for (const [index, message] of messages.entries()) {
    created.push(
      await repository.createConversationMessage(principal, {
        companyId,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: channel.type,
        direction: message.direction,
        origin: 'MANUAL_IMPORT',
        originalText: message.originalText,
        chineseText: message.chineseText,
        externalReference: null,
        occurredAt: message.occurredAt ?? new Date(Date.now() + index * 60_000).toISOString(),
      } as never),
    );
  }
  return { conversation, messages: created };
}
