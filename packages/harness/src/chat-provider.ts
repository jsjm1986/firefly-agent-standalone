/**
 * ChatProvider —— harness 主循环依赖的通用对话接口（契约 5.4 末节）。
 *
 * OpenAI 与 DeepSeek 均走 OpenAI 兼容 chat/completions tool calling；
 * fake 模式实现规则式假 agent（关键词路由，供测试与 demo）。
 */
import type { Thread, ToolCallRequest } from './types.js';

/** 对话消息。assistant 可携带 toolCalls；tool 消息回灌工具结果。 */
export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      toolCalls?: ToolCallRequest[];
      /**
       * 思考模式链式推理原文（DeepSeek reasoning_content）。
       * 契约：请求携带 tools 时，所有历史 assistant 轮的 reasoning_content 必须
       * 完整回传 API（含未调工具的回合），否则供应商 400 拒绝。因此它随事件持久化，
       * 重建时逐字恢复——不可省略、不可改写。
       */
      reasoningContent?: string | null;
    }
  | { role: 'tool'; toolCallId: string; content: string };

/** 传给模型的工具描述（parameters 为 JSON Schema，由 zod 转换）。 */
export type ChatToolSpec = {
  name: string;
  description: string;
  /** JSON Schema object（zod v4 z.toJSONSchema 产物）。 */
  parameters: Record<string, unknown>;
};

/**
 * 本轮模型调用的 harness 侧上下文。
 *
 * 远程模型供应商（OpenAI/DeepSeek）不会把它序列化进请求体；它只供本地规则型
 * provider（fake/demo）做安全的默认参数解析。`resolveToolContext` 采用惰性解析，
 * 避免每次模型调用都为不需要上下文的供应商重复装配工具上下文。
 */
export type ChatInvocationContext = {
  /** 当前会话线程（含 tenantId/companyId/userId）。 */
  thread: Thread;
  /** 按需解析工具执行上下文；实现方决定上下文形状。 */
  resolveToolContext: () => Promise<unknown>;
};

export type ChatRequest = {
  messages: ChatMessage[];
  tools: ChatToolSpec[];
  /** 覆盖默认模型（可选）。 */
  model?: string;
  signal?: AbortSignal;
  /** harness 注入的本地调用上下文（直接调用 provider 的单元测试可省略）。 */
  invocation?: ChatInvocationContext;
};

export type ChatResponse = {
  /** 文本内容（可能为 null——纯工具调用回合）。 */
  content: string | null;
  /** 本轮工具调用（空数组 = 终稿）。 */
  toolCalls: ToolCallRequest[];
  /** 思考模式链式推理原文（供应商返回即逐字保留；非思考模式为 null）。 */
  reasoningContent?: string | null;
};

export interface ChatProvider {
  chat(request: ChatRequest): Promise<ChatResponse>;
}

/**
 * 对话供应商错误。message 为中文且已脱敏（sk- 密钥模式遮蔽）。
 * retryable 供调用方判断是否可重试；quotaExhausted 标识账号余额/token 额度耗尽，供 FallbackChatProvider 自动切换至备用供应商。
 */
export class ChatProviderError extends Error {
  readonly provider: string;
  readonly retryable: boolean;
  readonly upstreamStatus?: number;
  readonly quotaExhausted: boolean;

  constructor(
    provider: string,
    message: string,
    opts: { retryable: boolean; upstreamStatus?: number; quotaExhausted?: boolean; cause?: unknown },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ChatProviderError';
    this.provider = provider;
    this.retryable = opts.retryable;
    this.quotaExhausted = opts.quotaExhausted ?? false;
    if (opts.upstreamStatus !== undefined) {
      this.upstreamStatus = opts.upstreamStatus;
    }
  }
}

/** 判断对话错误是否为供应商 token/余额/配额耗尽（用于 OpenAI 没 tokens 时自动切 DeepSeek）。 */
export function isChatProviderQuotaExhausted(error: unknown): boolean {
  return error instanceof ChatProviderError && error.quotaExhausted;
}

/** sk- 密钥模式脱敏（与旧系统 model-provider-error 同一语义）。 */
export function redactSecrets(value: string): string {
  return value.replace(/sk-[A-Za-z0-9_-]+/g, '[REDACTED]');
}
