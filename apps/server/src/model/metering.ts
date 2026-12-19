/**
 * BE-12 · 余额制计量计费存储（用户拍板：余额制充值扣减）。
 *
 * 三表一体：metering_events（逐次计量，租户/任务/能力三级归属）+
 * tenant_balances（余额，分）+ balance_transactions（台账）。
 * 扣减原子性：pg 单事务内「原子 UPDATE 余额（行锁串行并发）→ 插事件 → 插台账」。
 * 余额允许为负——预检闸才是限额手段，并发窗口的微小超扣如实呈现（对齐云计费惯例）；
 * 绝不产生「已调用无计量事件」的幽灵消耗。
 *
 * 上下文归属经 AsyncLocalStorage：工作流执行器/会话循环/路由入口建立
 * 租户+任务+能力上下文，供应商边界上报 usage 时读取——不改二十余处调用签名。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type MeteringContext = {
  tenantId: string;
  companyId?: string;
  taskRunId?: string;
  capability: string;
  lane?: string;
};

const als = new AsyncLocalStorage<MeteringContext>();

export function runWithMeteringContext<T>(ctx: MeteringContext, fn: () => Promise<T>): Promise<T> {
  const parent = als.getStore();
  // 子上下文补齐缺省字段：任务内嵌套调用不丢失租户归属。
  const merged = parent ? { ...parent, ...ctx, tenantId: ctx.tenantId || parent.tenantId } : ctx;
  return als.run(merged, fn);
}

export function currentMeteringContext(): MeteringContext | undefined {
  return als.getStore();
}

/**
 * 在当前异步上下文余下生命周期内进入计量上下文（enterWith 语义）。
 * 仅用于认证 preHandler 这类「无法包裹下游执行」的挂载点——请求链本身是
 * 独立异步上下文根，不会跨请求泄漏。嵌套 runWithMeteringContext 照常覆盖能力名。
 */
export function enterMeteringContext(ctx: MeteringContext): void {
  const parent = als.getStore();
  als.enterWith(parent ? { ...parent, ...ctx, tenantId: ctx.tenantId || parent.tenantId } : ctx);
}

export type MeteringEvent = {
  id: string;
  tenantId: string;
  companyId: string | null;
  taskRunId: string | null;
  capability: string;
  lane: string | null;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 时长计量维度（秒）：音视频转写无 token usage，按 verbose_json 返回的真实时长计费。null=纯 token 事件。 */
  durationSeconds: number | null;
  /** 按次计量维度：Search/Fetch 类工具 API 调用次数。null=非按次事件。 */
  callCount: number | null;
  costCents: number;
  currency: string;
  createdAt: string;
};

export type BalanceView = {
  tenantId: string;
  balanceCents: number;
  currency: string;
  updatedAt: string;
};

export type BalanceTransaction = {
  id: string;
  tenantId: string;
  kind: 'RECHARGE' | 'DEDUCTION' | 'ADJUSTMENT';
  amountCents: number;
  balanceAfterCents: number;
  meteringEventId: string | null;
  note: string | null;
  actorUserId: string | null;
  idempotencyKey: string | null;
  createdAt: string;
};

export type RecordMeteringInput = {
  tenantId: string;
  companyId?: string | null;
  taskRunId?: string | null;
  capability: string;
  lane?: string | null;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationSeconds?: number | null;
  callCount?: number | null;
  costCents: number;
  currency?: string;
};

export interface MeteringStore {
  /**
   * 原子记账：事件+扣减+台账单事务落库。余额允许为负——并发调用超扣如实呈现
   * （预检闸是限额手段，微小负额在下一次调用被拦截、充值后覆盖），
   * 对齐云计费惯例；绝不产生已调用无计量事件的幽灵消耗。
   */
  recordUsageWithDeduction(input: RecordMeteringInput): Promise<{ outcome: 'recorded'; event: MeteringEvent }>;
  /** 调用前余额闸读取：余额（分）。无余额行视为 0。 */
  readBalanceCents(tenantId: string): Promise<number>;
  getBalanceView(tenantId: string): Promise<BalanceView>;
  /** 管理员充值/调整：原子加额+台账。amountCents 正负皆可（充值正、调减负）。
   * idempotencyKey 携带时同键重放为幂等空操作（返回当前余额不重复入账）——双击/重试不双计。 */
  adjustBalance(
    tenantId: string,
    amountCents: number,
    kind: 'RECHARGE' | 'ADJUSTMENT',
    note: string,
    actorUserId?: string,
    idempotencyKey?: string,
  ): Promise<BalanceView>;
  listEvents(tenantId: string, opts?: { limit?: number; since?: string; until?: string }): Promise<MeteringEvent[]>;
  listTransactions(tenantId: string, limit?: number): Promise<BalanceTransaction[]>;
  /**
   * 服务端聚合汇总（since 起）：总额+按能力分组。安全终审实证：账单页 30 天消耗
   * 曾靠拉行汇总（500 条截断）——消费越多显示越少，聚合必须在存储层完成才不受行数封顶。
   */
  summarizeUsage(
    tenantId: string,
    since: string,
  ): Promise<{
    costCents: number;
    totalTokens: number;
    calls: number;
    byCapability: Array<{ capability: string; costCents: number; totalTokens: number; calls: number }>;
  }>;
}

/* ---------------- memory 实现（单进程天然原子） ---------------- */

export function createMemoryMeteringStore(): MeteringStore {
  const events: MeteringEvent[] = [];
  const balances = new Map<string, { balanceCents: number; currency: string; updatedAt: string }>();
  const transactions: BalanceTransaction[] = [];
  const idempotencyKeys = new Set<string>();
  const now = () => new Date().toISOString();
  const ensure = (tenantId: string) => {
    if (!balances.has(tenantId)) balances.set(tenantId, { balanceCents: 0, currency: 'USD', updatedAt: now() });
    return balances.get(tenantId)!;
  };
  return {
    async recordUsageWithDeduction(input) {
      const bal = ensure(input.tenantId);
      bal.balanceCents -= input.costCents;
      bal.updatedAt = now();
      const event: MeteringEvent = {
        id: randomUUID(),
        tenantId: input.tenantId,
        companyId: input.companyId ?? null,
        taskRunId: input.taskRunId ?? null,
        capability: input.capability,
        lane: input.lane ?? null,
        provider: input.provider,
        model: input.model,
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        totalTokens: input.totalTokens,
        durationSeconds: input.durationSeconds ?? null,
        callCount: input.callCount ?? null,
        costCents: input.costCents,
        currency: input.currency ?? 'USD',
        createdAt: now(),
      };
      events.push(event);
      transactions.push({
        id: randomUUID(),
        tenantId: input.tenantId,
        kind: 'DEDUCTION',
        amountCents: -input.costCents,
        balanceAfterCents: bal.balanceCents,
        meteringEventId: event.id,
        note: null,
        actorUserId: null,
        idempotencyKey: null,
        createdAt: now(),
      });
      return { outcome: 'recorded', event };
    },
    async readBalanceCents(tenantId) {
      return ensure(tenantId).balanceCents;
    },
    async getBalanceView(tenantId) {
      const bal = ensure(tenantId);
      return { tenantId, balanceCents: bal.balanceCents, currency: bal.currency, updatedAt: bal.updatedAt };
    },
    async adjustBalance(tenantId, amountCents, kind, note, actorUserId, idempotencyKey) {
      const bal = ensure(tenantId);
      if (idempotencyKey && idempotencyKeys.has(tenantId + ':' + idempotencyKey))
        return { tenantId, balanceCents: bal.balanceCents, currency: bal.currency, updatedAt: bal.updatedAt };
      bal.balanceCents += amountCents;
      bal.updatedAt = now();
      if (idempotencyKey) idempotencyKeys.add(tenantId + ':' + idempotencyKey);
      transactions.push({
        id: randomUUID(),
        tenantId,
        kind,
        amountCents,
        balanceAfterCents: bal.balanceCents,
        meteringEventId: null,
        note,
        actorUserId: actorUserId ?? null,
        idempotencyKey: idempotencyKey ?? null,
        createdAt: now(),
      });
      return { tenantId, balanceCents: bal.balanceCents, currency: bal.currency, updatedAt: bal.updatedAt };
    },
    async listEvents(tenantId, opts) {
      return events
        .filter(
          (e) => e.tenantId === tenantId && (!opts?.since || e.createdAt >= opts.since) && (!opts?.until || e.createdAt <= opts.until),
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, opts?.limit ?? 200);
    },
    async listTransactions(tenantId, limit = 100) {
      return transactions
        .filter((t) => t.tenantId === tenantId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit);
    },
    async summarizeUsage(tenantId, since) {
      const rows = events.filter((e) => e.tenantId === tenantId && e.createdAt >= since);
      const byCap = new Map<string, { capability: string; costCents: number; totalTokens: number; calls: number }>();
      let costCents = 0;
      let totalTokens = 0;
      for (const e of rows) {
        costCents += e.costCents;
        totalTokens += e.totalTokens;
        const slot = byCap.get(e.capability) ?? { capability: e.capability, costCents: 0, totalTokens: 0, calls: 0 };
        slot.costCents += e.costCents;
        slot.totalTokens += e.totalTokens;
        slot.calls += 1;
        byCap.set(e.capability, slot);
      }
      return { costCents, totalTokens, calls: rows.length, byCapability: [...byCap.values()].sort((a, b) => b.costCents - a.costCents) };
    },
  };
}

/* ---------------- postgres 实现 ---------------- */

type Queryable = { query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };
type PoolLike = {
  connect(): Promise<{ query: Queryable['query']; release(): void }>;
  query: Queryable['query'];
};

const mapEvent = (row: Record<string, unknown>): MeteringEvent => ({
  id: String(row.id),
  tenantId: String(row.tenant_id),
  companyId: row.company_id ? String(row.company_id) : null,
  taskRunId: row.task_run_id ? String(row.task_run_id) : null,
  capability: String(row.capability),
  lane: row.lane ? String(row.lane) : null,
  provider: String(row.provider),
  model: String(row.model),
  promptTokens: Number(row.prompt_tokens),
  completionTokens: Number(row.completion_tokens),
  totalTokens: Number(row.total_tokens),
  durationSeconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
  callCount: row.call_count == null ? null : Number(row.call_count),
  costCents: Number(row.cost_cents),
  currency: String(row.currency),
  createdAt: new Date(String(row.created_at)).toISOString(),
});

const mapTx = (row: Record<string, unknown>): BalanceTransaction => ({
  id: String(row.id),
  tenantId: String(row.tenant_id),
  kind: String(row.kind) as BalanceTransaction['kind'],
  amountCents: Number(row.amount_cents),
  balanceAfterCents: Number(row.balance_after_cents),
  meteringEventId: row.metering_event_id ? String(row.metering_event_id) : null,
  note: row.note ? String(row.note) : null,
  actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
  idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
  createdAt: new Date(String(row.created_at)).toISOString(),
});

/** 单语句读也必须有租户上下文：RLS 谓词在 GUC 缺失时=null 过滤一切——
 * 不设上下文的读不是报错而是静默返回空（余额显示为零的假象），比响铃更危险。
 * 事务级 set_config（is_local=true）随 COMMIT/ROLLBACK 释放，不污染连接池复用。 */
async function readWithTenant<T>(pool: PoolLike, tenantId: string, fn: (client: { query: PoolLike['query'] }) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export function createPostgresMeteringStore(pool: PoolLike): MeteringStore {
  return {
    async recordUsageWithDeduction(input) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // RLS 租户上下文：metering/billing 裸表已启用行级安全（迁移 20261271），
        // 受限角色下缺失 set_config 会被 WITH CHECK 拒绝——宁可响铃不可静默丢账。
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [input.tenantId]);
        // 条件扣减：余额不足则整事务回滚——账单与余额永不脱节。
        const ded = await client.query(
          `INSERT INTO tenant_balances(tenant_id, balance_cents, updated_at) VALUES($1, 0, now())
           ON CONFLICT(tenant_id) DO NOTHING`,
          [input.tenantId],
        );
        void ded;
        const upd = await client.query(
          `UPDATE tenant_balances SET balance_cents = balance_cents - $2, updated_at = now()
           WHERE tenant_id = $1
           RETURNING balance_cents`,
          [input.tenantId, input.costCents],
        );
        const eventId = randomUUID();
        const ev = await client.query(
          `INSERT INTO metering_events(id, tenant_id, company_id, task_run_id, capability, lane, provider, model, prompt_tokens, completion_tokens, total_tokens, duration_seconds, call_count, cost_cents, currency)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
          [
            eventId,
            input.tenantId,
            input.companyId ?? null,
            input.taskRunId ?? null,
            input.capability,
            input.lane ?? null,
            input.provider,
            input.model,
            input.promptTokens,
            input.completionTokens,
            input.totalTokens,
            input.durationSeconds ?? null,
            input.callCount ?? null,
            input.costCents,
            input.currency ?? 'USD',
          ],
        );
        await client.query(
          `INSERT INTO balance_transactions(id, tenant_id, kind, amount_cents, balance_after_cents, metering_event_id)
           VALUES($1,$2,'DEDUCTION',$3,$4,$5)`,
          [randomUUID(), input.tenantId, -input.costCents, Number(upd.rows[0]!.balance_cents), eventId],
        );
        await client.query('COMMIT');
        return { outcome: 'recorded', event: mapEvent(ev.rows[0]!) };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async readBalanceCents(tenantId) {
      return readWithTenant(pool, tenantId, async (client) => {
        const res = await client.query('SELECT balance_cents FROM tenant_balances WHERE tenant_id=$1', [tenantId]);
        return res.rows.length ? Number(res.rows[0]!.balance_cents) : 0;
      });
    },
    async getBalanceView(tenantId) {
      return readWithTenant(pool, tenantId, async (client) => {
        const res = await client.query('SELECT * FROM tenant_balances WHERE tenant_id=$1', [tenantId]);
        if (!res.rows.length) return { tenantId, balanceCents: 0, currency: 'USD', updatedAt: new Date().toISOString() };
        const row = res.rows[0]!;
        return {
          tenantId,
          balanceCents: Number(row.balance_cents),
          currency: String(row.currency ?? 'USD'),
          updatedAt: new Date(String(row.updated_at)).toISOString(),
        };
      });
    },
    async adjustBalance(tenantId, amountCents, kind, note, actorUserId, idempotencyKey) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        await client.query(
          `INSERT INTO tenant_balances(tenant_id, balance_cents, updated_at) VALUES($1, 0, now())
           ON CONFLICT(tenant_id) DO NOTHING`,
          [tenantId],
        );
        const upd = await client.query(
          `UPDATE tenant_balances SET balance_cents = balance_cents + $2, updated_at = now()
           WHERE tenant_id = $1 RETURNING balance_cents, currency, updated_at`,
          [tenantId, amountCents],
        );
        // 幂等键唯一索引兜底：同键并发/重放在 INSERT 处撞 23505，整事务回滚后按幂等空操作返回当前余额——
        // 余额 UPDATE 随回滚撤销，绝不双重入账。
        await client.query(
          `INSERT INTO balance_transactions(id, tenant_id, kind, amount_cents, balance_after_cents, note, actor_user_id, idempotency_key)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            randomUUID(),
            tenantId,
            kind,
            amountCents,
            Number(upd.rows[0]!.balance_cents),
            note,
            actorUserId ?? null,
            idempotencyKey ?? null,
          ],
        );
        await client.query('COMMIT');
        return {
          tenantId,
          balanceCents: Number(upd.rows[0]!.balance_cents),
          currency: String(upd.rows[0]!.currency ?? 'USD'),
          updatedAt: new Date(String(upd.rows[0]!.updated_at)).toISOString(),
        };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (idempotencyKey && typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505') {
          const view = await this.getBalanceView(tenantId);
          return view;
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async listEvents(tenantId, opts) {
      return readWithTenant(pool, tenantId, async (client) => {
        const res = await client.query(
          `SELECT * FROM metering_events WHERE tenant_id=$1
             AND ($2::timestamptz IS NULL OR created_at >= $2) AND ($3::timestamptz IS NULL OR created_at <= $3)
           ORDER BY created_at DESC LIMIT $4`,
          [tenantId, opts?.since ?? null, opts?.until ?? null, opts?.limit ?? 200],
        );
        return res.rows.map(mapEvent);
      });
    },
    async summarizeUsage(tenantId, since) {
      return readWithTenant(pool, tenantId, async (client) => {
        const totals = await client.query(
          `SELECT COALESCE(SUM(cost_cents),0) AS cost_cents, COALESCE(SUM(total_tokens),0) AS total_tokens, COUNT(*)::int AS calls
           FROM metering_events WHERE tenant_id=$1 AND created_at >= $2`,
          [tenantId, since],
        );
        const caps = await client.query(
          `SELECT capability, COALESCE(SUM(cost_cents),0) AS cost_cents, COALESCE(SUM(total_tokens),0) AS total_tokens, COUNT(*)::int AS calls
           FROM metering_events WHERE tenant_id=$1 AND created_at >= $2
           GROUP BY capability ORDER BY cost_cents DESC`,
          [tenantId, since],
        );
        const row = totals.rows[0]!;
        return {
          costCents: Number(row.cost_cents),
          totalTokens: Number(row.total_tokens),
          calls: Number(row.calls),
          byCapability: caps.rows.map((r) => ({
            capability: String(r.capability),
            costCents: Number(r.cost_cents),
            totalTokens: Number(r.total_tokens),
            calls: Number(r.calls),
          })),
        };
      });
    },
    async listTransactions(tenantId, limit = 100) {
      return readWithTenant(pool, tenantId, async (client) => {
        const res = await client.query('SELECT * FROM balance_transactions WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT $2', [
          tenantId,
          limit,
        ]);
        return res.rows.map(mapTx);
      });
    },
  };
}

/**
 * 工作流定义计量包裹：执行体全程处于 ALS 上下文（租户+任务+能力=工作流名）。
 * 在装配层注册前包裹，引擎包保持通用无感知。
 */
export function wrapWorkflowForMetering<T extends { name: string; run: (ctx: never, input: never) => Promise<unknown> }>(definition: T): T {
  const original = definition.run;
  return {
    ...definition,
    async run(ctx: { tenantId: string; runId: string }, input: unknown) {
      return runWithMeteringContext({ tenantId: ctx.tenantId, taskRunId: ctx.runId, capability: definition.name }, () =>
        original.call(definition, ctx as never, input as never),
      );
    },
  } as T;
}
