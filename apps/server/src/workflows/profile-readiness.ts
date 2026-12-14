import { normalizedFactText } from '../db/profile-facts.js';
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
  /不适用|不(?:得|可|能|宜)?用于|禁止(?:使用|用于)|严禁|请勿|不支持该场景|\b(?:not (?:suitable|applicable|intended|recommended|for|to be used|used)|(?:do|must|should|can) not (?:use|be used)|cannot be used|prohibited|unsuitable)\b/;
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
  /^(?:product|service|technical|intended|industry|target|typical|main|primary|core|downstream)?(?:applications?|applicationscenarios?|uses?|usage|usecases?|applicability|applicationscope|applicationfield|applicationscene|scenarios?)$|^technicalscope$|^(?:产品|服务|主要|典型|适用|核心|行业|目标|下游)?(?:用途|应用|应用场景|应用领域|应用范围|应用行业|应用方向|技术范围|使用场景|使用领域|适用领域|场景|典型应用|适用对象与场景)$/.test(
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
  return [
    ...new Map(
      labels.filter((name) => name.trim() && !/待确认|待核验/.test(name)).map((name) => [normalizedFactText(name), name]),
    ).values(),
  ];
}

export const hasFactSource = (claim: Claim) => Boolean(claim.evidenceSourceId && claim.evidenceExcerpt?.trim());

const GENERIC_PRODUCT_LABEL = /^(?:通用|企业通用|全系列|全部产品|主营产品|公司产品|all|general|company[-_\s]?wide)$/i;

function isCompanyLevelFact(claim: Claim): boolean {
  const prod = claim.product?.trim();
  return !prod || GENERIC_PRODUCT_LABEL.test(prod);
}

function mentionsOtherKnownProduct(claim: Claim, productKey: string, otherProductKeys: string[]): boolean {
  const text = normalizedFactText(claim.claimText);
  if (!text || text.includes(productKey)) return false;
  return otherProductKeys.some((other) => other.length >= 2 && text.includes(other));
}

export function factsForProduct(facts: Claim[], product: string): Claim[] {
  const key = normalizedFactText(product);
  return key
    ? facts.filter((claim) =>
        claim.product ? normalizedFactText(claim.product) === key : normalizedFactText(claim.claimText).includes(key),
      )
    : [];
}

/**
 * 返回适用于指定产品的有效用途主张：
 * 1. 优先直接命中该产品名（`claim.product === product` 或正文含产品名）；
 * 2. 若无直接命中，则回落到企业通用级（`claim.product` 为空/通用）且未特指其他独立产品的用途主张，
 *    或以该产品所属品类前缀标注（且该前缀本身不是另一条独立核心产品线）的用途主张。
 */
export function useFactsForProduct(facts: Claim[], product: string): Claim[] {
  const key = normalizedFactText(product);
  if (!key) return [];
  const direct = factsForProduct(facts, product).filter(isUseFact);
  if (direct.length > 0) return direct;

  const coreProductKeys = new Set(
    facts
      .filter((claim) => isProductFact(claim) && claim.product?.trim())
      .map((claim) => normalizedFactText(claim.product!))
      .filter((k) => k && !GENERIC_PRODUCT_LABEL.test(k)),
  );
  const otherProductKeys = [...new Set([...coreProductKeys, ...facts.map((c) => normalizedFactText(c.product ?? ''))])].filter(
    (k) => k && k !== key && !GENERIC_PRODUCT_LABEL.test(k) && !key.startsWith(k),
  );

  return facts.filter((claim) => {
    if (!isUseFact(claim)) return false;
    if (isCompanyLevelFact(claim)) {
      return !mentionsOtherKnownProduct(claim, key, otherProductKeys);
    }
    const claimProductKey = normalizedFactText(claim.product!);
    // 如用途主张标在品类总称（如「钢化玻璃绝缘子」），而主营产品拆成具体型号（如「钢化玻璃绝缘子 U120B」），
    // 且总称本身并非另一条独立主营产品时，视为该子型号的有效用途。
    return claimProductKey.length >= 2 && key.startsWith(claimProductKey) && !coreProductKeys.has(claimProductKey);
  });
}

export function profileReadiness(facts: Claim[], product: string) {
  const backed = facts.filter(hasFactSource);
  const selected = factsForProduct(backed, product);
  const hasProduct = selected.some(isProductFact);
  const hasUse = hasProduct ? useFactsForProduct(backed, product).length > 0 : selected.some(isUseFact);
  const hasScopedCertificate = selected.some((claim) => isCertificateFact(claim) && Boolean(claim.product && claim.expiresOn));
  return { hasProduct, hasUse, hasScopedCertificate };
}
