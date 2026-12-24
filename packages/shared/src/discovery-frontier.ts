/**
 * 全球非重复勘探图谱（Exploration Frontier）与潜在客户候选池（Prospect Pool）共享契约：
 *
 * 解决单次工作流反复命中老面孔的根本问题：
 * 1. 把「目标产品 × 目标国家」自动切分为 4 类正交切片（地域/州省、买方层级、应用场景、展会/协会/招采通道）
 *    以及动态生成的「雪球裂变切片」（同品牌代理 / 中标分包商 / 优质客户同类项 / 法人库分页）；
 * 2. 持久化已探索切片状态、已见域名/法人名负向排重集合（搜索前注入 -site:），确保每一轮都能挖出全新买家；
 * 3. 宽网低成本持续建池（PROSPECT_POOL）与按需深挖（Deep Enrich / 1-click 导入客户工作台）彻底解耦。
 */
import { z } from 'zod';
import type { BuyerSourceTier } from './buyer-intelligence.js';
import type { ProductOfferingMode } from './product-spec.js';

export const FRONTIER_SLICE_DIMENSIONS = [
  'GEOGRAPHY',
  'ARCHETYPE',
  'APPLICATION',
  'CHANNEL',
  'DIRECTORY_HARVEST',
  'REGISTRY_PAGE',
  'SNOWBALL_BRAND',
  'SNOWBALL_AWARD',
  'SNOWBALL_LOOKALIKE',
  'INVESTIGATION',
] as const;

export type FrontierSliceDimension = (typeof FRONTIER_SLICE_DIMENSIONS)[number];

export const FRONTIER_SLICE_DIMENSION_LABELS: Record<FrontierSliceDimension, string> = {
  GEOGRAPHY: '地域工业带',
  ARCHETYPE: '买方层级角色',
  APPLICATION: '细分应用场景',
  CHANNEL: '垂直商业通道',
  DIRECTORY_HARVEST: '展会与协会名录',
  REGISTRY_PAGE: '全球法人库翻页',
  SNOWBALL_BRAND: '雪球·同品牌代理',
  SNOWBALL_AWARD: '雪球·中标分包链',
  SNOWBALL_LOOKALIKE: '雪球·同类买方扩展',
  INVESTIGATION: 'Harness 自主调查',
};

export const FRONTIER_SLICE_STATUSES = ['PENDING', 'EXPLORED', 'EXHAUSTED'] as const;
export type FrontierSliceStatus = (typeof FRONTIER_SLICE_STATUSES)[number];

export const FRONTIER_SLICE_STATUS_LABELS: Record<FrontierSliceStatus, string> = {
  PENDING: '待勘探',
  EXPLORED: '已勘探',
  EXHAUSTED: '已挖透',
};

export type DiscoveryFrontierSlice = {
  id: string;
  dimension: FrontierSliceDimension;
  label: string;
  sublabel: string;
  queryHint: string;
  status: FrontierSliceStatus;
  roundExplored?: number;
  newProspectsFound: number;
  totalHits: number;
  exploredAt?: string;
  pageCursor?: number;
  snowballSeed?: {
    companyName: string;
    domain?: string;
    hint?: string;
  };
};

export const PROSPECT_POOL_STATUSES = ['NEW', 'ENRICHED', 'PROMOTED', 'DISMISSED'] as const;
export type ProspectPoolStatus = (typeof PROSPECT_POOL_STATUSES)[number];

export const PROSPECT_POOL_STATUS_LABELS: Record<ProspectPoolStatus, string> = {
  NEW: '待深挖',
  ENRICHED: '已深挖验真',
  PROMOTED: '已入客户台',
  DISMISSED: '已永久排除',
};

export const AI_BUYER_VERDICTS = [
  'QUALIFIED_BUYER',
  'POTENTIAL_PARTNER',
  'COMPETITOR',
  'UPSTREAM_SUPPLIER',
  'IRRELEVANT',
  'UNVERIFIED',
] as const;
export type AiBuyerVerdict = (typeof AI_BUYER_VERDICTS)[number];

export const AI_BUYER_VERDICT_LABELS: Record<AiBuyerVerdict, string> = {
  QUALIFIED_BUYER: '高潜需求买家',
  POTENTIAL_PARTNER: '潜在渠道/伙伴',
  COMPETITOR: '同行竞争对手',
  UPSTREAM_SUPPLIER: '上游供应商',
  IRRELEVANT: '无关企业',
  UNVERIFIED: '待AI研判',
};

export const AI_BUYER_ARCHETYPE_CATEGORIES = [
  'END_USER',
  'OEM_INTEGRATOR',
  'DISTRIBUTOR_IMPORTER',
  'PROJECT_CONTRACTOR',
  'SERVICE_PROVIDER',
] as const;
export type AiBuyerArchetypeCategory = (typeof AI_BUYER_ARCHETYPE_CATEGORIES)[number];

export const AI_BUYER_ARCHETYPE_CATEGORY_LABELS: Record<AiBuyerArchetypeCategory, string> = {
  END_USER: '直接终端买方',
  OEM_INTEGRATOR: '下游配套 / OEM',
  DISTRIBUTOR_IMPORTER: '本地进口 / 经销',
  PROJECT_CONTRACTOR: '工程总包 / 集成',
  SERVICE_PROVIDER: '运维 / 服务商',
};

export type AiBuyerArchetype = {
  id: string;
  roleName: string;
  category: AiBuyerArchetypeCategory;
  buyerTier: string;
  whyTheyBuy: string;
  typicalPainPoint: string;
  outreachAngle: string;
  nativeSearchQueries: string[];
};

export type AiDemandBlueprint = {
  generatedBy: 'AI' | 'FALLBACK';
  profileFingerprint: string;
  companyPositioningSummary: string;
  demandChainSummary: string;
  buyerArchetypes: AiBuyerArchetype[];
  applicationNiches: Array<{
    label: string;
    rationale: string;
    searchQuery: string;
  }>;
  directoryQueries: Array<{
    label: string;
    searchQuery: string;
  }>;
  competitorAndNoiseSignals: {
    competitorIndicators: string[];
    upstreamIndicators: string[];
    noiseKeywords: string[];
  };
  gleifEntityTerms: string[];
  generatedAt: string;
};

export type AiMarketOpportunityItem = {
  countryCode: string;
  countryNameZh: string;
  countryNameEn: string;
  fitScore: number;
  entryDifficulty: 'EASY' | 'MEDIUM' | 'HARD';
  whyThisMarket: string;
  idealBuyerTypes: string[];
  firstOrderStrategy: string;
  complianceWatchouts: string[];
  estimatedCycle: string;
};

export type AiMarketOpportunityRecommendation = {
  companySummary: string;
  productName: string;
  offeringMode: ProductOfferingMode;
  industryLabel: string;
  profileFingerprint: string;
  generatedBy: 'AI' | 'FALLBACK';
  recommendedMarkets: AiMarketOpportunityItem[];
  generatedAt: string;
};

export type ProspectDiscoveredContact = {
  kind: 'EMAIL' | 'PHONE' | 'ZALO' | 'WHATSAPP';
  value: string;
  /** 联系人姓名（公开页面实载，如 "Thomas Weber"）——无名纯通道缺失。 */
  name?: string;
  /** 职位/角色描述（如 "Purchasing Manager" 或提取器的职能标注）。 */
  role?: string;
  /** 发现出处——仅供人工核对，不代表渠道已确认。 */
  sourceUrl?: string;
};

export type ProspectPoolItem = {
  id: string;
  legalName: string;
  countryCode: string;
  domain?: string;
  websiteUrl?: string;
  lei?: string;
  registrationId?: string;
  city?: string;
  buyerRole?: string;
  sliceId: string;
  sliceDimension: FrontierSliceDimension;
  sliceLabel: string;
  discoveryRound: number;
  sourceTier: BuyerSourceTier;
  sourceName: string;
  sourceUrl: string;
  summary: string;
  evidenceExcerpt: string;
  matchScore: number;
  authorityScore: number;
  mxVerified?: boolean | null;
  httpAlive?: boolean | null;
  mailProvider?: string;
  discoveredEmails?: string[];
  /** 官网公开电话/Zalo 号码（E.164 风格归一化数字串）——越南等市场电话文化优先于邮箱。 */
  discoveredPhones?: string[];
  /**
   * 结构化决策人/联络人——深抓探针与调查回写发现的「姓名+职位+联系方式」富联系人。
   * discoveredEmails/discoveredPhones 是通道级并集（保持渠道去重语义），本字段承载人的维度——
   * 入池时据此在客户工作台建树名树姓的联系人，而非只剩「企业公开联络」。
   */
  discoveredContacts?: ProspectDiscoveredContact[];
  supplierPortalUrl?: string;
  snowballFrom?: string;
  aiVerdict?: AiBuyerVerdict;
  /** 批次 B（方案 4.2）：资格研判记录 ID——verdict/matchScore 的来源凭证，四入口统一资格状态的判定输入。 */
  qualificationId?: string;
  /** 批次 B（方案 4.3）：服务端统一资格状态视图——由后端装配下发，前端不得自行二次推导。 */
  qualification?: {
    status: string;
    labelZh: string;
    displayScore: number | null;
    isDirectBuyer: boolean;
    nextStepHint: string;
    /** 批次 E（方案批次 E 完成标志）：在案逐字证据摘要（维度标签→证据原文）。 */
    evidence?: Record<string, string>;
    /** 批次 E：诚实缺口清单（未知/未定位维度）。 */
    gaps?: string[];
  };
  aiBuyerCategory?: string;
  aiDemandReason?: string;
  /** BE-03 逐字锚定：demandReason 的原文证据切片（服务端校验出自取证材料，缺失即无依据）。 */
  aiEvidenceQuote?: string;
  aiOutreachAngle?: string;
  aiQualificationStage?: 'SNIPPET_AI' | 'WEBSITE_DEEP_AI' | 'HEURISTIC';
  status: ProspectPoolStatus;
  customerId?: string;
  discoveredAt: string;
  enrichedAt?: string;
  /** 升级通道：联系方式专项调查自动触发时间——一候选一生一次（去重闸）。 */
  contactInvestigationAt?: string;
  /** 升级通道：专项调查终态结果——ENRICHED 已回写联系方式 / UNAVAILABLE 公开渠道不可得 / INCONCLUSIVE 调查未竟。 */
  contactInvestigationOutcome?: 'ENRICHED' | 'UNAVAILABLE' | 'INCONCLUSIVE';
};

export type FrontierRoundLog = {
  round: number;
  executedAt: string;
  sliceIds: string[];
  sliceLabels: string[];
  newProspectsCount: number;
  duplicateSkippedCount: number;
  negativeDomainsApplied: number;
  aiFilteredCount?: number;
  aiQualifiedCount?: number;
  adaptiveSlicesAdded?: number;
  /** 本轮联网搜索切片降级记录——部分失败如实留存，全失败则整轮抛错不到此 */
  searchFailures?: string[];
  mode: 'AUTO_NEXT' | 'TARGETED_SLICE' | 'SNOWBALL';
};

export type MarketDiscoveryFrontier = {
  frontierKey: string;
  productName: string;
  offeringMode: ProductOfferingMode;
  industryLabel: string;
  countryCode: string;
  countryNameZh: string;
  countryNameEn: string;
  languageName: string;
  totalRounds: number;
  totalUniqueProspects: number;
  verifiedDomainCount: number;
  enrichedCount: number;
  promotedCount: number;
  aiFilteredOutCount?: number;
  gleifPageCursor: number;
  aiBlueprint?: AiDemandBlueprint;
  slices: DiscoveryFrontierSlice[];
  seenDomains: string[];
  seenNames: string[];
  recentRounds: FrontierRoundLog[];
  updatedAt: string;
  lastRunAt?: string;
};

export const frontierExploreRequestSchema = z.object({
  countryCode: z.string().trim().min(2).max(3),
  productName: z.string().trim().max(160).optional(),
  offeringMode: z.enum(['STANDARD_GOODS', 'CUSTOM_OEM', 'ENGINEERING_PROJECT', 'CONSUMER_GOODS', 'SOFTWARE_SERVICE']).optional(),
  industryLabel: z.string().trim().max(100).optional(),
  sliceId: z.string().trim().min(1).max(120).optional(),
  sliceCount: z.number().int().min(1).max(4).default(2),
  refreshBlueprint: z.boolean().optional(),
  snowballTarget: z
    .object({
      mode: z.enum(['SNOWBALL_BRAND', 'SNOWBALL_AWARD', 'SNOWBALL_LOOKALIKE']),
      companyName: z.string().trim().min(2).max(160),
      domain: z.string().trim().max(160).optional(),
      hint: z.string().trim().max(240).optional(),
    })
    .optional(),
});

export type FrontierExploreRequest = z.infer<typeof frontierExploreRequestSchema>;

/* ---------- 全球目标市场组合（Global Market Portfolio：249 国开放 + AI 推荐 + 人工调整 + 全球自动滚动） ---------- */

export const MARKET_ROLLOUT_MODES = ['FOCUSED', 'GLOBAL_AUTO'] as const;
export type MarketRolloutMode = (typeof MARKET_ROLLOUT_MODES)[number];

export const MARKET_ROLLOUT_MODE_LABELS: Record<MarketRolloutMode, string> = {
  FOCUSED: '定向深耕',
  GLOBAL_AUTO: '全球自动滚动拓展',
};

export const MARKET_PORTFOLIO_STATUSES = ['ACTIVE', 'PAUSED', 'EXCLUDED'] as const;
export type MarketPortfolioStatus = (typeof MARKET_PORTFOLIO_STATUSES)[number];

export const MARKET_PORTFOLIO_STATUS_LABELS: Record<MarketPortfolioStatus, string> = {
  ACTIVE: '开发中',
  PAUSED: '已暂停',
  EXCLUDED: '已排除',
};

export const MARKET_PORTFOLIO_PRIORITIES = ['HIGH', 'MEDIUM', 'LOW'] as const;
export type MarketPortfolioPriority = (typeof MARKET_PORTFOLIO_PRIORITIES)[number];

export const MARKET_PORTFOLIO_PRIORITY_LABELS: Record<MarketPortfolioPriority, string> = {
  HIGH: '高优先',
  MEDIUM: '常规',
  LOW: '观察',
};

export const MARKET_PORTFOLIO_SOURCES = ['USER', 'AI_RECOMMENDED', 'REPORT', 'GLOBAL_ROLLOUT'] as const;
export type MarketPortfolioSource = (typeof MARKET_PORTFOLIO_SOURCES)[number];

export const MARKET_PORTFOLIO_SOURCE_LABELS: Record<MarketPortfolioSource, string> = {
  USER: '手动添加',
  AI_RECOMMENDED: '采纳 AI 推荐',
  REPORT: '市场报告选定',
  GLOBAL_ROLLOUT: '全球自动拓展',
};

export type GlobalMarketPortfolioEntry = {
  countryCode: string;
  countryNameZh: string;
  countryNameEn: string;
  continent: string;
  region: string;
  status: MarketPortfolioStatus;
  priority: MarketPortfolioPriority;
  source: MarketPortfolioSource;
  fitScore?: number;
  note?: string;
  addedAt: string;
  updatedAt: string;
};

export type GlobalMarketPortfolio = {
  rolloutMode: MarketRolloutMode;
  /** 当 rolloutMode === 'GLOBAL_AUTO' 时限定拓展的大洲/区域；空数组表示全球不限。 */
  focusRegions: string[];
  entries: GlobalMarketPortfolioEntry[];
  maxParallelCountries: number;
  autoExpandWhenSaturated: boolean;
  version: number;
  updatedAt: string;
  updatedBy?: string;
};

export type GlobalMarketPortfolioCountryStat = {
  countryCode: string;
  totalRounds: number;
  totalUniqueProspects: number;
  promotedCount: number;
  pendingSlices: number;
  totalSlices: number;
};

export const globalMarketPortfolioMutationSchema = z.object({
  rolloutMode: z.enum(MARKET_ROLLOUT_MODES).optional(),
  focusRegions: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  maxParallelCountries: z.number().int().min(1).max(20).optional(),
  autoExpandWhenSaturated: z.boolean().optional(),
  /** 支持 ISO 两位代码、中文国名、英文国名或区域预设名（如「东南亚」「中东」「拉美」「欧洲主力」）。 */
  addCountries: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
  addPriority: z.enum(MARKET_PORTFOLIO_PRIORITIES).optional(),
  addSource: z.enum(MARKET_PORTFOLIO_SOURCES).optional(),
  addNote: z.string().trim().max(200).optional(),
  removeCountries: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
  pauseCountries: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
  resumeCountries: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
  excludeCountries: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
  unexcludeCountries: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
  setPriorities: z
    .array(
      z.object({
        country: z.string().trim().min(1).max(80),
        priority: z.enum(MARKET_PORTFOLIO_PRIORITIES),
      }),
    )
    .max(60)
    .optional(),
  setNotes: z
    .array(
      z.object({
        country: z.string().trim().min(1).max(80),
        note: z.string().trim().max(200),
      }),
    )
    .max(60)
    .optional(),
  adoptAiRecommended: z.boolean().optional(),
  productName: z.string().trim().max(160).optional(),
});

export type GlobalMarketPortfolioMutation = z.infer<typeof globalMarketPortfolioMutationSchema>;
