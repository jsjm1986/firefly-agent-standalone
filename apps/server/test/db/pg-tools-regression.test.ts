import { verifyFixture } from '../verified-fixture.js';
/**
 * tools 层冒烟回归 · 真实 Postgres 集成测试（127.0.0.1:5433）。
 *
 * draft_mark_executed 工具曾漏传 occurredAt —— MemoryRepository 不校验 NOT NULL 所以全绿，
 * 真实 Postgres 下 conversation_messages.occurred_at 为 timestamptz NOT NULL，必然 500。
 * 本测试直接以 ServerToolContext 驱动工具（不经 routes/ui-actions），覆盖：
 * 1. COPIED 触达草稿执行全链路（草稿 EXECUTED + 会话消息 occurred_at + 客户 ACTIVE + 审计）；
 * 2. COPIED 回复草稿执行全链路（REPLY_EXECUTION 消息写入既有会话）；
 * 3. 重复执行 409 且不产生第二条消息（先占态后写消息的并发语义）。
 * 测试用随机租户/邮箱天然隔离；连接失败则跳过并注明（不假装通过）。
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { FakeModelGateway, type ModelGateway } from '@firefly/domain';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../../src/db/migrate.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import { buildServer, type BuiltServer } from '../../src/server.js';
import { testEnv } from '../../src/env.js';
import { createServerTools, type ServerToolContext } from '../../src/tools/index.js';
import type { Customer, Principal } from '../../src/db/types.js';
import { legacyOwner, registerUser } from '../helpers/app.js';

const BASE_URL = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../infra/migrations');

async function canConnect(url: string): Promise<boolean> {
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

const reachable = await canConnect(BASE_URL);

type PgToolFixture = {
  app: BuiltServer;
  repository: PostgresRepository;
  principal: Principal;
  ctx: ServerToolContext;
  tool: (name: string) => ReturnType<typeof createServerTools>[number];
};

async function createPgToolFixture(modelGateway?: ModelGateway): Promise<PgToolFixture> {
  const app = await buildServer({
    env: testEnv({ DATABASE_URL: BASE_URL }),
    runMigrations: false,
    ...(modelGateway ? { modelGateway } : {}),
  });
  const user = await legacyOwner(app, `pg-tools-${randomUUID()}@example.com`);
  const principal: Principal = { ...user.principal, role: user.principal.role as Principal['role'] };
  const repository = app.repository as PostgresRepository;
  const ctx: ServerToolContext = {
    principal,
    env: testEnv({ DATABASE_URL: BASE_URL }),
    repository,
    workflowRunner: app.workflowRunner,
    modelGateway: app.modelGateway,
  };
  const tools = new Map(createServerTools().map((tool) => [tool.name, tool] as const));
  return {
    app,
    repository,
    principal,
    ctx,
    tool: (name: string) => {
      const found = tools.get(name);
      if (!found) throw new Error(`工具 ${name} 未注册`);
      return found;
    },
  };
}

/** 客户链：企业 → 手工录入客户 → 已确认 EMAIL 渠道。 */
async function seedCustomerChain(fixture: PgToolFixture, suffix: string) {
  const { repository, principal } = fixture;
  const company = await repository.createCompany(principal, { legalName: `PG工具${suffix}制造有限公司`, displayName: `PG工具${suffix}` });
  await repository.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: `PG Tool Buyer ${suffix} Ltd`, countryCode: 'BR', contact: 'Ana', email: 'ana@pgtoolbuyer.example' }],
    false,
  );
  const customer: Customer = (await repository.listCustomers(principal, company.id))[0]!;
  await verifyFixture(repository, principal, customer.id);
  const channel = await repository.createCustomerChannel(principal, {
    companyId: company.id,
    customerId: customer.id,
    contactId: null,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'ana@pgtoolbuyer.example',
    displayName: 'PG Tool Buyer 邮箱',
    verificationStatus: 'OPERATOR_CONFIRMED',
    sourceUrl: null,
  });
  return { company, customer, channel };
}

describe.skipIf(!reachable)('tools 层冒烟回归 · 真实 Postgres', () => {
  beforeAll(async () => {
    const pool = new Pool({ connectionString: BASE_URL, max: 1 });
    await runMigrations(pool, MIGRATIONS_DIR);
    await pool.end();
  }, 60000);

  it('工具把唯一名称或简称解析为本租户 UUID，多企业与重名时要求选择', async () => {
    const { app, repository, principal, ctx, tool } = await createPgToolFixture();
    try {
      const overview = tool('workspace_get_overview');
      const selectedCompany = async (input: Record<string, unknown>, context = ctx) =>
        (await overview.execute(context, input)).output as { company: { id: string } };
      const anbo = await repository.createCompany(principal, { legalName: '四川安玻电力科技有限公司', displayName: '安玻电力' });
      expect((await selectedCompany({})).company.id).toBe(anbo.id);
      const other = await repository.createCompany(principal, { legalName: '另一家制造有限公司', displayName: '华成制造' });
      expect((await selectedCompany({ companyName: '安玻' })).company.id).toBe(anbo.id);
      expect((await selectedCompany({ companyName: anbo.legalName })).company.id).toBe(anbo.id);
      expect((await selectedCompany({ companyId: other.id })).company.id).toBe(other.id);
      expect((await selectedCompany({}, { ...ctx, companyId: anbo.id })).company.id).toBe(anbo.id);
      expect(overview.inputSchema.safeParse({ companyId: '安玻' }).success).toBe(false);
      await expect(selectedCompany({ companyId: '安玻' })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
      await expect(selectedCompany({ companyId: anbo.id, companyName: other.displayName })).rejects.toMatchObject({
        code: 'COMPANY_SELECTOR_CONFLICT',
      });
      await expect(selectedCompany({}, ctx)).rejects.toMatchObject({
        statusCode: 409,
        code: 'COMPANY_REQUIRED',
        details: {
          candidates: expect.arrayContaining([
            expect.objectContaining({ companyId: anbo.id }),
            expect.objectContaining({ companyId: other.id }),
          ]),
        },
      });
      await expect(selectedCompany({ companyName: other.displayName }, { ...ctx, companyId: anbo.id })).rejects.toMatchObject({
        statusCode: 409,
        code: 'COMPANY_THREAD_MISMATCH',
      });

      const samePrefix = await repository.createCompany(principal, { legalName: '江苏安玻器材有限公司', displayName: '安玻器材' });
      await expect(selectedCompany({ companyName: '安玻' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'COMPANY_AMBIGUOUS',
        details: {
          candidates: expect.arrayContaining([
            expect.objectContaining({ companyId: anbo.id }),
            expect.objectContaining({ companyId: samePrefix.id }),
          ]),
        },
      });
      expect((await selectedCompany({ companyName: '安玻电力' })).company.id).toBe(anbo.id);

      const foreignUser = await registerUser(app, `foreign-scope-${randomUUID()}@example.com`);
      const foreign = await repository.createCompany(
        { ...foreignUser.principal, role: 'OWNER' },
        {
          legalName: '只属于另一租户的测试公司',
          displayName: '跨租户样例',
        },
      );
      await expect(selectedCompany({ companyId: foreign.id })).rejects.toMatchObject({ statusCode: 404, code: 'COMPANY_NOT_FOUND' });
      await expect(selectedCompany({ companyName: foreign.displayName })).rejects.toMatchObject({
        statusCode: 404,
        code: 'COMPANY_NOT_FOUND',
      });
    } finally {
      await app.close();
    }
  });

  it('通过对话工具登记的确认渠道包含企业归属和联系人，可直接进入核验', async () => {
    const fixture = await createPgToolFixture();
    try {
      const { company } = await seedCustomerChain(fixture, '渠道登记');
      const { principal, repository, tool, ctx } = fixture;
      const [customer] = await repository.listCustomers(principal, company.id);
      const contactId = customer!.contacts[0]!.id;
      const result = await tool('customer_register_channel').execute(
        { ...ctx, companyId: company.id },
        {
          customerId: customer!.id,
          type: 'EMAIL',
          address: 'procurement@buyer.example',
          contactId,
          sourceUrl: 'https://buyer.example/purchasing',
          confirmOwnership: true,
        },
      );
      expect(result.output).toMatchObject({
        channel: {
          companyId: company.id,
          customerId: customer!.id,
          contactId,
          scope: 'CONTACT',
          displayName: customer!.contacts[0]!.fullName,
          verificationStatus: 'OPERATOR_CONFIRMED',
          sourceUrl: 'https://buyer.example/purchasing',
        },
      });
    } finally {
      await fixture.app.close();
    }
  });

  it('相同发送时间的新往来使原回复失效，阻止旧依据拟稿和复核', async () => {
    const fixture = await createPgToolFixture();
    const { repository, principal } = fixture;
    try {
      const { company, customer, channel } = await seedCustomerChain(fixture, '同时间来信');
      const conversation = await repository.ensureConversation(principal, company.id, customer.id);
      const scope = {
        companyId: company.id,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
      };
      const occurredAt = new Date().toISOString();
      const first = await repository.createConversationMessage(principal, {
        ...scope,
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Please quote 100 pieces.',
        chineseText: '请报 100 件。',
        externalReference: null,
        occurredAt,
      });
      const draftInput = {
        ...scope,
        basisMessageId: first.id,
        targetLanguage: 'en',
        subject: 'Re: RFQ',
        chineseText: '已收到询价',
        localizedText: 'We received your enquiry.',
        rationale: [],
        communicationSummary: '询价',
        missingInformation: [],
        recommendedNextAction: '核对规格',
        warnings: [],
        modelProvider: 'fixture',
        modelName: 'fixture',
        modelMode: 'simulated',
        parentDraftId: null,
      };
      const draft = await repository.createReplyDraft(principal, draftInput);
      expect(draft.basisMessageId).toBe(first.id);
      const latest = await repository.createConversationMessage(principal, {
        ...scope,
        direction: 'OUTBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Quotation has been sent separately.',
        chineseText: '已经在站外发出报价。',
        externalReference: null,
        occurredAt,
      });
      expect((await repository.listConversationMessages(principal, conversation.id)).at(-1)?.id).toBe(latest.id);
      expect((await repository.getReplyDraft(principal, draft.id))?.status).toBe('SUPERSEDED');
      expect(await repository.transitionReplyDraft(principal, draft.id, 'DRAFT', 'REVIEWED')).toBeNull();
      await expect(repository.createReplyDraft(principal, draftInput)).rejects.toMatchObject({ statusCode: 409, code: 'NEW_MESSAGE' });
    } finally {
      await fixture.app.close();
    }
  });

  it('查客户定位本方已有档案和历史买家，保留所选产品的原批次与证据', async () => {
    const { app, repository, principal, ctx, tool } = await createPgToolFixture();
    try {
      const company = await repository.createCompany(principal, { legalName: '本方制造有限公司', displayName: '本方制造' });
      const other = await repository.createCompany(principal, { legalName: '另一家制造有限公司', displayName: '另一家制造' });
      const foreignUser = await registerUser(app, `foreign-buyer-${randomUUID()}@example.com`);
      const foreignPrincipal = { ...foreignUser.principal, role: 'OWNER' as const };
      const foreign = await repository.createCompany(foreignPrincipal, { legalName: '其他租户制造有限公司', displayName: '其他租户' });
      const model = { modelProvider: 'fake', modelName: 'fake-1', modelMode: 'simulated' };
      const saveBatch = async (owner: Principal, companyId: string, product: string, legalName: string, fitScore: number) => {
        const { profile } = await repository.createProfile(owner, { companyId, ...model, profile: {}, claims: [] });
        const { analysis } = await repository.createMarketAnalysis(owner, {
          companyId,
          profileVersionId: profile.id,
          ...model,
          scope: { product },
          analysis: {},
          evidence: [],
        });
        return repository.createDiscoveryJob(owner, {
          companyId,
          marketAnalysisId: analysis.id,
          ...model,
          mode: 'ICP',
          criteria: {},
          targetCount: 1,
          leads: [
            {
              legalName,
              domain: 'grid-buyer.example',
              countryCode: 'BR',
              buyerType: '输电 EPC',
              dedupeKey: legalName,
              fitScore,
              intentScore: 68,
              reachabilityScore: 76,
              contacts: [],
              profile: { businessSummary: product },
              evidence: [
                {
                  evidenceType: 'BUSINESS',
                  claim: '企业披露输电工程项目',
                  sourceUrl: 'https://grid-buyer.example/projects',
                  sourceTitle: '项目页',
                  publishedAt: null,
                  sourceTier: 'PRIMARY',
                  confidence: 0.85,
                },
              ],
            },
          ],
        });
      };
      const older = await saveBatch(principal, company.id, '玻璃绝缘子', 'Grid Buyer Brasil', 92);
      const newer = await saveBatch(principal, company.id, '电缆', 'Grid Buyer Brasil', 73);
      const otherBatch = await saveBatch(principal, other.id, '玻璃绝缘子', 'Grid Buyer 本租户另一家企业', 96);
      await saveBatch(foreignPrincipal, foreign.id, '玻璃绝缘子', 'Grid Buyer 其他租户', 99);
      const [lead] = older.leads;
      const {
        customers: [customer],
      } = await repository.collectLeads(principal, company.id, [lead!.id], {
        reportId: older.job.marketAnalysisId,
        version: 1,
        jobId: older.job.id,
        product: '玻璃绝缘子',
        collectedAt: new Date().toISOString(),
      });
      const context = { ...ctx, companyId: company.id };
      const runSearch = (args: Record<string, unknown>) => {
        const search = tool('customer_search');
        return search.execute(context, search.inputSchema.parse(args));
      };
      const found = await runSearch({ query: 'Ｇｒｉｄ Buyer', countryCode: 'br', product: '玻璃绝缘子' });
      expect(found.output).toMatchObject({
        companyId: company.id,
        hasMore: false,
        customers: [{ customerId: customer!.id, legalName: 'Grid Buyer Brasil' }],
        leads: [
          {
            leadId: lead!.id,
            customerId: customer!.id,
            jobId: older.job.id,
            reportId: older.job.marketAnalysisId,
            fitScore: 92,
            evidenceCount: 1,
            product: '玻璃绝缘子',
          },
        ],
      });
      expect(found.ui).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ component: 'CustomerTable' }),
          expect.objectContaining({
            component: 'LeadTable',
            props: expect.objectContaining({ title: expect.stringContaining('模拟匹配记录') }),
          }),
        ]),
      );
      const latest = await runSearch({ query: 'https://www.grid-buyer.example/projects' });
      expect(latest.output).toMatchObject({ leads: [{ jobId: newer.job.id, fitScore: 73 }] });
      const byReport = await runSearch({ reportId: older.job.marketAnalysisId });
      expect(byReport.output).toMatchObject({ leads: [{ jobId: older.job.id }] });
      const empty = await runSearch({ query: 'Grid Buyer', countryCode: 'DE' });
      expect(empty.output).toMatchObject({ customers: [], leads: [], hasMore: false });

      const detail = tool('discovery_get_latest');
      expect((await detail.execute(context, { jobId: older.job.id, leadId: lead!.id })).output).toMatchObject({
        evidence: [{ sourceUrl: 'https://grid-buyer.example/projects' }],
      });
      await expect(detail.execute(context, { jobId: otherBatch.job.id })).rejects.toMatchObject({
        statusCode: 404,
        code: 'DISCOVERY_JOB_NOT_FOUND',
      });
      expect(await repository.listCompanyDiscoveryJobs(principal, company.id)).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('批量拟稿中断重启，从未完成的客户继续并保留第一份草稿', async () => {
    class BatchGateway extends FakeModelGateway {
      readonly calls: string[] = [];
      constructor(private readonly interrupt: boolean) {
        super();
      }
      override async generateOutreachDraft(input: Parameters<FakeModelGateway['generateOutreachDraft']>[0]) {
        const name = input.customer.legalName;
        this.calls.push(name);
        if (this.interrupt && name === 'Second Buyer') throw new Error('模拟第二家拟稿时工作进程中断');
        return super.generateOutreachDraft(input);
      }
    }
    const before = new BatchGateway(true);
    const after = new BatchGateway(false);
    const { app, repository, principal } = await createPgToolFixture(before);
    let closed = false;
    let restarted: BuiltServer | undefined;
    try {
      const company = await repository.createCompany(principal, { legalName: '批量拟稿验收有限公司', displayName: '批量拟稿验收' });
      const { claims } = await repository.createProfile(principal, {
        companyId: company.id,
        modelProvider: 'fake',
        modelName: 'fake',
        modelMode: 'simulated',
        profile: {},
        claims: [{ category: 'PRODUCT', claimText: '供应线路绝缘子', confidence: 1, sensitive: false }],
      });
      await repository.decideClaim(principal, claims[0]!.id, 'APPROVED');
      const intake = await repository.createCustomerIntake(
        principal,
        company.id,
        [
          { legalName: 'First Buyer', countryCode: 'BR' },
          { legalName: 'Second Buyer', countryCode: 'BR' },
        ],
        false,
      );
      const customerIds = intake.map(({ customerId }) => customerId);
      for (const [index, customerId] of customerIds.entries()) {
        await verifyFixture(repository, principal, customerId);
        await repository.createCustomerChannel(principal, {
          companyId: company.id,
          customerId,
          contactId: null,
          type: 'EMAIL',
          scope: 'COMPANY',
          address: `buyer-${index}@example.com`,
          displayName: '采购邮箱',
          verificationStatus: 'OPERATOR_CONFIRMED',
          sourceUrl: null,
        });
      }
      const { runId } = await app.workflowRunner.startWorkflow(
        'outreach_batch',
        { companyId: company.id, userId: principal.userId, customerIds, purpose: 'FIRST_TOUCH' },
        { tenantId: principal.tenantId },
      );
      await vi.waitFor(
        async () => {
          const snapshot = await app.workflowRunner.queryRun(runId);
          expect(snapshot.status).toBe('sleeping');
          expect(snapshot.completedSteps).toContain('save-draft-' + customerIds[0]);
        },
        { interval: 30, timeout: 8000 },
      );
      const [firstDraft] = await repository.listOutreachDrafts(principal, customerIds[0]!);
      expect(firstDraft?.status).toBe('DRAFT');
      await app.close();
      closed = true;
      restarted = await buildServer({ env: testEnv({ DATABASE_URL: BASE_URL }), modelGateway: after, runMigrations: false });
      const current = restarted;
      const finished = await vi.waitFor(
        async () => {
          const run = await current.workflowRunner.queryRun(runId);
          expect(run.status, run.error ?? '').toBe('completed');
          return run;
        },
        { timeout: 10_000, interval: 80 },
      );
      expect(before.calls).toEqual(['First Buyer', 'Second Buyer']);
      expect(after.calls).toEqual(['Second Buyer']);
      expect(finished.output).toMatchObject({
        batchId: runId,
        summary: { generated: 2 },
        items: [{ draft: { id: firstDraft!.id, status: 'DRAFT' } }, { draft: { status: 'DRAFT' } }],
      });
      expect(await current.repository.listOutreachDrafts(principal, customerIds[0]!)).toHaveLength(1);
      expect(await current.repository.listOutreachDrafts(principal, customerIds[1]!)).toHaveLength(1);
    } finally {
      if (!closed) await app.close();
      await restarted?.close();
    }
  }, 25_000);

  it('draft_mark_executed：COPIED 触达草稿执行全链路（消息 occurred_at 非空，客户 ACTIVE，审计落库）', async () => {
    const fixture = await createPgToolFixture();
    const { app, repository, principal, ctx } = fixture;
    try {
      const { customer, channel } = await seedCustomerChain(fixture, '触达执行');
      const draft = await repository.createOutreachDraft(principal, {
        companyId: customer.companyId,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        targetLanguage: 'English',
        subject: 'Insulator technical files',
        chineseText: '您好，我们希望先确认项目技术条件，再提供对应型号的资料索引。',
        localizedText: 'Hello, we would like to confirm project conditions before sharing the technical file index.',
        rationale: ['依据'],
        warnings: [],
        evidenceClaimIds: [],
        modelProvider: 'fake',
        modelName: 'fake-1',
        modelMode: 'simulated',
        parentDraftId: null,
      });
      expect(await repository.transitionOutreachDraft(principal, draft.id, 'DRAFT', 'REVIEWED', {})).toBeTruthy();
      expect((await repository.transitionOutreachDraft(principal, draft.id, 'REVIEWED', 'COPIED', {}))?.status).toBe('COPIED');

      // 工具层直接驱动（不经 routes/ui-actions）——修复前此处 PG 必 500（occurred_at NOT NULL）。
      const result = await fixture.tool('draft_mark_executed').execute(ctx, {
        draftId: draft.id,
        externalReference: 'pg-tool-ext-001',
        executionNote: '已在站外邮件客户端发送',
      });
      const output = result.output as { draft: { id: string; status: string }; conversationId: string };
      expect(output.draft.status).toBe('EXECUTED');

      // 草稿 EXECUTED + externalReference/executionNote 落库
      const executed = await repository.getOutreachDraft(principal, draft.id);
      expect(executed?.status).toBe('EXECUTED');
      expect(executed?.externalReference).toBe('pg-tool-ext-001');
      expect(executed?.executedAt).toBeTruthy();

      // 会话消息：occurred_at 非空且为有效时间（NOT NULL 列冒烟缺字段即本 bug），方向/来源/外发参照正确
      const conversation = await repository.getCustomerConversation(principal, customer.id);
      expect(conversation).toBeTruthy();
      expect(conversation!.id).toBe(output.conversationId);
      const messages = await repository.listConversationMessages(principal, conversation!.id);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        direction: 'OUTBOUND',
        origin: 'OUTREACH_EXECUTION',
        externalReference: 'pg-tool-ext-001',
        channelId: channel.id,
      });
      expect(messages[0]!.occurredAt).toBeTruthy();
      expect(Number.isNaN(Date.parse(messages[0]!.occurredAt))).toBe(false);
      expect(conversation!.state).toBe('WAITING_CUSTOMER');

      // 真实外发后同步客户下次跟进日期。
      const reloaded = await repository.getCustomer(principal, customer.id);
      expect(reloaded?.status).toBe('ACTIVE');
      expect(reloaded?.nextAction).toContain('等待客户回复');
      expect(Date.parse(reloaded!.nextActionAt!) - Date.parse(messages[0]!.occurredAt)).toBe(3 * 86_400_000);
      expect(await repository.listFollowUpPlans(principal, customer.companyId, 'OPEN')).toEqual([
        expect.objectContaining({ id: messages[0]!.id, dueAt: reloaded!.nextActionAt }),
      ]);

      // 审计行落库且 entity_id 是草稿 uuid
      const audits = await repository.listAudit(principal, 20);
      expect(audits.some((row) => row.action === 'OUTREACH_EXECUTED' && row.entityId === draft.id)).toBe(true);

      // 重复登记：草稿已不是 COPIED → 409，不产生第二条消息
      await expect(fixture.tool('draft_mark_executed').execute(ctx, { draftId: draft.id })).rejects.toMatchObject({ statusCode: 409 });
      expect(await repository.listConversationMessages(principal, conversation!.id)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('draft_mark_executed：COPIED 回复草稿执行全链路（REPLY_EXECUTION 消息 occurred_at 写入既有会话）', async () => {
    const fixture = await createPgToolFixture();
    const { app, repository, principal, ctx } = fixture;
    try {
      const { customer, channel } = await seedCustomerChain(fixture, '回复执行');
      const conversation = await repository.ensureConversation(principal, customer.companyId, customer.id);
      await repository.createConversationMessage(principal, {
        companyId: customer.companyId,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Please send your quotation.',
        chineseText: '请发来贵司报价。',
        externalReference: null,
        occurredAt: new Date().toISOString(),
      });
      const replyDraft = await repository.createReplyDraft(principal, {
        companyId: customer.companyId,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        targetLanguage: 'English',
        subject: 'Re: quotation',
        chineseText: '您好，报价资料已附，请查收并确认交期。',
        localizedText: 'Hello, please find the quotation attached and confirm the delivery time.',
        rationale: ['依据'],
        communicationSummary: '客户索要报价',
        missingInformation: [],
        recommendedNextAction: '人工复核后回复',
        warnings: [],
        modelProvider: 'fake',
        modelName: 'fake-1',
        modelMode: 'simulated',
        parentDraftId: null,
      });
      await repository.transitionReplyDraft(principal, replyDraft.id, 'DRAFT', 'REVIEWED', {});
      expect((await repository.transitionReplyDraft(principal, replyDraft.id, 'REVIEWED', 'COPIED', {}))?.status).toBe('COPIED');

      const result = await fixture.tool('draft_mark_executed').execute(ctx, {
        draftId: replyDraft.id,
        kind: 'reply',
        externalReference: 'pg-tool-ext-002',
      });
      expect((result.output as { draft: { status: string } }).draft.status).toBe('EXECUTED');
      expect((await repository.getReplyDraft(principal, replyDraft.id))?.status).toBe('EXECUTED');

      const messages = await repository.listConversationMessages(principal, conversation.id);
      expect(messages).toHaveLength(2);
      const outbound = messages.find((row) => row.direction === 'OUTBOUND');
      expect(outbound).toMatchObject({ origin: 'REPLY_EXECUTION', conversationId: conversation.id, externalReference: 'pg-tool-ext-002' });
      expect(outbound!.occurredAt).toBeTruthy();
      expect(Number.isNaN(Date.parse(outbound!.occurredAt))).toBe(false);

      const reloaded = await repository.getCustomer(principal, customer.id);
      expect(reloaded?.status).toBe('ACTIVE');
      expect(Date.parse(reloaded!.nextActionAt!) - Date.parse(outbound!.occurredAt)).toBe(3 * 86_400_000);
      expect(
        (await repository.listAudit(principal, 20)).some((row) => row.action === 'REPLY_EXECUTED' && row.entityId === replyDraft.id),
      ).toBe(true);

      // 重复登记：非 COPIED → 409 INVALID_DRAFT_TRANSITION
      await expect(fixture.tool('draft_mark_executed').execute(ctx, { draftId: replyDraft.id, kind: 'reply' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'INVALID_DRAFT_TRANSITION',
      });
      expect(await repository.listConversationMessages(principal, conversation.id)).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('draft_mark_executed：DRAFT 状态草稿直接执行 → 409（状态机守卫在写消息之前）', async () => {
    const fixture = await createPgToolFixture();
    const { app, repository, principal, ctx } = fixture;
    try {
      const { customer, channel } = await seedCustomerChain(fixture, '状态守卫');
      const draft = await repository.createOutreachDraft(principal, {
        companyId: customer.companyId,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        targetLanguage: 'English',
        subject: null,
        chineseText: '中文稿',
        localizedText: 'Localized text',
        rationale: [],
        warnings: [],
        evidenceClaimIds: [],
        modelProvider: 'fake',
        modelName: 'fake-1',
        modelMode: 'simulated',
        parentDraftId: null,
      });
      // domain 包有自己的 AppError 类（与 @firefly/shared 非同一构造器），按属性匹配而非 instanceof。
      await expect(fixture.tool('draft_mark_executed').execute(ctx, { draftId: draft.id })).rejects.toMatchObject({
        statusCode: 409,
        code: 'INVALID_OUTREACH_STATE',
      });
      // 未产生任何会话消息
      const conversation = await repository.getCustomerConversation(principal, customer.id);
      if (conversation) expect(await repository.listConversationMessages(principal, conversation.id)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
