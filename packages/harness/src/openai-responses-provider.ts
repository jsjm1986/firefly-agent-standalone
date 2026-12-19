/**
 * OpenAiResponsesProvider —— OpenAI /v1/responses 协议 + function calling + 推理强度。
 *
 * 与 chat/completions 的差异：
 * - input 为 item 数组；工具调用以 function_call / function_call_output item 回放；
 * - 工具声明为扁平形状（name/description/parameters 顶层，无 function 包裹）；
 * - 推理强度经 reasoning.effort 表达（low/medium/high）——gpt-6 系带工具时必须走本端点，
 *   chat/completions 上推理与 function tools 互斥（实测 400，2026-12-11）。
 * - store:false —— 会话历史由 harness 自管，不依赖供应商侧状态。
 *
 * 错误语义与 OpenAiCompatibleChatProvider 一致：中文 + 脱敏 + 不跨供应商回退。
 */
import { ChatProviderError, redactSecrets } from './chat-provider.js';
import { assertModelCallAllowed, emitModelUsage } from '@firefly/shared';
import type { ChatMessage, ChatProvider, ChatRequest, ChatResponse, ChatToolSpec } from './chat-provider.js';
import type { ToolCallRequest } from './types.js';
import { httpError, safeReadText } from './openai-chat-provider.js';

export type OpenAiResponsesProviderOptions = {
  /** API 根地址，如 https://api.openai.com/v1。 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 超时毫秒，默认 180_000（推理回合天然更慢）。 */
  timeoutMs?: number;
  /** 供应商中文标识（错误消息用），默认「OpenAI」。 */
  providerLabel?: string;
  /** 推理强度 low/medium/high；不传则不加 reasoning 字段（供应商默认档）。 */
  reasoningEffort?: string;
  /** 额外请求头（可选）。 */
  extraHeaders?: Record<string, string>;
  /** fetch 注入点（测试用）。 */
  fetchImpl?: typeof fetch;
};

/** responses 协议 output 中的 function_call item。 */
type OutputFunctionCall = {
  type?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
};

export class OpenAiResponsesProvider implements ChatProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly providerLabel: string;
  private readonly reasoningEffort?: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiResponsesProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.providerLabel = options.providerLabel ?? 'OpenAI';
    this.reasoningEffort = options.reasoningEffort;
    this.extraHeaders = options.extraHeaders ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: request.model ?? this.model,
      store: false,
      input: toInputItems(request.messages),
      ...(request.tools.length > 0 ? { tools: request.tools.map((tool) => toWireTool(tool)), tool_choice: 'auto' } : {}),
      ...(this.reasoningEffort ? { reasoning: { effort: this.reasoningEffort } } : {}),
    };

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

    // BE-12：调用前余额闸（未注册钩子时无操作）。
    await assertModelCallAllowed();

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...this.extraHeaders,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError' && request.signal?.aborted) {
        throw error;
      }
      const timeout = error instanceof DOMException && error.name === 'TimeoutError';
      throw new ChatProviderError(this.providerLabel, `${this.providerLabel} 对话调用${timeout ? '超时' : '网络失败'}，请稍后重试`, {
        retryable: true,
        cause: redactSecrets(error instanceof Error ? error.message : String(error)),
      });
    }

    if (!response.ok) {
      const text = redactSecrets(await safeReadText(response)).slice(0, 500);
      throw httpError(this.providerLabel, response.status, text);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      throw new ChatProviderError(this.providerLabel, `${this.providerLabel} 返回了无法解析的响应`, {
        retryable: true,
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    // BE-12：真实 usage 上报（responses 协议命名 input/output/total_tokens；缺失如实零值不编造）。
    const usageRaw = (parsed as { usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } }).usage;
    await emitModelUsage({
      provider: this.providerLabel,
      model: String(body.model),
      promptTokens: usageRaw?.input_tokens ?? 0,
      completionTokens: usageRaw?.output_tokens ?? 0,
      totalTokens: usageRaw?.total_tokens ?? 0,
    });

    return parseResponse(this.providerLabel, parsed);
  }
}

/** ChatMessage 序列 → responses input items。assistant 的工具调用拆为独立 function_call item。 */
function toInputItems(messages: ChatMessage[]): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    switch (message.role) {
      case 'system':
      case 'user':
        items.push({ role: message.role, content: message.content });
        break;
      case 'assistant': {
        if (typeof message.content === 'string' && message.content.length > 0) {
          items.push({ role: 'assistant', content: message.content });
        }
        for (const call of message.toolCalls ?? []) {
          items.push({
            type: 'function_call',
            call_id: call.id,
            name: call.name,
            arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {}),
          });
        }
        break;
      }
      case 'tool':
        items.push({ type: 'function_call_output', call_id: message.toolCallId, output: message.content });
        break;
    }
  }
  return items;
}

/** responses 协议工具为扁平形状（无 function 包裹）。 */
function toWireTool(tool: ChatToolSpec): Record<string, unknown> {
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    // 由运行时 Zod 校验入参；Responses 不应把可省略字段自动提升为必填。
    strict: false,
  };
}

function parseResponse(providerLabel: string, parsed: unknown): ChatResponse {
  const root = parsed as {
    output?: Array<{
      type?: string;
      content?: Array<{ type?: string; text?: string }>;
    }>;
    status?: string;
  };
  const output = root.output;
  if (!Array.isArray(output)) {
    throw new ChatProviderError(providerLabel, `${providerLabel} 返回缺少 output，无法继续对话`, { retryable: true });
  }
  const toolCalls: ToolCallRequest[] = [];
  const textParts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'function_call') {
      const call = item as OutputFunctionCall;
      if (call.name) {
        toolCalls.push({
          id: call.call_id ?? `call_${toolCalls.length}`,
          name: call.name,
          args: parseArgs(call.arguments ?? '{}'),
        });
      }
    } else if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (part.type === 'output_text' && typeof part.text === 'string') {
          textParts.push(part.text);
        }
      }
    }
  }
  const content = textParts.join('').trim();
  return { content: content.length > 0 ? content : null, toolCalls };
}

function parseArgs(rawArgs: string): unknown {
  try {
    return JSON.parse(rawArgs) as unknown;
  } catch {
    // JSON 解析失败：保留原始字符串，zod 校验会失败并把错误回灌模型。
    return rawArgs;
  }
}
