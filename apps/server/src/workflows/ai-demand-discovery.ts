/**
 * 全行业通用 AI 需求推演、批量买方研判与跨行业选国引擎（AI Demand-Driven Global Discovery）：
 *
 * 彻底摆脱「穷举行业正则字典 + 5 套固定切片模板」的局限，将「谁对本企业产品有真实潜在需求」交给 AI 基于完整企业画像与产品动态推导：
 * 1. assembleCompanyDiscoveryDossier：汇总企业画像事实、能力评估护栏、价目表、长期记忆、AI 作业契约与产品说明书；
 * 2. generateAiDemandBlueprint：零行业预设，针对任意「企业画像 × 产品 × 目标国家」推导多类下游需求买方画像、原生语种检索切片与同行排除规则；
 * 3. qualifyProspectsWithAi：宽网搜回候选后 2–4 秒批量语义研判（自动拦截同行竞争对手、上游供应商与无关企业，为每家合格买方输出需求依据与切入抓手）；
 * 4. deepQualifyProspectWebsiteWithAi：Stage-2 深度验真抓取官网全文后，由 AI 二次核实真实业务需求与具体切入点；
 * 5. proposeAdaptiveNextSlicesWithAi：按本轮真实命中与拦截反馈，动态生成下一轮更精准的垂直切口；
 * 6. recommendCrossIndustryMarketsWithAi：不强依赖海关 HS 统计，直接按企业画像与产品推荐最易出单的 3–5 个目标国家与买方画像。
 */
import { normalizedFactText } from '../db/profile-facts.js';
import { verdictEvidenceAnchor } from './evidence-anchor.js';
import { isProductFact } from './profile-readiness.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AI_BUYER_ARCHETYPE_CATEGORIES,
  AI_BUYER_VERDICTS,
  PRODUCT_OFFERING_MODES,
  type AiBuyerArchetype,
  type AiBuyerVerdict,
  type AiDemandBlueprint,
  type AiMarketOpportunityRecommendation,
  type DiscoveryFrontierSlice,
  type MarketDiscoveryFrontier,
  type Principal,
  type ProductOfferingMode,
  type ProspectPoolItem,
} from '@firefly/shared';
import { cleanDomainHost, directory } from '@firefly/domain';
import { FakeChatProvider, type ChatProvider } from '@firefly/harness';
import type { Repository } from '../db/types.js';
import { researchState } from './business-state.js';
import { buildMarketSearchAiContext } from './ai-execution-context.js';
import { listProductAiSpecs } from './product-ai-spec.js';
import { getCompanyAiProfile } from './company-ai-profile.js';
import { getCompanyMemory } from './company-memory.js';
import { getPriceCatalog } from './autopilot.js';
import { formatAssessmentDirectivesCompact, getAssessmentAiDirectives } from './assessment-ai-directives.js';

export const AI_MARKET_OPPORTUNITIES_KIND = 'AI_MARKET_OPPORTUNITIES';

export type CompanyDiscoveryDossier = {
  companyId: string;
  companyName: string;
  industry: string;
  productName: string;
  offeringMode: ProductOfferingMode;
  industryLabel: string;
  profileFingerprint: string;
  digestText: string;
  preferredBuyerSegments: string[];
  excludedBuyerSegments: string[];
  negativeKeywords: string[];
  applications: string[];
  certifications: string[];
  moqAndPricingHint: string;
  assessmentHint: string;
};

const isRealChatProvider = (provider?: ChatProvider): provider is ChatProvider =>
  Boolean(provider && !(provider instanceof FakeChatProvider));

const cleanStrings = (items: Array<string | undefined | null>, max = 12): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
};

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function makeHashId(prefix: string, seed: string): string {
  return `${prefix}_${createHash('sha1').update(seed).digest('hex').slice(0, 8)}`;
}

/** 汇总企业的完整画像、产品作业说明书、价目表、评估护栏与长期经营记忆，生成可供 AI 深度推理的需求档案。 */
export async function assembleCompanyDiscoveryDossier(
  repo: Repository,
  p: Principal,
  companyId: string,
  opts?: {
    productName?: string;
    offeringMode?: ProductOfferingMode;
    industryLabel?: string;
    countryCode?: string;
  },
): Promise<CompanyDiscoveryDossier> {
  const [company, state, specListRes, aiSearchCtx, companyProfileRes, memory, catalog, assessmentDir] = await Promise.all([
    repo.getCompany(p, companyId),
    researchState(repo, p, companyId).catch(() => ({ facts: [], history: [], profile: null, progress: null, reports: [], targets: [] })),
    listProductAiSpecs(repo, p, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
    buildMarketSearchAiContext(repo, p, companyId, {
      ...(opts?.productName ? { productName: opts.productName } : {}),
      ...(opts?.countryCode ? { countryCodes: [opts.countryCode.toUpperCase()] } : {}),
    }).catch(() => null),
    getCompanyAiProfile(repo, p, companyId).catch(() => null),
    getCompanyMemory(repo, p, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
    getPriceCatalog(repo, p, companyId).catch(() => []),
    getAssessmentAiDirectives(repo, p, companyId).catch(() => null),
  ]);

  const companyName = company?.displayName || '本企业';
  const companyIndustry = company?.industry || '';
  const allSpecs = specListRes.specs ?? [];
  const reqProdNorm = (opts?.productName ?? '').trim().toLowerCase();
  const reqIndNorm = (opts?.industryLabel ?? '').trim().toLowerCase();

  // 在全部产品说明书中精确/模糊查找；未传产品名时优先选第一份已编译的主营产品说明书
  const matchedSpec = reqProdNorm
    ? (allSpecs.find((s) => normalizedFactText(s.productName) === normalizedFactText(reqProdNorm)) ??
      allSpecs.find(
        (s) => s.productName.trim().toLowerCase().includes(reqProdNorm) || reqProdNorm.includes(s.productName.trim().toLowerCase()),
      ) ??
      null)
    : (aiSearchCtx?.productSpec ?? allSpecs[0] ?? null);

  const productOnlyClaims = state.facts.filter(isProductFact);
  const reqMatchesKnownClaim = Boolean(
    reqProdNorm &&
      productOnlyClaims.some(
        (f) =>
          f.product?.trim().toLowerCase() === reqProdNorm ||
          f.claimText.trim().toLowerCase().includes(reqProdNorm) ||
          reqProdNorm.includes(f.claimText.trim().toLowerCase()),
      ),
  );

  const specMatches = Boolean(
    matchedSpec &&
      (!opts?.offeringMode || matchedSpec.offeringMode === opts.offeringMode) &&
      (!reqIndNorm ||
        matchedSpec.industryLabel.trim().toLowerCase().includes(reqIndNorm) ||
        reqIndNorm.includes(matchedSpec.industryLabel.trim().toLowerCase())),
  );

  // 如果显式传入的产品名既不命中已编译产品说明书，也不命中任何 PRODUCT 画像事实，则视为全新/跨品类探索，严格隔离旧行业事实！
  const isCustomOverrideProduct = Boolean(
    reqProdNorm && !matchedSpec && !reqMatchesKnownClaim && (allSpecs.length > 0 || productOnlyClaims.length > 0),
  );

  const spec = specMatches ? matchedSpec : null;
  const resolvedProduct =
    opts?.productName?.trim() ||
    matchedSpec?.productName ||
    productOnlyClaims[0]?.product ||
    productOnlyClaims[0]?.claimText?.replace(/^主营产品[：:]\s*/, '').slice(0, 80) ||
    companyName;

  const offeringMode: ProductOfferingMode =
    opts?.offeringMode ??
    (specMatches && spec
      ? spec.offeringMode
      : /软件|云服务|咨询服务|运维服务|开发服务|外包服务|培训服务|\b(?:saas|software|consulting|cloud services?)\b/i.test(resolvedProduct)
        ? 'SOFTWARE_SERVICE'
        : 'STANDARD_GOODS');

  const industryLabel =
    opts?.industryLabel?.trim() ||
    (specMatches && spec ? spec.industryLabel : '') ||
    (!isCustomOverrideProduct ? companyIndustry : '') ||
    'B2B 跨行业供给';

  const hypotheses = isCustomOverrideProduct
    ? []
    : (companyProfileRes?.buyerGroups?.find((g) => g.ready && normalizedFactText(g.product) === normalizedFactText(resolvedProduct))
        ?.rows ?? []);
  const relevantClaims = isCustomOverrideProduct
    ? []
    : state.facts
        .filter(
          (f) =>
            !f.sensitive &&
            (f.product
              ? normalizedFactText(f.product) === normalizedFactText(resolvedProduct)
              : !/buyer|customer|客户|买方/i.test(f.category) ||
                normalizedFactText(f.claimText).includes(normalizedFactText(resolvedProduct))),
        )
        .slice(0, 22);

  const certifications = cleanStrings(
    relevantClaims
      .filter(
        (f) =>
          /CERT|QUALIF|STAND/i.test(f.category) || /\b(?:ISO|CE|UL|FDA|IATF|RoHS|REACH|SIRIM|IEC|MDR|HACCP|BRC|GMP)\b/i.test(f.claimText),
      )
      .map((f) => f.claimText),
    8,
  );

  const applications = cleanStrings(
    [
      ...(specMatches && spec ? spec.buyerIcp.applications : []),
      ...relevantClaims.filter((f) => f.category === 'APPLICATION').map((f) => f.claimText),
    ],
    8,
  );

  const matchedCatalog = isCustomOverrideProduct
    ? undefined
    : catalog.find((c) => c.productName.trim().toLowerCase() === resolvedProduct.trim().toLowerCase());

  const moqAndPricingHint = matchedCatalog
    ? `出厂参考：${matchedCatalog.currency} ${matchedCatalog.exwUnitPrice}/${matchedCatalog.unit}，MOQ ${matchedCatalog.moq}，交期 ${matchedCatalog.leadTime}，付款 ${matchedCatalog.paymentTerms}`
    : '暂无已登记价目表（请按常规 B2B 合理起订量匹配对应体量买家）';

  const assessmentHint = !isCustomOverrideProduct && assessmentDir ? formatAssessmentDirectivesCompact(assessmentDir) : '';

  const buyerRoles = specMatches ? (aiSearchCtx?.targetBuyerRoles ?? []) : [];
  const preferredBuyerSegments = cleanStrings(
    [
      ...(spec?.userEditedFields?.includes('buyerIcp') ? spec.buyerIcp.targetBuyerRoles : []),
      ...(!isCustomOverrideProduct ? (companyProfileRes?.contract.preferredBuyerSegments ?? []) : []),
    ],
    10,
  );

  const excludedBuyerSegments = cleanStrings(
    [
      ...(specMatches ? (aiSearchCtx?.excludedBuyerTypes ?? []) : []),
      ...(!isCustomOverrideProduct ? (companyProfileRes?.contract.excludedBuyerSegments ?? []) : []),
    ],
    10,
  );

  const negativeKeywords = cleanStrings(specMatches ? (aiSearchCtx?.negativeKeywords ?? []) : [], 12);

  const memoryRules = isCustomOverrideProduct
    ? []
    : memory.items
        .filter((m) => ['market_preference', 'customer_preference', 'learned_rule', 'commercial_redline'].includes(m.category))
        .slice(0, 6)
        .map((m) => `- [${m.category}] ${m.content}`);

  const lines = [
    `【企业名称】${isCustomOverrideProduct ? `${companyName}（当前专项拓展品类）` : companyName}`,
    `【所属行业】${industryLabel}（供给形态：${offeringMode}）`,
    `【核心产品/服务】${resolvedProduct}`,
    specMatches && spec?.aiDefinition ? `【产品AI定义】${spec.aiDefinition}` : '',
    !isCustomOverrideProduct && companyProfileRes?.contract.aiIdentity ? `【企业定位】${companyProfileRes.contract.aiIdentity}` : '',
    !isCustomOverrideProduct && companyProfileRes?.contract.coreAdvantages?.length
      ? `【核心能力与差异化】${companyProfileRes.contract.coreAdvantages.slice(0, 6).join('；')}`
      : '',
    !isCustomOverrideProduct && companyProfileRes?.contract.exportCapabilitySummary
      ? `【出口与产能概况】${companyProfileRes.contract.exportCapabilitySummary}`
      : '',
    applications.length ? `【典型应用场景】${applications.join('；')}` : '',
    certifications.length
      ? `【已有资质与认证】${certifications.join('；')}`
      : '【已有资质与认证】资料中尚未标注特定国际认证（切勿假设已持证，应优先匹配对应门槛买方或标明准入前置条件）',
    `【商业与产能口径】${moqAndPricingHint}`,
    assessmentHint ? `【企业外贸就绪度】${assessmentHint}` : '',
    buyerRoles.length ? '【产品与市场建议角色，需核实】' + buyerRoles.join('、') : '',
    preferredBuyerSegments.length ? `【企业偏好买方】${preferredBuyerSegments.join('、')}` : '',
    excludedBuyerSegments.length ? `【明确排除对象】${excludedBuyerSegments.join('、')}` : '',
    hypotheses.length
      ? '【潜在客户方向，仅供验证。按路径分开研究，不视作已确认客户或企业偏好。仅 BUYER 可作为直接买家假设】' +
        JSON.stringify(hypotheses.slice(0, 16).map((r) => [r.priority, r.channel, r.relationship, r.targets, r.cooperation]))
      : '',
    relevantClaims.length
      ? `【企业画像核心事实】\n${relevantClaims
          .slice(0, 14)
          .map((f) => `- [${f.category}] ${f.claimText}`)
          .join('\n')}`
      : '',
    memoryRules.length ? `【长期经营偏好与红线】\n${memoryRules.join('\n')}` : '',
  ].filter(Boolean);

  const digestText = lines.join('\n').slice(0, 5500);
  const profileFingerprint = createHash('sha1')
    .update(
      JSON.stringify({
        productName: resolvedProduct.toLowerCase(),
        offeringMode,
        industryLabel: industryLabel.toLowerCase(),
        buyerRoles,
        hypotheses,
        claims: relevantClaims.map((f) => f.claimText).slice(0, 12),
        preferredBuyerSegments,
        excludedBuyerSegments,
        moqAndPricingHint,
      }),
    )
    .digest('hex')
    .slice(0, 14);

  return {
    companyId,
    companyName,
    industry: companyIndustry,
    productName: resolvedProduct,
    offeringMode,
    industryLabel,
    profileFingerprint,
    digestText,
    preferredBuyerSegments,
    excludedBuyerSegments,
    negativeKeywords,
    applications,
    certifications,
    moqAndPricingHint,
    assessmentHint,
  };
}

const clampStr = (max: number, fallback = '') =>
  z.preprocess((v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : fallback), z.string());

const clampStrList = (maxItemLen: number, maxItems: number) =>
  z.preprocess(
    (v) =>
      Array.isArray(v)
        ? v
            .map((x) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, maxItemLen) : ''))
            .filter(Boolean)
            .slice(0, maxItems)
        : [],
    z.array(z.string()),
  );

const blueprintResponseSchema = z.object({
  companyPositioningSummary: clampStr(260).refine((s) => s.length >= 2),
  demandChainSummary: clampStr(320).refine((s) => s.length >= 2),
  buyerArchetypes: z
    .array(
      z.object({
        roleName: clampStr(60).refine((s) => s.length >= 2),
        category: z.enum(AI_BUYER_ARCHETYPE_CATEGORIES).catch('DISTRIBUTOR_IMPORTER'),
        buyerTier: clampStr(60, '腰部及区域活跃企业').transform((s) => s || '腰部及区域活跃企业'),
        whyTheyBuy: clampStr(200).refine((s) => s.length >= 2),
        typicalPainPoint: clampStr(160, '寻找稳定高性价比供应链').transform((s) => s || '寻找稳定高性价比供应链'),
        outreachAngle: clampStr(180).refine((s) => s.length >= 2),
        nativeSearchQueries: clampStrList(115, 3).refine((a) => a.length >= 1),
      }),
    )
    .min(2)
    .transform((arr) => arr.slice(0, 12)),
  applicationNiches: z
    .array(
      z.object({
        label: clampStr(50).refine((s) => s.length >= 2),
        rationale: clampStr(160, '细分场景需求').transform((s) => s || '细分场景需求'),
        searchQuery: clampStr(115).refine((s) => s.length >= 3),
      }),
    )
    .transform((arr) => arr.slice(0, 4))
    .catch([]),
  directoryQueries: z
    .array(
      z.object({
        label: clampStr(50).refine((s) => s.length >= 2),
        searchQuery: clampStr(115).refine((s) => s.length >= 3),
      }),
    )
    .transform((arr) => arr.slice(0, 3))
    .catch([]),
  competitorAndNoiseSignals: z
    .object({
      competitorIndicators: clampStrList(60, 8),
      upstreamIndicators: clampStrList(60, 6),
      noiseKeywords: clampStrList(50, 12),
    })
    .catch({ competitorIndicators: [], upstreamIndicators: [], noiseKeywords: [] }),
  gleifEntityTerms: clampStrList(40, 4).transform((arr) => (arr.length ? arr : ['industrial'])),
});

/**
 * 阶段一：AI 需求侧推演（零行业预设）。
 * 根据完整企业画像 + 具体产品 + 目标国家，让 AI 自主推导「谁是真实潜在需求买方、为什么买、用什么当地精准搜索词去挖、如何剔除同行」。
 */
export async function generateAiDemandBlueprint(
  chatProvider: ChatProvider | undefined,
  dossier: CompanyDiscoveryDossier,
  target: { countryCode: string; countryNameZh: string; countryNameEn: string; languageName: string },
): Promise<AiDemandBlueprint | null> {
  if (!isRealChatProvider(chatProvider)) return null;

  const systemPrompt = [
    '你是顶级全球 B2B 产业链需求分析师与海外精准获客专家。你服务的企业可能来自任意冷门、细分或新兴行业，绝不套用任何固定行业模板。',
    '请严格基于「本企业完整画像、能力体量、已有资质与具体产品」，站在【目标国家真实下游需求方】的视角推理：哪些企业可能采购？覆盖不同采购路径，条件允许时列出 6–12 类，细分品类按实际收窄，避免凑数。剔除企业明确排除的客群，区分会签单的买方和只影响选型的机构。',
    '核心纪律：',
    '1. 【严格区分买家与同行】：我们的客户是「使用、配套集成、工程采购、或本地进口分销」该产品的下游企业，绝对不是在目标国或中国生产同类产品的竞争对手制造商，也不是上游原材料供应商！',
    '2. 【体量与资质匹配】：结合我方产能、MOQ、认证情况合理锁定买家档次（例如暂无大牌认证/小批量快反时优先区域进口商、中小集成商、独立品牌商或维保替换渠道，不要盲目只盯国家电网或顶级巨头）。',
    '3. 【中文可读 + 原生精准搜索词】：roleName、applicationNiches[].label、directoryQueries[].label、companyPositioningSummary、demandChainSummary、whyTheyBuy、outreachAngle 必须全部用简洁自然的中文撰写（方便中国企业主直接看懂）；而 nativeSearchQueries、applicationNiches[].searchQuery、directoryQueries[].searchQuery 必须用目标国当地商业语言或英文撰写（除非目标国是 CN/TW/HK/SG，否则严禁出现中文），每条控制在 100 字符以内，直接命中目的国目标买方官网、本地经销商、下游整机/配套厂或垂直行业协会/展会名录；不要加 -site:（系统会自动注入）。',
    '4. 【GLEIF 法人库检索词】：gleifEntityTerms 给 2–4 个最能代表「下游买方企业名称特征」的英文/当地语言词根（如冷链蓄冷板写 cold chain / pharma logistics / refrigerated，而非中国制造词）。',
    '5. 严格只输出单个合法 JSON 对象（不要 Markdown 代码块、不要多余说明），字段必须完整对齐：',
    '   { companyPositioningSummary, demandChainSummary, buyerArchetypes: [{ roleName, category("END_USER"|"OEM_INTEGRATOR"|"DISTRIBUTOR_IMPORTER"|"PROJECT_CONTRACTOR"|"SERVICE_PROVIDER"), buyerTier, whyTheyBuy, typicalPainPoint, outreachAngle, nativeSearchQueries: string[] }], applicationNiches: [{ label, rationale, searchQuery }], directoryQueries: [{ label, searchQuery }], competitorAndNoiseSignals: { competitorIndicators: string[], upstreamIndicators: string[], noiseKeywords: string[] }, gleifEntityTerms: string[] }',
  ].join('\n');

  const userPrompt = [
    `目标国家：${target.countryNameZh}（${target.countryNameEn} / ${target.countryCode}，常用商业语言：${target.languageName}）`,
    '',
    dossier.digestText,
    '',
    '请立刻输出针对该目标国家的《潜在需求客户蓝图》JSON。',
  ].join('\n');

  try {
    const res = await chatProvider.chat({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      tools: [],
    });
    const raw = extractJsonObject(res.content ?? '');
    if (!raw) return null;
    // 兼容模型偶发字段同义词
    const normalizedRaw = {
      ...raw,
      buyerArchetypes: Array.isArray(raw['buyerArchetypes'])
        ? raw['buyerArchetypes']
        : Array.isArray(raw['archetypes'])
          ? raw['archetypes']
          : raw['buyerArchetypes'],
      gleifEntityTerms: raw['gleifEntityTerms'] ?? raw['entityTerms'] ?? raw['entitySearchTerms'],
    };
    const parsed = blueprintResponseSchema.safeParse(normalizedRaw);
    if (!parsed.success) {
      console.warn('[ai-demand] blueprint parse failed:', parsed.error.issues[0]);
      return null;
    }

    const now = new Date().toISOString();
    const archetypes: AiBuyerArchetype[] = parsed.data.buyerArchetypes.map((a, idx) => ({
      id: makeHashId('arch', `${idx}:${a.roleName}`),
      roleName: a.roleName,
      category: a.category,
      buyerTier: a.buyerTier,
      whyTheyBuy: a.whyTheyBuy,
      typicalPainPoint: a.typicalPainPoint,
      outreachAngle: a.outreachAngle,
      nativeSearchQueries: cleanStrings(a.nativeSearchQueries, 3),
    }));

    return {
      generatedBy: 'AI',
      profileFingerprint: dossier.profileFingerprint,
      companyPositioningSummary: parsed.data.companyPositioningSummary,
      demandChainSummary: parsed.data.demandChainSummary,
      buyerArchetypes: archetypes,
      applicationNiches: parsed.data.applicationNiches,
      directoryQueries: parsed.data.directoryQueries,
      competitorAndNoiseSignals: parsed.data.competitorAndNoiseSignals,
      gleifEntityTerms: cleanStrings(parsed.data.gleifEntityTerms, 4),
      generatedAt: now,
    };
  } catch {
    return null;
  }
}

const qualificationResponseSchema = z.object({
  evaluations: z.array(
    z.object({
      id: z.string().min(1),
      verdict: z.enum(AI_BUYER_VERDICTS).catch('UNVERIFIED'),
      matchScore: z.coerce.number().min(0).max(100).catch(50),
      buyerCategory: z.string().trim().min(1).max(40).default('待核买方'),
      cleanCompanyName: z.string().trim().min(2).max(80).optional(),
      demandReason: z.string().trim().min(2).max(200),
      evidenceQuote: z.string().trim().max(220).optional(),
      outreachAngle: z.string().trim().max(180).optional(),
    }),
  ),
});

export type AiQualificationBatchResult = {
  qualified: ProspectPoolItem[];
  filteredOut: Array<{ prospect: ProspectPoolItem; verdict: AiBuyerVerdict; reason: string }>;
  usedAi: boolean;
};

/**
 * 阶段三（方案 1A 宽网快速批量 AI 研判）：
 * 在候选进入候选池前，用 1 次轻量 JSON 调用批量研判 1–18 家候选：
 * - 自动踢出同行竞争对手、上游供应商、媒体目录或毫不相干的企业；
 * - 为每家通过的潜在买方生成精准的中文「需求依据」与「破冰切入点」并校准匹配分。
 */
export async function qualifyProspectsWithAi(
  chatProvider: ChatProvider | undefined,
  dossier: CompanyDiscoveryDossier,
  blueprint: AiDemandBlueprint | undefined,
  candidates: ProspectPoolItem[],
): Promise<AiQualificationBatchResult> {
  if (!candidates.length) return { qualified: [], filteredOut: [], usedAi: false };
  if (!isRealChatProvider(chatProvider)) {
    return {
      qualified: candidates.map((c) => ({
        ...c,
        aiVerdict: c.aiVerdict ?? 'UNVERIFIED',
        aiQualificationStage: c.aiQualificationStage ?? 'HEURISTIC',
      })),
      filteredOut: [],
      usedAi: false,
    };
  }

  const batch = candidates.slice(0, 18);
  const rest = candidates.slice(18);

  const systemPrompt = [
    '你是严格的 B2B 潜在客户资格审查专家。你要对照「我方企业画像与产品」逐家裁决搜回来的候选企业，绝不把同行竞争对手、上游供应商、新闻媒体、黄页目录或毫无采购关系的企业放进客户池。',
    '裁决标准（verdict）：',
    '- QUALIFIED_BUYER：明确有潜在采购或配套使用我方产品的下游企业（终端用户、下游整机/OEM厂、工程总包/集成商、目标国专业进口/经销商、本地运维服务商）；',
    '- POTENTIAL_PARTNER：虽非直接终端，但可作为本地代理、渠道伙伴或系统集成合作方；',
    '- COMPETITOR：同行制造商/同品类源头工厂/与我方直接竞争的品牌原厂（必须拦截）；',
    '- UPSTREAM_SUPPLIER：给我方提供原材料、通用设备或辅料的上游供应商（必须拦截）；',
    '- IRRELEVANT：新闻站、行业媒体、券商/投行研报站（如 domain 属银行/资本/证券却报道某上市公司）、招聘/黄页聚合、政府纯公告或跨行毫无业务关联的企业（必须拦截）。',
    '规则：',
    '1. 务必核对 domain 与企业主体是否一致——若 domain 是银行/投行/券商/新闻站/行业黄页/地方商会名录（例如 anbcapital、chemie.de、firmen-*、*-region.de、reuters 等），即便网页标题写了某制造业公司名，也必须判 IRRELEVANT（分数 ≤ 20）。',
    '2. 即使候选摘要信息较少，只要企业名称/域名/主营明显属于目标下游行业且在目标国经营，可给 QUALIFIED_BUYER 或 POTENTIAL_PARTNER（分数 55–85）；若明显是同行、媒体、目录或无关行业，坚决判 COMPETITOR 或 IRRELEVANT（分数 ≤ 30）。',
    '3. demandReason 用 1 句大白话中文说明「它为什么可能需要我方产品 / 用在哪个业务环节」（被拦截项则写清拦截原因，如「德国同品类制造商，属竞争对手」）。',
    '4. outreachAngle 用 1 句简短中文写首封开发信最容易打动对方的切入点（被拦截项可省略）。',
    '5. 若输入 name 看起来是网页 SEO 标题（如「某某产品 in 国家」或纯域名如 foo.com.sa），请从 summary/excerpt/domain 中提炼该企业真实简称填入 cleanCompanyName（若原 name 已是干净企业名则省略）。',
    '6. 严格输出单个 JSON 对象：{ "evaluations": [{ "id", "verdict", "matchScore", "buyerCategory", "cleanCompanyName"?, "demandReason", "evidenceQuote"?, "outreachAngle" }] }，必须覆盖输入列表中的每一个 id。',
    '7. evidenceQuote 为通过项必填：**逐字摘抄**该候选 summary 或 excerpt 中最能支撑需求判断的原文片段（8–120 字符），不得改写、翻译或概括——系统会逐字校验，摘抄不属实则需求依据作废。被拦截项可省略。',
  ].join('\n');

  const compactCandidates = batch.map((c) => ({
    id: c.id,
    name: c.legalName,
    country: c.countryCode,
    domain: c.domain ?? '',
    slice: c.sliceLabel,
    summary: c.summary.slice(0, 130),
    excerpt: c.evidenceExcerpt.slice(0, 220),
    url: c.sourceUrl.slice(0, 140),
  }));

  const userPrompt = [
    '=== 我方企业与产品 ===',
    dossier.digestText.slice(0, 2400),
    blueprint
      ? `\n=== 本国 AI 需求蓝图 ===\n需求链：${blueprint.demandChainSummary}\n目标买方类型：${blueprint.buyerArchetypes.map((a) => `${a.roleName}（${a.whyTheyBuy}）`).join('；')}\n同行特征警示：${blueprint.competitorAndNoiseSignals.competitorIndicators.join('、') || '同类制造商'}`
      : '',
    '\n=== 待研判候选企业列表 ===',
    JSON.stringify(compactCandidates),
  ].join('\n');

  try {
    const res = await chatProvider.chat({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      tools: [],
    });
    const raw = extractJsonObject(res.content ?? '');
    const parsed = raw ? qualificationResponseSchema.safeParse(raw) : null;
    if (!parsed || !parsed.success) {
      return {
        qualified: candidates.map((c) => ({ ...c, aiVerdict: c.aiVerdict ?? 'UNVERIFIED', aiQualificationStage: 'HEURISTIC' })),
        filteredOut: [],
        usedAi: false,
      };
    }

    const evalMap = new Map(parsed.data.evaluations.map((e) => [e.id, e]));
    const qualified: ProspectPoolItem[] = [];
    const filteredOut: Array<{ prospect: ProspectPoolItem; verdict: AiBuyerVerdict; reason: string }> = [];

    for (const cand of batch) {
      const ev = evalMap.get(cand.id);
      if (!ev) {
        qualified.push({ ...cand, aiVerdict: 'UNVERIFIED', aiQualificationStage: 'HEURISTIC' });
        continue;
      }
      const cleanName =
        ev.cleanCompanyName &&
        ev.cleanCompanyName.length >= 2 &&
        !/^https?:\/\//i.test(ev.cleanCompanyName) &&
        !/^[a-z0-9-]+\.[a-z]{2,}(?:\.[a-z]{2,})?$/i.test(ev.cleanCompanyName)
          ? ev.cleanCompanyName
          : cand.legalName;
      // BE-03 逐字锚定：demandReason 仅当 evidenceQuote 通过服务端确定性子串校验才成立——
      // 校验材料与 AI 实际所见一致（同样的切片）；编造/转述/翻译的伪依据连同 quote 一并作废，
      // 裁决与分数不受影响（证据污染不等于主体误判）。
      const snippetMaterial = `${cand.summary.slice(0, 130)}\n${cand.evidenceExcerpt.slice(0, 220)}`;
      const anchored = verdictEvidenceAnchor(ev.evidenceQuote, snippetMaterial);
      const enriched: ProspectPoolItem = {
        ...cand,
        legalName: cleanName,
        aiVerdict: ev.verdict,
        aiBuyerCategory: ev.buyerCategory,
        buyerRole: ev.buyerCategory || cand.buyerRole,
        ...(anchored.ok ? { aiDemandReason: ev.demandReason, aiEvidenceQuote: ev.evidenceQuote!.trim() } : {}),
        ...(ev.outreachAngle ? { aiOutreachAngle: ev.outreachAngle } : {}),
        aiQualificationStage: 'SNIPPET_AI',
        matchScore: Math.round(ev.matchScore),
      };
      if (ev.verdict === 'COMPETITOR' || ev.verdict === 'UPSTREAM_SUPPLIER' || ev.verdict === 'IRRELEVANT' || ev.matchScore < 35) {
        filteredOut.push({ prospect: enriched, verdict: ev.verdict, reason: ev.demandReason });
      } else {
        qualified.push(enriched);
      }
    }

    for (const extra of rest) {
      qualified.push({ ...extra, aiVerdict: 'UNVERIFIED', aiQualificationStage: 'HEURISTIC' });
    }
    return { qualified, filteredOut, usedAi: true };
  } catch {
    return {
      qualified: candidates.map((c) => ({ ...c, aiVerdict: c.aiVerdict ?? 'UNVERIFIED', aiQualificationStage: 'HEURISTIC' })),
      filteredOut: [],
      usedAi: false,
    };
  }
}

const deepWebsiteQualifySchema = z.object({
  verdict: z.enum(AI_BUYER_VERDICTS).catch('QUALIFIED_BUYER'),
  matchScore: z.coerce.number().min(0).max(100).catch(75),
  buyerCategory: z.string().trim().min(1).max(40),
  demandReason: z.string().trim().min(4).max(240),
  evidenceQuote: z.string().trim().max(240).optional(),
  outreachAngle: z.string().trim().min(4).max(220),
});

/**
 * Stage-2 深度验真（方案 1A 深入阶段）：
 * 抓取目标企业官网正文后，交由 AI 做基于第一手官网事实的深度需求核实与首信切入点提炼。
 */
export async function deepQualifyProspectWebsiteWithAi(
  chatProvider: ChatProvider | undefined,
  dossier: CompanyDiscoveryDossier,
  prospect: ProspectPoolItem,
  websiteExcerpt: string,
): Promise<ProspectPoolItem> {
  if (!isRealChatProvider(chatProvider) || websiteExcerpt.trim().length < 80) {
    return prospect;
  }
  try {
    const res = await chatProvider.chat({
      messages: [
        {
          role: 'system',
          content:
            '你是严谨的 B2B 外贸商机审核专家。请根据目标企业的【真实官网内容】对照【我方企业画像与产品】，核实它是否是真实下游潜在客户（注意辨别同行竞争对手/上游供应商），并给出精准需求依据和可直接用于开发信的首轮破冰切入点。严禁编造官网未提及的业务。严格输出单个 JSON：{ "verdict", "matchScore", "buyerCategory", "demandReason", "evidenceQuote", "outreachAngle" }。evidenceQuote 必须**逐字摘抄**官网正文中最能支撑需求判断的原文片段（8–120 字符），不得改写、翻译或概括——系统会逐字校验，摘抄不属实则需求依据作废。',
        },
        {
          role: 'user',
          content: [
            '=== 我方企业与产品 ===',
            dossier.digestText.slice(0, 2200),
            '',
            `=== 待深挖目标企业 ===`,
            `名称：${prospect.legalName}（${prospect.countryCode}，域名：${prospect.domain ?? '无'}）`,
            `初筛信息：${prospect.summary}`,
            '',
            '=== 目标企业官网正文摘录 ===',
            websiteExcerpt.slice(0, 3500),
          ].join('\n'),
        },
      ],
      tools: [],
    });
    const raw = extractJsonObject(res.content ?? '');
    const parsed = raw ? deepWebsiteQualifySchema.safeParse(raw) : null;
    if (!parsed || !parsed.success) return prospect;

    // BE-03 逐字锚定：与初筛同一约束——quote 不是官网摘录逐字切片时需求依据作废
    const anchored = verdictEvidenceAnchor(parsed.data.evidenceQuote, websiteExcerpt.slice(0, 3500));
    return {
      ...prospect,
      aiVerdict: parsed.data.verdict,
      matchScore: Math.round(parsed.data.matchScore),
      aiBuyerCategory: parsed.data.buyerCategory,
      buyerRole: parsed.data.buyerCategory,
      ...(anchored.ok ? { aiDemandReason: parsed.data.demandReason, aiEvidenceQuote: parsed.data.evidenceQuote!.trim() } : {}),
      aiOutreachAngle: parsed.data.outreachAngle,
      aiQualificationStage: 'WEBSITE_DEEP_AI',
    };
  } catch {
    return prospect;
  }
}

const adaptiveSlicesSchema = z.object({
  slices: z
    .array(
      z.object({
        dimension: z.enum(['ARCHETYPE', 'APPLICATION', 'DIRECTORY_HARVEST', 'GEOGRAPHY']).catch('APPLICATION'),
        label: z.string().trim().min(3).max(46),
        sublabel: z.string().trim().min(4).max(120),
        queryHint: z.string().trim().min(5).max(115),
      }),
    )
    .max(2),
});

/**
 * 动态自适应扩维：每轮勘探完成后，根据真实命中的优质买家与被 AI 拦截的噪音，
 * 让 AI 追加 1–2 个更精准的新切口，确保越找越准且绝不重复已有切片。
 */
export async function proposeAdaptiveNextSlicesWithAi(
  chatProvider: ChatProvider | undefined,
  dossier: CompanyDiscoveryDossier,
  frontier: MarketDiscoveryFrontier,
  latestQualified: ProspectPoolItem[],
  latestFiltered: Array<{ prospect: ProspectPoolItem; verdict: AiBuyerVerdict; reason: string }>,
): Promise<DiscoveryFrontierSlice[]> {
  if (!isRealChatProvider(chatProvider)) return [];
  const pendingCount = frontier.slices.filter((s) => s.status === 'PENDING').length;
  // 当待探索切片还很多且本轮拦截率不高时，不必每轮都额外消耗 LLM 追加
  if (pendingCount >= 6 && latestFiltered.length < 3) return [];
  if (frontier.slices.length >= 26) return [];

  try {
    const res = await chatProvider.chat({
      messages: [
        {
          role: 'system',
          content:
            '你是全球 B2B 找客搜索策略优化师。请复盘本轮真实搜索结果（哪些切口挖到了高潜买方、哪些切口混入了同行或无关站），提出 1–2 个与已有切片完全不重复、更精准直击目标国下游需求方的新搜索切片。queryHint 必须使用目标国当地语言或英文（≤105字符），严禁加 -site:。严格输出 JSON：{ "slices": [{ "dimension": "ARCHETYPE"|"APPLICATION"|"DIRECTORY_HARVEST"|"GEOGRAPHY", "label", "sublabel", "queryHint" }] }。',
        },
        {
          role: 'user',
          content: [
            `目标国家：${frontier.countryNameZh}（${frontier.countryNameEn} / ${frontier.countryCode}）`,
            `产品与行业：${dossier.productName}（${dossier.industryLabel}）`,
            `已有切片（请勿重复）：${frontier.slices
              .slice(0, 18)
              .map((s) => `${s.label} [${s.queryHint}]`)
              .join('；')}`,
            `本轮通过 AI 研判的优质客户（${latestQualified.length} 家）：${
              latestQualified
                .slice(0, 5)
                .map((p) => `${p.legalName}（${p.aiBuyerCategory ?? p.buyerRole}：${p.aiDemandReason ?? p.summary}）`)
                .join('；') || '无'
            }`,
            `本轮被 AI 拦截的同行/无关项（${latestFiltered.length} 家）：${
              latestFiltered
                .slice(0, 5)
                .map((f) => `${f.prospect.legalName}（${f.verdict}：${f.reason}）`)
                .join('；') || '无'
            }`,
          ].join('\n'),
        },
      ],
      tools: [],
    });
    const raw = extractJsonObject(res.content ?? '');
    const parsed = raw ? adaptiveSlicesSchema.safeParse(raw) : null;
    if (!parsed || !parsed.success) return [];

    const existingQueries = new Set(frontier.slices.map((s) => s.queryHint.toLowerCase()));
    const out: DiscoveryFrontierSlice[] = [];
    for (const s of parsed.data.slices) {
      const qNorm = s.queryHint.replace(/\s+/g, ' ').trim();
      if (existingQueries.has(qNorm.toLowerCase())) continue;
      existingQueries.add(qNorm.toLowerCase());
      out.push({
        id: makeHashId(`ai_${s.dimension.toLowerCase()}`, `${qNorm}:${frontier.totalRounds + 1}`),
        dimension: s.dimension,
        label: `AI 动态切口·${s.label.slice(0, 26)}`,
        sublabel: s.sublabel,
        queryHint: qNorm.slice(0, 118),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
      });
    }
    return out;
  } catch {
    return [];
  }
}

const marketRecSchema = z.object({
  companySummary: clampStr(260).refine((s) => s.length >= 2),
  recommendedOfferingMode: z.enum(PRODUCT_OFFERING_MODES).catch('STANDARD_GOODS').optional(),
  recommendedMarkets: z
    .array(
      z.object({
        countryCode: clampStr(4)
          .transform((s) => s.toUpperCase().slice(0, 2))
          .refine((s) => /^[A-Z]{2}$/.test(s)),
        fitScore: z.coerce.number().min(30).max(99).catch(75),
        entryDifficulty: z.enum(['EASY', 'MEDIUM', 'HARD']).catch('MEDIUM'),
        whyThisMarket: clampStr(240).refine((s) => s.length >= 2),
        idealBuyerTypes: clampStrList(60, 4).refine((a) => a.length >= 1),
        firstOrderStrategy: clampStr(220).refine((s) => s.length >= 2),
        complianceWatchouts: clampStrList(90, 4),
        estimatedCycle: clampStr(45, '2–4 个月').transform((s) => s || '2–4 个月'),
      }),
    )
    .min(2)
    .transform((arr) => arr.slice(0, 5)),
});

function fallbackMarketRecommendations(dossier: CompanyDiscoveryDossier): AiMarketOpportunityRecommendation {
  const mode = dossier.offeringMode;
  const presets: Array<{
    code: string;
    fitScore: number;
    entryDifficulty: 'EASY' | 'MEDIUM' | 'HARD';
    whyThisMarket: string;
    idealBuyerTypes: string[];
    firstOrderStrategy: string;
    complianceWatchouts: string[];
    estimatedCycle: string;
  }> =
    mode === 'SOFTWARE_SERVICE'
      ? ['SG', 'GB', 'AU'].map((code) => ({
          code,
          fitScore: 50,
          entryDifficulty: 'MEDIUM' as const,
          whyThisMarket: '待验证的英语服务市场，需先核对本地需求、语言支持和服务覆盖。',
          idealBuyerTypes: ['企业业务部门', '信息化负责人', '本地实施与咨询伙伴'],
          firstOrderStrategy: '先确认业务场景、预算和决策人，再提供试用或小范围试点。',
          complianceWatchouts: ['确认数据处理、部署区域和服务协议要求'],
          estimatedCycle: '待确认',
        }))
      : mode === 'ENGINEERING_PROJECT'
        ? [
            {
              code: 'MY',
              fitScore: 84,
              entryDifficulty: 'EASY',
              whyThisMarket: '基建与工业升级活跃，英语沟通顺畅，对高性价比中国工程配套接受度高。',
              idealBuyerTypes: ['本地 EPC 总包商', '机电工程分包商', '区域工业设备库存代理'],
              firstOrderStrategy: '避开漫长国家业主入库期，优先切入已中标二线 EPC 与本地机电分包采购。',
              complianceWatchouts: ['确认当地行业技术规范与业主准入清单（AVL）要求'],
              estimatedCycle: '2–3 个月',
            },
            {
              code: 'SA',
              fitScore: 81,
              entryDifficulty: 'MEDIUM',
              whyThisMarket: '大型基建与产业园区持续扩建，采购预算充足，偏好整套交付与稳定交期。',
              idealBuyerTypes: ['中东工程总包商', '本地代理贸易商', '工业园运维承包商'],
              firstOrderStrategy: '绑定当地有业主准入资质的工程代理共同投标或做备件替换切入。',
              complianceWatchouts: ['注意 SASO / SABER 清关合规与付款保函条款'],
              estimatedCycle: '3–5 个月',
            },
            {
              code: 'BR',
              fitScore: 76,
              entryDifficulty: 'MEDIUM',
              whyThisMarket: '南美体量最大的工程与工业市场，对具备稳定产能和成本优势的海外工厂需求旺盛。',
              idealBuyerTypes: ['本地工业进口商', '区域工程集成商', '设备维保服务商'],
              firstOrderStrategy: '先找具备自主清关与本地仓储能力的专业进口代理合作试单。',
              complianceWatchouts: ['核算巴西进口综合税负与本地认证要求'],
              estimatedCycle: '3–6 个月',
            },
          ]
        : mode === 'CONSUMER_GOODS'
          ? [
              {
                code: 'JP',
                fitScore: 83,
                entryDifficulty: 'MEDIUM',
                whyThisMarket: '细分消费与 OEM 代工需求成熟，复购稳定，重视品质稳定性与小批量柔单能力。',
                idealBuyerTypes: ['专业品类进口商社', '独立品牌贴牌方', '连锁渠道供应链采购'],
                firstOrderStrategy: '突出打样速度、品控溯源与小 MOQ 定制优势，切入垂直品牌与专业商社。',
                complianceWatchouts: ['核对食品/消费品进口检疫与日文标签规范'],
                estimatedCycle: '2–4 个月',
              },
              {
                code: 'MY',
                fitScore: 82,
                entryDifficulty: 'EASY',
                whyThisMarket: '东南亚商贸枢纽，华商与英语渠道丰富，试单门槛低且便于辐射周边东盟市场。',
                idealBuyerTypes: ['区域进口分销商', '连锁零售采购商', '本地自有品牌方'],
                firstOrderStrategy: '用现货组合或低起订量试销装快速拿下首批分销试单。',
                complianceWatchouts: ['注意目标渠道是否要求清真（Halal）或本地注册'],
                estimatedCycle: '1–2 个月',
              },
              {
                code: 'DE',
                fitScore: 78,
                entryDifficulty: 'HARD',
                whyThisMarket: '欧洲最大消费与渠道中心，客单价和品牌溢价高，适合作为中长期高毛利阵地。',
                idealBuyerTypes: ['德国专业品类进口商', '欧洲独立垂直品牌商', '连锁专业零售买手'],
                firstOrderStrategy: '准备完整英文/德文成分检测与合规说明，主打差异化与环保包装卖点。',
                complianceWatchouts: ['需提前核实欧盟包装法 EPR 及对应品类安全标准'],
                estimatedCycle: '3–6 个月',
              },
            ]
          : [
              {
                code: 'DE',
                fitScore: 85,
                entryDifficulty: 'MEDIUM',
                whyThisMarket: '欧洲制造业与工业分销核心，下游整机厂与专业渠道密集，重视工艺稳定性与交期履约。',
                idealBuyerTypes: ['德国专业工业分销商', '下游设备整机/OEM 厂', '本地系统集成商'],
                firstOrderStrategy: '直接主打核心参数对标、快速打样与本地备件替代优势，优先触达腰部 Fachhändler 与集成商。',
                complianceWatchouts: ['确认欧盟 CE/RoHS/REACH 等基础准入资料是否齐备'],
                estimatedCycle: '2–4 个月',
              },
              {
                code: 'MY',
                fitScore: 83,
                entryDifficulty: 'EASY',
                whyThisMarket: '东盟制造与区域转口中心，英语商业环境成熟、准入友好，非常适合快速验证首单。',
                idealBuyerTypes: ['本地授权设备经销商', '工业制造终端工厂', '区域系统集成与维保商'],
                firstOrderStrategy: '提供清晰英文选型资料与快速交付承诺，直接切入当地二线分销商与外资工厂采购。',
                complianceWatchouts: ['按具体品类核查是否涉及 SIRIM 或特种设备许可'],
                estimatedCycle: '1–3 个月',
              },
              {
                code: 'MX',
                fitScore: 79,
                entryDifficulty: 'MEDIUM',
                whyThisMarket: '北美近岸制造中心，工业配套与设备采购持续扩张，对高性价比中国工业供应链需求强劲。',
                idealBuyerTypes: ['蒙特雷/巴希奥制造配套厂', '本地工业品进口分销商', '产线系统集成商'],
                firstOrderStrategy: '聚焦新莱昂、瓜纳华托等制造集群，提供西/英双语选型与明确交期方案。',
                complianceWatchouts: ['核查 NOM 认证适用性及美墨供应链原产地要求'],
                estimatedCycle: '2–4 个月',
              },
            ];

  return {
    companySummary: `${dossier.companyName} · ${dossier.productName}（${dossier.industryLabel}）：以下为待调研的候选市场，尚未核实实际订单或采购需求。`,
    productName: dossier.productName,
    offeringMode: dossier.offeringMode,
    industryLabel: dossier.industryLabel,
    profileFingerprint: dossier.profileFingerprint,
    generatedBy: 'FALLBACK',
    recommendedMarkets: presets.map((item) => {
      const place = directory.find((d) => d.code === item.code);
      return {
        countryCode: item.code,
        countryNameZh: place?.name ?? item.code,
        countryNameEn: place?.en ?? item.code,
        fitScore: item.fitScore,
        entryDifficulty: item.entryDifficulty,
        whyThisMarket: item.whyThisMarket,
        idealBuyerTypes: item.idealBuyerTypes,
        firstOrderStrategy: item.firstOrderStrategy,
        complianceWatchouts: item.complianceWatchouts,
        estimatedCycle: item.estimatedCycle,
      };
    }),
    generatedAt: new Date().toISOString(),
  };
}

/**
 * 跨行业 AI 直推目标市场与潜在需求客户画像（不强制依赖海关 HS 统计，任意冷门/新兴/服务/OEM 行业均可直接运行）。
 */
export async function recommendCrossIndustryMarketsWithAi(
  repo: Repository,
  p: Principal,
  companyId: string,
  chatProvider: ChatProvider | undefined,
  opts?: {
    productName?: string;
    offeringMode?: ProductOfferingMode;
    industryLabel?: string;
    forceRefresh?: boolean;
    cacheOnly?: boolean;
    excludeCountries?: string[];
  },
): Promise<AiMarketOpportunityRecommendation> {
  const dossier = await assembleCompanyDiscoveryDossier(repo, p, companyId, opts);
  const recordKey = `opp::${dossier.productName.toLowerCase().slice(0, 64)}`;

  // 读取企业全球目标市场组合中的「永久排除名单」与「优先大洲范围」，确保 AI 推荐严格避开用户排除的国家
  const portfolioRecs = await repo.listWorkspaceRecords(p, companyId, 'GLOBAL_MARKET_PORTFOLIO', 'default').catch(() => []);
  const portfolioData = portfolioRecs.find((r) => r.recordKey === 'default')?.data as
    | {
        entries?: Array<{ countryCode?: string; status?: string }>;
        focusRegions?: string[];
      }
    | undefined;
  const excludedSet = new Set<string>(['CN']);
  for (const e of portfolioData?.entries ?? []) {
    if (e.status === 'EXCLUDED' && typeof e.countryCode === 'string') {
      excludedSet.add(e.countryCode.trim().toUpperCase());
    }
  }
  for (const cc of opts?.excludeCountries ?? []) {
    if (cc.trim()) excludedSet.add(cc.trim().toUpperCase());
  }
  const focusRegions = Array.isArray(portfolioData?.focusRegions)
    ? portfolioData!.focusRegions.filter((r): r is string => typeof r === 'string' && Boolean(r.trim()) && r !== '全球')
    : [];

  const filterOutExcluded = (rec: AiMarketOpportunityRecommendation): AiMarketOpportunityRecommendation => {
    const filtered = rec.recommendedMarkets.filter((m) => !excludedSet.has(m.countryCode.toUpperCase()));
    return filtered.length === rec.recommendedMarkets.length ? rec : { ...rec, recommendedMarkets: filtered };
  };

  if (!opts?.forceRefresh) {
    const existing = await repo.listWorkspaceRecords(p, companyId, AI_MARKET_OPPORTUNITIES_KIND).catch(() => []);
    const exact = existing.find((r) => r.recordKey === recordKey)?.data as unknown as AiMarketOpportunityRecommendation | undefined;
    const hit = exact;
    if (
      hit &&
      hit.productName?.toLowerCase() === dossier.productName.toLowerCase() &&
      hit.profileFingerprint === dossier.profileFingerprint &&
      hit.offeringMode === dossier.offeringMode &&
      Array.isArray(hit.recommendedMarkets) &&
      hit.recommendedMarkets.length >= 2 &&
      (opts?.cacheOnly || hit.generatedBy === 'AI' || !isRealChatProvider(chatProvider))
    ) {
      const cleaned = filterOutExcluded(hit);
      if (cleaned.recommendedMarkets.length >= 2 || opts?.cacheOnly) {
        return cleaned;
      }
    }
    if (opts?.cacheOnly) {
      return filterOutExcluded(fallbackMarketRecommendations(dossier));
    }
  }

  let recommendation: AiMarketOpportunityRecommendation | null = null;
  if (isRealChatProvider(chatProvider)) {
    try {
      const excludedList = [...excludedSet].filter((c) => c !== 'CN');
      const regionNote = focusRegions.length
        ? `用户当前设置了重点拓展大洲/区域：${focusRegions.join('、')}，请优先在这些区域内挑选目标国家。`
        : '用户面向全球开放市场，不限大洲，请从全球范围（欧/美/亚/中东/拉美/非/大洋洲）按真实需求最优排序。';
      const excludedNote = excludedList.length ? `严禁推荐以下已被用户明确排除的国家代码：${excludedList.join(', ')}。` : '';
      const res = await chatProvider.chat({
        messages: [
          {
            role: 'system',
            content: [
              '你是跨行业全球 B2B 出海选品与需求市场策略顾问。你要完全基于「我方企业画像、现有资质、产能/价位特征与具体产品」，直接推荐最值得优先切入的 4–6 个出口目标国家（供用户参考采纳，用户可随时自由增删），并指明每个国家最容易成交的下游潜在需求客户类型。',
              '核心原则：',
              '1. 绝不千篇一律，必须按该产品的真实全球下游产业集群、认证壁垒与我方当前资质体量综合推荐（例如：尚未拿 FDA/MDR 的医疗或食品小厂不要首推美国高壁垒市场，应先推准入快、首单周期短的国家；工业制造/冷链/激光/化工/软件等按真实需求国排序）。',
              '2. 明确包含 1–2 个「首单快/低门槛」市场和 2–3 个「高价值/大需求」市场，拉开梯度。',
              `3. countryCode 必须是 2 位大写 ISO 国家码（如 DE / MY / US / JP / MX / BR / SA / AE / VN / ID / GB / FR / AU / ZA / KR / PL / TH / CL / TR 等，禁止推荐 CN）。${regionNote} ${excludedNote}`,
              '4. 严格输出单个 JSON 对象：{ "companySummary", "recommendedOfferingMode", "recommendedMarkets": [{ "countryCode", "fitScore"(30-99), "entryDifficulty"("EASY"|"MEDIUM"|"HARD"), "whyThisMarket", "idealBuyerTypes": string[], "firstOrderStrategy", "complianceWatchouts": string[], "estimatedCycle" }] }。',
            ].join('\n'),
          },
          { role: 'user', content: dossier.digestText },
        ],
        tools: [],
      });
      const raw = extractJsonObject(res.content ?? '');
      const normalizedRec = raw
        ? {
            ...raw,
            recommendedMarkets: Array.isArray(raw['recommendedMarkets'])
              ? raw['recommendedMarkets']
              : Array.isArray(raw['markets'])
                ? raw['markets']
                : raw['recommendedMarkets'],
          }
        : null;
      const parsed = normalizedRec ? marketRecSchema.safeParse(normalizedRec) : null;
      if (parsed && !parsed.success) {
        console.warn('[ai-demand] marketRec parse failed:', parsed.error.issues[0]);
      }
      if (parsed && parsed.success) {
        const seenCc = new Set<string>();
        const markets = parsed.data.recommendedMarkets
          .map((m) => {
            const cc = m.countryCode.toUpperCase();
            if (excludedSet.has(cc) || seenCc.has(cc)) return null;
            seenCc.add(cc);
            const place = directory.find((d) => d.code === cc);
            return {
              countryCode: cc,
              countryNameZh: place?.name ?? cc,
              countryNameEn: place?.en ?? cc,
              fitScore: Math.round(m.fitScore),
              entryDifficulty: m.entryDifficulty,
              whyThisMarket: m.whyThisMarket,
              idealBuyerTypes: m.idealBuyerTypes,
              firstOrderStrategy: m.firstOrderStrategy,
              complianceWatchouts: m.complianceWatchouts,
              estimatedCycle: m.estimatedCycle,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
        if (markets.length >= 2) {
          recommendation = {
            companySummary: parsed.data.companySummary,
            productName: dossier.productName,
            offeringMode: parsed.data.recommendedOfferingMode ?? dossier.offeringMode,
            industryLabel: dossier.industryLabel,
            profileFingerprint: dossier.profileFingerprint,
            generatedBy: 'AI',
            recommendedMarkets: markets,
            generatedAt: new Date().toISOString(),
          };
        }
      }
    } catch {
      /* fallback below */
    }
  }

  const finalRec = filterOutExcluded(recommendation ?? fallbackMarketRecommendations(dossier));
  await repo
    .updateWorkspaceRecord(p, companyId, AI_MARKET_OPPORTUNITIES_KIND, recordKey, finalRec as unknown as Record<string, unknown>)
    .catch(() => undefined);
  return finalRec;
}

/** 清理不合规或重复的被拦截域名，供 frontier 写回负向排重名单。 */
export function extractBlockedDomainsFromFiltered(
  filteredOut: Array<{ prospect: ProspectPoolItem; verdict: AiBuyerVerdict; reason: string }>,
): { domains: string[]; names: string[] } {
  const domains: string[] = [];
  const names: string[] = [];
  for (const item of filteredOut) {
    const d = cleanDomainHost(item.prospect.domain);
    if (d) domains.push(d);
    if (item.prospect.legalName) names.push(item.prospect.legalName);
  }
  return { domains: [...new Set(domains)], names: [...new Set(names)] };
}
