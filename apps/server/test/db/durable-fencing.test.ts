/**
 * durable 引擎 fencing 双防护（安全终审 Wave 1）——真实 Postgres：
 * 1. 步骤默认超时：未显式指定的步骤以引擎 defaultStepTimeoutMs 收束——
 *    僵尸步骤在心跳掩护下永不触达僵死回收，槽位永久占死；
 * 2. 显式 timeoutMs:0 尊重关闭语义（长步骤正常完成）；
 * 3. tick 自领取防护：心跳断档致行被僵死回收重派给本 worker 时，
 *    同进程绝不并发重放同一运行（controller 覆盖级联的源头）。
 * 连接失败则跳过并注明（不假装通过）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../../src/db/migrate.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import { DurableEngine, defineWorkflow } from '@firefly/durable';
import { z } from 'zod';
import type { Principal } from '../../src/db/types.js';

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
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!reachable)('durable fencing 双防护（真实 Postgres）', () => {
  let pool: Pool;
  let repo: PostgresRepository;
  let owner: Principal;
  const engines: DurableEngine[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: BASE_URL, max: 6 });
    await runMigrations(pool, MIGRATIONS_DIR);
    repo = new PostgresRepository(pool);
    const registered = await repo.registerTenantOwner({
      email: `fencing-${randomUUID()}@example.com`,
      tenantName: 'fencing 验证租户',
      displayName: '负责人',
      passwordHash: 'scrypt:fake',
    });
    owner = registered.principal;
  }, 60000);

  afterAll(async () => {
    while (engines.length)
      await engines
        .pop()
        ?.stop({ timeoutMs: 1500 })
        .catch(() => undefined);
    await repo?.close().catch(() => undefined);
    await pool?.end().catch(() => undefined);
  });

  it('未指定超时的僵尸步骤被引擎默认超时收束——槽位不永久占死', async () => {
    const engine = new DurableEngine({
      pool,
      workerId: `fence-t-${randomUUID().slice(0, 8)}`,
      defaultStepTimeoutMs: 200,
      pollIntervalMs: 150,
      concurrency: 2,
    });
    engines.push(engine);
    const wf = defineWorkflow({
      name: `zombie-${randomUUID().slice(0, 8)}`,
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step('never-resolves', () => new Promise(() => undefined), {
          retry: { maximumAttempts: 1 },
        });
        return 'should-never-reach';
      },
    });
    engine.register(wf);
    await engine.start();
    const run = await engine.startWorkflow(wf.name, {}, { tenantId: owner.tenantId });
    // 默认 200ms 超时触发 → 重试 1 次耗尽 → run failed。等足时间轮询终态。
    let status = '';
    let error = '';
    for (let i = 0; i < 40; i++) {
      await delay(250);
      const info = await engine.queryRun(run.runId).catch(() => null);
      status = info?.status ?? '';
      error = info?.error ?? '';
      if (status === 'failed') break;
    }
    expect(status).toBe('failed');
    expect(error).toContain('超时');
  }, 20000);

  it('显式 timeoutMs:0 关闭超时——慢步骤正常完成', async () => {
    const engine = new DurableEngine({
      pool,
      workerId: `fence-z-${randomUUID().slice(0, 8)}`,
      defaultStepTimeoutMs: 100,
      pollIntervalMs: 150,
      concurrency: 2,
    });
    engines.push(engine);
    const wf = defineWorkflow({
      name: `patient-${randomUUID().slice(0, 8)}`,
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step(
          'slow-but-legit',
          async () => {
            await delay(300);
            return 'done';
          },
          { timeoutMs: 0 },
        );
        return 'completed';
      },
    });
    engine.register(wf);
    await engine.start();
    const run = await engine.startWorkflow(wf.name, {}, { tenantId: owner.tenantId });
    let status = '';
    for (let i = 0; i < 30; i++) {
      await delay(200);
      const info = await engine.queryRun(run.runId).catch(() => null);
      status = info?.status ?? '';
      if (status === 'completed' || status === 'failed') break;
    }
    expect(status).toBe('completed');
  }, 15000);

  it('tick 自领取防护：行被回收重派给本 worker 时同进程绝不并发重放', async () => {
    const workerId = `fence-sc-${randomUUID().slice(0, 8)}`;
    const engine = new DurableEngine({
      pool,
      workerId,
      pollIntervalMs: 100,
      heartbeatMs: 60_000, // 心跳故意拉长——模拟心跳断档窗口
      staleMs: 300,
      concurrency: 3,
      defaultStepTimeoutMs: 10_000,
    });
    engines.push(engine);
    let stepExecutions = 0;
    const wf = defineWorkflow({
      name: `selfclaim-${randomUUID().slice(0, 8)}`,
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step(
          'counted-step',
          async () => {
            stepExecutions += 1;
            await delay(2500);
            return 'ok';
          },
          { timeoutMs: 8000 },
        );
        return 'done';
      },
    });
    engine.register(wf);
    await engine.start();
    const run = await engine.startWorkflow(wf.name, {}, { tenantId: owner.tenantId });
    // 等步骤进入执行中（第一次）
    for (let i = 0; i < 20 && stepExecutions === 0; i++) await delay(100);
    expect(stepExecutions).toBe(1);
    // 人工把行改陈旧——模拟心跳断档 30s+ 的僵死回收触发条件
    await pool.query("UPDATE durable_runs SET updated_at = now() - interval '5 minutes' WHERE id = $1", [run.runId]);
    // 等待数个 tick 周期：回收会释放行并可能重派给本 worker
    await delay(1500);
    // 防护生效：步骤执行数仍为 1（无防护则第二通行证已并发启动=2）
    expect(stepExecutions).toBe(1);
  }, 15000);
});
