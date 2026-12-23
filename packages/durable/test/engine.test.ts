/**
 * DurableEngine 集成测试 —— 真实 Postgres。
 *
 * 连接串：env DATABASE_URL 可覆盖，默认 postgres://firefly:firefly@127.0.0.1:5433/firefly_test。
 * 隔离方案：专用 schema durable_test，建与生产终态（20261210 + 20261211_schema_fixes
 * 对齐修正后）等价的表（去掉 tenants 外键与 RLS——worker 需要跨租户扫描），
 * 引擎通过 schema 选项限定表名，不触碰 public 中的业务表。
 *
 * 引擎的跨租户操作走 security definer 函数（20261211_security_definer.sql）：
 * 本文件在测试 schema 内创建同构函数副本（表名替换为 durable_test.*），
 * 函数逻辑的唯一事实来源是该迁移文件——改函数必须同步迁移与此处。
 * public schema 中函数本身的端到端行为由 apps/server/test/db/rls-security-definer.test.ts 验证。
 * 数据库不可达时整个文件 skip。
 */

import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DurableEngine, defineWorkflow, WaitSignalTimeoutError } from '../src/index.js';
import type { WorkflowContext } from '../src/index.js';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';
const SCHEMA = 'durable_test';

async function probeDatabase(): Promise<boolean> {
  const probe = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000, max: 1 });
  try {
    await probe.query('SELECT 1');
    await probe.end();
    return true;
  } catch {
    try {
      await probe.end();
    } catch {
      // ignore
    }
    return false;
  }
}

const dbAvailable = await probeDatabase();
const describeDb = dbAvailable ? describe : describe.skip;
if (!dbAvailable) {
  console.warn(`[durable-test] 数据库不可达（${DATABASE_URL}），跳过全部集成测试`);
}

// 表结构与生产终态（20261210 经 20261211_schema_fixes 修正后）等价：
// durable_steps 允许 running / finished_at 可空 / attempts 默认 0 / (run_id,seq) 唯一；
// durable_signals 为 bigint 单调递增 id（FIFO）。security definer 函数为迁移的同构副本。
const TEST_DDL = `
CREATE SCHEMA IF NOT EXISTS ${SCHEMA};
-- 函数副本依赖表复合类型，先连级联清理（测试专用 schema，重建无成本）。
DROP FUNCTION IF EXISTS ${SCHEMA}.durable_claim_due_runs(text, integer, integer);
DROP FUNCTION IF EXISTS ${SCHEMA}.durable_run_lookup(uuid);
DROP FUNCTION IF EXISTS ${SCHEMA}.durable_signal_insert(uuid, text, jsonb);
DROP FUNCTION IF EXISTS ${SCHEMA}.durable_prune_terminal_runs(timestamptz);
DROP TABLE IF EXISTS ${SCHEMA}.durable_signals;
DROP TABLE IF EXISTS ${SCHEMA}.durable_steps;
DROP TABLE IF EXISTS ${SCHEMA}.durable_runs;

CREATE TABLE ${SCHEMA}.durable_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  workflow text NOT NULL,
  input jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','sleeping','waiting','completed','failed','cancelled')),
  output jsonb,
  error text,
  error_kind text,
  idempotency_key text,
  wake_at timestamptz NOT NULL DEFAULT now(),
  worker_id text,
  step_seq integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, workflow, idempotency_key)
);

CREATE TABLE ${SCHEMA}.durable_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  run_id uuid NOT NULL REFERENCES ${SCHEMA}.durable_runs(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('running','completed','failed')),
  result jsonb,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (run_id, seq)
);

CREATE TABLE ${SCHEMA}.durable_signals (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  run_id uuid NOT NULL REFERENCES ${SCHEMA}.durable_runs(id) ON DELETE CASCADE,
  name text NOT NULL,
  payload jsonb,
  consumed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_durable_signals_run ON ${SCHEMA}.durable_signals(run_id, name, id) WHERE NOT consumed;

-- 以下为 20261211_security_definer.sql 四个 durable 函数的同构副本（public. → 测试 schema）。
CREATE OR REPLACE FUNCTION ${SCHEMA}.durable_claim_due_runs(p_worker_id text, p_limit integer, p_stale_ms integer)
RETURNS SETOF ${SCHEMA}.durable_runs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF p_worker_id IS NULL OR length(p_worker_id) = 0 THEN
    RAISE EXCEPTION 'durable 领取失败：worker 标识不能为空';
  END IF;

  UPDATE ${SCHEMA}.durable_runs
  SET worker_id = NULL, wake_at = now(), updated_at = now()
  WHERE worker_id IS NOT NULL
    AND status IN ('queued','running','sleeping','waiting')
    AND updated_at < now() - make_interval(secs => GREATEST(p_stale_ms, 0) / 1000.0);

  RETURN QUERY
  WITH due AS (
    SELECT r.id
    FROM ${SCHEMA}.durable_runs r
    WHERE r.status IN ('queued','running','sleeping','waiting')
      AND r.wake_at <= now()
      AND r.worker_id IS NULL
    ORDER BY r.wake_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(p_limit, 0)
  )
  UPDATE ${SCHEMA}.durable_runs r
  SET worker_id = p_worker_id, updated_at = now()
  FROM due
  WHERE r.id = due.id
  RETURNING r.*;
END;
$$;

CREATE OR REPLACE FUNCTION ${SCHEMA}.durable_run_lookup(p_run_id uuid)
RETURNS TABLE(tenant_id uuid, status text, workflow text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT r.tenant_id, r.status, r.workflow
    FROM ${SCHEMA}.durable_runs r
    WHERE r.id = p_run_id
    LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION ${SCHEMA}.durable_signal_insert(p_run_id uuid, p_name text, p_payload jsonb)
RETURNS TABLE(outcome text, tenant_id uuid, status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_tenant uuid;
  v_status text;
BEGIN
  IF p_name IS NULL OR length(p_name) = 0 THEN
    RAISE EXCEPTION 'durable 信号投递失败：信号名不能为空';
  END IF;
  SELECT r.tenant_id, r.status INTO v_tenant, v_status
  FROM ${SCHEMA}.durable_runs r
  WHERE r.id = p_run_id
  LIMIT 1;
  IF v_tenant IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;
  IF v_status IN ('completed','failed','cancelled') THEN
    RETURN QUERY SELECT 'terminal'::text, v_tenant, v_status;
    RETURN;
  END IF;

  INSERT INTO ${SCHEMA}.durable_signals (tenant_id, run_id, name, payload)
  VALUES (v_tenant, p_run_id, p_name, p_payload);

  UPDATE ${SCHEMA}.durable_runs AS r
  SET wake_at = now(), updated_at = now()
  WHERE r.id = p_run_id AND r.status = 'waiting';

  RETURN QUERY SELECT 'ok'::text, v_tenant, v_status;
END;
$$;

CREATE OR REPLACE FUNCTION ${SCHEMA}.durable_prune_terminal_runs(p_before timestamptz)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM ${SCHEMA}.durable_runs
  WHERE status IN ('completed','failed','cancelled')
    AND updated_at < p_before;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
`;

describeDb('DurableEngine（真实 Postgres）', () => {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 8 });
  const engines: DurableEngine[] = [];

  // 注意：默认 staleMs 200 是为崩溃恢复用例准备的激进值——对步骤执行次数做精确断言的
  // 重试计数用例必须覆写为生产级大值（如 staleMs: 30_000），否则全量套件并行负载下
  // 单次通行证 stalled >200ms 会触发僵死回收的误接管，at-least-once 语义下步骤多执行
  // 一次导致计数膨胀（偶发 flake）。崩溃恢复用例本身才需要小 staleMs。
  function makeEngine(opts?: Partial<ConstructorParameters<typeof DurableEngine>[0]>): DurableEngine {
    const engine = new DurableEngine({
      pool,
      schema: SCHEMA,
      pollIntervalMs: 40,
      heartbeatMs: 100,
      staleMs: 200,
      ...opts,
    });
    engines.push(engine);
    return engine;
  }

  function tenant(): string {
    return crypto.randomUUID();
  }

  async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 9000, intervalMs = 30): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await predicate()) return;
      if (Date.now() > deadline) throw new Error('等待条件超时');
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  async function waitRunStatus(engine: DurableEngine, runId: string, status: string, timeoutMs?: number) {
    await waitFor(async () => (await engine.queryRun(runId)).status === status, timeoutMs);
    return engine.queryRun(runId);
  }

  beforeAll(async () => {
    await pool.query(TEST_DDL);
  });

  afterEach(async () => {
    // 先停 engine（尽量让通行证收尾），再清表，避免遗留写入污染下一个用例。
    while (engines.length > 0) {
      const engine = engines.pop();
      if (engine) await engine.stop({ timeoutMs: 1500 }).catch(() => undefined);
    }
    await pool.query(`TRUNCATE ${SCHEMA}.durable_signals, ${SCHEMA}.durable_steps, ${SCHEMA}.durable_runs`);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('步骤检查点崩溃恢复：已完成步骤不重跑，崩溃中的步骤重跑', async () => {
    const tenantId = tenant();
    const counts = { first: 0, second: 0, third: 0 };
    const wf = defineWorkflow({
      name: 'wf-crash-recovery',
      inputSchema: z.object({}),
      run: async (ctx: WorkflowContext) => {
        const a = await ctx.step('first', () => {
          counts.first += 1;
          return 'a';
        });
        const b = await ctx.step('second', () => {
          counts.second += 1;
          if (counts.second === 1) {
            // 模拟崩溃：第一次执行永远不返回（进程“死了”），不留检查点。
            return new Promise<string>(() => undefined);
          }
          return Promise.resolve('b');
        });
        const c = await ctx.step('third', () => {
          counts.third += 1;
          return 'c';
        });
        return `${a}${b}${c}`;
      },
    });

    const engine1 = makeEngine();
    engine1.register(wf);
    await engine1.start();
    const started = await engine1.startWorkflow('wf-crash-recovery', {}, { tenantId });
    // 等第二个步骤开始执行（第一次、永不完结的那次）。
    await waitFor(async () => counts.second === 1);
    // 模拟崩溃：极短优雅时间，通行证被放弃，运行行保持被占用。
    await engine1.stop({ timeoutMs: 30 });

    // 等 updated_at 超过 staleMs，新 engine 恢复接管。
    await new Promise((resolve) => setTimeout(resolve, 400));
    const engine2 = makeEngine();
    engine2.register(wf);
    await engine2.start();
    const snapshot = await waitRunStatus(engine2, started.runId, 'completed');

    expect(snapshot.output).toBe('abc');
    expect(counts.first).toBe(1); // 已完成步骤命中缓存，不重跑
    expect(counts.second).toBe(2); // 崩溃中的步骤无检查点，重跑（at-least-once）
    expect(counts.third).toBe(1);
    expect(snapshot.completedSteps).toEqual(['first', 'second', 'third']);
  });

  it('步骤重试成功：失败按退避重排后重放，最终完成', async () => {
    const tenantId = tenant();
    let attempts = 0;
    const wf = defineWorkflow({
      name: 'wf-retry-success',
      inputSchema: z.object({}),
      run: async (ctx) => {
        const before = await ctx.step('stable', () => 'ok');
        const value = await ctx.step(
          'flaky',
          () => {
            attempts += 1;
            if (attempts < 3) throw new Error(`第 ${attempts} 次暂时失败`);
            return '最终成功';
          },
          { retry: { maximumAttempts: 3, initialIntervalMs: 50, backoffCoefficient: 1, maximumIntervalMs: 100 } },
        );
        return `${before}:${value}`;
      },
    });
    const engine = makeEngine({ staleMs: 30_000 });
    engine.register(wf);
    const retryingEvents: string[] = [];
    engine.onEvent((event) => {
      if (event.type === 'step.retrying') retryingEvents.push(event.detail ?? '');
    });
    await engine.start();
    const started = await engine.startWorkflow('wf-retry-success', {}, { tenantId });
    const snapshot = await waitRunStatus(engine, started.runId, 'completed');

    expect(attempts).toBe(3);
    expect(snapshot.output).toBe('ok:最终成功');
    expect(retryingEvents.length).toBe(2);
    const flaky = snapshot.steps.find((s) => s.name === 'flaky');
    expect(flaky?.status).toBe('completed');
    expect(flaky?.attempts).toBe(3);
  });

  it('步骤重试耗尽：运行失败，错误为中文且含重试耗尽说明', async () => {
    const tenantId = tenant();
    let attempts = 0;
    const wf = defineWorkflow({
      name: 'wf-retry-exhausted',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step(
          'always-fails',
          () => {
            attempts += 1;
            throw new Error('永久性错误');
          },
          { retry: { maximumAttempts: 2, initialIntervalMs: 50, backoffCoefficient: 1, maximumIntervalMs: 100 } },
        );
        return '不应到达';
      },
    });
    const engine = makeEngine({ staleMs: 30_000 });
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-retry-exhausted', {}, { tenantId });
    const snapshot = await waitRunStatus(engine, started.runId, 'failed');

    expect(attempts).toBe(2);
    expect(snapshot.error).toContain('重试次数耗尽');
    expect(snapshot.error).toContain('永久性错误');
    expect(snapshot.error).toContain('always-fails');
  });

  it('显式重试失败运行时，保留已写成功的步骤并重置失败尝试', async () => {
    const tenantId = tenant();
    let saved = 0;
    let available = false;
    const engine = makeEngine({ staleMs: 30_000 });
    engine.register(
      defineWorkflow({
        name: 'wf-resume-failed',
        inputSchema: z.object({}),
        async run(ctx) {
          await ctx.step('commit-first', () => ++saved);
          return ctx.step(
            'fetch-second',
            () => {
              if (!available) throw new Error('来源暂时不可用');
              return '来源已恢复';
            },
            { retry: { maximumAttempts: 1 } },
          );
        },
      }),
    );
    await engine.start();
    const started = await engine.startWorkflow('wf-resume-failed', {}, { tenantId, idempotencyKey: 'resume-once' });
    await waitRunStatus(engine, started.runId, 'failed');
    await expect(engine.retryFailedRun(started.runId, tenant())).rejects.toThrow();
    available = true;
    expect(await engine.retryFailedRun(started.runId, tenantId)).toBe('queued');
    const result = await waitRunStatus(engine, started.runId, 'completed');
    expect(result.output).toBe('来源已恢复');
    expect(saved).toBe(1);
    expect(result.steps.find((step) => step.name === 'fetch-second')?.attempts).toBe(1);
  });

  it('业务错误分类：4xx AppError 不重试——首次失败即终态，run.error 为原始中文消息', async () => {
    const tenantId = tenant();
    let attempts = 0;
    const wf = defineWorkflow({
      name: 'wf-permanent-4xx',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step('business-gate', () => {
          attempts += 1;
          // 与 AppError 同形的 409 业务门槛错误（对齐生产 definitions.ts 的 APPROVED_CLAIM_REQUIRED 等）。
          throw Object.assign(new Error('至少需要一条已批准的企业事实主张，才能生成全球市场分析'), {
            statusCode: 409,
            code: 'APPROVED_CLAIM_REQUIRED',
          });
        });
        return '不应到达';
      },
    });
    const engine = makeEngine({ staleMs: 30_000 });
    engine.register(wf);
    const retryingEvents: string[] = [];
    const failedEvents: string[] = [];
    engine.onEvent((event) => {
      if (event.type === 'step.retrying') retryingEvents.push(event.detail ?? '');
      if (event.type === 'step.failed') failedEvents.push(event.detail ?? '');
    });
    const startedAt = Date.now();
    await engine.start();
    const started = await engine.startWorkflow('wf-permanent-4xx', {}, { tenantId });
    const snapshot = await waitRunStatus(engine, started.runId, 'failed');

    // 只执行一次：不按默认策略退避重试 3 次（修复前浪费配额与模型调用的冒烟观察项）。
    expect(attempts).toBe(1);
    expect(retryingEvents.length).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(5000);
    // run.error 是原始业务中文消息本身（与 MemoryWorkflowRunner 行为一致），不是重试耗尽包装。
    expect(snapshot.error).toBe('至少需要一条已批准的企业事实主张，才能生成全球市场分析');
    expect(snapshot.error).not.toContain('重试次数耗尽');
    expect(failedEvents.some((detail) => detail.includes('永久性业务错误'))).toBe(true);
    const gate = snapshot.steps.find((step) => step.name === 'business-gate');
    expect(gate?.status).toBe('failed');
    expect(gate?.attempts).toBe(1);
    // error_kind 持久化：失败一刻的业务/系统分类知识不得丢弃（投影层权威事实源，
    // 根治文案签名表整族漏判——conversation_reply 护栏误标系统故障实证）。
    expect(snapshot.errorKind).toBe('business');
    const listed = await engine.listRuns(tenantId, { limit: 5 });
    expect(listed.find((row) => row.runId === started.runId)?.errorKind).toBe('business');
  });

  it('业务错误分类：400/422 等同形 4xx 均不重试（鸭式识别，跨包原型丢失仍生效）', async () => {
    const tenantId = tenant();
    let attempts = 0;
    const wf = defineWorkflow({
      name: 'wf-permanent-422',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step('validation-gate', () => {
          attempts += 1;
          throw Object.assign(new Error('所选国家超出研究版本的范围'), { statusCode: 422, code: 'COUNTRY_OUTSIDE_REPORT' });
        });
        return '不应到达';
      },
    });
    const engine = makeEngine({ staleMs: 30_000 });
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-permanent-422', {}, { tenantId });
    const snapshot = await waitRunStatus(engine, started.runId, 'failed');
    expect(attempts).toBe(1);
    expect(snapshot.error).toBe('所选国家超出研究版本的范围');
  });

  it('业务错误分类：5xx 保留退避重试（上游/模型非确定性，重试可能成功）', async () => {
    const tenantId = tenant();
    let attempts = 0;
    const wf = defineWorkflow({
      name: 'wf-retryable-5xx',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step(
          'model-call',
          () => {
            attempts += 1;
            throw Object.assign(new Error('模型输出结构不完整，请重试'), { statusCode: 502, code: 'MODEL_OUTPUT_INVALID' });
          },
          { retry: { maximumAttempts: 2, initialIntervalMs: 50, backoffCoefficient: 1, maximumIntervalMs: 100 } },
        );
        return '不应到达';
      },
    });
    const engine = makeEngine({ staleMs: 30_000 });
    engine.register(wf);
    const retryingEvents: string[] = [];
    engine.onEvent((event) => {
      if (event.type === 'step.retrying') retryingEvents.push(event.detail ?? '');
    });
    await engine.start();
    const started = await engine.startWorkflow('wf-retryable-5xx', {}, { tenantId });
    const snapshot = await waitRunStatus(engine, started.runId, 'failed');

    expect(attempts).toBe(2);
    expect(retryingEvents.length).toBe(1);
    expect(snapshot.error).toContain('重试次数耗尽');
    // 5xx 重试耗尽是系统故障而非业务拦截——error_kind 分野的另一半铁证。
    expect(snapshot.errorKind).toBe('system');
  });

  it('sleep 挂起与按时唤醒', async () => {
    const tenantId = tenant();
    const order: string[] = [];
    const wf = defineWorkflow({
      name: 'wf-sleep',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step('s1', () => {
          order.push('s1');
          return 1;
        });
        await ctx.sleep(350);
        await ctx.step('s2', () => {
          order.push('s2');
          return 2;
        });
        return 'done';
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();
    const t0 = Date.now();
    const started = await engine.startWorkflow('wf-sleep', {}, { tenantId });

    // 挂起期间：状态 sleeping，第二步未执行。
    const sleeping = await waitRunStatus(engine, started.runId, 'sleeping');
    expect(sleeping.completedSteps).toEqual(['s1']);
    expect(order).toEqual(['s1']);

    const snapshot = await waitRunStatus(engine, started.runId, 'completed');
    const elapsed = Date.now() - t0;
    expect(snapshot.output).toBe('done');
    expect(order).toEqual(['s1', 's2']);
    expect(elapsed).toBeGreaterThanOrEqual(300);
    // 重放后步骤只真正执行一次。
    expect(snapshot.steps.filter((s) => s.name === 's1')).toHaveLength(1);
    expect(snapshot.steps.filter((s) => s.name === 's2')).toHaveLength(1);
  });

  it('waitSignal 挂起后由 signalRun 唤醒并消费信号载荷', async () => {
    const tenantId = tenant();
    const wf = defineWorkflow({
      name: 'wf-wait-signal',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step('prepare', () => 'ready');
        const payload = await ctx.waitSignal<{ approved: boolean }>('approve');
        return payload.approved ? '已通过审批' : '被拒绝';
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-wait-signal', {}, { tenantId });

    const waiting = await waitRunStatus(engine, started.runId, 'waiting');
    expect(waiting.completedSteps).toEqual(['prepare']);

    await engine.signalRun(started.runId, 'approve', { approved: true });
    const snapshot = await waitRunStatus(engine, started.runId, 'completed');
    expect(snapshot.output).toBe('已通过审批');

    const signals = await pool.query(`SELECT consumed FROM ${SCHEMA}.durable_signals WHERE run_id = $1`, [started.runId]);
    expect(signals.rows).toHaveLength(1);
    expect(signals.rows[0]?.consumed).toBe(true);
  });

  it('waitSignal 超时抛出中文业务错误（不捕获则运行失败）', async () => {
    const tenantId = tenant();
    const wf = defineWorkflow({
      name: 'wf-wait-timeout',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.waitSignal('never-comes', { timeoutMs: 250 });
        return '不应到达';
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-wait-timeout', {}, { tenantId });
    const snapshot = await waitRunStatus(engine, started.runId, 'failed');
    expect(snapshot.error).toContain('等待信号「never-comes」超时');
  });

  it('waitSignal 超时可被工作流捕获并走降级路径', async () => {
    const tenantId = tenant();
    const wf = defineWorkflow({
      name: 'wf-wait-timeout-caught',
      inputSchema: z.object({}),
      run: async (ctx) => {
        try {
          const payload = await ctx.waitSignal<string>('maybe', { timeoutMs: 250 });
          return `收到：${payload}`;
        } catch (err) {
          if (err instanceof WaitSignalTimeoutError) {
            return await ctx.step('fallback', () => '走降级路径');
          }
          throw err;
        }
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-wait-timeout-caught', {}, { tenantId });
    const snapshot = await waitRunStatus(engine, started.runId, 'completed');
    expect(snapshot.output).toBe('走降级路径');
  });

  it('幂等键防重：同 tenant+workflow+idempotencyKey 返回已有运行', async () => {
    const tenantId = tenant();
    let executions = 0;
    const wf = defineWorkflow({
      name: 'wf-idempotent',
      inputSchema: z.object({ value: z.number() }),
      run: async (ctx) => {
        return await ctx.step('count', () => {
          executions += 1;
          return executions;
        });
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();

    const first = await engine.startWorkflow('wf-idempotent', { value: 1 }, { tenantId, idempotencyKey: 'key-1' });
    const second = await engine.startWorkflow('wf-idempotent', { value: 2 }, { tenantId, idempotencyKey: 'key-1' });
    expect(first.alreadyExisted).toBe(false);
    expect(second.alreadyExisted).toBe(true);
    expect(second.runId).toBe(first.runId);

    await waitRunStatus(engine, first.runId, 'completed');
    expect(executions).toBe(1);
    const rows = await pool.query(`SELECT id FROM ${SCHEMA}.durable_runs WHERE workflow = 'wf-idempotent'`);
    expect(rows.rows).toHaveLength(1);

    // 无幂等键则各自独立运行。
    const third = await engine.startWorkflow('wf-idempotent', { value: 3 }, { tenantId });
    const fourth = await engine.startWorkflow('wf-idempotent', { value: 4 }, { tenantId });
    expect(third.runId).not.toBe(fourth.runId);
  });

  it('入参 zod 校验失败抛出中文错误', async () => {
    const wf = defineWorkflow({
      name: 'wf-input-validation',
      inputSchema: z.object({ count: z.number().int().min(1) }),
      run: async () => 'ok',
    });
    const engine = makeEngine();
    engine.register(wf);
    await expect(engine.startWorkflow('wf-input-validation', { count: 0 }, { tenantId: tenant() })).rejects.toThrow(/入参校验失败/);
    await expect(engine.startWorkflow('wf-not-registered', {}, { tenantId: tenant() })).rejects.toThrow(/尚未注册/);
  });

  it('cancelRun：取消挂起中的运行，幂等，终态后拒绝信号', async () => {
    const tenantId = tenant();
    const wf = defineWorkflow({
      name: 'wf-cancel',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step('before', () => 1);
        await ctx.waitSignal('never');
        return '不应到达';
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-cancel', {}, { tenantId });
    await waitRunStatus(engine, started.runId, 'waiting');

    const cancelled = await engine.cancelRun(started.runId);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.alreadyTerminal).toBe(false);

    const again = await engine.cancelRun(started.runId);
    expect(again.alreadyTerminal).toBe(true);

    await expect(engine.signalRun(started.runId, 'never', {})).rejects.toThrow(/终态/);

    // 运行保持取消状态，不会被 worker 复活。
    await new Promise((resolve) => setTimeout(resolve, 300));
    const snapshot = await engine.queryRun(started.runId);
    expect(snapshot.status).toBe('cancelled');
    expect(snapshot.completedSteps).toEqual(['before']);
  });

  it('循环体内同名步骤多次调用按 seq 区分', async () => {
    const tenantId = tenant();
    let executions = 0;
    const wf = defineWorkflow({
      name: 'wf-loop-steps',
      inputSchema: z.object({}),
      run: async (ctx) => {
        const results: number[] = [];
        for (let i = 0; i < 3; i += 1) {
          const value = await ctx.step('loop-item', () => {
            executions += 1;
            return executions;
          });
          results.push(value);
        }
        // 加一段睡眠触发重放，验证循环步骤在重放后仍按序命中缓存。
        await ctx.sleep(200);
        return results;
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-loop-steps', {}, { tenantId });
    const snapshot = await waitRunStatus(engine, started.runId, 'completed');

    expect(snapshot.output).toEqual([1, 2, 3]);
    expect(executions).toBe(3); // 重放不重复执行循环步骤
    const loopSteps = snapshot.steps.filter((s) => s.name === 'loop-item');
    expect(loopSteps.map((s) => s.seq)).toEqual([1, 2, 3]);
  });

  it('stepIdempotencyKey 提供 runId:seq:name 形式的稳定键', async () => {
    const tenantId = tenant();
    const keys: string[] = [];
    const wf = defineWorkflow({
      name: 'wf-idem-key',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step('charge', () => {
          keys.push(ctx.stepIdempotencyKey('charge'));
          return 'ok';
        });
        await ctx.sleep(150); // 触发一次重放，验证键不因重放改变（步骤不重跑，键也不应再产生）
        return 'done';
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-idem-key', {}, { tenantId });
    await waitRunStatus(engine, started.runId, 'completed');

    expect(keys).toHaveLength(1);
    expect(keys[0]).toBe(`${started.runId}:1:charge`);
  });

  it('pruneCompletedRuns 清理到期终态运行', async () => {
    const tenantId = tenant();
    const wf = defineWorkflow({
      name: 'wf-prune',
      inputSchema: z.object({}),
      run: async () => 'ok',
    });
    const engine = makeEngine();
    engine.register(wf);
    await engine.start();
    const started = await engine.startWorkflow('wf-prune', {}, { tenantId });
    await waitRunStatus(engine, started.runId, 'completed');

    // 未到期：0 天前（全部）删除应生效；先验证未到期不删。
    expect(await engine.pruneCompletedRuns(7)).toBe(0);
    // 手工把 updated_at 改到 10 天前。
    await pool.query(`UPDATE ${SCHEMA}.durable_runs SET updated_at = now() - interval '10 days' WHERE id = $1`, [started.runId]);
    expect(await engine.pruneCompletedRuns(7)).toBe(1);
    const steps = await pool.query(`SELECT id FROM ${SCHEMA}.durable_steps WHERE run_id = $1`, [started.runId]);
    expect(steps.rows).toHaveLength(0); // 级联删除
  });

  it('onEvent 收到运行状态变迁序列', async () => {
    const tenantId = tenant();
    const wf = defineWorkflow({
      name: 'wf-events',
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step('only', () => 1);
        return 'ok';
      },
    });
    const engine = makeEngine();
    engine.register(wf);
    const types: string[] = [];
    engine.onEvent((event) => types.push(event.type));
    await engine.start();
    const started = await engine.startWorkflow('wf-events', {}, { tenantId });
    await waitRunStatus(engine, started.runId, 'completed');

    expect(types).toContain('run.queued');
    expect(types).toContain('run.running');
    expect(types).toContain('step.started');
    expect(types).toContain('step.completed');
    expect(types).toContain('run.completed');
  });

  it('步骤值中的 Set/Map/Date 跨 pass 重放后保持类型（获客 archive-persist 崩溃回归）', async () => {
    const tenantId = tenant();
    const counts = { consume: 0 };
    const wf = defineWorkflow({
      name: 'wf-set-replay',
      inputSchema: z.object({}),
      run: async (ctx: WorkflowContext) => {
        const produced = await ctx.step('produce', () => ({
          allowed: new Set(['PK', 'BR', 'SA']),
          mapping: new Map([['a', 1]]),
          when: new Date('2026-12-11T00:00:00.000Z'),
          nested: { list: [new Set(['x'])] },
        }));
        const verdict = await ctx.step('consume', () => {
          counts.consume += 1;
          if (counts.consume === 1) {
            // 第一次执行到这时模拟进程崩溃：永不完结，不留检查点。
            return new Promise<unknown>(() => undefined);
          }
          const value = produced as {
            allowed: Set<string>;
            mapping: Map<string, number>;
            when: Date;
            nested: { list: Array<Set<string>> };
          };
          return {
            hasPK: value.allowed.has('PK'),
            setSize: value.allowed.size,
            mapVal: value.mapping.get('a'),
            isDate: value.when instanceof Date,
            iso: value.when.toISOString(),
            nestedSet: value.nested.list[0]!.has('x'),
          };
        });
        return verdict;
      },
    });

    const engine1 = makeEngine();
    engine1.register(wf);
    await engine1.start();
    const started = await engine1.startWorkflow('wf-set-replay', {}, { tenantId });
    await waitFor(async () => counts.consume === 1);
    await engine1.stop({ timeoutMs: 30 });

    await new Promise((resolve) => setTimeout(resolve, 400));
    const engine2 = makeEngine();
    engine2.register(wf);
    await engine2.start();
    const snapshot = await waitRunStatus(engine2, started.runId, 'completed');
    // 重放后 produce 命中检查点缓存，值从 Postgres JSONB 还原——必须仍是 Set/Map/Date。
    expect(snapshot.output).toMatchObject({
      hasPK: true,
      setSize: 3,
      mapVal: 1,
      isDate: true,
      iso: '2026-12-11T00:00:00.000Z',
      nestedSet: true,
    });
  });
});
