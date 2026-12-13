/**
 * HybridModelGateway —— OpenAI + DeepSeek 双供应商编排网关。
 *
 * 路由策略：
 * - 默认（hybrid 模式）：企业情报（画像/市场/供应链/采购词/获客）走 OpenAI，高频执行走 DeepSeek；
 * - routeAllOpenAiFirst 模式（MODEL_PROVIDER=openai 且配置了 DEEPSEEK_API_KEY）：全能力优先走 OpenAI；
 * - **OpenAI token/余额耗尽自动切换 DeepSeek**：当 OpenAI 抛出 `isModelQuotaExhausted`（HTTP 402 或 400/403/429 余额/配额/token 耗尽）时，
 *   自动切换至 DeepSeek 完成本次及冷却期内（默认 10 分钟）的请求，并在返回结果中诚实保留 `provider: 'deepseek'` 溯源；
 *   冷却结束后自动探测 OpenAI 是否已充值恢复。
 * - 非额度类异常（如 503 服务不可用、401 鉴权失败、普通网络/逻辑错）仍直接抛出，不静默遮蔽故障。
 */
import { isModelQuotaExhausted, shouldFallbackModelProvider } from './model-provider-error.js';
import type {
  ContentInput,
  ContentLocalizationInput,
  ContentResult,
  ConversationReplyInput,
  DiscoveryInput,
  DiscoveryResult,
  EnterpriseProfileInput,
  FollowUpInput,
  FollowUpResult,
  LocalizedContent,
  LocalizedOutreach,
  MarketAnalysisInput,
  MarketResult,
  MemorySuggestion,
  ModelGateway,
  OpportunityInput,
  OpportunityResult,
  OutreachInput,
  OutreachLocalizationInput,
  OutreachResult,
  ProfileResult,
  ReplyResult,
  ReviewInput,
  ReviewResult,
  SuggestMemoryInput,
} from './model-gateway.js';

export interface FallbackNotice {
  operation: string;
  primaryProvider: string;
  fallbackProvider: string;
  errorCode: string;
  statusCode: number | null;
  message: string;
}

export interface HybridModelGatewayOptions {
  /** 为 true 时所有能力优先走 OpenAI，仅在 OpenAI 无 tokens 时切 DeepSeek；默认 false（hybrid 混合路由）。 */
  routeAllOpenAiFirst?: boolean;
  /** OpenAI 余额耗尽后直接走 DeepSeek 的冷却窗口（毫秒），默认 10 分钟。 */
  cooldownMs?: number;
  now?: () => number;
  onRecover?: () => void;
}

export interface HybridModelGatewayStatus {
  mode: 'hybrid' | 'openai-with-deepseek-fallback';
  inFallback: boolean;
  fallbackUntil: string | null;
  lastReason: string | null;
}

export class HybridModelGateway implements ModelGateway {
  openai: ModelGateway;
  deepseek: ModelGateway;
  onFallback?: (notice: FallbackNotice) => void;
  private readonly routeAllOpenAiFirst: boolean;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onRecover?: () => void;
  private openaiFallbackUntilMs = 0;
  private wasInFallback = false;
  private lastFallbackReason: string | null = null;

  constructor(
    openai: ModelGateway,
    deepseek: ModelGateway,
    onFallback?: (notice: FallbackNotice) => void,
    options: HybridModelGatewayOptions = {},
  ) {
    this.openai = openai;
    this.deepseek = deepseek;
    if (onFallback) this.onFallback = onFallback;
    this.routeAllOpenAiFirst = options.routeAllOpenAiFirst ?? false;
    this.cooldownMs = options.cooldownMs ?? 10 * 60_000;
    this.now = options.now ?? (() => Date.now());
    if (options.onRecover) this.onRecover = options.onRecover;
  }

  getStatus(): HybridModelGatewayStatus {
    const inFallback = this.openaiFallbackUntilMs > this.now();
    return {
      mode: this.routeAllOpenAiFirst ? 'openai-with-deepseek-fallback' : 'hybrid',
      inFallback,
      fallbackUntil: inFallback ? new Date(this.openaiFallbackUntilMs).toISOString() : null,
      lastReason: this.lastFallbackReason,
    };
  }

  /** 同步来自同进程对话容灾层（FallbackChatProvider）的 OpenAI 余额耗尽信号，避免工作流重复失败后再切。 */
  markQuotaExhausted(reason: string, cooldownUntilMs?: number): void {
    const until = cooldownUntilMs ?? this.now() + this.cooldownMs;
    if (until > this.openaiFallbackUntilMs) {
      this.openaiFallbackUntilMs = until;
      this.lastFallbackReason = reason;
      this.wasInFallback = true;
    }
  }

  generateEnterpriseProfile(input: EnterpriseProfileInput): Promise<ProfileResult> {
    return this.withOpenAiQuotaFallback(
      '企业画像',
      () => this.openai.generateEnterpriseProfile(input),
      () => this.deepseek.generateEnterpriseProfile(input),
    );
  }

  generateMarketAnalysis(input: MarketAnalysisInput): Promise<MarketResult> {
    return this.withOpenAiQuotaFallback(
      '市场分析',
      () => this.openai.generateMarketAnalysis(input),
      () => this.deepseek.generateMarketAnalysis(input),
    );
  }

  searchSupply(input: Parameters<NonNullable<ModelGateway['searchSupply']>>[0]) {
    if (!this.openai.searchSupply && !this.deepseek.searchSupply) throw new Error('未启用供应链联网研究');
    return this.withOpenAiQuotaFallback(
      '供应链联网研究',
      () => {
        if (!this.openai.searchSupply) throw new Error('未启用供应链联网研究');
        return this.openai.searchSupply(input);
      },
      () => {
        if (!this.deepseek.searchSupply) throw new Error('DeepSeek 网关未启用供应链联网研究');
        return this.deepseek.searchSupply(input);
      },
    );
  }

  translateProcurementTerms(input: Parameters<NonNullable<ModelGateway['translateProcurementTerms']>>[0]): Promise<Record<string, string>> {
    return this.withOpenAiQuotaFallback(
      '采购词翻译',
      () => this.openai.translateProcurementTerms?.(input) ?? Promise.resolve({}),
      () => this.deepseek.translateProcurementTerms?.(input) ?? Promise.resolve({}),
    );
  }

  discoverBuyers(input: DiscoveryInput): Promise<DiscoveryResult> {
    return this.withOpenAiQuotaFallback(
      '客户发现',
      () => this.openai.discoverBuyers(input),
      () => this.deepseek.discoverBuyers(input),
    );
  }

  generateOutreachDraft(input: OutreachInput): Promise<OutreachResult> {
    if (!this.routeAllOpenAiFirst) return this.deepseek.generateOutreachDraft(input);
    return this.withOpenAiQuotaFallback(
      '开发信起草',
      () => this.openai.generateOutreachDraft(input),
      () => this.deepseek.generateOutreachDraft(input),
    );
  }

  localizeOutreachDraft(input: OutreachLocalizationInput): Promise<LocalizedOutreach> {
    if (!this.routeAllOpenAiFirst) return this.deepseek.localizeOutreachDraft(input);
    return this.withOpenAiQuotaFallback(
      '开发信本地化',
      () => this.openai.localizeOutreachDraft(input),
      () => this.deepseek.localizeOutreachDraft(input),
    );
  }

  suggestMemory(input: SuggestMemoryInput): Promise<MemorySuggestion[]> {
    if (!this.routeAllOpenAiFirst) {
      if (!this.deepseek.suggestMemory) throw new Error('DeepSeek 网关未实现 suggestMemory');
      return this.deepseek.suggestMemory(input);
    }
    return this.withOpenAiQuotaFallback(
      '客户记忆建议',
      () => {
        if (!this.openai.suggestMemory) throw new Error('OpenAI 网关未实现 suggestMemory');
        return this.openai.suggestMemory(input);
      },
      () => {
        if (!this.deepseek.suggestMemory) throw new Error('DeepSeek 网关未实现 suggestMemory');
        return this.deepseek.suggestMemory(input);
      },
    );
  }

  generateConversationReply(input: ConversationReplyInput): Promise<ReplyResult> {
    if (!this.routeAllOpenAiFirst) return this.deepseek.generateConversationReply(input);
    return this.withOpenAiQuotaFallback(
      '客户回复起草',
      () => this.openai.generateConversationReply(input),
      () => this.deepseek.generateConversationReply(input),
    );
  }

  generateFollowUpAnalysis(input: FollowUpInput): Promise<FollowUpResult> {
    if (!this.routeAllOpenAiFirst) return this.deepseek.generateFollowUpAnalysis(input);
    return this.withOpenAiQuotaFallback(
      '跟进分析',
      () => this.openai.generateFollowUpAnalysis(input),
      () => this.deepseek.generateFollowUpAnalysis(input),
    );
  }

  assessOpportunity(input: OpportunityInput): Promise<OpportunityResult> {
    if (!this.routeAllOpenAiFirst) return this.deepseek.assessOpportunity(input);
    return this.withOpenAiQuotaFallback(
      '商机评估',
      () => this.openai.assessOpportunity(input),
      () => this.deepseek.assessOpportunity(input),
    );
  }

  analyzeReview(input: ReviewInput): Promise<ReviewResult> {
    if (!this.routeAllOpenAiFirst) return this.deepseek.analyzeReview(input);
    return this.withOpenAiQuotaFallback(
      '复盘分析',
      () => this.openai.analyzeReview(input),
      () => this.deepseek.analyzeReview(input),
    );
  }

  generateContent(input: ContentInput): Promise<ContentResult> {
    if (!this.routeAllOpenAiFirst) return this.deepseek.generateContent(input);
    return this.withOpenAiQuotaFallback(
      '内容生成',
      () => this.openai.generateContent(input),
      () => this.deepseek.generateContent(input),
    );
  }

  localizeContent(input: ContentLocalizationInput): Promise<LocalizedContent> {
    if (!this.routeAllOpenAiFirst) return this.deepseek.localizeContent(input);
    return this.withOpenAiQuotaFallback(
      '内容本地化',
      () => this.openai.localizeContent(input),
      () => this.deepseek.localizeContent(input),
    );
  }

  /** OpenAI 仅在 token/余额/配额耗尽（isModelQuotaExhausted）时自动切换 DeepSeek，并保持冷却窗口避免重复失败。 */
  private async withOpenAiQuotaFallback<T>(operation: string, primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    if (this.openaiFallbackUntilMs > this.now()) {
      return fallback();
    }
    try {
      const result = await primary();
      if (this.wasInFallback) {
        this.wasInFallback = false;
        this.openaiFallbackUntilMs = 0;
        this.lastFallbackReason = null;
        this.onRecover?.();
      }
      return result;
    } catch (error) {
      if (!isModelQuotaExhausted(error)) throw error;
      this.openaiFallbackUntilMs = this.now() + this.cooldownMs;
      this.wasInFallback = true;
      const msg = error instanceof Error ? error.message : 'OpenAI 账户余额不足';
      this.lastFallbackReason = msg;
      const statusCode =
        typeof (error as { upstreamStatus?: unknown }).upstreamStatus === 'number'
          ? (error as { upstreamStatus: number }).upstreamStatus
          : null;
      this.onFallback?.({
        operation,
        primaryProvider: 'openai',
        fallbackProvider: 'deepseek',
        errorCode: 'QUOTA_EXHAUSTED',
        statusCode,
        message: msg,
      });
      return fallback();
    }
  }

  /**
   * 通用回退辅助 —— 旧系统保留但路由方法均不使用（不跨供应商回退）。
   * 仅在显式调用时生效：主供应商抛出 retryable 的 ModelProviderError 才回退。
   */
  async withFallback<T>(
    operation: string,
    primaryProvider: string,
    fallbackProvider: string,
    primary: () => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> {
    try {
      return await primary();
    } catch (error) {
      if (!shouldFallbackModelProvider(error)) throw error;
      const providerError = error as {
        failureKind?: unknown;
        code?: unknown;
        upstreamStatus?: unknown;
        statusCode?: unknown;
        message?: unknown;
      };
      this.onFallback?.({
        operation,
        primaryProvider,
        fallbackProvider,
        errorCode:
          typeof providerError.failureKind === 'string'
            ? providerError.failureKind
            : typeof providerError.code === 'string'
              ? providerError.code
              : 'UNKNOWN_PROVIDER_ERROR',
        statusCode:
          typeof providerError.upstreamStatus === 'number'
            ? providerError.upstreamStatus
            : typeof providerError.statusCode === 'number'
              ? providerError.statusCode
              : null,
        message: typeof providerError.message === 'string' ? providerError.message : '模型供应商调用失败',
      });
      return fallback();
    }
  }
}
