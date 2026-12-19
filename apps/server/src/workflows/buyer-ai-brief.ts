/**
 * 潜在客户单客 AI 作业档案（BUYER_AI_BRIEF）引擎：
 * 把客户发现期沉淀的深层画像、已确认客户记忆（communicationMemory）、人工复核批注（BUYER_FILE_REVIEW）
 * 及人工覆盖指令编译为单客 AI 作业档案，供开发信、托管自动跟进、询盘回复、报价试算与对话页面协助统一消费：
 * - 解决 Autopilot 剥离客户上下文、多产品手工客户丢事实、客户记忆只写不读、人工批注不进 AI 四大顽疾；
 * - 支持人工在线修订并按字段锁定（userEditedFields），二次补全或消息导入永不覆盖；
 * - 提供「所见即 AI 所读」透明预览与紧凑喂模块。
 */
import {
  AppError,
  BUYER_AUTONOMY_TIER_LABELS,
  BUYER_AUTONOMY_TIERS,
  BUYER_FIT_VERDICT_LABELS,
  BUYER_FIT_VERDICTS,
  MARKET_CHANNEL_LABELS,
  MARKET_CHANNELS,
  type BuyerAiBrief,
  type BuyerAiBriefPatch,
  type BuyerAutonomyTier,
  type BuyerFitVerdict,
  type BuyerPricingOverride,
  type MarketChannel,
  type Principal,
} from '@firefly/shared';
import { inferOutreachLanguage } from '@firefly/domain';
import { FakeChatProvider, type ChatProvider } from '@firefly/harness';
import type { Customer, Repository } from '../db/types.js';
import { findMarketPlaybook } from './market-ai-playbook.js';
import { listProductAiSpecs } from './product-ai-spec.js';

export const BUYER_AI_BRIEF_KIND = 'BUYER_AI_BRIEF';

export type BuyerBriefDeps = {
  repository: Repository;
  chatProvider?: ChatProvider;
};

const uniqueStrings = (values: Array<string | undefined | null>, max = 16): string[] => {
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

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function extractCommunicationMemories(customer: Customer): string[] {
  const raw = customer.profile['communicationMemory'];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m) => {
      const rec = obj(m);
      const kind = typeof rec['kind'] === 'string' ? rec['kind'] : '记忆';
      const text = typeof rec['text'] === 'string' ? rec['text'].trim() : '';
      return text ? `[${kind}] ${text}` : '';
    })
    .filter(Boolean)
    .slice(-12);
}

function extractInitialLinkedProducts(customer: Customer): string[] {
  const out: string[] = [];
  for (const key of ['linkedProducts', 'aiLinkedProducts'] as const) {
    const list = customer.profile[key];
    if (Array.isArray(list)) {
      for (const item of list) if (typeof item === 'string' && item.trim()) out.push(item.trim());
    }
  }
  const origins = customer.profile['researchOrigins'];
  if (Array.isArray(origins)) {
    for (const o of origins) {
      const p = obj(o)['product'];
      if (typeof p === 'string' && p.trim()) out.push(p.trim());
    }
  }
  const fit = obj(customer.profile['fitAnalysis']);
  if (Array.isArray(fit['matchedProducts'])) {
    for (const p of fit['matchedProducts']) if (typeof p === 'string' && p.trim()) out.push(p.trim());
  }
  return uniqueStrings(out, 10);
}

export function formatBuyerAiBriefForAi(brief: BuyerAiBrief): string {
  const po = brief.pricingOverride;
  const pricingBits = [
    po.incoterm ? `条款 ${po.incoterm}` : '',
    po.currency ? `币种 ${po.currency}` : '',
    po.targetMarginPct ? `目标毛利 ${po.targetMarginPct}%` : '',
    po.paymentTerms ? `付款 ${po.paymentTerms}` : '',
    po.moqNote ? `起订 ${po.moqNote}` : '',
    po.specialNote ? `备注 ${po.specialNote}` : '',
  ].filter(Boolean);

  const lines = [
    `# 单客 AI 作业档案：${brief.legalName}（${brief.countryCode}）`,
    `- 匹配判定：${BUYER_FIT_VERDICT_LABELS[brief.fitVerdict]}｜托管权限：${BUYER_AUTONOMY_TIER_LABELS[brief.autonomyTier]}`,
    `- 绑定本方产品：${brief.linkedProducts.join('、') || '未绑定（多产品企业请绑定具体产品以解锁技术事实）'}`,
    `- 沟通语种与优先通道：${brief.preferredLanguage} · ${MARKET_CHANNEL_LABELS[brief.preferredChannel]}`,
    ...(brief.cadenceNote ? [`- 节奏指示：${brief.cadenceNote}`] : []),
    '',
    '## 1. 给 AI 的客户作业摘要',
    brief.aiSummary || '待补充客户作业摘要',
    '',
    '## 2. 切入角度与有据可查的沟通抓手',
    `- 核心切入点：${brief.outreachAngle || '围绕匹配产品痛点与标准规格专业破冰'}`,
    ...(brief.hookPoints.length ? brief.hookPoints.map((h) => `- [抓手] ${h}`) : ['- 暂无额外抓手']),
    '',
    '## 3. 单客商务与报价覆盖口径',
    pricingBits.length ? `- ${pricingBits.join('｜')}` : '- 遵循企业默认底价表与所在国市场商务护栏',
    '',
    '## 4. 客户记忆与人工批注（AI 必须遵守）',
    ...(brief.humanReviewNotes ? [`- [人工批注] ${brief.humanReviewNotes}`] : []),
    ...(brief.memorySummary.length ? brief.memorySummary.map((m) => `- ${m}`) : ['- 暂无已确认往来记忆']),
    '',
    '## 5. 对该客户的严禁红线与异议提醒',
    ...(brief.riskRedlines.length ? brief.riskRedlines.map((r) => `- [红线] ${r}`) : ['- 不得过度承诺认证或交期，保持专业透明']),
  ];
  return lines.join('\n');
}

export function formatBuyerAiBriefCompact(brief: BuyerAiBrief): string {
  const po = brief.pricingOverride;
  const pricing = [po.incoterm, po.currency, po.targetMarginPct ? `毛利${po.targetMarginPct}%` : '', po.paymentTerms, po.specialNote]
    .filter(Boolean)
    .join(' / ');
  const parts = [
    `【单客AI档案：${brief.legalName}(${brief.countryCode})】判定=${brief.fitVerdict}｜语种=${brief.preferredLanguage}｜通道=${brief.preferredChannel}｜托管=${brief.autonomyTier}`,
    brief.linkedProducts.length ? `绑定产品：${brief.linkedProducts.join('、')}` : '',
    brief.aiSummary ? `摘要：${brief.aiSummary.slice(0, 220)}` : '',
    brief.outreachAngle ? `切入角：${brief.outreachAngle.slice(0, 180)}` : '',
    brief.hookPoints.length ? `抓手：${brief.hookPoints.slice(0, 3).join('；')}` : '',
    pricing ? `单客报价口径：${pricing}` : '',
    brief.humanReviewNotes ? `人工指令（必须遵守）：${brief.humanReviewNotes.slice(0, 180)}` : '',
    brief.memorySummary.length ? `客户记忆：${brief.memorySummary.slice(-4).join('；')}` : '',
    brief.riskRedlines.length ? `单客红线：${brief.riskRedlines.slice(0, 3).join('；')}` : '',
  ].filter(Boolean);
  return parts.join('\n').slice(0, 1200);
}

function finalize(raw: Omit<BuyerAiBrief, 'aiPromptPreview'>): BuyerAiBrief {
  return { ...raw, aiPromptPreview: formatBuyerAiBriefForAi(raw) };
}

const LANG_CODE_MAP: Record<string, string> = {
  en: 'English',
  pt: 'Portuguese',
  es: 'Spanish',
  fr: 'French',
  ar: 'Arabic',
  de: 'German',
  vi: 'Vietnamese',
  id: 'Indonesian',
  ms: 'Malay',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
};

const normalizeLanguage = (raw: string): string => {
  const clean = raw.trim();
  return LANG_CODE_MAP[clean.toLowerCase()] ?? clean;
};

function parseStored(customer: Customer, data: Record<string, unknown> | undefined): Partial<BuyerAiBrief> | null {
  if (!data || typeof data !== 'object') return null;
  const strArr = (v: unknown) => (Array.isArray(v) ? uniqueStrings(v.filter((x): x is string => typeof x === 'string')) : []);
  const po = obj(data['pricingOverride']);
  const pricingOverride: BuyerPricingOverride = {
    ...(typeof po['currency'] === 'string' && po['currency'] ? { currency: po['currency'] } : {}),
    ...(typeof po['incoterm'] === 'string' && po['incoterm'] ? { incoterm: po['incoterm'] } : {}),
    ...(typeof po['targetMarginPct'] === 'string' && po['targetMarginPct'] ? { targetMarginPct: po['targetMarginPct'] } : {}),
    ...(typeof po['paymentTerms'] === 'string' && po['paymentTerms'] ? { paymentTerms: po['paymentTerms'] } : {}),
    ...(typeof po['moqNote'] === 'string' && po['moqNote'] ? { moqNote: po['moqNote'] } : {}),
    ...(typeof po['specialNote'] === 'string' && po['specialNote'] ? { specialNote: po['specialNote'] } : {}),
  };
  return {
    customerId: customer.id,
    legalName: customer.legalName,
    countryCode: customer.countryCode,
    ...(typeof data['fitVerdict'] === 'string' && (BUYER_FIT_VERDICTS as readonly string[]).includes(data['fitVerdict'])
      ? { fitVerdict: data['fitVerdict'] as BuyerFitVerdict }
      : {}),
    ...(typeof data['aiSummary'] === 'string' ? { aiSummary: data['aiSummary'] } : {}),
    ...(Array.isArray(data['linkedProducts']) ? { linkedProducts: strArr(data['linkedProducts']) } : {}),
    ...(typeof data['outreachAngle'] === 'string' ? { outreachAngle: data['outreachAngle'] } : {}),
    ...(Array.isArray(data['hookPoints']) ? { hookPoints: strArr(data['hookPoints']) } : {}),
    ...(typeof data['preferredLanguage'] === 'string' && data['preferredLanguage']
      ? { preferredLanguage: normalizeLanguage(data['preferredLanguage']) }
      : {}),
    ...(typeof data['preferredChannel'] === 'string' && (MARKET_CHANNELS as readonly string[]).includes(data['preferredChannel'])
      ? { preferredChannel: data['preferredChannel'] as MarketChannel }
      : {}),
    ...(typeof data['autonomyTier'] === 'string' && (BUYER_AUTONOMY_TIERS as readonly string[]).includes(data['autonomyTier'])
      ? { autonomyTier: data['autonomyTier'] as BuyerAutonomyTier }
      : {}),
    ...(typeof data['cadenceNote'] === 'string' ? { cadenceNote: data['cadenceNote'] } : {}),
    ...(Array.isArray(data['riskRedlines']) ? { riskRedlines: strArr(data['riskRedlines']) } : {}),
    pricingOverride,
    ...(typeof data['humanReviewNotes'] === 'string' ? { humanReviewNotes: data['humanReviewNotes'] } : {}),
    version: typeof data['version'] === 'number' ? data['version'] : 1,
    compiledAt: typeof data['compiledAt'] === 'string' ? data['compiledAt'] : new Date().toISOString(),
    mode: data['mode'] === 'llm' ? 'llm' : 'deterministic',
    userEditedFields: strArr(data['userEditedFields']),
  };
}

export async function getBuyerAiBrief(
  repo: Repository,
  principal: Principal,
  companyId: string,
  customerId: string,
): Promise<BuyerAiBrief> {
  const customer = await repo.getCustomer(principal, customerId);
  if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '潜在客户不存在');

  const [storedRecs, fileReviews, specRes, marketPb] = await Promise.all([
    repo.listWorkspaceRecords(principal, companyId, BUYER_AI_BRIEF_KIND),
    repo.listWorkspaceRecords(principal, companyId, 'BUYER_FILE_REVIEW').catch(() => []),
    listProductAiSpecs(repo, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
    findMarketPlaybook(repo, principal, companyId, customer.countryCode).catch(() => null),
  ]);

  const stored = parseStored(customer, storedRecs.find((r) => r.recordKey === customerId)?.data);
  const edited = new Set(stored?.userEditedFields ?? []);

  const prof = obj(customer.profile);
  const fit = obj(prof['fitAnalysis']);
  const cs = obj(prof['contactStrategy']);
  const rawRisks = Array.isArray(prof['risks']) ? prof['risks'].map(String) : [];
  const rawCautions = Array.isArray(cs['cautions']) ? cs['cautions'].map(String) : [];
  const rawAngles = Array.isArray(cs['openingAngles']) ? cs['openingAngles'].map(String) : [];
  const rawSignals = Array.isArray(prof['projectAndPurchaseSignals'])
    ? (prof['projectAndPurchaseSignals'] as Array<Record<string, unknown>>)
        .map((s) => String(s?.['summary'] ?? s?.['title'] ?? s?.['signal'] ?? '').trim())
        .filter(Boolean)
    : [];
  const rawValueHyp = Array.isArray(fit['valueHypotheses']) ? fit['valueHypotheses'].map(String) : [];

  // 汇总 BUYER_FILE_REVIEW 人工批注，让它不再只是展示文字而真正喂给 AI
  const reviewNotes = fileReviews
    .filter((r) => r.data['customerId'] === customerId && typeof r.data['note'] === 'string' && String(r.data['note']).trim())
    .map((r) => String(r.data['note']).trim());

  const linkedProds = extractInitialLinkedProducts(customer);
  const fallbackProds = linkedProds.length ? linkedProds : specRes.specs.length === 1 ? [specRes.specs[0]!.productName] : [];

  const preferredChannel: MarketChannel = (() => {
    const firstOrder = Array.isArray(cs['channelOrder']) ? String(cs['channelOrder'][0] ?? '').toUpperCase() : '';
    if ((MARKET_CHANNELS as readonly string[]).includes(firstOrder)) return firstOrder as MarketChannel;
    if (marketPb?.channelOrder[0]) return marketPb.channelOrder[0];
    return 'EMAIL';
  })();

  const baseFitVerdict: BuyerFitVerdict =
    customer.status === 'DISQUALIFIED'
      ? 'DISQUALIFIED'
      : rawSignals.length >= 1 || customer.status === 'ACTIVE' || customer.status === 'OPPORTUNITY'
        ? 'HIGH'
        : 'MEDIUM';

  const businessSummary = typeof prof['businessSummary'] === 'string' ? prof['businessSummary'].trim() : '';
  const aiDemandReason = typeof prof['aiDemandReason'] === 'string' ? prof['aiDemandReason'].trim() : '';
  const aiOutreachAngleRaw = typeof prof['aiOutreachAngle'] === 'string' ? prof['aiOutreachAngle'].trim() : '';
  const extractedAngleFromSummary = (() => {
    const m = businessSummary.match(/切入建议[：:]\s*([^｜|\n]+)/);
    return m?.[1]?.trim() || '';
  })();
  const aiOutreachAngle = aiOutreachAngleRaw || extractedAngleFromSummary;
  const supplyRole = typeof prof['supplyChainRole'] === 'string' ? prof['supplyChainRole'].trim() : '';
  // FE-09④：AI 研判摘要不回退 businessSummary——该字段混有任意语种原始爬取片段，
  // 充当「需求依据」即文档点名的依据错乱。锚定需求依据缺失时用结构化中文模板，raw 摘录
  // 仍按「企业简介」自有标签在详情呈现（ui-blocks），不冒充研判结论。
  const baseSummary =
    aiDemandReason ||
    `${customer.legalName}（${customer.countryCode}，${customer.buyerType || '采购方'}${supplyRole ? ` · ${supplyRole}` : ''}），当前状态 ${customer.status}。`;

  const memorySummary = extractCommunicationMemories(customer);
  const keepStored = (field: string) => edited.has(field) || stored?.mode === 'llm';

  const baseline: Omit<BuyerAiBrief, 'aiPromptPreview'> = {
    customerId: customer.id,
    legalName: customer.legalName,
    countryCode: customer.countryCode,
    fitVerdict: keepStored('fitVerdict') && stored?.fitVerdict ? stored.fitVerdict : baseFitVerdict,
    aiSummary: keepStored('aiSummary') && stored?.aiSummary ? stored.aiSummary : baseSummary,
    linkedProducts: edited.has('linkedProducts') && stored?.linkedProducts ? stored.linkedProducts : fallbackProds,
    outreachAngle:
      keepStored('outreachAngle') && stored?.outreachAngle
        ? stored.outreachAngle
        : aiOutreachAngle || rawAngles[0] || rawValueHyp[0] || `结合 ${fallbackProds[0] || '核心产品'} 核准规格与交付能力切入其采购需求。`,
    hookPoints:
      keepStored('hookPoints') && stored?.hookPoints?.length
        ? stored.hookPoints
        : uniqueStrings(
            [
              ...(stored?.hookPoints ?? []).filter((h) => /^\[(?:权威招采|近期动态|集团背景)/.test(h)),
              ...rawSignals,
              ...rawAngles.slice(1),
              ...rawValueHyp.slice(1),
            ],
            8,
          ),
    preferredLanguage:
      keepStored('preferredLanguage') && stored?.preferredLanguage
        ? stored.preferredLanguage
        : marketPb?.outreachLanguage || inferOutreachLanguage(customer.countryCode),
    preferredChannel: keepStored('preferredChannel') && stored?.preferredChannel ? stored.preferredChannel : preferredChannel,
    autonomyTier:
      edited.has('autonomyTier') && stored?.autonomyTier
        ? stored.autonomyTier
        : customer.status === 'DISQUALIFIED'
          ? 'MANUAL_ONLY'
          : stored?.autonomyTier === 'APPROVAL_REQUIRED'
            ? 'APPROVAL_REQUIRED'
            : 'FOLLOW_GLOBAL',
    cadenceNote: edited.has('cadenceNote') && stored?.cadenceNote !== undefined ? stored.cadenceNote : '',
    riskRedlines:
      keepStored('riskRedlines') && stored?.riskRedlines?.length
        ? stored.riskRedlines
        : uniqueStrings(
            [
              ...(stored?.riskRedlines ?? []).filter((r) => /^\[(?:权威核验预警|批示驳回沉淀)/.test(r)),
              ...rawCautions,
              ...rawRisks,
              ...(marketPb?.forbiddenClaims.slice(0, 2) ?? []),
            ],
            12,
          ),
    pricingOverride: edited.has('pricingOverride') && stored?.pricingOverride ? stored.pricingOverride : {},
    humanReviewNotes:
      edited.has('humanReviewNotes') && stored?.humanReviewNotes !== undefined
        ? stored.humanReviewNotes
        : uniqueStrings(reviewNotes, 4).join('；'),
    memorySummary,
    version: stored?.version ?? 1,
    compiledAt: stored?.compiledAt ?? new Date().toISOString(),
    mode: stored?.mode ?? 'deterministic',
    userEditedFields: [...edited],
  };

  return finalize(baseline);
}

export async function compileBuyerAiBrief(
  deps: BuyerBriefDeps,
  principal: Principal,
  companyId: string,
  customerId: string,
): Promise<BuyerAiBrief> {
  const { repository: repo, chatProvider } = deps;
  const current = await getBuyerAiBrief(repo, principal, companyId, customerId);
  const customer = await repo.getCustomer(principal, customerId);
  if (!customer) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '潜在客户不存在');

  let next: Omit<BuyerAiBrief, 'aiPromptPreview'> = {
    ...current,
    version: current.version + 1,
    compiledAt: new Date().toISOString(),
  };

  const canUseLlm = Boolean(chatProvider && !(chatProvider instanceof FakeChatProvider));
  if (canUseLlm && chatProvider) {
    try {
      const digest = JSON.stringify({
        legalName: customer.legalName,
        countryCode: customer.countryCode,
        domain: customer.domain,
        buyerType: customer.buyerType,
        status: customer.status,
        tags: customer.tags,
        contacts: customer.contacts.slice(0, 4),
        profileSummary: {
          businessSummary: customer.profile['businessSummary'],
          fitAnalysis: customer.profile['fitAnalysis'],
          contactStrategy: customer.profile['contactStrategy'],
          risks: customer.profile['risks'],
          projectAndPurchaseSignals: customer.profile['projectAndPurchaseSignals'],
        },
        memorySummary: current.memorySummary,
        humanReviewNotes: current.humanReviewNotes,
        linkedProducts: current.linkedProducts,
      }).slice(0, 8000);

      const res = await chatProvider.chat({
        messages: [
          {
            role: 'system',
            content:
              '你是 B2B 外贸 AI 客户作业工程师。请将客户原始情报、沟通记忆与人工批注编译为精炼的「单客 AI 作业档案」，直接指导下游 AI 撰写开发信、跟进与报价。\n' +
              '严格输出单个 JSON 对象（不要 Markdown 代码块），字段：' +
              'fitVerdict(HIGH|MEDIUM|LOW|DISQUALIFIED), aiSummary(<=180字), outreachAngle(<=150字), ' +
              'hookPoints[](最多5条有据可查的切入抓手), preferredLanguage, preferredChannel(EMAIL|LINKEDIN|WHATSAPP|FACEBOOK|PHONE|TENDER_PORTAL), ' +
              'riskRedlines[](最多6条该客严禁触碰红线)。严禁编造未出现的事实。',
          },
          { role: 'user', content: digest },
        ],
        tools: [],
      });
      const rawText = (res.content ?? '').trim();
      const s = rawText.indexOf('{');
      const e = rawText.lastIndexOf('}');
      if (s >= 0 && e > s) {
        const parsed = parseStored(customer, JSON.parse(rawText.slice(s, e + 1)) as Record<string, unknown>);
        if (parsed) {
          const edited = new Set(current.userEditedFields);
          next = {
            ...next,
            fitVerdict: edited.has('fitVerdict') ? current.fitVerdict : (parsed.fitVerdict ?? next.fitVerdict),
            aiSummary: edited.has('aiSummary') ? current.aiSummary : (parsed.aiSummary ?? next.aiSummary),
            outreachAngle: edited.has('outreachAngle') ? current.outreachAngle : (parsed.outreachAngle ?? next.outreachAngle),
            hookPoints: edited.has('hookPoints') ? current.hookPoints : parsed.hookPoints?.length ? parsed.hookPoints : next.hookPoints,
            preferredLanguage: edited.has('preferredLanguage')
              ? current.preferredLanguage
              : (parsed.preferredLanguage ?? next.preferredLanguage),
            preferredChannel: edited.has('preferredChannel')
              ? current.preferredChannel
              : (parsed.preferredChannel ?? next.preferredChannel),
            riskRedlines: edited.has('riskRedlines')
              ? current.riskRedlines
              : parsed.riskRedlines?.length
                ? parsed.riskRedlines
                : next.riskRedlines,
            mode: 'llm',
          };
        }
      }
    } catch {
      // 异常时回退确定性基线
    }
  }

  const finalBrief = finalize(next);
  const { aiPromptPreview: _p, memorySummary: _m, ...persist } = finalBrief;
  await repo.updateWorkspaceRecord(principal, companyId, BUYER_AI_BRIEF_KIND, customerId, persist);
  await repo.appendAudit(principal, {
    action: 'BUYER_AI_BRIEF_COMPILED',
    entityType: 'customer',
    entityId: customerId,
    after: { mode: finalBrief.mode, fitVerdict: finalBrief.fitVerdict },
  });
  return finalBrief;
}

export async function updateBuyerAiBrief(
  repo: Repository,
  principal: Principal,
  companyId: string,
  customerId: string,
  patch: BuyerAiBriefPatch,
): Promise<BuyerAiBrief> {
  const existing = await getBuyerAiBrief(repo, principal, companyId, customerId);
  const edited = new Set(existing.userEditedFields);

  const next: Omit<BuyerAiBrief, 'aiPromptPreview'> = {
    ...existing,
    version: existing.version + 1,
    compiledAt: new Date().toISOString(),
  };

  if (patch.fitVerdict !== undefined && patch.fitVerdict !== existing.fitVerdict) {
    next.fitVerdict = patch.fitVerdict;
    edited.add('fitVerdict');
  }
  if (patch.aiSummary !== undefined && patch.aiSummary !== existing.aiSummary) {
    next.aiSummary = patch.aiSummary;
    edited.add('aiSummary');
  }
  if (patch.linkedProducts !== undefined) {
    const nextProds = uniqueStrings(patch.linkedProducts, 12);
    if (JSON.stringify(nextProds) !== JSON.stringify(existing.linkedProducts)) {
      next.linkedProducts = nextProds;
      edited.add('linkedProducts');
    }
  }
  if (patch.outreachAngle !== undefined && patch.outreachAngle !== existing.outreachAngle) {
    next.outreachAngle = patch.outreachAngle;
    edited.add('outreachAngle');
  }
  if (patch.hookPoints !== undefined) {
    const nextHooks = uniqueStrings(patch.hookPoints, 10);
    if (JSON.stringify(nextHooks) !== JSON.stringify(existing.hookPoints)) {
      next.hookPoints = nextHooks;
      edited.add('hookPoints');
    }
  }
  if (patch.preferredLanguage !== undefined) {
    const nextLang = normalizeLanguage(patch.preferredLanguage);
    if (nextLang !== existing.preferredLanguage) {
      next.preferredLanguage = nextLang;
      edited.add('preferredLanguage');
    }
  }
  if (patch.preferredChannel !== undefined && patch.preferredChannel !== existing.preferredChannel) {
    next.preferredChannel = patch.preferredChannel;
    edited.add('preferredChannel');
  }
  if (patch.autonomyTier !== undefined && patch.autonomyTier !== existing.autonomyTier) {
    next.autonomyTier = patch.autonomyTier;
    edited.add('autonomyTier');
  }
  if (patch.cadenceNote !== undefined && patch.cadenceNote !== existing.cadenceNote) {
    next.cadenceNote = patch.cadenceNote;
    edited.add('cadenceNote');
  }
  if (patch.riskRedlines !== undefined) {
    const nextRed = uniqueStrings(patch.riskRedlines, 16);
    if (JSON.stringify(nextRed) !== JSON.stringify(existing.riskRedlines)) {
      next.riskRedlines = nextRed;
      edited.add('riskRedlines');
    }
  }
  if (patch.pricingOverride !== undefined) {
    const nextPo = { ...existing.pricingOverride, ...patch.pricingOverride };
    if (JSON.stringify(nextPo) !== JSON.stringify(existing.pricingOverride)) {
      next.pricingOverride = nextPo;
      edited.add('pricingOverride');
    }
  }
  if (patch.humanReviewNotes !== undefined && patch.humanReviewNotes !== existing.humanReviewNotes) {
    next.humanReviewNotes = patch.humanReviewNotes;
    edited.add('humanReviewNotes');
  }
  if (patch.unlockFields?.length) {
    for (const f of patch.unlockFields) edited.delete(f);
  }
  next.userEditedFields = [...edited];

  const finalBrief = finalize(next);
  const { aiPromptPreview: _p, memorySummary: _m, ...persist } = finalBrief;
  await repo.updateWorkspaceRecord(principal, companyId, BUYER_AI_BRIEF_KIND, customerId, persist);

  // 若绑定了产品线，同步写回 customer.profile.linkedProducts，使 claimsForCustomer 立即按绑定产品放行技术事实
  if (patch.linkedProducts !== undefined) {
    const customer = await repo.getCustomer(principal, customerId);
    if (customer) {
      await repo
        .updateCustomer(principal, customerId, {
          profile: { ...customer.profile, linkedProducts: next.linkedProducts },
        } as never)
        .catch(() => undefined);
    }
  }

  await repo.appendAudit(principal, {
    action: 'BUYER_AI_BRIEF_UPDATED',
    entityType: 'customer',
    entityId: customerId,
    after: { version: finalBrief.version, editedFields: finalBrief.userEditedFields },
  });

  if (patch.unlockFields?.length) {
    return getBuyerAiBrief(repo, principal, companyId, customerId);
  }
  return finalBrief;
}
