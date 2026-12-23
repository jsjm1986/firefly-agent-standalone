/**
 * DurableEngine —— 嵌入式持久化工作流引擎。
 *
 * 执行模型（语义对齐 Temporal 的步骤检查点模型）：
 * - 每次唤醒从工作流函数开头重放；`ctx.step()` 按调用序号（seq）在 durable_steps
 *   中命中已完成检查点则直接返回缓存结果，否则真正执行并落库。
 * - `sleep()` / `waitSignal()` 通过抛出内部控制流异常 SuspendExecution 中断本次执行，
 *   引擎在捕获后落库 wake_at 并挂起；到期或信号到达后重放。因此：
 *   **工作流代码禁止使用无差别 try/catch 吞掉所有异常**（可捕获具体业务错误类型）。
 * - 步骤失败不原地重试，而是按 RetryPolicy 指数退避重排 wake_at（挂起为 sleeping），
 *   重放后再次执行；重试耗尽则整个运行失败（中文错误）。
 *   例外：带 4xx statusCode 的应用错误（AppError 等永久性业务门槛）不做退避重试——
 *   输入与业务状态在重放间确定不变，首次失败即落库并以原始中文消息终态运行。
 * - 崩溃恢复：步骤执行中崩溃不留完成记录，恢复后重跑（at-least-once）。
 *   有副作用的步骤必须用 `ctx.stepIdempotencyKey(name)` 做幂等。
 * - sleep/waitSignal 的挂起状态本身也是 durable_steps 中的内部检查点
 *   （名称 `__durable:sleep` / `__durable:wait`，result 为标记信封），
 *   保证唤醒时刻/超时时刻在重放间确定。
 *
 * 表结构对齐 infra/migrations/20261210_agent_harness.sql 的 durable 三表段
 * （经 20261211_schema_fixes.sql 对齐修正）。
 *
 * FORCE RLS 兼容（20261211_security_definer.sql）：
 * durable 三表启用 FORCE ROW LEVEL SECURITY，引擎按访问性质分两类路径——
 * - 跨租户系统级操作一律走 security definer 函数：领取/回收（durable_claim_due_runs）、
 *   按 runId 定位（durable_run_lookup）、投递信号（durable_signal_insert）、
 *   终态清理（durable_prune_terminal_runs）；
 * - 租户已知的操作（启动工作流、执行通行证内全部读写、心跳、取消/查询的落库部分）
 *   一律在 set_config('app.tenant_id', …, true) 的租户事务内执行，受 RLS 保护。
 * 因此引擎在受限应用角色（NOBYPASSRLS）下可完整工作；函数属主所需权限见迁移注释。
 */

import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import {
  DurableError,
  InvalidNameError,
  NestedStepError,
  NondeterministicReplayError,
  PassAbortedControl,
  RunCancelledControl,
  RunNotFoundError,
  RunTerminatedError,
  StepRetriesExhaustedError,
  SuspendExecution,
  WaitSignalTimeoutError,
  WorkflowInputError,
  WorkflowNotRegisteredError,
} from './errors.js';
import {
  DEFAULT_RETRY_POLICY,
  type CancelRunResult,
  type DurableEvent,
  type DurableEventListener,
  type RetryPolicy,
  type RunSnapshot,
  type RunSummary,
  type RunStatus,
  type RunStepInfo,
  type StartRunResult,
  type StepOptions,
  type WaitSignalOptions,
} from './types.js';

/** 工作流上下文：在工作流 run 函数内使用。 */
export interface WorkflowContext {
  /** 持久化步骤：已完成直接返回缓存结果；否则执行并落库。 */
  step<T>(name: string, fn: () => Promise<T> | T, opts?: StepOptions): Promise<T>;
  /** 持久化睡眠：挂起运行，ms 毫秒后唤醒重放（醒后 sleep 调用直接穿透返回）。 */
  sleep(ms: number): Promise<void>;
  /** 等待信号：消费该运行信箱中最早一条未消费信号；无信号则挂起，超时抛中文业务错误（可捕获）。 */
  waitSignal<T = unknown>(name: string, opts?: WaitSignalOptions): Promise<T>;
  /**
   * 非阻塞探测信箱中是否存在该名称的未消费信号。
   * 注意：基于本次执行通行证开始时的信箱快照，属近似观测；
   * 用它做分支会引入重放不确定性，谨慎使用。
   */
  signalHandled(name: string): boolean;
  /** 当前运行 id。 */
  readonly runId: string;
  /** 当前租户 id。 */
  readonly tenantId: string;
  /**
   * 副作用幂等键：`runId:seq:name`。
   * 供步骤副作用做幂等去重（如收费/发邮件），应在 step 的 fn 内部使用
   * （此时 seq 即该步骤序号，重跑同一尝试序列时键值稳定）。
   */
  stepIdempotencyKey(name: string): string;
  /**
   * 协作式取消探测：本进程内该运行是否已被请求取消。
   * 供长步骤内部在关键业务写操作前主动探测并提前退出（如勘探轮在最终落库前放弃写入），
   * 避免「已取消但副作用静默落库」。与步骤边界的取消检查同语义：覆盖本进程取消路径，
   * 跨进程取消仍以步骤边界检查为准。
   */
  isCancelled(): boolean;
}

/** 工作流定义（defineWorkflow 的产物）。 */
export type WorkflowDefinition<I = unknown, O = unknown> = {
  name: string;
  /**
   * zod 校验 schema：startWorkflow 时校验并持久化校验后的入参。
   * 类型上按结构化约束（任何带 parse 的对象），zod v4 的 ZodType 天然满足。
   */
  inputSchema: { parse(input: unknown): I };
  run: (ctx: WorkflowContext, input: I) => Promise<O>;
};

/** 定义一个持久化工作流。 */
export function defineWorkflow<I, O>(def: WorkflowDefinition<I, O>): WorkflowDefinition<I, O> {
  if (!def.name || typeof def.name !== 'string') {
    throw new InvalidNameError('工作流', String(def.name), '名称必须是非空字符串');
  }
  return def;
}

export type DurableEngineOptions = {
  /** node-postgres 连接池。 */
  pool: Pool;
  /** worker 标识（观测/恢复用）；缺省自动生成随机 id。 */
  workerId?: string;
  /** 领取轮询间隔（毫秒），默认 500。 */
  pollIntervalMs?: number;
  /** 同一 worker 进程内并发执行的运行数，默认 4。 */
  concurrency?: number;
  /** 执行中运行的心跳间隔（毫秒），默认 2000。心跳保证存活 worker 的行不被误恢复。 */
  heartbeatMs?: number;
  /** 崩溃恢复判定阈值（毫秒）：updated_at 超过该时长未刷新的被占用运行视为孤儿，默认 30000。 */
  staleMs?: number;
  /**
   * 步骤默认单次执行超时（毫秒）：缺省 15 分钟。僵尸步骤（永不 resolve 的 promise）
   * 在心跳掩护下永不触达僵死回收——通行证槽位被永久占死；默认超时把「永远挂起」
   * 转化为「失败重试/终态」，超时可按步覆盖（opts.timeoutMs，含显式传 0 关闭）。
   */
  defaultStepTimeoutMs?: number;
  /**
   * 表名限定的 schema（可选）：提供后所有 SQL 使用 `"schema".durable_runs` 形式。
   * 生产环境通常缺省（依赖 search_path）；测试用它隔离到专用 schema。
   */
  schema?: string;
};

type RunRow = {
  id: string;
  tenant_id: string;
  workflow: string;
  input: unknown;
  status: RunStatus;
  output: unknown;
  error: string | null;
  error_kind: 'business' | 'system' | null;
  idempotency_key: string | null;
  wake_at: Date;
  worker_id: string | null;
  step_seq: number;
  created_at: Date;
  updated_at: Date;
};

type StepRow = {
  seq: number;
  name: string;
  status: 'completed' | 'failed';
  result: unknown;
  error: string | null;
  attempts: number;
  started_at: Date;
  finished_at: Date;
};

type PassController = {
  aborted: boolean;
};

/** 无限等待信号时的远未来唤醒哨兵（wake_at 为 NOT NULL 列）。 */
const FAR_FUTURE = new Date('9999-01-01T00:00:00.000Z');
const ACTIVE_STATUSES: RunStatus[] = ['queued', 'running', 'sleeping', 'waiting'];
const TERMINAL_STATUSES: RunStatus[] = ['completed', 'failed', 'cancelled'];
const INTERNAL_PREFIX = '__durable:';
const SLEEP_STEP_NAME = '__durable:sleep';
const WAIT_STEP_NAME = '__durable:wait';
const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 步骤值的类型标签深度编码：Postgres JSONB 往返会丢失 Set/Map/Date 类型
 * （Set 静默序列化为 {}，消费者 .has 调用即炸——获客 archive-persist 事故）。
 * 标签键取足够独特的长名且仅在单键对象时解码，业务数据碰撞概率可忽略。
 */
const SET_TAG = '__firefly_durable_set__';
const MAP_TAG = '__firefly_durable_map__';
const DATE_TAG = '__firefly_durable_date__';

function encodeSpecial(value: unknown): unknown {
  if (value instanceof Set) return { [SET_TAG]: [...value].map((item) => encodeSpecial(item)) };
  if (value instanceof Map) {
    return { [MAP_TAG]: [...value.entries()].map(([k, v]) => [encodeSpecial(k), encodeSpecial(v)]) };
  }
  if (value instanceof Date) return { [DATE_TAG]: value.toISOString() };
  if (Array.isArray(value)) return value.map((item) => encodeSpecial(item));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeSpecial(v);
    return out;
  }
  return value;
}

function decodeSpecial(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => decodeSpecial(item));
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1) {
      const only = keys[0]!;
      if (only === SET_TAG && Array.isArray(value[SET_TAG])) {
        return new Set((value[SET_TAG] as unknown[]).map((item) => decodeSpecial(item)));
      }
      if (only === MAP_TAG && Array.isArray(value[MAP_TAG])) {
        return new Map((value[MAP_TAG] as Array<[unknown, unknown]>).map(([k, v]) => [decodeSpecial(k), decodeSpecial(v)]));
      }
      if (only === DATE_TAG && typeof value[DATE_TAG] === 'string') return new Date(value[DATE_TAG] as string);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeSpecial(v);
    return out;
  }
  return value;
}

/** 模拟 Postgres JSONB 写读往返后的值（供 MemoryWorkflowRunner 保持测试保真）。 */
export function durableValueRoundTrip<T>(value: T): T {
  // undefined 与 null 在 JSONB 中可区分（信封键缺席），此处同样必须直通——
  // JSON.stringify(undefined) 返回 undefined 而非字符串，直接 parse 会炸。
  if (value === undefined) return value;
  return decodeSpecial(JSON.parse(JSON.stringify(encodeSpecial(value)))) as T;
}

/** 将步骤返回值包装为可 JSON 往返的信封（undefined 与 null 可区分）。 */
function wrapValue(value: unknown): Record<string, unknown> {
  const envelope: Record<string, unknown> = {};
  if (value !== undefined) envelope.v = encodeSpecial(value);
  return envelope;
}

function unwrapValue(result: unknown): unknown {
  if (result !== null && typeof result === 'object' && !Array.isArray(result) && 'v' in (result as Record<string, unknown>)) {
    return decodeSpecial((result as Record<string, unknown>).v);
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 业务错误重试分类（对齐旧系统同步 HTTP 语义与 MemoryWorkflowRunner 行为）：
 * 带 4xx statusCode 的应用错误（@firefly/shared AppError 及同形错误）是永久性业务门槛——
 * 输入与业务状态在重放间确定不变，退避重试只会重复消耗配额与模型调用，必须首次失败即终态。
 * 5xx/网络/超时等异常保留 RetryPolicy 退避重试（上游/模型非确定性，重试可能成功）。
 * 鸭式识别而非 instanceof：跨包边界/序列化后 AppError 原型可能丢失，但 statusCode 形状保留。
 */
export function isPermanentBusinessError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  // INSUFFICIENT_BALANCE（402 余额闸）豁免：余额是时间变量而非不变业务门槛——
  // 充值后重放即可续跑；且闸在模型调用前拦截，退避重试零成本。
  // 永久化会让长跑工作流在余额中途耗零时立即终态死亡，充值也无法救回（审查实证）。
  const errCode = (err as { code?: unknown }).code;
  if (errCode === 'INSUFFICIENT_BALANCE') return false;
  const code = (err as { statusCode?: unknown }).statusCode;
  return typeof code === 'number' && Number.isInteger(code) && code >= 400 && code < 500;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function validateName(kind: string, name: string): void {
  if (!name || typeof name !== 'string') throw new InvalidNameError(kind, String(name), '名称必须是非空字符串');
  if (name.length > 200) throw new InvalidNameError(kind, name, '名称长度不能超过 200 字符');
  if (name.startsWith(INTERNAL_PREFIX)) {
    throw new InvalidNameError(kind, name, `名称不允许以「${INTERNAL_PREFIX}」开头（引擎内部保留）`);
  }
}

class PassContext implements WorkflowContext {
  readonly runId: string;
  readonly tenantId: string;
  seqCounter = 0;
  steps = new Map<number, StepRow>();
  signalNames = new Set<string>();
  insideStep: string | null = null;
  executingStepSeq: number | null = null;

  constructor(
    private readonly engine: DurableEngine,
    private readonly controller: PassController,
    run: RunRow,
  ) {
    this.runId = run.id;
    this.tenantId = run.tenant_id;
  }

  stepIdempotencyKey(name: string): string {
    const seq = this.executingStepSeq ?? this.seqCounter + 1;
    return `${this.runId}:${seq}:${name}`;
  }

  isCancelled(): boolean {
    return this.controller.aborted || this.engine.isCancelledInProcess(this.runId);
  }

  signalHandled(name: string): boolean {
    return this.signalNames.has(name);
  }

  /** 步骤边界前的协作式中断检查。 */
  private checkpoint(): void {
    if (this.controller.aborted) throw new PassAbortedControl();
    if (this.engine.isCancelledInProcess(this.runId)) throw new RunCancelledControl();
  }

  async step<T>(name: string, fn: () => Promise<T> | T, opts?: StepOptions): Promise<T> {
    validateName('步骤名', name);
    if (this.insideStep) throw new NestedStepError(this.insideStep, name);
    this.checkpoint();
    const seq = ++this.seqCounter;
    const existing = this.steps.get(seq);
    if (existing) {
      if (existing.name !== name) throw new NondeterministicReplayError(seq, existing.name, name);
      if (existing.status === 'completed') return unwrapValue(existing.result) as T;
    }
    const attempt = (existing?.attempts ?? 0) + 1;
    this.engine.emitEvent({
      type: 'step.started',
      runId: this.runId,
      workflow: this.engine.workflowOf(this.runId),
      tenantId: this.tenantId,
      status: 'running',
      step: name,
      seq,
      attempt,
      detail: `步骤「${name}」开始第 ${attempt} 次执行`,
    });
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...opts?.retry };
    let value: T;
    this.insideStep = name;
    this.executingStepSeq = seq;
    try {
      value = await this.executeWithTimeout(name, fn, opts?.timeoutMs ?? this.engine.defaultStepTimeoutMs);
    } catch (err) {
      if (err instanceof PassAbortedControl || err instanceof RunCancelledControl || err instanceof SuspendExecution) throw err;
      // 永久性业务错误（4xx）不重试：落库一次失败记录后直接以原始错误终态运行，
      // 用户拿到的 run.error 是业务中文消息本身（与 MemoryWorkflowRunner 行为一致）。
      const permanent = isPermanentBusinessError(err);
      // 重试耗尽时 recordStepFailure 直接抛 StepRetriesExhaustedError（run 失败）；
      // 返回则说明可重试——按退避重排 wake_at 并挂起，到期重放。
      await this.recordStepFailure(seq, name, existing, attempt, policy, err, permanent);
      if (permanent) throw err;
      throw new SuspendExecution(
        'sleeping',
        this.nextRetryWakeAt(policy, attempt),
        null,
        `步骤「${name}」第 ${attempt} 次失败，按退避重排`,
      );
    } finally {
      this.insideStep = null;
      this.executingStepSeq = null;
    }
    await this.recordStepSuccess(seq, name, existing, attempt, value);
    this.engine.emitEvent({
      type: 'step.completed',
      runId: this.runId,
      workflow: this.engine.workflowOf(this.runId),
      tenantId: this.tenantId,
      status: 'running',
      step: name,
      seq,
      detail: `步骤「${name}」完成`,
    });
    return value;
  }

  private async executeWithTimeout<T>(name: string, fn: () => Promise<T> | T, timeoutMs?: number): Promise<T> {
    if (!timeoutMs || timeoutMs <= 0) return await fn();
    let timer: NodeJS.Timeout | undefined;
    const body = Promise.resolve().then(fn);
    // 超时后原 promise 仍会继续运行（无法真正终止副作用），挂空 catch 避免未处理拒绝拖垮进程。
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        body.catch(() => undefined);
        reject(new DurableError('STEP_TIMEOUT', `步骤「${name}」执行超时（${timeoutMs}ms）`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([body, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 失败落库；返回值为 void。重试耗尽时抛 StepRetriesExhaustedError。permanent 时只落库与发事件，由调用方抛原始错误终态。 */
  private async recordStepFailure(
    seq: number,
    name: string,
    existing: StepRow | undefined,
    attempt: number,
    policy: RetryPolicy,
    err: unknown,
    permanent = false,
  ): Promise<void> {
    const message = errorMessage(err);
    await this.engine.writeStepFailure(this.runId, this.tenantId, seq, name, attempt, message, existing !== undefined);
    const cached = this.steps.get(seq);
    if (cached) {
      cached.status = 'failed';
      cached.attempts = attempt;
      cached.error = message;
    } else {
      this.steps.set(seq, this.engine.synthesizeStepRow(seq, name, 'failed', null, message, attempt));
    }
    if (permanent) {
      this.engine.emitEvent({
        type: 'step.failed',
        runId: this.runId,
        workflow: this.engine.workflowOf(this.runId),
        tenantId: this.tenantId,
        status: 'running',
        step: name,
        seq,
        attempt,
        detail: `步骤「${name}」失败：${message}（永久性业务错误，不再重试）`,
      });
      return;
    }
    if (attempt >= Math.max(1, policy.maximumAttempts)) {
      this.engine.emitEvent({
        type: 'step.failed',
        runId: this.runId,
        workflow: this.engine.workflowOf(this.runId),
        tenantId: this.tenantId,
        status: 'running',
        step: name,
        seq,
        detail: `步骤「${name}」重试耗尽`,
      });
      throw new StepRetriesExhaustedError(name, attempt, message);
    }
    this.engine.emitEvent({
      type: 'step.retrying',
      runId: this.runId,
      workflow: this.engine.workflowOf(this.runId),
      tenantId: this.tenantId,
      status: 'running',
      step: name,
      seq,
      attempt,
      detail: `步骤「${name}」第 ${attempt} 次失败：${message}，将退避重试`,
    });
  }

  private nextRetryWakeAt(policy: RetryPolicy, attempt: number): Date {
    const backoff = Math.min(
      Math.max(0, policy.initialIntervalMs) * Math.pow(Math.max(1, policy.backoffCoefficient), attempt - 1),
      Math.max(0, policy.maximumIntervalMs),
    );
    return new Date(Date.now() + backoff);
  }

  private async recordStepSuccess(
    seq: number,
    name: string,
    existing: StepRow | undefined,
    attempt: number,
    value: unknown,
  ): Promise<void> {
    const envelope = wrapValue(value);
    await this.engine.writeStepSuccess(this.runId, this.tenantId, seq, name, envelope, attempt, existing !== undefined);
    this.steps.set(seq, this.engine.synthesizeStepRow(seq, name, 'completed', envelope, null, attempt));
  }

  async sleep(ms: number): Promise<void> {
    if (this.insideStep) throw new NestedStepError(this.insideStep, 'sleep()');
    this.checkpoint();
    const seq = ++this.seqCounter;
    const existing = this.steps.get(seq);
    if (existing) {
      if (existing.name !== SLEEP_STEP_NAME) throw new NondeterministicReplayError(seq, existing.name, 'sleep()');
      const marker = isRecord(existing.result) ? (existing.result.__dm as string | undefined) : undefined;
      if (marker !== 'sleep') throw new NondeterministicReplayError(seq, existing.name, 'sleep()');
      const wakeAt = new Date((existing.result as Record<string, unknown>).wakeAt as string);
      if (Date.now() >= wakeAt.getTime()) return; // 睡眠已到期，穿透
      throw new SuspendExecution('sleeping', wakeAt, null, `睡眠至 ${wakeAt.toISOString()}`);
    }
    const duration = Math.max(0, ms);
    const wakeAt = new Date(Date.now() + duration);
    const markerRow = { __dm: 'sleep', wakeAt: wakeAt.toISOString() };
    await this.engine.writeInternalMarker(this.runId, this.tenantId, seq, SLEEP_STEP_NAME, markerRow);
    this.steps.set(seq, this.engine.synthesizeStepRow(seq, SLEEP_STEP_NAME, 'completed', markerRow, null, 1));
    throw new SuspendExecution('sleeping', wakeAt, null, `睡眠 ${duration}ms，至 ${wakeAt.toISOString()} 唤醒`);
  }

  async waitSignal<T = unknown>(name: string, opts?: WaitSignalOptions): Promise<T> {
    validateName('信号名', name);
    if (this.insideStep) throw new NestedStepError(this.insideStep, `waitSignal(${name})`);
    this.checkpoint();
    const seq = ++this.seqCounter;
    const existing = this.steps.get(seq);
    let timeoutAt: Date | null = null;
    let timeoutMs: number | null = null;
    if (existing) {
      if (existing.name !== WAIT_STEP_NAME) throw new NondeterministicReplayError(seq, existing.name, `waitSignal(${name})`);
      const marker = isRecord(existing.result) ? existing.result : {};
      if (marker.__dm === 'resolved') {
        return ('payload' in marker ? marker.payload : undefined) as T;
      }
      if (marker.__dm !== 'wait') throw new NondeterministicReplayError(seq, existing.name, `waitSignal(${name})`);
      timeoutAt = marker.timeoutAt ? new Date(marker.timeoutAt as string) : null;
      timeoutMs = typeof marker.timeoutMs === 'number' ? marker.timeoutMs : null;
    } else {
      timeoutMs = opts?.timeoutMs ?? null;
    }

    // 信箱检查必须每次新鲜查询（信号随时可能到达）。
    const signal = await this.engine.consumeSignal(this, seq, name);
    if (signal.consumed) {
      this.signalNames.delete(name);
      return signal.payload as T;
    }

    // 无信号：超时判定优先于再次挂起（超时时刻持久化在标记中，重放确定）。
    if (timeoutAt && Date.now() >= timeoutAt.getTime()) {
      throw new WaitSignalTimeoutError(name, timeoutMs ?? 0);
    }
    if (!existing) {
      const now = Date.now();
      timeoutAt = timeoutMs !== null ? new Date(now + Math.max(0, timeoutMs)) : null;
      const markerRow = {
        __dm: 'wait',
        signal: name,
        timeoutAt: timeoutAt ? timeoutAt.toISOString() : null,
        timeoutMs,
      };
      await this.engine.writeInternalMarker(this.runId, this.tenantId, seq, WAIT_STEP_NAME, markerRow);
      this.steps.set(seq, this.engine.synthesizeStepRow(seq, WAIT_STEP_NAME, 'completed', markerRow, null, 1));
    }
    const wakeAt = timeoutAt ?? FAR_FUTURE;
    throw new SuspendExecution(
      'waiting',
      wakeAt,
      name,
      `等待信号「${name}」${timeoutAt ? `，超时时刻 ${timeoutAt.toISOString()}` : '（无限期）'}`,
    );
  }
}

/**
 * 嵌入式持久化工作流引擎。
 * 典型用法：server 进程内 `new DurableEngine({ pool })` → `register(...)` → `start()`。
 */
export class DurableEngine {
  private readonly pool: Pool;
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly concurrency: number;
  private readonly heartbeatMs: number;
  private readonly staleMs: number;
  /** 步骤默认超时（PassContext 读取——步骤未显式指定时的僵尸防护闸）。 */
  readonly defaultStepTimeoutMs: number;
  private readonly schemaPrefix: string;
  private readonly workflows = new Map<string, WorkflowDefinition<never, never>>();
  private readonly listeners: DurableEventListener[] = [];
  private readonly active = new Map<string, PassController>();
  private readonly cancelledInProcess = new Set<string>();
  private readonly runWorkflowNames = new Map<string, string>();
  private readonly runTenants = new Map<string, string>();
  private pollTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(options: DurableEngineOptions) {
    this.pool = options.pool;
    this.workerId = options.workerId ?? `worker-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    this.heartbeatMs = options.heartbeatMs ?? 2000;
    this.staleMs = options.staleMs ?? 30_000;
    this.defaultStepTimeoutMs = options.defaultStepTimeoutMs ?? 15 * 60_000;
    if (options.schema !== undefined) {
      if (!IDENT_RE.test(options.schema)) {
        throw new DurableError('INVALID_SCHEMA', `schema 名「${options.schema}」非法：必须是合法 SQL 标识符`);
      }
      this.schemaPrefix = `"${options.schema}".`;
    } else {
      this.schemaPrefix = '';
    }
  }

  private t(table: 'durable_runs' | 'durable_steps' | 'durable_signals'): string {
    return `${this.schemaPrefix}${table}`;
  }

  /** security definer 函数名（与表同 schema 限定）。 */
  private fn(name: 'durable_claim_due_runs' | 'durable_run_lookup' | 'durable_signal_insert' | 'durable_prune_terminal_runs'): string {
    return `${this.schemaPrefix}${name}`;
  }

  /**
   * 租户事务：BEGIN → set_config('app.tenant_id', tenantId, true)（仅当前事务生效）
   * → 执行工作 → COMMIT；异常回滚并抛出。与 repository 的 tenantTx 同一模式：
   * 显式租户上下文使 RLS 放行本租户行，同时构成双层隔离的兜底一层。
   */
  private async inTenant<T>(tenantId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 连接已坏，释放即可
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /** 单语句租户查询便捷封装（内部自成一个租户事务）。 */
  private async tenantQuery<R extends QueryResultRow>(tenantId: string, sql: string, params: unknown[]): Promise<QueryResult<R>> {
    return this.inTenant(tenantId, async (client) => client.query<R>(sql, params));
  }

  /** 按 runId 跨租户定位（security definer 函数，只返回 tenant/status/workflow 三列）。 */
  private async lookupRun(runId: string): Promise<{ tenantId: string; status: RunStatus; workflow: string } | null> {
    const result = await this.pool.query<{ tenant_id: string; status: RunStatus; workflow: string }>(
      `SELECT tenant_id, status, workflow FROM ${this.fn('durable_run_lookup')}($1)`,
      [runId],
    );
    const row = result.rows[0];
    return row ? { tenantId: row.tenant_id, status: row.status, workflow: row.workflow } : null;
  }

  /** 注册工作流定义；重名注册直接抛错。 */
  register<I, O>(definition: WorkflowDefinition<I, O>): void {
    if (this.workflows.has(definition.name)) {
      throw new DurableError('WORKFLOW_DUPLICATE', `工作流「${definition.name}」已注册，不能重复注册`);
    }
    this.workflows.set(definition.name, definition as unknown as WorkflowDefinition<never, never>);
  }

  /** 订阅运行状态变迁事件（供 SSE 推送/审计）。 */
  onEvent(listener: DurableEventListener): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  /** 内部：广播事件，监听者异常不影响引擎。 */
  emitEvent(event: Omit<DurableEvent, 'at'>): void {
    const full: DurableEvent = { ...event, at: new Date().toISOString() };
    for (const listener of this.listeners) {
      try {
        listener(full);
      } catch {
        // 监听者异常不扩散
      }
    }
  }

  workflowOf(runId: string): string {
    return this.runWorkflowNames.get(runId) ?? '';
  }

  isCancelledInProcess(runId: string): boolean {
    return this.cancelledInProcess.has(runId);
  }

  /**
   * 启动工作流。入参先经 zod 校验（持久化校验后的值）。
   * 同 tenant + workflow + idempotencyKey 重复调用返回已有运行，不重复执行。
   */
  async startWorkflow<I>(name: string, input: I, opts: { tenantId: string; idempotencyKey?: string }): Promise<StartRunResult> {
    const definition = this.workflows.get(name);
    if (!definition) throw new WorkflowNotRegisteredError(name);
    if (!opts.tenantId) throw new DurableError('TENANT_REQUIRED', '启动工作流必须提供 tenantId');
    let parsed: unknown;
    try {
      parsed = (definition.inputSchema as { parse(input: unknown): unknown }).parse(input);
    } catch (err) {
      if (err instanceof Error && 'issues' in err && Array.isArray((err as { issues?: unknown }).issues)) {
        const detail = (err as { issues: { path: (string | number)[]; message: string }[] }).issues
          .map((issue) => `${issue.path.join('.') || '(根)'}: ${issue.message}`)
          .join('；');
        throw new WorkflowInputError(name, detail);
      }
      throw new WorkflowInputError(name, errorMessage(err));
    }
    // input 列为 NOT NULL jsonb：手动序列化 + 显式 cast，避免 pg 把 JS null/undefined 译为 SQL NULL 触发约束违规。
    // tenantId 由调用方显式给出，幂等写入与冲突回读在同一租户事务内完成（RLS 兼容）。
    const outcome = await this.inTenant(opts.tenantId, async (client) => {
      const inserted = await client.query<{ id: string; status: RunStatus }>(
        `INSERT INTO ${this.t('durable_runs')} (tenant_id, workflow, input, status, idempotency_key, wake_at)
         VALUES ($1, $2, $3::jsonb, 'queued', $4, now())
         ON CONFLICT (tenant_id, workflow, idempotency_key) DO NOTHING
         RETURNING id, status`,
        [opts.tenantId, name, JSON.stringify(parsed ?? null), opts.idempotencyKey ?? null],
      );
      const row = inserted.rows[0];
      if (row) return { hit: row, inserted: true };
      const existing = await client.query<{ id: string; status: RunStatus }>(
        `SELECT id, status FROM ${this.t('durable_runs')}
         WHERE tenant_id = $1 AND workflow = $2 AND idempotency_key = $3
         ORDER BY created_at ASC LIMIT 1`,
        [opts.tenantId, name, opts.idempotencyKey ?? null],
      );
      return { hit: existing.rows[0], inserted: false };
    });
    const hit = outcome.hit;
    if (!hit) {
      // 理论上不可达（唯一约束命中但查不到行），兜底报错。
      throw new DurableError('IDEMPOTENCY_LOOKUP_FAILED', `工作流「${name}」幂等键冲突但未能找到已有运行`);
    }
    if (outcome.inserted) {
      this.emitEvent({
        type: 'run.queued',
        runId: hit.id,
        workflow: name,
        tenantId: opts.tenantId,
        status: 'queued',
        detail: `工作流「${name}」已入队`,
      });
    }
    return { runId: hit.id, status: hit.status, alreadyExisted: !outcome.inserted };
  }

  /** 重试失败的运行。保留已完成步骤，只重置失败检查点和当轮错误。 */
  async retryFailedRun(runId: string, tenantId: string): Promise<RunStatus> {
    const run = await this.inTenant(tenantId, async (client) => {
      const queued = await client.query<{ workflow: string; status: RunStatus }>(
        `UPDATE ${this.t('durable_runs')}
         SET status = 'queued', error = NULL, error_kind = NULL, output = NULL, wake_at = now(), updated_at = now()
         WHERE id = $1 AND tenant_id = $2 AND status = 'failed' RETURNING workflow, status`,
        [runId, tenantId],
      );
      if (queued.rows[0]) {
        await client.query(`DELETE FROM ${this.t('durable_steps')} WHERE run_id = $1 AND tenant_id = $2 AND status = 'failed'`, [
          runId,
          tenantId,
        ]);
        return { ...queued.rows[0], restarted: true };
      }
      const existing = await client.query<{ workflow: string; status: RunStatus }>(
        `SELECT workflow, status FROM ${this.t('durable_runs')} WHERE id = $1 AND tenant_id = $2`,
        [runId, tenantId],
      );
      if (!existing.rows[0]) throw new RunNotFoundError(runId);
      return { ...existing.rows[0], restarted: false };
    });
    if (run.restarted) {
      this.emitEvent({ type: 'run.queued', runId, workflow: run.workflow, tenantId, status: 'queued', detail: '从失败步骤恢复工作流' });
    }
    return run.status;
  }

  /**
   * 投递信号：写入持久化信箱；若运行正处于 waiting 则立即唤醒。
   * 运行不存在/已终态抛中文错误。
   */
  async signalRun(runId: string, name: string, payload?: unknown): Promise<void> {
    validateName('信号名', name);
    // 一步走 security definer 函数：校验存在且非终态 → 写信箱 → waiting 则唤醒（原子）。
    // 跨租户定位能力由函数承载；调用方持有 runId 即可，无需租户上下文。
    const result = await this.pool.query<{ outcome: string; tenant_id: string | null; status: RunStatus | null }>(
      `SELECT outcome, tenant_id, status FROM ${this.fn('durable_signal_insert')}($1,$2,$3::jsonb)`,
      [runId, name, payload === undefined ? null : JSON.stringify(payload)],
    );
    const row = result.rows[0];
    if (!row || row.outcome === 'not_found') throw new RunNotFoundError(runId);
    if (row.outcome === 'terminal') throw new RunTerminatedError(runId, row.status as RunStatus);
  }

  /**
   * 取消运行。挂起中的运行立即终止；正在执行的运行在下一个步骤边界协作式停止
   * （已执行的步骤副作用无法回滚，符合 at-least-once 语义）。幂等。
   */
  async cancelRun(runId: string): Promise<CancelRunResult> {
    // 先经 security definer 函数跨租户定位（只取 tenant/status/workflow），
    // 再在定位出的租户事务内执行状态机更新（RLS 保护）。
    const located = await this.lookupRun(runId);
    if (!located) throw new RunNotFoundError(runId);
    if (TERMINAL_STATUSES.includes(located.status)) {
      return { runId, status: located.status, alreadyTerminal: true };
    }
    const result = await this.tenantQuery<{ status: RunStatus }>(
      located.tenantId,
      `UPDATE ${this.t('durable_runs')} SET status = 'cancelled', worker_id = NULL, updated_at = now()
       WHERE id = $1 AND status = ANY($2::text[])
       RETURNING status`,
      [runId, ACTIVE_STATUSES],
    );
    const row = result.rows[0];
    if (!row) {
      // 竞态：定位与更新之间运行已转入终态（或异常删除）——租户内重读一次确认。
      const existing = await this.tenantQuery<{ status: RunStatus }>(
        located.tenantId,
        `SELECT status FROM ${this.t('durable_runs')} WHERE id = $1`,
        [runId],
      );
      const found = existing.rows[0];
      if (!found) throw new RunNotFoundError(runId);
      return { runId, status: found.status, alreadyTerminal: true };
    }
    this.cancelledInProcess.add(runId);
    this.emitEvent({
      type: 'run.cancelled',
      runId,
      workflow: located.workflow,
      tenantId: located.tenantId,
      status: 'cancelled',
      detail: '运行已取消',
    });
    return { runId, status: 'cancelled', alreadyTerminal: false };
  }

  /** 租户任务清单投影：按创建时间倒序，不含载荷。供中央任务列表。 */
  async listRuns(tenantId: string, opts: { limit?: number; activeOnly?: boolean } = {}): Promise<RunSummary[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    return this.inTenant(tenantId, async (client) => {
      const result = await client.query<RunRow>(
        `SELECT * FROM ${this.t('durable_runs')} WHERE tenant_id = $1 AND ($3::boolean=false OR status IN ('queued','running','sleeping','waiting')) ORDER BY created_at DESC LIMIT $2`,
        [tenantId, opts.activeOnly ? null : limit, !!opts.activeOnly],
      );
      return result.rows.map((run) => ({
        runId: run.id,
        workflow: run.workflow,
        tenantId: run.tenant_id,
        status: run.status,
        error: run.error,
        errorKind: run.error_kind ?? null,
        stepSeq: run.step_seq,
        wakeAt: TERMINAL_STATUSES.includes(run.status) ? null : new Date(run.wake_at).toISOString(),
        createdAt: new Date(run.created_at).toISOString(),
        updatedAt: new Date(run.updated_at).toISOString(),
      }));
    });
  }

  /** 查询运行快照：状态、最近步骤位置、已完成步骤列表、中文错误。 */
  async queryRun(runId: string): Promise<RunSnapshot> {
    // 跨租户定位（security definer，仅三列）后，在定位出的租户事务内读完整行与步骤。
    const located = await this.lookupRun(runId);
    if (!located) throw new RunNotFoundError(runId);
    return this.inTenant(located.tenantId, async (client) => {
      const runResult = await client.query<RunRow>(`SELECT * FROM ${this.t('durable_runs')} WHERE id = $1`, [runId]);
      const run = runResult.rows[0];
      if (!run) throw new RunNotFoundError(runId);
      const stepsResult = await client.query<StepRow>(
        `SELECT seq, name, status, result, error, attempts, started_at, finished_at
         FROM ${this.t('durable_steps')} WHERE run_id = $1 ORDER BY seq ASC`,
        [runId],
      );
      const steps: RunStepInfo[] = stepsResult.rows.map((row) => ({
        seq: row.seq,
        name: row.name,
        status: row.status,
        attempts: row.attempts,
        error: row.error,
        internal: row.name.startsWith(INTERNAL_PREFIX),
        startedAt: new Date(row.started_at).toISOString(),
        finishedAt: new Date(row.finished_at).toISOString(),
      }));
      const last = steps.length > 0 ? steps[steps.length - 1] : undefined;
      return {
        runId: run.id,
        workflow: run.workflow,
        tenantId: run.tenant_id,
        status: run.status,
        input: run.input,
        output: decodeSpecial(run.output) ?? null,
        error: run.error,
        errorKind: run.error_kind ?? null,
        currentStep: last ? last.name : null,
        completedSteps: steps.filter((s) => !s.internal && s.status === 'completed').map((s) => s.name),
        steps,
        stepSeq: run.step_seq,
        wakeAt: TERMINAL_STATUSES.includes(run.status) ? null : new Date(run.wake_at).toISOString(),
        workerId: run.worker_id,
        createdAt: new Date(run.created_at).toISOString(),
        updatedAt: new Date(run.updated_at).toISOString(),
      };
    });
  }

  /** 读取最近一个同名业务检查点（供等待人工输入的任务回放）。 */
  async readCheckpoint(runId: string, name: string): Promise<unknown> {
    validateName('检查点', name);
    const located = await this.lookupRun(runId);
    if (!located) throw new RunNotFoundError(runId);
    return this.inTenant(located.tenantId, async (client) => {
      const result = await client.query<{ result: unknown }>(
        `SELECT result FROM ${this.t('durable_steps')} WHERE run_id=$1 AND name=$2 AND status='completed' ORDER BY seq DESC LIMIT 1`,
        [runId, name],
      );
      return unwrapValue(result.rows[0]?.result);
    });
  }

  /** 清理 days 天前进入终态的运行（步骤/信号随外键级联删除）。返回删除行数。 */
  async pruneCompletedRuns(days: number): Promise<number> {
    if (!Number.isFinite(days) || days < 0) {
      throw new DurableError('INVALID_ARGUMENT', `清理天数必须是非负有限数字，收到：${days}`);
    }
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
    // 跨租户维护路径，走 security definer 函数。
    const result = await this.pool.query<{ deleted: number }>(`SELECT ${this.fn('durable_prune_terminal_runs')}($1) AS deleted`, [cutoff]);
    return Number(result.rows[0]?.deleted ?? 0);
  }

  /**
   * 崩溃恢复：把被占用但长时间未心跳刷新的活动运行重置为可领取状态。
   * start() 时自动调用一次；也可手动调用。
   *
   * 实现说明：僵死回收已并入 security definer 函数 durable_claim_due_runs——
   * 每次领取调用都会无差别回收 updated_at 超过 staleMs 的活动占用行
   * （存活 worker 的行由持续心跳保持新鲜不会触达阈值；崩溃/僵死 worker 的行
   * 心跳随进程停止而超时）。本方法以 limit=0 主动触发一次回收扫描，
   * 保证启动即接管而不用等首个轮询周期；回收行数不再单独统计，返回值仅为兼容保留。
   *
   * 限制：依赖执行中心跳（默认 2s 一次）维持 updated_at 新鲜；
   * 单步骤执行时间超过 staleMs 且心跳丢失的极端场景可能误恢复（at-least-once 语义内容忍）。
   */
  async recoverInterruptedRuns(): Promise<number> {
    await this.claimDueRuns(0);
    return 0;
  }

  /** 启动 worker：崩溃恢复 + 轮询领取循环 + 心跳。幂等。 */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.recoverInterruptedRuns();
    this.heartbeatTimer = setInterval(() => {
      void this.beat().catch(() => undefined);
    }, this.heartbeatMs);
    void this.tick();
  }

  /**
   * 优雅停止：停止领取新任务，等待在执行通行证完成（默认最多 10s）；
   * 超时后放弃剩余通行证——其运行行保持被占用状态，等待崩溃恢复接管。
   */
  async stop(opts?: { timeoutMs?: number }): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const deadline = Date.now() + (opts?.timeoutMs ?? 10_000);
    while (this.active.size > 0 && Date.now() < deadline) {
      await delay(50);
    }
    if (this.active.size > 0) {
      for (const controller of this.active.values()) controller.aborted = true;
      // 放弃的通行证不再跟踪：其运行行保持被占用状态，由崩溃恢复（stale 判定）接管。
      this.active.clear();
    }
  }

  private async beat(): Promise<void> {
    if (this.active.size === 0) return;
    // 心跳只覆盖本进程 active 通行证正在执行的行，按租户分组在各自租户事务内刷新
    // （受限角色/RLS 兼容）。关键不变量：被放弃（abandoned）的行不在 active 中、
    // 不再被刷新，updated_at 超时后由领取函数的僵死回收接管——因此回收不区分
    // 行属哪个 worker，也不会误收存活 worker 的行。
    const byTenant = new Map<string, string[]>();
    for (const runId of this.active.keys()) {
      const tenantId = this.runTenants.get(runId);
      if (!tenantId) continue;
      const list = byTenant.get(tenantId) ?? [];
      list.push(runId);
      byTenant.set(tenantId, list);
    }
    for (const [tenantId, runIds] of byTenant) {
      try {
        await this.tenantQuery(
          tenantId,
          `UPDATE ${this.t('durable_runs')} SET updated_at = now()
           WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND worker_id = $3 AND status = 'running'`,
          [tenantId, runIds, this.workerId],
        );
      } catch (err) {
        console.error(`[durable] worker 心跳失败：${errorMessage(err)}`);
      }
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    try {
      const available = this.concurrency - this.active.size;
      if (available > 0) {
        const rows = await this.claimDueRuns(available);
        for (const row of rows) {
          // 自领取防护：心跳抖动/事件循环 stall 期间本进程的执行行可能被僵死回收
          // 并再次发给本 worker——绝不在同进程并发重放同一运行（controller 覆盖
          // 会级联丢失原通行证的心跳与中止追踪）。原通行证仍在执行，跳过此次领取；
          // 行已被回收释放，其他 worker 可正常接管（at-least-once 跨进程语义不变）。
          if (this.active.has(row.id)) {
            console.error(`[durable] 运行 ${row.id} 在本进程仍在执行却被重新发派——已跳过自领取，请排查心跳链`);
            continue;
          }
          const controller: PassController = { aborted: false };
          this.active.set(row.id, controller);
          this.runWorkflowNames.set(row.id, row.workflow);
          this.runTenants.set(row.id, row.tenant_id);
          void this.executeRun(row, controller)
            .catch((err) => {
              console.error(`[durable] 运行 ${row.id} 执行通行证异常：${errorMessage(err)}`);
            })
            .finally(() => {
              this.active.delete(row.id);
              this.runWorkflowNames.delete(row.id);
              this.runTenants.delete(row.id);
            });
        }
      }
    } catch (err) {
      console.error(`[durable] worker 轮询失败：${errorMessage(err)}`);
    }
    if (!this.stopped) {
      this.pollTimer = setTimeout(() => {
        void this.tick();
      }, this.pollIntervalMs);
    }
  }

  /**
   * 领取到期运行：走 security definer 函数 durable_claim_due_runs
   * （单次调用内先无差别回收僵死占用行，再 FOR UPDATE SKIP LOCKED 领取）。
   * 心跳不失效的存活 worker 行永远不触达回收阈值。
   */
  private async claimDueRuns(limit: number): Promise<RunRow[]> {
    // 在同一条语句的事务内声明能力，连接归还池后不沿用。函数参数依赖 CTE，确保先登记再领取。
    const result = await this.pool.query<RunRow>(
      `WITH worker AS MATERIALIZED (
      SELECT $1::text AS id, set_config('app.durable_workflows',$4,true) AS registered
    ) SELECT * FROM ${this.fn('durable_claim_due_runs')}((SELECT id FROM worker),$2,$3)`,
      [this.workerId, limit, this.staleMs, JSON.stringify([...this.workflows.keys()])],
    );
    return result.rows;
  }

  /** 执行一个运行；可能因信号竞争连续重放多个通行证。 */
  private async executeRun(row: RunRow, controller: PassController): Promise<void> {
    try {
      for (;;) {
        if (controller.aborted) return;
        const outcome = await this.runPassOnce(row, controller);
        if (outcome !== 'redo') return;
      }
    } catch (err) {
      console.error(`[durable] 运行 ${row.id} 执行失败：${errorMessage(err)}`);
    }
  }

  /**
   * 单个执行通行证：从头重放工作流函数。
   * 返回 'redo' 表示挂起落库时发现唤醒竞争（信号先到），需要立即重放。
   */
  private async runPassOnce(row: RunRow, controller: PassController): Promise<'done' | 'redo'> {
    const definition = this.workflows.get(row.workflow);
    if (!definition) {
      await this.failRun(row, `工作流「${row.workflow}」未在本 worker 注册，无法执行`);
      return 'done';
    }
    // 宣称执行中（崩溃恢复的竞争兜底：ownership 不匹配则放弃本通行证）。
    // 通行证内的全部读写都在该运行所属租户的事务内进行（RLS 兼容）。
    const claim = await this.tenantQuery(
      row.tenant_id,
      `UPDATE ${this.t('durable_runs')} SET status = 'running', updated_at = now()
       WHERE id = $1 AND worker_id = $2`,
      [row.id, this.workerId],
    );
    if ((claim.rowCount ?? 0) === 0) return 'done';

    this.emitEvent({
      type: 'run.running',
      runId: row.id,
      workflow: row.workflow,
      tenantId: row.tenant_id,
      status: 'running',
      detail: `工作流「${row.workflow}」开始执行`,
    });

    const ctx = new PassContext(this, controller, row);
    await this.loadPassState(ctx);

    try {
      const runFn = definition.run as unknown as (c: WorkflowContext, i: unknown) => Promise<unknown>;
      const output = await runFn(ctx, row.input);
      if (controller.aborted) return 'done';
      const finalized = await this.tenantQuery(
        row.tenant_id,
        `UPDATE ${this.t('durable_runs')}
         SET status = 'completed', output = $2::jsonb, error = NULL, worker_id = NULL, step_seq = $3, updated_at = now()
         WHERE id = $1 AND status = ANY($4::text[])`,
        [row.id, output === undefined ? null : JSON.stringify(encodeSpecial(output)), ctx.seqCounter, ACTIVE_STATUSES],
      );
      if ((finalized.rowCount ?? 0) > 0) {
        this.emitEvent({
          type: 'run.completed',
          runId: row.id,
          workflow: row.workflow,
          tenantId: row.tenant_id,
          status: 'completed',
          detail: `工作流「${row.workflow}」执行完成`,
        });
      }
      return 'done';
    } catch (err) {
      if (err instanceof SuspendExecution) {
        if (controller.aborted) return 'done';
        return await this.commitSuspension(row, ctx, err);
      }
      if (err instanceof RunCancelledControl || err instanceof PassAbortedControl) {
        return 'done'; // 取消/放弃已由触发方落库或放弃落库
      }
      if (controller.aborted) return 'done';
      // 业务错误（4xx 应用错误与引擎中文错误）的消息本身是用户可读中文，直接作为运行失败原因；
      // 未知异常才包一层工作流名前缀（与 MemoryWorkflowRunner 的原始消息行为对齐）。
      const message =
        err instanceof StepRetriesExhaustedError ||
        err instanceof WaitSignalTimeoutError ||
        err instanceof DurableError ||
        isPermanentBusinessError(err)
          ? errorMessage(err)
          : `工作流「${row.workflow}」执行失败：${errorMessage(err)}`;
      // 分类知识在此刻存在（isPermanentBusinessError 刚判定过重试策略）——必须随失败落库，
      // 否则投影层只能拿 message 字符串靠文案签名猜测（签名漂移即整族误标系统故障）。
      await this.failRun(row, message, ctx.seqCounter, isPermanentBusinessError(err) ? 'business' : 'system');
      return 'done';
    }
  }

  /** 挂起落库；waiting 场景带信箱复查防止唤醒竞争丢失信号。 */
  private async commitSuspension(row: RunRow, ctx: PassContext, suspension: SuspendExecution): Promise<'done' | 'redo'> {
    const params: unknown[] = [row.id, suspension.status, suspension.wakeAt, ctx.seqCounter, ACTIVE_STATUSES];
    let sql = `UPDATE ${this.t('durable_runs')}
       SET status = $2, wake_at = $3, worker_id = NULL, step_seq = $4, updated_at = now()
       WHERE id = $1 AND status = ANY($5::text[])`;
    if (suspension.status === 'waiting' && suspension.waitingSignal) {
      params.push(suspension.waitingSignal);
      sql += ` AND NOT EXISTS (
         SELECT 1 FROM ${this.t('durable_signals')}
         WHERE run_id = $1 AND name = $6 AND NOT consumed
       )`;
    }
    const result = await this.tenantQuery(row.tenant_id, sql, params);
    if ((result.rowCount ?? 0) === 0) {
      // 行级条件未命中：要么被外部取消（终态），要么信号在挂起落库前抢先到达。
      const fresh = await this.tenantQuery<{ status: RunStatus }>(
        row.tenant_id,
        `SELECT status FROM ${this.t('durable_runs')} WHERE id = $1`,
        [row.id],
      );
      const status = fresh.rows[0]?.status;
      if (status && ACTIVE_STATUSES.includes(status)) return 'redo';
      return 'done';
    }
    this.emitEvent({
      type: suspension.status === 'waiting' ? 'run.waiting' : 'run.sleeping',
      runId: row.id,
      workflow: row.workflow,
      tenantId: row.tenant_id,
      status: suspension.status,
      detail: `${suspension.reason}；唤醒时刻 ${suspension.wakeAt.toISOString()}`,
    });
    return 'done';
  }

  private async failRun(row: RunRow, message: string, stepSeq?: number, errorKind: 'business' | 'system' = 'system'): Promise<void> {
    const result = await this.tenantQuery(
      row.tenant_id,
      `UPDATE ${this.t('durable_runs')}
       SET status = 'failed', error = $2, error_kind = $5, worker_id = NULL, step_seq = COALESCE($3, step_seq), updated_at = now()
       WHERE id = $1 AND status = ANY($4::text[])`,
      [row.id, message, stepSeq ?? null, ACTIVE_STATUSES, errorKind],
    );
    if ((result.rowCount ?? 0) > 0) {
      this.emitEvent({
        type: 'run.failed',
        runId: row.id,
        workflow: row.workflow,
        tenantId: row.tenant_id,
        status: 'failed',
        detail: message,
      });
    }
  }

  /** 加载通行证状态：步骤检查点快照 + 未消费信号名快照（同一租户事务内读取）。 */
  private async loadPassState(ctx: PassContext): Promise<void> {
    await this.inTenant(ctx.tenantId, async (client) => {
      const steps = await client.query<StepRow>(
        `SELECT seq, name, status, result, error, attempts, started_at, finished_at
         FROM ${this.t('durable_steps')} WHERE run_id = $1 ORDER BY seq ASC`,
        [ctx.runId],
      );
      for (const row of steps.rows) ctx.steps.set(row.seq, row);
      const signals = await client.query<{ name: string }>(
        `SELECT DISTINCT name FROM ${this.t('durable_signals')} WHERE run_id = $1 AND NOT consumed`,
        [ctx.runId],
      );
      for (const row of signals.rows) ctx.signalNames.add(row.name);
      return null;
    });
  }

  // ------------------------------------------------------------------------
  // 以下为 PassContext 使用的内部写库方法。
  // 唯一约束冲突（23505）只可能出现在崩溃后双写边缘场景，按既成事实吞掉——
  // 检查点内容等价，先写入者获胜，符合 at-least-once 语义。
  // ------------------------------------------------------------------------

  synthesizeStepRow(
    seq: number,
    name: string,
    status: 'completed' | 'failed',
    result: unknown,
    error: string | null,
    attempts: number,
  ): StepRow {
    const now = new Date();
    return { seq, name, status, result, error, attempts, started_at: now, finished_at: now };
  }

  async writeStepSuccess(
    runId: string,
    tenantId: string,
    seq: number,
    name: string,
    envelope: Record<string, unknown>,
    attempt: number,
    isUpdate: boolean,
  ): Promise<void> {
    try {
      if (isUpdate) {
        await this.tenantQuery(
          tenantId,
          `UPDATE ${this.t('durable_steps')}
           SET status = 'completed', result = $3, error = NULL, attempts = $4, finished_at = now()
           WHERE run_id = $1 AND seq = $2`,
          [runId, seq, envelope, attempt],
        );
      } else {
        await this.tenantQuery(
          tenantId,
          `INSERT INTO ${this.t('durable_steps')} (tenant_id, run_id, seq, name, status, result, attempts)
           VALUES ($1, $2, $3, $4, 'completed', $5, $6)`,
          [tenantId, runId, seq, name, envelope, attempt],
        );
      }
    } catch (err) {
      if (!this.isUniqueViolation(err)) throw err;
    }
  }

  async writeStepFailure(
    runId: string,
    tenantId: string,
    seq: number,
    name: string,
    attempt: number,
    message: string,
    isUpdate: boolean,
  ): Promise<void> {
    try {
      if (isUpdate) {
        await this.tenantQuery(
          tenantId,
          `UPDATE ${this.t('durable_steps')}
           SET status = 'failed', error = $3, attempts = $4, finished_at = now()
           WHERE run_id = $1 AND seq = $2`,
          [runId, seq, message, attempt],
        );
      } else {
        await this.tenantQuery(
          tenantId,
          `INSERT INTO ${this.t('durable_steps')} (tenant_id, run_id, seq, name, status, error, attempts)
           VALUES ($1, $2, $3, $4, 'failed', $5, $6)`,
          [tenantId, runId, seq, name, message, attempt],
        );
      }
    } catch (err) {
      if (!this.isUniqueViolation(err)) throw err;
    }
  }

  async writeInternalMarker(runId: string, tenantId: string, seq: number, name: string, marker: Record<string, unknown>): Promise<void> {
    try {
      await this.tenantQuery(
        tenantId,
        `INSERT INTO ${this.t('durable_steps')} (tenant_id, run_id, seq, name, status, result, attempts)
         VALUES ($1, $2, $3, $4, 'completed', $5, 1)`,
        [tenantId, runId, seq, name, marker],
      );
    } catch (err) {
      if (!this.isUniqueViolation(err)) throw err;
    }
  }

  /**
   * 消费信箱中最早的未消费信号并把 waitSignal 检查点落库为已解决（同事务）。
   * 返回 consumed=false 表示信箱为空。
   */
  async consumeSignal(ctx: PassContext, seq: number, name: string): Promise<{ consumed: boolean; payload?: unknown }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // 租户上下文（RLS 兼容）：该运行所属租户在领取时已确定。
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.tenantId]);
      const picked = await client.query<{ id: string; payload: unknown }>(
        `UPDATE ${this.t('durable_signals')} SET consumed = true
         WHERE id = (
           SELECT id FROM ${this.t('durable_signals')}
           WHERE run_id = $1 AND name = $2 AND NOT consumed
           ORDER BY created_at ASC, id ASC
           LIMIT 1
         ) AND NOT consumed
         RETURNING id, payload`,
        [ctx.runId, name],
      );
      const signal = picked.rows[0];
      if (!signal) {
        await client.query('ROLLBACK');
        return { consumed: false };
      }
      const envelope: Record<string, unknown> = { __dm: 'resolved', signal: name };
      if (signal.payload !== null && signal.payload !== undefined) envelope.payload = signal.payload;
      const updated = await client.query(
        `UPDATE ${this.t('durable_steps')} SET result = $3, finished_at = now() WHERE run_id = $1 AND seq = $2`,
        [ctx.runId, seq, envelope],
      );
      if ((updated.rowCount ?? 0) === 0) {
        await client.query(
          `INSERT INTO ${this.t('durable_steps')} (tenant_id, run_id, seq, name, status, result, attempts)
           VALUES ($1, $2, $3, $4, 'completed', $5, 1)
           ON CONFLICT (run_id, seq) DO NOTHING`,
          [ctx.tenantId, ctx.runId, seq, WAIT_STEP_NAME, envelope],
        );
      }
      await client.query('COMMIT');
      const cached = ctx.steps.get(seq);
      if (cached) cached.result = envelope;
      return { consumed: true, payload: signal.payload === null ? undefined : signal.payload };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 连接已坏，释放即可
      }
      throw err;
    } finally {
      client.release();
    }
  }

  private isUniqueViolation(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
  }
}
