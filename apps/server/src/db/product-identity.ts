// 产品指称归一：同一产品的空白/双语拼接变体并入验证过的规范形态。
// 保守原则——只并高置信变体，宁可保留碎片也不制造错误合并。
// 规范形态的来源是 productSeries（逐字证据验证过）与既存一致的产品字符串。

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff01-\uff5e]/u;

// 结构型后缀归一：「三伞型钢化玻璃绝缘子」与「三伞钢化玻璃绝缘子」同一物——
// 「型」作类型名词化后缀不携带区分信息（安玻电力实证：同一产品两种措辞腐蚀出双条目）。
// 仅在键空间剥离（显示原文不动），且保护「型号」词；两件真品不可能仅以「型」字有无相区分。
// 与上方保守原则一致：阶梯只并「差异 solely 为型字」的高置信变体，型号码变体仍不并。
const stripTypeSuffix = (key: string): string => key.replace(/型(?!号)/gu, '');

export const canonicalProductKey = (name: string): string =>
  stripTypeSuffix(name.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ''));

type Candidate = { canonical: string; key: string };

const toCandidates = (names: string[]): Candidate[] =>
  [...new Map(names.filter((n) => n.trim()).map((n) => [canonicalProductKey(n), n.trim()])).entries()]
    .map(([key, canonical]) => ({ canonical, key }))
    .sort((a, b) => b.key.length - a.key.length);

// 双语拼接判别：规范名为前缀、余下部分全非 CJK 且是音译形态。两种形态：
// 1. 字母开头且含≥3连续字母的音译词（shuzhan/hybrid）——「蜀战1.2m Shuzhan 1.2m」归并；
// 2. 括注缩写 (bmi)——同一物的英文缩写括注。
// 型号变体码不并：「EA888-18A」余部 -18a 连字符开头、「ZC-NR」余部 -nr 不足三字母——
// 变体后缀区分不同型号，并入即毁信息（飞亚生产实证）。
const bilingualSuffixOf = (variantKey: string, canonicalKey: string): boolean => {
  if (!variantKey.startsWith(canonicalKey)) return false;
  const rest = variantKey.slice(canonicalKey.length);
  if (rest.length < 2 || CJK.test(rest)) return false;
  if (/^[a-z]/u.test(rest) && /[a-z]{3}/u.test(rest)) return true;
  return /^\([a-z]{2,}\)$/u.test(rest);
};

/**
 * 在候选规范名中解析产品字符串的归一形态。匹配阶梯：
 * 1. 去空白精确匹配（覆盖空白变体）；
 * 2. 双语拼接——规范名前缀+纯拉丁音译后缀；
 * 候选按长度降序，最长匹配优先，并列时保守放弃。
 */
export function matchCanonicalProduct(raw: string, canonicalNames: string[]): string | undefined {
  const key = canonicalProductKey(raw);
  if (!key) return undefined;
  const candidates = toCandidates(canonicalNames);
  const exact = candidates.find((c) => c.key === key);
  if (exact) return exact.canonical;
  const bilingual = candidates.filter((c) => c.key.length >= 2 && bilingualSuffixOf(key, c.key));
  const first = bilingual.at(0);
  if (!first) return undefined;
  const tied = bilingual.filter((c) => c.key.length === first.key.length);
  return tied.length === 1 ? first.canonical : undefined;
}

/**
 * 归一 claim 的 product 归属：series 验证形态优先，其次既存一致形态，皆无则原样保留。
 * 返回值要么是与输入不同的规范形，要么是原输入（未变化）。
 */
export function resolveClaimProduct(raw: string, seriesProducts: string[], existingProducts: string[]): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  return (
    matchCanonicalProduct(trimmed, seriesProducts) ??
    matchCanonicalProduct(
      trimmed,
      existingProducts.filter((n) => n.trim() !== trimmed),
    ) ??
    raw
  );
}

/** series 族谱：product（去空白键）→ family 原文。family 与 product 同名不自指。 */
export function buildFamilyMap(series: Array<{ product: string; family: string }>): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of series) {
    const key = canonicalProductKey(row.product);
    if (key && canonicalProductKey(row.family) !== key) map.set(key, row.family);
  }
  return map;
}
