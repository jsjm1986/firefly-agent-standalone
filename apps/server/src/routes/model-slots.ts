/**
 * BE-10 · 模型与能力治理端点。
 *
 * GET  /model-slots —— 槽位登记视图：车道拓扑（主/次选模型、端点）、实时降级状态、
 *                     能力上限登记、单价登记簿、最近降级事件时间线、DeepSeek 余额快照。
 * PUT  /model-prices —— 登记供应商+模型单价（管理员；BE-12 成本折算事实源）。
 *
 * 视图全部从装配事实推导（env+实例状态），与运行时同源——不维护可能漂移的平行配置。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { authenticate } from '../auth/index.js';
import { MODEL_SLOTS, deriveLanes, deriveCapabilityLimits, type EnvShape } from '../model/slots.js';
import type { ModelFallbackEventStore } from '../model/fallback-events.js';
import type { ModelPriceBook } from '../model/price-book.js';
import { readDeepseekBalance, LOW_BALANCE_THRESHOLD } from '../model/balance.js';
import type { ModelGateway } from '@firefly/domain';
import type { ChatProvider } from '@firefly/harness';

export type ModelSlotsDeps = {
  env: ServerEnv;
  repository: Repository;
  modelGateway?: ModelGateway;
  chatProvider?: ChatProvider;
  modelFallbackEvents?: ModelFallbackEventStore;
  modelPriceBook?: ModelPriceBook;
  fetcher?: (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  /** 单价写入后失效计费钩子缓存——缺省时登记后仍有最长 5 分钟陈旧窗口。 */
  invalidatePriceCache?: () => void;
};

const defaultFetcher: NonNullable<ModelSlotsDeps['fetcher']> = async (url, init) => {
  const res = await fetch(url, init as RequestInit);
  return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
};

export function registerModelSlotsRoutes(app: FastifyInstance, deps: ModelSlotsDeps) {
  const { repository } = deps;
  const fetcher = deps.fetcher ?? defaultFetcher;

  app.get('/api/v1/companies/:companyId/model-slots', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');

    const gw = deps.modelGateway as
      | { getStatus?: () => { lanes?: Record<string, { inFallback: boolean; fallbackUntil: string | null; lastReason: string | null }> } }
      | undefined;
    const chat = deps.chatProvider as
      | { getStatus?: () => { inFallback: boolean; fallbackUntil: string | null; lastReason: string | null } }
      | undefined;
    const lanes = deriveLanes(deps.env as EnvShape, {
      ...(gw?.getStatus?.() ? { gateway: gw.getStatus()! } : {}),
      ...(chat?.getStatus?.() ? { chat: chat.getStatus()! } : {}),
    });
    const laneByKey = new Map(lanes.map((lane) => [lane.key, lane]));
    const slots = MODEL_SLOTS.map((slot) => {
      const lane = laneByKey.get(slot.laneKey);
      return {
        key: slot.key,
        label: slot.label,
        laneKey: slot.laneKey,
        capabilities: slot.capabilities,
        lane: lane ?? null,
      };
    });

    const prices = (await deps.modelPriceBook?.list().catch(() => [])) ?? [];
    const fallbackEvents = (await deps.modelFallbackEvents?.listRecent(20).catch(() => [])) ?? [];
    const balance = await readDeepseekBalance(deps.env, fetcher);

    // 角色分层（审查 P1 整改）：车道端点/精确余额/降级事件细节属部署级运维信息——
    // 降级事件可含他租户上传文件名、端点可含代理拓扑，低角色只见能力可用性最小视图。
    const privileged = ['OWNER', 'ADMIN'].includes(request.user.role);
    const fullBalance = balance
      ? { ...balance, lowThreshold: LOW_BALANCE_THRESHOLD, note: 'DeepSeek 提供余额查询接口' }
      : {
          available: false,
          balance: '',
          currency: '',
          lowThreshold: LOW_BALANCE_THRESHOLD,
          note: 'OpenAI 无公开余额查询接口，余额耗尽经降级事件呈现；DeepSeek 未配置时无余额快照',
        };
    if (!privileged) {
      const redactUrl = (url: string | null | undefined) => {
        if (!url) return url ?? null;
        try {
          return new URL(url).host;
        } catch {
          return '(configured)';
        }
      };
      return {
        generatedAt: new Date().toISOString(),
        mode: deps.env.MODEL_PROVIDER ?? 'fake',
        slots,
        lanes: lanes.map((lane) => ({
          ...lane,
          primary: lane.primary ? { ...lane.primary, endpoint: redactUrl(lane.primary.endpoint) } : lane.primary,
          secondary: lane.secondary ? { ...lane.secondary, endpoint: redactUrl(lane.secondary.endpoint) } : lane.secondary,
        })),
        capabilityLimits: deriveCapabilityLimits(deps.env as EnvShape),
        prices: [],
        fallbackEvents: [],
        balance: {
          available: fullBalance.available,
          balance: fullBalance.available ? (Number(fullBalance.balance) < LOW_BALANCE_THRESHOLD ? 'low' : 'normal') : '',
          currency: fullBalance.currency,
          lowThreshold: LOW_BALANCE_THRESHOLD,
          note: '余额细节仅管理员可见',
        },
      };
    }
    return {
      generatedAt: new Date().toISOString(),
      mode: deps.env.MODEL_PROVIDER ?? 'fake',
      slots,
      lanes,
      capabilityLimits: deriveCapabilityLimits(deps.env as EnvShape),
      prices,
      fallbackEvents,
      balance: fullBalance,
    };
  });

  app.put('/api/v1/companies/:companyId/model-prices', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    if (!['OWNER', 'ADMIN'].includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', '单价登记需要管理员权限');
    }
    // 平台操作员闸（审查 P0 整改）：单价簿是跨租户全局事实源——自助注册开放下任何租户 OWNER
    // 都可把单价归零从而中性化全系统计费扣减，这不是租户级权限该有的能力。
    // 名册为空=写完全禁用（价格纯运维注入）；租户级 OWNER/ADMIN 前置校验保留作纵深。
    const operators = deps.env.PLATFORM_OPERATOR_EMAILS.split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    if (!operators.includes(request.user.email.toLowerCase())) {
      throw new AppError(403, 'PLATFORM_OPERATOR_REQUIRED', '单价簿是部署级全局配置——仅平台操作员可登记（防止跨租户计费完整性破坏）');
    }
    if (!deps.modelPriceBook) throw new AppError(503, 'PRICE_BOOK_UNAVAILABLE', '单价登记簿未启用');
    const body = z
      .object({
        provider: z.string().trim().min(1).max(40),
        model: z.string().trim().min(1).max(120),
        inputPricePerMillion: z.number().min(0).max(10_000),
        outputPricePerMillion: z.number().min(0).max(10_000),
        /** 按分钟单价（美元）：音视频转写等时长计量模型专用。 */
        pricePerMinute: z.number().min(0).max(1_000).nullish(),
        currency: z.enum(['USD', 'CNY']).default('USD'),
      })
      .parse(request.body);
    // 成本折算只实现美元语义——接受 CNY 登记会被静默当美元折算（约 7 倍错价），
    // 无汇率机制的换算即虚构，故非美元在写入口径直接拒绝。
    if (body.currency !== 'USD')
      throw new AppError(422, 'PRICE_CURRENCY_UNSUPPORTED', '成本折算仅支持美元单价——请按汇率自行折算为 USD 后登记');
    // 单价簿是部署级全局数据而写入口径为租户管理员（审查 P0 整改）：
    // 内部成本控制定位下接受此信任假设，但必须全程留痕——谁、何时、改前改后。
    const before = (await deps.modelPriceBook.list()).find((row) => row.provider === body.provider && row.model === body.model) ?? null;
    const entry = await deps.modelPriceBook.upsert({ ...body, pricePerMinute: body.pricePerMinute ?? null });
    deps.invalidatePriceCache?.();
    // 审计失败必须响亮抛出——计费完整性的留痕缺口不容吞没（修复前 .catch 吞错 +
    // entityId 传非 uuid 自然键双因叠加，本端点审计自建成功能在生产库零落痕）。
    await repository.appendAudit(request.user, {
      action: 'model_price_upserted',
      entityType: 'model_price',
      entityId: entry.id,
      before: before as never,
      after: { ...entry, actorCompanyId: companyId } as never,
    });
    return { ok: true, entry };
  });
}
