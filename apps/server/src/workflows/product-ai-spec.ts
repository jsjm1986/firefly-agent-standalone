/**
 * 企业专属「给 AI 用的产品作业说明书」（PRODUCT_AI_SPEC）编译、管理与喂模引擎。
 *
 * 设计原则：
 * 1. 跨行业双层结构：固定 AI 下游行动骨架（定位 / 检索防偏词包 / 买方 ICP 与剔除 / 商业边界 / 核准背书与红线）
 *    + 动态行业规格槽（零硬编码字段，按企业真实资料自动长出）；
 * 2. 事实接地：只从已核准事实、企业资料原文、价目表、公开检索词与企业长期记忆提取，绝不编造认证/参数；
 * 3. 锁改保护：用户手工编辑过的区块（userEditedFields）与锁定参数（locked）在重新编译时自动保留。
 */
import { randomUUID } from 'node:crypto';
import {
  AI_SPEC_USAGES,
  AI_SPEC_USAGE_LABELS,
  AppError,
  PRODUCT_OFFERING_MODES,
  PRODUCT_OFFERING_MODE_LABELS,
  type AiSpecUsage,
  type PriceCatalogItem,
  type Principal,
  type ProductAiSpec,
  type ProductAiSpecPatch,
  type ProductDynamicSpec,
  type ProductOfferingMode,
} from '@firefly/shared';
import { FakeChatProvider, type ChatProvider } from '@firefly/harness';
import type { Claim, Repository } from '../db/types.js';
import { normalizedFactText } from '../db/profile-facts.js';
import { enterpriseBrief, enterpriseSource } from './enterprise-brief.js';
import { factsForProduct, hasFactSource, useFactsForProduct } from './profile-readiness.js';
import { researchState } from './business-state.js';
import { getPriceCatalog } from './autopilot.js';
import { getCompanyMemory } from './company-memory.js';
import { PUBLIC_SEARCH_TERM } from './procurement-evidence.js';

export const PRODUCT_AI_SPEC_KIND = 'PRODUCT_AI_SPEC';

export type ProductSpecDeps = {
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

function inferOfferingMode(productName: string, industry: string, corpus: string): ProductOfferingMode {
  const s = `${productName} ${industry} ${corpus}`.toLowerCase();
  if (/saas|软件|平台|api|云服务|咨询|开发服务|运维服务|技术服务|外包服务|培训|solution service/.test(s)) {
    return 'SOFTWARE_SERVICE';
  }
  if (/工程总包|epc成套|成套设备|整线|产线集成|系统集成|交钥匙|turnkey/.test(s)) {
    return 'ENGINEERING_PROJECT';
  }
  if (/来图加工|来样定制|代工|oem|odm|cnc加工|模具定制|注塑加工|贴牌/.test(s)) {
    return 'CUSTOM_OEM';
  }
  if (/服装|服饰|鞋帽|箱包|食品|饮料|美妆|护肤|日化|家具|玩具|母婴|消费品|零售/.test(s)) {
    return 'CONSUMER_GOODS';
  }
  return 'STANDARD_GOODS';
}

function extractHsCodes(text: string): string[] {
  const matches = text.match(/(?:HS|税号|编码)[^0-9]{0,8}(\d{4,10}(?:\.\d{2})?)/gi) ?? [];
  const out: string[] = [];
  for (const m of matches) {
    const digits = m.replace(/[^0-9]/g, '');
    if (digits.length >= 6 && digits.length <= 10) out.push(digits);
  }
  return uniqueStrings(out, 6);
}

function findMatchingCatalogItem(catalog: PriceCatalogItem[], productName: string): PriceCatalogItem | undefined {
  const normTarget = normalizedFactText(productName);
  return catalog.find((item) => {
    const normItem = normalizedFactText(item.productName);
    return normItem === normTarget || normItem.includes(normTarget) || normTarget.includes(normItem);
  });
}

function computeReadiness(spec: Omit<ProductAiSpec, 'readiness' | 'aiPromptPreview'>): ProductAiSpec['readiness'] {
  const isService = spec.offeringMode === 'SOFTWARE_SERVICE';
  const canMarketSearch = Boolean(
    spec.aiDefinition.trim().length >= 8 &&
      (spec.searchPack.englishNames.length > 0 ||
        spec.searchPack.positiveKeywords.length > 0 ||
        (!isService && spec.searchPack.hsCodes.length > 0)),
  );
  const canBuyerMatch = spec.buyerIcp.applications.length > 0 && spec.buyerIcp.targetBuyerRoles.length > 0;
  const canTechReply = spec.dynamicSpecs.length >= 2 || spec.proofAndRedlines.verifiedProofs.length >= 1;
  const hasQuoteInfo = isService
    ? Boolean(spec.commercialBoundary.pricingModel && !spec.commercialBoundary.pricingModel.includes('待补'))
    : Boolean(spec.commercialBoundary.floorPriceSummary && !spec.commercialBoundary.floorPriceSummary.includes('尚未录入'));
  const hasGuardrails = spec.searchPack.negativeKeywords.length > 0 || spec.proofAndRedlines.redlines.length > 0;

  let score = 0;
  if (canMarketSearch) score += 25;
  if (canBuyerMatch) score += 25;
  if (canTechReply) score += 20;
  if (hasQuoteInfo) score += 15;
  if (hasGuardrails) score += 15;

  const missingItems: string[] = [];
  if (!canMarketSearch) {
    missingItems.push(isService ? '缺少英文/行业正向检索词，AI 搜市场易偏题' : '缺少英文标准名、检索词或 HS 税号，AI 搜市场易偏题');
  }
  if (!canBuyerMatch) {
    missingItems.push('缺少明确应用场景或目标买方角色，AI 筛买家易误判');
  }
  if (!canTechReply) {
    missingItems.push('行业关键规格参数偏少（建议 ≥ 2 项），AI 回复技术询盘依据不足');
  }
  if (!hasQuoteInfo) {
    missingItems.push(isService ? '缺少计价口径或交付范围，AI 无法试算报价' : '尚未录入出厂底价与 MOQ，AI 无法自动试算报价');
  }
  if (!hasGuardrails) {
    missingItems.push('建议补充负向排除词（防搜偏）或对外禁说红线（防胡承诺）');
  }

  return {
    score,
    canMarketSearch,
    canBuyerMatch,
    canTechReply,
    canAutoQuote: hasQuoteInfo,
    missingItems,
  };
}

/** 将单份产品说明书渲染为「所见即 AI 所读」的紧凑结构化文本。 */
export function formatSingleProductSpecForAi(spec: ProductAiSpec): string {
  const isService = spec.offeringMode === 'SOFTWARE_SERVICE';
  const lines: string[] = [
    `# 产品 AI 作业说明书：${spec.productName}`,
    `- 业务形态：${PRODUCT_OFFERING_MODE_LABELS[spec.offeringMode]}｜细分行业：${spec.industryLabel || '未标注'}`,
    `- AI 定义：${spec.aiDefinition || '待补充'}`,
    `- AI 就绪度：${spec.readiness.score}/100（搜市场:${spec.readiness.canMarketSearch ? '就绪' : '待补'} / 筛买家:${spec.readiness.canBuyerMatch ? '就绪' : '待补'} / 回询盘:${spec.readiness.canTechReply ? '就绪' : '待补'} / 算报价:${spec.readiness.canAutoQuote ? '就绪' : '待补'}）`,
    '',
    '## 1. AI 检索与防偏词包',
    `- 英文标准名：${spec.searchPack.englishNames.join('、') || '待补'}`,
    ...(spec.searchPack.localAliases.length ? [`- 行业/当地别名：${spec.searchPack.localAliases.join('、')}`] : []),
    ...(!isService ? [`- HS 税号：${spec.searchPack.hsCodes.join('、') || '待补'}`] : []),
    ...(spec.searchPack.cpvCodes.length ? [`- CPV 采购编码：${spec.searchPack.cpvCodes.join('、')}`] : []),
    `- 正向检索词：${spec.searchPack.positiveKeywords.join('、') || '待补'}`,
    `- 负向排除词（严禁混入）：${spec.searchPack.negativeKeywords.join('、') || '暂无'}`,
    '',
    '## 2. 目标买家与剔除规则',
    `- 应用场景：${spec.buyerIcp.applications.join('；') || '待补'}`,
    `- 目标买方角色：${spec.buyerIcp.targetBuyerRoles.join('、') || '待补'}`,
    ...(spec.buyerIcp.buyingSignals.length ? [`- 高意向采购信号：${spec.buyerIcp.buyingSignals.join('、')}`] : []),
    `- 直接剔除的无效买家：${spec.buyerIcp.disqualifiers.join('；') || '暂无'}`,
    '',
    '## 3. 商业与交付边界',
    `- 报价口径：${spec.commercialBoundary.pricingModel || '待补'}`,
    `- 底价参考：${spec.commercialBoundary.floorPriceSummary || '尚未录入'}`,
    `- 起订门槛：${spec.commercialBoundary.moqSummary || '待补'}｜交期：${spec.commercialBoundary.leadTimeSummary || '待补'}`,
    ...(spec.commercialBoundary.deliveryOrPackaging ? [`- 包装/交付：${spec.commercialBoundary.deliveryOrPackaging}`] : []),
    '',
    '## 4. 行业专属关键参数（动态提取）',
    ...(spec.dynamicSpecs.length
      ? spec.dynamicSpecs.map(
          (item) =>
            `- [${item.group}] ${item.label}：${item.value}（用途：${item.aiUsage.map((u) => AI_SPEC_USAGE_LABELS[u]).join('/')}；${item.verifiable ? '有原文可引用' : '仅内部参考'}${item.sourceTitle ? `；来源：${item.sourceTitle}` : ''}）`,
        )
      : ['- 暂无结构化行业参数，请点击「AI 深度编译」或手动补充']),
    '',
    '## 5. 核准背书与对外禁说红线',
    ...(spec.proofAndRedlines.verifiedProofs.length
      ? spec.proofAndRedlines.verifiedProofs.map(
          (p) => `- [可对外引用] ${p.label}：${p.detail}${p.sourceTitle ? `（出处：${p.sourceTitle}）` : ''}`,
        )
      : ['- [可对外引用] 暂无已核准的认证/案例背书']),
    ...(spec.proofAndRedlines.redlines.length
      ? spec.proofAndRedlines.redlines.map((r) => `- [禁说红线] ${r}`)
      : ['- [禁说红线] 未经企业资料核准的认证、产能或账期严禁对外承诺']),
  ];
  return lines.join('\n');
}

/** 渲染为注入 System Prompt 的高压缩产品摘要（严格控长 <= 1000 字，覆盖最多 6 条主营产品）。 */
export function formatProductSpecsForAiPrompt(specs: ProductAiSpec[]): string {
  if (!specs.length) return '';
  const lines: string[] = [];
  let chars = 0;
  const maxChars = 1000;
  for (const spec of specs.slice(0, 6)) {
    const keyParams = spec.dynamicSpecs
      .filter((d) => !d.aiUsage.includes('INTERNAL_ONLY'))
      .slice(0, 4)
      .map((d) => `${d.label}=${d.value}`)
      .join('；');
    const block = [
      `【${spec.productName}】（${PRODUCT_OFFERING_MODE_LABELS[spec.offeringMode]} · ${spec.industryLabel || '通用'}）`,
      `- 定位：${spec.aiDefinition.slice(0, 110)}`,
      ...(spec.searchPack.englishNames.length || spec.searchPack.hsCodes.length
        ? [
            `- 检索词：${[...spec.searchPack.englishNames.slice(0, 2), ...spec.searchPack.hsCodes.slice(0, 1).map((h) => `HS ${h}`)].join(' / ')}${spec.searchPack.negativeKeywords.length ? `｜排除词：${spec.searchPack.negativeKeywords.slice(0, 4).join('、')}` : ''}`,
          ]
        : []),
      ...(spec.buyerIcp.targetBuyerRoles.length
        ? [
            `- 目标买方：${spec.buyerIcp.targetBuyerRoles.slice(0, 3).join('、')}${spec.buyerIcp.disqualifiers.length ? `｜排除：${spec.buyerIcp.disqualifiers.slice(0, 2).join('、')}` : ''}`,
          ]
        : []),
      ...(keyParams ? [`- 关键规格：${keyParams}`] : []),
      ...(spec.proofAndRedlines.redlines.length ? [`- 禁说红线：${spec.proofAndRedlines.redlines.slice(0, 2).join('；')}`] : []),
    ].join('\n');
    if (chars + block.length + 2 > maxChars) break;
    lines.push(block);
    chars += block.length + 2;
  }
  return lines.join('\n');
}

function finalizeSpec(raw: Omit<ProductAiSpec, 'readiness' | 'aiPromptPreview'>): ProductAiSpec {
  const readiness = computeReadiness(raw);
  const full: ProductAiSpec = { ...raw, readiness };
  return { ...full, aiPromptPreview: formatSingleProductSpecForAi(full) };
}

function parseStoredSpec(data: Record<string, unknown> | undefined): ProductAiSpec | null {
  if (!data || typeof data['productName'] !== 'string' || !data['productName'].trim()) return null;
  const rawMode = data['offeringMode'];
  const offeringMode: ProductOfferingMode =
    typeof rawMode === 'string' && (PRODUCT_OFFERING_MODES as readonly string[]).includes(rawMode)
      ? (rawMode as ProductOfferingMode)
      : 'STANDARD_GOODS';

  const sp = (data['searchPack'] ?? {}) as Record<string, unknown>;
  const icp = (data['buyerIcp'] ?? {}) as Record<string, unknown>;
  const cb = (data['commercialBoundary'] ?? {}) as Record<string, unknown>;
  const pr = (data['proofAndRedlines'] ?? {}) as Record<string, unknown>;
  const cf = (data['compiledFrom'] ?? {}) as Record<string, unknown>;

  const strArr = (v: unknown) => (Array.isArray(v) ? uniqueStrings(v.filter((x): x is string => typeof x === 'string')) : []);

  const dynamicSpecs: ProductDynamicSpec[] = Array.isArray(data['dynamicSpecs'])
    ? data['dynamicSpecs']
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => {
          const rawUsageList = Array.isArray(item['aiUsage'])
            ? item['aiUsage']
            : typeof item['aiUsage'] === 'string'
              ? item['aiUsage'].split(/[\s,;/|]+/)
              : [];
          const usages = [
            ...new Set(
              rawUsageList
                .map((u) => (typeof u === 'string' ? u.trim().toUpperCase() : ''))
                .filter((u): u is AiSpecUsage => (AI_SPEC_USAGES as readonly string[]).includes(u)),
            ),
          ];
          const isInternal = usages.includes('INTERNAL_ONLY');
          return {
            id: typeof item['id'] === 'string' && item['id'] ? item['id'] : randomUUID(),
            group: typeof item['group'] === 'string' && item['group'].trim() ? item['group'].trim() : '核心规格',
            label: typeof item['label'] === 'string' ? item['label'].trim() : '',
            value: typeof item['value'] === 'string' ? item['value'].trim() : '',
            aiUsage: usages.length ? usages : (['TECH_REPLY'] as AiSpecUsage[]),
            verifiable: isInternal ? false : item['verifiable'] !== false,
            ...(typeof item['sourceTitle'] === 'string' && item['sourceTitle'].trim() ? { sourceTitle: item['sourceTitle'].trim() } : {}),
            ...(item['locked'] === true ? { locked: true } : {}),
          };
        })
        .filter((d) => d.label && d.value)
    : [];

  const verifiedProofs = Array.isArray(pr['verifiedProofs'])
    ? pr['verifiedProofs']
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          label: typeof item['label'] === 'string' ? item['label'].trim() : '',
          detail: typeof item['detail'] === 'string' ? item['detail'].trim() : '',
          ...(typeof item['sourceTitle'] === 'string' && item['sourceTitle'].trim() ? { sourceTitle: item['sourceTitle'].trim() } : {}),
        }))
        .filter((p) => p.label && p.detail)
    : [];

  const productName = String(data['productName']).trim();
  const base: Omit<ProductAiSpec, 'readiness' | 'aiPromptPreview'> = {
    productKey: typeof data['productKey'] === 'string' && data['productKey'] ? data['productKey'] : normalizedFactText(productName),
    productName,
    offeringMode,
    industryLabel: typeof data['industryLabel'] === 'string' ? data['industryLabel'].trim() : '',
    aiDefinition: typeof data['aiDefinition'] === 'string' ? data['aiDefinition'].trim() : '',
    searchPack: {
      englishNames: strArr(sp['englishNames']),
      localAliases: strArr(sp['localAliases']),
      hsCodes: strArr(sp['hsCodes']),
      cpvCodes: strArr(sp['cpvCodes']),
      positiveKeywords: strArr(sp['positiveKeywords']),
      negativeKeywords: strArr(sp['negativeKeywords']),
    },
    buyerIcp: {
      applications: strArr(icp['applications']),
      targetBuyerRoles: strArr(icp['targetBuyerRoles']),
      buyingSignals: strArr(icp['buyingSignals']),
      disqualifiers: strArr(icp['disqualifiers']),
    },
    commercialBoundary: {
      pricingModel: typeof cb['pricingModel'] === 'string' ? cb['pricingModel'].trim() : '',
      floorPriceSummary: typeof cb['floorPriceSummary'] === 'string' ? cb['floorPriceSummary'].trim() : '',
      moqSummary: typeof cb['moqSummary'] === 'string' ? cb['moqSummary'].trim() : '',
      leadTimeSummary: typeof cb['leadTimeSummary'] === 'string' ? cb['leadTimeSummary'].trim() : '',
      deliveryOrPackaging: typeof cb['deliveryOrPackaging'] === 'string' ? cb['deliveryOrPackaging'].trim() : '',
    },
    proofAndRedlines: {
      verifiedProofs,
      redlines: strArr(pr['redlines']),
    },
    dynamicSpecs,
    version: typeof data['version'] === 'number' && Number.isFinite(data['version']) ? data['version'] : 1,
    compiledFrom: {
      sourceCount: typeof cf['sourceCount'] === 'number' ? cf['sourceCount'] : 0,
      factCount: typeof cf['factCount'] === 'number' ? cf['factCount'] : 0,
      compiledAt: typeof cf['compiledAt'] === 'string' ? cf['compiledAt'] : new Date().toISOString(),
      mode: cf['mode'] === 'llm' ? 'llm' : 'deterministic',
    },
    userEditedFields: strArr(data['userEditedFields']),
  };
  return finalizeSpec(base);
}

/** 基于真实企业资料、核准断言、价目表与长期记忆合成确定性基线说明书（零幻觉，毫秒级）。 */
function buildDeterministicSpec(args: {
  productName: string;
  companyIndustry: string;
  claims: Claim[];
  useClaims: Claim[];
  sourceTitleMap: Map<string, string>;
  catalogItem?: PriceCatalogItem;
  authorizedTerms: string[];
  memoryRedlines: string[];
  memoryBuyerHints: string[];
  profileBuyerSegments: string[];
  profileBoundaries: string[];
  sourceCount: number;
  prior?: ProductAiSpec | null;
}): Omit<ProductAiSpec, 'readiness' | 'aiPromptPreview'> {
  const { productName, companyIndustry, claims, useClaims, sourceTitleMap, catalogItem } = args;
  const corpus = [productName, companyIndustry, ...claims.map((c) => c.claimText)].join(' ');
  const offeringMode = inferOfferingMode(productName, companyIndustry, corpus);

  const nonSensitive = claims.filter((c) => !c.sensitive);
  const sensitiveClaims = claims.filter((c) => c.sensitive);
  const applications = uniqueStrings(
    useClaims.filter((c) => !c.sensitive).map((c) => c.claimText.slice(0, 140)),
    8,
  );

  const hsCodes = uniqueStrings([...(catalogItem?.hsCode ? [catalogItem.hsCode] : []), ...extractHsCodes(corpus)], 6);

  const englishNames = uniqueStrings(
    claims
      .map((c) => c.claimText)
      .flatMap((t) => t.match(/[A-Za-z][A-Za-z0-9\-\s/]{3,48}/g) ?? [])
      .map((s) => s.trim())
      .filter((s) => s.length >= 4 && !/^(?:USD|FOB|CIF|EXW|MOQ|ISO|IEC|HS)$/i.test(s)),
    6,
  );

  const positiveKeywords = uniqueStrings([productName, ...args.authorizedTerms, ...englishNames.slice(0, 3)], 12);

  const dynamicSpecs: ProductDynamicSpec[] = [];
  const categoryGroupMap: Record<string, { group: string; usage: AiSpecUsage[] }> = {
    SPEC: { group: '核心技术规格', usage: ['TECH_REPLY', 'BUYER_MATCH'] },
    PRODUCT: { group: '产品形态与型号', usage: ['MARKET_SEARCH', 'TECH_REPLY'] },
    APPLICATION: { group: '应用与工况', usage: ['BUYER_MATCH', 'MARKET_SEARCH'] },
    CAPACITY: { group: '产能与交付能力', usage: ['QUOTATION', 'TECH_REPLY'] },
    CERTIFICATION: { group: '认证与标准', usage: ['TECH_REPLY', 'BUYER_MATCH'] },
    MANUFACTURING: { group: '工艺与制造', usage: ['TECH_REPLY'] },
  };

  for (const claim of nonSensitive.slice(0, 14)) {
    if (normalizedFactText(claim.claimText) === normalizedFactText(productName)) continue;
    const mapped = categoryGroupMap[claim.category] ?? { group: '行业特征', usage: ['TECH_REPLY'] as AiSpecUsage[] };
    const colonIdx = claim.claimText.search(/[：:]/);
    let label = mapped.group;
    let value = claim.claimText;
    if (colonIdx > 0 && colonIdx <= 18) {
      label = claim.claimText.slice(0, colonIdx).trim();
      value = claim.claimText.slice(colonIdx + 1).trim() || claim.claimText;
    } else {
      label = `${mapped.group} #${dynamicSpecs.length + 1}`;
    }
    const sourceTitle = claim.evidenceSourceId ? sourceTitleMap.get(claim.evidenceSourceId) : undefined;
    dynamicSpecs.push({
      id: `claim-${claim.id.slice(0, 12)}`,
      group: mapped.group,
      label: label.slice(0, 48),
      value: value.slice(0, 220),
      aiUsage: mapped.usage,
      verifiable: hasFactSource(claim) && claim.status === 'APPROVED',
      ...(sourceTitle ? { sourceTitle } : {}),
    });
  }

  for (const claim of sensitiveClaims.slice(0, 3)) {
    dynamicSpecs.push({
      id: `sens-${claim.id.slice(0, 12)}`,
      group: '内部保密参数',
      label: '内部参考',
      value: claim.claimText.slice(0, 180),
      aiUsage: ['INTERNAL_ONLY'],
      verifiable: false,
    });
  }

  const verifiedProofs = nonSensitive
    .filter((c) => ['CERTIFICATION', 'CASE', 'EXPORT_HISTORY', 'CAPACITY'].includes(c.category) && hasFactSource(c))
    .slice(0, 8)
    .map((c) => ({
      label: { CERTIFICATION: '认证与标准', CASE: '业绩案例', EXPORT_HISTORY: '出口实绩', CAPACITY: '产能供给' }[c.category] ?? '核准背书',
      detail: c.claimText.slice(0, 200),
      ...(c.evidenceSourceId && sourceTitleMap.get(c.evidenceSourceId) ? { sourceTitle: sourceTitleMap.get(c.evidenceSourceId) } : {}),
    }));

  const redlines = uniqueStrings(
    [
      ...args.memoryRedlines,
      ...args.profileBoundaries,
      ...sensitiveClaims.map((c) => `内部敏感信息禁止对外披露：${c.claimText.slice(0, 60)}`),
    ],
    12,
  );

  const floorPriceSummary = catalogItem
    ? `${catalogItem.currency} ${catalogItem.exwUnitPrice}/${catalogItem.unit}（出厂底价，目标毛利 ${catalogItem.defaultMarginPct}%）`
    : '尚未录入基础出厂底价（录入后可自动试算报价）';
  const moqSummary = catalogItem ? `${catalogItem.moq} ${catalogItem.unit}` : '待补充起订门槛';
  const leadTimeSummary = catalogItem ? catalogItem.leadTime : '待补充交期';
  const deliveryOrPackaging = catalogItem
    ? [
        catalogItem.unitsPerPackage ? `包装 ${catalogItem.unitsPerPackage} ${catalogItem.unit}/件` : '',
        catalogItem.packageGrossKg ? `单件毛重 ${catalogItem.packageGrossKg}kg` : '',
        catalogItem.packageCbm ? `体积 ${catalogItem.packageCbm}m³` : '',
        catalogItem.paymentTerms ? `付款 ${catalogItem.paymentTerms}` : '',
      ]
        .filter(Boolean)
        .join('｜')
    : '';

  const aiDefinition = applications.length
    ? `${productName}，属于${companyIndustry || PRODUCT_OFFERING_MODE_LABELS[offeringMode]}领域，主要用于${applications[0]!.slice(0, 120)}。`
    : `${productName}，属于${companyIndustry || PRODUCT_OFFERING_MODE_LABELS[offeringMode]}领域（建议补充应用场景与典型买方角色以提升 AI 找客精度）。`;

  return {
    productKey: normalizedFactText(productName),
    productName,
    offeringMode,
    industryLabel: companyIndustry || PRODUCT_OFFERING_MODE_LABELS[offeringMode],
    aiDefinition,
    searchPack: {
      englishNames,
      localAliases: [],
      hsCodes,
      cpvCodes: [],
      positiveKeywords,
      negativeKeywords: [],
    },
    buyerIcp: {
      applications,
      targetBuyerRoles: uniqueStrings([...args.profileBuyerSegments, ...args.memoryBuyerHints], 8),
      buyingSignals: [],
      disqualifiers: [],
    },
    commercialBoundary: {
      pricingModel:
        offeringMode === 'SOFTWARE_SERVICE'
          ? '按模块/席位/项目里程碑报价（待核定具体口径）'
          : catalogItem
            ? `默认 EXW/FOB，按出厂底价 ${catalogItem.currency} ${catalogItem.exwUnitPrice} + 目标毛利 ${catalogItem.defaultMarginPct}% 自动核算`
            : '常规 B2B 阶梯报价（请补充底价与贸易条款）',
      floorPriceSummary,
      moqSummary,
      leadTimeSummary,
      deliveryOrPackaging,
    },
    proofAndRedlines: {
      verifiedProofs,
      redlines,
    },
    dynamicSpecs,
    version: (args.prior?.version ?? 0) + 1,
    compiledFrom: {
      sourceCount: args.sourceCount,
      factCount: claims.length,
      compiledAt: new Date().toISOString(),
      mode: 'deterministic',
    },
    userEditedFields: args.prior?.userEditedFields ?? [],
  };
}

/** 合并用户手工锁定字段与新编译结果，保证重新编译不覆盖用户明确锁定的红线/排除词/参数。 */
function applyUserLocks(
  compiled: Omit<ProductAiSpec, 'readiness' | 'aiPromptPreview'>,
  prior: ProductAiSpec | null | undefined,
): Omit<ProductAiSpec, 'readiness' | 'aiPromptPreview'> {
  if (!prior) return compiled;
  const edited = new Set(prior.userEditedFields ?? []);
  const next = { ...compiled, userEditedFields: [...edited] };
  if (edited.has('offeringMode')) next.offeringMode = prior.offeringMode;
  if (edited.has('industryLabel')) next.industryLabel = prior.industryLabel;
  if (edited.has('aiDefinition')) next.aiDefinition = prior.aiDefinition;
  if (edited.has('searchPack.negativeKeywords')) {
    next.searchPack = {
      ...next.searchPack,
      // 尊重人工修订后的排除词清单，不再把人工删除的词合并复活
      negativeKeywords: uniqueStrings(prior.searchPack.negativeKeywords, 20),
    };
  }
  if (edited.has('searchPack')) {
    next.searchPack = {
      englishNames: prior.searchPack.englishNames.length ? uniqueStrings(prior.searchPack.englishNames, 12) : next.searchPack.englishNames,
      localAliases: prior.searchPack.localAliases.length ? uniqueStrings(prior.searchPack.localAliases, 16) : next.searchPack.localAliases,
      hsCodes: prior.searchPack.hsCodes.length ? uniqueStrings(prior.searchPack.hsCodes, 8) : next.searchPack.hsCodes,
      cpvCodes: prior.searchPack.cpvCodes.length ? uniqueStrings(prior.searchPack.cpvCodes, 8) : next.searchPack.cpvCodes,
      positiveKeywords: prior.searchPack.positiveKeywords.length
        ? uniqueStrings(prior.searchPack.positiveKeywords, 20)
        : next.searchPack.positiveKeywords,
      negativeKeywords: edited.has('searchPack.negativeKeywords')
        ? uniqueStrings(prior.searchPack.negativeKeywords, 20)
        : prior.searchPack.negativeKeywords.length
          ? uniqueStrings(prior.searchPack.negativeKeywords, 20)
          : next.searchPack.negativeKeywords,
    };
  }
  if (edited.has('buyerIcp')) {
    next.buyerIcp = {
      applications: prior.buyerIcp.applications.length ? uniqueStrings(prior.buyerIcp.applications, 12) : next.buyerIcp.applications,
      targetBuyerRoles: prior.buyerIcp.targetBuyerRoles.length
        ? uniqueStrings(prior.buyerIcp.targetBuyerRoles, 12)
        : next.buyerIcp.targetBuyerRoles,
      buyingSignals: prior.buyerIcp.buyingSignals.length ? uniqueStrings(prior.buyerIcp.buyingSignals, 12) : next.buyerIcp.buyingSignals,
      disqualifiers: uniqueStrings(prior.buyerIcp.disqualifiers, 12),
    };
  }
  if (edited.has('commercialBoundary')) {
    next.commercialBoundary = { ...next.commercialBoundary, ...prior.commercialBoundary };
  }
  if (edited.has('proofAndRedlines.redlines') || edited.has('proofAndRedlines')) {
    next.proofAndRedlines = {
      verifiedProofs:
        edited.has('proofAndRedlines') && prior.proofAndRedlines.verifiedProofs.length
          ? prior.proofAndRedlines.verifiedProofs
          : next.proofAndRedlines.verifiedProofs,
      redlines: uniqueStrings(prior.proofAndRedlines.redlines, 16),
    };
  }
  // 保留所有被用户锁定的动态参数
  const lockedSpecs = prior.dynamicSpecs.filter((d) => d.locked);
  if (lockedSpecs.length > 0) {
    const lockedLabels = new Set(lockedSpecs.map((d) => d.label.toLowerCase()));
    next.dynamicSpecs = [...lockedSpecs, ...next.dynamicSpecs.filter((d) => !lockedLabels.has(d.label.toLowerCase()))].slice(0, 40);
  }
  return next;
}

/** 读取企业全部产品的 AI 作业说明书（尚未编译的产品自动生成即时确定性基线，零空白页）。 */
export async function listProductAiSpecs(
  repo: Repository,
  principal: Principal,
  companyId: string,
): Promise<{ specs: ProductAiSpec[]; companyName: string; industry: string }> {
  const [brief, storedRecords, state, sourceIndex, catalog, memory, searchTerms] = await Promise.all([
    enterpriseBrief(repo, principal, companyId),
    repo.listWorkspaceRecords(principal, companyId, PRODUCT_AI_SPEC_KIND),
    researchState(repo, principal, companyId),
    repo.listSourceIndex(principal, companyId),
    getPriceCatalog(repo, principal, companyId).catch(() => []),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
    repo.listWorkspaceRecords(principal, companyId, PUBLIC_SEARCH_TERM).catch(() => []),
  ]);

  const storedByKey = new Map<string, ProductAiSpec>();
  for (const row of storedRecords) {
    const parsed = parseStoredSpec(row.data);
    if (parsed) storedByKey.set(parsed.productKey, parsed);
  }

  const sources = new Map(sourceIndex.filter(enterpriseSource).map((s) => [s.id, s.title]));
  const backed = state.facts.filter((f) => hasFactSource(f) && sources.has(f.evidenceSourceId!));
  const pending = state.history.filter((f) => f.profileVersionId === state.profile?.id && ['DRAFT', 'PENDING'].includes(f.status));
  const allClaims = [...backed, ...pending];
  const authorizedTerms = searchTerms
    .map((r) => {
      const val = r.data['text'] ?? r.data['term'];
      return typeof val === 'string' ? val.trim() : '';
    })
    .filter(Boolean);
  const memoryRedlines = memory.items.filter((i) => i.category === 'pricing_terms' || i.category === 'learned_rule').map((i) => i.content);
  const memoryBuyerHints = memory.items.filter((i) => i.category === 'market_preference').map((i) => i.content);

  const specs: ProductAiSpec[] = [];
  const seenKeys = new Set<string>();

  for (const prod of brief.products) {
    const key = normalizedFactText(prod.name);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const existing = storedByKey.get(key);
    const catalogItem = findMatchingCatalogItem(catalog, prod.name);
    if (existing) {
      // 实时联动最新的价目表（只要用户没手工锁死 commercialBoundary）
      if (catalogItem && !existing.userEditedFields.includes('commercialBoundary')) {
        const synced = finalizeSpec({
          ...existing,
          commercialBoundary: {
            ...existing.commercialBoundary,
            floorPriceSummary: `${catalogItem.currency} ${catalogItem.exwUnitPrice}/${catalogItem.unit}（出厂底价，目标毛利 ${catalogItem.defaultMarginPct}%）`,
            moqSummary: `${catalogItem.moq} ${catalogItem.unit}`,
            leadTimeSummary: catalogItem.leadTime,
          },
          searchPack: {
            ...existing.searchPack,
            hsCodes: uniqueStrings([...existing.searchPack.hsCodes, ...(catalogItem.hsCode ? [catalogItem.hsCode] : [])], 8),
          },
        });
        specs.push(synced);
      } else {
        specs.push(existing);
      }
      continue;
    }

    const baseline = buildDeterministicSpec({
      productName: prod.name,
      companyIndustry: brief.company.industry ?? '',
      claims: factsForProduct(allClaims, prod.name),
      useClaims: useFactsForProduct(allClaims, prod.name),
      sourceTitleMap: sources,
      ...(catalogItem ? { catalogItem } : {}),
      authorizedTerms,
      memoryRedlines,
      memoryBuyerHints,
      profileBuyerSegments: brief.hints.buyers,
      profileBoundaries: brief.hints.boundaries,
      sourceCount: sources.size,
    });
    specs.push(finalizeSpec(baseline));
  }

  // 同时保留已被用户单独建立但暂未出现在 brief.products 中的说明书
  for (const [key, stored] of storedByKey.entries()) {
    if (!seenKeys.has(key)) specs.push(stored);
  }

  return {
    specs,
    companyName: brief.company.name,
    industry: brief.company.industry ?? '',
  };
}

/** 深度编译单个产品的 AI 作业说明书（结合企业资料原文 + 核准事实 + 价目表 + 长期记忆 + LLM 行业自适应提取）。 */
export async function compileProductAiSpec(
  deps: ProductSpecDeps,
  principal: Principal,
  companyId: string,
  productName: string,
): Promise<ProductAiSpec> {
  const { repository: repo, chatProvider } = deps;
  const trimmedName = productName.trim();
  if (!trimmedName) throw new AppError(400, 'VALIDATION_ERROR', '请指定要编译说明书的产品名称');

  const [brief, storedRecords, state, sourceIndex, catalog, memory, searchTerms] = await Promise.all([
    enterpriseBrief(repo, principal, companyId),
    repo.listWorkspaceRecords(principal, companyId, PRODUCT_AI_SPEC_KIND),
    researchState(repo, principal, companyId),
    repo.listSourceIndex(principal, companyId),
    getPriceCatalog(repo, principal, companyId).catch(() => []),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
    repo.listWorkspaceRecords(principal, companyId, PUBLIC_SEARCH_TERM).catch(() => []),
  ]);

  const productKey = normalizedFactText(trimmedName);
  const prior = storedRecords.map((r) => parseStoredSpec(r.data)).find((s) => s?.productKey === productKey) ?? null;

  const sources = new Map(sourceIndex.filter(enterpriseSource).map((s) => [s.id, s.title]));
  const backed = state.facts.filter((f) => hasFactSource(f) && sources.has(f.evidenceSourceId!));
  const pending = state.history.filter((f) => f.profileVersionId === state.profile?.id && ['DRAFT', 'PENDING'].includes(f.status));
  const allClaims = [...backed, ...pending];
  const productClaims = factsForProduct(allClaims, trimmedName);
  const useClaims = useFactsForProduct(allClaims, trimmedName);
  const catalogItem = findMatchingCatalogItem(catalog, trimmedName);
  const authorizedTerms = searchTerms
    .map((r) => {
      const val = r.data['text'] ?? r.data['term'];
      return typeof val === 'string' ? val.trim() : '';
    })
    .filter(Boolean);
  const memoryRedlines = memory.items.filter((i) => i.category === 'pricing_terms' || i.category === 'learned_rule').map((i) => i.content);
  const memoryBuyerHints = memory.items.filter((i) => i.category === 'market_preference').map((i) => i.content);

  let compiled = buildDeterministicSpec({
    productName: trimmedName,
    companyIndustry: brief.company.industry ?? '',
    claims: productClaims,
    useClaims,
    sourceTitleMap: sources,
    ...(catalogItem ? { catalogItem } : {}),
    authorizedTerms,
    memoryRedlines,
    memoryBuyerHints,
    profileBuyerSegments: brief.hints.buyers,
    profileBoundaries: brief.hints.boundaries,
    sourceCount: sources.size,
    prior,
  });

  // 检索原始资料库里与该产品直接相关的原文片段，喂给大模型提炼行业专属动态规格与防偏词
  const sourceIds = [...sources.keys()];
  const queryTerms = uniqueStrings([trimmedName, ...trimmedName.split(/[\s\-_/（）()]+/).filter((w) => w.length >= 2)], 8);
  const passages = sourceIds.length ? await repo.findSourcePassages(principal, companyId, sourceIds, queryTerms, 8).catch(() => []) : [];

  const canUseLlm = Boolean(chatProvider && !(chatProvider instanceof FakeChatProvider));
  if (canUseLlm && chatProvider) {
    try {
      const evidenceDigest = [
        `企业：${brief.company.name}（行业：${brief.company.industry || '未标注'}）`,
        `目标产品/服务：${trimmedName}`,
        '',
        '【已提取事实】',
        ...productClaims.slice(0, 45).map((c) => {
          const src = c.evidenceSourceId ? sources.get(c.evidenceSourceId) : undefined;
          return `- [${c.category}${c.status === 'APPROVED' ? '/已核准' : '/待核准'}${c.sensitive ? '/敏感仅内部' : ''}] ${c.claimText}${src ? `（来源：${src}）` : ''}`;
        }),
        '',
        '【价目表】',
        catalogItem
          ? `- ${catalogItem.productName}：HS ${catalogItem.hsCode || '无'}，底价 ${catalogItem.currency} ${catalogItem.exwUnitPrice}/${catalogItem.unit}，MOQ ${catalogItem.moq}，交期 ${catalogItem.leadTime}，毛利 ${catalogItem.defaultMarginPct}%，付款 ${catalogItem.paymentTerms}`
          : '- 暂无价目表记录',
        '',
        '【企业长期记忆与经营红线】',
        ...(memory.items.length ? memory.items.map((m) => `- [${m.category}] ${m.content}`) : ['- 暂无']),
        ...(brief.hints.boundaries.length
          ? ['', '【画像已记录口径边界】', ...brief.hints.boundaries.slice(0, 16).map((b) => `- ${b}`)]
          : []),
        '',
        '【资料库原文摘录】',
        ...(passages.length
          ? passages.slice(0, 18).map((p) => `- [${sources.get(p.sourceId) ?? '资料'}] ${p.content.replace(/\s+/g, ' ').slice(0, 2000)}`)
          : ['- 暂无命中片段']),
      ].join('\n');

      const res = await chatProvider.chat({
        messages: [
          {
            role: 'system',
            content:
              '你是 B2B 外贸 AI 知识工程师。你要为下游外贸 AI（搜全球市场、筛买家、回技术询盘、算报价）编译一份「给 AI 用的产品作业说明书」，绝不是给人看的营销画册。\n' +
              '核心规则：\n' +
              '1. 零营销废话，所有规格、认证、数值只能来自提供的事实与资料原文，严禁编造任何未提及的认证或参数；\n' +
              '2. 按真实行业动态生成 6–12 条最核心的 dynamicSpecs（例如电力装备写电压/破坏负荷/标准，化工写CAS/纯度/危化，服装写面料/GSM，软件写部署/SLA/接口），每条必须填写 group、label、value、aiUsage（JSON 字符串数组，如 ["MARKET_SEARCH","TECH_REPLY"]，可选值：MARKET_SEARCH、BUYER_MATCH、TECH_REPLY、QUOTATION、INTERNAL_ONLY）、verifiable（布尔值）、sourceTitle；\n' +
              '   注意：底价、毛利率、产能富余等内部敏感参数必须标为 aiUsage: ["INTERNAL_ONLY"] 且 verifiable: false；\n' +
              '3. searchPack.negativeKeywords 必须写出 3–6 个最容易把检索带偏的负向排除词（如玻璃绝缘子排除「玻璃杯/幕墙玻璃/家装玻璃」）；\n' +
              '4. buyerIcp.disqualifiers 写出 2–4 类应直接剔除的无效买家；\n' +
              '5. proofAndRedlines.redlines 提炼 4–7 条互不重复、可直接约束 AI 的禁说红线（合并企业记忆红线、口径边界、资料未覆盖认证与内部保密规则）；\n' +
              '6. 若属于软件/专业服务（SOFTWARE_SERVICE），hsCodes 留空数组 []。\n' +
              '严格输出单个 JSON 对象（不要 Markdown 代码块），字段：offeringMode, industryLabel, aiDefinition, searchPack{englishNames,localAliases,hsCodes,cpvCodes,positiveKeywords,negativeKeywords}, buyerIcp{applications,targetBuyerRoles,buyingSignals,disqualifiers}, commercialBoundary{pricingModel,deliveryOrPackaging}, proofAndRedlines{verifiedProofs[{label,detail,sourceTitle}],redlines}, dynamicSpecs[{group,label,value,aiUsage,verifiable,sourceTitle}]。',
          },
          { role: 'user', content: evidenceDigest.slice(0, 48_000) },
        ],
        tools: [],
      });

      const rawText = (res.content ?? '').trim();
      const start = rawText.indexOf('{');
      const end = rawText.lastIndexOf('}');
      if (start >= 0 && end > start) {
        const parsed = JSON.parse(rawText.slice(start, end + 1)) as Record<string, unknown>;
        const llmSpec = parseStoredSpec({
          ...parsed,
          productKey,
          productName: trimmedName,
          commercialBoundary: {
            ...compiled.commercialBoundary,
            ...((parsed['commercialBoundary'] as Record<string, unknown> | undefined) ?? {}),
            // 底价/MOQ/交期始终以价目表权威数据为准
            floorPriceSummary: compiled.commercialBoundary.floorPriceSummary,
            moqSummary: compiled.commercialBoundary.moqSummary,
            leadTimeSummary: compiled.commercialBoundary.leadTimeSummary,
          },
          version: (prior?.version ?? 0) + 1,
          compiledFrom: {
            sourceCount: sources.size,
            factCount: productClaims.length,
            compiledAt: new Date().toISOString(),
            mode: 'llm',
          },
        });
        if (llmSpec) {
          compiled = {
            ...llmSpec,
            searchPack: {
              ...llmSpec.searchPack,
              hsCodes: uniqueStrings([...compiled.searchPack.hsCodes, ...llmSpec.searchPack.hsCodes], 8),
              positiveKeywords: uniqueStrings([...llmSpec.searchPack.positiveKeywords, ...authorizedTerms], 20),
            },
            proofAndRedlines: {
              verifiedProofs: llmSpec.proofAndRedlines.verifiedProofs.length
                ? llmSpec.proofAndRedlines.verifiedProofs
                : compiled.proofAndRedlines.verifiedProofs,
              redlines: llmSpec.proofAndRedlines.redlines.length
                ? uniqueStrings(llmSpec.proofAndRedlines.redlines, 10)
                : compiled.proofAndRedlines.redlines,
            },
            compiledFrom: {
              sourceCount: sources.size,
              factCount: productClaims.length,
              compiledAt: new Date().toISOString(),
              mode: 'llm',
            },
          };
        }
      }
    } catch {
      // 模型编译异常时静默保留确定性基线，绝不阻断业务
    }
  }

  const merged = applyUserLocks(compiled, prior);
  const finalSpec = finalizeSpec(merged);
  const { aiPromptPreview: _preview, ...persistPayload } = finalSpec;

  await repo.updateWorkspaceRecord(principal, companyId, PRODUCT_AI_SPEC_KIND, productKey, persistPayload);
  await repo.appendAudit(principal, {
    action: 'PRODUCT_AI_SPEC_COMPILED',
    entityType: 'company',
    entityId: companyId,
    after: {
      productName: trimmedName,
      version: finalSpec.version,
      mode: finalSpec.compiledFrom.mode,
      score: finalSpec.readiness.score,
      dynamicSpecCount: finalSpec.dynamicSpecs.length,
    },
  });
  return finalSpec;
}

/** 批量编译企业所有主营产品的 AI 作业说明书。 */
export async function compileAllProductAiSpecs(deps: ProductSpecDeps, principal: Principal, companyId: string): Promise<ProductAiSpec[]> {
  const brief = await enterpriseBrief(deps.repository, principal, companyId);
  const results: ProductAiSpec[] = [];
  for (const product of brief.products.slice(0, 10)) {
    results.push(await compileProductAiSpec(deps, principal, companyId, product.name));
  }
  return results;
}

/** 手工修订或对话修订产品的 AI 作业说明书，自动记录 userEditedFields 保护后续重编译不丢失修订。 */
export async function updateProductAiSpec(
  repo: Repository,
  principal: Principal,
  companyId: string,
  patch: ProductAiSpecPatch,
): Promise<ProductAiSpec> {
  const { specs } = await listProductAiSpecs(repo, principal, companyId);
  const productKey = normalizedFactText(patch.productName);
  const existing = specs.find((s) => s.productKey === productKey);
  if (!existing) {
    throw new AppError(404, 'PRODUCT_SPEC_NOT_FOUND', `未找到产品「${patch.productName}」的作业说明书`);
  }

  const edited = new Set(existing.userEditedFields);
  const next: Omit<ProductAiSpec, 'readiness' | 'aiPromptPreview'> = {
    ...existing,
    version: existing.version + 1,
    compiledFrom: { ...existing.compiledFrom, compiledAt: new Date().toISOString() },
  };

  if (patch.offeringMode !== undefined && patch.offeringMode !== existing.offeringMode) {
    next.offeringMode = patch.offeringMode;
    edited.add('offeringMode');
  }
  if (patch.industryLabel !== undefined && patch.industryLabel !== existing.industryLabel) {
    next.industryLabel = patch.industryLabel;
    edited.add('industryLabel');
  }
  if (patch.aiDefinition !== undefined && patch.aiDefinition !== existing.aiDefinition) {
    next.aiDefinition = patch.aiDefinition;
    edited.add('aiDefinition');
  }
  if (patch.searchPack) {
    const nextSp = {
      englishNames: patch.searchPack.englishNames ?? existing.searchPack.englishNames,
      localAliases: patch.searchPack.localAliases ?? existing.searchPack.localAliases,
      hsCodes: patch.searchPack.hsCodes ?? existing.searchPack.hsCodes,
      cpvCodes: patch.searchPack.cpvCodes ?? existing.searchPack.cpvCodes,
      positiveKeywords: patch.searchPack.positiveKeywords ?? existing.searchPack.positiveKeywords,
      negativeKeywords: patch.searchPack.negativeKeywords ?? existing.searchPack.negativeKeywords,
    };
    if (JSON.stringify(nextSp) !== JSON.stringify(existing.searchPack)) {
      next.searchPack = nextSp;
      edited.add('searchPack');
    }
    if (
      patch.searchPack.negativeKeywords &&
      JSON.stringify(nextSp.negativeKeywords) !== JSON.stringify(existing.searchPack.negativeKeywords)
    ) {
      edited.add('searchPack.negativeKeywords');
    }
  }
  if (patch.buyerIcp) {
    const nextIcp = {
      applications: patch.buyerIcp.applications ?? existing.buyerIcp.applications,
      targetBuyerRoles: patch.buyerIcp.targetBuyerRoles ?? existing.buyerIcp.targetBuyerRoles,
      buyingSignals: patch.buyerIcp.buyingSignals ?? existing.buyerIcp.buyingSignals,
      disqualifiers: patch.buyerIcp.disqualifiers ?? existing.buyerIcp.disqualifiers,
    };
    if (JSON.stringify(nextIcp) !== JSON.stringify(existing.buyerIcp)) {
      next.buyerIcp = nextIcp;
      edited.add('buyerIcp');
    }
  }
  if (patch.commercialBoundary) {
    const nextCb = {
      pricingModel: patch.commercialBoundary.pricingModel ?? existing.commercialBoundary.pricingModel,
      floorPriceSummary: patch.commercialBoundary.floorPriceSummary ?? existing.commercialBoundary.floorPriceSummary,
      moqSummary: patch.commercialBoundary.moqSummary ?? existing.commercialBoundary.moqSummary,
      leadTimeSummary: patch.commercialBoundary.leadTimeSummary ?? existing.commercialBoundary.leadTimeSummary,
      deliveryOrPackaging: patch.commercialBoundary.deliveryOrPackaging ?? existing.commercialBoundary.deliveryOrPackaging,
    };
    if (JSON.stringify(nextCb) !== JSON.stringify(existing.commercialBoundary)) {
      next.commercialBoundary = nextCb;
      edited.add('commercialBoundary');
    }
  }
  if (patch.proofAndRedlines) {
    const nextPr = {
      verifiedProofs: patch.proofAndRedlines.verifiedProofs ?? existing.proofAndRedlines.verifiedProofs,
      redlines: patch.proofAndRedlines.redlines ?? existing.proofAndRedlines.redlines,
    };
    if (JSON.stringify(nextPr) !== JSON.stringify(existing.proofAndRedlines)) {
      next.proofAndRedlines = nextPr;
      edited.add('proofAndRedlines');
    }
    if (patch.proofAndRedlines.redlines && JSON.stringify(nextPr.redlines) !== JSON.stringify(existing.proofAndRedlines.redlines)) {
      edited.add('proofAndRedlines.redlines');
    }
  }
  if (patch.dynamicSpecs && JSON.stringify(patch.dynamicSpecs) !== JSON.stringify(existing.dynamicSpecs)) {
    next.dynamicSpecs = patch.dynamicSpecs;
    edited.add('dynamicSpecs');
  }
  if (patch.unlockFields?.length) {
    for (const f of patch.unlockFields) edited.delete(f);
  }

  next.userEditedFields = [...edited];
  const finalSpec = finalizeSpec(next);
  const { aiPromptPreview: _preview, ...persistPayload } = finalSpec;

  await repo.updateWorkspaceRecord(principal, companyId, PRODUCT_AI_SPEC_KIND, productKey, persistPayload);
  await repo.appendAudit(principal, {
    action: 'PRODUCT_AI_SPEC_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { productName: finalSpec.productName, version: finalSpec.version, editedFields: finalSpec.userEditedFields },
  });
  return finalSpec;
}
