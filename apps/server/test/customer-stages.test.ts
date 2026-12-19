/** FE-06 阶段词汇归口：共享五段枚举唯一、旧写法读取归一、样品段分类证据闸。 */
import { describe, expect, it } from 'vitest';
import { CUSTOMER_STAGES, normalizeCustomerStage } from '@firefly/shared';

describe('客户池阶段枚举归口（FE-06）', () => {
  it('定版五段且顺序固定', () => {
    expect([...CUSTOMER_STAGES]).toEqual(['待首次触达', '多渠道跟进中', '高意向报价', '样品测试中', '已成交复购']);
  });

  it('旧四段写法读取归一，存量数据免迁移', () => {
    expect(normalizeCustomerStage('高意向/报价中')).toBe('高意向报价');
    expect(normalizeCustomerStage('已成交/复购')).toBe('已成交复购');
    expect(normalizeCustomerStage('待首次触达')).toBe('待首次触达');
    expect(normalizeCustomerStage('样品测试中')).toBe('样品测试中');
    expect(normalizeCustomerStage('不存在阶段')).toBeUndefined();
    expect(normalizeCustomerStage(undefined)).toBeUndefined();
    expect(normalizeCustomerStage('  多渠道跟进中  ')).toBe('多渠道跟进中');
  });

  it('导入分类正则：样品证据进样品段且不与成交段混淆', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/workflows/customer-import.ts', import.meta.url), 'utf8');
    // 结构核验：导入链不再持有本地四段枚举，统一引用共享常量
    expect(src).not.toContain("'高意向/报价中'");
    expect(src).not.toContain("'已成交/复购'");
    expect(src).toContain('CUSTOMER_STAGES');
    expect(src).toContain('hasSampleEvidence');
    // 成交证据闸仍否决「样品/意向冒充成交」语义（文档纪律保留）
    expect(src).toContain('hasOrderEvidence');
  });

  it('AI 建议词表同步五段', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/workflows/customer-import.ts', import.meta.url), 'utf8');
    expect(src).toContain('五选一');
    expect(src).toContain('样品测试中');
  });

  it('英文样品证据真实命中（backspace 控制符事故回归锁）', async () => {
    // 事故回顾：正则中 \b 曾被写成字面 U+0008 控制字符——sample 系英文证据永不命中，
    // 规则建议与 AI 建议两链同步静默死亡。行为级断言防静态检查绕过。
    const { hasSampleEvidence } = await import('../src/workflows/customer-import.js');
    for (const text of [
      'samples sent last week',
      'sample approved by buyer',
      'sample testing in progress',
      'Samples received and confirmed',
    ]) {
      expect(hasSampleEvidence(text), `证据「${text}」应命中`).toBe(true);
    }
    // 中文证据保持命中
    expect(hasSampleEvidence('样品已收到，客户确认中')).toBe(true);
    expect(hasSampleEvidence('上周已寄样')).toBe(true);
    // 否定语义不命中
    expect(hasSampleEvidence('no sample needed')).toBe(false);
  });
});
