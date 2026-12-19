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
    init?: { headers?: Record<string, string> },
  ) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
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

    return {
      generatedAt: new Date().toISOString(),
      mode: deps.env.MODEL_PROVIDER ?? 'fake',
      slots,
      lanes,
      capabilityLimits: deriveCapabilityLimits(deps.env as EnvShape),
      prices,
      fallbackEvents,
      balance: balance
        ? { ...balance, lowThreshold: LOW_BALANCE_THRESHOLD, note: 'DeepSeek 提供余额查询接口' }
        : {
            available: false,
            balance: '',
            currency: '',
            lowThreshold: LOW_BALANCE_THRESHOLD,
            note: 'OpenAI 无公开余额查询接口，余额耗尽经降级事件呈现；DeepSeek 未配置时无余额快照',
          },
    };
  });

  app.put('/api/v1/companies/:companyId/model-prices', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    if (!['OWNER', 'ADMIN'].includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', '单价登记需要管理员权限');
    }
    if (!deps.modelPriceBook) throw new AppError(503, 'PRICE_BOOK_UNAVAILABLE', '单价登记簿未启用');
    const body = z
      .object({
        provider: z.string().trim().min(1).max(40),
        model: z.string().trim().min(1).max(120),
        inputPricePerMillion: z.number().min(0).max(10_000),
        outputPricePerMillion: z.number().min(0).max(10_000),
        currency: z.enum(['USD', 'CNY']).default('USD'),
      })
      .parse(request.body);
    const entry = await deps.modelPriceBook.upsert(body);
    return { ok: true, entry };
  });
}
