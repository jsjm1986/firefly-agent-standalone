/**
 * 全球市场分国 AI 作业打法（MARKET_AI_PLAYBOOK）引擎：
 * 把只给人看的《全球市场研究报告》编译为下游 AI（搜市场/筛买家/开发信/回复/报价/托管排程）可直接执行的分国打法卡：
 * - 优先级权重（驱动托管发现排程） / 切入策略 / 触达语种与通道顺序 / 当地检索与排除词 / 准入合规门槛 / 商务护栏 / 禁说红线；
 * - 独立于 MarketAnalysis 报告版本持久化，重跑市场研究或更新报告后人工锁定字段完整保留；
 * - 提供「所见即 AI 所读」完整预览与紧凑喂模摘要。
 */
import {
  AppError,
  MARKET_CHANNEL_LABELS,
  MARKET_CHANNELS,
  MARKET_PRIORITY_TIER_LABELS,
  MARKET_PRIORITY_TIERS,
  type ComplianceGate,
  type MarketAiPlaybook,
  type MarketAiPlaybookPatch,
  type MarketChannel,
  type MarketPriorityTier,
  type Principal,
} from '@firefly/shared';
import { directory, inferOutreachLanguage } from '@firefly/domain';
import { FakeChatProvider, type ChatProvider } from '@firefly/harness';
import type { MarketAnalysis, Repository } from '../db/types.js';
import { normalizedFactText } from '../db/profile-facts.js';
import { researchState } from './business-state.js';
import { listProductAiSpecs } from './product-ai-spec.js';
import { getCompanyMemory } from './company-memory.js';
import { getAssessmentAiDirectives } from './assessment-ai-directives.js';
import { getGlobalMarketPortfolio } from './global-market-portfolio.js';

export const MARKET_AI_PLAYBOOK_KIND = 'MARKET_AI_PLAYBOOK';

export type MarketPlaybookDeps = {
  repository: Repository;
  chatProvider?: ChatProvider;
};

const uniqueStrings = (values: Array<string | undefined | null>, max = 20): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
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

export const marketPlaybookKey = (productName: string, countryCode: string): string =>
  `${normalizedFactText(productName || '主营产品')}::${countryCode.trim().toUpperCase()}`;

const countryLabel = (code: string): string =>
  directory.find((row) => row.code.toUpperCase() === code.toUpperCase())?.name ?? code.toUpperCase();

function defaultChannelOrder(countryCode: string): MarketChannel[] {
  const cc = countryCode.toUpperCase();
  if (['BR', 'MX', 'CL', 'CO', 'PE', 'AR', 'SA', 'AE', 'QA', 'EG', 'ID', 'MY', 'VN', 'TH', 'IN'].includes(cc)) {
    return ['EMAIL', 'WHATSAPP', 'LINKEDIN', 'TENDER_PORTAL'];
  }
  if (['DE', 'FR', 'GB', 'NL', 'ES', 'IT', 'PL', 'SE', 'US', 'CA', 'AU'].includes(cc)) {
    return ['EMAIL', 'LINKEDIN', 'TENDER_PORTAL', 'PHONE'];
  }
  return ['EMAIL', 'LINKEDIN', 'WHATSAPP'];
}

function defaultCurrency(countryCode: string): string {
  const cc = countryCode.toUpperCase();
  if (['DE', 'FR', 'ES', 'IT', 'NL', 'BE', 'AT', 'PT', 'PL', 'SE', 'FI', 'IE'].includes(cc)) return 'EUR';
  if (cc === 'GB') return 'GBP';
  if (cc === 'JP') return 'JPY';
  if (cc === 'AU') return 'AUD';
  return 'USD';
}

export function formatSingleMarketPlaybookForAi(pb: MarketAiPlaybook): string {
  const lines = [
    `# 全球市场 AI 作业打法：${pb.countryName}（${pb.countryCode}）· ${pb.productName}`,
    `- 市场状态：${pb.targetState === 'ACTIVE' ? '已选定开发' : pb.targetState === 'PAUSED' ? '已暂停' : '候选待选定'}｜优先级：${MARKET_PRIORITY_TIER_LABELS[pb.priorityTier]}（权重 ${pb.priorityWeight}/100）`,
    `- 切入打法：${pb.entryStrategy}`,
    `- 触达语种与通道：${pb.outreachLanguage}｜优先顺序：${pb.channelOrder.map((c) => MARKET_CHANNEL_LABELS[c]).join(' → ')}`,
    '',
    '## 1. 搜客与防偏指令',
    ...(pb.searchDirectives.localKeywords.length ? [`- 当地/采购检索词：${pb.searchDirectives.localKeywords.join('、')}`] : []),
    ...(pb.searchDirectives.hsCodes.length ? [`- HS 税号：${pb.searchDirectives.hsCodes.join('、')}`] : []),
    ...(pb.searchDirectives.cpvCodes.length ? [`- 招采 CPV 编码：${pb.searchDirectives.cpvCodes.join('、')}`] : []),
    ...(pb.searchDirectives.targetBuyerRoles.length ? [`- 目标买方角色：${pb.searchDirectives.targetBuyerRoles.join('、')}`] : []),
    ...(pb.searchDirectives.negativeKeywords.length
      ? [`- 负向排除词（严禁混入）：${pb.searchDirectives.negativeKeywords.join('、')}`]
      : []),
    ...(pb.searchDirectives.excludedBuyerTypes.length ? [`- 剔除买家类型：${pb.searchDirectives.excludedBuyerTypes.join('、')}`] : []),
    '',
    '## 2. 准入合规门槛',
    ...(pb.complianceGates.length
      ? pb.complianceGates.map(
          (g) =>
            `- [${g.status === 'VERIFIED' ? '已具备' : g.status === 'GAP' ? '缺口/待补' : '待核实'}${g.hardBlock ? ' · 硬门槛' : ''}] ${g.standard}${g.note ? `（${g.note}）` : ''}`,
        )
      : ['- 暂无已登记准入门槛，对外报价前请核对当地标准要求']),
    '',
    '## 3. 商务与报价护栏',
    `- 默认条款与币种：${pb.commercialGuardrails.defaultIncoterm} · ${pb.commercialGuardrails.defaultCurrency}`,
    `- 付款底线：${pb.commercialGuardrails.paymentTerms}`,
    ...(pb.commercialGuardrails.certDisclaimer ? [`- 合规免责口径：${pb.commercialGuardrails.certDisclaimer}`] : []),
    '',
    '## 4. 该国严禁触碰红线',
    ...(pb.forbiddenClaims.length ? pb.forbiddenClaims.map((r) => `- ${r}`) : ['- 不得承诺资料未覆盖的目的国准入认证或本地化交货期']),
  ];
  return lines.join('\n');
}

export function formatMarketPlaybooksForPrompt(playbooks: MarketAiPlaybook[]): string {
  const active = [...playbooks]
    .filter((p) => p.targetState === 'ACTIVE' || p.priorityTier === 'P0_FOCUS')
    .sort((a, b) => b.priorityWeight - a.priorityWeight)
    .slice(0, 5);
  if (!active.length) return '';
  const lines: string[] = [];
  let chars = 0;
  for (const pb of active) {
    const gapGates = pb.complianceGates.filter((g) => g.status === 'GAP').map((g) => g.standard);
    const block = [
      `【${pb.countryName}(${pb.countryCode}) · ${pb.productName}】(${MARKET_PRIORITY_TIER_LABELS[pb.priorityTier]} 权重${pb.priorityWeight} · ${pb.outreachLanguage} · ${pb.channelOrder.slice(0, 2).join('>')})`,
      `- 打法：${pb.entryStrategy.slice(0, 90)}`,
      ...(pb.searchDirectives.negativeKeywords.length ? [`- 排除词：${pb.searchDirectives.negativeKeywords.slice(0, 4).join('、')}`] : []),
      ...(gapGates.length ? [`- 准入缺口：${gapGates.slice(0, 3).join('、')}`] : []),
      `- 商务：${pb.commercialGuardrails.defaultIncoterm} ${pb.commercialGuardrails.defaultCurrency}｜${pb.commercialGuardrails.paymentTerms.slice(0, 60)}`,
      ...(pb.forbiddenClaims.length ? [`- 红线：${pb.forbiddenClaims.slice(0, 2).join('；')}`] : []),
    ].join('\n');
    if (chars + block.length + 2 > 750) break;
    lines.push(block);
    chars += block.length + 2;
  }
  return lines.join('\n');
}

function finalize(raw: Omit<MarketAiPlaybook, 'aiPromptPreview'>): MarketAiPlaybook {
  return { ...raw, aiPromptPreview: formatSingleMarketPlaybookForAi(raw) };
}

function parseStored(data: Record<string, unknown> | undefined): MarketAiPlaybook | null {
  if (!data || typeof data['countryCode'] !== 'string' || !data['countryCode'].trim()) return null;
  const countryCode = data['countryCode'].trim().toUpperCase();
  const productName = typeof data['productName'] === 'string' && data['productName'].trim() ? data['productName'].trim() : '主营产品';
  const strArr = (v: unknown) => (Array.isArray(v) ? uniqueStrings(v.filter((x): x is string => typeof x === 'string')) : []);
  const sd = (data['searchDirectives'] ?? {}) as Record<string, unknown>;
  const cg = (data['commercialGuardrails'] ?? {}) as Record<string, unknown>;
  const rawTier = data['priorityTier'];
  const priorityTier: MarketPriorityTier =
    typeof rawTier === 'string' && (MARKET_PRIORITY_TIERS as readonly string[]).includes(rawTier)
      ? (rawTier as MarketPriorityTier)
      : 'P1_ACTIVE';
  const rawChannels = Array.isArray(data['channelOrder'])
    ? data['channelOrder'].filter((c): c is MarketChannel => typeof c === 'string' && (MARKET_CHANNELS as readonly string[]).includes(c))
    : [];
  const complianceGates: ComplianceGate[] = Array.isArray(data['complianceGates'])
    ? data['complianceGates']
        .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === 'object'))
        .map(
          (g): ComplianceGate => ({
            standard: typeof g['standard'] === 'string' ? g['standard'].trim() : '',
            status: g['status'] === 'VERIFIED' ? 'VERIFIED' : g['status'] === 'GAP' ? 'GAP' : 'UNKNOWN',
            hardBlock: Boolean(g['hardBlock']),
            note: typeof g['note'] === 'string' ? g['note'].trim() : '',
          }),
        )
        .filter((g) => g.standard)
    : [];

  return finalize({
    playbookKey: typeof data['playbookKey'] === 'string' ? data['playbookKey'] : marketPlaybookKey(productName, countryCode),
    productName,
    countryCode,
    countryName: typeof data['countryName'] === 'string' && data['countryName'] ? data['countryName'] : countryLabel(countryCode),
    targetState: data['targetState'] === 'ACTIVE' || data['targetState'] === 'PAUSED' ? data['targetState'] : 'CANDIDATE',
    priorityTier,
    priorityWeight:
      typeof data['priorityWeight'] === 'number' && Number.isFinite(data['priorityWeight'])
        ? Math.min(100, Math.max(1, Math.round(data['priorityWeight'])))
        : 70,
    entryStrategy: typeof data['entryStrategy'] === 'string' ? data['entryStrategy'].trim() : '',
    outreachLanguage:
      typeof data['outreachLanguage'] === 'string' && data['outreachLanguage'].trim()
        ? data['outreachLanguage'].trim()
        : inferOutreachLanguage(countryCode),
    channelOrder: rawChannels.length ? rawChannels : defaultChannelOrder(countryCode),
    searchDirectives: {
      localKeywords: strArr(sd['localKeywords']),
      cpvCodes: strArr(sd['cpvCodes']),
      hsCodes: strArr(sd['hsCodes']),
      targetBuyerRoles: strArr(sd['targetBuyerRoles']),
      negativeKeywords: strArr(sd['negativeKeywords']),
      excludedBuyerTypes: strArr(sd['excludedBuyerTypes']),
    },
    complianceGates,
    commercialGuardrails: {
      defaultIncoterm: typeof cg['defaultIncoterm'] === 'string' && cg['defaultIncoterm'].trim() ? cg['defaultIncoterm'].trim() : 'FOB',
      defaultCurrency:
        typeof cg['defaultCurrency'] === 'string' && cg['defaultCurrency'].trim()
          ? cg['defaultCurrency'].trim()
          : defaultCurrency(countryCode),
      paymentTerms:
        typeof cg['paymentTerms'] === 'string' && cg['paymentTerms'].trim()
          ? cg['paymentTerms'].trim()
          : '30% T/T deposit, 70% before shipment',
      certDisclaimer: typeof cg['certDisclaimer'] === 'string' ? cg['certDisclaimer'].trim() : '',
    },
    forbiddenClaims: strArr(data['forbiddenClaims']),
    version: typeof data['version'] === 'number' ? data['version'] : 1,
    compiledAt: typeof data['compiledAt'] === 'string' ? data['compiledAt'] : new Date().toISOString(),
    mode: data['mode'] === 'llm' ? 'llm' : 'deterministic',
    userEditedFields: strArr(data['userEditedFields']),
  });
}

function extractReportCountryInfo(reports: MarketAnalysis[], productName: string, countryCode: string) {
  const normProd = normalizedFactText(productName);
  const cc = countryCode.toUpperCase();
  const report =
    reports.find((r) => {
      const rp = typeof r.scope['product'] === 'string' ? normalizedFactText(r.scope['product']) : '';
      return (!normProd || !rp || rp === normProd) && Array.isArray(r.analysis['priorityCountries']);
    }) ?? reports[0];

  const priorityList = Array.isArray(report?.analysis['priorityCountries'])
    ? (report!.analysis['priorityCountries'] as Array<Record<string, unknown>>)
    : [];
  const row = priorityList.find((c) => String(c['countryCode'] ?? '').toUpperCase() === cc);

  const buyerSegs = Array.isArray(report?.analysis['buyerSegments'])
    ? (report!.analysis['buyerSegments'] as Array<Record<string, unknown>>)
    : [];
  const roles = buyerSegs.flatMap((s) => (Array.isArray(s['roles']) ? s['roles'].map(String) : []));
  const segNames = buyerSegs.map((s) => String(s['segment'] ?? '')).filter(Boolean);

  const scopeKwMap =
    report?.scope['procurementKeywords'] && typeof report.scope['procurementKeywords'] === 'object'
      ? (report.scope['procurementKeywords'] as Record<string, unknown>)
      : {};
  const countryKw = typeof scopeKwMap[cc] === 'string' ? [String(scopeKwMap[cc])] : [];
  const generalKw = typeof report?.scope['procurementKeyword'] === 'string' ? [String(report.scope['procurementKeyword'])] : [];
  const cpv = typeof report?.scope['cpvCode'] === 'string' && report.scope['cpvCode'] ? [String(report.scope['cpvCode'])] : [];
  const hs = typeof report?.scope['hsCode'] === 'string' && report.scope['hsCode'] ? [String(report.scope['hsCode'])] : [];

  const toStrArr = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);

  return {
    report,
    score: typeof row?.['score'] === 'number' ? Number(row['score']) : 70,
    rationale: typeof row?.['rationale'] === 'string' ? row['rationale'] : '',
    entryRequirements: toStrArr(row?.['entryRequirements']),
    risks: toStrArr(row?.['risks']),
    demandSignals: toStrArr(row?.['demandSignals']),
    localKeywords: uniqueStrings([...countryKw, ...generalKw], 12),
    cpvCodes: cpv,
    hsCodes: hs,
    targetBuyerRoles: uniqueStrings([...roles, ...segNames], 10),
  };
}

function applyUserLocks(
  compiled: Omit<MarketAiPlaybook, 'aiPromptPreview'>,
  prior: MarketAiPlaybook | null | undefined,
): Omit<MarketAiPlaybook, 'aiPromptPreview'> {
  if (!prior) return compiled;
  const edited = new Set(prior.userEditedFields ?? []);
  const next = { ...compiled, userEditedFields: [...edited] };
  if (edited.has('priorityTier')) next.priorityTier = prior.priorityTier;
  if (edited.has('priorityWeight')) next.priorityWeight = prior.priorityWeight;
  if (edited.has('entryStrategy')) next.entryStrategy = prior.entryStrategy;
  if (edited.has('outreachLanguage')) next.outreachLanguage = prior.outreachLanguage;
  if (edited.has('channelOrder')) next.channelOrder = prior.channelOrder;
  if (edited.has('searchDirectives')) next.searchDirectives = prior.searchDirectives;
  if (edited.has('complianceGates')) next.complianceGates = prior.complianceGates;
  if (edited.has('commercialGuardrails')) next.commercialGuardrails = prior.commercialGuardrails;
  if (edited.has('forbiddenClaims')) next.forbiddenClaims = prior.forbiddenClaims;
  return next;
}

export async function listMarketAiPlaybooks(
  repo: Repository,
  principal: Principal,
  companyId: string,
): Promise<{
  playbooks: MarketAiPlaybook[];
  activeTargets: Array<{ countryCode: string; product: string; state: string; reportVersion: number }>;
}> {
  const [state, storedRecords, specRes, memory, assessmentDir, marketPortfolio] = await Promise.all([
    researchState(repo, principal, companyId),
    repo.listWorkspaceRecords(principal, companyId, MARKET_AI_PLAYBOOK_KIND),
    listProductAiSpecs(repo, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
    getAssessmentAiDirectives(repo, principal, companyId).catch(() => null),
    getGlobalMarketPortfolio(repo, principal, companyId).catch(() => null),
  ]);

  const storedByKey = new Map<string, MarketAiPlaybook>();
  for (const r of storedRecords) {
    const parsed = parseStored(r.data);
    if (parsed) storedByKey.set(parsed.playbookKey, parsed);
  }

  // 收集全部已选目标国 + 最新市场报告候选国
  const targetStateByKey = new Map<string, 'ACTIVE' | 'PAUSED'>();
  const activeTargets: Array<{ countryCode: string; product: string; state: string; reportVersion: number }> = [];
  const candidatePairs = new Map<string, { productName: string; countryCode: string }>();

  for (const t of state.targets) {
    const cc = String(t.data['countryCode'] ?? '').toUpperCase();
    const prod = String(t.data['product'] ?? '主营产品').trim();
    if (marketPortfolio?.entries.some((e) => e.countryCode === cc && e.status === 'EXCLUDED')) continue;
    const st = state.blockedCountries.includes(cc) || t.data['state'] === 'PAUSED' ? 'PAUSED' : 'ACTIVE';
    if (!cc) continue;
    const key = marketPlaybookKey(prod, cc);
    targetStateByKey.set(key, st);
    candidatePairs.set(key, { productName: prod, countryCode: cc });
    activeTargets.push({
      countryCode: cc,
      product: prod,
      state: st,
      reportVersion: Number(t.data['reportVersion'] ?? 1),
    });
  }

  // 同步「全球目标市场组合」中的主攻/暂停国家（用户自由新增任意国家即自动生成对应分国 AI 打法，同时过滤永久排除的国家）
  const defaultProduct = specRes.specs[0]?.productName ?? state.progress.products[0] ?? '主营产品';
  const excludedCodes = new Set(
    (marketPortfolio?.entries ?? []).filter((e) => e.status === 'EXCLUDED').map((e) => e.countryCode.toUpperCase()),
  );
  for (const entry of marketPortfolio?.entries ?? []) {
    if (entry.status === 'EXCLUDED') continue;
    const cc = entry.countryCode.toUpperCase();
    const key = marketPlaybookKey(defaultProduct, cc);
    const st: 'ACTIVE' | 'PAUSED' = entry.status === 'PAUSED' ? 'PAUSED' : 'ACTIVE';
    if (!targetStateByKey.has(key)) {
      targetStateByKey.set(key, st);
    }
    if (!candidatePairs.has(key)) {
      candidatePairs.set(key, { productName: defaultProduct, countryCode: cc });
    }
    if (!activeTargets.some((t) => t.countryCode === cc && t.product === defaultProduct)) {
      activeTargets.push({
        countryCode: cc,
        product: defaultProduct,
        state: st,
        reportVersion: 1,
      });
    }
  }

  for (const report of state.reports.slice(0, 3)) {
    const prod =
      typeof report.scope['product'] === 'string' && report.scope['product'].trim()
        ? report.scope['product'].trim()
        : (specRes.specs[0]?.productName ?? '主营产品');
    const countries = Array.isArray(report.analysis['priorityCountries'])
      ? (report.analysis['priorityCountries'] as Array<Record<string, unknown>>)
      : [];
    for (const c of countries) {
      const cc = String(c['countryCode'] ?? '').toUpperCase();
      if (!cc || excludedCodes.has(cc)) continue;
      const key = marketPlaybookKey(prod, cc);
      if (!candidatePairs.has(key)) candidatePairs.set(key, { productName: prod, countryCode: cc });
    }
  }

  // 保留已单独保存的 playbook
  for (const [key, pb] of storedByKey.entries()) {
    if (!candidatePairs.has(key)) candidatePairs.set(key, { productName: pb.productName, countryCode: pb.countryCode });
  }

  const memoryRules = memory.items.map((i) => i.content);
  const playbooks: MarketAiPlaybook[] = [];

  for (const [key, pair] of candidatePairs.entries()) {
    const tState = targetStateByKey.get(key) ?? 'CANDIDATE';
    const stored = storedByKey.get(key);
    if (stored) {
      // 同步最新的 TARGET_MARKET 选定状态
      playbooks.push(finalize({ ...stored, targetState: tState }));
      continue;
    }

    const reportInfo = extractReportCountryInfo(state.reports, pair.productName, pair.countryCode);
    const matchedSpec = specRes.specs.find((s) => s.productKey === normalizedFactText(pair.productName)) ?? specRes.specs[0];

    const complianceGates: ComplianceGate[] = reportInfo.entryRequirements.slice(0, 6).map((req) => ({
      standard: req.slice(0, 90),
      status: /已具备|已有|通过/.test(req) ? 'VERIFIED' : /缺|需|核验|认证|标准|许可|合规/.test(req) ? 'GAP' : 'UNKNOWN',
      hardBlock: /强制|入网|管制|准入|认证/.test(req),
      note: '来自市场研究报告自动提炼，请人工复核是否已具备',
    }));

    const paymentFloor =
      assessmentDir?.commercialGuardrails.paymentFloor ||
      memoryRules.find((r) => /T\/T|账期|OA|付款|FOB|CIF/.test(r)) ||
      '30% T/T deposit, 70% before shipment（不接受未经批准的长账期 OA）';

    const priorityWeight = Math.min(100, Math.max(10, Math.round(reportInfo.score || 70)));
    const priorityTier: MarketPriorityTier =
      tState === 'PAUSED'
        ? 'PAUSED'
        : tState === 'ACTIVE' && priorityWeight >= 75
          ? 'P0_FOCUS'
          : tState === 'ACTIVE'
            ? 'P1_ACTIVE'
            : 'P2_WATCH';

    const baseline: Omit<MarketAiPlaybook, 'aiPromptPreview'> = {
      playbookKey: key,
      productName: pair.productName,
      countryCode: pair.countryCode,
      countryName: countryLabel(pair.countryCode),
      targetState: tState,
      priorityTier,
      priorityWeight,
      entryStrategy:
        reportInfo.rationale.slice(0, 240) ||
        `围绕 ${pair.productName} 聚焦 ${countryLabel(pair.countryCode)} 精准 B2B 采购方与项目方开发，先试样验证再放量。`,
      outreachLanguage: inferOutreachLanguage(pair.countryCode),
      channelOrder: defaultChannelOrder(pair.countryCode),
      searchDirectives: {
        localKeywords: uniqueStrings(
          [
            ...reportInfo.localKeywords,
            ...(matchedSpec?.searchPack.englishNames ?? []),
            ...(matchedSpec?.searchPack.positiveKeywords ?? []),
          ],
          14,
        ),
        cpvCodes: uniqueStrings([...reportInfo.cpvCodes, ...(matchedSpec?.searchPack.cpvCodes ?? [])], 6),
        hsCodes: uniqueStrings([...reportInfo.hsCodes, ...(matchedSpec?.searchPack.hsCodes ?? [])], 6),
        targetBuyerRoles: uniqueStrings([...reportInfo.targetBuyerRoles, ...(matchedSpec?.buyerIcp.targetBuyerRoles ?? [])], 10),
        negativeKeywords: uniqueStrings(matchedSpec?.searchPack.negativeKeywords ?? [], 12),
        excludedBuyerTypes: uniqueStrings(matchedSpec?.buyerIcp.disqualifiers ?? [], 8),
      },
      complianceGates,
      commercialGuardrails: {
        defaultIncoterm: memoryRules.some((r) => /FOB/i.test(r)) ? 'FOB' : 'EXW/FOB',
        defaultCurrency: defaultCurrency(pair.countryCode),
        paymentTerms: paymentFloor,
        certDisclaimer: assessmentDir?.marketSteering.certGapNote || '仅引用本方已核准的测试/体系报告，不得承诺未取得的当地认证。',
      },
      forbiddenClaims: uniqueStrings(
        [
          ...reportInfo.risks.slice(0, 4).map((r) => `风险规避：${r.slice(0, 120)}`),
          ...(matchedSpec?.proofAndRedlines.redlines.slice(0, 3) ?? []),
          ...(assessmentDir?.complianceGate.redlineActive ? [assessmentDir.complianceGate.note] : []),
        ],
        10,
      ),
      version: 1,
      compiledAt: new Date().toISOString(),
      mode: 'deterministic',
      userEditedFields: [],
    };
    playbooks.push(finalize(baseline));
  }

  playbooks.sort((a, b) => {
    const rank = (s: MarketAiPlaybook['targetState']) => (s === 'ACTIVE' ? 0 : s === 'CANDIDATE' ? 1 : 2);
    if (rank(a.targetState) !== rank(b.targetState)) return rank(a.targetState) - rank(b.targetState);
    return b.priorityWeight - a.priorityWeight;
  });

  return { playbooks, activeTargets };
}

export async function findMarketPlaybook(
  repo: Repository,
  principal: Principal,
  companyId: string,
  countryCode: string,
  productName?: string,
): Promise<MarketAiPlaybook | null> {
  const { playbooks } = await listMarketAiPlaybooks(repo, principal, companyId);
  const cc = countryCode.trim().toUpperCase();
  if (productName) {
    const exact = playbooks.find((p) => p.playbookKey === marketPlaybookKey(productName, cc));
    if (exact) return exact;
  }
  return playbooks.find((p) => p.countryCode === cc) ?? null;
}

export async function compileMarketAiPlaybook(
  deps: MarketPlaybookDeps,
  principal: Principal,
  companyId: string,
  productName: string,
  countryCode: string,
): Promise<MarketAiPlaybook> {
  const { repository: repo, chatProvider } = deps;
  const cc = countryCode.trim().toUpperCase();
  const key = marketPlaybookKey(productName, cc);
  const { playbooks } = await listMarketAiPlaybooks(repo, principal, companyId);
  const existing = playbooks.find((p) => p.playbookKey === key);
  const [state, specRes, memory] = await Promise.all([
    researchState(repo, principal, companyId),
    listProductAiSpecs(repo, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
  ]);
  const reportInfo = extractReportCountryInfo(state.reports, productName, cc);
  const matchedSpec = specRes.specs.find((s) => s.productKey === normalizedFactText(productName)) ?? specRes.specs[0];

  let next: Omit<MarketAiPlaybook, 'aiPromptPreview'> = existing
    ? { ...existing, version: existing.version + 1, compiledAt: new Date().toISOString() }
    : {
        playbookKey: key,
        productName,
        countryCode: cc,
        countryName: countryLabel(cc),
        targetState: 'CANDIDATE',
        priorityTier: 'P1_ACTIVE',
        priorityWeight: 70,
        entryStrategy: `围绕 ${productName} 开发 ${countryLabel(cc)} 精准 B2B 客户。`,
        outreachLanguage: inferOutreachLanguage(cc),
        channelOrder: defaultChannelOrder(cc),
        searchDirectives: {
          localKeywords: reportInfo.localKeywords,
          cpvCodes: reportInfo.cpvCodes,
          hsCodes: reportInfo.hsCodes,
          targetBuyerRoles: reportInfo.targetBuyerRoles,
          negativeKeywords: matchedSpec?.searchPack.negativeKeywords ?? [],
          excludedBuyerTypes: matchedSpec?.buyerIcp.disqualifiers ?? [],
        },
        complianceGates: [],
        commercialGuardrails: {
          defaultIncoterm: 'FOB',
          defaultCurrency: defaultCurrency(cc),
          paymentTerms: '30% T/T deposit, 70% before shipment',
          certDisclaimer: '',
        },
        forbiddenClaims: matchedSpec?.proofAndRedlines.redlines ?? [],
        version: 1,
        compiledAt: new Date().toISOString(),
        mode: 'deterministic',
        userEditedFields: [],
      };

  const canUseLlm = Boolean(chatProvider && !(chatProvider instanceof FakeChatProvider));
  if (canUseLlm && chatProvider) {
    try {
      const digest = [
        `目标国家：${countryLabel(cc)} (${cc})｜目标产品：${productName}`,
        `报告依据：${reportInfo.rationale || '暂无'}`,
        `需求信号：${reportInfo.demandSignals.join('；') || '暂无'}`,
        `准入要求：${reportInfo.entryRequirements.join('；') || '暂无'}`,
        `风险提示：${reportInfo.risks.join('；') || '暂无'}`,
        `产品 AI 说明书检索词：${matchedSpec?.searchPack.englishNames.join('、') || '暂无'}｜排除词：${matchedSpec?.searchPack.negativeKeywords.join('、') || '暂无'}`,
        `企业红线与记忆：${memory.items.map((m) => m.content).join('；') || '暂无'}`,
      ].join('\n');

      const res = await chatProvider.chat({
        messages: [
          {
            role: 'system',
            content:
              '你是 B2B 外贸 AI 市场作业工程师。请为下游外贸 AI（搜客/开发信/回复/报价/托管排程）编译一份结构化的分国 AI 作业打法（绝不是给老板看的抒情报告）。\n' +
              '严格输出单个 JSON 对象（不要 Markdown 代码块），字段：' +
              'priorityTier(P0_FOCUS|P1_ACTIVE|P2_WATCH|PAUSED), priorityWeight(1-100), entryStrategy(<=180字可执行打法), ' +
              'outreachLanguage(英文语种名如 Portuguese/Spanish/English/Arabic/French/Vietnamese/German), ' +
              'channelOrder(数组，可选 EMAIL/LINKEDIN/WHATSAPP/FACEBOOK/PHONE/TENDER_PORTAL), ' +
              'searchDirectives{localKeywords[],cpvCodes[],hsCodes[],targetBuyerRoles[],negativeKeywords[],excludedBuyerTypes[]}, ' +
              'complianceGates[{standard,status(VERIFIED|GAP|UNKNOWN),hardBlock,note}], ' +
              'commercialGuardrails{defaultIncoterm,defaultCurrency,paymentTerms,certDisclaimer}, forbiddenClaims[]。',
          },
          { role: 'user', content: digest },
        ],
        tools: [],
      });
      const rawText = (res.content ?? '').trim();
      const s = rawText.indexOf('{');
      const e = rawText.lastIndexOf('}');
      if (s >= 0 && e > s) {
        const parsed = parseStored({
          ...(JSON.parse(rawText.slice(s, e + 1)) as Record<string, unknown>),
          playbookKey: key,
          productName,
          countryCode: cc,
          countryName: countryLabel(cc),
          targetState: next.targetState,
          version: next.version,
          compiledAt: new Date().toISOString(),
          mode: 'llm',
        });
        if (parsed) {
          const { aiPromptPreview: _p, ...raw } = parsed;
          next = raw;
        }
      }
    } catch {
      // 模型异常静默回退确定性基线
    }
  }

  const merged = applyUserLocks(next, existing);
  const finalPb = finalize(merged);
  const { aiPromptPreview: _preview, ...persist } = finalPb;
  await repo.updateWorkspaceRecord(principal, companyId, MARKET_AI_PLAYBOOK_KIND, key, persist);
  await repo.appendAudit(principal, {
    action: 'MARKET_AI_PLAYBOOK_COMPILED',
    entityType: 'company',
    entityId: companyId,
    after: { productName, countryCode: cc, mode: finalPb.mode, priorityTier: finalPb.priorityTier },
  });
  return finalPb;
}

export async function updateMarketAiPlaybook(
  repo: Repository,
  principal: Principal,
  companyId: string,
  patch: MarketAiPlaybookPatch,
): Promise<MarketAiPlaybook> {
  const cc = patch.countryCode.trim().toUpperCase();
  const key = marketPlaybookKey(patch.productName, cc);
  const { playbooks } = await listMarketAiPlaybooks(repo, principal, companyId);
  const existing = playbooks.find((p) => p.playbookKey === key);
  const base: Omit<MarketAiPlaybook, 'aiPromptPreview'> = existing
    ? { ...existing, version: existing.version + 1, compiledAt: new Date().toISOString() }
    : {
        playbookKey: key,
        productName: patch.productName.trim(),
        countryCode: cc,
        countryName: countryLabel(cc),
        targetState: 'CANDIDATE',
        priorityTier: 'P1_ACTIVE',
        priorityWeight: 70,
        entryStrategy: '',
        outreachLanguage: inferOutreachLanguage(cc),
        channelOrder: defaultChannelOrder(cc),
        searchDirectives: {
          localKeywords: [],
          cpvCodes: [],
          hsCodes: [],
          targetBuyerRoles: [],
          negativeKeywords: [],
          excludedBuyerTypes: [],
        },
        complianceGates: [],
        commercialGuardrails: {
          defaultIncoterm: 'FOB',
          defaultCurrency: defaultCurrency(cc),
          paymentTerms: '30% T/T deposit, 70% before shipment',
          certDisclaimer: '',
        },
        forbiddenClaims: [],
        version: 1,
        compiledAt: new Date().toISOString(),
        mode: 'deterministic',
        userEditedFields: [],
      };

  const edited = new Set(base.userEditedFields);
  const isFirstSave = !existing;
  if (patch.priorityTier !== undefined && (isFirstSave || patch.priorityTier !== base.priorityTier)) {
    base.priorityTier = patch.priorityTier;
    edited.add('priorityTier');
  }
  if (patch.priorityWeight !== undefined && (isFirstSave || patch.priorityWeight !== base.priorityWeight)) {
    base.priorityWeight = patch.priorityWeight;
    edited.add('priorityWeight');
  }
  if (patch.entryStrategy !== undefined && (isFirstSave || patch.entryStrategy !== base.entryStrategy)) {
    base.entryStrategy = patch.entryStrategy;
    edited.add('entryStrategy');
  }
  if (patch.outreachLanguage !== undefined && (isFirstSave || patch.outreachLanguage !== base.outreachLanguage)) {
    base.outreachLanguage = patch.outreachLanguage;
    edited.add('outreachLanguage');
  }
  if (patch.channelOrder !== undefined && (isFirstSave || JSON.stringify(patch.channelOrder) !== JSON.stringify(base.channelOrder))) {
    base.channelOrder = patch.channelOrder;
    edited.add('channelOrder');
  }
  if (patch.searchDirectives) {
    const nextSd = {
      localKeywords: patch.searchDirectives.localKeywords ?? base.searchDirectives.localKeywords,
      cpvCodes: patch.searchDirectives.cpvCodes ?? base.searchDirectives.cpvCodes,
      hsCodes: patch.searchDirectives.hsCodes ?? base.searchDirectives.hsCodes,
      targetBuyerRoles: patch.searchDirectives.targetBuyerRoles ?? base.searchDirectives.targetBuyerRoles,
      negativeKeywords: patch.searchDirectives.negativeKeywords ?? base.searchDirectives.negativeKeywords,
      excludedBuyerTypes: patch.searchDirectives.excludedBuyerTypes ?? base.searchDirectives.excludedBuyerTypes,
    };
    if (JSON.stringify(nextSd) !== JSON.stringify(base.searchDirectives)) {
      base.searchDirectives = nextSd;
      edited.add('searchDirectives');
    }
  }
  if (patch.complianceGates !== undefined && JSON.stringify(patch.complianceGates) !== JSON.stringify(base.complianceGates)) {
    base.complianceGates = patch.complianceGates;
    edited.add('complianceGates');
  }
  if (patch.commercialGuardrails) {
    const nextCg = {
      defaultIncoterm: patch.commercialGuardrails.defaultIncoterm ?? base.commercialGuardrails.defaultIncoterm,
      defaultCurrency: patch.commercialGuardrails.defaultCurrency ?? base.commercialGuardrails.defaultCurrency,
      paymentTerms: patch.commercialGuardrails.paymentTerms ?? base.commercialGuardrails.paymentTerms,
      certDisclaimer: patch.commercialGuardrails.certDisclaimer ?? base.commercialGuardrails.certDisclaimer,
    };
    if (JSON.stringify(nextCg) !== JSON.stringify(base.commercialGuardrails)) {
      base.commercialGuardrails = nextCg;
      edited.add('commercialGuardrails');
    }
  }
  if (patch.forbiddenClaims !== undefined) {
    const nextFc = uniqueStrings(patch.forbiddenClaims, 16);
    if (JSON.stringify(nextFc) !== JSON.stringify(base.forbiddenClaims)) {
      base.forbiddenClaims = nextFc;
      edited.add('forbiddenClaims');
    }
  }
  if (patch.unlockFields?.length) {
    for (const f of patch.unlockFields) edited.delete(f);
  }
  base.userEditedFields = [...edited];

  const finalPb = finalize(base);
  const { aiPromptPreview: _preview, ...persist } = finalPb;
  await repo.updateWorkspaceRecord(principal, companyId, MARKET_AI_PLAYBOOK_KIND, key, persist);
  await repo.appendAudit(principal, {
    action: 'MARKET_AI_PLAYBOOK_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { productName: finalPb.productName, countryCode: cc, editedFields: finalPb.userEditedFields },
  });
  return finalPb;
}
