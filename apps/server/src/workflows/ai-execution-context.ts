/**
 * 全链路 AI 执行上下文组装器（AI-First Execution Context）：
 * 将六大 AI 作业档案统一收口为各下游自主工作流可直接消费的结构化指令包：
 * 1. PRODUCT_AI_SPEC（产品 AI 作业说明书）
 * 2. COMPANY_AI_PROFILE（企业画像 AI 作业契约）
 * 3. COMPANY_MEMORY（企业长期经营记忆）
 * 4. MARKET_AI_PLAYBOOK（全球市场分国 AI 作业打法）
 * 5. BUYER_AI_BRIEF（潜在客户单客 AI 作业档案）
 * 6. ASSESSMENT_AI_DIRECTIVES（外贸能力评估 AI 执行护栏）
 */
import type {
  AssessmentAiDirectives,
  BuyerAiBrief,
  CompanyAiProfile,
  MarketAiPlaybook,
  MarketChannel,
  Principal,
  ProductAiSpec,
} from '@firefly/shared';
import type { ProfileVersion, Repository } from '../db/types.js';
import { normalizedFactText } from '../db/profile-facts.js';
import { listProductAiSpecs } from './product-ai-spec.js';
import { formatCompanyMemoryForPrompt, getCompanyMemory } from './company-memory.js';
import { formatCompanyAiProfileCompact, getCompanyAiProfile } from './company-ai-profile.js';
import { findMarketPlaybook, listMarketAiPlaybooks } from './market-ai-playbook.js';
import { formatBuyerAiBriefCompact, getBuyerAiBrief } from './buyer-ai-brief.js';
import { getBuyerIntelligence } from './buyer-intelligence.js';
import { formatAssessmentDirectivesCompact, getAssessmentAiDirectives } from './assessment-ai-directives.js';

const uniqueStrings = (values: Array<string | undefined | null>, max = 24): string[] => {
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

export type MarketSearchAiContext = {
  aiDirectivesText: string;
  hsCodes: string[];
  cpvCodes: string[];
  localKeywords: string[];
  negativeKeywords: string[];
  excludedBuyerTypes: string[];
  targetBuyerRoles: string[];
  playbooks: MarketAiPlaybook[];
  productSpec: ProductAiSpec | null;
};

/** 供 market_research 与 buyer_discovery 消费的检索、防偏与合规执行指令。 */
export async function buildMarketSearchAiContext(
  repo: Repository,
  principal: Principal,
  companyId: string,
  options?: { productName?: string; countryCodes?: string[] },
): Promise<MarketSearchAiContext> {
  const [specRes, playbookRes, companyProfRes, memory, assessment] = await Promise.all([
    listProductAiSpecs(repo, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
    listMarketAiPlaybooks(repo, principal, companyId).catch(() => ({ playbooks: [], activeTargets: [] })),
    getCompanyAiProfile(repo, principal, companyId).catch(() => null),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
    getAssessmentAiDirectives(repo, principal, companyId).catch(() => null),
  ]);

  const normProd = options?.productName ? normalizedFactText(options.productName) : '';
  const productSpec =
    (normProd ? specRes.specs.find((s) => s.productKey === normProd) : undefined) ??
    (!normProd && specRes.specs.length === 1 ? specRes.specs[0]! : null);

  const countrySet = new Set((options?.countryCodes ?? []).map((c) => c.toUpperCase()).filter(Boolean));
  const playbooks = playbookRes.playbooks.filter((pb) => {
    const matchCountry = !countrySet.size || countrySet.has(pb.countryCode);
    const matchProd = !normProd || normalizedFactText(pb.productName) === normProd;
    return matchCountry && matchProd;
  });

  const hsCodes = uniqueStrings(
    [
      ...(productSpec && productSpec.offeringMode !== 'SOFTWARE_SERVICE' ? productSpec.searchPack.hsCodes : []),
      ...playbooks.flatMap((p) => p.searchDirectives.hsCodes),
    ],
    8,
  );
  const cpvCodes = uniqueStrings(
    [...(productSpec?.searchPack.cpvCodes ?? []), ...playbooks.flatMap((p) => p.searchDirectives.cpvCodes)],
    8,
  );
  const localKeywords = uniqueStrings(
    [
      ...playbooks.flatMap((p) => p.searchDirectives.localKeywords),
      ...(productSpec?.searchPack.englishNames ?? []),
      ...(productSpec?.searchPack.localAliases ?? []),
      ...(productSpec?.searchPack.positiveKeywords ?? []),
    ],
    20,
  );
  const negativeKeywords = uniqueStrings(
    [...(productSpec?.searchPack.negativeKeywords ?? []), ...playbooks.flatMap((p) => p.searchDirectives.negativeKeywords)],
    20,
  );
  const excludedBuyerTypes = uniqueStrings(
    [
      ...(productSpec?.buyerIcp.disqualifiers ?? []),
      ...playbooks.flatMap((p) => p.searchDirectives.excludedBuyerTypes),
      ...(companyProfRes?.contract.excludedBuyerSegments ?? []),
    ],
    16,
  );
  const targetBuyerRoles = uniqueStrings(
    [
      ...(productSpec?.buyerIcp.targetBuyerRoles ?? []),
      ...playbooks.flatMap((p) => p.searchDirectives.targetBuyerRoles),
      ...(companyProfRes?.contract.preferredBuyerSegments ?? []),
    ],
    16,
  );

  const marketMemory = memory.items
    .filter((i) => i.category === 'market_preference' || i.category === 'learned_rule')
    .map((i) => i.content);

  const searchSpecs = (productSpec?.dynamicSpecs ?? [])
    .filter(
      (d) =>
        d.verifiable && !d.aiUsage.includes('INTERNAL_ONLY') && (d.aiUsage.includes('MARKET_SEARCH') || d.aiUsage.includes('BUYER_MATCH')),
    )
    .slice(0, 6)
    .map((d) => `${d.label}=${d.value}`);

  const routes = companyProfRes?.buyerGroups?.find((g) => g.ready && normalizedFactText(g.product) === normProd)?.rows ?? [];
  const lines = [
    productSpec
      ? `【产品AI定位】${productSpec.productName}（${productSpec.industryLabel}）：${productSpec.aiDefinition.slice(0, 160)}`
      : '',
    searchSpecs.length ? `【检索与筛客关键规格】${searchSpecs.join('；')}` : '',
    negativeKeywords.length ? `【严禁混入的负向排除词】${negativeKeywords.join('、')}` : '',
    excludedBuyerTypes.length ? `【直接剔除的无效买家】${excludedBuyerTypes.join('；')}` : '',
    routes.length
      ? '【待验证的潜在买家，仅供研究】' +
        routes
          .filter((r) => r.relationship === 'BUYER')
          .map((r) => r.channel + '（' + r.targets.join('、') + '）')
          .join('；')
          .slice(0, 650)
      : '',
    ...playbooks.slice(0, 3).map(
      (pb) =>
        `【${pb.countryName}(${pb.countryCode})打法】${pb.entryStrategy.slice(0, 120)}${
          pb.complianceGates.length
            ? `｜准入：${pb.complianceGates
                .slice(0, 3)
                .map((g) => `${g.standard}(${g.status})`)
                .join('、')}`
            : ''
        }`,
    ),
    marketMemory.length ? `【企业市场经营记忆】${marketMemory.slice(0, 4).join('；')}` : '',
    assessment ? `【外贸评估合规与市场导向】${formatAssessmentDirectivesCompact(assessment)}` : '',
  ].filter(Boolean);

  return {
    aiDirectivesText: lines.join('\n').slice(0, 1400),
    hsCodes,
    cpvCodes,
    localKeywords,
    negativeKeywords,
    excludedBuyerTypes,
    targetBuyerRoles,
    playbooks,
    productSpec,
  };
}

export type OutreachReplyAiContext = {
  buyerBrief: BuyerAiBrief;
  marketPlaybook: MarketAiPlaybook | null;
  productSpec: ProductAiSpec | null;
  companyProfile: CompanyAiProfile | null;
  assessmentDirectives: AssessmentAiDirectives | null;
  companyMemoryText: string;
  /** 仅当人工/LLM 明确设定了单客或分国语种时才提供，避免破坏既有国家默认映射逻辑。 */
  overrideLanguage?: string;
  /** 仅当人工/LLM 明确设定了单客或分国通道优先级时才提供。 */
  overrideChannelOrder?: MarketChannel[];
  /** 评估合规红线或单客 VIP 保护要求强制走人工批示，禁止全自动直发。 */
  forceApprovalMode: boolean;
  forceApprovalReason?: string;
  /** 单客设为 MANUAL_ONLY 或 DISQUALIFIED 时跳过自动开发序列。 */
  blockAutoOutreach: boolean;
  /** 供 prefillQuoteFromRfq 使用的报价条款覆盖。 */
  quoteOverrides: {
    term?: string;
    currency?: string;
    marginPct?: string;
    paymentTerms?: string;
    note?: string;
  };
  /** 挂载进 modelGateway profile.profile.aiExecutionDirectives 的紧凑结构化指令。 */
  directivesPayload: Record<string, unknown>;
};

/** 供 outreach_generate / outreach_batch / conversation_reply / followup_refresh / autopilot / quotation 统一消费。 */
export async function buildOutreachReplyAiContext(
  repo: Repository,
  principal: Principal,
  companyId: string,
  customerId: string,
  requestedProduct?: string,
): Promise<OutreachReplyAiContext> {
  const [buyerBrief, specRes, companyProfRes, memory, assessmentDirectives, buyerIntel] = await Promise.all([
    getBuyerAiBrief(repo, principal, companyId, customerId),
    listProductAiSpecs(repo, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
    getCompanyAiProfile(repo, principal, companyId).catch(() => null),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
    getAssessmentAiDirectives(repo, principal, companyId).catch(() => null),
    getBuyerIntelligence(repo, principal, companyId, customerId).catch(() => null),
  ]);

  const targetProduct = requestedProduct || buyerBrief.linkedProducts[0];
  const productSpec =
    (targetProduct ? specRes.specs.find((s) => s.productKey === normalizedFactText(targetProduct)) : undefined) ??
    (!targetProduct && specRes.specs.length === 1 ? specRes.specs[0]! : null);
  const marketPlaybook = await findMarketPlaybook(repo, principal, companyId, buyerBrief.countryCode, targetProduct).catch(() => null);

  const overrideLanguage = buyerBrief.userEditedFields.includes('preferredLanguage')
    ? buyerBrief.preferredLanguage
    : marketPlaybook && (marketPlaybook.userEditedFields.includes('outreachLanguage') || marketPlaybook.mode === 'llm')
      ? marketPlaybook.outreachLanguage
      : undefined;

  const overrideChannelOrder = buyerBrief.userEditedFields.includes('preferredChannel')
    ? ([buyerBrief.preferredChannel, ...(marketPlaybook?.channelOrder ?? ['EMAIL', 'LINKEDIN', 'WHATSAPP', 'FACEBOOK'])].filter(
        (v, i, a) => a.indexOf(v) === i,
      ) as MarketChannel[])
    : marketPlaybook && (marketPlaybook.userEditedFields.includes('channelOrder') || marketPlaybook.mode === 'llm')
      ? marketPlaybook.channelOrder
      : undefined;

  const forceApprovalReasons: string[] = [];
  if (assessmentDirectives?.complianceGate.enforceApprovalMode) {
    forceApprovalReasons.push(`外贸评估合规红线：${assessmentDirectives.complianceGate.note}`);
  }
  if (buyerBrief.autonomyTier === 'APPROVAL_REQUIRED') {
    forceApprovalReasons.push('单客档案已设为「强制人工批示再发（VIP 保护）」');
  }
  if (buyerIntel?.entity.entityStatus === 'INACTIVE') {
    forceApprovalReasons.push('权威法人库检出该客户状态异常/注销，已强制转人工复核');
  }
  if (buyerIntel?.domainHealth && buyerIntel.domainHealth.mxHosts.length === 0) {
    forceApprovalReasons.push(`域名 ${buyerIntel.domainHealth.domain} 当前无有效 MX 邮局记录，已禁止全自动直发`);
  }

  const blockAutoOutreach = buyerBrief.autonomyTier === 'MANUAL_ONLY' || buyerBrief.fitVerdict === 'DISQUALIFIED';

  const po = buyerBrief.pricingOverride;
  const cg = marketPlaybook?.commercialGuardrails;
  const quoteOverrides = {
    ...(po.incoterm || cg?.defaultIncoterm ? { term: po.incoterm || cg?.defaultIncoterm } : {}),
    ...(po.currency || cg?.defaultCurrency ? { currency: po.currency || cg?.defaultCurrency } : {}),
    ...(po.targetMarginPct ? { marginPct: po.targetMarginPct } : {}),
    ...(po.paymentTerms ? { paymentTerms: po.paymentTerms } : {}),
    ...(po.specialNote || cg?.certDisclaimer ? { note: [po.specialNote, cg?.certDisclaimer].filter(Boolean).join('；') } : {}),
  };

  const companyMemoryText = formatCompanyMemoryForPrompt(memory);
  const verifiedTechSpecs = (productSpec?.dynamicSpecs ?? [])
    .filter(
      (d) => d.verifiable && !d.aiUsage.includes('INTERNAL_ONLY') && (d.aiUsage.includes('TECH_REPLY') || d.aiUsage.includes('QUOTATION')),
    )
    .slice(0, 8)
    .map((d) => `${d.label}: ${d.value}${d.sourceTitle ? ` (${d.sourceTitle})` : ''}`);

  const allRedlines = uniqueStrings(
    [
      ...buyerBrief.riskRedlines,
      ...(productSpec?.proofAndRedlines.redlines ?? []),
      ...(marketPlaybook?.forbiddenClaims ?? []),
      ...(companyProfRes?.contract.forbiddenClaims ?? []),
      ...(assessmentDirectives?.complianceGate.redlineActive ? [assessmentDirectives.complianceGate.note] : []),
    ],
    12,
  );

  const directivesPayload: Record<string, unknown> = {
    buyerAiBrief: formatBuyerAiBriefCompact(buyerBrief),
    ...(productSpec
      ? {
          productAiSpec: {
            productName: productSpec.productName,
            aiDefinition: productSpec.aiDefinition.slice(0, 220),
            verifiableSpecs: verifiedTechSpecs,
            verifiedProofs: productSpec.proofAndRedlines.verifiedProofs.slice(0, 5),
            commercialBoundary: {
              moq: productSpec.commercialBoundary.moqSummary,
              leadTime: productSpec.commercialBoundary.leadTimeSummary,
              deliveryOrPackaging: productSpec.commercialBoundary.deliveryOrPackaging,
            },
          },
        }
      : {}),
    ...(marketPlaybook
      ? {
          marketPlaybook: {
            country: `${marketPlaybook.countryName}(${marketPlaybook.countryCode})`,
            entryStrategy: marketPlaybook.entryStrategy,
            complianceGates: marketPlaybook.complianceGates.slice(0, 5),
            commercialGuardrails: marketPlaybook.commercialGuardrails,
          },
        }
      : {}),
    ...(companyProfRes ? { companyAiContract: formatCompanyAiProfileCompact(companyProfRes.contract) } : {}),
    ...(companyMemoryText ? { companyLongTermMemory: companyMemoryText } : {}),
    ...(assessmentDirectives ? { assessmentGuardrails: formatAssessmentDirectivesCompact(assessmentDirectives) } : {}),
    ...(buyerIntel && buyerIntel.lastRefreshedAt
      ? {
          authoritativeBuyerIntelligence: {
            authorityScore: buyerIntel.authorityScore,
            highestTier: buyerIntel.highestTier,
            lastRefreshedAt: buyerIntel.lastRefreshedAt.slice(0, 10),
            entityStatus: buyerIntel.entity.entityStatus,
            ...(buyerIntel.entity.lei ? { lei: buyerIntel.entity.lei } : {}),
            ...(buyerIntel.entity.ultimateParent ? { groupParent: buyerIntel.entity.ultimateParent } : {}),
            ...(buyerIntel.entity.industryClassification ? { industry: buyerIntel.entity.industryClassification } : {}),
            ...(buyerIntel.domainHealth?.mailProvider ? { mailProvider: buyerIntel.domainHealth.mailProvider } : {}),
            ...(buyerIntel.supplierPortals.length
              ? { supplierPortals: buyerIntel.supplierPortals.slice(0, 3).map((s) => `${s.label} (${s.url})`) }
              : {}),
            ...(buyerIntel.procurementSignals.length
              ? {
                  recentTenders: buyerIntel.procurementSignals.slice(0, 3).map((t) => `[${t.publishedAt} ${t.provider}] ${t.title}`),
                }
              : {}),
            ...(buyerIntel.recentNews.length
              ? { recentNews: buyerIntel.recentNews.slice(0, 3).map((n) => `[${n.publishedAt ?? ''} ${n.publisher}] ${n.title}`) }
              : {}),
            ...(buyerIntel.riskAlerts.length ? { riskAlerts: buyerIntel.riskAlerts.slice(0, 3) } : {}),
          },
        }
      : {}),
    strictRedlinesMustObey: allRedlines,
    ...(buyerBrief.humanReviewNotes ? { humanInstructionsMustObey: buyerBrief.humanReviewNotes } : {}),
  };

  return {
    buyerBrief,
    marketPlaybook,
    productSpec,
    companyProfile: companyProfRes?.contract ?? null,
    assessmentDirectives,
    companyMemoryText,
    ...(overrideLanguage ? { overrideLanguage } : {}),
    ...(overrideChannelOrder ? { overrideChannelOrder } : {}),
    forceApprovalMode: forceApprovalReasons.length > 0,
    ...(forceApprovalReasons.length ? { forceApprovalReason: forceApprovalReasons.join('；') } : {}),
    blockAutoOutreach,
    quoteOverrides,
    directivesPayload,
  };
}

/** 将结构化 AI 执行指令无侵入地附加到 businessProfile(profile, claims) 上。 */
export function attachAiDirectivesToProfile(
  baseProfile: ProfileVersion,
  directivesPayload: Record<string, unknown>,
  extra?: Record<string, unknown>,
): ProfileVersion {
  return {
    ...baseProfile,
    profile: {
      ...baseProfile.profile,
      aiExecutionDirectives: directivesPayload,
      ...(extra ?? {}),
    },
  };
}

/** 供企业级内容生成（content_generate）与闭环复盘（review_generate）统一消费的全套企业 AI 指令包。 */
export async function buildCompanyAiExecutionContext(
  repo: Repository,
  principal: Principal,
  companyId: string,
  options?: { productName?: string; countryCode?: string },
): Promise<Record<string, unknown>> {
  const [specRes, playbookRes, companyProfRes, memory, assessment] = await Promise.all([
    listProductAiSpecs(repo, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
    listMarketAiPlaybooks(repo, principal, companyId).catch(() => ({ playbooks: [], activeTargets: [] })),
    getCompanyAiProfile(repo, principal, companyId).catch(() => null),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
    getAssessmentAiDirectives(repo, principal, companyId).catch(() => null),
  ]);

  const normProd = options?.productName ? normalizedFactText(options.productName) : '';
  const specs = normProd ? specRes.specs.filter((s) => s.productKey === normProd) : specRes.specs.slice(0, 3);
  const cc = options?.countryCode?.trim().toUpperCase();
  const playbooks = cc
    ? playbookRes.playbooks.filter((p) => p.countryCode === cc)
    : playbookRes.playbooks.filter((p) => p.targetState === 'ACTIVE').slice(0, 3);

  const allRedlines = uniqueStrings(
    [
      ...specs.flatMap((s) => s.proofAndRedlines.redlines),
      ...playbooks.flatMap((p) => p.forbiddenClaims),
      ...(companyProfRes?.contract.forbiddenClaims ?? []),
      ...(assessment?.complianceGate.redlineActive ? [assessment.complianceGate.note] : []),
    ],
    14,
  );

  return {
    ...(companyProfRes ? { companyAiContract: formatCompanyAiProfileCompact(companyProfRes.contract) } : {}),
    productAiSpecs: specs.map((s) => ({
      productName: s.productName,
      aiDefinition: s.aiDefinition.slice(0, 180),
      verifiableSpecs: s.dynamicSpecs
        .filter((d) => d.verifiable && !d.aiUsage.includes('INTERNAL_ONLY'))
        .slice(0, 6)
        .map((d) => `${d.label}: ${d.value}`),
      verifiedProofs: s.proofAndRedlines.verifiedProofs.slice(0, 4),
    })),
    marketPlaybooks: playbooks.map((p) => ({
      country: `${p.countryName}(${p.countryCode})`,
      entryStrategy: p.entryStrategy,
      outreachLanguage: p.outreachLanguage,
      complianceGates: p.complianceGates.slice(0, 4),
    })),
    ...(memory.items.length ? { companyLongTermMemory: formatCompanyMemoryForPrompt(memory) } : {}),
    ...(assessment ? { assessmentGuardrails: formatAssessmentDirectivesCompact(assessment) } : {}),
    strictRedlinesMustObey: allRedlines,
  };
}
