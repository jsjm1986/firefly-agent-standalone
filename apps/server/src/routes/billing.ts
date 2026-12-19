/**
 * BE-12 · 余额制计量计费端点。
 *
 * GET  /billing          —— 租户视图：余额 + 近期计量事件（三级归属）+ 台账流水。
 * POST /billing/recharge —— 充值/调整（OWNER/ADMIN；金额正负皆可，负为调减，note 必填留痕）。
 * GET  /billing/export   —— 账单导出 CSV（since/until 区间，按事件逐行+合计行）。
 *
 * 金额单位一律「分」整数——浮点货币是计费系统万恶之源。
 * 视图按租户隔离：authenticate 的 principal tenantId 即边界，无跨租户参数。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { MeteringStore } from '../model/metering.js';
import { authenticate, requireRole } from '../auth/index.js';

export type BillingRoutesDeps = {
  metering: MeteringStore;
};

const centsToDisplay = (cents: number) => (cents / 100).toFixed(2);

export function registerBillingRoutes(app: FastifyInstance, deps: BillingRoutesDeps) {
  app.get('/api/v1/billing', { preHandler: authenticate }, async (request) => {
    const tenantId = request.user.tenantId;
    const query = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(request.query);
    const [balance, events, transactions] = await Promise.all([
      deps.metering.getBalanceView(tenantId),
      deps.metering.listEvents(tenantId, { limit: query.limit }),
      deps.metering.listTransactions(tenantId, 100),
    ]);
    // 汇总：近 30 天消耗（前端卡片直显）。
    const since30 = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    const recent = await deps.metering.listEvents(tenantId, { since: since30, limit: 500 });
    const spend30dCents = recent.reduce((sum, e) => sum + e.costCents, 0);
    const tokens30d = recent.reduce((sum, e) => sum + e.totalTokens, 0);
    // 按能力聚合——账单三级归属的能力维度直显。
    const byCapability = new Map<string, { costCents: number; totalTokens: number; calls: number }>();
    for (const e of recent) {
      const slot = byCapability.get(e.capability) ?? { costCents: 0, totalTokens: 0, calls: 0 };
      slot.costCents += e.costCents;
      slot.totalTokens += e.totalTokens;
      slot.calls += 1;
      byCapability.set(e.capability, slot);
    }
    return {
      balance: {
        cents: balance.balanceCents,
        display: centsToDisplay(balance.balanceCents),
        currency: balance.currency,
        updatedAt: balance.updatedAt,
      },
      summary: {
        spend30dCents,
        spend30dDisplay: centsToDisplay(spend30dCents),
        tokens30d,
        byCapability: [...byCapability.entries()]
          .map(([capability, v]) => ({ capability, ...v, costDisplay: centsToDisplay(v.costCents) }))
          .sort((a, b) => b.costCents - a.costCents),
      },
      events: events.map((e) => ({ ...e, costDisplay: centsToDisplay(e.costCents) })),
      transactions: transactions.map((t) => ({
        ...t,
        amountDisplay: centsToDisplay(t.amountCents),
        balanceAfterDisplay: centsToDisplay(t.balanceAfterCents),
      })),
    };
  });

  app.post('/api/v1/billing/recharge', { preHandler: requireRole('OWNER', 'ADMIN') }, async (request) => {
    const body = z
      .object({
        amountCents: z
          .number()
          .int()
          .refine((v) => v !== 0, '金额不能为零'),
        note: z.string().min(1).max(500),
      })
      .parse(request.body);
    const kind = body.amountCents > 0 ? 'RECHARGE' : 'ADJUSTMENT';
    const view = await deps.metering.adjustBalance(request.user.tenantId, body.amountCents, kind, body.note, request.user.userId);
    return {
      balance: { cents: view.balanceCents, display: centsToDisplay(view.balanceCents), currency: view.currency, updatedAt: view.updatedAt },
      kind,
    };
  });

  app.get('/api/v1/billing/export', { preHandler: authenticate }, async (request, reply) => {
    const query = z
      .object({
        since: z.string().datetime({ offset: true }).optional(),
        until: z.string().datetime({ offset: true }).optional(),
      })
      .parse(request.query);
    const events = await deps.metering.listEvents(request.user.tenantId, { since: query.since, until: query.until, limit: 5000 });
    const escape = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const header = '时间,能力,任务,供应商,模型,输入tokens,输出tokens,总tokens,成本(元)';
    const rows = events.map((e) =>
      [
        e.createdAt,
        escape(e.capability),
        e.taskRunId ?? '',
        escape(e.provider),
        escape(e.model),
        e.promptTokens,
        e.completionTokens,
        e.totalTokens,
        centsToDisplay(e.costCents),
      ].join(','),
    );
    const totalCents = events.reduce((sum, e) => sum + e.costCents, 0);
    rows.push(`合计,,,,,,${events.reduce((s, e) => s + e.totalTokens, 0)},${centsToDisplay(totalCents)}`);
    const csv = '﻿' + [header, ...rows].join('\n');
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="billing-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(csv);
  });
}
