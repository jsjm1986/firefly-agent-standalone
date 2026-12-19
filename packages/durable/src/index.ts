/**
 * @firefly/durable —— 嵌入式持久化工作流引擎（Temporal 语义，步骤检查点模型）。
 */

export { DurableEngine, defineWorkflow, isPermanentBusinessError, durableValueRoundTrip } from './engine.js';
export type { DurableEngineOptions, WorkflowContext, WorkflowDefinition } from './engine.js';
export {
  DurableError,
  InvalidNameError,
  NestedStepError,
  NondeterministicReplayError,
  RunNotFoundError,
  RunTerminatedError,
  StepRetriesExhaustedError,
  WaitSignalTimeoutError,
  WorkflowInputError,
  WorkflowNotRegisteredError,
} from './errors.js';
export { DEFAULT_RETRY_POLICY } from './types.js';
export type {
  CancelRunResult,
  DurableEvent,
  DurableEventListener,
  RetryPolicy,
  RunSnapshot,
  RunSummary,
  RunStatus,
  RunStepInfo,
  StartRunResult,
  StepOptions,
  WaitSignalOptions,
} from './types.js';
