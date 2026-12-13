/**
 * 套餐目录与配额扣减测试 —— 锁定旧系统 `billing/plans.js` / `billing/entitlements.js` 恢复语义：
 * 套餐数值/中文字段形状、订阅周期扣减、units 批量扣、先判后扣（超限不写计数）、
 * TRIALING/ACTIVE 状态归一、BILLING_ENFORCEMENT_ENABLED 与安玻租户豁免。
 */
import { describe, expect, it } from 'vitest';
import { PLAN_CATALOG, getPlan } from '../src/billing/plans.js';
import {
  QUOTA_EXEMPT_TENANT_ID,
  assertSubscriptionActive,
  consumeQuota,
  isSubscriptionActive,
  type UsageConsumptionStore,
  type UsageCounterLike,
  type SubscriptionLike,
  type PrincipalLike,
} from '../src/billing/entitlements.js';

describe('PLAN_CATALOG 套餐真值（对照旧 billing/plans.js）', () => {
  it('TRIAL：3人/200/100/20/全功能试用/TRIAL', () => {
    expect(PLAN_CATALOG['TRIAL']).toEqual({
      code: 'TRIAL',
      nameZh: '全功能试用',
      descriptionZh: '用于企业资料导入和完整闭环验证',
      memberLimit: 3,
      quotas: { AI_ACTION: 200, DISCOVERY_LEAD: 100, CONTENT_EXPORT: 20 },
      purchaseMode: 'TRIAL',
    });
  });
  it('STARTER：3人/500/300/50/起步版/SALES_ASSISTED', () => {
    expect(PLAN_CATALOG['STARTER']).toEqual({
      code: 'STARTER',
      nameZh: '起步版',
      descriptionZh: '适合首次建立海外开发流程的小型外贸团队',
      memberLimit: 3,
      quotas: { AI_ACTION: 500, DISCOVERY_LEAD: 300, CONTENT_EXPORT: 50 },
      purchaseMode: 'SALES_ASSISTED',
    });
  });
  it('GROWTH：10人/2000/1500/200/增长版', () => {
    expect(PLAN_CATALOG['GROWTH']).toEqual({
      code: 'GROWTH',
      nameZh: '增长版',
      descriptionZh: '适合持续获客、多人复核与内容运营的工厂',
      memberLimit: 10,
      quotas: { AI_ACTION: 2000, DISCOVERY_LEAD: 1500, CONTENT_EXPORT: 200 },
      purchaseMode: 'SALES_ASSISTED',
    });
  });
  it('SCALE：30人/10000/10000/1000/企业版', () => {
    expect(PLAN_CATALOG['SCALE']).toEqual({
      code: 'SCALE',
      nameZh: '企业版',
      descriptionZh: '适合多角色协同和高频海外开发',
      memberLimit: 30,
      quotas: { AI_ACTION: 10000, DISCOVERY_LEAD: 10000, CONTENT_EXPORT: 1000 },
      purchaseMode: 'SALES_ASSISTED',
    });
  });
  it('getPlan 大小写归一，未知键回退 TRIAL', () => {
    expect(getPlan('growth').code).toBe('GROWTH');
    expect(getPlan(null).code).toBe('TRIAL');
    expect(getPlan('NOPE').code).toBe('TRIAL');
  });
});

/** 与旧 memory-repository 一致的 check-then-increment 内存实现。 */
class MemoryUsageStore implements UsageConsumptionStore {
  counters = new Map<string, UsageCounterLike>();
  subscription: SubscriptionLike | null = null;
  consumeArgs: Array<{ metric: string; units: number; limit: number; periodStart: string; periodEnd: string }> = [];
  subscriptionReads = 0;

  async getActiveSubscription(_principal: PrincipalLike): Promise<SubscriptionLike | null> {
    this.subscriptionReads += 1;
    return this.subscription;
  }

  async consumeUsage(
    principal: PrincipalLike,
    metric: string,
    units: number,
    limit: number,
    periodStart: string,
    periodEnd: string,
  ): Promise<UsageCounterLike> {
    this.consumeArgs.push({ metric, units, limit, periodStart, periodEnd });
    const key = `${principal.tenantId}:${metric}:${periodStart}`;
    const existing = this.counters.get(key) ?? { tenantId: principal.tenantId, metric, periodStart, periodEnd, used: 0 };
    if ((existing.used as number) + units > limit) throw new Error('USAGE_LIMIT_EXCEEDED');
    const item = { ...existing, used: (existing.used as number) + units };
    this.counters.set(key, item);
    return item;
  }

  used(metric: string, periodStart: string): number {
    return (this.counters.get(`t1:${metric}:${periodStart}`)?.used as number) ?? 0;
  }
}

const principal = { tenantId: 't1', userId: 'u1' };
const periodStart = '2026-11-01T00:00:00.000Z';
const periodEnd = '2099-12-01T00:00:00.000Z';
const trialSubscription: SubscriptionLike = {
  planCode: 'TRIAL',
  status: 'TRIALING',
  currentPeriodStart: periodStart,
  currentPeriodEnd: periodEnd,
};

describe('consumeQuota 配额扣减语义', () => {
  it('按订阅周期（currentPeriodStart/End）扣减，不用自然月', async () => {
    const store = new MemoryUsageStore();
    store.subscription = { ...trialSubscription };
    const result = await consumeQuota(store, { principal, metric: 'AI_ACTION', enforcementEnabled: true });
    expect(result.used).toBe(1);
    expect(result.limit).toBe(200);
    expect(result.remaining).toBe(199);
    // 关键断言：传给存储的周期边界来自订阅，而非自然月 key（如 2026-11）
    expect(store.consumeArgs[0]).toMatchObject({ periodStart, periodEnd });
    expect(store.consumeArgs[0]?.periodStart).not.toMatch(/^\d{4}-\d{2}$/);
  });

  it('支持一次扣 units（DISCOVERY_LEAD 按 targetCount 批量扣）', async () => {
    const store = new MemoryUsageStore();
    store.subscription = { ...trialSubscription };
    const result = await consumeQuota(store, { principal, metric: 'DISCOVERY_LEAD', units: 30, enforcementEnabled: true });
    expect(result.used).toBe(30);
    expect(result.limit).toBe(100);
    expect(result.remaining).toBe(70);
    expect(store.consumeArgs[0]?.units).toBe(30);
  });

  it('先判断后扣减：used + units > limit 时抛 429 USAGE_LIMIT_EXCEEDED 且不写计数', async () => {
    const store = new MemoryUsageStore();
    store.subscription = { ...trialSubscription };
    // TRIAL DISCOVERY_LEAD limit = 100；先扣 99，再批量扣 2 → 99+2 > 100 拒绝
    await consumeQuota(store, { principal, metric: 'DISCOVERY_LEAD', units: 99, enforcementEnabled: true });
    const error = await consumeQuota(store, { principal, metric: 'DISCOVERY_LEAD', units: 2, enforcementEnabled: true }).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 429, code: 'USAGE_LIMIT_EXCEEDED' });
    expect((error as Error).message).toBe('全功能试用的本周期用量已达上限');
    expect((error as { details: unknown }).details).toEqual({ metric: 'DISCOVERY_LEAD', limit: 100 });
    // 计数未被超额请求占用：仍为 99，之后扣 1 成功
    expect(store.used('DISCOVERY_LEAD', periodStart)).toBe(99);
    const retry = await consumeQuota(store, { principal, metric: 'DISCOVERY_LEAD', units: 1, enforcementEnabled: true });
    expect(retry.used).toBe(100);
  });

  it('无订阅 → 402 SUBSCRIPTION_REQUIRED（旧文案）', async () => {
    const store = new MemoryUsageStore();
    const error = await consumeQuota(store, { principal, metric: 'AI_ACTION', enforcementEnabled: true }).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 402, code: 'SUBSCRIPTION_REQUIRED' });
    expect((error as Error).message).toBe('订阅已失效，请联系企业管理员');
  });

  it('订阅状态归一：小写 trialing/active 有效，CANCELLED/过期无效', async () => {
    const store = new MemoryUsageStore();
    store.subscription = { ...trialSubscription, status: 'trialing' };
    await expect(consumeQuota(store, { principal, metric: 'AI_ACTION', enforcementEnabled: true })).resolves.toMatchObject({ used: 1 });
    const store2 = new MemoryUsageStore();
    store2.subscription = { ...trialSubscription, status: 'active' };
    await expect(consumeQuota(store2, { principal, metric: 'AI_ACTION', enforcementEnabled: true })).resolves.toMatchObject({ used: 1 });
    const store3 = new MemoryUsageStore();
    store3.subscription = { ...trialSubscription, status: 'CANCELLED' };
    await expect(consumeQuota(store3, { principal, metric: 'AI_ACTION', enforcementEnabled: true })).rejects.toMatchObject({
      code: 'SUBSCRIPTION_REQUIRED',
    });
    const store4 = new MemoryUsageStore();
    store4.subscription = { ...trialSubscription, currentPeriodEnd: '2020-01-01T00:00:00.000Z' };
    await expect(consumeQuota(store4, { principal, metric: 'AI_ACTION', enforcementEnabled: true })).rejects.toMatchObject({
      code: 'SUBSCRIPTION_REQUIRED',
    });
  });

  it('BILLING_ENFORCEMENT_ENABLED 关闭（enforcementEnabled=false）→ 豁免，不读写存储', async () => {
    const store = new MemoryUsageStore();
    const result = await consumeQuota(store, { principal, metric: 'AI_ACTION', enforcementEnabled: false });
    expect(result).toMatchObject({ allowed: true, exempt: true });
    expect(store.subscriptionReads).toBe(0);
    expect(store.consumeArgs).toHaveLength(0);
  });

  it('安玻演练租户豁免，不读写存储', async () => {
    const store = new MemoryUsageStore();
    const result = await consumeQuota(store, {
      principal: { tenantId: QUOTA_EXEMPT_TENANT_ID, userId: 'u' },
      metric: 'AI_ACTION',
      enforcementEnabled: true,
    });
    expect(result).toMatchObject({ allowed: true, exempt: true });
    expect(store.subscriptionReads).toBe(0);
    expect(store.consumeArgs).toHaveLength(0);
    expect(QUOTA_EXEMPT_TENANT_ID).toBe('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
  });

  it('存储层非配额错误原样上抛，不包装', async () => {
    const store = new MemoryUsageStore();
    store.subscription = { ...trialSubscription };
    store.consumeUsage = async () => {
      throw new Error('DB_CONNECTION_LOST');
    };
    await expect(consumeQuota(store, { principal, metric: 'AI_ACTION', enforcementEnabled: true })).rejects.toThrowError(
      'DB_CONNECTION_LOST',
    );
  });

  it('GROWTH 套餐配额数值参与扣减（AI_ACTION 2000）', async () => {
    const store = new MemoryUsageStore();
    store.subscription = { ...trialSubscription, planCode: 'GROWTH', status: 'ACTIVE' };
    const result = await consumeQuota(store, { principal, metric: 'AI_ACTION', units: 2000, enforcementEnabled: true });
    expect(result.used).toBe(2000);
    expect(result.remaining).toBe(0);
    await expect(consumeQuota(store, { principal, metric: 'AI_ACTION', enforcementEnabled: true })).rejects.toMatchObject({
      code: 'USAGE_LIMIT_EXCEEDED',
    });
  });
});

describe('isSubscriptionActive / assertSubscriptionActive', () => {
  it('TRIALING/ACTIVE 大写有效，其他状态无效', () => {
    expect(isSubscriptionActive({ status: 'TRIALING', currentPeriodEnd: periodEnd })).toBe(true);
    expect(isSubscriptionActive({ status: 'ACTIVE', currentPeriodEnd: periodEnd })).toBe(true);
    expect(isSubscriptionActive({ status: 'PAST_DUE', currentPeriodEnd: periodEnd })).toBe(false);
    expect(isSubscriptionActive(null)).toBe(false);
  });
  it('assertSubscriptionActive：安玻租户豁免，其余无效订阅抛 402', () => {
    expect(() => assertSubscriptionActive(null, QUOTA_EXEMPT_TENANT_ID)).not.toThrow();
    expect(() => assertSubscriptionActive(null, 'other')).toThrowError(
      expect.objectContaining({ statusCode: 402, code: 'SUBSCRIPTION_REQUIRED' }),
    );
    expect(() => assertSubscriptionActive({ status: 'ACTIVE', currentPeriodEnd: periodEnd }, 'other')).not.toThrow();
  });
});
