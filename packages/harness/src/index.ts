/**
 * @firefly/harness —— 自研轻量 agent 运行时：会话/工具循环/审批/steer/checkpoint。
 * 存储无关：HarnessStore 接口 + MemoryHarnessStore（测试/demo）；Postgres 实现在 apps/server 侧。
 */
export type { Thread, ThreadKind, ThreadCategory, ThreadEvent, ThreadEventType, AgentRun, Approval, ToolCallRequest } from './types.js';

export type { HarnessStore } from './store.js';
export { MemoryHarnessStore } from './store.js';

export type { ChatMessage, ChatToolSpec, ChatRequest, ChatResponse, ChatProvider, ChatInvocationContext } from './chat-provider.js';
export { ChatProviderError, isChatProviderQuotaExhausted, redactSecrets } from './chat-provider.js';

export { OpenAiCompatibleChatProvider } from './openai-chat-provider.js';
export type { OpenAiCompatibleChatProviderOptions } from './openai-chat-provider.js';
export { OpenAiResponsesProvider } from './openai-responses-provider.js';
export type { OpenAiResponsesProviderOptions } from './openai-responses-provider.js';
export { FallbackChatProvider } from './fallback-chat-provider.js';
export type { FallbackChatProviderOptions, FallbackChatProviderStatus, ChatFallbackNotice } from './fallback-chat-provider.js';

export { FakeChatProvider } from './fake-chat-provider.js';

export { createDemoTools } from './demo-tools.js';

export { buildSystemPrompt } from './system-prompt.js';
export type { WorkspaceSummary } from './system-prompt.js';

export {
  AgentRuntime,
  extractLatestCheckpoint,
  reconstructMessages,
  reconstructMessagesWithCheckpoint,
  slimOlderToolResults,
  translateEvent,
  truncateAtTurnBoundary,
} from './runtime.js';
export type {
  AgentRuntimeOptions,
  PostMessageResult,
  AgentEventListener,
  ContextCheckpoint,
  CompactThreadResult,
  SystemAnnounceCategory,
  SystemAnnounceInput,
} from './runtime.js';
