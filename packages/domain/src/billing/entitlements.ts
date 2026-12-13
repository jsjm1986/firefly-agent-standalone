/**
 * 套餐权益与配额扣减 —— 逐行语义移植自旧系统 `billing/entitlements.js`（审计修复）。中文错误文案原样保留。
 *
 * 恢复的旧语义：
 * 1. 订阅状态认 `TRIALING/ACTIVE`（大写；存储层返回值在 domain 侧做大小写归一兼容）；
 * 2. 配额周期用 `subscription.currentPeriodStart/End`（订阅周期），不再用自然月；
 * 3. 支持一次扣 `units`（调用方按批量大小传入，例如 DISCOVERY_LEAD 按 targetCount 批量扣）；
 * 4. 先判断后扣减：存储层 `consumeUsage` 原子执行 check-and-increment，
 *    `used + units > limit` 时不写计数并抛纯 `Error('USAGE_LIMIT_EXCEEDED')`，
 *    本层捕获后转 AppError（旧 memory/postgres-repository 均为该语义，
 *    apps/server 的 Repository.consumeUsage 签名与此一致，可直接适配注入）；
 * 5. `BILLING_ENFORCEMENT_ENABLED` 关闭时不做任何扣减（旧文件读 context.env，本层由调用方显式传入）；
 * 6. 安玻演练租户豁免保留。
 *
 * 【与旧系统的唯一偏差】旧系统在配额用尽时抛 429 USAGE_LIMIT_EXCEEDED；
 * 错误码忠实旧系统真值：429 USAGE_LIMIT_EXCEEDED（不动计数语义完全一致）。
 */
import { AppError } from '../errors.js';
import { getPlan, type UsageMetric } from './plans.js';

/** 安玻演练租户豁免配额。注意：与 CLAUDE.md 文档中 `eeeee-eee-...` 的简写不同，真实代码使用完整 UUID。 */
export const QUOTA_EXEMPT_TENANT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

/** 订阅有效状态（旧 repository 过滤条件，大写）。 */
export const ACTIVE_SUBSCRIPTION_STATUSES = ['TRIALING', 'ACTIVE'] as const;

export interface SubscriptionLike {
  planCode?: string | null;
  status?: string | null;
  currentPeriodStart?: string | Date | null;
  currentPeriodEnd?: string | Date | null;
}

export interface UsageCounterLike {
  metric: string;
  used: number;
  periodStart?: string;
  periodEnd?: string;
  [key: string]: unknown;
}

export interface PrincipalLike {
  tenantId: string;
  [key: string]: unknown;
}

/**
 * 配额存储契约 —— 与旧 repository 及 apps/server `Repository` 同名方法对齐：
 * - `getActiveSubscription` 返回当前有效订阅（无则 null）；
 * - `consumeUsage` 必须原子执行「先判断后扣减」：used + units > limit 时
 *   不写计数并抛 `Error('USAGE_LIMIT_EXCEEDED')`。
 * 两步（读用量→判断→递增）实现存在并发竞态，不符合契约；存储实现必须保证原子性
 * （memory 单线程 Map 天然原子；postgres 用 INSERT ... ON CONFLICT ... WHERE 条件更新）。
 */
export interface UsageConsumptionStore {
  getActiveSubscription(principal: PrincipalLike): Promise<SubscriptionLike | null>;
  consumeUsage(
    principal: PrincipalLike,
    metric: string,
    units: number,
    limit: number,
    periodStart: string,
    periodEnd: string,
  ): Promise<UsageCounterLike>;
}

/** 订阅是否有效：状态归一化为大写后须为 TRIALING/ACTIVE，且 currentPeriodEnd 未过期。 */
export function isSubscriptionActive(subscription: SubscriptionLike | null | undefined, now = Date.now()): boolean {
  if (!subscription) return false;
  const status = String(subscription.status ?? '').toUpperCase();
  if (!(ACTIVE_SUBSCRIPTION_STATUSES as readonly string[]).includes(status)) return false;
  if (subscription.currentPeriodEnd && new Date(subscription.currentPeriodEnd).getTime() <= now) return false;
  return true;
}

/** 订阅必须为 TRIALING/ACTIVE 且未过期；安玻演练租户豁免。 */
export function assertSubscriptionActive(subscription: SubscriptionLike | null | undefined, tenantId?: string): void {
  if (tenantId === QUOTA_EXEMPT_TENANT_ID) return;
  if (!isSubscriptionActive(subscription)) {
    throw new AppError(402, 'SUBSCRIPTION_REQUIRED', '订阅已失效，请联系企业管理员');
  }
}

export interface ConsumeQuotaResult {
  allowed: true;
  /** 豁免（未开启计费强制或安玻演练租户）时不读存计数，exempt 为 true。 */
  exempt: boolean;
  used: number;
  limit: number;
  remaining: number;
}

/**
 * 扣减配额（旧 `consumeEntitlement` 语义）：
 * 1. `enforcementEnabled` 为 false（对应旧 env.BILLING_ENFORCEMENT_ENABLED 未开启）或命中安玻演练租户 → 直接放行，不读写存储；
 * 2. 无有效订阅 → 402 SUBSCRIPTION_REQUIRED；
 * 3. 按订阅周期原子扣减 units；超限时不写计数，抛 429 USAGE_LIMIT_EXCEEDED（旧系统真值）。
 */
export async function consumeQuota(
  store: UsageConsumptionStore,
  opts: {
    principal: PrincipalLike;
    metric: UsageMetric;
    /** 一次扣减的单位数，默认 1；DISCOVERY_LEAD 场景调用方按 targetCount 批量传入。 */
    units?: number;
    /** 对应旧 env.BILLING_ENFORCEMENT_ENABLED；调用方必须显式接线，不设默认，避免静默关闭计费。 */
    enforcementEnabled: boolean;
  },
): Promise<ConsumeQuotaResult> {
  if (!opts.enforcementEnabled || opts.principal.tenantId === QUOTA_EXEMPT_TENANT_ID) {
    return { allowed: true, exempt: true, used: 0, limit: Number.POSITIVE_INFINITY, remaining: Number.POSITIVE_INFINITY };
  }
  const subscription = await store.getActiveSubscription(opts.principal);
  if (!isSubscriptionActive(subscription)) {
    throw new AppError(402, 'SUBSCRIPTION_REQUIRED', '订阅已失效，请联系企业管理员');
  }
  const plan = getPlan(subscription?.planCode ?? null);
  const limit = plan.quotas[opts.metric];
  const units = opts.units ?? 1;
  try {
    const counter = await store.consumeUsage(
      opts.principal,
      opts.metric,
      units,
      limit,
      String(subscription?.currentPeriodStart ?? ''),
      String(subscription?.currentPeriodEnd ?? ''),
    );
    return { allowed: true, exempt: false, used: counter.used, limit, remaining: Math.max(0, limit - counter.used) };
  } catch (error) {
    if (error instanceof Error && error.message === 'USAGE_LIMIT_EXCEEDED') {
      throw new AppError(429, 'USAGE_LIMIT_EXCEEDED', `${plan.nameZh}的本周期用量已达上限`, { metric: opts.metric, limit });
    }
    throw error;
  }
}
