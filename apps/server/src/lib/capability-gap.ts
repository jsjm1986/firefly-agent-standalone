/**
 * 能力缺口检测：报价规格引用的能力参数（公差/粗糙度/形位公差）若无已核准
 * 能力事实支撑，在审批预演中亮出警示——承诺级规格不能仅靠审批闸用户自觉，
 * 缺口必须可见。刻意保守：只检测带具体数值/明确术语的参数，宁可漏报不可误报。
 */

const TOLERANCE_RE = /±\s*\d+(?:\.\d+)?\s*mm/g;
const RA_RE = /Ra\s*\d+(?:\.\d+)?/gi;
const GEOMETRIC_TERMS = ['同心度', '同轴度', '圆跳动', '圆柱度', '平面度', '垂直度', '平行度'];

export type CapabilityToken = {
  label: string;
  /** 数值型参数的归一化数值（用于事实比对）；术语型为空 */
  numeric?: string;
};

/** 从报价文本（货物描述+备注）提取能力参数记号。 */
export function extractCapabilityTokens(text: string): CapabilityToken[] {
  const tokens: CapabilityToken[] = [];
  for (const match of text.matchAll(TOLERANCE_RE)) {
    const numeric = match[0].replace(/[±\smm]/g, '');
    tokens.push({ label: match[0].replace(/\s+/g, ''), numeric });
  }
  for (const match of text.matchAll(RA_RE)) {
    const numeric = match[0].replace(/Ra\s*/i, '');
    tokens.push({ label: match[0].replace(/\s+/g, ''), numeric });
  }
  for (const term of GEOMETRIC_TERMS) {
    if (text.includes(term)) tokens.push({ label: term });
  }
  // 同值去重
  const seen = new Set<string>();
  return tokens.filter((t) => (seen.has(t.label) ? false : (seen.add(t.label), true)));
}

/**
 * 检出无已核准事实支撑的能力参数。
 * 判定：数值型参数要求已核准事实文本中出现相同数值与同类量纲语境；
 * 术语型要求事实文本含该术语。无画像或事实未核准即视为无支撑——
 * 这与反编造纪律同源：未被核准的能力不等于企业具备该能力。
 */
export function findUnbackedCapabilities(quoteText: string, approvedClaimTexts: string[]): CapabilityToken[] {
  const tokens = extractCapabilityTokens(quoteText);
  return tokens.filter((token) => {
    if (!approvedClaimTexts.length) return true;
    if (!token.numeric) return !approvedClaimTexts.some((claim) => claim.includes(token.label));
    // 数值型：已核准事实须同时含相同数值与对应能力语境词——裸数值命中（如数量 2000 误配公差 0.02）不构成支撑
    const contextWords = token.label.startsWith('Ra') ? ['ra', '粗糙度', '表面'] : ['公差', '±', '精度'];
    return !approvedClaimTexts.some((claim) => {
      if (!claim.includes(token.numeric!)) return false;
      const lower = claim.toLowerCase();
      return contextWords.some((word) => lower.includes(word));
    });
  });
}
