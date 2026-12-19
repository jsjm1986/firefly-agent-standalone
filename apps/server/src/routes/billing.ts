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
import { assertPlatformOperator } from './platform-admin.js';
import type { ServerEnv } from '../env.js';

export type BillingRoutesDeps = {
  metering: MeteringStore;
  enforcementEnabled?: boolean;
  env: ServerEnv;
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
    // 角色分层（审查 P1 整改）：角色契约约定账单由 OWNER/ADMIN 管理——
    // 低角色可见余额与聚合摘要（业务自知所需），事件级任务映射/供应商模型明细
    // 与台账备注（可含对公转账尾号等付款信息）仅管理员可见。
    const privileged = ['OWNER', 'ADMIN'].includes(request.user.role);
    return {
      enforcementEnabled: deps.enforcementEnabled ?? false,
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
      events: privileged ? events.map((e) => ({ ...e, costDisplay: centsToDisplay(e.costCents) })) : [],
      transactions: privileged
        ? transactions.map((t) => ({
            ...t,
            amountDisplay: centsToDisplay(t.amountCents),
            balanceAfterDisplay: centsToDisplay(t.balanceAfterCents),
          }))
        : [],
    };
  });

  app.post('/api/v1/billing/recharge', { preHandler: requireRole('OWNER', 'ADMIN') }, async (request) => {
    const body = z
      .object({
        amountCents: z
          .number()
          .int()
          .safe()
          .min(-100_000_000, '单次调减幅度超限')
          .max(100_000_000, '单次充值幅度超限（百万美元级）——大额请分批入账')
          .refine((v) => v !== 0, '金额不能为零'),
        note: z.string().trim().min(1, '备注必填留痕').max(500),
        /** 幂等键：双击/重试同键不重复入账（前端按表单会话生成，刻意重复充值须新键）。 */
        idempotencyKey: z.string().trim().min(8).max(120).optional(),
      })
      .parse(request.body);
    // 安全终审整改：正向充值仅限平台操作员——开放注册下「租户自己确认自己的付款」
    // 等于把余额闸交给攻击者（注册即自助充值即可无限消耗平台真实模型预算）。
    // 负向调减保持 OWNER/ADMIN 自助（只减损己方余额，无滥用价值）；
    // 租户正向入账走运营确认后由平台后台 /platform/tenants/:id/recharge 入账。
    if (body.amountCents > 0) {
      assertPlatformOperator(deps.env, request.user.email);
    }
    const kind = body.amountCents > 0 ? 'RECHARGE' : 'ADJUSTMENT';
    const view = await deps.metering.adjustBalance(
      request.user.tenantId,
      body.amountCents,
      kind,
      body.note,
      request.user.userId,
      body.idempotencyKey,
    );
    return {
      balance: { cents: view.balanceCents, display: centsToDisplay(view.balanceCents), currency: view.currency, updatedAt: view.updatedAt },
      kind,
    };
  });

  app.get('/api/v1/billing/export', { preHandler: requireRole('OWNER', 'ADMIN') }, async (request, reply) => {
    const query = z
      .object({
        since: z.string().datetime({ offset: true }).optional(),
        until: z.string().datetime({ offset: true }).optional(),
      })
      .parse(request.query);
    const events = await deps.metering.listEvents(request.user.tenantId, { since: query.since, until: query.until, limit: 5000 });
    // CSV 公式注入防御：= + - @ 与制表/回车开头的字符串单元格前置单引号中和——
    // 模型名可来自上游响应体（供应链异常路径），导出落到 Excel 不得可执行。
    const neutralize = (v: string) => (/^[=+\-@\t\r]/.test(v) ? "'" + v : v);
    const escape = (v: string) => {
      const value = neutralize(v);
      return /[",\n\r\t]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
    };
    const header = '时间,能力,任务,供应商,模型,输入tokens,输出tokens,总tokens,时长秒,成本(美元)';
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
        e.durationSeconds ?? '',
        centsToDisplay(e.costCents),
      ].join(','),
    );
    const totalCents = events.reduce((sum, e) => sum + e.costCents, 0);
    rows.push(`合计,,,,,,,${events.reduce((s, e) => s + e.totalTokens, 0)},,${centsToDisplay(totalCents)}`);
    const csv = '﻿' + [header, ...rows].join('\n');
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="billing-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(csv);
  });
}
