import { paidLookup } from './enrichment-budget.js';
/**
 * 潜在客户多源权威情报与定期/即时保鲜引擎（BUYER_INTELLIGENCE）：
 * 1. 统一调度 T1（GLEIF LEI / Wikidata / SEC EDGAR / UK Companies House / 官方招采反查）
 *    + T2（RDAP 域龄 / DNS MX·SPF·DMARC / 官网关键路径深抓）
 *    + T3（可插拔商业源 Apollo / Hunter / Panjiva）
 *    + T4（公开权威新闻 RSS）+ 既有 PROCUREMENT_WATCH 招采沉淀回流；
 * 2. 计算透明权威评分（0-100）、分层新鲜度（VIP 7天 / 待开发 14天 / 休眠 30天）与增量变更 diff；
 * 3. 自动反哺单客 AI 作业档案（BUYER_AI_BRIEF.hookPoints / riskRedlines，永不覆盖人工锁改字段）、
 *    自动补充核验渠道与缺失官网域名、并对高价值动态（新招标/注销风险/域名失联）主动播报至主对话。
 */
import { createHash } from 'node:crypto';
import { isExerciseCustomer } from '../db/customer-counting.js';
import {
  AppError,
  type BuyerDiscoveredContact,
  type BuyerFreshnessStatus,
  type BuyerIntelligenceChange,
  type BuyerIntelligenceDossier,
  type BuyerIntelligenceSummaryItem,
  type BuyerProcurementSignal,
  type BuyerSourceTier,
  type IntelligenceDataSourceStatus,
  type Principal,
  type ProcurementWatch,
} from '@firefly/shared';
import {
  SafeWebsiteSourceFetcher,
  cleanDomainHost,
  isStrongNameMatch,
  probeBuyerAuthoritativeSources,
  type BuyerDnsResolver,
  type BuyerWebsiteReader,
  type BuyerContactExtractor,
} from '@firefly/domain';
import type { Customer, Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { licensedConfigured } from '../env.js';
import { createEnrichmentClient, type EnrichmentClient } from './enrichment-pipeline.js';
import { BUYER_AI_BRIEF_KIND, formatBuyerAiBriefForAi, getBuyerAiBrief } from './buyer-ai-brief.js';
import { announceToMainThread, type AnnounceDeps } from './announce.js';

export const BUYER_INTEL_KIND = 'BUYER_INTELLIGENCE';
const AUTOPILOT_POLICY_KIND = 'AUTOPILOT_POLICY';
const AUTOPILOT_POLICY_KEY = 'primary';
const INTEL_DAILY_PREFIX = 'intel-daily:';

export type BuyerIntelDeps = {
  repository: Repository;
  env: ServerEnv;
  fetchFn?: typeof fetch;
  dnsResolver?: BuyerDnsResolver;
  websiteReader?: BuyerWebsiteReader;
  contactExtractor?: BuyerContactExtractor;
  enrichmentClient?: EnrichmentClient;
  announce?: AnnounceDeps;
};

type CadenceConfig = { vip: number; active: number; dormant: number };

const DEFAULT_CADENCE: CadenceConfig = { vip: 7, active: 14, dormant: 30 };

const inflightIntelKeys = new Set<string>();

async function loadCadenceConfig(repo: Repository, p: Principal, companyId: string): Promise<CadenceConfig> {
  const rows = await repo.listWorkspaceRecords(p, companyId, AUTOPILOT_POLICY_KIND, AUTOPILOT_POLICY_KEY).catch(() => []);
  const raw = rows.find((r) => r.recordKey === AUTOPILOT_POLICY_KEY)?.data?.['intelCadenceDays'] as Partial<CadenceConfig> | undefined;
  return {
    vip: typeof raw?.vip === 'number' && raw.vip >= 1 ? raw.vip : DEFAULT_CADENCE.vip,
    active: typeof raw?.active === 'number' && raw.active >= 1 ? raw.active : DEFAULT_CADENCE.active,
    dormant: typeof raw?.dormant === 'number' && raw.dormant >= 1 ? raw.dormant : DEFAULT_CADENCE.dormant,
  };
}

function classifyCadenceTier(customer: Customer, isVipBrief: boolean, hasActiveOpportunity: boolean): 'VIP' | 'ACTIVE' | 'DORMANT' {
  if (isVipBrief || hasActiveOpportunity || customer.status === 'ACTIVE' || customer.status === 'IN_CONVERSATION') {
    return 'VIP';
  }
  if (customer.status === 'READY_FOR_OUTREACH' || customer.status === 'VERIFYING') {
    return 'ACTIVE';
  }
  return 'DORMANT';
}

export function computeFreshness(
  lastRefreshedAt: string | null,
  cadenceDays: number,
  nowMs = Date.now(),
): { freshnessStatus: BuyerFreshnessStatus; nextRefreshAt: string | null } {
  if (!lastRefreshedAt) return { freshnessStatus: 'NEVER_CHECKED', nextRefreshAt: null };
  const lastMs = Date.parse(lastRefreshedAt);
  if (!Number.isFinite(lastMs)) return { freshnessStatus: 'NEVER_CHECKED', nextRefreshAt: null };
  const ageDays = (nowMs - lastMs) / 86_400_000;
  const nextRefreshAt = new Date(lastMs + cadenceDays * 86_400_000).toISOString();
  if (ageDays >= cadenceDays) return { freshnessStatus: 'STALE', nextRefreshAt };
  if (ageDays >= cadenceDays * 0.75) return { freshnessStatus: 'AGING', nextRefreshAt };
  return { freshnessStatus: 'FRESH', nextRefreshAt };
}

function computeAuthorityScore(
  dossier: Pick<
    BuyerIntelligenceDossier,
    'entity' | 'domainHealth' | 'supplierPortals' | 'discoveredContacts' | 'procurementSignals' | 'recentNews' | 'sourceChecks'
  >,
  existingVerifiedChannelsCount: number,
): { score: number; highestTier: BuyerSourceTier | null; riskAlerts: string[] } {
  let score = 0;
  const riskAlerts: string[] = [];

  const hasT1Entity = Boolean(dossier.entity.lei || dossier.entity.registrationId || dossier.entity.secCik || dossier.entity.wikidataId);
  if (hasT1Entity) score += 25;

  const dh = dossier.domainHealth;
  if (dh) {
    if (dh.mxHosts.length > 0 && dh.httpAlive !== false) score += 20;
    else if (dh.mxHosts.length > 0 || dh.httpAlive === true) score += 10;
    if (dh.domainAgeYears != null && dh.domainAgeYears >= 1) score += 5;
    for (const flag of dh.riskFlags) riskAlerts.push(flag);
  }

  const webHit = dossier.sourceChecks.some((c) => c.key === 'official_website' && c.status === 'HIT');
  if (webHit) score += 15;

  if (dossier.procurementSignals.length > 0) score += 15;
  if (dossier.discoveredContacts.length > 0 || dossier.supplierPortals.length > 0 || existingVerifiedChannelsCount > 0) score += 12;
  if (dossier.recentNews.length > 0 || dossier.sourceChecks.some((c) => c.tier === 'T3_COMMERCIAL' && c.status === 'HIT')) score += 8;

  if (dossier.entity.entityStatus === 'INACTIVE') {
    riskAlerts.unshift('官方注册库显示该企业状态异常或已注销，请人工复核后再决定是否联系！');
    score = Math.min(score, 25);
  }

  const highestTier: BuyerSourceTier | null =
    hasT1Entity || dossier.procurementSignals.some((p) => p.tier === 'T1_OFFICIAL')
      ? 'T1_OFFICIAL'
      : webHit || Boolean(dh && (dh.mxHosts.length > 0 || dh.httpAlive))
        ? 'T2_FIRST_PARTY'
        : dossier.sourceChecks.some((c) => c.tier === 'T3_COMMERCIAL' && c.status === 'HIT')
          ? 'T3_COMMERCIAL'
          : dossier.recentNews.length > 0
            ? 'T4_WEB_SIGNAL'
            : null;

  return { score: Math.min(100, Math.max(0, score)), highestTier, riskAlerts: [...new Set(riskAlerts)].slice(0, 8) };
}

/** 列出当前系统全部 T1/T2/T3/T4 权威数据源的接入与可用状态（供设置页与对话透明展示）。 */
export function listIntelligenceDataSources(env: ServerEnv): IntelligenceDataSourceStatus[] {
  return [
    {
      key: 'deepseek_web_search',
      name: 'DeepSeek 官方全网精准寻客（Search & Fetch API）',
      tier: 'T2_FIRST_PARTY',
      category: 'DOMAIN_WEB',
      requiresKey: true,
      envKey: 'DEEPSEEK_API_KEY',
      configured: Boolean(env?.DEEPSEEK_API_KEY),
      coverage: '全球 200+ 国家当地语种官网直查与网页正文解析',
      description: '直连 DeepSeek 官方 Search / Fetch 工具接口，按细分产品当地词定位目标国真实分销商、整机厂与 EPC 官网。',
      rateLimit: '按 DeepSeek 账户计费与速率限制；批量研判受每次调用 token 成本约束',
    },
    {
      key: 'gleif_lei',
      name: 'GLEIF 全球法人识别库（LEI）',
      tier: 'T1_OFFICIAL',
      category: 'LEGAL_ENTITY',
      requiresKey: false,
      configured: true,
      coverage: '全球 200+ 国家 / 260 万+ 法人与母子公司关系',
      description: '免费官方接口，实时核验企业法定全称、注册地址、存续状态及控股集团关系。',
      rateLimit: '官方建议每秒不超过 60 次；批量核验按客户逐个发起',
    },
    {
      key: 'procurement_official',
      name: '欧盟 TED / 世界银行 / 巴西 PNCP / 英国 FTS / 越南招采',
      tier: 'T1_OFFICIAL',
      category: 'PROCUREMENT',
      requiresKey: false,
      configured: true,
      coverage: '欧盟 27 国 + 全球 100+ 发展中国家 + 巴/英/越',
      description: '免 Key 直连各国政府及多边银行公开招采与授标 API，按客户名反向追踪最新招标与项目。',
      rateLimit: '各官方门户公共接口，建议每秒不超过 5 次；TED 批量下载另有日限额',
    },
    {
      key: 'sec_edgar',
      name: '美国 SEC EDGAR 上市公司备案库',
      tier: 'T1_OFFICIAL',
      category: 'LEGAL_ENTITY',
      requiresKey: false,
      configured: true,
      coverage: '美国及在美上市跨国集团（10-K / 20-F 年报）',
      description: '免 Key 核验上市公司 CIK、股票代码、SIC 行业分类与官方披露网址。',
      rateLimit: 'SEC 公平访问纪律每秒不超过 10 次，须带可识别 User-Agent',
    },
    {
      key: 'wikidata',
      name: 'Wikidata 跨国企业实体图谱',
      tier: 'T1_OFFICIAL',
      category: 'LEGAL_ENTITY',
      requiresKey: false,
      configured: true,
      coverage: '全球主流能源、电力、制造及工程企业',
      description: '免 Key 补全官方认证网站、成立年份、员工规模、代码及集团归属。',
      rateLimit: '公共端点建议每秒不超过 5 次，须带可识别 User-Agent',
    },
    {
      key: 'rdap_dns',
      name: 'IANA RDAP 域龄 + DNS MX/SPF/DMARC 体检',
      tier: 'T2_FIRST_PARTY',
      category: 'DOMAIN_WEB',
      requiresKey: false,
      configured: true,
      coverage: '全球所有带官网域名客户',
      description: '免 Key 实时检测域名建站年限（排雷空壳新域）、邮局服务商与可收信状态、官网跳转异常。',
      rateLimit: '公共 RDAP 无硬性公布限额，按客户逐个查询并缓存结果',
    },
    {
      key: 'official_website_probe',
      name: '客户官网关键路径深抓（采购/供应商/联系/新闻）',
      tier: 'T2_FIRST_PARTY',
      category: 'DOMAIN_WEB',
      requiresKey: false,
      configured: true,
      coverage: '全球所有公开可访问企业官网',
      description: 'SSRF 安全同域深抓供应商注册门户、公开采购邮箱、官方 LinkedIn 及最新官网动态。',
      rateLimit: '同一官网逐轮深抓页数受既有抓取纪律约束（安全同域限速）',
    },
    {
      key: 'public_news_rss',
      name: '公开行业新闻与项目中标动态（RSS）',
      tier: 'T4_WEB_SIGNAL',
      category: 'NEWS',
      requiresKey: false,
      configured: true,
      coverage: '全球公开新闻媒体（带发布日期与出处）',
      description: '免 Key 追踪买方新中标、新工厂扩建、战略合作与采购动向，反哺 AI 开发信切入抓手。',
      rateLimit: '公共 RSS 按源逐个拉取，无硬性公布限额',
    },
    {
      key: 'uk_companies_house',
      name: '英国 Companies House 官方工商库',
      tier: 'T1_OFFICIAL',
      category: 'LEGAL_ENTITY',
      requiresKey: true,
      envKey: 'COMPANIES_HOUSE_API_KEY',
      configured: Boolean(env.COMPANIES_HOUSE_API_KEY),
      coverage: '英国全部注册公司',
      description: '免费申请 API Key 后即可直接核验英国企业注册号、存续状态与工商登记地址。',
      rateLimit: '免费档每 5 分钟 600 次',
    },
    {
      key: 'sam_gov',
      name: '美国联邦 SAM.gov 实体与招标库',
      tier: 'T1_OFFICIAL',
      category: 'PROCUREMENT',
      requiresKey: true,
      envKey: 'SAM_GOV_API_KEY',
      configured: Boolean(env.SAM_GOV_API_KEY),
      coverage: '美国联邦采购实体与机会',
      description: '免费申请 SAM.gov API Key 后自动开启美国政府/公共项目实体验证。',
      rateLimit: '免费档每天 1000 次',
    },
    {
      key: 'apollo',
      name: 'Apollo.io 采购决策人名录',
      tier: 'T3_COMMERCIAL',
      category: 'CONTACTS',
      requiresKey: true,
      envKey: 'APOLLO_API_KEY',
      configured: Boolean(env.APOLLO_API_KEY),
      coverage: '欧美及全球 B2B 采购/工程岗位',
      description: '配置后自动补全目标买家的采购经理、供应链总监与已核验个人工作邮箱。',
      rateLimit: '按订阅套餐分钟/日双层限额，搜索接口消耗配额',
    },
    {
      key: 'hunter',
      name: 'Hunter.io 域名邮箱发现与 SMTP 核验',
      tier: 'T3_COMMERCIAL',
      category: 'CONTACTS',
      requiresKey: true,
      envKey: 'HUNTER_API_KEY',
      configured: Boolean(env.HUNTER_API_KEY),
      coverage: '全球企业域名邮箱核验',
      description: '配置后在商业联系人补全与发信前提供可投递性二次校验。',
      rateLimit: '按订阅套餐月度配额，域名搜索与逐封核验分别计费',
    },
    {
      key: 'panjiva',
      name: 'S&P Global Panjiva 商业海关提单',
      tier: 'T3_COMMERCIAL',
      category: 'TRADE',
      requiresKey: true,
      envKey: 'PANJIVA_API_KEY',
      configured: licensedConfigured(env),
      coverage: '美/拉美/亚太等主要海关真实提单',
      description: '配置企业授权凭据后，直接匹配目标买家的真实进口频次与现有供应商。',
      rateLimit: '按企业授权合同限额',
    },
    {
      key: 'un_comtrade',
      name: '联合国 Comtrade 全球贸易统计库',
      tier: 'T1_OFFICIAL',
      category: 'TRADE',
      requiresKey: false,
      configured: true,
      coverage: '全球 200+ 国家进出口货值与货量（HS 编码级）',
      description: '免 Key 公共预览接口，核验目标市场规模、进口增速与主要供应国，支撑市场优先级排序。',
      rateLimit: '公共预览每秒 1 次、每天 100 次（注册密钥可提升）',
    },
    {
      key: 'uk_trade_info',
      name: '英国 HMRC 进口商名录（UK Trade Info）',
      tier: 'T1_OFFICIAL',
      category: 'TRADE',
      requiresKey: false,
      configured: true,
      coverage: '英国全部海关申报进口商（按 HS 税号月度更新）',
      description: '免 Key 官方 OData 接口，反向圈定真实进口过同类产品的英国买家并核对进口频次。',
      rateLimit: '公共 OData 接口无硬性公布限额，按月度文件粒度查询',
    },
    {
      key: 'ror_registry',
      name: 'ROR 全球研究机构登记册',
      tier: 'T1_OFFICIAL',
      category: 'LEGAL_ENTITY',
      requiresKey: false,
      configured: true,
      coverage: '全球 10 万+ 高校、科研院所与公共机构',
      description: '免 Key 核验机构类买方的官方身份、在用官网与母机构关系，排除同名噪声。',
      rateLimit: '公共接口建议每秒不超过 5 次',
    },
  ];
}

function emptyDossierFor(customer: Customer, cadenceTier: 'VIP' | 'ACTIVE' | 'DORMANT', cadenceDays: number): BuyerIntelligenceDossier {
  return {
    customerId: customer.id,
    legalName: customer.legalName,
    countryCode: customer.countryCode,
    domain: customer.domain ?? null,
    version: 0,
    authorityScore: 0,
    highestTier: null,
    freshnessStatus: 'NEVER_CHECKED',
    cadenceTier,
    refreshCadenceDays: cadenceDays,
    lastRefreshedAt: null,
    nextRefreshAt: null,
    entity: { entityStatus: 'UNKNOWN', sources: [] },
    domainHealth: null,
    supplierPortals: [],
    discoveredContacts: [],
    procurementSignals: [],
    recentNews: [],
    sourceChecks: [],
    recentChanges: [],
    riskAlerts: [],
  };
}

/** 读取单客权威情报档案（自动按当前时间与分层周期重算新鲜度）。 */
export async function getBuyerIntelligence(
  repo: Repository,
  p: Principal,
  companyId: string,
  customerId: string,
): Promise<BuyerIntelligenceDossier> {
  const [customer, recs, cadence, briefRecs, opportunities] = await Promise.all([
    repo.getCustomer(p, customerId),
    repo.listWorkspaceRecords(p, companyId, BUYER_INTEL_KIND, customerId),
    loadCadenceConfig(repo, p, companyId),
    repo.listWorkspaceRecords(p, companyId, BUYER_AI_BRIEF_KIND, customerId).catch(() => []),
    repo.listOpportunities(p, companyId).catch(() => []),
  ]);
  if (!customer || customer.companyId !== companyId) {
    throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
  }
  const isVipBrief = briefRecs.find((r) => r.recordKey === customerId)?.data?.['autonomyTier'] === 'APPROVAL_REQUIRED';
  const hasActiveOpp = opportunities.some((o) => o.customerId === customerId && ['ACTIVE', 'ON_HOLD'].includes(o.status));
  const cadenceTier = classifyCadenceTier(customer, isVipBrief, hasActiveOpp);
  const cadenceDays = cadenceTier === 'VIP' ? cadence.vip : cadenceTier === 'ACTIVE' ? cadence.active : cadence.dormant;

  const stored = recs.find((r) => r.recordKey === customerId)?.data as unknown as BuyerIntelligenceDossier | undefined;
  if (!stored || typeof stored.version !== 'number') {
    return emptyDossierFor(customer, cadenceTier, cadenceDays);
  }
  const { freshnessStatus, nextRefreshAt } = computeFreshness(stored.lastRefreshedAt, cadenceDays);
  return {
    ...stored,
    legalName: customer.legalName,
    countryCode: customer.countryCode,
    domain: customer.domain ?? stored.domain ?? null,
    cadenceTier,
    refreshCadenceDays: cadenceDays,
    freshnessStatus,
    nextRefreshAt,
  };
}

/** 批量汇总企业下全部客户的新鲜度与权威评分（供 /portfolio 看板高速展示）。 */
export async function listCompanyBuyerIntelligenceSummary(
  repo: Repository,
  p: Principal,
  companyId: string,
): Promise<{
  items: BuyerIntelligenceSummaryItem[];
  counts: { total: number; fresh: number; aging: number; stale: number; neverChecked: number; withAlerts: number };
}> {
  const [customers, intelRecs, briefRecs, opportunities, cadence] = await Promise.all([
    repo.listCustomers(p, companyId),
    repo.listWorkspaceRecords(p, companyId, BUYER_INTEL_KIND),
    repo.listWorkspaceRecords(p, companyId, BUYER_AI_BRIEF_KIND).catch(() => []),
    repo.listOpportunities(p, companyId).catch(() => []),
    loadCadenceConfig(repo, p, companyId),
  ]);

  const intelByCust = new Map(intelRecs.map((r) => [r.recordKey, r.data as unknown as BuyerIntelligenceDossier]));
  const vipSet = new Set(briefRecs.filter((r) => r.data['autonomyTier'] === 'APPROVAL_REQUIRED').map((r) => r.recordKey));
  const activeOppSet = new Set(opportunities.filter((o) => ['ACTIVE', 'ON_HOLD'].includes(o.status)).map((o) => o.customerId));

  const counts = { total: 0, fresh: 0, aging: 0, stale: 0, neverChecked: 0, withAlerts: 0 };
  const items: BuyerIntelligenceSummaryItem[] = [];

  for (const customer of customers) {
    const cadenceTier = classifyCadenceTier(customer, vipSet.has(customer.id), activeOppSet.has(customer.id));
    const cadenceDays = cadenceTier === 'VIP' ? cadence.vip : cadenceTier === 'ACTIVE' ? cadence.active : cadence.dormant;
    const stored = intelByCust.get(customer.id);
    const { freshnessStatus, nextRefreshAt } = computeFreshness(stored?.lastRefreshedAt ?? null, cadenceDays);
    const riskAlerts = stored?.riskAlerts ?? [];

    counts.total++;
    if (freshnessStatus === 'FRESH') counts.fresh++;
    else if (freshnessStatus === 'AGING') counts.aging++;
    else if (freshnessStatus === 'STALE') counts.stale++;
    else counts.neverChecked++;
    if (riskAlerts.length > 0) counts.withAlerts++;

    items.push({
      customerId: customer.id,
      authorityScore: stored?.authorityScore ?? 0,
      highestTier: stored?.highestTier ?? null,
      freshnessStatus,
      cadenceTier,
      refreshCadenceDays: cadenceDays,
      lastRefreshedAt: stored?.lastRefreshedAt ?? null,
      nextRefreshAt,
      entityStatus: stored?.entity?.entityStatus ?? 'UNKNOWN',
      ...(stored?.entity?.lei ? { lei: stored.entity.lei } : {}),
      procurementCount: stored?.procurementSignals?.length ?? 0,
      newsCount: stored?.recentNews?.length ?? 0,
      portalCount: stored?.supplierPortals?.length ?? 0,
      riskAlertCount: riskAlerts.length,
      ...(riskAlerts[0] ? { topRiskAlert: riskAlerts[0] } : {}),
    });
  }

  return { items, counts };
}

/** 从本企业已有的 PROCUREMENT_WATCH 记录中回收与该客户匹配的招采信号，打通市场监测到单客档案的断层。 */
async function harvestProcurementWatchSignals(
  repo: Repository,
  p: Principal,
  companyId: string,
  customer: Customer,
): Promise<BuyerProcurementSignal[]> {
  const watches = await repo.listWorkspaceRecords(p, companyId, 'PROCUREMENT_WATCH').catch(() => []);
  const out: BuyerProcurementSignal[] = [];
  const seen = new Set<string>();
  const nowIso = new Date().toISOString();

  for (const row of watches) {
    const watch = row.data as unknown as Partial<ProcurementWatch>;
    for (const sig of watch.signals ?? []) {
      if (!sig.buyer || sig.country !== customer.countryCode) continue;
      if (!isStrongNameMatch(customer.legalName, sig.buyer)) continue;
      const id = `watch:${sig.noticeId || sig.url}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        provider: `${sig.provider}（招采监测）`,
        title: sig.title,
        countryCode: sig.country,
        stage: sig.stage === 'deadline' ? '在招' : sig.stage === 'closed' ? '已截止' : '待核对',
        publishedAt: sig.checked || nowIso.slice(0, 10),
        ...(sig.deadline ? { deadline: sig.deadline } : {}),
        sourceUrl: sig.url,
        tier: 'T1_OFFICIAL',
        checkedAt: watch.checkedAt || nowIso,
      });
    }
  }
  return out;
}

function diffIntelligence(
  prev: BuyerIntelligenceDossier | null,
  next: BuyerIntelligenceDossier,
  nowIso: string,
): BuyerIntelligenceChange[] {
  const changes: BuyerIntelligenceChange[] = [];
  const add = (
    kind: BuyerIntelligenceChange['kind'],
    severity: BuyerIntelligenceChange['severity'],
    summary: string,
    sourceUrl?: string,
  ) => {
    const id = createHash('sha1').update(`${kind}:${summary}`).digest('hex').slice(0, 12);
    changes.push({ id, kind, severity, summary, detectedAt: nowIso, ...(sourceUrl ? { sourceUrl } : {}) });
  };

  if (next.entity.entityStatus === 'INACTIVE' && prev?.entity.entityStatus !== 'INACTIVE') {
    add(
      'ENTITY_INACTIVE_RISK',
      'HIGH',
      `官方注册库检出该企业状态异常/注销（${next.entity.lei || next.entity.registrationId || next.legalName}）`,
      next.entity.sources[0]?.url,
    );
  } else if (next.entity.lei && !prev?.entity.lei) {
    add(
      'ENTITY_VERIFIED',
      'INFO',
      `已完成全球法人 LEI 核验（${next.entity.lei}${next.entity.ultimateParent ? ` · 控股集团 ${next.entity.ultimateParent}` : ''}）`,
      next.entity.sources[0]?.url,
    );
  }

  if (next.domainHealth) {
    if (next.domainHealth.mxHosts.length === 0 && (prev?.domainHealth?.mxHosts.length ?? 1) > 0) {
      add('DOMAIN_RISK', 'HIGH', `域名 ${next.domainHealth.domain} 无有效 MX 邮件记录，外发邮件极易硬退信`);
    }
    if (next.domainHealth.redirectedToDifferentHost && !prev?.domainHealth?.redirectedToDifferentHost) {
      add(
        'DOMAIN_REDIRECT',
        'HIGH',
        `官网 ${next.domainHealth.domain} 已跳转至其他主域（${next.domainHealth.resolvedUrl ?? ''}），需确认更名或并购`,
        next.domainHealth.resolvedUrl,
      );
    }
  }

  const prevTenderIds = new Set((prev?.procurementSignals ?? []).map((s) => s.id));
  for (const sig of next.procurementSignals) {
    if (!prevTenderIds.has(sig.id)) {
      add('NEW_TENDER', 'HIGH', `捕获新招采/项目动态：${sig.title}（${sig.provider}）`, sig.sourceUrl);
    }
  }

  const prevPortals = new Set((prev?.supplierPortals ?? []).map((s) => s.url));
  for (const portal of next.supplierPortals) {
    if (!prevPortals.has(portal.url)) {
      add('NEW_PORTAL', 'MEDIUM', `发现官网供应商/招采入口：${portal.label}`, portal.url);
    }
  }

  const prevEmails = new Set((prev?.discoveredContacts ?? []).map((c) => (c.email || c.sourceUrl).toLowerCase()));
  for (const c of next.discoveredContacts) {
    const k = (c.email || c.sourceUrl).toLowerCase();
    if (!prevEmails.has(k)) {
      add('NEW_CONTACT', 'MEDIUM', `新发现联系方式：${c.email || c.sourceUrl}（${c.sourceName}）`, c.sourceUrl);
    }
  }

  const prevNewsTitles = new Set((prev?.recentNews ?? []).map((n) => n.title.toLowerCase().slice(0, 40)));
  for (const n of next.recentNews.slice(0, 3)) {
    if (!prevNewsTitles.has(n.title.toLowerCase().slice(0, 40))) {
      add('NEW_NEWS', 'INFO', `最新动态：${n.title}（${n.publisher}）`, n.url);
    }
  }

  return changes.slice(0, 12);
}

/** 将刷新的权威情报安全反哺到单客 AI 作业档案（严格跳过人工锁改字段，不锁死自动同步项）。 */
async function syncIntelligenceIntoBuyerBrief(
  repo: Repository,
  p: Principal,
  companyId: string,
  customerId: string,
  dossier: BuyerIntelligenceDossier,
): Promise<void> {
  try {
    const brief = await getBuyerAiBrief(repo, p, companyId, customerId);
    const locked = new Set(brief.userEditedFields);
    let dirty = false;
    let nextBrief = { ...brief };

    // 1) 把最新官方招标/官网门户/近期新闻同步为 AI 破冰与跟进抓手（若 hookPoints 未被人工锁定）
    if (!locked.has('hookPoints')) {
      const autoHooks: string[] = [];
      for (const sig of dossier.procurementSignals.slice(0, 2)) {
        autoHooks.push(`[权威招采 ${sig.publishedAt}] ${sig.title.slice(0, 90)}`);
      }
      for (const news of dossier.recentNews.slice(0, 2)) {
        autoHooks.push(`[近期动态 ${news.publishedAt ?? ''}] ${news.title.slice(0, 90)}`);
      }
      if (dossier.entity.ultimateParent) {
        autoHooks.push(`[集团背景] 隶属 ${dossier.entity.ultimateParent}`);
      }
      if (autoHooks.length) {
        const mergedHooks = [...new Set([...autoHooks, ...brief.hookPoints])].slice(0, 10);
        if (JSON.stringify(mergedHooks) !== JSON.stringify(brief.hookPoints)) {
          nextBrief = { ...nextBrief, hookPoints: mergedHooks };
          dirty = true;
        }
      }
    }

    // 2) 同步最新高危风险预警到红线（若问题已修复则自动清除过期的 [权威核验预警] 条目，绝不覆写人工锁定项）
    if (!locked.has('riskRedlines')) {
      const nonAutoRedlines = brief.riskRedlines.filter((r) => !r.startsWith('[权威核验预警]'));
      const riskLines = dossier.riskAlerts.slice(0, 2).map((r) => `[权威核验预警] ${r}`);
      const mergedRedlines = [...new Set([...riskLines, ...nonAutoRedlines])].slice(0, 12);
      if (JSON.stringify(mergedRedlines) !== JSON.stringify(brief.riskRedlines)) {
        nextBrief = { ...nextBrief, riskRedlines: mergedRedlines };
        dirty = true;
      }
    }
    if (dossier.entity.entityStatus === 'INACTIVE' && !locked.has('autonomyTier') && brief.autonomyTier === 'FOLLOW_GLOBAL') {
      nextBrief = { ...nextBrief, autonomyTier: 'APPROVAL_REQUIRED' };
      dirty = true;
    }

    if (dirty) {
      const finalized = {
        ...nextBrief,
        updatedAt: new Date().toISOString(),
        aiPromptPreview: formatBuyerAiBriefForAi(nextBrief),
      };
      await repo.updateWorkspaceRecord(p, companyId, BUYER_AI_BRIEF_KIND, customerId, finalized as unknown as Record<string, unknown>);
    }
  } catch {
    /* 不阻塞主刷新流 */
  }
}

/** 立即刷新单个潜在客户的多源权威情报（T1-T4），并自动反哺客户域名/渠道/AI 作业档案与高危播报。 */
export async function refreshBuyerIntelligence(
  deps: BuyerIntelDeps,
  p: Principal,
  companyId: string,
  customerId: string,
  options?: { trigger?: 'manual' | 'scheduled' | 'event' | 'pre_send'; announceChanges?: boolean },
): Promise<{
  dossier: BuyerIntelligenceDossier;
  changes: BuyerIntelligenceChange[];
  addedChannels: number;
}> {
  const repo = deps.repository;
  const [customer, existingChannels, prevRecs, cadence, briefRecs, opportunities] = await Promise.all([
    repo.getCustomer(p, customerId),
    repo.listCustomerChannels(p, customerId),
    repo.listWorkspaceRecords(p, companyId, BUYER_INTEL_KIND, customerId),
    loadCadenceConfig(repo, p, companyId),
    repo.listWorkspaceRecords(p, companyId, BUYER_AI_BRIEF_KIND, customerId).catch(() => []),
    repo.listOpportunities(p, companyId).catch(() => []),
  ]);
  if (!customer || customer.companyId !== companyId) {
    throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
  }

  const prev = (prevRecs.find((r) => r.recordKey === customerId)?.data as unknown as BuyerIntelligenceDossier | undefined) ?? null;
  const briefData = briefRecs.find((r) => r.recordKey === customerId)?.data;
  const linkedProducts = Array.isArray(briefData?.['linkedProducts']) ? (briefData!['linkedProducts'] as string[]) : [];
  const isVipBrief = briefData?.['autonomyTier'] === 'APPROVAL_REQUIRED';
  const hasActiveOpp = opportunities.some((o) => o.customerId === customerId && ['ACTIVE', 'ON_HOLD'].includes(o.status));
  const cadenceTier = classifyCadenceTier(customer, isVipBrief, hasActiveOpp);
  const cadenceDays = cadenceTier === 'VIP' ? cadence.vip : cadenceTier === 'ACTIVE' ? cadence.active : cadence.dormant;

  const websiteReader = deps.websiteReader ?? new SafeWebsiteSourceFetcher();

  // 1) 并行运行 T1 + T2 + T4 多源权威探针 & 既有 PROCUREMENT_WATCH 招采回收
  const [probe, watchSignals] = await Promise.all([
    probeBuyerAuthoritativeSources({
      legalName: customer.legalName,
      countryCode: customer.countryCode,
      domain: customer.domain,
      productName: linkedProducts[0],
      fetchFn: deps.fetchFn,
      dnsResolver: deps.dnsResolver,
      websiteReader,
      ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
      keys: {
        ...(deps.env?.COMPANIES_HOUSE_API_KEY ? { companiesHouseApiKey: deps.env.COMPANIES_HOUSE_API_KEY } : {}),
        ...(deps.env?.SAM_GOV_API_KEY ? { samGovApiKey: deps.env.SAM_GOV_API_KEY } : {}),
      },
    }),
    harvestProcurementWatchSignals(repo, p, companyId, customer),
  ]);

  // 2) T3 商业数据增强（仅当配置 Apollo / Hunter 或注入 enrichmentClient 时启用）
  const effectiveDomain = cleanDomainHost(customer.domain) ?? cleanDomainHost(probe.entity.officialWebsite);
  const verifiedAddresses = new Map<string, string>();
  const discoveredContacts: BuyerDiscoveredContact[] = [...probe.discoveredContacts];
  const sourceChecks = [...probe.sourceChecks];
  const nowIso = new Date().toISOString();

  // T3 门控说明：buyer-intelligence 的 T2 探针本身已深抓官网公开联系方式（含电话/Zalo），
  // 公开通道在此冗余；商业预算槽只消耗在真正的商业 API——故仍以密钥/注入客户端为门。
  const hasCommercialKey = Boolean(deps.enrichmentClient || deps.env?.APOLLO_API_KEY || deps.env?.HUNTER_API_KEY);
  if (hasCommercialKey && effectiveDomain) {
    const enricher = deps.enrichmentClient ?? createEnrichmentClient(deps.env, deps.fetchFn);
    try {
      const { items: commercial, note } = await paidLookup(repo, p, companyId, enricher, effectiveDomain, customer.legalName);
      const seenEmails = new Set(discoveredContacts.map((c) => (c.email ?? '').toLowerCase()));
      for (const item of commercial) {
        if (item.verified && item.source !== 'PUBLIC')
          verifiedAddresses.set(item.email.trim().toLowerCase(), item.sourceUrl || 'https://' + effectiveDomain);
        if (seenEmails.has(item.email.toLowerCase())) continue;
        seenEmails.add(item.email.toLowerCase());
        discoveredContacts.push({
          name: item.fullName,
          role: item.jobTitle,
          email: item.email,
          channelType: 'EMAIL',
          isRoleAddress: item.isRoleEmail,
          emailVerified: item.verified && item.source !== 'PUBLIC',
          tier: 'T3_COMMERCIAL',
          sourceName: item.source === 'APOLLO' ? 'Apollo.io 决策人库' : item.source === 'HUNTER' ? 'Hunter.io 域名邮箱库' : '官网公开直抓',
          sourceUrl: item.sourceUrl || `https://${effectiveDomain}`,
          verifiedAt: nowIso,
        });
      }
      sourceChecks.push({
        key: 'commercial_contacts',
        label: '决策人名录（Apollo / Hunter / 官网公开）',
        tier: 'T3_COMMERCIAL',
        status: commercial.length ? 'HIT' : 'EMPTY',
        detail: note,
        checkedAt: nowIso,
      });
    } catch {
      sourceChecks.push({
        key: 'commercial_contacts',
        label: '决策人名录（Apollo / Hunter / 官网公开）',
        tier: 'T3_COMMERCIAL',
        status: 'ERROR',
        detail: '商业数据源查询异常',
        checkedAt: nowIso,
      });
    }
  } else {
    sourceChecks.push({
      key: 'commercial_contacts',
      label: '商业决策人名录（Apollo / Hunter）',
      tier: 'T3_COMMERCIAL',
      status: 'SKIPPED',
      detail: '未配置 Apollo/Hunter Key（已自动改由官网一手深抓兜底）',
      checkedAt: nowIso,
    });
  }

  // 合并招采信号（实时反查 + 本企业既有 PROCUREMENT_WATCH）
  const procMap = new Map<string, BuyerProcurementSignal>();
  for (const s of [...probe.procurementSignals, ...watchSignals]) {
    if (!procMap.has(s.id)) procMap.set(s.id, s);
  }
  const procurementSignals = [...procMap.values()].slice(0, 12);

  const verifiedExistingCount = existingChannels.filter((c) => ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus)).length;
  const { score, highestTier, riskAlerts } = computeAuthorityScore(
    {
      entity: probe.entity,
      domainHealth: probe.domainHealth,
      supplierPortals: probe.supplierPortals,
      discoveredContacts,
      procurementSignals,
      recentNews: probe.recentNews,
      sourceChecks,
    },
    verifiedExistingCount,
  );

  const nextRefreshAt = new Date(Date.now() + cadenceDays * 86_400_000).toISOString();
  const baseDossier: BuyerIntelligenceDossier = {
    customerId,
    legalName: customer.legalName,
    countryCode: customer.countryCode,
    domain: effectiveDomain ?? customer.domain ?? null,
    version: (prev?.version ?? 0) + 1,
    authorityScore: score,
    highestTier,
    freshnessStatus: 'FRESH',
    cadenceTier,
    refreshCadenceDays: cadenceDays,
    lastRefreshedAt: nowIso,
    nextRefreshAt,
    entity: probe.entity,
    domainHealth: probe.domainHealth,
    supplierPortals: probe.supplierPortals,
    discoveredContacts: discoveredContacts.slice(0, 12),
    procurementSignals,
    recentNews: probe.recentNews,
    sourceChecks,
    recentChanges: [],
    riskAlerts,
  };

  const changes = diffIntelligence(prev, baseDossier, nowIso);
  const dossier: BuyerIntelligenceDossier = {
    ...baseDossier,
    recentChanges: [...changes, ...(prev?.recentChanges ?? [])].slice(0, 20),
  };

  // 3) 持久化权威情报快照
  await repo.updateWorkspaceRecord(p, companyId, BUYER_INTEL_KIND, customerId, dossier as unknown as Record<string, unknown>);

  // 4) 若客户原本缺官网域名且 T1 核验出了权威官网，自动补充已核验 WEBSITE 渠道
  const existingAddrSet = new Set(existingChannels.map((c) => `${c.type}:${c.address.trim().toLowerCase()}`));
  let addedChannels = 0;
  if (!customer.domain && effectiveDomain) {
    const webAddr = `https://${effectiveDomain}`;
    if (!existingAddrSet.has(`WEBSITE:${webAddr.toLowerCase()}`)) {
      await repo
        .createCustomerChannel(p, {
          companyId,
          customerId,
          contactId: null,
          type: 'WEBSITE',
          scope: 'COMPANY',
          address: webAddr,
          displayName: 'T1 权威核验官方网址',
          verificationStatus: 'VERIFIED',
          sourceUrl: probe.entity.sources[0]?.url ?? webAddr,
        })
        .then(() => {
          existingAddrSet.add(`WEBSITE:${webAddr.toLowerCase()}`);
          addedChannels++;
        })
        .catch(() => undefined);
    }
  }

  // 5) 自动补充新发现的官网同域有效邮箱与官方 LinkedIn 渠道（不覆盖/不重复创建）
  for (const contact of discoveredContacts) {
    if (contact.channelType === 'EMAIL' && contact.email) {
      const addr = contact.email.trim().toLowerCase();
      const existing = existingChannels.find((c) => c.type === 'EMAIL' && c.address.trim().toLowerCase() === addr);
      if (
        existingAddrSet.has('EMAIL:' + addr) &&
        (!existing || existing.verificationStatus !== 'UNVERIFIED' || !verifiedAddresses.has(addr))
      )
        continue;
      await repo
        .createCustomerChannel(p, {
          companyId,
          customerId,
          contactId: null,
          type: 'EMAIL',
          scope: contact.isRoleAddress ? 'COMPANY' : 'CONTACT',
          address: existing?.address ?? addr,
          displayName: contact.role ? `${contact.name ?? '采购联系'}（${contact.role}）` : (contact.name ?? '公开联系邮箱'),
          verificationStatus: verifiedAddresses.has(addr) ? 'VERIFIED' : 'UNVERIFIED',
          sourceUrl: verifiedAddresses.get(addr) ?? contact.sourceUrl,
        })
        .then(() => {
          existingAddrSet.add('EMAIL:' + addr);
          if (!existing) addedChannels++;
        })
        .catch(() => undefined);
    } else if (contact.channelType === 'LINKEDIN' && contact.sourceUrl) {
      const addr = contact.sourceUrl.trim();
      if (existingAddrSet.has(`LINKEDIN:${addr.toLowerCase()}`)) continue;
      await repo
        .createCustomerChannel(p, {
          companyId,
          customerId,
          contactId: null,
          type: 'LINKEDIN',
          scope: 'COMPANY',
          address: addr,
          displayName: contact.name ?? '官方 LinkedIn 主页',
          verificationStatus: 'VERIFIED',
          sourceUrl: addr,
        })
        .then(() => {
          existingAddrSet.add(`LINKEDIN:${addr.toLowerCase()}`);
          addedChannels++;
        })
        .catch(() => undefined);
    }
  }

  // 6) 自动反哺单客 AI 作业档案（严格保护人工锁改字段）
  await syncIntelligenceIntoBuyerBrief(repo, p, companyId, customerId, dossier);

  // 7) 高危/高价值变更主动播报至主对话
  const highChanges = changes.filter((c) => c.severity === 'HIGH');
  if (options?.announceChanges !== false && deps.announce && highChanges.length > 0) {
    await announceToMainThread(deps.announce, p, companyId, {
      dedupeKey: `buyer-intel:${customerId}:${highChanges[0]!.id}`,
      category: 'workflow',
      title: `客户权威动态预警 · ${customer.legalName}`,
      summary: highChanges
        .slice(0, 2)
        .map((c) => c.summary)
        .join('；'),
      actionPrompt: `帮我查看客户「${customer.legalName}」最新的权威情报变更并给出下一步跟进建议`,
      link: `/portfolio?company=${encodeURIComponent(companyId)}`,
    }).catch(() => undefined);
  }

  await repo.appendAudit(p, {
    action: 'BUYER_INTELLIGENCE_REFRESHED',
    entityType: 'customer',
    entityId: customerId,
    after: {
      trigger: options?.trigger ?? 'manual',
      version: dossier.version,
      authorityScore: dossier.authorityScore,
      highestTier: dossier.highestTier,
      changeCount: changes.length,
      addedChannels,
    },
  });

  return { dossier, changes, addedChannels };
}

/** 分层自动/批量刷新过期或未核验的潜在客户权威档案（优先 VIP 7天 -> 待开发 14天 -> 休眠 30天）。 */
export async function refreshStaleCustomersBatch(
  deps: BuyerIntelDeps,
  p: Principal,
  companyId: string,
  options?: {
    customerIds?: string[];
    onlyStale?: boolean;
    limit?: number;
    dailyCap?: number;
    trigger?: 'manual' | 'scheduled';
  },
): Promise<{
  refreshed: number;
  skipped: number;
  highAlertCustomers: string[];
  results: Array<{ customerId: string; legalName: string; authorityScore: number; changeCount: number; riskAlerts: string[] }>;
}> {
  const repo = deps.repository;
  const today = new Date().toISOString().slice(0, 10);
  const dailyKey = `${INTEL_DAILY_PREFIX}${today}`;
  const dailyCap = options?.dailyCap ?? 10;
  let usedToday = 0;

  if (options?.trigger === 'scheduled') {
    const rec = (await repo.listWorkspaceRecords(p, companyId, AUTOPILOT_POLICY_KIND, dailyKey).catch(() => [])).find(
      (r) => r.recordKey === dailyKey,
    );
    usedToday = typeof rec?.data?.['count'] === 'number' ? rec.data['count'] : 0;
    if (usedToday >= dailyCap) {
      return { refreshed: 0, skipped: 0, highAlertCustomers: [], results: [] };
    }
  }

  const [customers, summary] = await Promise.all([
    repo.listCustomers(p, companyId),
    listCompanyBuyerIntelligenceSummary(repo, p, companyId),
  ]);
  const customerMap = new Map(customers.map((c) => [c.id, c]));
  const summaryMap = new Map(summary.items.map((s) => [s.customerId, s]));

  const onlyStale = options?.onlyStale ?? true;
  const requestedSet = options?.customerIds?.length ? new Set(options.customerIds) : null;
  const tierPriority: Record<'VIP' | 'ACTIVE' | 'DORMANT', number> = { VIP: 0, ACTIVE: 1, DORMANT: 2 };
  const freshnessPriority: Record<BuyerFreshnessStatus, number> = { NEVER_CHECKED: 0, STALE: 1, AGING: 2, FRESH: 3 };

  const candidates = customers
    .filter((c) => {
      if (isExerciseCustomer(c) || c.status === 'DISQUALIFIED') return false;
      if (requestedSet && !requestedSet.has(c.id)) return false;
      const item = summaryMap.get(c.id);
      if (onlyStale && item && !['NEVER_CHECKED', 'STALE'].includes(item.freshnessStatus)) return false;
      return true;
    })
    .sort((a, b) => {
      const sa = summaryMap.get(a.id);
      const sb = summaryMap.get(b.id);
      const ta = tierPriority[sa?.cadenceTier ?? 'DORMANT'];
      const tb = tierPriority[sb?.cadenceTier ?? 'DORMANT'];
      if (ta !== tb) return ta - tb;
      const fa = freshnessPriority[sa?.freshnessStatus ?? 'NEVER_CHECKED'];
      const fb = freshnessPriority[sb?.freshnessStatus ?? 'NEVER_CHECKED'];
      if (fa !== fb) return fa - fb;
      return (sa?.lastRefreshedAt ?? '').localeCompare(sb?.lastRefreshedAt ?? '');
    });

  const maxToRun = Math.min(options?.limit ?? 5, options?.trigger === 'scheduled' ? Math.max(0, dailyCap - usedToday) : 20);
  const selected = candidates.slice(0, maxToRun);
  const skipped = Math.max(0, candidates.length - selected.length);
  const highAlertCustomers: string[] = [];
  const results: Array<{ customerId: string; legalName: string; authorityScore: number; changeCount: number; riskAlerts: string[] }> = [];

  for (const cust of selected) {
    try {
      const res = await refreshBuyerIntelligence(deps, p, companyId, cust.id, {
        trigger: options?.trigger ?? 'manual',
        announceChanges: true,
      });
      if (res.changes.some((c) => c.severity === 'HIGH') || res.dossier.riskAlerts.length > 0) {
        highAlertCustomers.push(cust.legalName);
      }
      results.push({
        customerId: cust.id,
        legalName: customerMap.get(cust.id)?.legalName ?? cust.legalName,
        authorityScore: res.dossier.authorityScore,
        changeCount: res.changes.length,
        riskAlerts: res.dossier.riskAlerts,
      });
    } catch {
      /* 单客刷新异常不中断批次 */
    }
  }

  if (options?.trigger === 'scheduled' && results.length > 0) {
    await repo
      .updateWorkspaceRecord(p, companyId, AUTOPILOT_POLICY_KIND, dailyKey, {
        date: today,
        count: usedToday + results.length,
        updatedAt: new Date().toISOString(),
      })
      .catch(() => undefined);
  }

  return { refreshed: results.length, skipped, highAlertCustomers, results };
}

/** 供新客入池 / 冷询盘建档后异步触发首轮 T1+T2 权威建档（并发去重，不阻塞主请求）。 */
export function scheduleBuyerIntelligenceRefresh(deps: BuyerIntelDeps, p: Principal, companyId: string, customerIds: string[]): void {
  if (deps.env?.NODE_ENV === 'test' && !deps.dnsResolver) return;
  const uniqueIds = [...new Set(customerIds.filter(Boolean))].slice(0, 4);
  if (!uniqueIds.length) return;
  const key = `buyer-intel:${companyId}:${uniqueIds.join(',')}`;
  if (inflightIntelKeys.has(key)) return;
  inflightIntelKeys.add(key);
  void (async () => {
    for (const cid of uniqueIds) {
      await refreshBuyerIntelligence(deps, p, companyId, cid, { trigger: 'event', announceChanges: false }).catch(() => undefined);
    }
  })().finally(() => {
    inflightIntelKeys.delete(key);
  });
}
