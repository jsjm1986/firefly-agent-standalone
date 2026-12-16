/**
 * 生产级 RLS 与 security definer 函数验证 —— 真实 Postgres。
 *
 * 验证 20261211_security_definer.sql 的设计目标（受限应用角色视角）：
 * 1. RLS 生效证明：受限角色无租户上下文直接 SELECT durable_runs / email_connections
 *    返回 0 行（数据实际存在）；带租户上下文则正常返回；
 * 2. durable worker 函数可领取任务、signal/lookup 可用；
 * 3. durable 引擎在受限角色下端到端执行（启动→领取→步骤落库→完成→查询/信号/取消）；
 * 4. OAuth state 函数可定位连接、白名单更新生效、白名单外字段被拒绝、直接查询被 RLS 阻挡；
 * 5. 正常 tenantTx 业务路径（PostgresRepository）不受影响；
 * 6. 函数不对 PUBLIC 授权（未授权角色 EXECUTE 被拒）。
 *
 * 角色 firefly_app_test：NOBYPASSRLS、非 superuser、最小授权（表级 CRUD + 函数 EXECUTE）。
 * 测试在独立临时库进行，结束清理数据库与角色。数据库不可达则跳过并注明（不假装通过）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { runMigrations } from '../../src/db/migrate.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import { DurableEngine, defineWorkflow, type WorkflowContext } from '@firefly/durable';
import type { Principal } from '../../src/db/types.js';

const BASE_URL = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../infra/migrations');
const ROLE = 'firefly_app_test';
const ROLE_PASSWORD = 'firefly_app_test_password';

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

function dbUrl(db: string, user?: string, password?: string): string {
  const u = new URL(BASE_URL);
  u.pathname = `/${db}`;
  if (user) u.username = user;
  if (password) u.password = password;
  return u.toString();
}

const reachable = await canConnect(BASE_URL);
const TEST_DB = `firefly_rls_test_${Date.now().toString(36)}`;

// 库级授权（任意连接下可执行）与对象级授权（必须在测试库内执行）分开，避免误授权到开发库。
const DB_GRANT = `GRANT CONNECT ON DATABASE ${TEST_DB} TO ${ROLE};`;
const OBJECT_GRANTS = `
  GRANT USAGE ON SCHEMA public TO ${ROLE};
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE};
  GRANT EXECUTE ON FUNCTION public.email_connection_by_state_hash(text) TO ${ROLE};
  GRANT EXECUTE ON FUNCTION public.email_connection_update_internal(uuid, jsonb) TO ${ROLE};
  GRANT EXECUTE ON FUNCTION public.durable_claim_due_runs(text, integer, integer) TO ${ROLE};
  GRANT EXECUTE ON FUNCTION public.durable_run_lookup(uuid) TO ${ROLE};
  GRANT EXECUTE ON FUNCTION public.durable_signal_insert(uuid, text, jsonb) TO ${ROLE};
  GRANT EXECUTE ON FUNCTION public.durable_prune_terminal_runs(timestamptz) TO ${ROLE};
`;

describe.skipIf(!reachable)('RLS + security definer · 受限角色端到端验证', () => {
  let admin: Pool; // 迁移/超级角色连接（seed 与清扫用）
  let restricted: Pool; // 受限角色连接
  let repo: PostgresRepository; // 受限角色驱动的 repository
  const owner: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: `rls-${randomUUID()}@example.com`, role: 'OWNER' };
  const outsider: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: `rls-out-${randomUUID()}@example.com`, role: 'OWNER' };
  const engines: DurableEngine[] = [];

  function restrictedUrl(): string {
    return dbUrl(TEST_DB, ROLE, ROLE_PASSWORD);
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: dbUrl('firefly'), max: 2 });
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => undefined);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
    // 迁移以超级角色执行（函数属主由此具备 RLS 旁路能力）。
    const migrationPool = new Pool({ connectionString: dbUrl(TEST_DB), max: 1 });
    await runMigrations(migrationPool, MIGRATIONS_DIR);
    await migrationPool.end();
    // 受限角色：NOBYPASSRLS、非 superuser、最小授权。
    // 角色是集群级对象：上次中断的运行可能残留，幂等创建后统一重置属性与口令。
    await admin.query(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN CREATE ROLE ${ROLE} LOGIN; END IF; END $$;`,
    );
    await admin.query(`ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}' NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE`);
    await admin.query(DB_GRANT);
    // 对象级授权必须在测试库内执行。
    const inDb = new Pool({ connectionString: dbUrl(TEST_DB), max: 1 });
    await inDb.query(OBJECT_GRANTS);
    await inDb.end();
    restricted = new Pool({ connectionString: restrictedUrl(), max: 8 });
    repo = new PostgresRepository(restricted);
    // 受限角色走公开业务路径 seed 租户（同时验证注册引导可用）。
    await repo.bootstrapPrincipal(owner, 'RLS 验证租户');
    await repo.bootstrapPrincipal(outsider, 'RLS 外部租户');
  }, 90000);

  afterAll(async () => {
    while (engines.length > 0) {
      const engine = engines.pop();
      if (engine) await engine.stop({ timeoutMs: 1200 }).catch(() => undefined);
    }
    await repo?.close().catch(() => undefined);
    await restricted?.end().catch(() => undefined);
    if (admin) {
      // 连接池 end 只发起关闭，服务端 backend 退出略滞后；先等测试库 backend 清零再 FORCE 删库，
      // 否则 FORCE 强杀清理中的 backend 会向尚未闭合的客户端回送 57P01，形成拆卸期未处理错误噪音。
      for (let i = 0; i < 50; i += 1) {
        const backends = await admin
          .query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = '${TEST_DB}'`)
          .then((r) => r.rows[0]?.n ?? 0)
          .catch(() => 0);
        if (backends === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // 先删库（其上的授权随库消失），再删角色；顺序颠倒会导致 DROP ROLE 被授权依赖阻塞。
      await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
      await admin.query('DROP ROLE IF EXISTS firefly_noaccess_probe').catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });

  it('RLS 生效证明：无租户上下文直接 SELECT 返回 0 行，带租户上下文正常返回', async () => {
    // 先经 repository（受限角色，tenantTx 内）落一条公司，证明数据确实存在。
    const company = await repo.createCompany(owner, { legalName: 'RLS 证明公司', displayName: 'RLS' });
    expect(company.id).toBeTruthy();
    // 无租户上下文的直接查询：companies 行存在但受限角色看不到。
    const noCtx = await restricted.query('SELECT count(*)::int AS n FROM companies');
    expect(noCtx.rows[0]!.n).toBe(0);
    // 带租户上下文（tenantTx 语义）能看到本租户行、看不到他租户行。
    const client = await restricted.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [owner.tenantId]);
      const mine = await client.query('SELECT count(*)::int AS n FROM companies');
      expect(mine.rows[0]!.n).toBe(1);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  it('tenantTx 业务路径不受影响：跨租户隔离保持 404 语义（null）', async () => {
    const company = await repo.createCompany(owner, { legalName: 'tenantTx 验证公司', displayName: 'T' });
    expect((await repo.getCompany(owner, company.id))?.legalName).toBe('tenantTx 验证公司');
    expect(await repo.getCompany(outsider, company.id)).toBeNull();
    expect((await repo.listCompanies(outsider)).some((c) => c.id === company.id)).toBe(false);
  });

  it('durable worker 函数：受限角色可领取任务，直接 SELECT durable_runs 无上下文为 0 行', async () => {
    // 以迁移角色 seed 一条到期运行（durable_runs 有 FK 到 tenants，租户已在 bootstrap 创建）。
    const seedPool = new Pool({ connectionString: dbUrl(TEST_DB), max: 1 });
    const runId = randomUUID();
    await seedPool.query('INSERT INTO durable_runs (id, tenant_id, workflow, input, status, wake_at) VALUES ($1,$2,$3,$4,$5,now())', [
      runId,
      owner.tenantId,
      'rls-probe-wf',
      '{}',
      'queued',
    ]);
    await seedPool.end();
    // 受限角色直接 SELECT：0 行（RLS 生效，数据实际存在）。
    const direct = await restricted.query('SELECT count(*)::int AS n FROM durable_runs');
    expect(direct.rows[0]!.n).toBe(0);
    // 老版本无工作流清单，不得抢走同库新版本的采购监测。
    const scheduled = new Pool({ connectionString: dbUrl(TEST_DB), max: 1 });
    try {
      await scheduled.query(
        "INSERT INTO durable_runs (id,tenant_id,workflow,input,status,wake_at) VALUES ($1,$2,'procurement_watch','{}','queued',now())",
        [randomUUID(), owner.tenantId],
      );
    } finally {
      await scheduled.end();
    }
    // 函数领取：返回该行并标记 worker。
    const claimed = await restricted.query('SELECT id, workflow, worker_id FROM durable_claim_due_runs($1,$2,$3)', [
      'rls-probe-worker',
      5,
      30000,
    ]);
    expect(claimed.rows).toHaveLength(1);
    expect(claimed.rows[0]!.id).toBe(runId);
    expect(claimed.rows[0]!.worker_id).toBe('rls-probe-worker');
    // lookup：跨租户定位返回三列。
    const located = await restricted.query('SELECT tenant_id, status, workflow FROM durable_run_lookup($1)', [runId]);
    expect(located.rows[0]).toMatchObject({ tenant_id: owner.tenantId, status: 'queued', workflow: 'rls-probe-wf' });
    // signal：非终态投递成功。
    const signaled = await restricted.query('SELECT outcome, tenant_id FROM durable_signal_insert($1,$2,$3::jsonb)', [
      runId,
      'approve',
      '{"ok":true}',
    ]);
    expect(signaled.rows[0]!.outcome).toBe('ok');
    // 受限角色直接 SELECT durable_signals 仍为 0 行。
    const signalsDirect = await restricted.query('SELECT count(*)::int AS n FROM durable_signals');
    expect(signalsDirect.rows[0]!.n).toBe(0);
    // 清理（超级角色）。
    const clean = new Pool({ connectionString: dbUrl(TEST_DB), max: 1 });
    await clean.query('DELETE FROM durable_runs WHERE id=$1', [runId]);
    await clean.end();
  });

  it('durable 引擎端到端：受限角色下 启动→执行→完成→查询/信号/取消 全流程', async () => {
    const engine = new DurableEngine({ pool: restricted, pollIntervalMs: 40, heartbeatMs: 100, staleMs: 5000 });
    engines.push(engine);
    const wf = defineWorkflow({
      name: 'rls-e2e-wf',
      inputSchema: z.object({}),
      run: async (ctx: WorkflowContext) => {
        const a = await ctx.step('first', () => '步骤一');
        const payload = await ctx.waitSignal<{ approved: boolean }>('approve', { timeoutMs: 8000 });
        return `${a}:${payload.approved ? '已批准' : '被拒绝'}`;
      },
    });
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('rls-e2e-wf', {}, { tenantId: owner.tenantId });
    expect(started.alreadyExisted).toBe(false);
    // 等待挂起到 waiting（步骤落库、心跳都在租户事务内完成）。
    const deadline = Date.now() + 9000;
    for (;;) {
      const snap = await engine.queryRun(started.runId);
      if (snap.status === 'waiting') break;
      if (Date.now() > deadline) throw new Error(`等待运行进入 waiting 超时，当前状态 ${snap.status}`);
      await new Promise((r) => setTimeout(r, 40));
    }
    const waiting = await engine.queryRun(started.runId);
    expect(waiting.completedSteps).toEqual(['first']);
    expect(waiting.tenantId).toBe(owner.tenantId);
    // 投递信号 → 唤醒 → 完成。
    await engine.signalRun(started.runId, 'approve', { approved: true });
    for (;;) {
      const snap = await engine.queryRun(started.runId);
      if (snap.status === 'completed') {
        expect(snap.output).toBe('步骤一:已批准');
        break;
      }
      if (Date.now() > deadline) throw new Error(`等待运行完成超时，当前状态 ${snap.status}/${snap.error ?? ''}`);
      await new Promise((r) => setTimeout(r, 40));
    }
    // 取消幂等：终态后返回 alreadyTerminal；信号拒绝。
    const cancelled = await engine.cancelRun(started.runId);
    expect(cancelled.alreadyTerminal).toBe(true);
    await expect(engine.signalRun(started.runId, 'approve', {})).rejects.toThrow(/终态/);
    // 再跑一个运行验证取消路径。
    const second = await engine.startWorkflow('rls-e2e-wf', {}, { tenantId: owner.tenantId });
    const cancelResult = await engine.cancelRun(second.runId);
    expect(['cancelled']).toContain(cancelResult.status);
    await engine.stop({ timeoutMs: 1500 });
    // prune：终态清理走函数（0 天前 = 全部终态行；先改旧 updated_at 由函数语义决定，这里只验证可调用且不报错）。
    const pruned = await engine.pruneCompletedRuns(0);
    expect(pruned).toBeGreaterThanOrEqual(1);
  }, 30000);

  it('OAuth state 函数：受限角色可定位、白名单更新生效、直接查询被 RLS 阻挡、白名单外字段被拒绝', async () => {
    const company = await repo.createCompany(owner, { legalName: 'OAuth 验证公司', displayName: 'O' });
    const created = await repo.upsertEmailConnection(owner, {
      companyId: company.id,
      provider: 'ZOHO',
      domain: 'rls-mail.example.com',
      primarySender: 'sales@rls-mail.example.com',
      status: 'OAUTH_PENDING',
      oauthStateHash: `state-${randomUUID()}`,
      oauthStateExpiresAt: new Date(Date.now() + 600000).toISOString(),
    });
    // 受限角色直接查询 email_connections：0 行（RLS 阻挡）。
    const direct = await restricted.query('SELECT count(*)::int AS n FROM email_connections');
    expect(direct.rows[0]!.n).toBe(0);
    // state 函数定位 → repository 完整读取。
    const found = await repo.findEmailConnectionByOAuthStateHash(created.oauthStateHash!);
    expect(found?.id).toBe(created.id);
    expect(found?.primarySender).toBe('sales@rls-mail.example.com');
    // 白名单更新（令牌/status/connectedAt）。
    const connected = await repo.updateEmailConnectionInternal(created.id, {
      status: 'CONNECTED',
      providerAccountId: 'acc-rls',
      encryptedAccessToken: 'enc-access',
      encryptedRefreshToken: 'enc-refresh',
      connectedAt: new Date().toISOString(),
      oauthStateHash: null,
      oauthStateExpiresAt: null,
    });
    expect(connected?.status).toBe('CONNECTED');
    expect(connected?.encryptedAccessToken).toBe('enc-access');
    expect(await repo.findEmailConnectionByOAuthStateHash(created.oauthStateHash!)).toBeNull();
    // 白名单外字段（domain）被函数拒绝。
    await expect(repo.updateEmailConnectionInternal(created.id, { domain: 'evil.example.com' } as never)).rejects.toThrow(/白名单/);
    // 未找到的 state 返回 null。
    expect(await repo.findEmailConnectionByOAuthStateHash(`missing-${randomUUID()}`)).toBeNull();
    // 跨租户读取为空（tenantTx 隔离不受函数影响）。
    expect(await repo.getEmailConnection(outsider, company.id)).toBeNull();
  });

  it('函数未对 PUBLIC 授权：未授权角色无法 EXECUTE', async () => {
    // 新建一个无任何函数授权的角色验证 REVOKE PUBLIC 生效。
    const noRole = 'firefly_noaccess_probe';
    await admin.query(`DROP ROLE IF EXISTS ${noRole}`).catch(() => undefined);
    await admin.query(`CREATE ROLE ${noRole} LOGIN PASSWORD 'x' NOBYPASSRLS NOSUPERUSER`);
    await admin.query(`GRANT CONNECT ON DATABASE ${TEST_DB} TO ${noRole}`);
    const inDb = new Pool({ connectionString: dbUrl(TEST_DB), max: 1 });
    await inDb.query(`GRANT USAGE ON SCHEMA public TO ${noRole}`);
    await inDb.end();
    const probe = new Pool({ connectionString: dbUrl(TEST_DB, noRole, 'x'), max: 1 });
    await expect(probe.query("SELECT * FROM durable_claim_due_runs('w', 1, 1000)")).rejects.toThrow(/permission denied|EXECUTE/);
    await expect(probe.query('SELECT * FROM durable_run_lookup($1)', [randomUUID()])).rejects.toThrow(/permission denied|EXECUTE/);
    await probe.end();
    // 角色清理由 afterAll 统一执行（库删除后授权依赖才消失，测试存续期内 DROP ROLE 会被阻塞）。
  });
});

describe.skipIf(reachable)('RLS + security definer · 环境说明', () => {
  it('Postgres 不可达，集成测试已跳过（不假装通过）', () => {
    console.warn('postgres unreachable at', BASE_URL, '— rls security definer tests skipped');
    expect(true).toBe(true);
  });
});
