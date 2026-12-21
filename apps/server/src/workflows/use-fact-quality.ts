/**
 * 用途事实质量闸（联恺案防线）。
 *
 * 失败形态：提取产出「X 用于 X 场景」零信息量重言式——
 * 生产实样：「能源管理用于能源管理场景」「舒适空气用于空气舒适性相关场景」。
 * 此类事实通过 statesUse 闸门却携带零商业信息，污染事实清单与就绪图景。
 *
 * 判别法（固有保守）：仅在用途部分的残余信息量近零时触发——
 * 逐字剥除产品名覆盖字符与结构性填充字后，余量 ≤1 字即零信息。
 * 部分重合永不错杀：合法用途（「城乡短途货运配送」）残余大量判别字符。
 * 守卫比提示词长寿：无论提取管道如何演进，零信息事实机械不得入库。
 */

/** 结构性填充字：场景叙述的脚手架词汇，零判别信息量。 */
const FILLER = new Set([...'的性相关场景用途领域方面中和与及或等为主在运用于型类款系列']);

const CJK = /[一-鿿]/;

function cjkChars(text: string): string[] {
  return [...text].filter((ch) => CJK.test(ch));
}

/**
 * 判定用途事实是否为零信息重言式。
 * 形状锚定：「<主体>用于<用途>」——不匹配此形状的事实不属本闸管辖（返回 false）。
 */
export function isTautologicalUseFact(claimText: string): boolean {
  const m = claimText.trim().match(/^(.{2,90}?)用于(.{2,90}?)[。.\s]*$/u);
  if (!m) return false;
  const [, subject, use] = m;
  const useCjk = cjkChars(use!);
  // 用途部分须有足够内容可供判别——过短（<4 字）的用途本身可疑但不属重言式，不归本闸
  if (useCjk.length < 4) return false;
  const subjectChars = new Set(cjkChars(subject!));
  const residual = useCjk.filter((ch) => !subjectChars.has(ch) && !FILLER.has(ch));
  return residual.length <= 1;
}
