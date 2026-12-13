import type { SourceChunk } from '../db/types.js';

type Passage = Pick<SourceChunk, 'sourceId' | 'ordinal' | 'content'>;
const evidence = /证书|认证|有效期|标准编号|适用范围|型式试验|certificate|valid until|ISO\s*\d|IEC\s*\d/i;
const uses =
  /适用|用途|应用|型号|用于|application|designed for|specification|capacity|产能|交期|服务范围|交付|验收|适用客户|解决方案|服务场景|授权|渠道|案例|目标市场|deliverables|service level|distributor|buyer|market/i;

/** 同一片段只计一次。优先保留来源覆盖、证据位置及长文件尾页，再均匀补齐正文。 */
export function profilePassages(chunks: Passage[], incomplete: string[], budget = 240_000): Passage[] {
  const groups = new Map<string, Passage[]>();
  for (const part of chunks) {
    const list = groups.get(part.sourceId) ?? [];
    list.push(part);
    groups.set(part.sourceId, list);
  }
  const ranked: Array<{ part: Passage; boundary: boolean; score: number; position: number }> = [];
  for (const list of groups.values()) {
    list.sort((a, b) => a.ordinal - b.ordinal);
    const stride = Math.max(1, Math.round(list.length / Math.max(1, Math.floor(60 / groups.size))));
    for (const [i, part] of list.entries()) {
      const position = part.content.search(evidence);
      const use = part.content.search(uses);
      const related = incomplete.some((product) => part.content.includes(product));
      const score =
        (i === 0 ? 100 : i === list.length - 1 ? 80 : i % stride === 0 ? 15 : 0) +
        (position >= 0 ? 65 : 0) +
        (use >= 0 ? 35 : 0) +
        (related ? 50 : 0);
      ranked.push({
        part,
        boundary: i === 0 || i === list.length - 1,
        score,
        position: position >= 0 ? position : use >= 0 ? use : i ? part.content.length : 0,
      });
    }
  }
  ranked.sort((a, b) => Number(b.boundary) - Number(a.boundary) || b.score - a.score);
  const limit = Math.max(100, groups.size * 3);
  const selected = ranked.slice(0, limit);
  // 短文档未用完的份额均分给长文档。若内容本身未达到预算，保留完整原文。
  let available = Math.max(0, budget);
  let count = selected.length;
  const widths = new Map<Passage, number>();
  for (const { part } of [...selected].sort((a, b) => a.part.content.length - b.part.content.length)) {
    const width = Math.min(part.content.length, Math.floor(available / count--));
    widths.set(part, width);
    available -= width;
  }
  for (const item of ranked.slice(limit)) {
    if (!available) break;
    const width = Math.min(available, item.part.content.length);
    widths.set(item.part, width);
    selected.push(item);
    available -= width;
  }
  return selected.flatMap(({ part, position }) => {
    const width = widths.get(part)!;
    const offset = Math.min(part.content.length - width, Math.max(0, position - Math.floor(width / 3)));
    return width ? [{ sourceId: part.sourceId, ordinal: part.ordinal, content: part.content.slice(offset, offset + width) }] : [];
  });
}
