/**
 * 账单汇总存储层聚合（安全终审 Wave 2）。
 *
 * 事故背景：账单页 30 天消耗曾靠 listEvents 拉行汇总且 500 条封顶——
 * 消费越多显示越少，重度用户的账单数字系统性偏小（钱的说谎）。
 * 聚合必须在存储层完成（SUM/GROUP BY），本测试锁死超封顶语义。
 */
import { describe, expect, it } from 'vitest';
import { createMemoryMeteringStore } from '../src/model/metering.js';

describe('账单汇总聚合', () => {
  it('600 条事件全额汇总——500 条封顶语义已死', async () => {
    const store = createMemoryMeteringStore();
    const since = new Date(Date.now() - 3600_000).toISOString();
    for (let i = 0; i < 600; i += 1) {
      await store.recordUsageWithDeduction({
        tenantId: 't1',
        capability: i % 2 === 0 ? 'discovery' : 'reply',
        provider: 'DeepSeek',
        model: 'deepseek-chat',
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        costCents: 1,
      });
    }
    const summary = await store.summarizeUsage('t1', since);
    expect(summary.calls).toBe(600);
    expect(summary.costCents).toBe(600);
    expect(summary.totalTokens).toBe(9000);
    const discovery = summary.byCapability.find((r) => r.capability === 'discovery');
    expect(discovery?.calls).toBe(300);
    expect(summary.byCapability).toHaveLength(2);
  });

  it('since 之前的事件不计入汇总', async () => {
    const store = createMemoryMeteringStore();
    await store.recordUsageWithDeduction({
      tenantId: 't1',
      capability: 'discovery',
      provider: 'DeepSeek',
      model: 'm',
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
      costCents: 5,
    });
    const future = new Date(Date.now() + 3600_000).toISOString();
    const summary = await store.summarizeUsage('t1', future);
    expect(summary.calls).toBe(0);
    expect(summary.costCents).toBe(0);
  });
});
