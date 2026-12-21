/** 用途事实质量闸单测——生产实样驱动（联恺案三条重言式）+ 合法用途反例保护。 */
import { describe, expect, it } from 'vitest';
import { isTautologicalUseFact } from '../src/workflows/use-fact-quality.js';

describe('isTautologicalUseFact（零信息重言式判别）', () => {
  it('生产实样三条重言式全拦截（联恺案）', () => {
    expect(isTautologicalUseFact('Human Centric Lighting（以人为本照明）用于以人为本的照明场景。')).toBe(true);
    expect(isTautologicalUseFact('Energy Management（能源管理）用于能源管理场景。')).toBe(true);
    expect(isTautologicalUseFact('Comfort Air（舒适空气）用于空气舒适性相关场景。')).toBe(true);
  });

  it('变体重言式：领域/方面/中 尾缀形态同样零信息', () => {
    expect(isTautologicalUseFact('电动窗帘电机用于电动窗帘的驱动。')).toBe(true);
    expect(isTautologicalUseFact('LED照明灯具用于照明领域。')).toBe(true);
  });

  it('合法用途永不拦截：实质场景信息残余充足', () => {
    expect(isTautologicalUseFact('电动三轮车用于城乡短途货运与配送。')).toBe(false);
    expect(isTautologicalUseFact('载货三轮车适用于冷链城市配送与夜间作业。')).toBe(false);
    expect(isTautologicalUseFact('LED灯具用于室内商业照明尤其是超市与办公空间。')).toBe(false);
    expect(isTautologicalUseFact('LED照明用于商业照明改造。')).toBe(false);
  });

  it('非「用于」形状不归本闸', () => {
    expect(isTautologicalUseFact('产品主要应用于仓储物流')).toBe(false);
    expect(isTautologicalUseFact('能源管理系统')).toBe(false);
  });

  it('用途部分过短（<4 字）不属重言式管辖', () => {
    expect(isTautologicalUseFact('电机用于驱动。')).toBe(false);
  });
});
