/**
 * 批次 C 增强层·推测用途机制（执行方案 5.1）。
 *
 * 「目录只有型号时，可以根据产品知识提出用途假设并用公开资料求证，显示"推测用途"。
 *  不得自动写为企业确认事实或将通用行业知识用于对外承诺。」
 *
 * 设计红线：
 * - 推测持久化于独立 kind（HYPOTHESIZED_USE）——与 claims 事实层机械隔离，
 *   loadBusinessClaims 永不可达，就绪判定/对外承诺天然不消费（不依赖自律）；
 * - confidence 只有 speculative 一级——不存在"高置信推测"的语义逃逸；
 * - 模型输出非法时诚实降级为空集——宁可无推测，不编造推测。
 */
import type { ChatProvider } from '@firefly/harness';

export const HYPOTHESIZED_USE_KIND = 'HYPOTHESIZED_USE';

export type UseHypothesis = {
  product: string;
  /** 推测用途文本——展示时必须带「推测用途」标注。 */
  hypothesizedUse: string;
  /** 推导依据（型号语义/产品知识）——用户判断可信度的材料。 */
  basis: string;
  /** 永久推测级——方案红线：推测永不升级为确认事实（升级路径只有用户确认后另行登记为正式事实）。 */
  confidence: 'speculative';
};

const SYSTEM_PROMPT = `你是外贸企业的产品用途推测助手。给定企业产品与少量背景，推测每款产品最可能的应用场景/使用用途。

纪律：
1. 这是"推测用途"——你产出的是待用户确认的假设，不是事实。措辞要具体但不武断；
2. 依据产品知识：型号命名惯例、规格参数语义、品类通行用途；
3. 每款产品给 1 个最可能用途（如有并列第二才给第 2 个），不要罗列全部可能；
4. basis 说明推导依据（型号语义/参数/品类常识），让用户能判断你的推测质量；
5. 不知道就不知道——宁缺毋滥，对无法推测的产品不出现在输出中。

输出严格 JSON（无 markdown 围栏）：
{"hypotheses":[{"product":"产品名","use":"用途场景","basis":"推导依据"}]}`;

export async function generateUseHypotheses(args: {
  chatProvider: ChatProvider;
  products: string[];
  enterpriseContext: string;
}): Promise<UseHypothesis[]> {
  if (args.products.length === 0) return [];
  const userMessage = [
    args.enterpriseContext ? `企业背景：${args.enterpriseContext}` : '',
    `待推测产品（${args.products.length} 款）：`,
    ...args.products.slice(0, 20).map((p, i) => `${i + 1}. ${p}`),
  ]
    .filter(Boolean)
    .join('\n');
  let response;
  try {
    response = await args.chatProvider.chat({
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userMessage },
      ],
      tools: [],
    });
  } catch {
    return [];
  }
  const text = response.content?.trim() ?? '';
  if (!text) return [];
  // 容忍模型偶发 markdown 围栏
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  let parsed: { hypotheses?: Array<{ product?: unknown; use?: unknown; basis?: unknown }> };
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed.hypotheses)) return [];
  const validProducts = new Set(args.products);
  const out: UseHypothesis[] = [];
  for (const h of parsed.hypotheses) {
    if (typeof h?.product !== 'string' || typeof h?.use !== 'string' || typeof h?.basis !== 'string') continue;
    if (!h.use.trim() || !h.basis.trim()) continue;
    // 产品名必须来自输入集——模型幻觉产品不接纳（防张冠李戴）
    const hProduct = h.product as string;
    const matched = validProducts.has(hProduct) ? hProduct : args.products.find((p) => hProduct.includes(p) || p.includes(hProduct));
    if (!matched) continue;
    if (out.some((existing) => existing.product === matched)) continue;
    out.push({ product: matched, hypothesizedUse: h.use.trim(), basis: h.basis.trim(), confidence: 'speculative' });
  }
  return out;
}

/** 持久化序列化——workspace record data 形态。 */
export function serializeHypotheses(hypotheses: UseHypothesis[]): Record<string, unknown> {
  return { schemaVersion: 1, hypotheses };
}

/** 读取解析——非法输入诚实降级为空集。 */
export function parseHypotheses(data: unknown): UseHypothesis[] {
  const rows = (data as { hypotheses?: unknown })?.hypotheses;
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (h): h is UseHypothesis =>
      Boolean(h) &&
      typeof (h as UseHypothesis).product === 'string' &&
      typeof (h as UseHypothesis).hypothesizedUse === 'string' &&
      typeof (h as UseHypothesis).basis === 'string' &&
      (h as UseHypothesis).confidence === 'speculative',
  );
}
