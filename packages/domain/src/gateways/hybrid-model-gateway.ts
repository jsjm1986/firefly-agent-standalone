/**
 * HybridModelGateway —— OpenAI + DeepSeek 双供应商编排网关。
 *
 * 路由策略：
 * - 默认（hybrid 模式）：企业情报（画像/市场/供应链/采购词/获客）走 OpenAI，高频执行走 DeepSeek；
 * - routeAllOpenAiFirst 模式（MODEL_PROVIDER=openai 且配置了 DEEPSEEK_API_KEY）：全能力优先走 OpenAI；
 * - **主供应商故障自动降级次选并留痕**（BE-10）：任一路的主供应商抛出 `shouldTriggerProviderFallback`
 *   认定的故障（额度耗尽/鉴权失效/限流/5xx/超时/断网）时，自动切换至次选完成本次及冷却期内
 *   （默认 10 分钟）的请求，降级事件经 onFallback 落台账，并在返回结果中诚实保留实际 provider 溯源；
 *   冷却结束后自动探测主供应商是否恢复，恢复经 onRecover 留痕。
 * - 请求逻辑错误（invalid_request）与输出解析失败（invalid_output）仍直接抛出——
 *   换供应商同样失败或掩盖模型行为问题，不盲目降级。
 */
import { shouldFallbackModelProvider, shouldTriggerProviderFallback } from './model-provider-error.js';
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
  InquiryInput,
  InquiryResult,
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
  failureKind: string;
  statusCode: number | null;
  message: string;
}

export interface HybridModelGatewayOptions {
  /** 为 true 时所有能力优先走 OpenAI，仅在 OpenAI 无 tokens 时切 DeepSeek；默认 false（hybrid 混合路由）。 */
  routeAllOpenAiFirst?: boolean;
  /** OpenAI 余额耗尽后直接走 DeepSeek 的冷却窗口（毫秒），默认 10 分钟。 */
  cooldownMs?: number;
  now?: () => number;
  onRecover?: (info: { primaryProvider: string }) => void;
}

export interface HybridModelGatewayLaneStatus {
  inFallback: boolean;
  fallbackUntil: string | null;
  lastReason: string | null;
}

export interface HybridModelGatewayStatus {
  mode: 'hybrid' | 'openai-with-deepseek-fallback';
  /** 任一主供应商处于降级冷却期。 */
  inFallback: boolean;
  fallbackUntil: string | null;
  lastReason: string | null;
  /** BE-10 对称降级：逐供应商车道状态。 */
  lanes: { openai: HybridModelGatewayLaneStatus; deepseek: HybridModelGatewayLaneStatus };
}

export class HybridModelGateway implements ModelGateway {
  openai: ModelGateway;
  deepseek: ModelGateway;
  onFallback?: (notice: FallbackNotice) => void;
  private readonly routeAllOpenAiFirst: boolean;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onRecover?: (info: { primaryProvider: string }) => void;
  private readonly laneState: Record<'openai' | 'deepseek', { untilMs: number; wasInFallback: boolean; lastReason: string | null }> = {
    openai: { untilMs: 0, wasInFallback: false, lastReason: null },
    deepseek: { untilMs: 0, wasInFallback: false, lastReason: null },
  };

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
    const laneView = (lane: 'openai' | 'deepseek'): HybridModelGatewayLaneStatus => {
      const state = this.laneState[lane];
      const active = state.untilMs > this.now();
      return {
        inFallback: active,
        fallbackUntil: active ? new Date(state.untilMs).toISOString() : null,
        lastReason: state.lastReason,
      };
    };
    const openai = laneView('openai');
    const deepseek = laneView('deepseek');
    const active = [openai, deepseek].filter((lane) => lane.inFallback);
    return {
      mode: this.routeAllOpenAiFirst ? 'openai-with-deepseek-fallback' : 'hybrid',
      inFallback: active.length > 0,
      fallbackUntil: active[0]?.fallbackUntil ?? null,
      lastReason: active[0]?.lastReason ?? null,
      lanes: { openai, deepseek },
    };
  }

  /** 同步来自同进程对话容灾层（FallbackChatProvider）的 OpenAI 余额耗尽信号，避免工作流重复失败后再切。 */
  markQuotaExhausted(reason: string, cooldownUntilMs?: number): void {
    const until = cooldownUntilMs ?? this.now() + this.cooldownMs;
    const lane = this.laneState.openai;
    if (until > lane.untilMs) {
      lane.untilMs = until;
      lane.lastReason = reason;
      lane.wasInFallback = true;
    }
  }

  generateEnterpriseProfile(input: EnterpriseProfileInput): Promise<ProfileResult> {
    return this.withResilience(
      '企业画像',
      'openai',
      'deepseek',
      () => this.openai.generateEnterpriseProfile(input),
      () => this.deepseek.generateEnterpriseProfile(input),
    );
  }

  generateMarketAnalysis(input: MarketAnalysisInput): Promise<MarketResult> {
    return this.withResilience(
      '市场分析',
      'openai',
      'deepseek',
      () => this.openai.generateMarketAnalysis(input),
      () => this.deepseek.generateMarketAnalysis(input),
    );
  }

  searchSupply(input: Parameters<NonNullable<ModelGateway['searchSupply']>>[0]) {
    if (!this.openai.searchSupply && !this.deepseek.searchSupply) throw new Error('未启用供应链联网研究');
    return this.withResilience(
      '供应链联网研究',
      'openai',
      'deepseek',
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
    return this.withResilience(
      '采购词翻译',
      'openai',
      'deepseek',
      () => this.openai.translateProcurementTerms?.(input) ?? Promise.resolve({}),
      () => this.deepseek.translateProcurementTerms?.(input) ?? Promise.resolve({}),
    );
  }

  discoverBuyers(input: DiscoveryInput): Promise<DiscoveryResult> {
    return this.withResilience(
      '客户发现',
      'openai',
      'deepseek',
      () => this.openai.discoverBuyers(input),
      () => this.deepseek.discoverBuyers(input),
    );
  }

  generateOutreachDraft(input: OutreachInput): Promise<OutreachResult> {
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '开发信起草',
        'deepseek',
        'openai',
        () => this.deepseek.generateOutreachDraft(input),
        () => this.openai.generateOutreachDraft(input),
      );
    return this.withResilience(
      '开发信起草',
      'openai',
      'deepseek',
      () => this.openai.generateOutreachDraft(input),
      () => this.deepseek.generateOutreachDraft(input),
    );
  }

  localizeOutreachDraft(input: OutreachLocalizationInput): Promise<LocalizedOutreach> {
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '开发信本地化',
        'deepseek',
        'openai',
        () => this.deepseek.localizeOutreachDraft(input),
        () => this.openai.localizeOutreachDraft(input),
      );
    return this.withResilience(
      '开发信本地化',
      'openai',
      'deepseek',
      () => this.openai.localizeOutreachDraft(input),
      () => this.deepseek.localizeOutreachDraft(input),
    );
  }

  suggestMemory(input: SuggestMemoryInput): Promise<MemorySuggestion[]> {
    if (!this.routeAllOpenAiFirst) {
      return this.withResilience(
        '客户记忆建议',
        'deepseek',
        'openai',
        () => {
          if (!this.deepseek.suggestMemory) throw new Error('DeepSeek 网关未实现 suggestMemory');
          return this.deepseek.suggestMemory(input);
        },
        () => {
          if (!this.openai.suggestMemory) throw new Error('OpenAI 网关未实现 suggestMemory');
          return this.openai.suggestMemory(input);
        },
      );
    }
    return this.withResilience(
      '客户记忆建议',
      'openai',
      'deepseek',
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
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '客户回复起草',
        'deepseek',
        'openai',
        () => this.deepseek.generateConversationReply(input),
        () => this.openai.generateConversationReply(input),
      );
    return this.withResilience(
      '客户回复起草',
      'openai',
      'deepseek',
      () => this.openai.generateConversationReply(input),
      () => this.deepseek.generateConversationReply(input),
    );
  }

  generateFollowUpAnalysis(input: FollowUpInput): Promise<FollowUpResult> {
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '跟进分析',
        'deepseek',
        'openai',
        () => this.deepseek.generateFollowUpAnalysis(input),
        () => this.openai.generateFollowUpAnalysis(input),
      );
    return this.withResilience(
      '跟进分析',
      'openai',
      'deepseek',
      () => this.openai.generateFollowUpAnalysis(input),
      () => this.deepseek.generateFollowUpAnalysis(input),
    );
  }

  assessOpportunity(input: OpportunityInput): Promise<OpportunityResult> {
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '商机评估',
        'deepseek',
        'openai',
        () => this.deepseek.assessOpportunity(input),
        () => this.openai.assessOpportunity(input),
      );
    return this.withResilience(
      '商机评估',
      'openai',
      'deepseek',
      () => this.openai.assessOpportunity(input),
      () => this.deepseek.assessOpportunity(input),
    );
  }

  assessInquiry(input: InquiryInput): Promise<InquiryResult> {
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '询盘意向评估',
        'deepseek',
        'openai',
        () => this.deepseek.assessInquiry(input),
        () => this.openai.assessInquiry(input),
      );
    return this.withResilience(
      '询盘意向评估',
      'openai',
      'deepseek',
      () => this.openai.assessInquiry(input),
      () => this.deepseek.assessInquiry(input),
    );
  }

  analyzeReview(input: ReviewInput): Promise<ReviewResult> {
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '复盘分析',
        'deepseek',
        'openai',
        () => this.deepseek.analyzeReview(input),
        () => this.openai.analyzeReview(input),
      );
    return this.withResilience(
      '复盘分析',
      'openai',
      'deepseek',
      () => this.openai.analyzeReview(input),
      () => this.deepseek.analyzeReview(input),
    );
  }

  generateContent(input: ContentInput): Promise<ContentResult> {
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '内容生成',
        'deepseek',
        'openai',
        () => this.deepseek.generateContent(input),
        () => this.openai.generateContent(input),
      );
    return this.withResilience(
      '内容生成',
      'openai',
      'deepseek',
      () => this.openai.generateContent(input),
      () => this.deepseek.generateContent(input),
    );
  }

  localizeContent(input: ContentLocalizationInput): Promise<LocalizedContent> {
    if (!this.routeAllOpenAiFirst)
      return this.withResilience(
        '内容本地化',
        'deepseek',
        'openai',
        () => this.deepseek.localizeContent(input),
        () => this.openai.localizeContent(input),
      );
    return this.withResilience(
      '内容本地化',
      'openai',
      'deepseek',
      () => this.openai.localizeContent(input),
      () => this.deepseek.localizeContent(input),
    );
  }

  /**
   * 对称弹性执行（BE-10）：主供应商故障（shouldTriggerProviderFallback 认定）时自动降级次选，
   * 冷却期内直走次选避免重复撞墙；恢复时清窗并经 onRecover 留痕。
   * 请求逻辑错误与输出解析失败不降级——原样抛出。
   */
  private async withResilience<T>(
    operation: string,
    primaryLabel: 'openai' | 'deepseek',
    fallbackLabel: 'openai' | 'deepseek',
    primary: () => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> {
    const lane = this.laneState[primaryLabel];
    if (lane.untilMs > this.now()) {
      return fallback();
    }
    try {
      const result = await primary();
      if (lane.wasInFallback) {
        lane.wasInFallback = false;
        lane.untilMs = 0;
        lane.lastReason = null;
        this.onRecover?.({ primaryProvider: primaryLabel });
      }
      return result;
    } catch (error) {
      if (!shouldTriggerProviderFallback(error)) throw error;
      lane.untilMs = this.now() + this.cooldownMs;
      lane.wasInFallback = true;
      const msg = error instanceof Error ? error.message : `${primaryLabel} 供应商调用失败`;
      lane.lastReason = msg;
      const statusCode =
        typeof (error as { upstreamStatus?: unknown }).upstreamStatus === 'number'
          ? (error as { upstreamStatus: number }).upstreamStatus
          : null;
      const failureKind =
        typeof (error as { failureKind?: unknown }).failureKind === 'string' ? (error as { failureKind: string }).failureKind : '';
      const quota = (error as { quotaExhausted?: unknown }).quotaExhausted === true;
      this.onFallback?.({
        operation,
        primaryProvider: primaryLabel,
        fallbackProvider: fallbackLabel,
        errorCode: quota ? 'QUOTA_EXHAUSTED' : failureKind ? `PROVIDER_${failureKind.toUpperCase()}` : 'PROVIDER_UNAVAILABLE',
        failureKind,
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
        failureKind: typeof providerError.failureKind === 'string' ? providerError.failureKind : '',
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
