import { normalizedFactText } from '../db/profile-facts.js';
import { canonicalProductKey } from '../db/product-identity.js';
import type { Claim, ProfileVersion } from '../db/types.js';

// 一个产品的适用范围、生产条件或限制，不能同时充当「销售该产品」的证据。
const category = (claim: Claim) => normalizedFactText(claim.category).replace(/[\s_-]+/g, '');
export const isProductFact = (claim: Claim) =>
  /^(?:core|main|primary|key)?(?:products?|services?)(?:name|line|scope|identity|category|model|specs?|specifications?|standards?|parameters?|overview|specsandstandards?)?$|^(?:主营|主打|核心|主要)?(?:产品|服务|产品或服务)(?:名称|线|类别|范围|型号|规格|参数|信息|清单|特性|标准|规格与标准|规格参数|参数与标准)?$|^型号$/.test(
    category(claim),
  );

// 模型可能把「缺少用途」或「禁止用途」归到 APPLICATION。主张和引文都不能仅复述缺口。
const emptyUse = /^(?:(?:主要|产品)?用途|应用场景|服务场景|应用|(?:intended )?use|applications?)?\s*:?\s*(?:无|暂无|none|[-—]*)$/;
const missingUse =
  /待.{0,8}(?:确认|核实|核验|明确|补充|提供)|(?:未|没有|无法|暂无)(?:能|见|明确)?(?:列出|说明|提供|提及|给出|确定|确认|明确|核实|核验|披露|记录|可核实|相关|具体|用途|应用)|未知|不详|不明确/;
const missingUseEn =
  /\b(?:unknown|tbd|tbc|n\/a|unspecified|unconfirmed|not (?:yet )?(?:specified|provided|confirmed|defined|known|stated|listed|disclosed)|to be (?:confirmed|determined)|no (?:known |verified |specific )?(?:use|application|scenario)s?)\b/;
const excludedUse =
  /no se puede (?:usar|utilizar)|não (?:pode|deve) ser (?:utilizado|usado)|không (?:được )?sử dụng|لا يستخدم|不适用|不(?:得|可|能|宜)?用于|禁止(?:使用|用于)|严禁|请勿|不支持该场景|\b(?:not (?:suitable|applicable|intended|recommended|for|to be used|used)|(?:do|must|should|can) not (?:use|be used)|cannot be used|prohibited|unsuitable)\b/;
const explicitUse = /(?:用途|应用场景|服务场景)\s*:\s*\S|用于|适合|用来|\b(?:for|used in|used to)\b|\bapplications?\s*:\s*\S/;
function statesUse(text: string) {
  const value = normalizedFactText(text);
  // 保留「可用于冷却，但不得用于饮用水」；遇到缺口或排除条款时只认可独立的肯定分句。
  const parts = value
    .split(/[。；;,，.!！]|但是?|\bbut\b/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const valid = parts.filter(
    (s) => !emptyUse.test(s) && !missingUse.test(s) && !missingUseEn.test(s) && !excludedUse.test(s) && !s.includes('?'),
  );
  return valid.length > 0 && (valid.length === parts.length || valid.some((s) => explicitUse.test(s)));
}

export const isUseFact = (claim: Claim) =>
  /^(?:product|service|technical|intended|industry|target|typical|main|primary|core|downstream)?(?:applications?|applicationscenarios?|uses?|usage|usecases?|applicability|applicationscope|applicationfield|applicationscene|scenarios?|applicationmarkets?)$|^technicalscope$|^(?:产品|服务|主要|典型|适用|核心|行业|目标|下游)?(?:用途|应用|应用场景|应用领域|应用范围|应用行业|应用方向|应用市场|应用场合|应用对象|主要应用|下游应用|终端应用|技术范围|使用场景|使用领域|使用范围|适用领域|适用场景|适用范围|场景|典型应用|适用对象与场景)$/.test(
    category(claim),
  ) &&
  statesUse(claim.claimText) &&
  (!claim.evidenceExcerpt || statesUse(claim.evidenceExcerpt));
export const isCertificateFact = (claim: Claim) => /certif|资质|认证|证书/.test(normalizedFactText(claim.category));

export function profileProducts(facts: Claim[], profile?: ProfileVersion): string[] {
  const rows = profile?.profile['coreProducts'];
  const candidates = Array.isArray(rows)
    ? rows.flatMap((row) =>
        row && typeof row === 'object' && !Array.isArray(row) && typeof row['nameZh'] === 'string' ? [row['nameZh']] : [],
      )
    : [];
  const labels = facts.flatMap((claim) => (claim.product ? [claim.product] : []));
  for (const name of candidates) {
    if (
      facts.some(
        (claim) => isProductFact(claim) && !claim.product && normalizedFactText(claim.claimText).includes(normalizedFactText(name)),
      )
    )
      labels.push(name);
  }
  // 去重键走 canonicalProductKey（含型字后缀归一）：「三伞」与「三伞型」同一物只出一条——
  // 不归一则同一产品两种措辞各出一条目，空壳噪音沿核心链放大（安玻电力 12 条目实证）。
  return [
    ...new Map(
      labels.filter((name) => name.trim() && !/待确认|待核验/.test(name)).map((name) => [canonicalProductKey(name), name]),
    ).values(),
  ];
}

export const hasFactSource = (claim: Claim) => Boolean(claim.evidenceSourceId && claim.evidenceExcerpt?.trim());

// 产品的验证族（productSeries.family）——用途族谱继承的解析入口。profile 缺位时返回 undefined，调用方退化为现状语义。
export function seriesFamilyOf(profile: ProfileVersion | undefined, product: string): string | undefined {
  const rows = profile?.profile['productSeries'];
  if (!Array.isArray(rows)) return undefined;
  const key = canonicalProductKey(product);
  if (!key) return undefined;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    if (
      typeof record['product'] === 'string' &&
      typeof record['family'] === 'string' &&
      canonicalProductKey(record['product']) === key &&
      canonicalProductKey(record['family']) !== key
    )
      return record['family'];
  }
  return undefined;
}

const GENERIC_PRODUCT_LABEL = /^(?:通用|企业通用|全系列|全部产品|主营产品|公司产品|all|general|company[-_\s]?wide)$/i;

// 中文品类词的通用名词尾：热敏电阻「器」/排刀「机」/传感「器」/检测「设备」等。
// 仅用于品类归集比较，不改写任何存储文本。
const GENERIC_NOUN_SUFFIX = /(?:设备|装置|系统|器|机|仪)+$/u;

function isCompanyLevelFact(claim: Claim): boolean {
  const prod = claim.product?.trim();
  return !prod || GENERIC_PRODUCT_LABEL.test(prod);
}

function mentionsOtherKnownProduct(claim: Claim, productKey: string, otherProductKeys: string[]): boolean {
  const text = normalizedFactText(claim.claimText);
  if (!text || text.includes(productKey)) return false;
  // 自我指涉豁免：文本提及该事实自身挂载的产品/族名是自然行文（「载货系列适用于…」），
  // 非「特指其他产品」的适用范围证据——claim.product 从判别词表排除。
  const ownProduct = normalizedFactText(claim.product ?? '');
  return otherProductKeys.some((other) => other.length >= 2 && other !== ownProduct && text.includes(other));
}

export function factsForProduct(facts: Claim[], product: string): Claim[] {
  // 归属匹配走归一键：claim 归因到「三伞型」而产品条目是「三伞」（或反之）仍命中——
  // 否则变体归因的事实孤死，合并后的产品说明书反而丢失信息（与提取层归一同一个不变量）。
  const key = canonicalProductKey(product);
  const textKey = normalizedFactText(product);
  return key
    ? facts.filter((claim) =>
        claim.product ? canonicalProductKey(claim.product) === key : normalizedFactText(claim.claimText).includes(textKey),
      )
    : [];
}

/**
 * 返回适用于指定产品的有效用途主张：
 * 1. 优先直接命中该产品名（`claim.product === product` 或正文含产品名）；
 * 2. 若无直接命中，则回落到企业通用级（`claim.product` 为空/通用）且未特指其他独立产品的用途主张，
 *    或以该产品所属品类前缀标注（且该前缀本身不是另一条独立核心产品线）的用途主张。
 */
export function useFactsForProduct(facts: Claim[], product: string, family?: string, knownProducts?: readonly string[]): Claim[] {
  const key = normalizedFactText(product);
  if (!key) return [];
  const direct = factsForProduct(facts, product).filter(isUseFact);
  if (direct.length > 0) return direct;
  const familyKey = family ? normalizedFactText(family) : '';

  const coreProductKeys = new Set(
    facts
      .filter((claim) => isProductFact(claim) && claim.product?.trim())
      .map((claim) => normalizedFactText(claim.product!))
      .filter((k) => k && !GENERIC_PRODUCT_LABEL.test(k)),
  );
  // 批次 A-4 明列集合绑定（执行方案 5.2：「明确列举五款车型，绑定这五款」）——
  // 文本提及守卫的词表扩至全量产品识别。蜀宇生产实样：用途文本明列五款载货型号，
  // 型号无独立 core_product 事实则词表缺失致守卫落空，载货用途流向未列举的载人车型。
  // 词表扩全后：文本提及的型号集合即适用范围——列举内产品继承（自查豁免），未列举不继承。
  const knownKeys = (knownProducts ?? []).map((name) => normalizedFactText(name));
  const otherProductKeys = [
    ...new Set([...coreProductKeys, ...facts.map((c) => normalizedFactText(c.product ?? '')), ...knownKeys]),
  ].filter((k) => k && k !== key && !GENERIC_PRODUCT_LABEL.test(k) && !key.startsWith(k));

  // 批次 A-4 实证记录（2026-12-22）：曾尝试对空缺用途在多产品线企业一刀切拦截——
  // 生产面板复测实证大面积误伤（利普芯 34/大英新代 47 等全就绪企业归零：同品类产品线
  // 企业的空缺用途系真通用，文本自举多系列）。用途适用范围的正确解是显式 scope 数据建模
  // （执行方案 5.2，归批次 C），机械近似在真实数据形态上不可行——撤回拦截，保留既有
  // mentionsOtherKnownProduct 文本提及守卫（用途提及其他产品线名时拦截已在位）。
  return facts.filter((claim) => {
    if (!isUseFact(claim)) return false;
    if (isCompanyLevelFact(claim)) {
      return !mentionsOtherKnownProduct(claim, key, otherProductKeys);
    }
    // 族谱继承：用途显式挂在该产品的验证族（productSeries.family）上时，型号继承——
    // 「用途一次挂载全部继承」的消费侧语义。族归属为提取期验证事实；
    // 但文本明列型号集合是更强的适用范围证据（方案 5.2：明确列举即绑定，具体优先）——
    // 企业总称作族时族过宽（蜀宇实证：全部三轮同族，载货用途流向未列举的载人车型），
    // 明列提及守卫在族继承路径同样生效。
    if (familyKey && claim.product && normalizedFactText(claim.product) === familyKey) {
      if (mentionsOtherKnownProduct(claim, key, otherProductKeys)) return false;
      return true;
    }
    const claimProductKey = normalizedFactText(claim.product!);
    // 如用途主张标在品类总称（如「钢化玻璃绝缘子」），而主营产品拆成具体型号（如「钢化玻璃绝缘子 U120B」），
    // 且总称本身并非另一条独立主营产品时，视为该子型号的有效用途。
    if (claimProductKey.length >= 2 && key.startsWith(claimProductKey) && !coreProductKeys.has(claimProductKey)) return true;
    // 中文产品名更多以品类词收尾而非开头（「MZ21型过流保护类热敏电阻器」属品类「热敏电阻」），
    // 且品类词常带「器/机/设备」等通用名词后缀。两侧剥除后缀后做词尾归集——
    // 温度传感器/热敏电阻器 得以归入 传感器/热敏电阻 的品类用途主张。
    // 词尾归集门槛高于前缀（原词≥3 字），防止「电阻」类超短泛称过度归并。
    if (claimProductKey.length >= 3 && !coreProductKeys.has(claimProductKey)) {
      const strippedKey = key.replace(GENERIC_NOUN_SUFFIX, '');
      const strippedClaimKey = claimProductKey.replace(GENERIC_NOUN_SUFFIX, '');
      if (strippedClaimKey.length >= 2 && (key.endsWith(claimProductKey) || strippedKey.endsWith(strippedClaimKey))) return true;
    }
    return false;
  });
}

export function profileReadiness(facts: Claim[], product: string, family?: string) {
  const backed = facts.filter(hasFactSource);
  const selected = factsForProduct(backed, product);
  const hasProduct = selected.some(isProductFact);
  const hasUse = hasProduct ? useFactsForProduct(backed, product, family).length > 0 : selected.some(isUseFact);
  const hasScopedCertificate = selected.some((claim) => isCertificateFact(claim) && Boolean(claim.product && claim.expiresOn));
  return { hasProduct, hasUse, hasScopedCertificate };
}

// 只有可定位的肯定原文才支撑能力判断，工厂参数不是服务业的必填项。
const uncertainFact =
  /(?:不明确|不确定|不详|无法确认|暂无|待定|尚未|未定|尚无|待确认|没有|不具备|不提供|不支持|不保证|not (?:yet )?(?:confirmed|available|guaranteed|defined|specified|known|supported|certified)|no (?:delivery|support|warranty|capacity)|(?:certified|supported|available)\s*[:=]\s*no\b|unconfirmed|unknown|uncertain|a confirmar|não (?:definido|confirmado|disponível)|sin confirmar|no disponible|chưa xác nhận|غير مؤكد)/iu;
export function deliveryFact(f: Claim) {
  const valid = (s: string) =>
    !uncertainFact.test(s) &&
    !/(?:待补|待核|暂无|未提供|尚未|不支持|未确认|未知|无产能|没有|不具备|待定|无法|预计|unknown|pending|unconfirmed|not available|cannot|not yet|tbd|\?)/iu.test(
      s,
    ) &&
    /prazo de entrega|plazo de entrega|délai de livraison|thời gian giao hàng|مدة التسليم|lieferzeit|交期|交货期|交付(?:能力|周期|时间|方式)|上线周期|部署(?:方式|周期)|云端部署|私有化部署|本地部署|响应时[间限]|实施周期|年产|月产|产能|日处理|服务范围|起订|\b(?:delivery time|implementation time|lead time|production capacity|support hours|deployment|sla|moq)\b/i.test(
      s,
    );
  return hasFactSource(f) && valid(f.claimText) && valid(f.evidenceExcerpt!);
}
export function publicValueFact(f: Claim) {
  if (f.sensitive || !hasFactSource(f)) return false;
  const valid = (s: string) =>
    !uncertainFact.test(s) &&
    s.trim().length >= 4 &&
    !(
      /prazo de entrega|plazo de entrega|délai de livraison|thời gian giao hàng|مدة التسليم|lieferzeit|交期|交货期|交付周期|上线周期|实施周期|产能|起订|lead time|delivery time|moq/i.test(
        s,
      ) &&
      !/精度|工艺|检测|材质|定制|质检|案例|兼容|集成|性能|覆盖|验收|双语|多语|专利|质保|tested|custom|certified|integration|compatible|performance|warranty/i.test(
        s,
      )
    ) &&
    !/待补|未核|不支持|未提供|没有|未知|待定|unknown|pending|not available/i.test(s) &&
    /精度|工艺|检测|材质|定制|支持|规格|质检|案例|部署|兼容|集成|性能|覆盖|验收|双语|多语|专利|可靠|团队|经验|质保|[0-9]+\s*(?:mm|kg|kW|年|人|台|种)|\b(?:support|tested|custom|certified|integration|experience|compatible|performance|warranty|deployment|materials?)\b/i.test(
      s,
    );
  return valid(f.claimText) && valid(f.evidenceExcerpt!);
}
export function productCapability(facts: Claim[], product: string, predicate: (f: Claim) => boolean) {
  const scoped = new Set(factsForProduct(facts, product));
  const others = profileProducts(facts).filter((k) => normalizedFactText(k) !== normalizedFactText(product));
  return facts.some(
    (f) =>
      predicate(f) &&
      (scoped.has(f) ||
        (!f.product && !others.some((k) => normalizedFactText(f.claimText + ' ' + f.evidenceExcerpt).includes(normalizedFactText(k))))),
  );
}
export function commercialReadiness(facts: Claim[], product: string, selected: boolean, priced: boolean, family?: string) {
  const { hasUse, hasProduct } = profileReadiness(facts, product, family);
  const research = hasProduct && hasUse;
  const matching = research && selected;
  const publicFacts = facts.filter((f) => !f.sensitive);
  const publicUse = useFactsForProduct(publicFacts, product, family).length > 0;
  const delivery = productCapability(facts, product, deliveryFact);
  const value = productCapability(publicFacts, product, publicValueFact);
  const outreach = matching && publicUse && delivery && value;
  const quotation = outreach && priced;
  const missing = [
    !hasProduct && '核准产品或服务名称',
    !hasUse && '核准典型应用',
    !selected && '选择目标市场',
    hasUse && !publicUse && '补充可公开的应用场景',
    !delivery && '确认交付能力或周期',
    !value && '核准一项可公开的差异化依据',
  ].filter((v): v is string => !!v);
  const beforePricing = [...missing];
  if (!priced) missing.push('核对单价、毛利、付款、交付地和交期');
  return { research, matching, outreach, quotation, beforePricing, missing, next: missing[0] ?? '按客户询价核对数量、成本有效期和条款' };
}

// A suggestion for an editable user note only. Never change approval or publication scope here.
export function publicUseProposal(facts: Claim[], product: string): string | undefined {
  const uses = useFactsForProduct(facts, product).filter((f) => hasFactSource(f) && f.status === 'APPROVED');
  if (
    !uses.length ||
    uses.some((f) => !f.sensitive) ||
    !factsForProduct(facts, product).some((f) => isProductFact(f) && !f.sensitive && f.status === 'APPROVED' && hasFactSource(f))
  )
    return;
  for (const f of uses) {
    const text = f.claimText.normalize('NFKC').trim();
    if (!text.startsWith(product) || !text.slice(product.length).match(/^\s*(?:主要)?(?:用于|适用于|应用于|服务于|is used for\b)/i))
      continue;
    // Only remove measured specifications. Do not copy customer identities, prices or qualifications.
    const proposal = text
      .replace(
        /\d+(?:\.\d+)?\s*(?:[a-zA-Z%μ°]+\s*)?(?:[–—~至-]\s*\d+(?:\.\d+)?)?\s*(?:kV|V|kW|MW|W|mA|A|Hz|MHz|GHz|mm|cm|kg|MPa|bar|GB|TB|Mbps|毫秒|毫米|厘米|公斤|千瓦|伏特|千伏)(?![a-z])/giu,
        '',
      )
      .replace(/\s+/g, ' ')
      .trim();
    if (
      proposal === text ||
      proposal.length > 116 ||
      proposal.length < product.length + 5 ||
      /[\d@#<>$%:;/]|[限仅否无未不禁]|公司|客户|集团|项目|专用|价格|合同|内部|保密|涉密|私有|特殊|绝密|[≥≤]|至少|最多|以上|以下|超过|高于|低于|不得|\b(?:only|not|secret|confidential|above|below|under|forbidden|exclusive)\b/i.test(
        proposal.slice(product.length),
      )
    )
      continue;
    if (isUseFact({ ...f, claimText: proposal })) return proposal;
  }
}
