/**
 * 引擎错误类型。用户可见错误消息一律中文。
 */

/** 引擎基础错误：code 供程序化分支，message 为中文。 */
export class DurableError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DurableError';
    this.code = code;
  }
}

/** 运行不存在（或租户不匹配时按不存在处理）。 */
export class RunNotFoundError extends DurableError {
  constructor(runId: string) {
    super('RUN_NOT_FOUND', `运行不存在：${runId}`);
    this.name = 'RunNotFoundError';
  }
}

/** 工作流未注册。 */
export class WorkflowNotRegisteredError extends DurableError {
  constructor(name: string) {
    super('WORKFLOW_NOT_REGISTERED', `工作流「${name}」尚未注册，请先调用 engine.register()`);
    this.name = 'WorkflowNotRegisteredError';
  }
}

/** 工作流入参未通过 zod 校验。 */
export class WorkflowInputError extends DurableError {
  constructor(workflow: string, detail: string) {
    super('WORKFLOW_INPUT_INVALID', `工作流「${workflow}」入参校验失败：${detail}`);
    this.name = 'WorkflowInputError';
  }
}

/** 步骤/信号命名非法。 */
export class InvalidNameError extends DurableError {
  constructor(kind: string, name: string, reason: string) {
    super('INVALID_NAME', `${kind}「${name}」非法：${reason}`);
    this.name = 'InvalidNameError';
  }
}

/** 步骤嵌套调用（step 内再调 step/sleep/waitSignal 之外还嵌套 step），重放语义无法保证。 */
export class NestedStepError extends DurableError {
  constructor(outer: string, inner: string) {
    super('NESTED_STEP', `步骤「${outer}」内部不允许再调用步骤「${inner}」：请将子逻辑拆为平铺的顶层步骤`);
    this.name = 'NestedStepError';
  }
}

/** 重放不一致：同一序号位置记录了不同的步骤名，说明工作流代码发生了不兼容变更或存在非确定性分支。 */
export class NondeterministicReplayError extends DurableError {
  constructor(seq: number, recorded: string, current: string) {
    super(
      'NONDETERMINISTIC_REPLAY',
      `工作流重放不一致：序号 ${seq} 已记录为「${recorded}」，本次执行到达的是「${current}」。` +
        '工作流编排代码（步骤顺序/循环/分支）必须保持稳定，如需变更请使用新版本工作流名',
    );
    this.name = 'NondeterministicReplayError';
  }
}

/**
 * waitSignal 超时错误。
 * 这是**可以被工作流代码捕获**的普通业务错误：超时时刻已持久化，
 * 重放时超时条件确定性成立，会再次抛出同样的错误。
 */
export class WaitSignalTimeoutError extends DurableError {
  readonly signalName: string;
  constructor(signalName: string, timeoutMs: number) {
    super('WAIT_SIGNAL_TIMEOUT', `等待信号「${signalName}」超时（${timeoutMs}ms 内未收到）`);
    this.name = 'WaitSignalTimeoutError';
    this.signalName = signalName;
  }
}

/** 步骤重试耗尽（导致运行失败，除非被工作流代码捕获）。 */
export class StepRetriesExhaustedError extends DurableError {
  readonly stepName: string;
  constructor(stepName: string, attempts: number, lastError: string) {
    super('STEP_RETRIES_EXHAUSTED', `步骤「${stepName}」已连续失败 ${attempts} 次，重试次数耗尽，最后错误：${lastError}`);
    this.name = 'StepRetriesExhaustedError';
    this.stepName = stepName;
  }
}

/** 运行已处于终态，无法接受信号。 */
export class RunTerminatedError extends DurableError {
  constructor(runId: string, status: string) {
    super('RUN_TERMINATED', `运行 ${runId} 已处于终态（${status}），无法接受信号`);
    this.name = 'RunTerminatedError';
  }
}

// ---------------------------------------------------------------------------
// 内部控制流异常——不是公开 API，绝不应被用户代码捕获。
// 工作流代码不要用裸 try/catch 吞掉所有异常（否则挂起/取消语义会被破坏）。
// ---------------------------------------------------------------------------

/**
 * 挂起当前执行通行证：落库 wake_at 并结束本次执行，到期或信号到达后从头重放。
 * 这是引擎实现「持久化睡眠/等待」的控制流机制，已通过文档化说明：
 * 工作流代码中不要使用无差别 catch 吞掉异常。
 */
export class SuspendExecution extends Error {
  readonly status: 'sleeping' | 'waiting';
  readonly wakeAt: Date;
  /** waiting 状态下等待的信号名（用于落库时的唤醒竞争复查）。 */
  readonly waitingSignal: string | null;
  /** 挂起原因（中文，仅用于事件 detail）。 */
  readonly reason: string;
  constructor(status: 'sleeping' | 'waiting', wakeAt: Date, waitingSignal: string | null, reason: string) {
    super('__durable_suspend__');
    this.name = 'SuspendExecution';
    this.status = status;
    this.wakeAt = wakeAt;
    this.waitingSignal = waitingSignal;
    this.reason = reason;
  }
}

/** 协作式取消：检测到取消请求后在下个步骤边界抛出。 */
export class RunCancelledControl extends Error {
  constructor() {
    super('__durable_cancelled__');
    this.name = 'RunCancelledControl';
  }
}

/** 执行通行证被放弃（engine.stop 超时）：本通行证不再拥有该运行，禁止任何状态写入。 */
export class PassAbortedControl extends Error {
  constructor() {
    super('__durable_pass_aborted__');
    this.name = 'PassAbortedControl';
  }
}
