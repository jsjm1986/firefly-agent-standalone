/**
 * OpenAiCompatibleChatProvider —— OpenAI 兼容 chat/completions + tool calling。
 *
 * 适用于 OpenAI 与 DeepSeek（两者均兼容该协议）。原生 fetch，默认超时 120s。
 * 错误一律中文 + sk- 密钥脱敏；不做跨供应商静默回退（契约第 1.7/12 条）。
 */
import { ChatProviderError, redactSecrets } from './chat-provider.js';
import { assertModelCallAllowed, emitModelUsage } from '@firefly/shared';
import type { ChatMessage, ChatProvider, ChatRequest, ChatResponse, ChatToolSpec } from './chat-provider.js';
import type { ToolCallRequest } from './types.js';

export type OpenAiCompatibleChatProviderOptions = {
  /** API 根地址，如 https://api.openai.com/v1 或 https://api.deepseek.com/v1。 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 超时毫秒，默认 120_000。 */
  timeoutMs?: number;
  /** 供应商中文标识（错误消息用），默认「模型供应商」。 */
  providerLabel?: string;
  /** 额外请求头（可选）。 */
  extraHeaders?: Record<string, string>;
  /** fetch 注入点（测试用）。 */
  fetchImpl?: typeof fetch;
  /** 推理强度（如 none/low/medium/high），仅在供应商要求时设置——gpt-6 系在 chat/completions 上带工具时必须 none。 */
  reasoningEffort?: string;
};

/** OpenAI wire 格式的 tool_call。 */
type WireToolCall = {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
};

export class OpenAiCompatibleChatProvider implements ChatProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly providerLabel: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly reasoningEffort?: string;

  constructor(options: OpenAiCompatibleChatProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.providerLabel = options.providerLabel ?? '模型供应商';
    this.extraHeaders = options.extraHeaders ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.reasoningEffort = options.reasoningEffort;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body = {
      model: request.model ?? this.model,
      ...(this.reasoningEffort ? { reasoning_effort: this.reasoningEffort } : {}),
      messages: request.messages.map((message) => toWireMessage(message)),
      ...(request.tools.length > 0 ? { tools: request.tools.map((tool) => toWireTool(tool)), tool_choice: 'auto' as const } : {}),
    };

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

    // BE-12：调用前余额闸（未注册钩子时无操作）。
    await assertModelCallAllowed();

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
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

    // BE-12：真实 usage 上报（供应商返回即计量事实源；缺失如实零值不编造）。
    const usageRaw = (parsed as { usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } }).usage;
    await emitModelUsage({
      provider: this.providerLabel,
      model: body.model,
      promptTokens: usageRaw?.prompt_tokens ?? 0,
      completionTokens: usageRaw?.completion_tokens ?? 0,
      totalTokens: usageRaw?.total_tokens ?? 0,
    });

    return parseCompletion(this.providerLabel, parsed);
  }
}

function toWireMessage(message: ChatMessage): Record<string, unknown> {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: message.content };
    case 'assistant': {
      const wire: Record<string, unknown> = { role: 'assistant', content: message.content ?? '' };
      // DeepSeek 思考模式契约：携带 tools 的请求必须回传全部历史 assistant 轮的
      // reasoning_content（含未调工具的回合），缺失即 HTTP 400。逐字回传不改写。
      if (typeof message.reasoningContent === 'string' && message.reasoningContent.length > 0) {
        wire['reasoning_content'] = message.reasoningContent;
      }
      if (message.toolCalls && message.toolCalls.length > 0) {
        wire['tool_calls'] = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {}),
          },
        }));
      }
      return wire;
    }
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
}

function toWireTool(tool: ChatToolSpec): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

function parseCompletion(providerLabel: string, parsed: unknown): ChatResponse {
  const root = parsed as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: WireToolCall[];
        reasoning_content?: string | null;
      };
    }>;
  };
  const choice = root.choices?.[0];
  if (!choice || typeof choice !== 'object' || !choice.message) {
    throw new ChatProviderError(providerLabel, `${providerLabel} 返回缺少 choices，无法继续对话`, { retryable: true });
  }
  const message = choice.message;
  const toolCalls: ToolCallRequest[] = (message.tool_calls ?? [])
    .filter((call): call is WireToolCall => typeof call === 'object' && call !== null)
    .map((call, index) => {
      const rawArgs = call.function?.arguments ?? '{}';
      return {
        id: call.id ?? `call_${index}`,
        name: call.function?.name ?? '',
        args: parseArgs(rawArgs),
      };
    })
    .filter((call) => call.name.length > 0);
  return {
    content: typeof message.content === 'string' && message.content.length > 0 ? message.content : null,
    toolCalls,
    reasoningContent:
      typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0 ? message.reasoning_content : null,
  };
}

function parseArgs(rawArgs: string): unknown {
  try {
    return JSON.parse(rawArgs) as unknown;
  } catch {
    // JSON 解析失败：保留原始字符串，zod 校验会失败并把错误回灌模型。
    return rawArgs;
  }
}

const QUOTA_EXHAUSTED_RE =
  /credit_balance_exhausted|insufficient[_ ](?:quota|balance|credits|funds|tokens?)|no credits remaining|billing_hard_limit_reached|hard_limit_reached|exceeded your current quota|out of (?:credits|tokens|quota)|quota[_ ]exceeded|token[_ ]?quota|余额不足|额度(?:已用完|不足)|点数不足|tokens?\s*(?:耗尽|不足|用完)/i;

export function httpError(providerLabel: string, status: number, bodySnippet: string): ChatProviderError {
  const quotaExhausted = status === 402 || ([400, 403, 429].includes(status) && QUOTA_EXHAUSTED_RE.test(bodySnippet));
  if (quotaExhausted) {
    return new ChatProviderError(providerLabel, `${providerLabel} 账户余额不足，充值生效后可继续对话`, {
      retryable: false,
      upstreamStatus: status,
      quotaExhausted: true,
    });
  }
  if (status === 401 || status === 403) {
    return new ChatProviderError(providerLabel, `${providerLabel} 鉴权失败，请检查 API Key 配置`, {
      retryable: false,
      upstreamStatus: status,
    });
  }
  if (status === 429) {
    return new ChatProviderError(providerLabel, `${providerLabel} 请求过于频繁，请稍后重试`, {
      retryable: true,
      upstreamStatus: status,
    });
  }
  if (status >= 500) {
    return new ChatProviderError(providerLabel, `${providerLabel} 服务暂时不可用（HTTP ${status}），请稍后重试`, {
      retryable: true,
      upstreamStatus: status,
    });
  }
  const detail = bodySnippet.replace(/\s+/g, ' ').trim().slice(0, 220);
  return new ChatProviderError(providerLabel, `${providerLabel} 对话请求被拒绝（HTTP ${status}）${detail ? `：${detail}` : ''}`, {
    retryable: false,
    upstreamStatus: status,
  });
}

export async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
