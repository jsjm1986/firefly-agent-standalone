/**
 * FallbackChatProvider —— 主对话供应商（OpenAI）额度/token 耗尽时自动无缝切换至备用供应商（DeepSeek）。
 *
 * 切换原则：
 * - 默认仅在主供应商抛出 quotaExhausted 错误（HTTP 402 或 400/403/429 余额/配额/token 耗尽）时切换；
 * - 普通限流（429 rate limit）、鉴权错误（401）、服务端 5xx 等非额度问题原样抛出，避免错误掩盖配置或瞬时波动；
 * - 切换后在 cooldownMs（默认 10 分钟）内直接走备用供应商避免重复撞墙，冷却到期后自动探测主供应商是否已恢复充值。
 */
import { isChatProviderQuotaExhausted, type ChatProvider, type ChatRequest, type ChatResponse } from './chat-provider.js';

export type ChatFallbackNotice = {
  primaryProvider: string;
  fallbackProvider: string;
  reason: string;
  upstreamStatus?: number;
  cooldownUntil: string;
};

export type FallbackChatProviderStatus = {
  primaryProvider: string;
  fallbackProvider: string;
  activeProvider: string;
  inFallback: boolean;
  fallbackUntil: string | null;
  lastReason: string | null;
  /** 备用供应商本身也额度耗尽（主备双灭=AI 全链瘫痪信号）；备用调用成功即清除。 */
  fallbackExhausted: boolean;
  fallbackExhaustedReason: string | null;
};

export type FallbackChatProviderOptions = {
  primary: ChatProvider;
  fallback: ChatProvider;
  primaryLabel?: string;
  fallbackLabel?: string;
  /** 切换后直接走备用供应商的冷却时间（毫秒），默认 10 分钟；设为 0 则每次先探测主供应商。 */
  cooldownMs?: number;
  /** 自定义判定哪些错误触发回退，默认 isChatProviderQuotaExhausted（仅 token/余额耗尽）。 */
  shouldFallback?: (error: unknown) => boolean;
  onFallback?: (notice: ChatFallbackNotice) => void;
  onRecover?: (info: { primaryProvider: string; fallbackProvider: string }) => void;
  now?: () => number;
};

export class FallbackChatProvider implements ChatProvider {
  private readonly primary: ChatProvider;
  private readonly fallback: ChatProvider;
  private readonly primaryLabel: string;
  private readonly fallbackLabel: string;
  private readonly cooldownMs: number;
  private readonly shouldFallback: (error: unknown) => boolean;
  private readonly onFallback?: (notice: ChatFallbackNotice) => void;
  private readonly onRecover?: (info: { primaryProvider: string; fallbackProvider: string }) => void;
  private readonly now: () => number;

  private fallbackUntilMs = 0;
  private lastReason: string | null = null;
  private wasInFallback = false;
  private consecutiveFallbacks = 0;
  private fallbackExhaustedReason: string | null = null;

  constructor(options: FallbackChatProviderOptions) {
    this.primary = options.primary;
    this.fallback = options.fallback;
    this.primaryLabel = options.primaryLabel ?? 'OpenAI';
    this.fallbackLabel = options.fallbackLabel ?? 'DeepSeek';
    this.cooldownMs = options.cooldownMs ?? 10 * 60_000;
    this.shouldFallback = options.shouldFallback ?? isChatProviderQuotaExhausted;
    if (options.onFallback) this.onFallback = options.onFallback;
    if (options.onRecover) this.onRecover = options.onRecover;
    this.now = options.now ?? (() => Date.now());
  }

  getStatus(): FallbackChatProviderStatus {
    const inFallback = this.fallbackUntilMs > this.now();
    return {
      primaryProvider: this.primaryLabel,
      fallbackProvider: this.fallbackLabel,
      activeProvider: inFallback ? this.fallbackLabel : this.primaryLabel,
      inFallback,
      fallbackUntil: inFallback ? new Date(this.fallbackUntilMs).toISOString() : null,
      lastReason: this.lastReason,
      fallbackExhausted: this.fallbackExhaustedReason !== null,
      fallbackExhaustedReason: this.fallbackExhaustedReason,
    };
  }

  /** 同步来自同进程其他网关（如 HybridModelGateway）的 OpenAI 余额耗尽信号，避免对话层重复撞墙。 */
  markQuotaExhausted(reason: string, cooldownUntilMs?: number): void {
    const until = cooldownUntilMs ?? this.now() + this.cooldownMs;
    if (until > this.fallbackUntilMs) {
      this.fallbackUntilMs = until;
      this.lastReason = reason;
      this.wasInFallback = true;
    }
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const current = this.now();
    if (this.fallbackUntilMs > current) {
      return this.chatFallback(request);
    }

    try {
      const response = await this.primary.chat(request);
      // 主供应商成功=瘫痪态解除（无论备用曾否耗尽）——否则主恢复后陈迹旗标会误报 CRITICAL：
      // 备用旗标只在备用成功时清除，而主恢复后备用不再被调用，陈迹将永久悬挂。
      this.fallbackExhaustedReason = null;
      if (this.wasInFallback) {
        this.wasInFallback = false;
        this.fallbackUntilMs = 0;
        this.lastReason = null;
        this.consecutiveFallbacks = 0;
        this.onRecover?.({ primaryProvider: this.primaryLabel, fallbackProvider: this.fallbackLabel });
      }
      return response;
    } catch (error) {
      if (!this.shouldFallback(error)) throw error;
      this.consecutiveFallbacks += 1;
      const multiplier = this.consecutiveFallbacks === 1 ? 1 : this.consecutiveFallbacks === 2 ? 6 : 36;
      const effectiveCooldown = this.cooldownMs > 0 ? Math.min(this.cooldownMs * multiplier, 6 * 3_600_000) : 0;
      const until = this.now() + effectiveCooldown;
      const reason = error instanceof Error ? error.message : String(error);
      const upstreamStatus =
        typeof error === 'object' && error !== null && typeof (error as { upstreamStatus?: unknown }).upstreamStatus === 'number'
          ? (error as { upstreamStatus: number }).upstreamStatus
          : undefined;
      this.fallbackUntilMs = until;
      this.lastReason = reason;
      this.wasInFallback = true;
      this.onFallback?.({
        primaryProvider: this.primaryLabel,
        fallbackProvider: this.fallbackLabel,
        reason,
        ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
        cooldownUntil: new Date(until).toISOString(),
      });
      return this.chatFallback(request);
    }
  }

  /**
   * 备用供应商调用包装——主备双灭追踪：备用本身抛额度耗尽时落 fallbackExhaustedReason
   * （system-health 据以呈报 CRITICAL「AI 全链不可用」，而非继续粉饰「备用维持服务」）；
   * 备用成功即清除（充值恢复后自动回到健康态，无需人工复位）。
   */
  private async chatFallback(request: ChatRequest): Promise<ChatResponse> {
    try {
      const response = await this.fallback.chat(stripPrimaryModelOverride(request));
      this.fallbackExhaustedReason = null;
      return response;
    } catch (error) {
      if (this.shouldFallback(error)) {
        this.fallbackExhaustedReason = error instanceof Error ? error.message : String(error);
      }
      throw error;
    }
  }
}

/** 切到 DeepSeek 时清除可能指向 OpenAI 专属模型（如 gpt-* / o1 / o3 / o4）的 model 覆盖，交由备用供应商使用自身默认模型。 */
function stripPrimaryModelOverride(request: ChatRequest): ChatRequest {
  if (!request.model) return request;
  if (/^(?:gpt-|o[1-9]|chatgpt-)/i.test(request.model)) {
    const { model: _primaryModel, ...rest } = request;
    return rest;
  }
  return request;
}
