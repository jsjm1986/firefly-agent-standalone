/**
 * 证据逐字锚定校验（BE-03 核心强制约束）。
 *
 * 事故背景：获客「AI 需求依据」曾是 AI 自由文本——无约束时可凭空编造
 * （幻觉），且写库/展示两侧均无拦截。本模块把约束做实：AI 输出必须附
 * evidenceQuote（逐字摘自输入材料的原文切片），服务端做**确定性子串
 * 校验**——quote 不是材料逐字切片时，demandReason 与 quote 一并丢弃
 * （诚实空缺），绝不放行转述/编造/翻译后的伪依据。
 *
 * 与 UN Comtrade 的逐字验证锚同一思想：锚必须是原文切片，校验在服务端
 * 机械执行，不依赖 AI 自觉。
 */

/** 空白规范化：压缩连续空白为单空格、trim、小写化——逐字但容忍排版差异。 */
export function normalizeForAnchor(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** quote 是否为 material 的逐字切片（容忍空白与大小写差异）。 */
export function isVerbatimAnchor(quote: string, material: string): boolean {
  const q = normalizeForAnchor(quote);
  const m = normalizeForAnchor(material);
  if (q.length < 8) return false; // 太短不构成证据锚
  return m.includes(q);
}

export type AnchorVerdict<T> = { ok: true; quote: string; rest: T } | { ok: false; reason: 'missing' | 'not_verbatim' | 'too_short' };

/**
 * 裁决一条 AI 依据输出：quote 缺失/非逐字/过短均为不通过。
 * 调用方按不通过丢弃 demandReason 处理（诚实空缺，非降级标记）。
 */
export function verdictEvidenceAnchor(quote: string | undefined, material: string): { ok: boolean; reason?: string } {
  if (!quote || !quote.trim()) return { ok: false, reason: 'missing' };
  if (normalizeForAnchor(quote).length < 8) return { ok: false, reason: 'too_short' };
  if (!isVerbatimAnchor(quote, material)) return { ok: false, reason: 'not_verbatim' };
  return { ok: true };
}
