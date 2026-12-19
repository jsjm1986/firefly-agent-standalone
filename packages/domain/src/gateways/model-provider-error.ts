/**
 * 模型供应商错误 —— 逐行语义移植自旧系统 `系统文件/apps/api/dist/src/model/model-provider-error.js`。
 * failureKind 分类、retryable 判定、sk- 密钥脱敏与中文文案原样保留。
 */
import { AppError } from '../errors.js';

export type ModelFailureKind =
  | 'authentication'
  | 'invalid_request'
  | 'rate_limit'
  | 'unavailable'
  | 'network'
  | 'timeout'
  | 'invalid_output';

export class ModelProviderError extends AppError {
  provider: string;
  operation: string;
  failureKind: ModelFailureKind;
  retryable: boolean;
  quotaExhausted: boolean;
  upstreamStatus: number | undefined;

  constructor(
    provider: string,
    operation: string,
    failureKind: ModelFailureKind,
    retryable: boolean,
    message: string,
    upstreamStatus?: number,
    details?: unknown,
    quotaExhausted = false,
  ) {
    super(502, modelProviderErrorCode(failureKind), message, details);
    this.provider = provider;
    this.operation = operation;
    this.failureKind = failureKind;
    this.retryable = retryable;
    this.quotaExhausted = quotaExhausted;
    this.upstreamStatus = upstreamStatus;
  }
}

export function shouldFallbackModelProvider(error: unknown): boolean {
  return error instanceof ModelProviderError && error.retryable;
}

/** 判断模型错误是否为账号 token/余额/配额耗尽（用于 OpenAI 没 tokens 时自动切换至 DeepSeek）。 */
export function isModelQuotaExhausted(error: unknown): boolean {
  return error instanceof ModelProviderError && error.quotaExhausted;
}

const QUOTA_EXHAUSTED_RE =
  /credit_balance_exhausted|insufficient[_ ](?:quota|balance|credits|funds|tokens?)|no credits remaining|billing_hard_limit_reached|hard_limit_reached|exceeded your current quota|out of (?:credits|tokens|quota)|quota[_ ]exceeded|token[_ ]?quota|余额不足|额度(?:已用完|不足)|点数不足|tokens?\s*(?:耗尽|不足|用完)/i;

export interface ProviderHttpErrorInput {
  provider: string;
  operation: string;
  status: number;
  responseBody: string;
}

export function providerHttpError(input: ProviderHttpErrorInput): ModelProviderError {
  const failureKind = classifyHttpStatus(input.status);
  const quotaExhausted = input.status === 402 || ([400, 403, 429].includes(input.status) && QUOTA_EXHAUSTED_RE.test(input.responseBody));
  const message =
    quotaExhausted && input.status !== 402
      ? `${input.provider} 账户余额不足，充值生效后可继续${input.operation}`
      : input.status === 402
        ? QUOTA_EXHAUSTED_RE.test(input.responseBody)
          ? `${input.provider} 账户余额不足，充值生效后可继续${input.operation}`
          : input.provider + ' 暂时无法提供服务，请管理员检查账户余额和计费状态'
        : `${input.provider} ${input.operation}调用失败：HTTP ${input.status}`;
  return new ModelProviderError(
    input.provider,
    input.operation,
    failureKind,
    !quotaExhausted && (failureKind === 'rate_limit' || failureKind === 'unavailable' || failureKind === 'timeout'),
    message,
    input.status,
    { upstreamStatus: input.status, responseBody: redactSecrets(input.responseBody).slice(0, 1_000) },
    quotaExhausted,
  );
}

export function providerTransportError(provider: string, operation: string, error: unknown): ModelProviderError {
  const timeout = error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError');
  return new ModelProviderError(
    provider,
    operation,
    timeout ? 'timeout' : 'network',
    true,
    `${provider} ${operation}调用${timeout ? '超时' : '网络失败'}`,
    undefined,
    { cause: redactSecrets(error instanceof Error ? error.message : String(error)) },
  );
}

export function providerOutputError(provider: string, operation: string, message: string, cause?: unknown): ModelProviderError {
  return new ModelProviderError(
    provider,
    operation,
    'invalid_output',
    true,
    `${provider} ${message}`,
    undefined,
    cause === undefined ? undefined : { cause: cause instanceof Error ? cause.message : String(cause) },
  );
}

function classifyHttpStatus(status: number): ModelFailureKind {
  if (status === 401 || status === 403) return 'authentication';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'unavailable';
  return 'invalid_request';
}

function modelProviderErrorCode(kind: ModelFailureKind): string {
  switch (kind) {
    case 'authentication':
      return 'MODEL_PROVIDER_AUTH_ERROR';
    case 'invalid_request':
      return 'MODEL_PROVIDER_REQUEST_ERROR';
    case 'rate_limit':
      return 'MODEL_PROVIDER_RATE_LIMIT';
    case 'unavailable':
      return 'MODEL_PROVIDER_UNAVAILABLE';
    case 'network':
      return 'MODEL_PROVIDER_NETWORK_ERROR';
    case 'timeout':
      return 'MODEL_PROVIDER_TIMEOUT';
    case 'invalid_output':
      return 'MODEL_PROVIDER_INVALID_OUTPUT';
  }
}

/** sk- 开头的密钥一律脱敏 —— 日志/错误中绝不允许出现密钥。 */
function redactSecrets(value: string): string {
  return value.replace(/sk-[A-Za-z0-9_-]+/g, '[REDACTED]');
}

export { redactSecrets };

/**
 * BE-10 · 降级触发判定（扩面后的统一语义）。
 *
 * 此前仅 quotaExhausted 触发降级，普通限流/5xx/超时/断网原样抛出——设计意图是防故障遮蔽。
 * 如今降级事件台账落库+系统自检聚合呈现，遮蔽问题由留痕机制承担，可用性优先：
 * - 触发：额度耗尽、鉴权失败（401/403，密钥失效属持续性故障）、限流、服务不可用、超时、断网；
 * - 不触发：invalid_request（请求本身非法，换供应商同样失败且双倍成本）、
 *   invalid_output（输出解析失败多与内容相关，盲目换供应商掩盖模型行为问题）。
 * 恢复留痕与冷却窗口由各路容灾包装器负责。
 */
export function shouldTriggerProviderFallback(error: unknown): boolean {
  if (!(error instanceof ModelProviderError)) return false;
  if (error.quotaExhausted) return true;
  return (
    error.failureKind === 'authentication' ||
    error.failureKind === 'rate_limit' ||
    error.failureKind === 'unavailable' ||
    error.failureKind === 'timeout' ||
    error.failureKind === 'network'
  );
}
