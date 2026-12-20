import { verifyFixture } from '../verified-fixture.js';
/**
 * routes 层冒烟回归 · 真实 Postgres 集成测试（127.0.0.1:5433）。
 *
 * 这四个 bug 在 MemoryRepository 下全部隐形（内存实现不校验 NOT NULL / uuid 列），
 * 只有真实 Postgres 才会现形，因此必须走「buildServer + DATABASE_URL + app.inject」全链路：
 * 1. mark-executed：COPIED 触达草稿执行登记全链路（草稿 EXECUTED + 会话消息 occurred_at + 客户 ACTIVE + 审计）；
 * 2. reply edit-draft：回复草稿重译版本链（conversation_id 必填、父版本 SUPERSEDED、版本递增）；
 * 3. upsert-buyer-review：决策 200 且审计落库（entity_id 必须是 lead 的 uuid，复合键只在 details）；
 * 4. import-leads：DEFERRED 候选 409 BUYER_DEFERRED 且不产生客户。
 * 附带锁定 workspace/open 最新市场报告取最高版本（bug5 回归）。
 * 测试用随机租户/邮箱天然隔离；连接失败则跳过并注明（不假装通过）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../../src/db/migrate.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import { buildServer, type BuiltServer } from '../../src/server.js';
import { testEnv } from '../../src/env.js';
import { recordDeliveryReport, deliveryReport, linkedReply, recordRecipient, recordThreadHeader } from '../../src/mail/thread-proof.js';
import type { ConversationMessage, Customer, Principal } from '../../src/db/types.js';
import { auth, registerUser } from '../helpers/app.js';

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

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>): Principal => ({
  ...user.principal,
  role: user.principal.role as Principal['role'],
});

type PgFixture = {
  app: BuiltServer;
  repository: PostgresRepository;
  user: Awaited<ReturnType<typeof registerUser>>;
  principal: Principal;
};

async function createPgFixture(): Promise<PgFixture> {
  const app = await buildServer({
    env: testEnv({ DATABASE_URL: BASE_URL }),
    runMigrations: false,
  });
  const user = await registerUser(app, `pg-${randomUUID()}@example.com`);
  const principal = principalOf(user);
  return { app, repository: app.repository as PostgresRepository, user, principal };
}

/** 客户链：企业 → 手工录入客户 → 已确认 EMAIL 渠道。 */
async function seedCustomerChain(fixture: PgFixture, suffix: string) {
  const { repository, principal } = fixture;
  const company = await repository.createCompany(principal, { legalName: `PG验收${suffix}制造有限公司`, displayName: `PG验收${suffix}` });
  await repository.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: `PG Buyer ${suffix} Ltd`, countryCode: 'BR', contact: 'Ana', email: 'ana@pgbuyer.example' }],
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
    address: 'ana@pgbuyer.example',
    displayName: 'PG Buyer 邮箱',
    verificationStatus: 'OPERATOR_CONFIRMED',
    sourceUrl: null,
  });
  return { company, customer, channel };
}

/** 获客链：画像 → 市场分析 → 获客批次（含两条候选）。 */
async function seedDiscoveryChain(fixture: PgFixture, companyId: string) {
  const { repository, principal } = fixture;
  const { profile } = await repository.createProfile(principal, {
    companyId,
    modelProvider: 'fake',
    modelName: 'fake-1',
    modelMode: 'simulated',
    profile: { summary: '验收画像' },
    claims: [],
  });
  const { analysis } = await repository.createMarketAnalysis(principal, {
    companyId,
    profileVersionId: profile.id,
    modelProvider: 'fake',
    modelName: 'fake-1',
    modelMode: 'simulated',
    scope: { product: '玻璃绝缘子', hsCode: '854610', buyerSegments: ['输电 EPC'] },
    analysis: { markets: [] },
    evidence: [],
  });
  const leadInput = (name: string, dedupeKey: string) => ({
    legalName: name,
    domain: null,
    countryCode: 'BR',
    buyerType: '输电 EPC',
    fitScore: 0.8,
    intentScore: 0.7,
    reachabilityScore: 0.6,
    dedupeKey,
    profile: {},
    evidence: [],
    contacts: [],
  });
  const { job, leads } = await repository.createDiscoveryJob(principal, {
    companyId,
    marketAnalysisId: analysis.id,
    mode: 'FOCUS',
    criteria: { product: '玻璃绝缘子' },
    targetCount: 2,
    modelProvider: 'fake',
    modelName: 'fake-1',
    modelMode: 'simulated',
    leads: [
      leadInput(`Deferred Buyer ${randomUUID().slice(0, 8)}`, `dd-${randomUUID()}`),
      leadInput(`Open Buyer ${randomUUID().slice(0, 8)}`, `od-${randomUUID()}`),
    ],
  });
  return { profile, analysis, job, leads };
}

describe.skipIf(!reachable)('routes 冒烟回归 · 真实 Postgres', () => {
  beforeAll(async () => {
    const pool = new Pool({ connectionString: BASE_URL, max: 1 });
    await runMigrations(pool, MIGRATIONS_DIR);
    await pool.end();
  }, 60000);

  it('同一企业同址送达通知和原信回复均能落库，跨地址不复用', async () => {
    const fixture = await createPgFixture();
    const { app, repository: repo, principal: p } = fixture;
    try {
      const { company, customer, channel } = await seedCustomerChain(fixture, '邮件凭证');
      const id = randomUUID() + '@sender.example',
        cid = company.id,
        address = channel.address;
      const out = {
        id: randomUUID(),
        tenantId: p.tenantId,
        companyId: cid,
        customerId: customer.id,
        channelId: channel.id,
        conversationId: randomUUID(),
        channelType: 'EMAIL',
        origin: 'SMTP_API',
        direction: 'OUTBOUND',
        externalReference: 'smtp:' + id,
        occurredAt: new Date(Date.now() - 1000).toISOString(),
      } as ConversationMessage;
      await recordRecipient(repo, p, cid, id, address);
      const at = new Date().toISOString();
      expect(await recordDeliveryReport(repo, p, cid, 'other@bad.example', id, at)).toBe(false);
      expect(await recordDeliveryReport(repo, p, cid, address, id, at)).toBe(true);
      expect(await deliveryReport(repo, p, cid, customer.id, channel.id, address, [out], Date.now())).toBe(at);
      const msg = {
        ...out,
        id: randomUUID(),
        externalReference: 'imap:ref',
        origin: 'IMAP_SYNC',
        direction: 'INBOUND',
        occurredAt: at,
        originalText: 'Please send me a quote',
      } as ConversationMessage;
      expect(await linkedReply(repo, p, cid, address, msg, [out], Date.now())).toBeUndefined();
      await recordThreadHeader(repo, p, msg, address, id);
      expect(await linkedReply(repo, p, cid, address, msg, [out], Date.now())).toMatchObject({ recipientMatched: true });
      expect(await linkedReply(repo, p, cid, 'other@bad.example', msg, [out], Date.now())).toBeUndefined();
    } finally {
      await app.close();
    }
  });
  it('mark-executed：COPIED 触达草稿 200，消息/会话/客户状态/审计全链路落库', async () => {
    const fixture = await createPgFixture();
    const { app, repository, user, principal } = fixture;
    try {
      const { company, customer, channel } = await seedCustomerChain(fixture, '执行');
      const draft = await repository.createOutreachDraft(principal, {
        companyId: company.id,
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

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action: 'mark-executed', payload: { draftId: draft.id, externalReference: 'pg-ext-001' } },
      });
      expect(response.statusCode, response.body).toBe(200);

      // 草稿 EXECUTED + externalReference 落库
      const executed = await repository.getOutreachDraft(principal, draft.id);
      expect(executed?.status).toBe('EXECUTED');
      expect(executed?.externalReference).toBe('pg-ext-001');
      expect(executed?.executedAt).toBeTruthy();

      // 会话消息：occurred_at 非空（冒烟 500 的缺字段），方向/来源/外发参照正确
      const conversation = await repository.getCustomerConversation(principal, customer.id);
      expect(conversation).toBeTruthy();
      const messages = await repository.listConversationMessages(principal, conversation!.id);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        direction: 'OUTBOUND',
        origin: 'OUTREACH_EXECUTION',
        externalReference: 'pg-ext-001',
        channelId: channel.id,
      });
      expect(messages[0]!.occurredAt).toBeTruthy();
      expect(Number.isNaN(Date.parse(messages[0]!.occurredAt))).toBe(false);
      expect(conversation!.state).toBe('WAITING_CUSTOMER');

      // 客户进入 ACTIVE，下一步动作清空排期
      const reloaded = await repository.getCustomer(principal, customer.id);
      expect(reloaded?.status).toBe('ACTIVE');
      expect(reloaded?.nextAction).toContain('等待客户回复');

      // 审计行落库且 entity_id 是草稿 uuid
      const audits = await repository.listAudit(principal, 20);
      const audit = audits.find((row) => row.action === 'OUTREACH_EXECUTED');
      expect(audit?.entityId).toBe(draft.id);

      // 重复登记：草稿已不是 COPIED → 409，不产生第二条消息
      const again = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action: 'mark-executed', payload: { draftId: draft.id } },
      });
      expect(again.statusCode).toBe(409);
      expect(await repository.listConversationMessages(principal, conversation!.id)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('mark-executed：COPIED 回复草稿 200，REPLY_EXECUTION 消息写入既有会话', async () => {
    const fixture = await createPgFixture();
    const { app, repository, user, principal } = fixture;
    try {
      const { company, customer, channel } = await seedCustomerChain(fixture, '回复执行');
      const conversation = await repository.ensureConversation(principal, company.id, customer.id);
      await repository.createConversationMessage(principal, {
        companyId: company.id,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Please send your quotation.',
        chineseText: '请发来贵司报价。',
        externalReference: null,
        // The imported message predates the draft. Avoid racing the database server's clock.
        occurredAt: new Date(Date.now() - 60000).toISOString(),
      });
      const replyDraft = await repository.createReplyDraft(principal, {
        companyId: company.id,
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

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action: 'mark-executed', payload: { draftId: replyDraft.id } },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect((await repository.getReplyDraft(principal, replyDraft.id))?.status).toBe('EXECUTED');
      const messages = await repository.listConversationMessages(principal, conversation.id);
      expect(messages).toHaveLength(2);
      const outbound = messages.find((row) => row.direction === 'OUTBOUND');
      expect(outbound).toMatchObject({ origin: 'REPLY_EXECUTION', conversationId: conversation.id });
      expect(outbound!.occurredAt).toBeTruthy();
      expect(
        (await repository.listAudit(principal, 20)).some((row) => row.action === 'REPLY_EXECUTED' && row.entityId === replyDraft.id),
      ).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('edit-draft：回复草稿重译产生版本链（conversationId 必填不再撞 NOT NULL）', async () => {
    const fixture = await createPgFixture();
    const { app, repository, user, principal } = fixture;
    try {
      const { company, customer, channel } = await seedCustomerChain(fixture, '重译');
      const conversation = await repository.ensureConversation(principal, company.id, customer.id);
      const replyDraft = await repository.createReplyDraft(principal, {
        companyId: company.id,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        targetLanguage: 'English',
        subject: 'Re: delivery',
        chineseText: '您好，交期预计四十五天，型号资料索引已附。',
        localizedText: 'Hello, lead time is about 45 days and the model index is attached.',
        rationale: ['依据'],
        communicationSummary: '客户确认交期',
        missingInformation: ['项目电压等级'],
        recommendedNextAction: '人工复核后回复',
        warnings: [],
        modelProvider: 'fake',
        modelName: 'fake-1',
        modelMode: 'simulated',
        parentDraftId: null,
      });

      const edited = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          action: 'edit-draft',
          payload: { draftId: replyDraft.id, body: '您好，交期确认为四十五天，随附型号资料索引，请项目侧复核电压等级要求。' },
        },
      });
      expect(edited.statusCode, edited.body).toBe(200);
      const next = edited.json().data.draft as {
        id: string;
        version: number;
        conversationId: string;
        parentDraftId: string;
        communicationSummary: string;
        missingInformation: string[];
        recommendedNextAction: string;
      };
      expect(next.version).toBe(2);
      expect(next.conversationId).toBe(conversation.id);
      expect(next.parentDraftId).toBe(replyDraft.id);
      // 回复专有字段沿版本链继承
      expect(next.communicationSummary).toBe('客户确认交期');
      expect(next.missingInformation).toEqual(['项目电压等级']);
      expect(next.recommendedNextAction).toBe('人工复核后回复');
      // 父版本 SUPERSEDED，版本链在 PG 唯一约束下递增
      expect((await repository.getReplyDraft(principal, replyDraft.id))?.status).toBe('SUPERSEDED');
      expect((await repository.getReplyDraft(principal, next.id))?.version).toBe(2);
      const audits = await repository.listAudit(principal, 20);
      expect(audits.some((row) => row.action === 'REPLY_DRAFT_RELOCALIZED' && row.entityId === next.id)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('upsert-buyer-review：DEFERRED 决策 200，审计 entity_id 为 lead uuid 且复合键在 details', async () => {
    const fixture = await createPgFixture();
    const { app, repository, user, principal } = fixture;
    try {
      const company = await repository.createCompany(principal, { legalName: 'PG验收暂缓制造有限公司', displayName: 'PG验收暂缓' });
      const { job, leads } = await seedDiscoveryChain(fixture, company.id);
      const [deferredLead] = leads;

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          action: 'upsert-buyer-review',
          payload: { jobId: job.id, leadId: deferredLead!.id, status: 'DEFERRED', reason: '主体待核实' },
        },
      });
      expect(response.statusCode, response.body).toBe(200);

      const records = await repository.listWorkspaceRecords(principal, company.id, 'BUYER_REVIEW');
      const record = records.find((row) => row.recordKey === `${job.id}:${deferredLead!.id}`);
      expect((record?.data as Record<string, unknown>)['state']).toBe('DEFERRED');

      const audits = await repository.listAudit(principal, 20);
      const audit = audits.find((row) => row.action === 'BUYER_REVIEW_UPDATED');
      expect(audit, '审计行必须落库（500 时代为部分写入）').toBeTruthy();
      // entity_id 必须是 lead 的 uuid，复合键只能在 after details 里
      expect(audit!.entityId).toBe(deferredLead!.id);
      const after = audit!.after as Record<string, unknown>;
      expect(after['recordKey']).toBe(`${job.id}:${deferredLead!.id}`);
      expect(after['jobId']).toBe(job.id);
      expect(after['leadId']).toBe(deferredLead!.id);
      expect(after['state']).toBe('DEFERRED');

      // SQL 侧复核：audit_events.entity_id 确实以 uuid 落库
      await repository.withTenant(principal, async (c) => {
        const rows = await c.query('SELECT entity_id::text eid, after_json FROM audit_events WHERE tenant_id=$1 AND action=$2', [
          principal.tenantId,
          'BUYER_REVIEW_UPDATED',
        ]);
        expect(rows.rows).toHaveLength(1);
        expect(rows.rows[0]!.eid).toBe(deferredLead!.id);
        expect(rows.rows[0]!.after_json['recordKey']).toContain(':');
        return null;
      });
    } finally {
      await app.close();
    }
  });

  it('import-leads：DEFERRED 候选 409 BUYER_DEFERRED 不产生客户，开放候选正常导入', async () => {
    const fixture = await createPgFixture();
    const { app, repository, user, principal } = fixture;
    try {
      const company = await repository.createCompany(principal, { legalName: 'PG验收拦截制造有限公司', displayName: 'PG验收拦截' });
      const { job, leads } = await seedDiscoveryChain(fixture, company.id);
      const [deferredLead, openLead] = leads;

      // 先暂缓其中一条候选
      const defer = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          action: 'upsert-buyer-review',
          payload: { jobId: job.id, leadId: deferredLead!.id, status: 'DEFERRED', reason: '时机未到' },
        },
      });
      expect(defer.statusCode).toBe(200);

      // 确定性 import-leads 必须拦截（冒烟时完全没查 BUYER_REVIEW）
      const blocked = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action: 'import-leads', payload: { companyId: company.id, leadIds: [deferredLead!.id] } },
      });
      expect(blocked.statusCode, blocked.body).toBe(409);
      expect(blocked.json().error.code).toBe('BUYER_DEFERRED');
      expect(blocked.json().error.message).toBe('候选企业已暂缓，请先恢复筛选');
      expect((await repository.listCustomers(principal, company.id)).some((c) => c.sourceLeadId === deferredLead!.id)).toBe(false);

      // 混选开放 + 暂缓也整体拦截（不部分导入）
      const mixed = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action: 'import-leads', payload: { companyId: company.id, leadIds: [openLead!.id, deferredLead!.id] } },
      });
      expect(mixed.statusCode).toBe(409);
      expect((await repository.listCustomers(principal, company.id)).some((c) => c.sourceLeadId === openLead!.id)).toBe(false);

      // 对照组：开放候选 200 导入成功
      const imported = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action: 'import-leads', payload: { companyId: company.id, leadIds: [openLead!.id] } },
      });
      expect(imported.statusCode, imported.body).toBe(200);
      expect((await repository.listCustomers(principal, company.id)).some((c) => c.sourceLeadId === openLead!.id)).toBe(true);

      // 恢复筛选后（OPEN）暂缓候选可导入
      const restore = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action: 'upsert-buyer-review', payload: { jobId: job.id, leadId: deferredLead!.id, status: 'OPEN' } },
      });
      expect(restore.statusCode).toBe(200);
      const afterRestore = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action: 'import-leads', payload: { companyId: company.id, leadIds: [deferredLead!.id] } },
      });
      expect(afterRestore.statusCode, afterRestore.body).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('workspace/open：latestMarketAnalysis 取版本最高者（bug5 回归）', async () => {
    const fixture = await createPgFixture();
    const { app, repository, user, principal } = fixture;
    try {
      const company = await repository.createCompany(principal, { legalName: 'PG验收市场制造有限公司', displayName: 'PG验收市场' });
      const { analysis } = await seedDiscoveryChain(fixture, company.id);
      expect(analysis.version).toBe(1);
      // 再生成两版，最高版本为 3；v1 是最低版本，.at(-1) 时代会错取它
      const scope = { product: '玻璃绝缘子', hsCode: '854610' };
      await repository.createMarketAnalysis(principal, {
        companyId: company.id,
        profileVersionId: analysis.profileVersionId,
        modelProvider: 'fake',
        modelName: 'fake-1',
        modelMode: 'simulated',
        scope,
        analysis: { round: 2 },
        evidence: [],
      });
      const third = await repository.createMarketAnalysis(principal, {
        companyId: company.id,
        profileVersionId: analysis.profileVersionId,
        modelProvider: 'fake',
        modelName: 'fake-1',
        modelMode: 'simulated',
        scope,
        analysis: { round: 3 },
        evidence: [],
      });
      expect(third.analysis.version).toBe(3);

      const opened = await app.inject({
        method: 'POST',
        url: '/api/v1/workspace/open',
        headers: auth(user.token),
        payload: { companyId: company.id },
      });
      expect(opened.statusCode, opened.body).toBe(200);
      const latest = opened.json().latestMarketAnalysis as { id: string; version: number } | null;
      expect(latest?.version).toBe(3);
      expect(latest?.id).toBe(third.analysis.id);
    } finally {
      await app.close();
    }
  });
});

describe.skipIf(reachable)('routes 冒烟回归 · 环境说明', () => {
  it('Postgres 不可达，集成测试已跳过（不假装通过）', () => {
    console.warn('postgres unreachable at', BASE_URL, '— integration tests skipped');
    expect(true).toBe(true);
  });
});

afterAll(async () => {
  // 各 fixture 在测试内 app.close()；此处仅兜底。
});
