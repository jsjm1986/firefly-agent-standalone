/**
 * 两阶段跨租户扫描（安全终审 Wave 3 空转拆解）PG 实证。
 *
 * 事故背景：findRunsByStatus 逐租户开事务，143 租户每 800ms≈180 事务/秒
 * 空转。改为 SECURITY DEFINER 函数单查询探测+命中行租户事务水合。
 * 本测试锁死：跨租户命中完备性、状态过滤正确性、水合数据完整性。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../../src/db/migrate.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import { PostgresHarnessStore } from '../../src/harness/postgres-store.js';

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

describe.skipIf(!reachable)('两阶段跨租户扫描（真实 Postgres）', () => {
  let pool: Pool;
  let repo: PostgresRepository;
  let store: PostgresHarnessStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: BASE_URL, max: 4 });
    await runMigrations(pool, MIGRATIONS_DIR);
    repo = new PostgresRepository(pool);
    store = new PostgresHarnessStore(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('跨两租户命中完备+状态过滤正确+水合完整', async () => {
    // 两个独立租户各铺一条线程
    const mk = async (email: string) => {
      const { principal } = await repo.registerTenantOwner({
        email,
        tenantName: `扫描测试${email}`,
        displayName: '测试员',
        passwordHash: 'x'.repeat(60),
      });
      return principal;
    };
    const p1 = await mk(`scan1-${randomUUID().slice(0, 8)}@example.com`);
    const p2 = await mk(`scan2-${randomUUID().slice(0, 8)}@example.com`);

    const thread1 = await store.createThread({
      id: randomUUID(),
      title: 't1',
      tenantId: p1.tenantId,
      userId: p1.userId,
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);
    const thread2 = await store.createThread({
      id: randomUUID(),
      title: 't2',
      tenantId: p2.tenantId,
      userId: p2.userId,
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);

    // 租户1：waiting_tool 运行（带 pendingTool）；租户2：completed 运行（不应命中）+ running 运行
    const wtRun = {
      id: randomUUID(),
      threadId: thread1.id,
      status: 'waiting_tool' as const,
      steps: 1,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      maxSteps: 12,
    };
    await store.createRun(wtRun as never);
    // 真实路径：pendingTool 经 updateRun 落库（createRun INSERT 本不含此列——既有设计）
    await store.updateRun(wtRun.id, { pendingTool: { ref: 'test-ref-scan', callId: 'c1', tool: 'x' } } as never);
    const doneRun = {
      id: randomUUID(),
      threadId: thread2.id,
      status: 'completed' as const,
      steps: 2,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      maxSteps: 12,
    };
    await store.createRun(doneRun as never);
    const runningRun = { ...doneRun, id: randomUUID(), status: 'running' as const };
    await store.createRun(runningRun as never);

    const hits = await store.findRunsByStatus(['waiting_tool', 'running']);
    const hitIds = hits.map((r) => r.id);
    // 跨租户完备性：两个租户的运行都要命中
    expect(hitIds).toContain(wtRun.id);
    expect(hitIds).toContain(runningRun.id);
    // 状态过滤：completed 不命中
    expect(hitIds).not.toContain(doneRun.id);
    // 水合完整性：pendingTool 元数据无损（处理循环依赖它）
    const wt = hits.find((r) => r.id === wtRun.id);
    expect(wt?.pendingTool).toMatchObject({ ref: 'test-ref-scan' });
    expect(wt?.tenantId ?? (wt as never as { threadId: string }).threadId).toBeTruthy();

    // 单状态过滤边界
    const onlyWaiting = await store.findRunsByStatus(['waiting_tool']);
    expect(onlyWaiting.map((r) => r.id)).toContain(wtRun.id);
    expect(onlyWaiting.map((r) => r.id)).not.toContain(runningRun.id);
  });
});
