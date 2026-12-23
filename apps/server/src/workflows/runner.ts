/**
 * 工作流运行抽象。
 *
 * 生产默认由 @firefly/durable 的 DurableEngine 承载；测试环境不连数据库，
 * 使用 MemoryWorkflowRunner 以同一批工作流定义做内存执行。server 工具层只依赖本接口。
 */
import { randomUUID } from 'node:crypto';
import { durableValueRoundTrip } from '@firefly/durable';
import type { DurableEngine } from '@firefly/durable';
import type { WorkflowDefinition, WorkflowContext } from '@firefly/durable';

export type WorkflowRunStatus = 'queued' | 'running' | 'sleeping' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export type WorkflowProgressEvent = {
  type: string;
  runId: string;
  workflow: string;
  tenantId: string;
  status: WorkflowRunStatus;
  step?: string;
  detail?: string;
  at: string;
};
/** 任务分解单步投影（BE-09 深化）：durable 引擎原生透出，memory 执行器由完成序列合成。 */
export type WorkflowRunStep = {
  seq: number;
  name: string;
  status: 'completed' | 'failed' | 'running' | 'pending';
  attempts: number;
  error: string | null;
  internal?: boolean;
};

export type WorkflowRunSnapshot = {
  runId: string;
  workflow: string;
  tenantId: string;
  status: WorkflowRunStatus;
  input: unknown;
  output: unknown | null;
  error: string | null;
  errorKind?: 'business' | 'system' | null;
  currentStep: string | null;
  completedSteps: string[];
  steps?: WorkflowRunStep[];
  createdAt: string;
  updatedAt: string;
};

/** 中央任务清单投影行（BE-09）：无载荷，跨引擎一致形状。 */
export type WorkflowRunSummary = {
  runId: string;
  workflow: string;
  tenantId: string;
  status: WorkflowRunStatus;
  error: string | null;
  /** 失败分类（business=业务护栏正确拦截）；null/undefined=存量行或未失败——投影层回落文案签名兼容。 */
  errorKind?: 'business' | 'system' | null;
  stepSeq: number;
  wakeAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export const resumableResearchWorkflows = new Set([
  'profile_analysis',
  'market_research',
  'buyer_discovery',
  'buyer_development',
  'buyer_enrichment',
  'outreach_batch',
  'followup_refresh',
  'conversation_reply',
  'prepare_rfq',
]);

export interface WorkflowRunner {
  readonly persistent?: boolean;
  startWorkflow(
    name: string,
    input: unknown,
    opts: { tenantId: string; idempotencyKey?: string },
  ): Promise<{ runId: string; status: WorkflowRunStatus; alreadyExisted: boolean }>;
  retryFailedRun?(runId: string, tenantId: string): Promise<WorkflowRunStatus>;
  signalRun(runId: string, name: string, payload?: unknown): Promise<void>;
  cancelRun(runId: string): Promise<void>;
  queryRun(runId: string): Promise<WorkflowRunSnapshot>;
  readCheckpoint?(runId: string, name: string): Promise<unknown>;
  listRuns?(tenantId: string, opts?: { limit?: number; activeOnly?: boolean }): Promise<WorkflowRunSummary[]>;
  onEvent(listener: (event: WorkflowProgressEvent) => void): () => void;
  start?(): void;
  stop?(): Promise<void>;
}

/** durable 引擎适配器（生产路径）。 */
export class DurableWorkflowRunner implements WorkflowRunner {
  readonly persistent = true;
  constructor(private readonly engine: DurableEngine) {}
  async startWorkflow(name: string, input: unknown, opts: { tenantId: string; idempotencyKey?: string }) {
    return this.engine.startWorkflow(name, input, opts);
  }
  async retryFailedRun(runId: string, tenantId: string): Promise<WorkflowRunStatus> {
    return this.engine.retryFailedRun(runId, tenantId);
  }
  async signalRun(runId: string, name: string, payload?: unknown): Promise<void> {
    await this.engine.signalRun(runId, name, payload);
  }
  async cancelRun(runId: string): Promise<void> {
    await this.engine.cancelRun(runId);
  }
  async queryRun(runId: string): Promise<WorkflowRunSnapshot> {
    const row = await this.engine.queryRun(runId);
    return {
      runId: row.runId,
      workflow: row.workflow,
      tenantId: row.tenantId,
      status: row.status,
      input: row.input,
      output: row.output ?? null,
      error: row.error ?? null,
      errorKind: row.errorKind ?? null,
      currentStep: row.currentStep ?? null,
      completedSteps: row.completedSteps,
      steps: (row.steps ?? []).map((st) => ({
        seq: st.seq,
        name: st.name,
        status: st.status === 'completed' ? 'completed' : st.status === 'failed' ? 'failed' : 'running',
        attempts: st.attempts,
        error: st.error ?? null,
        internal: st.internal,
      })),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
  onEvent(listener: (event: WorkflowProgressEvent) => void): () => void {
    return this.engine.onEvent((event) => listener(event as WorkflowProgressEvent));
  }
  readCheckpoint(runId: string, name: string): Promise<unknown> {
    return this.engine.readCheckpoint(runId, name);
  }
  async listRuns(tenantId: string, opts: { limit?: number; activeOnly?: boolean } = {}): Promise<WorkflowRunSummary[]> {
    return this.engine.listRuns(tenantId, opts);
  }
  start(): void {
    this.engine.start();
  }
  async stop(): Promise<void> {
    await this.engine.stop({ timeoutMs: 2_000 });
  }
}

type SignalWaiter = { name: string; finish(payload: unknown, error?: Error): void };
type MemoryRunRecord = WorkflowRunSnapshot & {
  checkpoints: Map<string, unknown>;
  completedBySequence: Array<{ name: string; value: unknown }>;
  signals: Map<string, unknown[]>;
  waiter?: SignalWaiter;
};

/**
 * 内存执行器（仅测试/本地无库演示）：不提供崩溃恢复，不重放；
 * 但保持同一工作流定义、幂等键、信箱与事件协议。
 */
export class MemoryWorkflowRunner implements WorkflowRunner {
  private readonly workflows = new Map<string, WorkflowDefinition<unknown, unknown>>();
  private readonly runs = new Map<string, MemoryRunRecord>();
  private readonly idempotency = new Map<string, string>();
  private readonly listeners = new Set<(event: WorkflowProgressEvent) => void>();

  register<I, O>(workflow: WorkflowDefinition<I, O>): void {
    this.workflows.set(workflow.name, workflow as WorkflowDefinition<unknown, unknown>);
  }

  onEvent(listener: (event: WorkflowProgressEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: WorkflowProgressEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 监听器异常不影响执行
      }
    }
  }

  async startWorkflow(name: string, input: unknown, opts: { tenantId: string; idempotencyKey?: string }) {
    const workflow = this.workflows.get(name);
    if (!workflow) throw new Error(`工作流「${name}」未注册`);
    const key = opts.idempotencyKey ? `${opts.tenantId}/${name}/${opts.idempotencyKey}` : null;
    if (key && this.idempotency.has(key)) {
      const runId = this.idempotency.get(key)!;
      const existing = this.runs.get(runId)!;
      return { runId, status: existing.status, alreadyExisted: true };
    }
    let parsed: unknown;
    try {
      parsed = workflow.inputSchema.parse(input);
    } catch (error) {
      throw new Error(`工作流「${name}」入参校验失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const now = new Date().toISOString();
    const record: MemoryRunRecord = {
      runId: randomUUID(),
      workflow: name,
      tenantId: opts.tenantId,
      status: 'queued',
      input: parsed,
      output: null,
      error: null,
      currentStep: null,
      completedSteps: [],
      checkpoints: new Map(),
      completedBySequence: [],
      signals: new Map(),
      createdAt: now,
      updatedAt: now,
    };
    this.runs.set(record.runId, record);
    if (key) this.idempotency.set(key, record.runId);
    this.emit({
      type: 'run.queued',
      runId: record.runId,
      workflow: name,
      tenantId: opts.tenantId,
      status: 'queued',
      detail: `工作流「${name}」已入队`,
      at: now,
    });
    void this.execute(record, workflow, parsed);
    return { runId: record.runId, status: record.status, alreadyExisted: false };
  }

  async retryFailedRun(runId: string, tenantId: string): Promise<WorkflowRunStatus> {
    const record = this.runs.get(runId);
    if (!record || record.tenantId !== tenantId) throw new Error('工作流不存在');
    if (record.status === 'failed') {
      const workflow = this.workflows.get(record.workflow);
      if (!workflow) throw new Error('工作流尚未注册');
      record.error = null;
      record.output = null;
      void this.execute(record, workflow, record.input);
    }
    return record.status;
  }

  private async execute(record: MemoryRunRecord, workflow: WorkflowDefinition<unknown, unknown>, input: unknown): Promise<void> {
    record.status = 'running';
    record.updatedAt = new Date().toISOString();
    this.emit({
      type: 'run.running',
      runId: record.runId,
      workflow: record.workflow,
      tenantId: record.tenantId,
      status: 'running',
      detail: `工作流「${record.workflow}」开始执行`,
      at: record.updatedAt,
    });
    const counters = new Map<string, number>();
    let sequence = 0;
    const ctx: WorkflowContext = {
      runId: record.runId,
      tenantId: record.tenantId,
      async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
        if (record.status === 'cancelled') throw new Error('工作流已取消');
        counters.set(name, (counters.get(name) ?? 0) + 1);
        const current = sequence++;
        const cached = record.completedBySequence[current];
        if (cached) {
          if (cached.name !== name) throw new Error('工作流步骤已变化，请启动新任务');
          return durableValueRoundTrip(cached.value) as T;
        }
        record.currentStep = name;
        this_emit_step('step.started', name, `步骤「${name}」开始执行`);
        try {
          // 与 DurableEngine 的 Postgres JSONB 写读往返保持同一保真：
          // 不经此往返，Set 等类型在内存执行器可用而生产 durable 路径静默丢失，
          // 测试永远测不到获客 archive-persist 那类 allowed.has 崩溃。
          const value = durableValueRoundTrip(await fn());
          record.completedSteps.push(name);
          record.checkpoints.set(name, value);
          record.completedBySequence[current] = { name, value: durableValueRoundTrip(value) };
          this_emit_step('step.completed', name, `步骤「${name}」执行成功`);
          return value;
        } catch (error) {
          this_emit_step('step.failed', name, `步骤「${name}」执行失败`);
          throw error;
        } finally {
          record.currentStep = null;
        }
      },
      async sleep(): Promise<void> {},
      waitSignal: <T>(name: string, opts?: { timeoutMs?: number }) => this.waitSignal<T>(record, name, opts?.timeoutMs),
      signalHandled: (name) => Boolean(record.signals.get(name)?.length),
      stepIdempotencyKey(name: string): string {
        return `${record.runId}:${name}:${(counters.get(name) ?? 0) + 1}`;
      },
      isCancelled(): boolean {
        return record.status === 'cancelled';
      },
    };
    const this_emit_step = (type: string, step: string, detail: string) => {
      this.emit({
        type,
        runId: record.runId,
        workflow: record.workflow,
        tenantId: record.tenantId,
        status: record.status,
        step,
        detail,
        at: new Date().toISOString(),
      });
    };
    try {
      record.output = (await workflow.run(ctx, input)) ?? null;
      if (this.runs.get(record.runId)?.status === 'cancelled') return;
      record.status = 'completed';
      record.error = null;
    } catch (error) {
      if (this.runs.get(record.runId)?.status === 'cancelled') return;
      record.status = 'failed';
      record.error = error instanceof Error ? error.message : String(error);
      // 与 durable 引擎同源分类：4xx 应用错误是业务护栏正确拦截而非系统故障。
      const statusCode = (error as { statusCode?: unknown })?.statusCode;
      const errCode = (error as { code?: unknown })?.code;
      record.errorKind =
        typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 && errCode !== 'INSUFFICIENT_BALANCE'
          ? 'business'
          : 'system';
    }
    record.updatedAt = new Date().toISOString();
    this.emit({
      type: record.status === 'completed' ? 'run.completed' : 'run.failed',
      runId: record.runId,
      workflow: record.workflow,
      tenantId: record.tenantId,
      status: record.status,
      detail: record.status === 'completed' ? `工作流「${record.workflow}」已完成` : (record.error ?? '工作流执行失败'),
      at: record.updatedAt,
    });
  }

  private waitSignal<T>(record: MemoryRunRecord, name: string, timeoutMs?: number): Promise<T> {
    if (record.status === 'cancelled') return Promise.reject(new Error('工作流已取消'));
    const pending = record.signals.get(name);
    if (pending?.length) return Promise.resolve(pending.shift() as T);
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              record.waiter?.finish(undefined, new Error(`等待用户输入超时：${name}`));
            }, timeoutMs);
      record.waiter = {
        name,
        finish(payload, error) {
          clearTimeout(timer);
          delete record.waiter;
          if (record.status !== 'cancelled') record.status = 'running';
          if (error) reject(error);
          else resolve(payload as T);
        },
      };
      record.status = 'waiting';
      record.updatedAt = new Date().toISOString();
      this.emit({
        type: 'run.waiting',
        runId: record.runId,
        workflow: record.workflow,
        tenantId: record.tenantId,
        status: 'waiting',
        at: record.updatedAt,
      });
    });
  }

  async signalRun(runId: string, name: string, payload?: unknown): Promise<void> {
    const record = this.runs.get(runId);
    if (!record || ['completed', 'failed', 'cancelled'].includes(record.status)) throw new Error('工作流不存在或已经结束');
    const value = durableValueRoundTrip(payload);
    if (record.waiter?.name === name) {
      record.waiter.finish(value);
      return;
    }
    const pending = record.signals.get(name) ?? [];
    pending.push(value);
    record.signals.set(name, pending);
  }

  async cancelRun(runId: string): Promise<void> {
    const record = this.runs.get(runId);
    if (record && !['completed', 'failed', 'cancelled'].includes(record.status)) {
      record.status = 'cancelled';
      record.updatedAt = new Date().toISOString();
      record.waiter?.finish(undefined, new Error('工作流已取消'));
      this.emit({
        type: 'run.cancelled',
        runId,
        workflow: record.workflow,
        tenantId: record.tenantId,
        status: 'cancelled',
        at: record.updatedAt,
      });
    }
  }

  async queryRun(runId: string): Promise<WorkflowRunSnapshot> {
    const record = this.runs.get(runId);
    if (!record) throw new Error('工作流运行不存在');
    const { checkpoints: _checkpoints, signals: _signals, waiter: _waiter, ...snapshot } = record;
    // memory 执行器无逐步落库——由完成序列合成步骤分解投影（仅 completed 状态可见）。
    const steps = record.completedBySequence.map((step, i) => ({
      seq: i + 1,
      name: step.name,
      status: 'completed' as const,
      attempts: 1,
      error: null,
      ...(step.name.startsWith('__durable:') ? { internal: true } : {}),
    }));
    return { ...snapshot, completedSteps: [...record.completedSteps], steps };
  }

  async readCheckpoint(runId: string, name: string): Promise<unknown> {
    return this.runs.get(runId)?.checkpoints.get(name);
  }

  async listRuns(tenantId: string, opts: { limit?: number; activeOnly?: boolean } = {}): Promise<WorkflowRunSummary[]> {
    const limit = opts.activeOnly ? Infinity : Math.min(Math.max(opts.limit ?? 50, 1), 200);
    return [...this.runs.values()]
      .filter((r) => !opts.activeOnly || ['queued', 'running', 'sleeping', 'waiting'].includes(r.status))
      .filter((run) => run.tenantId === tenantId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((run) => ({
        runId: run.runId,
        workflow: run.workflow,
        tenantId: run.tenantId,
        status: run.status,
        error: run.error,
        errorKind: run.errorKind ?? null,
        stepSeq: run.completedSteps.length,
        wakeAt: null,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      }));
  }

  start(): void {}
  async stop(): Promise<void> {
    for (const run of this.runs.values()) await this.cancelRun(run.runId);
  }
}
