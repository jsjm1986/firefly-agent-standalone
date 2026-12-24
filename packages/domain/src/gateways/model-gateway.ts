/**
 * ModelGateway 接口（TS 化，对齐架构契约 5.4 节，方法名与旧系统语义一致）。
 *
 * 注意（与契约文档的差异）：契约 5.4 写作 generateFollowUpPlan/generateReview，
 * 旧系统实现与 hybrid 路由锁定测试使用 generateFollowUpAnalysis/analyzeReview ——
 * 本接口以旧系统实现名为准。
 */
import type {
  ContentGeneration,
  ConversationReply,
  InquiryAssessment,
  DiscoveryGeneration,
  FollowUpAnalysis,
  MarketGeneration,
  OpportunityAssessment,
  OutreachGeneration,
  OutreachLocalization,
  ProfileGeneration,
  ReviewAnalysis,
} from '../schemas/index.js';
import type { ScreenshotParseInput, ScreenshotParseResult } from './conversation-screenshot-parser.js';

/** 模型输出统一携带的溯源信息。 */
export interface ModelProvenance {
  provider: string;
  model: string;
  /** live=真实模型；simulated=本地模拟；curated-demo=受控演示 */
  mode: string;
}

export type ProfileResult = ProfileGeneration & ModelProvenance;
export type MarketResult = MarketGeneration & ModelProvenance;

export interface DiscoveredLead extends Record<string, unknown> {
  legalName: string;
  domain?: string | null;
  countryCode: string;
  buyerType: string;
  dedupeKey?: string;
}
export type DiscoveryResult = { leads: DiscoveredLead[]; sourceWarning?: string } & ModelProvenance;

export type OutreachResult = OutreachGeneration & ModelProvenance;
export type LocalizedOutreach = OutreachLocalization & ModelProvenance;
export type ReplyResult = ConversationReply & ModelProvenance;
export type FollowUpResult = FollowUpAnalysis & ModelProvenance;
export type OpportunityResult = OpportunityAssessment & ModelProvenance;
export type ReviewResult = ReviewAnalysis & ModelProvenance;
export type InquiryResult = InquiryAssessment & ModelProvenance;
export type ContentResult = ContentGeneration & ModelProvenance;
export type LocalizedContent = ContentGeneration & ModelProvenance;

export interface MemorySuggestion {
  sourceMessageId: string;
  kind: '需求' | '异议' | '采购周期' | '决策链' | '我方承诺' | '客户承诺' | '待确认';
  text: string;
  quote: string;
}

/* ------- 输入类型（结构化关键字段 + 透传扩展） ------- */

export interface CompanyRef extends Record<string, unknown> {
  displayName?: string;
  legalName?: string;
}

export interface SourceRef extends Record<string, unknown> {
  id: string;
  title?: string;
  kind?: string;
  extractedText: string;
}

export interface ClaimRef extends Record<string, unknown> {
  id: string;
  claimText?: string;
  status?: string;
}

export interface CustomerRef extends Record<string, unknown> {
  id?: string;
  legalName: string;
  buyerType?: string;
  countryCode?: string;
  domain?: string | null;
  contacts?: Array<Record<string, unknown> & { fullName?: string }>;
  profile?: Record<string, unknown>;
}

export interface ChannelRef extends Record<string, unknown> {
  id?: string;
  type: string;
}

export interface MessageRef extends Record<string, unknown> {
  id?: string;
  direction?: string;
  channelType?: string;
  originalText?: string;
  chineseText?: string;
  occurredAt?: string;
}

export interface EnterpriseProfileInput {
  company: CompanyRef;
  sources: SourceRef[];
  /** fake 网关用于确定性识别的拼接文本 */
  sourceText: string;
  passages?: Array<{ sourceId: string; ordinal: number; content: string }>;
}

export type PublicResearchEvidence = {
  title: string;
  url: string;
  excerpt: string;
  countryCode?: string;
  publishedAt?: string;
  type?: string;
};

export type PublicResearchTerm = { field: 'PRODUCT' | 'APPLICATION' | 'SPECIFICATION'; text: string };

export interface MarketAnalysisInput {
  company: CompanyRef;
  profile: { profile: unknown } & Record<string, unknown>;
  approvedClaims: ClaimRef[];
  scope: Record<string, unknown>;
  publicEvidence?: PublicResearchEvidence[];
  publicTerms?: PublicResearchTerm[];
}

export interface DiscoveryInput {
  company: CompanyRef;
  profile: { profile: unknown } & Record<string, unknown>;
  marketAnalysis?: unknown;
  mode?: string;
  criteria?: Record<string, unknown>;
  publicEvidence?: PublicResearchEvidence[];
  publicTerms?: PublicResearchTerm[];
  supplement?: {
    newBuyersNeeded: number;
    knownBuyers: Array<{ name: string; domain?: string; missing: string[] }>;
  };
  targetCount: number;
}

export interface OutreachInput {
  company: CompanyRef;
  profile: unknown;
  approvedClaims: Array<ClaimRef & { claimText?: string }>;
  customer: CustomerRef;
  channel: ChannelRef;
  targetLanguage: string;
}

export interface OutreachLocalizationInput {
  channelType: string;
  targetLanguage: string;
  chineseText: string;
  previousSubject?: string | null;
  /** 企业对外贸易英文/外文注册名（画像 companyIdentity.foreignTradeName）。缺失时本地化保留中文原名，严禁音译。 */
  foreignTradeName?: string | null;
}

export interface ConversationReplyInput extends OutreachInput {
  messages: MessageRef[];
  /**
   * 运营人员指定的本次去信目的与业务事实（中文自由文本，如「催收尾款：订单 PI-2026-038 尾款 41510.40 美元已逾期」）。
   * 存在时本次为主动去信而非被动回复——模型围绕 purpose 成稿，其中金额单号等事实逐字采用、不得新增数字；
   * 缺失时按会话语境常规回复。该字段是 ad-hoc 履约去信（催款/发货通知/单证传递）落入结构化复核管道的唯一上下文通道。
   */
  purpose?: string;
}

export interface FollowUpInput {
  company: CompanyRef;
  profile: unknown;
  approvedClaims: ClaimRef[];
  customer: CustomerRef;
  conversation: { state?: string } & Record<string, unknown>;
  messages: MessageRef[];
  latestReplyDraft: {
    communicationSummary?: string;
    missingInformation?: string[];
    recommendedNextAction?: string;
  } | null;
  knownEnterpriseSignal: { text: string; observedAt?: string | null; source?: string } | null;
  deterministicContext: {
    reason: string;
    priority: string;
    dueAt?: string | null;
    suggestedChannelType?: string | null;
    now?: string;
  };
}

export interface OpportunityInput {
  company: CompanyRef;
  profile: unknown;
  approvedClaims: ClaimRef[];
  customer: CustomerRef & {
    contacts?: Array<Record<string, unknown> & { fullName?: string; jobTitle?: string; verificationStatus?: string }>;
  };
  conversation: Record<string, unknown>;
  messages: MessageRef[];
}

export interface ReviewInput {
  metrics: {
    discovered?: number;
    collected?: number;
    outreachExecuted?: number;
    customersReplied?: number;
    opportunitiesCreated?: number;
    unavailableMetrics?: string[];
    [key: string]: unknown;
  };
  rawStageLosses: Array<{ stage: string; count: number; explanation?: string }>;
  [key: string]: unknown;
}

export interface ContentInput {
  approvedClaims: Array<ClaimRef & { claimText?: string }>;
  assets: unknown[];
  format: 'VIDEO' | 'IMAGE' | 'ARTICLE';
  platform: string;
  audience?: string;
  targetLanguage: string;
  [key: string]: unknown;
}

export interface ContentLocalizationInput {
  chineseTitle: string;
  chineseBody: string;
  visualBrief: string;
  storyboard: Array<{ order: number; durationSeconds: number; visual: string; onScreenText: string; voiceover: string }>;
  callToAction: string;
  targetLanguage: string;
  [key: string]: unknown;
}

export interface SuggestMemoryInput {
  messages: Array<{ id: string; originalText?: string } & Record<string, unknown>>;
  [key: string]: unknown;
}

/** harness 会话主循环通用对话接口（OpenAI 兼容 tool calling）。 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export interface ChatTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatResult {
  content: string | null;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  model: string;
  provider: string;
}

export type SupplySearchInput = {
  product: string;
  projects: {
    country: string;
    buyer: string;
    noticeId: string;
    title: string;
    companies: string[];
    previousNotices?: string[];
    previousTitles?: string[];
  }[];
};
/** 询盘意向评估输入：会话级派生事实，模型只读不写。 */
export interface InquiryInput {
  customer: { legalName: string; countryCode: string; buyerType: string };
  channelType: string;
  /** 按时间正序的会话消息（原文+译文），截断至最近 30 封。 */
  messages: { direction: string; originalText: string; chineseText: string | null; occurredAt: string }[];
  /** 是否已有在飞商机（影响 heat 判定的诚实锚点）。 */
  activeOpportunity: boolean;
}

export interface ModelGateway {
  searchSupply?(
    input: SupplySearchInput,
  ): Promise<{ outputText: string; sourceUrls: Set<string>; awardPages?: { url: string; text: string }[] }>;
  generateEnterpriseProfile(input: EnterpriseProfileInput): Promise<ProfileResult>;
  generateMarketAnalysis(input: MarketAnalysisInput): Promise<MarketResult>;
  translateProcurementTerms?(input: {
    product: string;
    publicTerms: PublicResearchTerm[];
    countryCodes: string[];
  }): Promise<Record<string, string>>;
  discoverBuyers(input: DiscoveryInput): Promise<DiscoveryResult>;
  generateOutreachDraft(input: OutreachInput): Promise<OutreachResult>;
  localizeOutreachDraft(input: OutreachLocalizationInput): Promise<LocalizedOutreach>;
  generateConversationReply(input: ConversationReplyInput): Promise<ReplyResult>;
  generateFollowUpAnalysis(input: FollowUpInput): Promise<FollowUpResult>;
  assessOpportunity(input: OpportunityInput): Promise<OpportunityResult>;
  assessInquiry(input: InquiryInput): Promise<InquiryResult>;
  analyzeReview(input: ReviewInput): Promise<ReviewResult>;
  generateContent(input: ContentInput): Promise<ContentResult>;
  localizeContent(input: ContentLocalizationInput): Promise<LocalizedContent>;
  /** 仅 openai/deepseek 实现提供；fake 未实现时按 undefined 处理（与旧系统一致）。 */
  suggestMemory?(input: SuggestMemoryInput): Promise<MemorySuggestion[]>;
  /**
   * 会话截图视觉解析（契约 5.4 可选方法）。
   * 旧系统由独立的 ConversationScreenshotParser（DeepSeek 视觉模型）承担，不走网关；
   * 新系统允许网关直接提供该能力，fake 实现为确定性模拟输出，供测试与 demo。
   */
  parseConversationScreenshot?(input: ScreenshotParseInput): Promise<ScreenshotParseResult>;
  /** harness 会话主循环通用对话（OpenAI 兼容 tool calling）；fake 为规则式假 agent。 */
  chat?(messages: ChatMessage[], tools: ChatTool[], opts?: { model?: string }): Promise<ChatResult>;
}
