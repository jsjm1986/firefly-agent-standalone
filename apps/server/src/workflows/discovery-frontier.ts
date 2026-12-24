import { profileReadiness } from './profile-readiness.js';
import { marketBlocks } from './global-market-portfolio.js';
/**
 * 全球三维非重复勘探图谱（DISCOVERY_FRONTIER）与宽网潜在客户候选池（PROSPECT_POOL）持久化服务：
 *
 * 1. 自动同步企业现有客户工作库 + 历史获客批次已见域名/法人名（knownBuyerIdentities），搜索前硬排重绝不重搜老面孔；
 * 2. 支持按「自动下一批未探索切片 / 指定单切片 / 指定企业雪球裂变」逐轮探索，并增量持久化至 Postgres；
 * 3. 支持 Stage-2 单客深度验真（官网邮箱/采购入口 + T1 LEI + MX/HTTPS）、一键导入客户工作台（含异步权威情报刷新）以及永久排重拉黑。
 */
import {
  AppError,
  type AiBuyerVerdict,
  type FrontierExploreRequest,
  type MarketDiscoveryFrontier,
  type Principal,
  type ProductOfferingMode,
  type ProspectDiscoveredContact,
  type ProspectPoolItem,
} from '@firefly/shared';
import {
  applyAiBlueprintToFrontier,
  buildGlobalDiscoveryPlan,
  cleanDomainHost,
  dedupePhonesByEquivalence,
  deepEnrichFrontierProspect,
  mergeProspectContacts,
  executeFrontierExplorationRound,
  initializeDiscoveryFrontier,
  makeFrontierKey,
  shouldAutoSpawnContactInvestigation,
  type BuyerDnsResolver,
  type BuyerWebsiteReader,
  type BuyerContactExtractor,
  type DeepSeekWebTools,
  type GlobalDiscoveryPlanInput,
} from '@firefly/domain';
import type { ChatProvider } from '@firefly/harness';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { buildMarketSearchAiContext } from './ai-execution-context.js';
import { listProductAiSpecs } from './product-ai-spec.js';
import { scheduleBuyerIntelligenceRefresh } from './buyer-intelligence.js';
import { scheduleBuyerBriefsAutoCompile } from './dossier-automation.js';
import type { AnnounceDeps } from './announce.js';
import type { EnrichmentClient } from './enrichment-pipeline.js';
import {
  assembleCompanyDiscoveryDossier,
  deepQualifyProspectWebsiteWithAi,
  generateAiDemandBlueprint,
  proposeAdaptiveNextSlicesWithAi,
  qualifyProspectsWithAi,
  type CompanyDiscoveryDossier,
} from './ai-demand-discovery.js';

export const DISCOVERY_FRONTIER_KIND = 'DISCOVERY_FRONTIER';
export const PROSPECT_POOL_KIND = 'PROSPECT_POOL';

export type DiscoveryFrontierDeps = {
  repository: Repository;
  env: ServerEnv;
  chatProvider?: ChatProvider;
  fetchFn?: typeof fetch;
  dnsResolver?: BuyerDnsResolver;
  websiteReader?: BuyerWebsiteReader;
  deepseekWebTools?: DeepSeekWebTools;
  contactExtractor?: BuyerContactExtractor;
  enrichmentClient?: EnrichmentClient;
  announce?: AnnounceDeps;
  /** 升级通道：spawn 联系方式专项调查（server.ts 在 runtime 就绪后回填真实实现）。 */
  startContactInvestigation?: (input: {
    principal: Principal;
    companyId: string;
    goal: string;
    countryCode: string;
    productName: string;
    autoTrigger: { kind: 'contact-enrichment'; prospectId: string; frontierKey: string };
  }) => Promise<void>;
};

type FrontierScopeInput = {
  countryCode: string;
  productName?: string;
  offeringMode?: ProductOfferingMode;
  industryLabel?: string;
  refreshBlueprint?: boolean;
};

async function buildScopedPlanInput(
  repo: Repository,
  p: Principal,
  companyId: string,
  input: FrontierScopeInput,
): Promise<{ planInput: GlobalDiscoveryPlanInput; frontierKey: string }> {
  const company = await repo.getCompany(p, companyId);
  if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
  const cc = input.countryCode.trim().toUpperCase();
  if ((await marketBlocks(repo, p, companyId)).has(cc)) throw new AppError(409, 'MARKET_BLOCKED', '该国家已暂停或排除，请核对市场设置');
  const [aiSearchCtx, specListRes] = await Promise.all([
    buildMarketSearchAiContext(repo, p, companyId, {
      ...(input.productName ? { productName: input.productName } : {}),
      countryCodes: [cc],
    }),
    listProductAiSpecs(repo, p, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
  ]);
  const allSpecs = specListRes.specs ?? [];
  const reqProdNorm = (input.productName ?? '').trim().toLowerCase();
  const reqIndNorm = (input.industryLabel ?? '').trim().toLowerCase();
  const spec = reqProdNorm
    ? (allSpecs.find((s) => s.productName.trim().toLowerCase() === reqProdNorm) ?? aiSearchCtx.productSpec)
    : (aiSearchCtx.productSpec ?? allSpecs[0] ?? null);
  const specMatches = Boolean(
    spec &&
      (!reqProdNorm || spec.productName.trim().toLowerCase() === reqProdNorm) &&
      (!input.offeringMode || spec.offeringMode === input.offeringMode) &&
      (!reqIndNorm ||
        spec.industryLabel.trim().toLowerCase().includes(reqIndNorm) ||
        reqIndNorm.includes(spec.industryLabel.trim().toLowerCase())),
  );
  const resolvedProduct = input.productName || spec?.productName || company.displayName || '主营产品';
  const planInput: GlobalDiscoveryPlanInput = {
    productName: resolvedProduct,
    offeringMode: input.offeringMode ?? (specMatches ? spec?.offeringMode : undefined),
    industryLabel: input.industryLabel ?? (specMatches ? spec?.industryLabel : undefined) ?? company.industry,
    countryCode: cc,
    targetBuyerRoles: specMatches ? aiSearchCtx.targetBuyerRoles : [],
    englishNames: specMatches ? (spec?.searchPack.englishNames ?? []) : [],
    positiveKeywords: specMatches ? (spec?.searchPack.positiveKeywords ?? []) : [],
    localKeywords: specMatches ? aiSearchCtx.localKeywords : [],
    negativeKeywords: specMatches ? aiSearchCtx.negativeKeywords : [],
    excludedBuyerTypes: specMatches ? aiSearchCtx.excludedBuyerTypes : [],
    hsCodes: specMatches ? aiSearchCtx.hsCodes : [],
    cpvCodes: specMatches ? aiSearchCtx.cpvCodes : [],
    applications: specMatches ? (spec?.buyerIcp.applications ?? []) : [],
  };
  return { planInput, frontierKey: makeFrontierKey(cc, resolvedProduct) };
}

async function loadProspectPool(repo: Repository, p: Principal, companyId: string, frontierKey: string): Promise<ProspectPoolItem[]> {
  const rows = await repo.listWorkspaceRecords(p, companyId, PROSPECT_POOL_KIND, frontierKey);
  const hit = rows.find((r) => r.recordKey === frontierKey);
  const items = (hit?.data?.['items'] as ProspectPoolItem[] | undefined) ?? [];
  return Array.isArray(items) ? items : [];
}

/**
 * 批次 A-1：候选操作与旧勘探图谱解耦（执行方案 4.1）。
 * 调查循环（investigate_register_candidate）登记的候选共享 PROSPECT_POOL 但不创建图谱——
 * 深挖/入池/排除/恢复不得再依赖图谱存在。图谱缺失时合成**瞬态最小视图**：
 * 空 slices/空搜索历史/空排重锁，仅承载键解析出的国家与产品上下文；
 * 瞬态视图永不持久化——不生成虚假的历史搜索记录是方案红线。
 */
function synthesizeTransientFrontier(frontierKey: string): MarketDiscoveryFrontier {
  const sep = frontierKey.indexOf('::');
  const countryCode = (sep > 0 ? frontierKey.slice(0, sep) : '').toUpperCase();
  const productName = sep > 0 ? frontierKey.slice(sep + 2) : frontierKey;
  return {
    frontierKey,
    productName,
    offeringMode: 'STANDARD_GOODS',
    industryLabel: '',
    countryCode,
    countryNameZh: '',
    countryNameEn: '',
    languageName: '',
    totalRounds: 0,
    totalUniqueProspects: 0,
    verifiedDomainCount: 0,
    enrichedCount: 0,
    promotedCount: 0,
    gleifPageCursor: 0,
    slices: [],
    seenDomains: [],
    seenNames: [],
    recentRounds: [],
    updatedAt: new Date().toISOString(),
  };
}

type FrontierContext = {
  frontier: MarketDiscoveryFrontier;
  /** 图谱是否真实存在于存储——决定操作后是否回写图谱（瞬态视图永不落库）。 */
  persisted: boolean;
  prospects: ProspectPoolItem[];
};

async function loadFrontierContext(
  repo: Repository,
  p: Principal,
  companyId: string,
  frontierKey: string,
): Promise<FrontierContext | null> {
  const [frontierRows, prospects] = await Promise.all([
    repo.listWorkspaceRecords(p, companyId, DISCOVERY_FRONTIER_KIND, frontierKey),
    loadProspectPool(repo, p, companyId, frontierKey),
  ]);
  const frontierRec = frontierRows.find((r) => r.recordKey === frontierKey);
  if (frontierRec) return { frontier: frontierRec.data as unknown as MarketDiscoveryFrontier, persisted: true, prospects };
  // 图谱缺失但池中有候选——调查循环路径，合成瞬态视图承载操作
  if (prospects.length > 0) return { frontier: synthesizeTransientFrontier(frontierKey), persisted: false, prospects };
  return null;
}

/**
 * 池写入意图（竞态根治 · 行锁 delta）：池记录 items 是多写入方共享数组——
 * 全量覆写在并发下丢更新（深抓与调查合并同发即互冲）。改为按写入意图声明 delta，
 * 在 mutateWorkspaceRecord 的行锁内对最新状态重放：
 * - prepend-new：勘探轮末纯增量——新候选前置，已存在条目一律以最新为准（轮子从不修改旧条目）
 * - replace-item：单条目语义替换（深抓/晋级/排重/恢复）——升级通道字段只进不退、联系方式并集保全部落
 * - preserve：不动 items——仅确保记录存在（蓝图重推演等不触碰候选的持久化路径）
 */
type PoolWriteIntent =
  | { kind: 'prepend-new'; newItems: ProspectPoolItem[] }
  | { kind: 'replace-item'; item: ProspectPoolItem }
  | { kind: 'preserve' };

// 升级通道状态机字段：write-once 只进不退，任何管线替换写都以最新值为准——
// 丢失 contactInvestigationAt 即重复 spawn，丢失 outcome 即诚实闭环断裂。
const ESCALATION_WRITE_ONCE_KEYS = [
  'contactInvestigationAt',
  'contactInvestigationId',
  'contactInvestigationThreadId',
  'contactInvestigationOutcome',
  'contactEnrichedAt',
  'contactEnrichedBy',
] as const;

export function mergeReplacementWithLatest(latest: ProspectPoolItem, replacement: ProspectPoolItem): ProspectPoolItem {
  const out = { ...replacement } as Record<string, unknown>;
  const latestRaw = latest as unknown as Record<string, unknown>;
  for (const key of ESCALATION_WRITE_ONCE_KEYS) {
    if (latestRaw[key] !== undefined) out[key] = latestRaw[key];
  }
  // 联系方式各写入方只增不减（深抓收集/调查合并均追加）——并集是并发下唯一不丢的语义
  const latestEmails = Array.isArray(latestRaw['discoveredEmails']) ? (latestRaw['discoveredEmails'] as string[]) : [];
  const replEmails = Array.isArray(out['discoveredEmails']) ? (out['discoveredEmails'] as string[]) : [];
  const unionEmails = [...new Set([...latestEmails, ...replEmails])].slice(0, 6);
  if (unionEmails.length) out['discoveredEmails'] = unionEmails;
  else delete out['discoveredEmails'];
  const latestPhones = Array.isArray(latestRaw['discoveredPhones']) ? (latestRaw['discoveredPhones'] as string[]) : [];
  const replPhones = Array.isArray(out['discoveredPhones']) ? (out['discoveredPhones'] as string[]) : [];
  const unionPhones = dedupePhonesByEquivalence([...latestPhones, ...replPhones]).slice(0, 4);
  if (unionPhones.length) out['discoveredPhones'] = unionPhones;
  else delete out['discoveredPhones'];
  // 结构化决策人同理只增不减——否则深抓与调查合并并发时互冲，人的维度再次无声丢失
  const latestContacts = Array.isArray(latestRaw['discoveredContacts'])
    ? (latestRaw['discoveredContacts'] as ProspectDiscoveredContact[])
    : [];
  const replContacts = Array.isArray(out['discoveredContacts']) ? (out['discoveredContacts'] as ProspectDiscoveredContact[]) : [];
  const unionContacts = mergeProspectContacts(replContacts, latestContacts);
  if (unionContacts.length) out['discoveredContacts'] = unionContacts;
  else delete out['discoveredContacts'];
  return out as unknown as ProspectPoolItem;
}

async function saveFrontierAndPool(
  repo: Repository,
  p: Principal,
  companyId: string,
  frontier: MarketDiscoveryFrontier,
  intent: PoolWriteIntent,
  opts?: { persistFrontier?: boolean },
): Promise<void> {
  const persistFrontier = opts?.persistFrontier ?? true;
  const frontierWrite = persistFrontier
    ? repo.updateWorkspaceRecord(
        p,
        companyId,
        DISCOVERY_FRONTIER_KIND,
        frontier.frontierKey,
        frontier as unknown as Record<string, unknown>,
      )
    : Promise.resolve(undefined);
  const poolWrite = repo.mutateWorkspaceRecord(p, companyId, PROSPECT_POOL_KIND, frontier.frontierKey, (current) => {
    const curItems = ((current?.['items'] as Array<Record<string, unknown>> | undefined) ?? []) as unknown as ProspectPoolItem[];
    const base = current ?? {
      frontierKey: frontier.frontierKey,
      countryCode: frontier.countryCode,
      productName: frontier.productName,
    };
    if (intent.kind === 'preserve') {
      if (current) return null; // 记录已存在——本意图无任何写必要
      return { ...base, items: [], updatedAt: frontier.updatedAt };
    }
    if (intent.kind === 'prepend-new') {
      const curIds = new Set(curItems.map((item) => item.id));
      const fresh = intent.newItems.filter((item) => !curIds.has(item.id));
      if (!fresh.length && current) return null;
      return {
        ...base,
        items: [...fresh, ...curItems] as unknown as Record<string, unknown>[],
        updatedAt: frontier.updatedAt,
      };
    }
    const idx = curItems.findIndex((item) => item.id === intent.item.id);
    if (idx < 0) return null; // 条目已不存在（极端并发）——语义替换无处附着，noop 而非复活
    const latest = curItems[idx]!;
    const merged = mergeReplacementWithLatest(latest, intent.item);
    const nextItems = curItems.slice();
    nextItems[idx] = merged;
    return { ...base, items: nextItems as unknown as Record<string, unknown>[], updatedAt: frontier.updatedAt };
  });
  await Promise.all([frontierWrite, poolWrite]);
}

function recomputeFrontierCounts(frontier: MarketDiscoveryFrontier, prospects: ProspectPoolItem[]): MarketDiscoveryFrontier {
  const active = prospects.filter((item) => item.status !== 'DISMISSED');
  return {
    ...frontier,
    totalUniqueProspects: active.length,
    verifiedDomainCount: active.filter((item) => item.domain && (item.mxVerified || item.httpAlive)).length,
    enrichedCount: active.filter((item) => item.status === 'ENRICHED' || item.status === 'PROMOTED').length,
    promotedCount: active.filter((item) => item.status === 'PROMOTED').length,
    updatedAt: new Date().toISOString(),
  };
}

/** 读取或自动初始化指定「国家 × 产品」的勘探图谱与候选池（自动同步已知客户排重列表，并由 AI 推演全行业潜在需求蓝图）。 */
export async function getMarketDiscoveryFrontier(
  repo: Repository,
  p: Principal,
  companyId: string,
  input: FrontierScopeInput,
  opts?: { chatProvider?: ChatProvider; ensureAiBlueprint?: boolean },
): Promise<{
  frontier: MarketDiscoveryFrontier;
  prospects: ProspectPoolItem[];
  planInput: GlobalDiscoveryPlanInput;
  dossier: CompanyDiscoveryDossier;
}> {
  let [{ planInput, frontierKey }, dossier] = await Promise.all([
    buildScopedPlanInput(repo, p, companyId, input),
    assembleCompanyDiscoveryDossier(repo, p, companyId, {
      countryCode: input.countryCode,
      ...(input.productName ? { productName: input.productName } : {}),
      ...(input.offeringMode ? { offeringMode: input.offeringMode } : {}),
      ...(input.industryLabel ? { industryLabel: input.industryLabel } : {}),
    }),
  ]);
  let [frontierRows, knownIdentities, storedProspects, existingCustomers] = await Promise.all([
    repo.listWorkspaceRecords(p, companyId, DISCOVERY_FRONTIER_KIND, frontierKey),
    repo.knownBuyerIdentities(p, companyId, planInput.countryCode).catch(() => []),
    loadProspectPool(repo, p, companyId, frontierKey),
    repo.listCustomers(p, companyId).catch(() => []),
  ]);

  // 未显式指定产品名且默认 key 尚无记录时，优先复用该国已探索过的最高价值图谱，避免因产品别名分裂出多个空图谱
  if (!input.productName?.trim() && !frontierRows.some((r) => r.recordKey === frontierKey)) {
    const ccPrefix = `${planInput.countryCode}::`;
    const sameCountryRows = await repo.listWorkspaceRecords(p, companyId, DISCOVERY_FRONTIER_KIND, ccPrefix).catch(() => []);
    const bestExisting = sameCountryRows
      .filter((r) => r.data && Array.isArray(r.data['slices']))
      .sort((a, b) => {
        const ua = Number(a.data['totalUniqueProspects'] ?? 0);
        const ub = Number(b.data['totalUniqueProspects'] ?? 0);
        if (ub !== ua) return ub - ua;
        return Number(b.data['totalRounds'] ?? 0) - Number(a.data['totalRounds'] ?? 0);
      })[0];
    if (bestExisting && (Number(bestExisting.data['totalRounds'] ?? 0) > 0 || Number(bestExisting.data['totalUniqueProspects'] ?? 0) > 0)) {
      frontierKey = bestExisting.recordKey;
      const existingProd = typeof bestExisting.data['productName'] === 'string' ? bestExisting.data['productName'].trim() : '';
      if (existingProd) planInput = { ...planInput, productName: existingProd };
      frontierRows = [bestExisting];
      storedProspects = await loadProspectPool(repo, p, companyId, frontierKey);
    }
  }

  const knownDomains = new Set<string>();
  const knownNames = new Set<string>();
  for (const row of knownIdentities) {
    const dom = cleanDomainHost(row.domain);
    if (dom) knownDomains.add(dom);
    if (row.legalName?.trim()) knownNames.add(row.legalName.trim());
  }
  for (const c of existingCustomers.filter((x) => x.countryCode === planInput.countryCode)) {
    const dom = cleanDomainHost(c.domain);
    if (dom) knownDomains.add(dom);
    if (c.legalName?.trim()) knownNames.add(c.legalName.trim());
  }

  const existingRec = frontierRows.find((r) => r.recordKey === frontierKey);
  const basePlan = buildGlobalDiscoveryPlan(planInput);
  let frontier: MarketDiscoveryFrontier;
  let shouldSave = false;

  if (existingRec?.data && Array.isArray(existingRec.data['slices'])) {
    const stored = existingRec.data as unknown as MarketDiscoveryFrontier;
    frontier = recomputeFrontierCounts(
      {
        ...stored,
        seenDomains: [...new Set([...stored.seenDomains, ...knownDomains])].slice(-250),
        seenNames: [...new Set([...stored.seenNames, ...knownNames])].slice(-300),
      },
      storedProspects,
    );
    const needBlueprintUpgrade =
      Boolean(input.refreshBlueprint) ||
      (Boolean(opts?.ensureAiBlueprint) &&
        (!frontier.aiBlueprint ||
          frontier.aiBlueprint.generatedBy !== 'AI' ||
          (frontier.totalRounds === 0 && frontier.aiBlueprint.profileFingerprint !== dossier.profileFingerprint)));
    if (needBlueprintUpgrade && opts?.chatProvider) {
      const bp = await generateAiDemandBlueprint(opts.chatProvider, dossier, {
        countryCode: basePlan.countryCode,
        countryNameZh: basePlan.countryNameZh,
        countryNameEn: basePlan.countryNameEn,
        languageName: basePlan.languageName,
      });
      if (bp) {
        frontier = applyAiBlueprintToFrontier(frontier, planInput, bp);
        shouldSave = true;
      }
    }
  } else {
    const allowReadWrite = opts?.ensureAiBlueprint !== false;
    const bp =
      allowReadWrite && opts?.chatProvider
        ? await generateAiDemandBlueprint(opts.chatProvider, dossier, {
            countryCode: basePlan.countryCode,
            countryNameZh: basePlan.countryNameZh,
            countryNameEn: basePlan.countryNameEn,
            languageName: basePlan.languageName,
          })
        : null;
    frontier = initializeDiscoveryFrontier(planInput, {
      seenDomains: [...knownDomains],
      seenNames: [...knownNames],
      ...(bp ? { aiBlueprint: bp } : {}),
    });
    shouldSave = allowReadWrite;
  }

  if (shouldSave) {
    await repo.updateWorkspaceRecord(p, companyId, DISCOVERY_FRONTIER_KIND, frontierKey, frontier as unknown as Record<string, unknown>);
  }

  return { frontier, prospects: storedProspects, planInput, dossier };
}

/** 显式触发 AI 重新根据最新企业画像与产品推演本国需求蓝图与检索切片（保留历史已探索记录与排重库）。 */
export async function replanMarketDiscoveryFrontier(
  deps: DiscoveryFrontierDeps,
  p: Principal,
  companyId: string,
  input: FrontierScopeInput,
): Promise<{ frontier: MarketDiscoveryFrontier; prospects: ProspectPoolItem[] }> {
  const { frontier, prospects } = await getMarketDiscoveryFrontier(
    deps.repository,
    p,
    companyId,
    { ...input, refreshBlueprint: true },
    { chatProvider: deps.chatProvider, ensureAiBlueprint: true },
  );
  return { frontier, prospects };
}

/** 列出当前企业已建立的全部国家勘探图谱摘要。 */
export async function listCompanyDiscoveryFrontiers(repo: Repository, p: Principal, companyId: string): Promise<MarketDiscoveryFrontier[]> {
  const rows = await repo.listWorkspaceRecords(p, companyId, DISCOVERY_FRONTIER_KIND);
  return rows
    .map((r) => r.data as unknown as MarketDiscoveryFrontier)
    .filter((f) => Boolean(f?.frontierKey && Array.isArray(f.slices)))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

/** 执行一轮「AI 需求推演 + 非重复切片勘探 + AI 批量研判去噪」，增量入池并持久化。 */
/** F2 轻量自动深抓候选挑选（纯函数，测试锁定）：
 * 每轮勘探后对新入库的高分候选自动补全联系方式——不依赖托管开关。
 * 纪律：只碰 NEW 且从未深抓过的；必须有可抓的官网入口；分数门槛+每轮限额控成本。 */
export function pickAutoEnrichCandidates(prospects: ProspectPoolItem[], opts?: { minScore?: number; cap?: number }): ProspectPoolItem[] {
  const minScore = opts?.minScore ?? 80;
  const cap = opts?.cap ?? 3;
  return prospects
    .filter(
      (item) => item.status === 'NEW' && !item.enrichedAt && (item.matchScore ?? 0) >= minScore && Boolean(item.domain || item.websiteUrl),
    )
    .sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0))
    .slice(0, cap);
}

const inflightAutoEnrichKeys = new Set<string>();

/** 轮后异步自动深抓：串行执行、单企业失败不影响后续、frontier 级并发去重。 */
function scheduleAutoEnrichAfterRound(
  deps: DiscoveryFrontierDeps,
  p: Principal,
  companyId: string,
  frontierKey: string,
  candidates: ProspectPoolItem[],
): void {
  if (deps.env?.NODE_ENV === 'test' && !deps.dnsResolver) return;
  if (!candidates.length) return;
  const key = `auto-enrich:${companyId}:${frontierKey}`;
  if (inflightAutoEnrichKeys.has(key)) return;
  inflightAutoEnrichKeys.add(key);
  void (async () => {
    for (const cand of candidates) {
      await enrichFrontierPoolProspect(deps, p, companyId, frontierKey, cand.id).catch(() => undefined);
    }
  })().finally(() => {
    inflightAutoEnrichKeys.delete(key);
  });
}

export async function runMarketFrontierExploreRound(
  deps: DiscoveryFrontierDeps,
  p: Principal,
  companyId: string,
  req: FrontierExploreRequest,
  control?: {
    /** 协作式取消探测：在 AI 追加调用与最终落库前检查；命中则放弃全部写入（BE-00 取消纪律）。 */
    shouldAbort?: () => boolean;
  },
): Promise<{
  frontier: MarketDiscoveryFrontier;
  prospects: ProspectPoolItem[];
  newProspects: ProspectPoolItem[];
  filteredOut: Array<{ prospect: ProspectPoolItem; verdict: AiBuyerVerdict; reason: string }>;
  executedSlices: MarketDiscoveryFrontier['slices'];
  roundLog: MarketDiscoveryFrontier['recentRounds'][number];
  /** 协作式取消命中：本轮在落库前被中止，候选与勘探状态均未写入（调用方应如实告知用户）。 */
  aborted?: boolean;
}> {
  const { frontier, prospects, planInput, dossier } = await getMarketDiscoveryFrontier(
    deps.repository,
    p,
    companyId,
    {
      countryCode: req.countryCode,
      ...(req.productName ? { productName: req.productName } : {}),
      ...(req.offeringMode ? { offeringMode: req.offeringMode } : {}),
      ...(req.industryLabel ? { industryLabel: req.industryLabel } : {}),
      ...(req.refreshBlueprint ? { refreshBlueprint: true } : {}),
    },
    { chatProvider: deps.chatProvider, ensureAiBlueprint: true },
  );

  const skipNetworkProbe = deps.env?.NODE_ENV === 'test' && !deps.dnsResolver && !deps.fetchFn;
  // 测试环境半桩防护：fetch 已桩而 DNS 未桩时，域层默认 resolver 会真实 resolveMx 外呼——
  // 离线/VPN/全量负载下无常数界，是套件 flake 的物质根因。测试环境缺省即空桩，绝不真实出网；
  // 需要 DNS 行为的测试显式注入 stub（discovery-frontier.test.ts 先例）。
  const testSafeDns =
    deps.env?.NODE_ENV === 'test' && !deps.dnsResolver ? { resolveMx: async () => [], resolveTxt: async () => [] } : undefined;
  const result = await executeFrontierExplorationRound(frontier, prospects, planInput, {
    ...(req.sliceId ? { sliceId: req.sliceId } : {}),
    sliceCount: req.sliceCount ?? 2,
    ...(req.snowballTarget ? { snowballTarget: req.snowballTarget } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : testSafeDns ? { dnsResolver: testSafeDns } : {}),
    ...(deps.deepseekWebTools ? { deepseekWebTools: deps.deepseekWebTools } : {}),
    skipNetworkProbe,
    ...(deps.chatProvider
      ? {
          qualifyCandidates: (cands) => qualifyProspectsWithAi(deps.chatProvider, dossier, frontier.aiBlueprint, cands),
        }
      : {}),
  });

  // 协作式取消探测点①：切片勘探（网络检索+AI 研判，无副作用）完成后、自适应 AI 调用前。
  // 命中即放弃后续 AI 成本与全部写入——BE-00 纪律：取消后不得有任何业务副作用静默落库。
  if (control?.shouldAbort?.()) {
    return {
      frontier,
      prospects,
      newProspects: result.newProspects,
      filteredOut: result.filteredOut,
      executedSlices: result.executedSlices,
      roundLog: result.roundLog,
      aborted: true,
    };
  }

  // 按本轮真实命中与同行拦截反馈，动态让 AI 追加 1–2 个更精准的下一轮切口
  let finalFrontier = result.frontier;
  let finalRoundLog = result.roundLog;
  if (deps.chatProvider) {
    const adaptiveSlices = await proposeAdaptiveNextSlicesWithAi(
      deps.chatProvider,
      dossier,
      result.frontier,
      result.newProspects,
      result.filteredOut,
    );
    if (adaptiveSlices.length > 0) {
      finalRoundLog = { ...result.roundLog, adaptiveSlicesAdded: adaptiveSlices.length };
      finalFrontier = {
        ...result.frontier,
        slices: [...result.frontier.slices, ...adaptiveSlices],
        recentRounds: [finalRoundLog, ...result.frontier.recentRounds.slice(1)],
      };
    }
  }

  // 协作式取消探测点②：全轮唯一业务写操作（saveFrontierAndPool）之前的最后防线。
  if (control?.shouldAbort?.()) {
    return {
      frontier,
      prospects,
      newProspects: result.newProspects,
      filteredOut: result.filteredOut,
      executedSlices: result.executedSlices,
      roundLog: finalRoundLog,
      aborted: true,
    };
  }

  const mergedProspects = [...result.newProspects, ...prospects];
  await saveFrontierAndPool(deps.repository, p, companyId, finalFrontier, { kind: 'prepend-new', newItems: result.newProspects });

  // F2 轮后轻量自动深抓：高分新候选联系方式自动补全（限额 3/轮，异步串行不阻塞勘探响应）
  scheduleAutoEnrichAfterRound(deps, p, companyId, finalFrontier.frontierKey, pickAutoEnrichCandidates(result.newProspects));

  return {
    frontier: finalFrontier,
    prospects: mergedProspects,
    newProspects: result.newProspects,
    filteredOut: result.filteredOut,
    executedSlices: result.executedSlices,
    roundLog: finalRoundLog,
  };
}

/** 深抓装配器（单一事实源）：enrich 手动路径 / promote 入池自动路径 / 轮后高分自动路径共用同一套 Stage-2 深抓逻辑。 */
async function runStage2DeepEnrich(
  deps: DiscoveryFrontierDeps,
  p: Principal,
  companyId: string,
  frontier: MarketDiscoveryFrontier,
  prospect: ProspectPoolItem,
): Promise<ProspectPoolItem> {
  const dossier = deps.chatProvider
    ? await assembleCompanyDiscoveryDossier(deps.repository, p, companyId, {
        countryCode: frontier.countryCode,
        productName: frontier.productName,
        offeringMode: frontier.offeringMode,
        industryLabel: frontier.industryLabel,
      }).catch(() => null)
    : null;

  const enriched = await deepEnrichFrontierProspect(prospect, {
    productName: frontier.productName,
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
    ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
    ...(deps.deepseekWebTools ? { deepseekWebTools: deps.deepseekWebTools } : {}),
    ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
    ...(deps.chatProvider && dossier
      ? {
          qualifyWebsite: (cand, excerpt) => deepQualifyProspectWebsiteWithAi(deps.chatProvider, dossier, cand, excerpt),
        }
      : {}),
  });

  // 升级通道触发器：深抓穷尽仍零联系方式的高潜候选 → 自动 spawn 联络专项调查。
  // 三闸咬合：①纯判定四闸（一生一次/未排除/零产出/分达标）②每日预算硬顶 ③spawn 失败不污染深抓成果。
  if (deps.startContactInvestigation && shouldAutoSpawnContactInvestigation(enriched)) {
    const DAILY_CAP = 3;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    // 预算闸 fail-closed：计数查询失败即放弃本次触发——成本纪律在故障态不得开口。
    const invRows = await deps.repository.listWorkspaceRecords(p, companyId, 'INVESTIGATION').catch(() => null);
    if (!invRows) return enriched;
    const todayAutoCount = invRows.filter((row) => {
      const data = row.data as { autoTrigger?: { kind?: string }; createdAt?: string };
      if (data?.autoTrigger?.kind !== 'contact-enrichment') return false;
      const created = Date.parse(data.createdAt ?? '') || 0;
      return created >= todayStart.getTime();
    }).length;
    if (todayAutoCount < DAILY_CAP) {
      const frontierKey = frontier.frontierKey ?? makeFrontierKey(frontier.countryCode, frontier.productName);
      // 注入消毒：企业名/域名源自抓取不可信内容——剥离控制字符与换行（防任务书结构被注入改写）并限长。
      const safeName = enriched.legalName.replace(/[\r\n\t\u0000-\u001f]+/g, ' ').slice(0, 120);
      const siteHint = (enriched.domain ?? enriched.websiteUrl ?? '未知').replace(/[\r\n\t\u0000-\u001f\s]+/g, '').slice(0, 120) || '未知';
      const goal =
        `核实企业 ${safeName}（${enriched.countryCode}，官网/域名 ${siteHint}）的全部公开商务联络渠道——` +
        `采购邮箱、电话、Zalo/WhatsApp、官网联系表单页，逐项附逐字证据锚定。` +
        `背景：该企业被我方勘探管线判定为高潜买家（匹配分 ${enriched.matchScore}），但官网深抓未获得任何联系方式。` +
        `若找到联系方式，务必通过 register_candidate 的 contacts 字段结构化回写（该企业已在候选池，将走合并路径回写）。` +
        `若公开渠道确实穷尽不可得，如实声明缺口——诚实缺口优于编造。`;
      try {
        await deps.startContactInvestigation({
          principal: p,
          companyId,
          goal,
          countryCode: frontier.countryCode,
          productName: frontier.productName,
          autoTrigger: { kind: 'contact-enrichment', prospectId: enriched.id, frontierKey },
        });
        enriched.contactInvestigationAt = new Date().toISOString();
      } catch {
        // spawn 失败不回标——下次深抓仍可再触发，不吞掉深抓成果本身
      }
    }
  }

  return enriched;
}

/** Stage-2 按需深度验真：只对选中的高潜候选执行 T1 法人核验 + 官网采购入口/公开邮箱深抓 + AI 官网全文需求核实。 */
export async function enrichFrontierPoolProspect(
  deps: DiscoveryFrontierDeps,
  p: Principal,
  companyId: string,
  frontierKey: string,
  prospectId: string,
): Promise<{ prospect: ProspectPoolItem; frontier: MarketDiscoveryFrontier; prospects: ProspectPoolItem[] }> {
  const ctx = await loadFrontierContext(deps.repository, p, companyId, frontierKey);
  if (!ctx) throw new AppError(404, 'FRONTIER_NOT_FOUND', '未找到对应的国家勘探图谱');
  const { frontier, prospects } = ctx;
  if ((await marketBlocks(deps.repository, p, companyId)).has(frontier.countryCode))
    throw new AppError(409, 'MARKET_BLOCKED', '该国家已暂停或排除，请核对市场设置');

  const idx = prospects.findIndex((item) => item.id === prospectId);
  if (idx < 0) throw new AppError(404, 'PROSPECT_NOT_FOUND', '候选池中未找到该企业');

  const enriched = await runStage2DeepEnrich(deps, p, companyId, frontier, prospects[idx]!);

  const nextProspects = prospects.slice();
  nextProspects[idx] = enriched;
  const nextFrontier = recomputeFrontierCounts(frontier, nextProspects);
  await saveFrontierAndPool(
    deps.repository,
    p,
    companyId,
    nextFrontier,
    { kind: 'replace-item', item: enriched },
    { persistFrontier: ctx.persisted },
  );
  return { prospect: enriched, frontier: nextFrontier, prospects: nextProspects };
}

/** 一键将候选池企业导入正式客户工作台，并自动异步触发完整多源权威档案刷新。 */
export async function promoteFrontierPoolProspect(
  deps: DiscoveryFrontierDeps,
  p: Principal,
  companyId: string,
  frontierKey: string,
  prospectId: string,
  batch?: { batchId: string; batchLabel: string },
): Promise<{
  customerId: string;
  action: string;
  prospect: ProspectPoolItem;
  frontier: MarketDiscoveryFrontier;
  prospects: ProspectPoolItem[];
}> {
  const ctx = await loadFrontierContext(deps.repository, p, companyId, frontierKey);
  if (!ctx) throw new AppError(404, 'FRONTIER_NOT_FOUND', '未找到对应的国家勘探图谱');
  const { frontier, prospects } = ctx;
  if ((await marketBlocks(deps.repository, p, companyId)).has(frontier.countryCode))
    throw new AppError(409, 'MARKET_BLOCKED', '该国家已暂停或排除，请核对市场设置');

  const idx = prospects.findIndex((item) => item.id === prospectId);
  if (idx < 0) throw new AppError(404, 'PROSPECT_NOT_FOUND', '候选池中未找到该企业');
  let target = prospects[idx]!;

  // F1 入池即深抓：从未执行过 Stage-2 的候选在导入前自动补全联系方式——
  // 「存入客户池」的每一次点击都应带回该企业的可触达通道。深抓失败不阻塞
  // 入池（操作者的显式意图优先），但成果（若有）随入池一并持久化。
  if (!target.enrichedAt) {
    target = await runStage2DeepEnrich(deps, p, companyId, frontier, target).catch(() => target);
  }

  const primaryEmail = target.discoveredEmails?.[0];
  // 入池质量闸（BE-04）：域名字符串/品类短语等 AI 提取噪声无论何时都不具备入池资格——
  // 12-18 事故实证此类噪声越过 65 分门槛直进客户池。手动 promote 者看到如实拒绝原因；
  // 托管自动路径在调用点前已先行评估计数（见 autopilot 侧），此闸是最后防线。
  const quality = assessIntakeQuality({
    legalName: target.legalName,
    domain: target.domain,
    email: primaryEmail,
  });
  if (!quality.ok) throw new AppError(422, 'INTAKE_QUALITY_REJECTED', quality.reason);
  const intake = await deps.repository.createCustomerIntake(
    p,
    companyId,
    [
      {
        legalName: target.legalName,
        countryCode: target.countryCode,
        ...(target.domain ? { domain: target.domain } : {}),
        buyerType: target.aiBuyerCategory || target.buyerRole || target.sliceLabel,
        ...(primaryEmail ? { email: primaryEmail } : {}),
        // 决策人摆渡：深抓/调查发现的「姓名+职位+联系方式」全部随入池落为客户联系人——
        // 树名树姓的采购/技术决策人不再只剩主邮箱一个「企业公开联络」。
        // 邮箱通道与联系人的锚定由下游按值匹配自动完成（同邮箱即同一人）。
        ...(target.discoveredContacts?.length
          ? {
              extraContacts: target.discoveredContacts.slice(0, 8).map((c) => ({
                ...(c.name ? { name: c.name } : {}),
                ...(c.role ? { role: c.role } : {}),
                ...(c.kind === 'EMAIL' ? { email: c.value } : {}),
                ...(c.kind === 'WHATSAPP' ? { whatsapp: c.value } : {}),
                ...(c.sourceUrl ? { sourceUrl: c.sourceUrl } : {}),
              })),
            }
          : {}),
        // 轮次语义不变量：frontier 勘探从第 1 轮计；专题调查登记候选 discoveryRound 恒为 0（sentinel），
        // 对用户呈报「第 0 轮」是程序员计数法泄漏——如实呈报其真实来源性质。
        source: `${target.sourceName}（${target.discoveryRound >= 1 ? `第 ${target.discoveryRound} 轮` : '专题调查'} · ${target.sliceLabel}）`,
        sourceType: 'DISCOVERY',
        researchOrigin: {
          jobId: batch?.batchId ?? `frontier:${frontierKey}:r${target.discoveryRound}`,
          batchLabel:
            batch?.batchLabel ??
            `「${frontier.countryNameZh || frontier.countryCode}」${target.discoveryRound >= 1 ? `第 ${target.discoveryRound} 轮` : '专题'}勘探`,
          leadId: target.id,
          product: frontier.productName,
          sourceUrl: target.sourceUrl,
          websiteUrl: target.websiteUrl,
          aiEvidenceQuote: target.aiEvidenceQuote,
          aiDemandReason: target.aiDemandReason,
          frontierKey,
          round: target.discoveryRound,
          sliceLabel: target.sliceLabel,
          automatic: Boolean(batch),
          collectedAt: new Date().toISOString(),
        },
        marketScope: frontier.productName,
        linkedProducts: [frontier.productName],
        ...(target.aiDemandReason && target.aiEvidenceQuote
          ? { aiDemandReason: target.aiDemandReason, aiEvidenceQuote: target.aiEvidenceQuote }
          : {}),
        ...(target.aiOutreachAngle ? { aiOutreachAngle: target.aiOutreachAngle } : {}),
        ...(typeof target.matchScore === 'number' ? { matchScore: target.matchScore } : {}),
        ...(target.aiQualificationStage ? { aiQualificationStage: target.aiQualificationStage } : {}),
        note: [
          target.aiDemandReason && target.aiEvidenceQuote
            ? 'AI需求研判：' + target.aiDemandReason + ' 原文「' + target.aiEvidenceQuote + '」 ' + target.sourceUrl
            : '',
          target.aiOutreachAngle ? `切入建议：${target.aiOutreachAngle}` : '',
          target.summary,
          target.lei ? `LEI ${target.lei}` : '',
          target.supplierPortalUrl ? `采购入口 ${target.supplierPortalUrl}` : '',
        ]
          .filter(Boolean)
          .join('｜'),
      },
    ],
    false,
  );
  const created = intake[0];
  if (!created?.customerId) throw new AppError(500, 'PROMOTE_FAILED', '导入客户工作台失败');

  const existingChannels = await deps.repository.listCustomerChannels(p, created.customerId).catch(() => []);

  // 补充官网渠道（若已发现）
  if (target.websiteUrl || target.domain) {
    const webAddr = target.websiteUrl || `https://${target.domain}`;
    if (!existingChannels.some((ch) => ch.type === 'WEBSITE' && ch.address.toLowerCase() === webAddr.toLowerCase())) {
      await deps.repository
        .createCustomerChannel(p, {
          companyId,
          customerId: created.customerId,
          contactId: null,
          type: 'WEBSITE',
          scope: 'COMPANY',
          address: webAddr,
          displayName: target.domain || target.legalName,
          verificationStatus: target.httpAlive ? 'VERIFIED' : 'UNVERIFIED',
          sourceUrl: target.sourceUrl,
        })
        .catch(() => undefined);
    }
  }

  // 公开地址只作线索，保留人工复核和其他待办。全部公开邮箱（封顶 3）都建成渠道——
  // 原实现只保留 primaryEmail，深抓辛苦得来的第 2-6 个邮箱在入池途中无声丢失。
  const emailsToChannel = (target.discoveredEmails ?? []).slice(0, 3);
  if (emailsToChannel.length) {
    const reloaded = await deps.repository.getCustomer(p, created.customerId).catch(() => null);
    for (const email of emailsToChannel) {
      const contactId = reloaded?.contacts.find((c) => c.email?.toLowerCase() === email.toLowerCase())?.id ?? null;
      if (!existingChannels.some((ch) => ch.type === 'EMAIL' && ch.address.toLowerCase() === email.toLowerCase())) {
        await deps.repository
          .createCustomerChannel(p, {
            companyId,
            customerId: created.customerId,
            contactId,
            type: 'EMAIL',
            scope: contactId ? 'CONTACT' : 'COMPANY',
            address: email,
            displayName: target.aiBuyerCategory || target.legalName,
            verificationStatus: 'UNVERIFIED',
            sourceUrl: target.sourceUrl,
          })
          .catch(() => undefined);
      }
    }
  }

  // 电话/Zalo 通道（F4）：越南等电话文化市场这可能是唯一可触达通道
  for (const phone of (target.discoveredPhones ?? []).slice(0, 2)) {
    if (!existingChannels.some((ch) => ch.type === 'PHONE' && ch.address === phone)) {
      await deps.repository
        .createCustomerChannel(p, {
          companyId,
          customerId: created.customerId,
          contactId: null,
          type: 'PHONE',
          scope: 'COMPANY',
          address: phone,
          displayName: target.legalName,
          verificationStatus: 'UNVERIFIED',
          sourceUrl: target.sourceUrl,
        })
        .catch(() => undefined);
    }
  }

  const promoted: ProspectPoolItem = {
    ...target,
    status: 'PROMOTED',
    customerId: created.customerId,
  };
  const nextProspects = prospects.slice();
  nextProspects[idx] = promoted;
  const nextFrontier = recomputeFrontierCounts(frontier, nextProspects);
  await saveFrontierAndPool(
    deps.repository,
    p,
    companyId,
    nextFrontier,
    { kind: 'replace-item', item: promoted },
    { persistFrontier: ctx.persisted },
  );

  // 异步编译单客 AI 档案 + 刷新完整权威档案（非单测模式）
  if (deps.env?.NODE_ENV !== 'test') {
    scheduleBuyerBriefsAutoCompile(
      { repository: deps.repository, ...(deps.chatProvider ? { chatProvider: deps.chatProvider } : {}) },
      p,
      companyId,
      [created.customerId],
    );
    scheduleBuyerIntelligenceRefresh(
      {
        repository: deps.repository,
        env: deps.env,
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
        ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
        ...(deps.enrichmentClient ? { enrichmentClient: deps.enrichmentClient } : {}),
        ...(deps.announce ? { announce: deps.announce } : {}),
      },
      p,
      companyId,
      [created.customerId],
    );
  }

  return {
    customerId: created.customerId,
    action: created.action,
    prospect: promoted,
    frontier: nextFrontier,
    prospects: nextProspects,
  };
}

/** 将不匹配的企业永久标记排除，并把域名锁入负向排重名单，后续任何轮次绝不重搜。 */
export async function dismissFrontierPoolProspect(
  repo: Repository,
  p: Principal,
  companyId: string,
  frontierKey: string,
  prospectId: string,
): Promise<{ prospect: ProspectPoolItem; frontier: MarketDiscoveryFrontier; prospects: ProspectPoolItem[] }> {
  const ctx = await loadFrontierContext(repo, p, companyId, frontierKey);
  if (!ctx) throw new AppError(404, 'FRONTIER_NOT_FOUND', '未找到对应的国家勘探图谱');
  const { frontier, prospects } = ctx;

  const idx = prospects.findIndex((item) => item.id === prospectId);
  if (idx < 0) throw new AppError(404, 'PROSPECT_NOT_FOUND', '候选池中未找到该企业');

  const dismissed: ProspectPoolItem = { ...prospects[idx]!, status: 'DISMISSED' };
  const nextProspects = prospects.slice();
  nextProspects[idx] = dismissed;
  const dom = cleanDomainHost(dismissed.domain);
  const nextFrontier = recomputeFrontierCounts(
    {
      ...frontier,
      seenDomains: dom ? [...new Set([...frontier.seenDomains, dom])].slice(-250) : frontier.seenDomains,
      seenNames: [...new Set([...frontier.seenNames, dismissed.legalName])].slice(-300),
    },
    nextProspects,
  );
  // 排重锁（seenDomains/seenNames）随图谱持久化；图谱缺失的调查路径不创建虚假图谱——
  // 调查循环自身的去重读 pool 内 DISMISSED 状态（闸三），语义闭环不依赖排重锁。
  await saveFrontierAndPool(
    repo,
    p,
    companyId,
    nextFrontier,
    { kind: 'replace-item', item: dismissed },
    { persistFrontier: ctx.persisted },
  );
  return { prospect: dismissed, frontier: nextFrontier, prospects: nextProspects };
}

/** 撤销排重：将误排除的候选恢复为待深挖/已深挖状态，并从负向排除域名中解除锁定。 */
export async function restoreFrontierPoolProspect(
  repo: Repository,
  p: Principal,
  companyId: string,
  frontierKey: string,
  prospectId: string,
): Promise<{ prospect: ProspectPoolItem; frontier: MarketDiscoveryFrontier; prospects: ProspectPoolItem[] }> {
  const ctx = await loadFrontierContext(repo, p, companyId, frontierKey);
  if (!ctx) throw new AppError(404, 'FRONTIER_NOT_FOUND', '未找到对应的国家勘探图谱');
  const { frontier, prospects } = ctx;

  const idx = prospects.findIndex((item) => item.id === prospectId);
  if (idx < 0) throw new AppError(404, 'PROSPECT_NOT_FOUND', '候选池中未找到该企业');

  const target = prospects[idx]!;
  const restored: ProspectPoolItem = {
    ...target,
    status: target.customerId ? 'PROMOTED' : target.enrichedAt ? 'ENRICHED' : 'NEW',
  };
  const nextProspects = prospects.slice();
  nextProspects[idx] = restored;
  const dom = cleanDomainHost(restored.domain);
  const nextFrontier = recomputeFrontierCounts(
    {
      ...frontier,
      seenDomains: dom ? frontier.seenDomains.filter((d) => d !== dom) : frontier.seenDomains,
      seenNames: frontier.seenNames.filter((n) => n !== restored.legalName),
    },
    nextProspects,
  );
  await saveFrontierAndPool(repo, p, companyId, nextFrontier, { kind: 'replace-item', item: restored }, { persistFrontier: ctx.persisted });
  return { prospect: restored, frontier: nextFrontier, prospects: nextProspects };
}

/** 批量操作候选池企业（批量深挖 / 批量入客户台 / 批量排重 / 批量恢复）。 */
export async function batchFrontierProspectAction(
  deps: DiscoveryFrontierDeps,
  p: Principal,
  companyId: string,
  frontierKey: string,
  prospectIds: string[],
  action: 'enrich' | 'promote' | 'dismiss' | 'restore',
): Promise<{
  succeeded: number;
  failed: number;
  /** 逐项失败明细——批量操作的用户必须能回答「哪几家失败了、为什么」，否则部分失败等于静默丢失。 */
  failures: Array<{ prospectId: string; reason: string }>;
  frontier: MarketDiscoveryFrontier;
  prospects: ProspectPoolItem[];
}> {
  let succeeded = 0;
  let failed = 0;
  const failures: Array<{ prospectId: string; reason: string }> = [];
  let lastFrontier: MarketDiscoveryFrontier | null = null;
  let lastProspects: ProspectPoolItem[] = [];
  for (const pid of [...new Set(prospectIds)].slice(0, 20)) {
    try {
      const res =
        action === 'enrich'
          ? await enrichFrontierPoolProspect(deps, p, companyId, frontierKey, pid)
          : action === 'promote'
            ? await promoteFrontierPoolProspect(deps, p, companyId, frontierKey, pid)
            : action === 'restore'
              ? await restoreFrontierPoolProspect(deps.repository, p, companyId, frontierKey, pid)
              : await dismissFrontierPoolProspect(deps.repository, p, companyId, frontierKey, pid);
      lastFrontier = res.frontier;
      lastProspects = res.prospects;
      succeeded += 1;
    } catch (error) {
      failed += 1;
      failures.push({
        prospectId: pid,
        reason: error instanceof AppError ? error.message : error instanceof Error ? error.message : '未知错误',
      });
    }
  }
  if (!lastFrontier) {
    const ctx = await loadFrontierContext(deps.repository, p, companyId, frontierKey);
    if (!ctx) throw new AppError(404, 'FRONTIER_NOT_FOUND', '未找到对应的国家勘探图谱');
    lastFrontier = ctx.frontier;
    lastProspects = ctx.prospects;
  }
  return { succeeded, failed, failures, frontier: lastFrontier, prospects: lastProspects };
}

/** 人工修订 AI 需求客户蓝图（可改写定位、需求逻辑、同行排除词或买方画像，并即时重建待探索切片）。 */
export async function updateFrontierBlueprint(
  repo: Repository,
  p: Principal,
  companyId: string,
  frontierKey: string,
  patch: {
    companyPositioningSummary?: string;
    demandChainSummary?: string;
    competitorIndicators?: string[];
    noiseKeywords?: string[];
    clearBlueprint?: boolean;
  },
): Promise<{ frontier: MarketDiscoveryFrontier; prospects: ProspectPoolItem[] }> {
  const [frontierRows, prospects] = await Promise.all([
    repo.listWorkspaceRecords(p, companyId, DISCOVERY_FRONTIER_KIND, frontierKey),
    loadProspectPool(repo, p, companyId, frontierKey),
  ]);
  const frontierRec = frontierRows.find((r) => r.recordKey === frontierKey);
  if (!frontierRec) throw new AppError(404, 'FRONTIER_NOT_FOUND', '未找到对应的国家勘探图谱');
  const frontier = frontierRec.data as unknown as MarketDiscoveryFrontier;

  let nextFrontier: MarketDiscoveryFrontier;
  if (patch.clearBlueprint) {
    const { aiBlueprint: _drop, ...rest } = frontier;
    nextFrontier = { ...rest, updatedAt: new Date().toISOString() };
  } else if (frontier.aiBlueprint) {
    const nextBp = {
      ...frontier.aiBlueprint,
      ...(patch.companyPositioningSummary !== undefined ? { companyPositioningSummary: patch.companyPositioningSummary } : {}),
      ...(patch.demandChainSummary !== undefined ? { demandChainSummary: patch.demandChainSummary } : {}),
      competitorAndNoiseSignals: {
        ...frontier.aiBlueprint.competitorAndNoiseSignals,
        ...(patch.competitorIndicators !== undefined ? { competitorIndicators: patch.competitorIndicators } : {}),
        ...(patch.noiseKeywords !== undefined ? { noiseKeywords: patch.noiseKeywords } : {}),
      },
      generatedAt: new Date().toISOString(),
    };
    const { planInput } = await buildScopedPlanInput(repo, p, companyId, {
      countryCode: frontier.countryCode,
      productName: frontier.productName,
      offeringMode: frontier.offeringMode,
      industryLabel: frontier.industryLabel,
    });
    nextFrontier = applyAiBlueprintToFrontier(frontier, planInput, nextBp);
  } else {
    throw new AppError(400, 'BLUEPRINT_NOT_FOUND', '当前图谱尚未生成 AI 需求蓝图，请先点击「AI 推演找客蓝图」');
  }

  await saveFrontierAndPool(repo, p, companyId, nextFrontier, { kind: 'preserve' });
  return { frontier: nextFrontier, prospects };
}

/* ---------- frontier_explore_round 持久化工作流（BE-00 三平面统一 · 勘探平面） ---------- */

import { z } from 'zod';
import { defineWorkflow, type WorkflowDefinition } from '@firefly/durable';
import { announceToMainThread } from './announce.js';
import { assessIntakeQuality } from './intake-quality.js';

export const FRONTIER_EXPLORE_WORKFLOW = 'frontier_explore_round';

const frontierExploreWorkflowInput = z.object({
  companyId: z.string().uuid(),
  userId: z.string().uuid(),
  threadId: z.string().uuid().optional(),
  countryCode: z.string().trim().min(2).max(3),
  productName: z.string().trim().max(160).optional(),
  offeringMode: z.enum(['STANDARD_GOODS', 'CUSTOM_OEM', 'ENGINEERING_PROJECT', 'CONSUMER_GOODS', 'SOFTWARE_SERVICE']).optional(),
  industryLabel: z.string().trim().max(100).optional(),
  sliceCount: z.number().int().min(1).max(3).default(2),
  sliceId: z.string().trim().max(120).optional(),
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

/**
 * 单轮全球勘探持久化工作流：替代会话内同步内联执行（BE-00 事故平面——取消后仍在跑、
 * 副作用静默落库）。durable 化后具备任务身份、进度可见、协作式取消：
 * 取消经 ctx.isCancelled() 探针在最终落库前拦截，候选绝不静默写入；
 * 无论完成还是中止，都在同一 durable 步骤内向主对话如实汇报。
 */
export function defineFrontierExploreWorkflow(deps: DiscoveryFrontierDeps): WorkflowDefinition<unknown, unknown> {
  return defineWorkflow({
    name: FRONTIER_EXPLORE_WORKFLOW,
    inputSchema: frontierExploreWorkflowInput,
    run: async (ctx, input) => {
      const principal: Principal = { tenantId: ctx.tenantId, userId: input.userId, email: 'frontier@firefly.local', role: 'OWNER' };
      const report = await ctx.step('explore-round', async () => {
        const result = await runMarketFrontierExploreRound(
          deps,
          principal,
          input.companyId,
          {
            countryCode: input.countryCode.toUpperCase(),
            ...(input.productName ? { productName: input.productName } : {}),
            ...(input.offeringMode ? { offeringMode: input.offeringMode } : {}),
            ...(input.industryLabel ? { industryLabel: input.industryLabel } : {}),
            sliceCount: input.sliceCount ?? 2,
            ...(input.sliceId ? { sliceId: input.sliceId } : {}),
            ...(input.refreshBlueprint ? { refreshBlueprint: true } : {}),
            ...(input.snowballTarget ? { snowballTarget: input.snowballTarget } : {}),
          },
          { shouldAbort: () => ctx.isCancelled() },
        );
        const countryLabel = result.frontier.countryNameZh || input.countryCode.toUpperCase();
        // 画像完备度如实提醒（克制版）：仅在真实缺口时附一句，补全后自然消失。
        // 补全引导走自然路径——对话告知或上传资料解析，不推僵化问卷。
        let profileNote = '';
        try {
          const profile = await deps.repository.getLatestProfile(principal, input.companyId);
          if (profile) {
            const claims = await deps.repository.listClaims(principal, profile.id);
            const backed = claims.filter((c) => c.status === 'APPROVED');
            const ready = profileReadiness(backed, result.frontier.productName);
            const gaps: string[] = [];
            if (!ready.hasProduct) gaps.push('产品目录');
            if (!ready.hasUse) gaps.push('应用场景');
            if (gaps.length) {
              profileNote = ` 提醒：企业画像中${gaps.join('、')}缺少已核准依据，本轮匹配的贴合精度受限——可以直接在对话里告诉助手产品与用途情况，或上传资料文档由助手解析补全，之后匹配会明显更准。`;
            }
          }
        } catch {
          /* 完备度评估失败绝不拖累主链路 */
        }
        // 部分搜索切片降级如实呈报——全灭已在轮级抛硬失败走死信，此处只会有部分降级
        const roundFailures = result.roundLog.searchFailures ?? [];
        const searchFailureNote = roundFailures.length
          ? ` 注意：本轮 ${roundFailures.length} 条搜索切片因检索故障未完成（${roundFailures[0]!.slice(0, 120)}），已探索部分结果不受影响，但市场覆盖不完整。`
          : '';
        // 如实汇报与落库在同一 durable 步骤：取消只能停在步骤边界，汇报绝不被抑制。
        if (deps.announce) {
          await announceToMainThread(deps.announce, principal, input.companyId, {
            dedupeKey: `frontier-explore:${ctx.runId}`,
            category: 'workflow',
            title: result.aborted ? '勘探已按要求停止' : `「${countryLabel}」勘探完成`,
            summary: result.aborted
              ? `本轮「${countryLabel}」勘探在写入前已停止：已研判的 ${result.newProspects.length} 家候选按要求全部丢弃，候选池未发生任何变化。`
              : !result.newProspects.length
                ? `「${countryLabel}」第 ${result.roundLog.round} 轮没有新增候选买家。已有线索仍可在买方线索页核对。本次结果不能说明当地没有采购需求。${searchFailureNote}${profileNote}`
                : `「${countryLabel}」第 ${result.roundLog.round} 轮新增 ${result.newProspects.length} 家候选买家${result.filteredOut.length > 0 ? `，另排除 ${result.filteredOut.length} 家不匹配企业` : ''}。请先核对企业主体与采购依据，再决定是否存入客户池。${searchFailureNote}${profileNote}`,
          }).catch(() => undefined);
        }
        // 步骤结果只保留精简投影——完整候选对象体积大且不重现业务状态（落库为准）。
        return {
          aborted: result.aborted ?? false,
          round: result.roundLog.round,
          countryCode: result.frontier.countryCode,
          countryNameZh: result.frontier.countryNameZh,
          newCount: result.newProspects.length,
          filteredOutCount: result.filteredOut.length,
          poolTotal: result.prospects.length,
          roundLog: {
            duplicateSkippedCount: result.roundLog.duplicateSkippedCount,
            negativeDomainsApplied: result.roundLog.negativeDomainsApplied,
          },
          executedSlices: result.executedSlices.map((s) => ({ id: s.id, label: s.label })),
          newProspects: result.newProspects.slice(0, 20).map((prospect) => ({
            id: prospect.id,
            legalName: prospect.legalName,
            domain: prospect.domain,
            countryCode: prospect.countryCode,
            buyerRole: prospect.buyerRole,
            matchScore: prospect.matchScore,
            aiQualificationStage: prospect.aiQualificationStage,
            sliceLabel: prospect.sliceLabel,
            ...(prospect.snowballFrom ? { snowballFrom: prospect.snowballFrom } : {}),
          })),
        };
      });
      return report;
    },
  }) as unknown as WorkflowDefinition<unknown, unknown>;
}
