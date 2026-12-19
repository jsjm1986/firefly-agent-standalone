/**
 * PG 计量存储执行级集成测试（真实 Postgres，127.0.0.1:5433）。
 *
 * 审查 P0 整改：recordUsageWithDeduction 的多语句事务（BEGIN→原子 UPDATE→插事件→
 * 插台账→COMMIT）此前零 PG 执行覆盖——SQL 错误/并发语义回归只会在生产爆炸。
 * 本文件锁定：原子扣减守恒、并发扣减总额守恒（行锁串行）、负余额语义、
 * 充值幂等键（双击/并发同键不重复入账）、时长计量维度落库、租户隔离。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMigrationFiles, runMigrations } from '../../src/db/migrate.js';
import { createPostgresMeteringStore, type MeteringStore } from '../../src/model/metering.js';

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

describe.skipIf(!reachable)('PG 计量存储 · 真实 Postgres 执行级', () => {
  let pool: Pool;
  let store: MeteringStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: BASE_URL, max: 8 });
    await runMigrations(pool, MIGRATIONS_DIR);
    store = createPostgresMeteringStore(pool);
  }, 60000);

  afterAll(async () => {
    await pool?.end();
  });

  const usageInput = (tenantId: string, costCents: number, overrides: Record<string, unknown> = {}) => ({
    tenantId,
    companyId: null,
    taskRunId: null,
    capability: 'pg-test',
    lane: null,
    provider: 'openai',
    model: 'gpt-test',
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    durationSeconds: null,
    costCents,
    ...overrides,
  });

  it('原子记账：事件+扣减+台账三体一致，余额精确扣减', async () => {
    const tenantId = randomUUID();
    await store.adjustBalance(tenantId, 10000, 'RECHARGE', '测试充值');
    const { event } = await store.recordUsageWithDeduction(usageInput(tenantId, 321));

    expect(event.costCents).toBe(321);
    const balance = await store.readBalanceCents(tenantId);
    expect(balance).toBe(10000 - 321);

    const events = await store.listEvents(tenantId);
    expect(events).toHaveLength(1);
    expect(events[0]!.totalTokens).toBe(150);

    const txs = await store.listTransactions(tenantId);
    expect(txs).toHaveLength(2);
    const deduction = txs.find((t) => t.kind === 'DEDUCTION')!;
    expect(deduction.amountCents).toBe(-321);
    expect(deduction.balanceAfterCents).toBe(10000 - 321);
    expect(deduction.meteringEventId).toBe(event.id);
  });

  it('并发扣减总额守恒：行锁串行，无丢失更新', async () => {
    const tenantId = randomUUID();
    await store.adjustBalance(tenantId, 100000, 'RECHARGE', '并发测试充值');
    // 20 路并发各扣 100 分——无行锁串行时丢失更新会使余额高于 80000
    await Promise.all(Array.from({ length: 20 }, () => store.recordUsageWithDeduction(usageInput(tenantId, 100))));
    const balance = await store.readBalanceCents(tenantId);
    expect(balance).toBe(100000 - 20 * 100);
    const events = await store.listEvents(tenantId, { limit: 50 });
    expect(events).toHaveLength(20);
  });

  it('负余额语义：超扣如实呈现为负，不虚构归零', async () => {
    const tenantId = randomUUID();
    await store.adjustBalance(tenantId, 50, 'RECHARGE', '小额充值');
    await store.recordUsageWithDeduction(usageInput(tenantId, 200));
    const balance = await store.readBalanceCents(tenantId);
    expect(balance).toBe(-150);
    const view = await store.getBalanceView(tenantId);
    expect(view.balanceCents).toBe(-150);
  });

  it('充值幂等键：同键重放不重复入账，并发同键至多入账一次', async () => {
    const tenantId = randomUUID();
    const key = 'idem-' + randomUUID();
    const first = await store.adjustBalance(tenantId, 5000, 'RECHARGE', '幂等测试', undefined, key);
    expect(first.balanceCents).toBe(5000);
    // 同键重放——余额不变，台账不增
    const replay = await store.adjustBalance(tenantId, 5000, 'RECHARGE', '幂等测试', undefined, key);
    expect(replay.balanceCents).toBe(5000);
    // 并发同键——至多一笔入账
    const key2 = 'idem-' + randomUUID();
    await Promise.all(
      Array.from({ length: 5 }, () => store.adjustBalance(tenantId, 1000, 'RECHARGE', '并发幂等', undefined, key2).catch(() => null)),
    );
    const balance = await store.readBalanceCents(tenantId);
    expect(balance).toBe(6000);
    const txs = await store.listTransactions(tenantId);
    expect(txs.filter((t) => t.kind === 'RECHARGE')).toHaveLength(2);
    // 无键充值不受幂等约束——两笔如实入账
    await store.adjustBalance(tenantId, 100, 'RECHARGE', '无键1');
    await store.adjustBalance(tenantId, 100, 'RECHARGE', '无键2');
    expect(await store.readBalanceCents(tenantId)).toBe(6200);
  });

  it('时长计量维度：duration_seconds 落库回读（转写计量事实链）', async () => {
    const tenantId = randomUUID();
    await store.adjustBalance(tenantId, 1000, 'RECHARGE', '时长测试');
    await store.recordUsageWithDeduction(
      usageInput(tenantId, 3, { durationSeconds: 127.5, totalTokens: 0, promptTokens: 0, completionTokens: 0 }),
    );
    const events = await store.listEvents(tenantId);
    expect(events).toHaveLength(1);
    expect(events[0]!.durationSeconds).toBeCloseTo(127.5);
    expect(events[0]!.totalTokens).toBe(0);
  });

  it('租户隔离：事件/台账/余额互不可见', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await store.adjustBalance(a, 1000, 'RECHARGE', '租户A');
    await store.recordUsageWithDeduction(usageInput(a, 100));
    expect(await store.readBalanceCents(b)).toBe(0);
    expect(await store.listEvents(b)).toHaveLength(0);
    expect(await store.listTransactions(b)).toHaveLength(0);
  });
});
