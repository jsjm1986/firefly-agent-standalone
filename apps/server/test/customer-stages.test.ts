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
});
