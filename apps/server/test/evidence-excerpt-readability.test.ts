import { describe, expect, it } from 'vitest';
import { machineishExcerpt, readableExcerpt } from '../src/tools/ui-blocks.js';

// 生产库真实样本：UN Comtrade 证据的 sourceExcerpt 是 JSON 验证锚切片，
// 而 claim 是模型生成的人话摘要。修复前纸面渲染 JSON 碎片，客户不可读。
describe('证据摘录可读性：机器格式 JSON 切片不上纸面', () => {
  const jsonFragments = [
    '"netWgt":32753184.0,"isNetWgtEstimated":false,"grossWgt":0.0,"isGrossWgtEstimated":false,"cifvalue":100123334.297',
    '"cifvalue":64993010.109,"fobvalue":null,"primaryValue":64993010.109,"legacyEstimationFlag":0',
    '{"netWgt":32753184.0,"cifvalue":100123334.297}',
    '[{"reporterCode":682,"period":2024}]',
  ];
  const humanProse = [
    'Total imports of Glass Electrical Insulators to Saudi Arabia in 2024 amounted to US$100.12M or 32.75 Ktons.',
    '供应商须在平台完成注册并提交体系证书，审核周期约 15 个工作日。',
    'The bidder shall provide type test reports according to IEC 60383.',
    '2024 年沙特阿拉伯进口 HS 854610 玻璃制电气绝缘子 100,123,334.30 美元（CIF）。',
  ];

  it('JSON 片段识别为机器格式', () => {
    for (const fragment of jsonFragments) {
      expect(machineishExcerpt(fragment), fragment.slice(0, 40)).toBe(true);
    }
  });

  it('自然语言摘录（含中英混排与引号）不误判', () => {
    for (const prose of humanProse) {
      expect(machineishExcerpt(prose), prose.slice(0, 40)).toBe(false);
    }
  });

  it('readableExcerpt 拦截机器格式、放行自然语言', () => {
    expect(readableExcerpt(jsonFragments[0])).toBeUndefined();
    expect(readableExcerpt(humanProse[0])).toBe(humanProse[0]);
    expect(readableExcerpt(undefined)).toBeUndefined();
    expect(readableExcerpt(null)).toBeUndefined();
    expect(readableExcerpt('')).toBeUndefined();
  });

  it('单个键值对不足以误判——引语中含个别冒号结构仍属自然语言', () => {
    expect(machineishExcerpt('采购负责人 "demand": 需要核对')).toBe(false);
  });
});
