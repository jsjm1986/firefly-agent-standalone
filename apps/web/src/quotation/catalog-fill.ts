/**
 * 底价表一键填入的合并裁决。
 *
 * 设计契约：一键填入是「补价补参」而非「覆盖重写」——
 * 用户已在表单录入的商业决定（数量）优先于底价表模板值，
 * 底价表的起订量只在用户尚未填写数量时兜底。
 */

/** 数量裁决：用户已录入正数则保留；留空、零负或非法输入以起订量兜底。 */
export function resolveCatalogFillQuantity(existingRaw: string | undefined, moq: number): number {
  const trimmed = (existingRaw ?? '').trim();
  if (trimmed) {
    const existing = Number(trimmed);
    if (Number.isFinite(existing) && existing > 0) return existing;
  }
  return Math.max(1, moq);
}
