/**
 * 行为锁：底价表一键填入不得覆盖用户已录入的数量（2026-12-23 实证缺陷——
 * 用户先填 2000 再一键带入价格，数量被起订量 1 冲掉，商业输入静默丢失）。
 */
import { describe, expect, it } from 'vitest';
import { resolveCatalogFillQuantity } from './catalog-fill';

describe('resolveCatalogFillQuantity 一键填入数量裁决', () => {
  it('用户已录入的数量原样保留，不被起订量覆盖', () => {
    expect(resolveCatalogFillQuantity('2000', 1)).toBe(2000);
  });

  it('用户数量低于起订量也不篡改——商业决定权在用户', () => {
    expect(resolveCatalogFillQuantity('100', 500)).toBe(100);
  });

  it('数量留空时以起订量兜底', () => {
    expect(resolveCatalogFillQuantity(undefined, 500)).toBe(500);
    expect(resolveCatalogFillQuantity('', 500)).toBe(500);
    expect(resolveCatalogFillQuantity('   ', 500)).toBe(500);
  });

  it('非法或零负输入以起订量兜底', () => {
    expect(resolveCatalogFillQuantity('abc', 500)).toBe(500);
    expect(resolveCatalogFillQuantity('0', 500)).toBe(500);
    expect(resolveCatalogFillQuantity('-3', 500)).toBe(500);
  });

  it('起订量自身非法时至少为 1', () => {
    expect(resolveCatalogFillQuantity(undefined, 0)).toBe(1);
  });
});
