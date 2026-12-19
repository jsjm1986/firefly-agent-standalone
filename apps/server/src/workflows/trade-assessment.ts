/**
 * 企业外贸能力诊断评估工作流与存储服务（四川贸产融合政企定制版 · 六力模型）。
 *
 * - 汇总企业全部资料库（sources）、企业画像与主张（profile/claims）、市场报告、价目表、客户/订单与 8 题补充快答；
 * - 生产模式下调用主对话容灾链路（OpenAI 主用、无 tokens 自动切 DeepSeek）完成 24 项二级指标的原文证据深读与归因，
 *   再交由 @firefly/domain 确定性六力引擎完成行业差异化加权计分、A/B/C/D 分档、红线警示与四川政企政策匹配；
 * - 每次评估落盘为不可变版本快照（TRADE_ASSESSMENT / v:0001, v:0002...），支持初诊 → 补答升级复评 → 历史对比。
 */
import { randomUUID } from 'node:crypto';
import {
  ASSESSMENT_INDICATOR_CATALOG,
  AppError,
  SICHUAN_INDUSTRY_CODES,
  SICHUAN_INDUSTRY_PROFILES,
  tradeAssessmentSupplementSchema,
  type IndicatorEvidenceStatus,
  type SichuanIndustryCode,
  type TradeAssessmentBriefSummary,
  type TradeAssessmentSupplement,
  type TradeCapabilityAssessment,
} from '@firefly/shared';
import {
  computeTradeCapabilityAssessment,
  inferAssessmentRegionScope,
  summarizeTradeAssessment,
  type AssessmentContextInput,
  type LlmAssessmentOverlay,
  type LlmIndicatorEvaluation,
} from '@firefly/domain';
import { FakeChatProvider, FallbackChatProvider, type ChatProvider } from '@firefly/harness';
import type { ServerEnv } from '../env.js';
import type { Principal, Repository } from '../db/types.js';
import { loadStoredSmtpMailbox } from '../mail/smtp-imap.js';
import { loadBusinessClaims } from '../db/profile-facts.js';
import { getAutopilotPolicy, getPriceCatalog } from './autopilot.js';

export const ASSESSMENT_RECORD_KIND = 'TRADE_ASSESSMENT';
const SUPPLEMENT_KEY = 'supplement';
const VERSION_PREFIX = 'v:';

export type TradeAssessmentDeps = {
  env: ServerEnv;
  repository: Repository;
  chatProvider?: ChatProvider;
};

const VALID_INDUSTRY_SET = new Set<string>(SICHUAN_INDUSTRY_CODES);
const VALID_INDICATOR_CODE_SET = new Set<string>(ASSESSMENT_INDICATOR_CATALOG.map((m) => m.code));

function trimText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function normalizeIndicatorStatus(raw: unknown): IndicatorEvidenceStatus {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (upper === 'EVIDENCE' || upper === 'VERIFIED' || upper === 'CONFIRMED') return 'EVIDENCE';
  if (upper === 'MISSING' || upper === 'NONE' || upper === 'UNKNOWN') return 'MISSING';
  return 'INFERENCE';
}

/**
 * 容错解析 LLM 产出的 JSON 评估覆盖层：
 * - 单条字段超长自动截断、null 自动跳过、数组超长自动截断，避免因单条微小格式偏差丢弃全部 24 项 AI 证据分析；
 * - 导出供单元测试直接锁定边界行为。
 */
export function normalizeLlmAssessmentOverlay(raw: Record<string, unknown>): LlmAssessmentOverlay | null {
  const industryRaw = typeof raw['industry'] === 'string' ? raw['industry'].trim().toUpperCase() : '';
  const industry = VALID_INDUSTRY_SET.has(industryRaw) ? (industryRaw as SichuanIndustryCode) : undefined;
  const redlineTriggered = typeof raw['redlineTriggered'] === 'boolean' ? raw['redlineTriggered'] : undefined;
  const redlineReason = trimText(raw['redlineReason'], 300) ?? null;
  const potencyNote = trimText(raw['potencyNote'], 400);
  const capabilityNote = trimText(raw['capabilityNote'], 400);

  const rawIndicators = Array.isArray(raw['indicators']) ? raw['indicators'] : [];
  const indicators: LlmIndicatorEvaluation[] = [];
  for (const entry of rawIndicators) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const code = typeof rec['code'] === 'string' ? rec['code'].trim().toUpperCase() : '';
    if (!VALID_INDICATOR_CODE_SET.has(code)) continue;
    const scoreNum = typeof rec['score'] === 'number' ? rec['score'] : Number(rec['score']);
    if (!Number.isFinite(scoreNum)) continue;
    indicators.push({
      code,
      score: Math.max(0, Math.min(100, Math.round(scoreNum))),
      status: normalizeIndicatorStatus(rec['status']),
      evidenceExcerpt: trimText(rec['evidenceExcerpt'], 300) ?? null,
      evidenceSourceTitle: trimText(rec['evidenceSourceTitle'], 160) ?? null,
      rationale: trimText(rec['rationale'], 300) ?? '',
    });
  }

  const rawAdvice = Array.isArray(raw['targetMarketAdvice']) ? raw['targetMarketAdvice'] : [];
  const targetMarketAdvice = rawAdvice
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .slice(0, 4)
    .map((rec) => ({
      regionOrCountry: trimText(rec['regionOrCountry'], 80) ?? '',
      fitReason: trimText(rec['fitReason'], 260) ?? '',
      entryRequirement: trimText(rec['entryRequirement'], 260) ?? '',
    }))
    .filter((item) => item.regionOrCountry && item.fitReason);

  if (indicators.length === 0 && !potencyNote && !capabilityNote && targetMarketAdvice.length === 0) {
    return null;
  }

  return {
    ...(industry ? { industry } : {}),
    ...(redlineTriggered !== undefined ? { redlineTriggered } : {}),
    redlineReason,
    ...(potencyNote ? { potencyNote } : {}),
    ...(capabilityNote ? { capabilityNote } : {}),
    indicators,
    ...(targetMarketAdvice.length > 0 ? { targetMarketAdvice } : {}),
  };
}

/** 逐字锚定校验（安全终审 Wave 2）：评估报告「原文参考」必须与找客车道同一纪律——
 * 模型给出的 evidenceExcerpt 归一化后须为语料原文子串，否则「EVIDENCE 有明确依据」
 * 就是未核验的断言。未命中语料即降级 INFERENCE 并如实标注——报告读者看到的每句
 * 「原文」都必须真的存在于企业资料里。返回降级条数供测试与告警。 */
export function anchorAssessmentOverlayEvidence(
  overlay: LlmAssessmentOverlay,
  corpusTexts: ReadonlyArray<string | null | undefined>,
): { anchored: LlmAssessmentOverlay; downgraded: number } {
  const normalize = (value: string): string => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const corpus = normalize(corpusTexts.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).join('\n\u0000\n'));
  if (!corpus) return { anchored: overlay, downgraded: 0 };
  let downgraded = 0;
  const indicators = overlay.indicators.map((indicator) => {
    if (indicator.status !== 'EVIDENCE' || !indicator.evidenceExcerpt) return indicator;
    const excerpt = normalize(indicator.evidenceExcerpt);
    if (excerpt.length >= 16 && corpus.includes(excerpt)) return indicator;
    downgraded += 1;
    return {
      ...indicator,
      status: 'INFERENCE' as const,
      evidenceExcerpt: null,
      evidenceSourceTitle: null,
      rationale:
        `${indicator.rationale}（系统锚定校验：模型所附摘录未能在企业资料原文中逐字命中，已按推断口径降级并撤下原文参考——防止虚构引用冒充证据）`.slice(
          0,
          300,
        ),
    };
  });
  return { anchored: { ...overlay, indicators }, downgraded };
}

function resolveActualChatModelTelemetry(deps: TradeAssessmentDeps): { provider: string; model: string } {
  if (deps.chatProvider instanceof FallbackChatProvider) {
    const status = deps.chatProvider.getStatus();
    if (status.inFallback) {
      return {
        provider: status.fallbackProvider.toLowerCase(),
        model: deps.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
      };
    }
    const primary = status.primaryProvider.toLowerCase();
    return {
      provider: primary,
      model:
        primary === 'deepseek'
          ? (deps.env.DEEPSEEK_MODEL ?? 'deepseek-chat')
          : (deps.env.OPENAI_MODEL ?? deps.env.DEEPSEEK_MODEL ?? 'live-model'),
    };
  }
  const provider = deps.env.MODEL_PROVIDER;
  const model =
    provider === 'deepseek'
      ? (deps.env.DEEPSEEK_MODEL ?? 'deepseek-chat')
      : (deps.env.OPENAI_MODEL ?? deps.env.DEEPSEEK_MODEL ?? 'live-model');
  return { provider, model };
}

function parseAssessment(data: Record<string, unknown>): TradeCapabilityAssessment | null {
  if (typeof data['id'] !== 'string' || typeof data['version'] !== 'number' || !Array.isArray(data['dimensions'])) {
    return null;
  }
  return data as unknown as TradeCapabilityAssessment;
}

export async function loadTradeAssessmentSupplement(
  repo: Repository,
  p: Principal,
  companyId: string,
): Promise<TradeAssessmentSupplement | null> {
  const rows = await repo.listWorkspaceRecords(p, companyId, ASSESSMENT_RECORD_KIND, SUPPLEMENT_KEY);
  const row = rows.find((r) => r.recordKey === SUPPLEMENT_KEY);
  if (!row) return null;
  const parsed = tradeAssessmentSupplementSchema.safeParse(row.data);
  return parsed.success ? parsed.data : null;
}

export async function saveTradeAssessmentSupplement(
  repo: Repository,
  p: Principal,
  companyId: string,
  rawPatch: unknown,
): Promise<TradeAssessmentSupplement> {
  const existing = (await loadTradeAssessmentSupplement(repo, p, companyId)) ?? {};
  const parsed = tradeAssessmentSupplementSchema.parse(rawPatch ?? {});
  const merged: TradeAssessmentSupplement = {
    ...existing,
    ...Object.fromEntries(Object.entries(parsed).filter(([, v]) => v !== undefined)),
    updatedAt: new Date().toISOString(),
  };
  await repo.updateWorkspaceRecord(p, companyId, ASSESSMENT_RECORD_KIND, SUPPLEMENT_KEY, merged as Record<string, unknown>);
  await repo.appendAudit(p, {
    action: 'TRADE_ASSESSMENT_SUPPLEMENT_SAVED',
    entityType: 'company',
    entityId: companyId,
    after: { keys: Object.keys(parsed) },
  });
  return merged;
}

export async function listTradeAssessments(repo: Repository, p: Principal, companyId: string): Promise<TradeCapabilityAssessment[]> {
  const rows = await repo.listWorkspaceRecords(p, companyId, ASSESSMENT_RECORD_KIND, VERSION_PREFIX);
  return rows
    .map((r) => parseAssessment(r.data))
    .filter((item): item is TradeCapabilityAssessment => item !== null)
    .sort((a, b) => b.version - a.version);
}

export async function getLatestTradeAssessmentSummary(
  repo: Repository,
  p: Principal,
  companyId: string,
): Promise<TradeAssessmentBriefSummary | null> {
  const versions = await listTradeAssessments(repo, p, companyId);
  const latest = versions[0];
  return latest ? summarizeTradeAssessment(latest) : null;
}

export async function getTradeAssessmentState(repo: Repository, p: Principal, companyId: string) {
  const [versions, supplement] = await Promise.all([
    listTradeAssessments(repo, p, companyId),
    loadTradeAssessmentSupplement(repo, p, companyId),
  ]);
  const latest = versions[0] ?? null;
  return {
    latest,
    versions,
    supplement,
    industries: Object.values(SICHUAN_INDUSTRY_PROFILES),
    softLinkage: latest?.softLinkage ?? null,
  };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function runLlmEvidenceAnalysis(
  deps: TradeAssessmentDeps,
  context: AssessmentContextInput,
): Promise<{ overlay: LlmAssessmentOverlay; provider: string; model: string } | null> {
  if (!deps.chatProvider || deps.env.MODEL_PROVIDER === 'fake' || deps.chatProvider instanceof FakeChatProvider) return null;

  const perSourceBudget = Math.max(1500, Math.min(8000, Math.floor(60_000 / Math.max(1, context.sources.length))));
  const sourceSnippets = context.sources.slice(0, 20).map((s) => ({
    title: s.title,
    kind: s.kind,
    excerpt: s.extractedText.slice(0, perSourceBudget),
  }));
  const claimsList = context.claims.slice(0, 120).map((c) => ({
    category: c.category,
    product: c.product ?? null,
    status: c.status,
    claimText: c.claimText,
    evidenceExcerpt: c.evidenceExcerpt ?? null,
  }));

  const indicatorGuide = ASSESSMENT_INDICATOR_CATALOG.map((m) => `${m.code}（${m.label}）：${m.description}`).join('\n');
  const region = inferAssessmentRegionScope(context);

  const systemPrompt = [
    region.scope === 'SICHUAN'
      ? '你是四川省经信厅与商务厅「工业企业外贸能力诊断评估」首席评估专家。'
      : '你是「全国工业企业外贸能力诊断评估（六力模型）」首席评估专家。严禁对非四川企业硬套四川地方文件（如川商发、成都海关、四川省商务厅等）。',
    '请严格基于提供的企业全部资料库文本、企业画像主张、系统业务事实与企业补充快答，逐项评估 24 项二级指标。',
    '硬性纪律：',
    '1. 绝不臆测资料中不存在的认证、专利、海外客户、出口实绩、财务或产能数据；',
    '2. 每项指标必须标注 status：资料或快答有明确依据用 "EVIDENCE"（并尽量摘录原文到 evidenceExcerpt），合理推导用 "INFERENCE"，完全未提及用 "MISSING"（保守给 30–48 分，绝不虚高）；',
    '3. 若发现明确涉及出口管制/两用物项/制裁违禁风险，将 redlineTriggered 设为 true 并说明 redlineReason；若资料或补充快答明确声明「不涉及两用物项/无出口管制风险」，则 redlineTriggered 必须为 false；',
    '4. 仅输出严格 JSON，不要包含 Markdown 代码围栏或额外解释。',
    'JSON 结构：',
    '{"industry":"EQUIPMENT_MFG|ELECTRONIC_INFO|FOOD_TEXTILE|ENERGY_CHEMICAL|ADVANCED_MATERIALS|BIOMEDICAL|GENERAL_MFG","redlineTriggered":false,"redlineReason":null,"potencyNote":"...","capabilityNote":"...","indicators":[{"code":"PT1","score":80,"status":"EVIDENCE","evidenceExcerpt":"...","evidenceSourceTitle":"...","rationale":"..."}],"targetMarketAdvice":[{"regionOrCountry":"...","fitReason":"...","entryRequirement":"..."}]}',
  ].join('\n');

  const userPayload = {
    company: context.company,
    supplement: context.supplement,
    profileSummary: context.profile ? JSON.stringify(context.profile).slice(0, 16_000) : null,
    claims: claimsList,
    sources: sourceSnippets,
    workspaceFacts: {
      marketReports: context.marketReports.slice(0, 5),
      priceCatalogCount: context.priceCatalogCount,
      priceCatalogHasHsCode: context.priceCatalogHasHsCode,
      priceCatalogCurrencies: context.priceCatalogCurrencies,
      priceCatalogMinMoq: context.priceCatalogMinMoq,
      mailReady: context.mailReady,
      autopilotEnabled: context.autopilotEnabled,
      customerCount: context.customerCount,
      orderCount: context.orderCount,
    },
    indicatorsToEvaluate: indicatorGuide,
  };

  try {
    const response = await deps.chatProvider.chat({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(userPayload) },
      ],
      tools: [],
    });
    if (!response.content) {
      console.warn('[trade-assessment] LLM returned empty content, falling back to deterministic engine');
      return null;
    }
    const rawObj = extractJsonObject(response.content);
    if (!rawObj) {
      console.warn('[trade-assessment] LLM response did not contain a valid JSON object, falling back to deterministic engine');
      return null;
    }
    const overlay = normalizeLlmAssessmentOverlay(rawObj);
    if (!overlay) {
      console.warn('[trade-assessment] LLM JSON contained no valid assessment indicators, falling back to deterministic engine');
      return null;
    }
    // 逐字锚定：语料=资料原文+补充快答+既有主张证据——模型「原文参考」必须逐字命中。
    const corpusTexts: Array<string | null | undefined> = [
      ...context.sources.map((source) => source.extractedText),
      ...context.claims.flatMap((claim) => [claim.claimText, claim.evidenceExcerpt ?? null]),
    ];
    const supplementText = context.supplement ? JSON.stringify(context.supplement) : null;
    if (supplementText) corpusTexts.push(supplementText);
    const { anchored, downgraded } = anchorAssessmentOverlayEvidence(overlay, corpusTexts);
    if (downgraded > 0) {
      console.warn(`[trade-assessment] ${downgraded} 条指标摘录未通过逐字锚定，已降级 INFERENCE 并撤下原文参考`);
    }
    const telemetry = resolveActualChatModelTelemetry(deps);
    return {
      overlay: anchored,
      provider: telemetry.provider,
      model: telemetry.model,
    };
  } catch (err) {
    // 兜底：若模型暂不可用或输出非规范 JSON，记录告警并无缝回落至确定性资料引擎，不阻断诊断交付
    console.warn('[trade-assessment] LLM analysis failed, falling back to deterministic engine:', err instanceof Error ? err.message : err);
    return null;
  }
}

export async function runTradeCapabilityAssessment(
  deps: TradeAssessmentDeps,
  p: Principal,
  companyId: string,
  options: {
    industry?: SichuanIndustryCode;
    supplement?: TradeAssessmentSupplement;
  } = {},
): Promise<{
  assessment: TradeCapabilityAssessment;
  versions: TradeCapabilityAssessment[];
  supplement: TradeAssessmentSupplement | null;
}> {
  const { repository: repo } = deps;
  const company = await repo.getCompany(p, companyId);
  if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '未找到可访问的企业');

  // 若调用方传入了行业或补充快答，先合并保存，确保评估与快答持久化一致
  let supplement = await loadTradeAssessmentSupplement(repo, p, companyId);
  if (options.supplement || options.industry) {
    supplement = await saveTradeAssessmentSupplement(repo, p, companyId, {
      ...(options.supplement ?? {}),
      ...(options.industry ? { industry: options.industry } : {}),
    });
  }

  const [
    sources,
    latestProfile,
    marketAnalyses,
    frontierRecs,
    aiOppRecs,
    priceCatalog,
    smtp,
    zoho,
    policy,
    customers,
    tradeOrderRecs,
    members,
  ] = await Promise.all([
    repo.listSources(p, companyId),
    repo.getLatestProfile(p, companyId),
    repo.listMarketAnalyses(p, companyId),
    repo.listWorkspaceRecords(p, companyId, 'DISCOVERY_FRONTIER'),
    repo.listWorkspaceRecords(p, companyId, 'AI_MARKET_OPPORTUNITIES'),
    getPriceCatalog(repo, p, companyId),
    loadStoredSmtpMailbox(repo, p, companyId),
    repo.getEmailConnection(p, companyId).catch(() => null),
    getAutopilotPolicy(repo, p, companyId),
    repo.listCustomers(p, companyId),
    repo.listWorkspaceRecords(p, companyId, 'TRADE_ORDER'),
    repo.listTenantMembers(p).catch(() => []),
  ]);

  const [approvedClaims, latestProfileClaims] = await Promise.all([
    loadBusinessClaims(repo, p, companyId),
    latestProfile ? repo.listClaims(p, latestProfile.id) : Promise.resolve([]),
  ]);
  const claims = [...new Map([...approvedClaims, ...latestProfileClaims].map((c) => [c.id, c])).values()];
  const readySources = sources.filter((s) => s.status === 'READY');

  const legacyMarketReports = marketAnalyses.slice(0, 6).map((m) => {
    const scope = (m.scope ?? {}) as Record<string, unknown>;
    const analysis = (m.analysis ?? {}) as Record<string, unknown>;
    const countries = Array.isArray(scope['countries']) ? scope['countries'].map(String) : [];
    const product = typeof scope['product'] === 'string' ? scope['product'] : null;
    const summary = typeof analysis['executiveSummary'] === 'string' ? analysis['executiveSummary'] : null;
    return { countries, product, summary };
  });
  const frontierMarketReports = frontierRecs
    .filter((r) => typeof r.data['countryCode'] === 'string' && String(r.data['countryCode']).trim().length === 2)
    .slice(0, 6)
    .map((r) => ({
      countries: [String(r.data['countryCode']).toUpperCase()],
      product: typeof r.data['productName'] === 'string' ? String(r.data['productName']) : null,
      summary: `AI 探索前沿（已探明 ${Number(r.data['roundCount'] ?? 0)} 轮）`,
    }));
  const oppCountries = aiOppRecs.flatMap((r) => {
    const list = Array.isArray(r.data['recommendedMarkets']) ? (r.data['recommendedMarkets'] as Array<Record<string, unknown>>) : [];
    return list.map((m) => String(m['countryCode'] ?? '').toUpperCase()).filter((c) => c.length === 2);
  });
  const marketReports = [
    ...legacyMarketReports,
    ...frontierMarketReports,
    ...(oppCountries.length > 0 && legacyMarketReports.length === 0 && frontierMarketReports.length === 0
      ? [{ countries: [...new Set(oppCountries)].slice(0, 6), product: null, summary: 'AI 需求驱动推荐市场' }]
      : []),
  ].slice(0, 8);

  const realCustomers = customers.filter((c) => c.profile?.['sourceType'] !== 'EXERCISE' && !(c.domain ?? '').endsWith('.invalid'));
  const priceCatalogHasHsCode = priceCatalog.some((item) => Boolean(item.hsCode && item.hsCode.trim().length >= 4));
  const priceCatalogCurrencies = [...new Set(priceCatalog.map((item) => item.currency))];
  const priceCatalogMinMoq = priceCatalog.length ? Math.min(...priceCatalog.map((item) => item.moq)) : null;
  const mailReady = Boolean((smtp?.enabled && smtp.status !== 'DISABLED' && !smtp.circuitOpen) || zoho?.status === 'CONNECTED');

  const context: AssessmentContextInput = {
    company: {
      id: company.id,
      legalName: company.legalName,
      displayName: company.displayName,
      industry: company.industry ?? null,
    },
    sources: readySources.map((s) => ({
      id: s.id,
      title: s.title,
      kind: s.kind,
      extractedText: s.extractedText ?? '',
    })),
    profile: latestProfile ? (latestProfile.profile as Record<string, unknown>) : null,
    claims: claims.map((c) => ({
      id: c.id,
      category: c.category,
      product: c.product ?? null,
      claimText: c.claimText,
      status: c.status,
      sensitive: c.sensitive,
      evidenceExcerpt: c.evidenceExcerpt ?? null,
    })),
    marketReports,
    priceCatalogCount: priceCatalog.length,
    priceCatalogHasHsCode,
    priceCatalogCurrencies,
    priceCatalogMinMoq,
    mailReady,
    autopilotEnabled: policy.enabled,
    customerCount: realCustomers.length,
    orderCount: tradeOrderRecs.length,
    memberCount: members.filter((m) => m.status === 'ACTIVE').length,
    supplement,
  };

  const llmAnalysis = await runLlmEvidenceAnalysis(deps, context);
  return repo.atomic(p, 'trade-assessment:' + companyId, async () => {
    const existingVersions = await listTradeAssessments(repo, p, companyId);
    const nextVersion = (existingVersions[0]?.version ?? 0) + 1;
    const assessment = computeTradeCapabilityAssessment({
      id: randomUUID(),
      version: nextVersion,
      assessedAt: new Date().toISOString(),
      modelProvider: llmAnalysis?.provider ?? 'deterministic',
      modelName: llmAnalysis?.model ?? 'sichuan-six-force-v1',
      context,
      llmOverlay: llmAnalysis?.overlay ?? null,
    });

    const recordKey = `${VERSION_PREFIX}${String(nextVersion).padStart(4, '0')}`;
    await repo.updateWorkspaceRecord(p, companyId, ASSESSMENT_RECORD_KIND, recordKey, assessment as unknown as Record<string, unknown>);
    await repo.appendAudit(p, {
      action: 'TRADE_CAPABILITY_ASSESSED',
      entityType: 'company',
      entityId: companyId,
      after: {
        assessmentId: assessment.id,
        version: assessment.version,
        mode: assessment.mode,
        totalScore: assessment.totalScore,
        grade: assessment.grade,
        industry: assessment.industry,
        bottlenecks: assessment.bottlenecks.map((b) => b.code),
        redlineTriggered: assessment.redlineTriggered,
      },
    });

    const versions = [assessment, ...existingVersions];
    return { assessment, versions, supplement };
  });
}
