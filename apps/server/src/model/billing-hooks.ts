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
 * 扣减结果 insufficient（并发下余额已被扣光）时事件不落库但调用已发生——
 * 该边缘以台账完整性为先，下一次调用会被闸拦截。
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

/** 成本折算（分）：输入/输出分段计价，不足 1 分按 1 分计（有真实 token 消耗即成本非零）。 */
export function costCentsOf(
  usage: ModelUsageRecord,
  price: { inputPricePerMillion: number; outputPricePerMillion: number } | undefined,
): number {
  if (!price) return 0;
  const dollars =
    (usage.promptTokens / 1_000_000) * price.inputPricePerMillion + (usage.completionTokens / 1_000_000) * price.outputPricePerMillion;
  const cents = Math.round(dollars * 100);
  return cents === 0 && usage.totalTokens > 0 && (price.inputPricePerMillion > 0 || price.outputPricePerMillion > 0) ? 1 : cents;
}

export function registerBillingHooks(deps: BillingHooksDeps): void {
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
      const ctx = currentMeteringContext();
      if (!ctx?.tenantId) return;
      const prices = await loadPrices();
      // provider 大小写归一：边界上报用显示名（DeepSeek/OpenAI），单价簿登记惯例小写——
      // 生产实证曾因此静默零成本（2026-12-19），归一为不区分大小写命中。
      const usageProvider = usage.provider.toLowerCase();
      const price = prices.find((p) => p.provider.toLowerCase() === usageProvider && usage.model.startsWith(p.model));
      const costCents = costCentsOf(usage, price);
      // enforcement 开关只影响调用前闸；记账始终进行（计量事实与扣费策略解耦）。
      await deps.metering.recordUsageWithDeduction({
        tenantId: ctx.tenantId,
        companyId: ctx.companyId ?? null,
        taskRunId: ctx.taskRunId ?? null,
        capability: ctx.capability,
        lane: ctx.lane ?? null,
        provider: usage.provider,
        model: usage.model,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        costCents,
      });
    },
  });
}
