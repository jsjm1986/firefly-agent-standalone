/**
 * @firefly/durable —— 公开类型契约。
 *
 * 语义对齐 Temporal 的步骤检查点模型：
 * 工作流每次被唤醒都会从头重放 run 函数，已完成的步骤通过 durable_steps
 * 缓存命中直接返回，不会重复执行。表结构严格对齐
 * infra/migrations/20261210_agent_harness.sql 的 durable 三表段。
 */

/** 运行状态机：queued → running → (sleeping/waiting) → completed | failed | cancelled */
export type RunStatus = 'queued' | 'running' | 'sleeping' | 'waiting' | 'completed' | 'failed' | 'cancelled';

/** 步骤重试策略（指数退避，通过重排 wake_at 挂起后重放，而非原地重试）。 */
export type RetryPolicy = {
  /** 最大尝试次数（含首次），1 表示不重试。 */
  maximumAttempts: number;
  /** 首次重试前的退避间隔（毫秒）。 */
  initialIntervalMs: number;
  /** 退避系数：第 n 次失败后重试间隔 = initialIntervalMs * coefficient^(n-1)。 */
  backoffCoefficient: number;
  /** 退避间隔上限（毫秒）。 */
  maximumIntervalMs: number;
};

/** 步骤选项。 */
export type StepOptions = {
  /** 重试策略；缺省用 DEFAULT_RETRY_POLICY（3 次、1s 起步、×2、上限 30s）。 */
  retry?: Partial<RetryPolicy>;
  /**
   * 单次执行超时（毫秒）；超时按失败处理并计入重试。
   * 注意：超时无法真正终止已启动的副作用，仅放弃等待其结果（at-least-once 语义不变）。
   */
  timeoutMs?: number;
};

/** 默认重试策略：3 次尝试，1s 起步，指数 ×2，单次退避上限 30s。 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maximumAttempts: 3,
  initialIntervalMs: 1000,
  backoffCoefficient: 2,
  maximumIntervalMs: 30_000,
};

/** 等待信号选项。 */
export type WaitSignalOptions = {
  /** 超时（毫秒）；超时后 waitSignal 抛出可被工作流捕获的中文超时错误。缺省为无限等待。 */
  timeoutMs?: number;
};

/**
 * 引擎事件（供 server 推送 SSE workflow.progress / 审计 / 日志）。
 * 仅覆盖本进程内的状态变迁；detail 一律为中文说明。
 */
export type DurableEvent = {
  type:
    | 'run.queued' // 运行已入队
    | 'run.running' // 一个执行通行证（pass）开始执行
    | 'run.sleeping' // 运行已挂起睡眠（含步骤退避重排，detail 说明原因与唤醒时间）
    | 'run.waiting' // 运行已挂起等待信号
    | 'run.completed' // 运行完成
    | 'run.failed' // 运行失败
    | 'run.cancelled' // 运行被取消
    | 'step.started' // 步骤开始执行（含每次重试，attempt 为当前第几次）
    | 'step.completed' // 步骤完成
    | 'step.retrying' // 步骤失败，将按退避重排（detail 含中文原因）
    | 'step.failed'; // 步骤重试耗尽
  runId: string;
  workflow: string;
  tenantId: string;
  /** 事件发生时运行的状态（step.* 事件为 'running'）。 */
  status: RunStatus;
  /** 相关步骤名（step.* 事件必有）。 */
  step?: string;
  /** 步骤序号（step.* 事件必有）。 */
  seq?: number;
  /** 当前尝试次数（step.started / step.retrying）。 */
  attempt?: number;
  /** 中文说明。 */
  detail?: string;
  /** ISO 时间戳。 */
  at: string;
};

export type DurableEventListener = (event: DurableEvent) => void;

/** queryRun 返回的单条步骤信息（对应 durable_steps 行；表内只有 completed/failed 两种落库状态）。 */
export type RunStepInfo = {
  seq: number;
  name: string;
  status: 'completed' | 'failed';
  attempts: number;
  error: string | null;
  /** 引擎内部检查点（__durable:sleep / __durable:wait），默认不出现在 completedSteps 中。 */
  internal: boolean;
  startedAt: string;
  finishedAt: string;
};

/** queryRun 返回的运行快照（时间均为 ISO 字符串，错误消息为中文）。 */
export type RunSnapshot = {
  runId: string;
  workflow: string;
  tenantId: string;
  status: RunStatus;
  input: unknown;
  output: unknown | null;
  /** 失败原因（中文）；取消/未完成为 null。 */
  error: string | null;
  errorKind?: 'business' | 'system' | null;
  /**
   * 最近到达的步骤位置（按序号最大的步骤记录推断，含内部步骤）。
   * 注意：正在执行中的步骤在落库前不可见，此为近似观测值；无步骤记录时为 null。
   */
  currentStep: string | null;
  /** 已完成步骤名列表（按调用顺序，不含内部步骤，含曾失败后成功的步骤）。 */
  completedSteps: string[];
  /** 全部步骤记录（含内部步骤，按 seq 排序）。 */
  steps: RunStepInfo[];
  /** 高水位步骤序号（durable_runs.step_seq）。 */
  stepSeq: number;
  /** 下次唤醒时刻；已终态为 null。无限等待信号时为远未来哨兵时刻。 */
  wakeAt: string | null;
  workerId: string | null;
  createdAt: string;
  updatedAt: string;
};

/** listRuns 返回的列表投影（不含 input/output 载荷，供任务清单展示）。 */
export type RunSummary = {
  runId: string;
  workflow: string;
  tenantId: string;
  status: RunStatus;
  error: string | null;
  /** 失败分类：business=业务护栏正确拦截（4xx 应用错误）；system=系统故障；
   * null=存量行（持久化列上线前）或未失败。 */
  errorKind?: 'business' | 'system' | null;
  /** 高水位步骤序号——进度近似观测。 */
  stepSeq: number;
  wakeAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/** startWorkflow 返回值。 */
export type StartRunResult = {
  runId: string;
  status: RunStatus;
  /** true 表示命中幂等键，返回的是已有运行而非新建。 */
  alreadyExisted: boolean;
};

/** cancelRun 返回值。 */
export type CancelRunResult = {
  runId: string;
  status: RunStatus;
  /** true 表示调用前运行已处于终态（幂等取消）。 */
  alreadyTerminal: boolean;
};
