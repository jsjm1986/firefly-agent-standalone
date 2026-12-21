/** 元叙述括注剥离守卫测试（1.3②）——生产实样驱动。 */
import { describe, expect, it } from 'vitest';
import { isHollowAfterStrip, stripMetaNarrative } from '../src/workflows/meta-narrative-quality.js';

describe('元叙述括注剥离守卫', () => {
  it('生产实样：企业自述括注剥除，事实本体保留', () => {
    const r = stripMetaNarrative('企业自述为西南地区规模最大的新能源电动正三轮摩托车生产基地之一（企业自述，无第三方依据）');
    expect(r.strippedCount).toBe(1);
    expect(r.text).toBe('企业自述为西南地区规模最大的新能源电动正三轮摩托车生产基地之一');
    expect(isHollowAfterStrip(r.text)).toBe(false);
  });

  it('生产实样：待确认括注剥除', () => {
    const r = stripMetaNarrative('拥有摩托车整车一级生产资质（证书编号与有效期待确认）');
    expect(r.strippedCount).toBe(1);
    expect(r.text).toBe('拥有摩托车整车一级生产资质');
  });

  it('内容性括注保留：型号规格补充非元叙述', () => {
    const r = stripMetaNarrative('蜀战1.2m载货电动三轮车（额定载质量500kg，货厢长1.2m）');
    expect(r.strippedCount).toBe(0);
    expect(r.text).toContain('额定载质量500kg');
  });

  it('剥离后空壳判定：残余不足 4 字', () => {
    expect(isHollowAfterStrip('待确认')).toBe(true);
    expect(isHollowAfterStrip('')).toBe(true);
    expect(isHollowAfterStrip('整车出口')).toBe(false);
  });

  it('尾部孤立标点清理', () => {
    const r = stripMetaNarrative('产品覆盖 60 余款车型（未披露具体车型清单），含载货与载人系列');
    expect(r.text).toBe('产品覆盖 60 余款车型，含载货与载人系列');
  });

  it('零剥离文本完全原样——句末句号等标点是事实文本本体，非 dangling 残余', () => {
    const r = stripMetaNarrative('旧认证文件证明玻璃绝缘子适用于输电场景。');
    expect(r.strippedCount).toBe(0);
    expect(r.text).toBe('旧认证文件证明玻璃绝缘子适用于输电场景。');
  });
});
