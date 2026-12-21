/**
 * 元叙述括注剥离守卫（1.3② 阅读理解式提取的机械层）。
 *
 * 失败形态：提取把证据强度注解嵌进事实文本本体——
 * 生产实样：「企业自述为西南地区规模最大的新能源电动正三轮摩托车生产基地之一（企业自述，无第三方依据）」
 * 「拥有摩托车整车一级生产资质（证书编号与有效期待确认）」。
 * 元叙述是证据强度元数据，应由 intelligenceItems 置信度与 knowledgeGaps 承载；
 * 嵌入事实文本则污染其后全部消费（就绪判定/澄清/摘要注入/对外引用）。
 *
 * 处置语义：剥离非整条切除——事实本体（「西南规模最大基地」）有独立价值，
 * 剥除括注保留本体；剥离后残余不足 4 字视为空壳，由调用方整条弃置。
 * 与重言式闸同层：守卫比提示词长寿，提取管道无论如何演进此闸不退化。
 */

/** 元叙述关键词：证据强度/披露状态注解（非事实内容）。 */
const META_KEYS = [
  '企业自述',
  '未披露',
  '待确认',
  '待核实',
  '未说明',
  '未明确',
  '未见',
  '无第三方依据',
  '无量化',
  '比例未',
  '时间未',
  '是否未',
  '企业口径',
  'self-reported',
  'unverified',
];

const META_RE = /（[^（）】]*）|\([^()]*\)/g;

function isMetaParenthetical(inner: string): boolean {
  const t = inner.toLowerCase();
  return META_KEYS.some((k) => t.includes(k.toLowerCase()));
}

/**
 * 剥离事实文本中的元叙述括注。
 * 返回清洗后文本与剥离计数；仅剥除含元叙述关键词的括注，内容性括注（规格/型号/别名的补充说明）保留。
 */
export function stripMetaNarrative(claimText: string): { text: string; strippedCount: number } {
  let strippedCount = 0;
  const stripped = claimText.replace(META_RE, (whole) => {
    const inner = whole.slice(1, -1);
    if (!isMetaParenthetical(inner)) return whole;
    strippedCount += 1;
    return '';
  });
  // 零剥离即零改动——标点清理只为修复剥离后的 dangling 残余，无权触碰事实文本本体（句末句号亦是本体）。
  if (strippedCount === 0) return { text: claimText, strippedCount: 0 };
  const text = stripped
    .replace(/[，,、；;]\s*([。．.])/g, '$1')
    .replace(/([（(])\s*([）)])/g, '')
    .trim()
    .replace(/[，,、；;。\s]+$/u, '');
  return { text, strippedCount };
}

/** 剥离后残余是否为空壳（不足以独立成事实）。 */
export function isHollowAfterStrip(text: string): boolean {
  return [...text.replace(/[\s\p{P}]/gu, '')].length < 4;
}
