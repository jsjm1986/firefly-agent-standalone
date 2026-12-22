/**
 * PostgresRepository 抽样集成测试（真实 Postgres，127.0.0.1:5433）。
 * 覆盖缺口修复重点：email_connections 五方法、报价版本幂等/审计、
 * 注册/登录引导、租户隔离、草稿状态机、客户记忆乐观并发、用量配额。
 * 测试用随机租户/邮箱天然隔离；连接失败则跳过并注明（不假装通过）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMigrationFiles, runMigrations } from '../../src/db/migrate.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import type { Customer, Principal } from '../../src/db/types.js';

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

function freshPrincipal(): Principal {
  return { tenantId: randomUUID(), userId: randomUUID(), email: `u-${randomUUID()}@example.com`, role: 'OWNER' };
}

describe.skipIf(!reachable)('PostgresRepository · 真实 Postgres 集成', () => {
  let repo: PostgresRepository;
  const owner = freshPrincipal();
  const outsider = freshPrincipal();

  beforeAll(async () => {
    repo = new PostgresRepository(BASE_URL);
    // 确保迁移已应用（幂等）
    const pool = new Pool({ connectionString: BASE_URL, max: 1 });
    await runMigrations(pool, MIGRATIONS_DIR);
    await pool.end();
    await repo.bootstrapPrincipal(owner, '集成测试租户');
    await repo.bootstrapPrincipal(outsider, '外部租户');
  }, 60000);

  afterAll(async () => {
    await repo?.close();
  });

  it('注册/登录引导：registerTenantOwner + findAuthIdentity + 邮箱唯一冲突', async () => {
    const email = `reg-${randomUUID()}@example.com`;
    const created = await repo.registerTenantOwner({ email, tenantName: '注册测试', displayName: '注册者', passwordHash: 'scrypt:fake' });
    expect(created.principal.role).toBe('OWNER');
    const identity = await repo.findAuthIdentity(email);
    expect(identity?.tenantId).toBe(created.principal.tenantId);
    expect(identity?.passwordHash).toBe('scrypt:fake');
    expect(await repo.findAuthIdentity(`none-${randomUUID()}@example.com`)).toBeNull();
    // 重复注册同一邮箱 → 23505 唯一冲突（路由层映射为 409）
    await expect(repo.registerTenantOwner({ email, tenantName: 'x', displayName: 'x x', passwordHash: 'h' })).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('企业/客户租户隔离：跨租户读取为 null 或空数组', async () => {
    const company = await repo.createCompany(owner, { legalName: '隔离测试公司', displayName: '隔离' });
    expect(await repo.getCompany(outsider, company.id)).toBeNull();
    expect((await repo.listCompanies(outsider)).some((c) => c.id === company.id)).toBe(false);
    expect((await repo.getCompany(owner, company.id))?.legalName).toBe('隔离测试公司');
  });

  it('【缺口修复】email_connections：upsert 合并、stateHash 定位、internal 更新', async () => {
    const company = await repo.createCompany(owner, { legalName: '邮箱测试公司', displayName: '邮箱' });
    expect(await repo.getEmailConnection(owner, company.id)).toBeNull();
    const created = await repo.upsertEmailConnection(owner, {
      companyId: company.id,
      provider: 'ZOHO',
      domain: 'mail-test.example.com',
      primarySender: 'sales@mail-test.example.com',
      dkimSelector: 'zmail',
      status: 'DOMAIN_PENDING',
    });
    expect(created.status).toBe('DOMAIN_PENDING');
    expect(created.dkimSelector).toBe('zmail');
    // upsert 合并：只改状态与 oauth 字段，domain 等保留
    const pending = await repo.upsertEmailConnection(owner, {
      companyId: company.id,
      status: 'OAUTH_PENDING',
      oauthStateHash: `state-${randomUUID()}`,
      oauthStateExpiresAt: new Date(Date.now() + 600000).toISOString(),
    });
    expect(pending.id).toBe(created.id);
    expect(pending.domain).toBe('mail-test.example.com');
    expect(pending.status).toBe('OAUTH_PENDING');
    const found = await repo.findEmailConnectionByOAuthStateHash(pending.oauthStateHash!);
    expect(found?.id).toBe(created.id);
    const connected = await repo.updateEmailConnectionInternal(created.id, {
      status: 'CONNECTED',
      providerAccountId: 'acc-1',
      encryptedAccessToken: 'enc-token',
      oauthStateHash: null,
      oauthStateExpiresAt: null,
      connectedAt: new Date().toISOString(),
    });
    expect(connected?.status).toBe('CONNECTED');
    expect(connected?.encryptedAccessToken).toBe('enc-token');
    expect(await repo.findEmailConnectionByOAuthStateHash(pending.oauthStateHash!)).toBeNull();
    // 跨租户读取为空
    expect(await repo.getEmailConnection(outsider, company.id)).toBeNull();
  });

  it('【缺口修复】email_connections：replyAddress / lastInboundCount 全链路 roundtrip', async () => {
    const company = await repo.createCompany(owner, { legalName: '回址测试公司', displayName: '回址' });
    // 1) upsert 写入 replyAddress（租户管理员路径，对应 PUT 路由）并能读回
    const created = await repo.upsertEmailConnection(owner, {
      companyId: company.id,
      provider: 'ZOHO',
      domain: 'reply-test.example.com',
      primarySender: 'sales@reply-test.example.com',
      replyAddress: 'contact@reply-test.example.com',
      dkimSelector: 'zmail',
      status: 'DOMAIN_PENDING',
    });
    expect(created.replyAddress).toBe('contact@reply-test.example.com');
    expect(created.lastInboundCount ?? null).toBeNull();
    const reread = await repo.getEmailConnection(owner, company.id);
    expect(reread?.replyAddress).toBe('contact@reply-test.example.com');
    // 2) upsert 合并不携带 replyAddress 时不丢值；携带时覆盖（含显式 null 清空）
    const untouched = await repo.upsertEmailConnection(owner, { companyId: company.id, status: 'DNS_READY' });
    expect(untouched.replyAddress).toBe('contact@reply-test.example.com');
    const overwritten = await repo.upsertEmailConnection(owner, { companyId: company.id, replyAddress: 'inbox@reply-test.example.com' });
    expect(overwritten.replyAddress).toBe('inbox@reply-test.example.com');
    const cleared = await repo.upsertEmailConnection(owner, { companyId: company.id, replyAddress: null });
    expect(cleared.replyAddress ?? null).toBeNull();
    // 3) lastInboundCount 经 upsert（收件箱同步路由路径）写入并读回
    const synced = await repo.upsertEmailConnection(owner, {
      companyId: company.id,
      lastInboundCount: 3,
      lastSyncAt: new Date().toISOString(),
    });
    expect(synced.lastInboundCount).toBe(3);
    expect((await repo.getEmailConnection(owner, company.id))?.lastInboundCount).toBe(3);
    // 4) lastInboundCount 经 security definer 内部路径（durable/系统级）写入后读回一致
    const internal = await repo.updateEmailConnectionInternal(created.id, {
      lastInboundCount: 7,
      replyAddress: 'sys@reply-test.example.com',
    });
    expect(internal?.lastInboundCount).toBe(7);
    expect(internal?.replyAddress).toBe('sys@reply-test.example.com');
    const finalRead = await repo.getEmailConnection(owner, company.id);
    expect(finalRead?.lastInboundCount).toBe(7);
    expect(finalRead?.replyAddress).toBe('sys@reply-test.example.com');
  });

  it('decideClaim：写 claim_approvals 行（含 comment），跨租户返回 null 且不写审批', async () => {
    const company = await repo.createCompany(owner, { legalName: '断言测试公司', displayName: '断言' });
    const { claims } = await repo.createProfile(owner, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake-1',
      modelMode: 'simulated',
      profile: { summary: 'x' },
      claims: [{ category: '产能', claimText: '年产 500 万片', confidence: 0.9, sensitive: false }],
    });
    const decided = await repo.decideClaim(owner, claims[0]!.id, 'APPROVED', '已电话核实');
    expect(decided?.status).toBe('APPROVED');
    await repo.withTenant(owner, async (c) => {
      const rows = await c.query('SELECT * FROM claim_approvals WHERE tenant_id=$1 AND claim_id=$2', [owner.tenantId, claims[0]!.id]);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]!.comment).toBe('已电话核实');
      expect(rows.rows[0]!.decision).toBe('APPROVED');
      expect(String(rows.rows[0]!.decided_by)).toBe(owner.userId);
      return null;
    });
    // 无 comment 时写 NULL；跨租户/未知 claim 返回 null 且不产生审批行
    await repo.decideClaim(owner, claims[0]!.id, 'REJECTED');
    expect(await repo.decideClaim(outsider, claims[0]!.id, 'APPROVED', '不应记录')).toBeNull();
    expect(await repo.decideClaim(owner, randomUUID(), 'APPROVED', '不应记录')).toBeNull();
    await repo.withTenant(owner, async (c) => {
      const rows = await c.query('SELECT * FROM claim_approvals WHERE tenant_id=$1 AND claim_id=$2 ORDER BY decided_at', [
        owner.tenantId,
        claims[0]!.id,
      ]);
      expect(rows.rows).toHaveLength(2);
      expect(rows.rows[1]!.comment).toBeNull();
      return null;
    });
  });

  it('【缺口修复】报价版本：幂等重放、409 冲突、revision 递增、审计写入、版本不可变触发器', async () => {
    const tenantId = owner.tenantId;
    const companyId = randomUUID();
    const candidate = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      input: { currency: 'USD' },
      result: { computedTotal: '100' },
    };
    const key = `q-key-${randomUUID()}`;
    const first = await repo.createQuoteVersion({
      tenantId,
      companyId,
      actorId: owner.userId,
      idempotencyKey: key,
      requestHash: 'a'.repeat(64),
      candidate,
    });
    expect(first.replayed).toBe(false);
    expect(first.version.revision).toBe(1);
    const replay = await repo.createQuoteVersion({
      tenantId,
      companyId,
      actorId: owner.userId,
      idempotencyKey: key,
      requestHash: 'a'.repeat(64),
      candidate,
    });
    expect(replay.replayed).toBe(true);
    await expect(
      repo.createQuoteVersion({ tenantId, companyId, actorId: owner.userId, idempotencyKey: key, requestHash: 'c'.repeat(64), candidate }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const second = await repo.createQuoteVersion({
      tenantId,
      companyId,
      actorId: owner.userId,
      idempotencyKey: `q-key-${randomUUID()}`,
      requestHash: 'b'.repeat(64),
      candidate: { ...candidate, id: randomUUID() },
    });
    expect(second.version.revision).toBe(2);
    const versions = await repo.listQuoteVersions(tenantId, companyId);
    expect(versions.map((v) => v.revision)).toEqual([2, 1]);
    // quotation_audit 已写入 + 不可变触发器拒绝 UPDATE
    await repo.withTenant(owner, async (c) => {
      const audit = await c.query('SELECT * FROM quotation_audit WHERE tenant_id=$1 AND company_id=$2', [tenantId, companyId]);
      expect(audit.rows.length).toBeGreaterThanOrEqual(2);
      await expect(
        c.query('UPDATE quotation_versions SET snapshot=$3 WHERE tenant_id=$1 AND company_id=$2', [
          tenantId,
          companyId,
          JSON.stringify({}),
        ]),
      ).rejects.toThrow();
      return null;
    });
  });

  it('客户录入 + 记忆乐观并发（MEMORY_CHANGED / MEMORY_REPLACED）', async () => {
    const company = await repo.createCompany(owner, { legalName: '记忆测试公司', displayName: '记忆' });
    await repo.createCustomerIntake(
      owner,
      company.id,
      [{ legalName: 'Mem Corp', countryCode: 'PL', contact: 'Piotr', email: 'piotr@mem.example' }],
      false,
    );
    const customer = (await repo.listCustomers(owner, company.id))[0]!;
    expect(customer.legalName).toBe('Mem Corp');
    expect(customer.contacts).toHaveLength(1);
    const entry = () => ({ key: randomUUID(), sourceMessageId: randomUUID(), kind: '需求', text: '需要型号资料', author: owner.userId });
    const m1 = await repo.createCustomerMemory(owner, customer.id, entry(), 0);
    expect(m1).toHaveLength(1);
    await expect(repo.createCustomerMemory(owner, customer.id, entry(), 0)).rejects.toMatchObject({ code: 'MEMORY_CHANGED' });
    const m2 = await repo.createCustomerMemory(owner, customer.id, { ...entry(), replaces: m1![0]!.id }, 1);
    expect(m2).toHaveLength(2);
    await expect(repo.createCustomerMemory(owner, customer.id, { ...entry(), replaces: m1![0]!.id }, 2)).rejects.toMatchObject({
      code: 'MEMORY_REPLACED',
    });
    // preview 不落库
    const previewItems = await repo.createCustomerIntake(owner, company.id, [{ legalName: 'Preview Co', countryCode: 'BR' }], true);
    expect(previewItems[0]!.action).toBe('CREATE');
    expect((await repo.listCustomers(owner, company.id)).some((c) => c.legalName === 'Preview Co')).toBe(false);
  });

  it('触达草稿状态机 + 版本递增 + 父草稿 SUPERSEDED', async () => {
    const company = await repo.createCompany(owner, { legalName: '草稿测试公司', displayName: '草稿' });
    await repo.createCustomerIntake(owner, company.id, [{ legalName: 'Draft Co', countryCode: 'VN' }], false);
    const customer: Customer = (await repo.listCustomers(owner, company.id))[0]!;
    const channel = await repo.createCustomerChannel(owner, {
      companyId: company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'hello@draft.example',
      displayName: 'Draft',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const input = {
      companyId: company.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      targetLanguage: 'en',
      subject: 's',
      chineseText: '中文',
      localizedText: 'en-text',
      rationale: ['依据1'],
      warnings: [] as string[],
      evidenceClaimIds: [] as string[],
      modelProvider: 'fake',
      modelName: 'fake-1',
      modelMode: 'live',
      parentDraftId: null,
    };
    const first = await repo.createOutreachDraft(owner, input);
    expect(first.version).toBe(1);
    const second = await repo.createOutreachDraft(owner, { ...input, parentDraftId: first.id });
    expect(second.version).toBe(2);
    expect((await repo.getOutreachDraft(owner, first.id))?.status).toBe('SUPERSEDED');
    expect(await repo.transitionOutreachDraft(owner, second.id, 'REVIEWED', 'EXECUTED')).toBeNull();
    const reviewed = await repo.transitionOutreachDraft(owner, second.id, 'DRAFT', 'REVIEWED');
    expect(reviewed?.reviewedBy).toBe(owner.userId);
    const executed = await repo.transitionOutreachDraft(owner, second.id, 'REVIEWED', 'COPIED');
    expect(executed?.copiedAt).toBeTruthy();
    expect(await repo.transitionOutreachDraft(outsider, second.id, 'COPIED', 'EXECUTED')).toBeNull();
  });

  it('【生产阻断修复】会话消息去重键对齐唯一索引：同渠道同 externalRef 跨客户幂等返回既有消息（不撞 23505）', async () => {
    const company = await repo.createCompany(owner, { legalName: '去重测试公司', displayName: '去重' });
    await repo.createCustomerIntake(
      owner,
      company.id,
      [
        { legalName: 'Dedup A', countryCode: 'BR' },
        { legalName: 'Dedup B', countryCode: 'ES' },
      ],
      false,
    );
    const [customerA, customerB] = await repo.listCustomers(owner, company.id);
    const channel = await repo.createCustomerChannel(owner, {
      companyId: company.id,
      customerId: customerA!.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'dedup@example.com',
      displayName: 'Dedup',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const conversationA = await repo.ensureConversation(owner, company.id, customerA!.id);
    const externalReference = `ext-${randomUUID()}`;
    const baseInput = {
      companyId: company.id,
      channelId: channel.id,
      channelType: 'EMAIL' as const,
      direction: 'INBOUND' as const,
      origin: 'MANUAL_IMPORT' as const,
      originalText: 'hello',
      chineseText: '你好',
      occurredAt: new Date().toISOString(),
    };
    const first = await repo.createConversationMessage(owner, {
      ...baseInput,
      conversationId: conversationA.id,
      customerId: customerA!.id,
      externalReference,
    });
    // 同输入重放 → 同一行（幂等）
    const replay = await repo.createConversationMessage(owner, {
      ...baseInput,
      conversationId: conversationA.id,
      customerId: customerA!.id,
      externalReference,
    });
    expect(replay.id).toBe(first.id);
    // 跨客户/跨会话但同 (tenant,channel,externalReference)：命中索引语义的去重，
    // 返回既有消息而不是 INSERT 撞 23505 上浮错误。
    const conversationB = await repo.ensureConversation(owner, company.id, customerB!.id);
    const crossCustomer = await repo.createConversationMessage(owner, {
      ...baseInput,
      conversationId: conversationB.id,
      customerId: customerB!.id,
      externalReference,
    });
    expect(crossCustomer.id).toBe(first.id);
    await repo.withTenant(owner, async (c) => {
      const rows = await c.query('SELECT * FROM conversation_messages WHERE tenant_id=$1 AND external_reference=$2', [
        owner.tenantId,
        externalReference,
      ]);
      expect(rows.rows).toHaveLength(1);
      return null;
    });
    // 无 externalReference 不去重：每次都插入新行
    const noRef1 = await repo.createConversationMessage(owner, {
      ...baseInput,
      conversationId: conversationA.id,
      customerId: customerA!.id,
      externalReference: null,
    });
    const noRef2 = await repo.createConversationMessage(owner, {
      ...baseInput,
      conversationId: conversationA.id,
      customerId: customerA!.id,
      externalReference: null,
    });
    expect(noRef1.id).not.toBe(noRef2.id);
    // 不同 externalReference 正常插入
    const other = await repo.createConversationMessage(owner, {
      ...baseInput,
      conversationId: conversationB.id,
      customerId: customerB!.id,
      externalReference: `ext-${randomUUID()}`,
    });
    expect(other.id).not.toBe(first.id);
  });

  it('【生产阻断修复】listRecentConversationMessages：批量窗口查询，SQL 层截断 limit 且携带总数', async () => {
    const company = await repo.createCompany(owner, { legalName: '批量消息测试公司', displayName: '批量' });
    await repo.createCustomerIntake(
      owner,
      company.id,
      [
        { legalName: 'Recent A', countryCode: 'BR' },
        { legalName: 'Recent B', countryCode: 'ES' },
      ],
      false,
    );
    const [customerA, customerB] = await repo.listCustomers(owner, company.id);
    const channel = await repo.createCustomerChannel(owner, {
      companyId: company.id,
      customerId: customerA!.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'recent@example.com',
      displayName: 'Recent',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const conversationA = await repo.ensureConversation(owner, company.id, customerA!.id);
    const conversationB = await repo.ensureConversation(owner, company.id, customerB!.id);
    const write = async (conversationId: string, customerId: string, index: number) =>
      repo.createConversationMessage(owner, {
        companyId: company.id,
        conversationId,
        customerId,
        channelId: channel.id,
        channelType: 'EMAIL',
        direction: 'OUTBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: `m-${conversationId.slice(0, 4)}-${index}`,
        chineseText: '消息',
        externalReference: null,
        occurredAt: new Date(Date.UTC(2024, 0, 1, 0, 0, index)).toISOString(),
      });
    for (const index of [0, 1, 2, 3, 4]) await write(conversationA.id, customerA!.id, index);
    await write(conversationB.id, customerB!.id, 0);
    const result = await repo.listRecentConversationMessages(owner, [conversationA.id, conversationB.id, randomUUID()], 2);
    const bucketA = result.get(conversationA.id);
    expect(bucketA?.total).toBe(5);
    expect(bucketA?.messages).toHaveLength(2);
    // 最近的 2 条且数组内保持时间升序
    expect(bucketA?.messages.map((row) => row.originalText)).toEqual([
      `m-${conversationA.id.slice(0, 4)}-3`,
      `m-${conversationA.id.slice(0, 4)}-4`,
    ]);
    const bucketB = result.get(conversationB.id);
    expect(bucketB?.total).toBe(1);
    expect(bucketB?.messages).toHaveLength(1);
    // 无消息的会话不出现；跨租户不可见
    expect(result.has(randomUUID())).toBe(false);
    expect((await repo.listRecentConversationMessages(outsider, [conversationA.id], 2)).size).toBe(0);
    expect((await repo.listRecentConversationMessages(owner, [], 2)).size).toBe(0);
  });

  it('mutateWorkspaceRecord 并发串行化：双写者不丢更新（行锁 delta 根治证明）', async () => {
    // 竞态原型：深抓与调查合并同发时全数组覆写互冲——本测试两路并发 prepend 不同条目，
    // 行锁串行化+mutation 对最新状态重放，最终两者都必须存在。
    const companyId = (await repo.createCompany(owner, { legalName: '并发测试公司A', displayName: '并发A' })).id;
    const key = `race-${randomUUID()}`;
    const writer = (itemId: string) =>
      repo.mutateWorkspaceRecord(owner, companyId, 'PROSPECT_POOL', key, (current) => {
        const items = (current?.['items'] as Array<Record<string, unknown>> | undefined) ?? [];
        if (items.some((it) => it['id'] === itemId)) return null;
        const base = current ?? { frontierKey: key };
        return { ...base, items: [{ id: itemId }, ...items] };
      });
    const [r1, r2] = await Promise.all([writer('item-A'), writer('item-B')]);
    expect([r1, r2]).toContain('written');
    const rows = await repo.listWorkspaceRecords(owner, companyId, 'PROSPECT_POOL');
    const hit = rows.find((row) => row.recordKey === key);
    const ids = ((hit?.data['items'] as Array<Record<string, unknown>>) ?? []).map((it) => it['id']);
    expect(ids).toContain('item-A');
    expect(ids).toContain('item-B');
  });

  it('mutateWorkspaceRecord 插入竞态：双并发写不存在记录——一胜一重试，两成果并存的唯一记录', async () => {
    // 最锋利竞态：两写者同读 null，一插入成功，另一撞 ON CONFLICT 重试循环重读重放——
    // 若重放缺失则后到者静默丢失（并发登记撞车病灶的原语级复现）。
    const companyId = (await repo.createCompany(owner, { legalName: '插入竞态公司', displayName: '插竞' })).id;
    const key = `ins-race-${randomUUID()}`;
    const writer = (tag: string) =>
      repo.mutateWorkspaceRecord(owner, companyId, 'PROSPECT_POOL', key, (current) => {
        const items = (current?.['items'] as Array<Record<string, unknown>> | undefined) ?? [];
        if (items.some((it) => it['id'] === tag)) return null;
        const base = current ?? { frontierKey: key };
        return { ...base, items: [{ id: tag }, ...items] };
      });
    await Promise.all([writer('first'), writer('second')]);
    const rows = await repo.listWorkspaceRecords(owner, companyId, 'PROSPECT_POOL');
    const hits = rows.filter((row) => row.recordKey === key);
    expect(hits).toHaveLength(1); // 绝无重复记录
    const ids = ((hits[0]?.data['items'] as Array<Record<string, unknown>>) ?? []).map((it) => it['id']);
    expect(ids.sort()).toEqual(['first', 'second']);
  });

  it('mutateWorkspaceRecord noop 语义：mutation 返回 null 不写库且报 noop', async () => {
    const companyId = (await repo.createCompany(owner, { legalName: 'noop测试公司', displayName: 'noop' })).id;
    const key = `noop-${randomUUID()}`;
    const res = await repo.mutateWorkspaceRecord(owner, companyId, 'PROSPECT_POOL', key, () => null);
    expect(res).toBe('noop');
    const rows = await repo.listWorkspaceRecords(owner, companyId, 'PROSPECT_POOL');
    expect(rows.find((row) => row.recordKey === key)).toBeUndefined();
  });

  it('mutateWorkspaceRecord 租户隔离：他租户不可见不可写（行锁不跨租户泄漏）', async () => {
    const companyId = (await repo.createCompany(owner, { legalName: '租户隔离公司', displayName: '租隔' })).id;
    const key = `tenant-${randomUUID()}`;
    await repo.mutateWorkspaceRecord(owner, companyId, 'PROSPECT_POOL', key, () => ({ items: [{ id: 'x' }] }));
    const outRows = await repo.listWorkspaceRecords(outsider, companyId, 'PROSPECT_POOL');
    expect(outRows.find((row) => row.recordKey === key)).toBeUndefined();
  });

  it('【生产阻断修复】checkHealth 跟踪最新迁移水位：全量迁移后健康；期望更新迁移则不健康', async () => {
    const healthy = await repo.checkHealth();
    expect(healthy.ok).toBe(true);
    expect(healthy.detail).toContain('latest migration');
    // 装配层传入比当前水位更新的迁移文件名时，健康检查必须报不健康（防半迁移状态上线）。
    const strict = new PostgresRepository(BASE_URL, '99999999_future_migration.sql');
    expect((await strict.checkHealth()).ok).toBe(false);
    await strict.close();
    // 传入已应用的最新迁移文件名时健康（与 server.ts 装配语义一致）。
    const files = await listMigrationFiles(MIGRATIONS_DIR);
    const aligned = new PostgresRepository(BASE_URL, files.at(-1));
    expect((await aligned.checkHealth()).ok).toBe(true);
    await aligned.close();
  });
});

describe.skipIf(reachable)('PostgresRepository · 环境说明', () => {
  it('Postgres 不可达，集成测试已跳过（不假装通过）', () => {
    console.warn('postgres unreachable at', BASE_URL, '— integration tests skipped');
    expect(true).toBe(true);
  });
});
