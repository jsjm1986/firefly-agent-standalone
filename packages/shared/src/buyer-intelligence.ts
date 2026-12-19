/**
 * 潜在客户多源权威情报与定时/即时保鲜共享协议（Buyer Authority Intelligence）：
 * - 四级权威可信度分级：
 *   T1_OFFICIAL（官方工商/GLEIF LEI/政府招采/SEC/Wikidata）
 *   T2_FIRST_PARTY（客户官网关键路径深抓 + RDAP 域名年限 + DNS MX/SPF/DMARC 存活体检）
 *   T3_COMMERCIAL（可插拔商业库：Apollo / Hunter / Panjiva / Companies House / SAM.gov）
 *   T4_WEB_SIGNAL（公开权威新闻 RSS 与带原文出处的联网信号）
 * - 分层保鲜周期：VIP/跟进中 7 天、待开发 14 天、休眠 30 天。
 */
import { z } from 'zod';

export const BUYER_SOURCE_TIERS = ['T1_OFFICIAL', 'T2_FIRST_PARTY', 'T3_COMMERCIAL', 'T4_WEB_SIGNAL'] as const;
export type BuyerSourceTier = (typeof BUYER_SOURCE_TIERS)[number];

export const BUYER_SOURCE_TIER_LABELS: Record<BuyerSourceTier, string> = {
  T1_OFFICIAL: 'T1 官方权威',
  T2_FIRST_PARTY: 'T2 官网一手',
  T3_COMMERCIAL: 'T3 商业数据',
  T4_WEB_SIGNAL: 'T4 公开动态',
};

export const BUYER_FRESHNESS_STATUSES = ['FRESH', 'AGING', 'STALE', 'NEVER_CHECKED'] as const;
export type BuyerFreshnessStatus = (typeof BUYER_FRESHNESS_STATUSES)[number];

export const BUYER_FRESHNESS_LABELS: Record<BuyerFreshnessStatus, string> = {
  FRESH: '权威新鲜',
  AGING: '临近复核',
  STALE: '待刷新',
  NEVER_CHECKED: '未核验',
};

export type BuyerEntityVerification = {
  /** 全球法人识别码（GLEIF LEI，20 位） */
  lei?: string;
  /** 本国工商/商业注册号或 SEC CIK */
  registrationId?: string;
  registrationAuthority?: string;
  /** 核验后的法定主体全称 */
  officialLegalName?: string;
  /** 存续状态：ACTIVE 存续 / INACTIVE 异常或注销 / UNKNOWN 未查到 */
  entityStatus: 'ACTIVE' | 'INACTIVE' | 'UNKNOWN';
  jurisdiction?: string;
  legalAddress?: string;
  foundedYear?: string;
  /** 直接母公司 / 最终控股集团（来自 GLEIF 或 Wikidata） */
  parentEntity?: string;
  ultimateParent?: string;
  stockTicker?: string;
  industryClassification?: string;
  employeeCount?: string;
  officialWebsite?: string;
  wikidataId?: string;
  secCik?: string;
  sources: Array<{
    tier: BuyerSourceTier;
    sourceName: string;
    url: string;
    verifiedAt: string;
  }>;
};

export type BuyerDomainHealth = {
  domain: string;
  httpAlive: boolean | null;
  httpStatus?: number | null;
  resolvedUrl?: string;
  redirectedToDifferentHost?: boolean;
  /** IANA RDAP 域名注册日期（YYYY-MM-DD） */
  rdapRegisteredAt?: string;
  rdapRegistrar?: string;
  domainAgeYears?: number | null;
  mxHosts: string[];
  mailProvider?: string;
  hasSpf: boolean;
  hasDmarc: boolean;
  riskFlags: string[];
  checkedAt: string;
};

export type BuyerSupplierPortal = {
  label: string;
  url: string;
  tier: BuyerSourceTier;
  sourceName: string;
  checkedAt: string;
};

export type BuyerDiscoveredContact = {
  name?: string;
  role?: string;
  email?: string;
  phone?: string;
  channelType: 'EMAIL' | 'PHONE' | 'LINKEDIN' | 'WHATSAPP';
  isRoleAddress?: boolean;
  mxVerified?: boolean;
  emailVerified?: boolean;
  tier: BuyerSourceTier;
  sourceName: string;
  sourceUrl: string;
  verifiedAt: string;
};

export type BuyerProcurementSignal = {
  id: string;
  provider: string;
  title: string;
  countryCode: string;
  stage: string;
  publishedAt: string;
  deadline?: string;
  amountSummary?: string;
  sourceUrl: string;
  tier: BuyerSourceTier;
  checkedAt: string;
};

export type BuyerNewsSignal = {
  id: string;
  title: string;
  publisher: string;
  publishedAt?: string;
  summary?: string;
  url: string;
  tier: BuyerSourceTier;
  checkedAt: string;
};

export type BuyerIntelligenceChange = {
  id: string;
  kind:
    | 'ENTITY_VERIFIED'
    | 'ENTITY_INACTIVE_RISK'
    | 'NEW_TENDER'
    | 'NEW_PORTAL'
    | 'NEW_CONTACT'
    | 'NEW_NEWS'
    | 'DOMAIN_RISK'
    | 'DOMAIN_REDIRECT';
  severity: 'HIGH' | 'MEDIUM' | 'INFO';
  summary: string;
  detectedAt: string;
  sourceUrl?: string;
};

export type BuyerSourceCheckResult = {
  key: string;
  label: string;
  tier: BuyerSourceTier;
  status: 'HIT' | 'EMPTY' | 'SKIPPED' | 'ERROR';
  detail: string;
  checkedAt: string;
};

export type BuyerIntelligenceDossier = {
  customerId: string;
  legalName: string;
  countryCode: string;
  domain: string | null;
  version: number;
  /** 综合权威评分 0–100（基于 T1/T2/T3/T4 命中广度与存活健康度） */
  authorityScore: number;
  /** 最高命中权威等级 */
  highestTier: BuyerSourceTier | null;
  freshnessStatus: BuyerFreshnessStatus;
  cadenceTier: 'VIP' | 'ACTIVE' | 'DORMANT';
  refreshCadenceDays: number;
  lastRefreshedAt: string | null;
  nextRefreshAt: string | null;
  entity: BuyerEntityVerification;
  domainHealth: BuyerDomainHealth | null;
  supplierPortals: BuyerSupplierPortal[];
  discoveredContacts: BuyerDiscoveredContact[];
  procurementSignals: BuyerProcurementSignal[];
  recentNews: BuyerNewsSignal[];
  sourceChecks: BuyerSourceCheckResult[];
  recentChanges: BuyerIntelligenceChange[];
  riskAlerts: string[];
};

export type BuyerIntelligenceSummaryItem = {
  customerId: string;
  authorityScore: number;
  highestTier: BuyerSourceTier | null;
  freshnessStatus: BuyerFreshnessStatus;
  cadenceTier: 'VIP' | 'ACTIVE' | 'DORMANT';
  refreshCadenceDays: number;
  lastRefreshedAt: string | null;
  nextRefreshAt: string | null;
  entityStatus: BuyerEntityVerification['entityStatus'];
  lei?: string;
  procurementCount: number;
  newsCount: number;
  portalCount: number;
  riskAlertCount: number;
  topRiskAlert?: string;
};

/**
 * 数据源接入形态（与 tier 权威层级正交）：
 * - KEY_MISSING：需要授权密钥而服务端未配置，功能等同不可用；
 * - CONFIGURED：免 Key 或密钥已配置，但连通实测从未通过（含从未实测与最近一次实测失败）；
 * - VERIFIED：最近一次连通实测通过，可认定真实可用。
 */
export type DataSourceAccessState = 'KEY_MISSING' | 'CONFIGURED' | 'VERIFIED';

export type IntelligenceDataSourceStatus = {
  key: string;
  name: string;
  tier: BuyerSourceTier;
  category: 'LEGAL_ENTITY' | 'PROCUREMENT' | 'DOMAIN_WEB' | 'CONTACTS' | 'TRADE' | 'NEWS';
  requiresKey: boolean;
  envKey?: string;
  configured: boolean;
  coverage: string;
  description: string;
  /** 接入形态三态（叠加连通实测结果推导，见上）。 */
  accessState?: DataSourceAccessState;
  /** 公开限频约束说明（注册元数据，便于成本与节奏评估）。 */
  rateLimit?: string;
  /** 是否支持连通实测探针（能力型源无固定端点时为 false）。 */
  probeSupported?: boolean;
  /** 连通实测累计次数。 */
  probeCount?: number;
  /** 最近一次探测时间（ISO）。 */
  lastProbeAt?: string;
  /** 最近一次实测通过时间（ISO），从未通过则缺省。 */
  lastSuccessAt?: string;
  /** 最近一次实测失败时间（ISO）。 */
  lastErrorAt?: string;
  /** 最近一次失败原因摘要。 */
  lastError?: string;
  /** 最近一次探测耗时毫秒。 */
  lastLatencyMs?: number;
};

export const buyerIntelRefreshBatchSchema = z.object({
  customerIds: z.array(z.string().uuid()).max(20).optional(),
  onlyStale: z.boolean().default(true),
  limit: z.number().int().min(1).max(20).default(5),
});
