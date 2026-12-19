/**
 * BE-12 · 计费钩子装配：把 shared 的模块级钩子接到计量存储与单价簿。
 *
 * 调用前闸 assertModelCallAllowed：
 * - enforcement 关闭（env.BILLING_ENFORCEMENT_ENABLED 缺省/false）→ 放行，仅计量；
 * - 无 ALS 租户上下文（系统内部非租户调用，如部署级探测）→ 放行不计费；
 * - 余额 <= 0 → 402 INSUFFICIENT_BALANCE（不足一次调用成本宁缺毋滥）。
 *
 * 用量上报 recordUsage：按单价簿折算成本（无单价登记则成本记 0 并如实缺省——
 * 计量事件仍有 tokens 事实，账单不因单价缺失而虚构金额），原子扣减落库。
 * 余额允许为负：并发窗口的超扣如实入账，下一次调用被闸拦截。
 * 写库失败不击沉业务调用但绝不静默——onError 节流上报告警。
 */
import { AppError, setModelBillingHooks, type ModelUsageRecord } from '@firefly/shared';
import type { MeteringStore } from './metering.js';
import { currentMeteringContext } from './metering.js';
import type { ModelPriceBook } from './price-book.js';

export type BillingHooksDeps = {
  metering: MeteringStore;
  priceBook?: ModelPriceBook;
  enforcementEnabled: boolean;
  /** 单价缓存毫秒数（单价簿低频变更）。 */
  priceCacheMs?: number;
  onError?: (error: unknown) => void;
};

/** 成本折算（分）：
 * - token 事件：输入/输出分段计价，不足 1 分按 1 分计（有真实 token 消耗即成本非零）；
 * - 时长事件（转写）：按分钟单价折算，不足 1 分按 1 分计；
 * - 非 USD 单价行拒绝折算（成本记零如实缺省）——无汇率机制的换算即虚构。 */
export function costCentsOf(
  usage: ModelUsageRecord,
  price:
    | {
        inputPricePerMillion: number;
        outputPricePerMillion: number;
        pricePerMinute?: number | null;
        pricePerCall?: number | null;
        currency?: string;
      }
    | undefined,
): number {
  if (!price) return 0;
  if (price.currency && price.currency !== 'USD') return 0;
  // 按次计费：Search/Fetch 类工具 API 无 token usage，按调用次数折算。
  if (usage.callCount != null && usage.callCount > 0 && price.pricePerCall) {
    const cents = Math.round(usage.callCount * price.pricePerCall * 100);
    return Math.max(1, cents);
  }
  if (usage.durationSeconds != null && usage.durationSeconds > 0 && price.pricePerMinute) {
    const cents = Math.round((usage.durationSeconds / 60) * price.pricePerMinute * 100);
    return Math.max(1, cents);
  }
  const dollars =
    (usage.promptTokens / 1_000_000) * price.inputPricePerMillion + (usage.completionTokens / 1_000_000) * price.outputPricePerMillion;
  const cents = Math.round(dollars * 100);
  return cents === 0 && usage.totalTokens > 0 && (price.inputPricePerMillion > 0 || price.outputPricePerMillion > 0) ? 1 : cents;
}

export function registerBillingHooks(deps: BillingHooksDeps): { invalidatePriceCache: () => void } {
  let priceCache: { at: number; rows: Awaited<ReturnType<ModelPriceBook['list']>> } | null = null;
  const loadPrices = async () => {
    if (!deps.priceBook) return [];
    const now = Date.now();
    if (priceCache && now - priceCache.at < (deps.priceCacheMs ?? 300_000)) return priceCache.rows;
    try {
      const rows = await deps.priceBook.list();
      priceCache = { at: now, rows };
      return rows;
    } catch (error) {
      deps.onError?.(error);
      return priceCache?.rows ?? [];
    }
  };

  let lastRecordErrorAt = 0;
  let recordFailureCount = 0;

  setModelBillingHooks({
    async assertModelCallAllowed() {
      if (!deps.enforcementEnabled) return;
      const ctx = currentMeteringContext();
      if (!ctx?.tenantId) return;
      const balance = await deps.metering.readBalanceCents(ctx.tenantId);
      if (balance <= 0) {
        throw new AppError(402, 'INSUFFICIENT_BALANCE', '企业余额不足，请联系管理员充值后继续使用 AI 能力');
      }
    },
    async recordUsage(usage) {
      // 计量写库失败不击沉业务调用，但绝不静默——持续性故障（PG 断/迁移缺/类型错）
      // 意味着全员免费跑且无账，必须留痕。onError 接线到 server 日志，节流防刷屏。
      try {
        const ctx = currentMeteringContext();
        if (!ctx?.tenantId) return;
        const prices = await loadPrices();
        // provider 大小写归一：边界上报用显示名（DeepSeek/OpenAI），单价簿登记惯例小写——
        // 生产实证曾因此静默零成本（2026-12-19），归一为不区分大小写命中。
        const usageProvider = usage.provider.toLowerCase();
        // longest-prefix-first：登记 gpt-4o 与 gpt-4o-mini 两行时，usage 为 gpt-4o-mini
        // 必须命中 mini 行——first-hit 会被字母序靠前的短前缀遮蔽错价（审查实证约 16 倍）。
        const price = prices
          .filter((p) => p.provider.toLowerCase() === usageProvider && usage.model.startsWith(p.model))
          .sort((a, b) => b.model.length - a.model.length)[0];
        const costCents = costCentsOf(usage, price);
        // usage 清洗：负数 tokens 会经扣减无中生有增加余额，NaN/小数使 int4 写入失败静默丢账。
        const clean = (n: number) => Math.max(0, Math.round(Number.isFinite(n) ? n : 0));
        // enforcement 开关只影响调用前闸；记账始终进行（计量事实与扣费策略解耦）。
        await deps.metering.recordUsageWithDeduction({
          tenantId: ctx.tenantId,
          companyId: ctx.companyId ?? null,
          taskRunId: ctx.taskRunId ?? null,
          capability: ctx.capability,
          lane: ctx.lane ?? null,
          provider: usage.provider,
          model: usage.model,
          promptTokens: clean(usage.promptTokens),
          completionTokens: clean(usage.completionTokens),
          totalTokens: clean(usage.totalTokens),
          durationSeconds:
            usage.durationSeconds != null && Number.isFinite(usage.durationSeconds) && usage.durationSeconds > 0
              ? usage.durationSeconds
              : null,
          callCount:
            usage.callCount != null && Number.isFinite(usage.callCount) && usage.callCount > 0 ? Math.round(usage.callCount) : null,
          costCents,
        });
        recordFailureCount = 0;
      } catch (error) {
        recordFailureCount += 1;
        // 每分钟最多上报告警一次：持续故障可见，但不刷屏。
        const now = Date.now();
        if (now - lastRecordErrorAt > 60_000) {
          lastRecordErrorAt = now;
          deps.onError?.(error);
        }
      }
    },
  });
  // 单价登记后须即时失效缓存——否则登记后最多 5 分钟仍按旧（可能为空）单价折算，
  // 文档推荐的上线次序（先计量空转→登记单价）会在此窗口漏计费。
  return {
    invalidatePriceCache() {
      priceCache = null;
    },
  };
}
