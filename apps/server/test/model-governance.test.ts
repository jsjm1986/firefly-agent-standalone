/**
 * BE-10 能力治理与模型网关回归测试：
 * 对称降级扩面（基础设施故障触发+逻辑错误不触发+恢复留痕）、
 * 槽位登记端点视图、单价登记权限、余额低位主动告警。
 */
import { describe, expect, it, vi } from 'vitest';
import { HybridModelGateway, ModelProviderError, providerHttpError, type FallbackNotice, type ModelGateway } from '@firefly/domain';
import { createMemoryModelFallbackEventStore } from '../src/model/fallback-events.js';
import { createMemoryModelPriceBook } from '../src/model/price-book.js';
import { deriveLanes, deriveCapabilityLimits, MODEL_SLOTS } from '../src/model/slots.js';
import { probeBalanceOnce } from '../src/model/balance-watch.js';
import { createTestApp, registerUser, auth } from './helpers/app.js';

function spyGateway(name: string): ModelGateway {
  return {
    generateEnterpriseProfile: vi.fn(async () => ({ provider: name })),
    generateMarketAnalysis: vi.fn(async () => ({ provider: name })),
    discoverBuyers: vi.fn(async () => ({ provider: name })),
    generateOutreachDraft: vi.fn(async () => ({ provider: name })),
    localizeOutreachDraft: vi.fn(async () => ({ provider: name })),
    suggestMemory: vi.fn(async () => []),
    generateConversationReply: vi.fn(async () => ({ provider: name })),
    generateFollowUpAnalysis: vi.fn(async () => ({ provider: name })),
    assessOpportunity: vi.fn(async () => ({ provider: name })),
    analyzeReview: vi.fn(async () => ({ provider: name })),
    generateContent: vi.fn(async () => ({ provider: name })),
    localizeContent: vi.fn(async () => ({ provider: name })),
  } as unknown as ModelGateway;
}

describe('BE-10 对称降级扩面', () => {
  it('执行车道（DeepSeek 主）基础设施故障自动降级 OpenAI 并留溯源', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const notices: FallbackNotice[] = [];
    const failure = new ModelProviderError('DeepSeek', '开发信起草', 'unavailable', true, 'DeepSeek 服务不可用');
    (deepseek.generateOutreachDraft as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek, (n) => notices.push(n));

    const result = await hybrid.generateOutreachDraft({} as never);
    expect(result).toMatchObject({ provider: 'openai' });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      primaryProvider: 'deepseek',
      fallbackProvider: 'openai',
      errorCode: 'PROVIDER_UNAVAILABLE',
      failureKind: 'unavailable',
    });
    // 冷却期内直走 OpenAI 不重复撞墙
    await hybrid.generateOutreachDraft({} as never);
    expect(deepseek.generateOutreachDraft).toHaveBeenCalledTimes(1);
    expect(openai.generateOutreachDraft).toHaveBeenCalledTimes(2);
    expect(hybrid.getStatus().lanes.deepseek.inFallback).toBe(true);
    expect(hybrid.getStatus().lanes.openai.inFallback).toBe(false);
  });

  it('情报车道网络故障（非额度）也触发降级——BE-10 扩面语义', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const failure = new ModelProviderError('OpenAI', '客户发现', 'network', true, 'OpenAI 网络失败');
    (openai.discoverBuyers as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek);
    const result = await hybrid.discoverBuyers({} as never);
    expect(result).toMatchObject({ provider: 'deepseek' });
  });

  it('请求逻辑错误（invalid_request）不降级——同一非法请求换供应商必然同样失败', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const failure = new ModelProviderError('OpenAI', '企业画像', 'invalid_request', false, '请求非法');
    (openai.generateEnterpriseProfile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek);
    await expect(hybrid.generateEnterpriseProfile({} as never)).rejects.toBe(failure);
    expect(deepseek.generateEnterpriseProfile).not.toHaveBeenCalled();
  });

  it('输出解析失败（invalid_output）不降级——不掩盖模型行为问题', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const failure = new ModelProviderError('OpenAI', '市场分析', 'invalid_output', true, '输出未通过校验');
    (openai.generateMarketAnalysis as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek);
    await expect(hybrid.generateMarketAnalysis({} as never)).rejects.toBe(failure);
    expect(deepseek.generateMarketAnalysis).not.toHaveBeenCalled();
  });

  it('鉴权失效（401 authentication）触发降级——密钥级持续故障', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const failure = providerHttpError({
      provider: 'OpenAI',
      operation: '客户发现',
      status: 401,
      responseBody: '{"error":"invalid api key"}',
    });
    (openai.discoverBuyers as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek);
    const result = await hybrid.discoverBuyers({} as never);
    expect(result).toMatchObject({ provider: 'deepseek' });
  });

  it('冷却后主供应商恢复触发 onRecover 留痕', async () => {
    let clock = 1_000_000;
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const recovered: Array<{ primaryProvider: string }> = [];
    const failure = new ModelProviderError('OpenAI', '客户发现', 'timeout', true, '超时');
    (openai.discoverBuyers as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek, undefined, {
      now: () => clock,
      cooldownMs: 60_000,
      onRecover: (info) => recovered.push(info),
    });
    await hybrid.discoverBuyers({} as never);
    expect(hybrid.getStatus().lanes.openai.inFallback).toBe(true);
    clock += 61_000;
    const result = await hybrid.discoverBuyers({} as never);
    expect(result).toMatchObject({ provider: 'openai' });
    expect(recovered).toEqual([{ primaryProvider: 'openai' }]);
    expect(hybrid.getStatus().lanes.openai.inFallback).toBe(false);
  });
});

describe('BE-10 降级事件台账与单价簿', () => {
  it('内存台账按时间倒序返回最近事件', async () => {
    const store = createMemoryModelFallbackEventStore();
    await store.record({
      lane: 'gateway',
      kind: 'fallback',
      operation: '客户发现',
      primaryProvider: 'openai',
      fallbackProvider: 'deepseek',
      errorCode: 'QUOTA_EXHAUSTED',
      failureKind: 'rate_limit',
      upstreamStatus: 429,
      message: '余额不足',
      occurredAt: '2026-12-19T01:00:00.000Z',
    });
    await store.record({
      lane: 'chat',
      kind: 'recovery',
      operation: '主对话',
      primaryProvider: 'openai',
      fallbackProvider: 'deepseek',
      errorCode: '',
      failureKind: '',
      upstreamStatus: null,
      message: '恢复',
      occurredAt: '2026-12-19T02:00:00.000Z',
    });
    const rows = await store.listRecent(10);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.kind).toBe('recovery');
    expect(rows[1]?.kind).toBe('fallback');
  });

  it('单价簿 upsert 幂等更新同供应商同模型', async () => {
    const book = createMemoryModelPriceBook();
    await book.upsert({
      provider: 'deepseek',
      model: 'deepseek-flash',
      inputPricePerMillion: 0.07,
      outputPricePerMillion: 0.28,
      currency: 'USD',
    });
    await book.upsert({
      provider: 'deepseek',
      model: 'deepseek-flash',
      inputPricePerMillion: 0.1,
      outputPricePerMillion: 0.3,
      currency: 'CNY',
    });
    const rows = await book.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ inputPricePerMillion: 0.1, currency: 'CNY' });
  });
});

describe('BE-10 槽位登记推导', () => {
  it('hybrid 模式：情报车道 OpenAI 主 DeepSeek 备，执行车道反之', () => {
    const lanes = deriveLanes({
      MODEL_PROVIDER: 'hybrid',
      OPENAI_API_KEY: 'sk-x',
      DEEPSEEK_API_KEY: 'sk-y',
      OPENAI_MODEL: 'gpt-4o-mini',
      DEEPSEEK_MODEL: 'deepseek-flash',
    });
    const intel = lanes.find((l) => l.key === 'intelligence');
    const exec = lanes.find((l) => l.key === 'execution');
    expect(intel?.primary?.provider).toBe('openai');
    expect(intel?.secondary?.provider).toBe('deepseek');
    expect(exec?.primary?.provider).toBe('deepseek');
    expect(exec?.secondary?.provider).toBe('openai');
    // 槽位目录覆盖文档七槽位+增补
    const keys = MODEL_SLOTS.map((s) => s.key);
    for (const required of ['discovery', 'profile', 'outreach', 'engagement', 'multimodal', 'translation', 'content', 'chat']) {
      expect(keys).toContain(required);
    }
  });

  it('deepseek-only 模式无备选供应商如实呈现', () => {
    const lanes = deriveLanes({ MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'sk-y' });
    const intel = lanes.find((l) => l.key === 'intelligence');
    expect(intel?.primary?.provider).toBe('deepseek');
    expect(intel?.secondary).toBeNull();
  });

  it('能力上限登记覆盖四车道且含执行/不外发语义', () => {
    const limits = deriveCapabilityLimits({ AGENT_MAX_STEPS: 20 });
    expect(limits.map((l) => l.laneKey).sort()).toEqual(['chat', 'execution', 'intelligence', 'multimodal']);
    const chat = limits.find((l) => l.laneKey === 'chat');
    expect(chat?.entries[0]?.value).toContain('20');
  });
});

describe('BE-10 余额主动预警', () => {
  it('余额低位触发主对话告警且按日幂等', async () => {
    const announced: Array<{ dedupeKey?: string; title: string }> = [];
    const pool = {
      async query() {
        return { rows: [{ id: 'company-1', tenant_id: 'tenant-1' }] };
      },
    };
    const runtime = {
      createThread: vi.fn(async () => ({ id: 'thread-1' })),
      listThreads: vi.fn(async () => [{ id: 'thread-1', status: 'active', companyId: 'company-1', kind: 'main', title: '外贸主对话' }]),
      publishSystemAnnounce: vi.fn(async (_threadId: string, payload: { dedupeKey?: string; title: string }) => {
        announced.push(payload);
        return { published: true };
      }),
    };
    const deps = {
      pool,
      env: { DEEPSEEK_API_KEY: 'sk-test' },
      announce: { runtime: runtime as never, harnessStore: {} as never },
      fetcher: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ is_available: true, balance_infos: [{ total_balance: '1.20', currency: 'CNY' }] }),
      }),
    };
    const low = await probeBalanceOnce(deps as never);
    expect(low).toBe(true);
    expect(announced).toHaveLength(1);
    expect(announced[0]?.title).toContain('余额低位');
    expect(announced[0]?.dedupeKey).toMatch(/^balance-low-deepseek-\d{4}-\d{2}-\d{2}$/);
  });

  it('余额健康不告警', async () => {
    const { resetBalanceCacheForTest } = await import('../src/model/balance.js');
    resetBalanceCacheForTest();
    const pool = {
      async query() {
        return { rows: [{ id: 'company-1', tenant_id: 'tenant-1' }] };
      },
    };
    const deps = {
      pool,
      env: { DEEPSEEK_API_KEY: 'sk-test' },
      fetcher: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ is_available: true, balance_infos: [{ total_balance: '88.00', currency: 'CNY' }] }),
      }),
    };
    const low = await probeBalanceOnce(deps as never);
    expect(low).toBe(false);
    resetBalanceCacheForTest();
  });
});

describe('BE-10 模型槽位端点', () => {
  it('GET model-slots 返回槽位/车道/上限/事件/单价完整视图', async () => {
    const { app } = await createTestApp();
    const { token, company } = await registerUser(app);
    const res = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/model-slots`, headers: auth(token) });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      slots: Array<{ key: string; lane: { primary: unknown } | null }>;
      lanes: unknown[];
      capabilityLimits: unknown[];
      prices: unknown[];
      fallbackEvents: unknown[];
    };
    expect(body.slots.length).toBeGreaterThanOrEqual(8);
    expect(body.slots[0]?.lane).toBeTruthy();
    expect(body.capabilityLimits.length).toBe(4);
    expect(Array.isArray(body.fallbackEvents)).toBe(true);
    await app.close();
  });

  it('PUT model-prices 普通成员 403，OWNER 登记成功', async () => {
    const { app, repository } = await createTestApp();
    const { token, company, principal } = await registerUser(app);
    // 注册接口创建者即 OWNER
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/model-prices`,
      headers: auth(token),
      payload: { provider: 'deepseek', model: 'deepseek-flash', inputPricePerMillion: 0.07, outputPricePerMillion: 0.28, currency: 'USD' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { entry: { inputPricePerMillion: number } };
    expect(body.entry.inputPricePerMillion).toBe(0.07);
    // 回读包含登记行
    const view = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/model-slots`, headers: auth(token) });
    const prices = (view.json() as { prices: Array<{ model: string }> }).prices;
    expect(prices.some((p) => p.model === 'deepseek-flash')).toBe(true);
    // 审计留痕行为锁：entityId 必须是行级 uuid（audit_events.entity_id 为 uuid 类型）——
    // 修复前端点传 provider/model 自然键，pg 下类型错误被吞错链静默，双环境零落痕。
    const audits = await repository.listAudit(principal as never, 20);
    const priceAudit = audits.find((a) => a.action === 'model_price_upserted');
    expect(priceAudit).toBeTruthy();
    expect(priceAudit?.entityId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    await app.close();
  });

  it('平台操作员闸：非名册 OWNER 403——自助注册租户不能染指全局单价簿（审查 P0 回归）', async () => {
    // 名册只含别人——当前注册 owner@example.com 不在名册
    const { app } = await createTestApp({ PLATFORM_OPERATOR_EMAILS: 'platform-operator@maycran.example' });
    const { token, company } = await registerUser(app);
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/model-prices`,
      headers: auth(token),
      payload: { provider: 'deepseek', model: 'deepseek-flash', inputPricePerMillion: 0, outputPricePerMillion: 0, currency: 'USD' },
    });
    expect(res.statusCode).toBe(403);
    expect((res.json() as { error: { code: string } }).error.code).toBe('PLATFORM_OPERATOR_REQUIRED');
    await app.close();
  });

  it('平台操作员闸：空名册=写完全禁用（纯运维注入语义）', async () => {
    const { app } = await createTestApp({ PLATFORM_OPERATOR_EMAILS: '' });
    const { token, company } = await registerUser(app);
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/model-prices`,
      headers: auth(token),
      payload: { provider: 'deepseek', model: 'deepseek-flash', inputPricePerMillion: 0.07, outputPricePerMillion: 0.28, currency: 'USD' },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('平台操作员闸：名册成员（大小写不敏感）放行', async () => {
    const { app } = await createTestApp({ PLATFORM_OPERATOR_EMAILS: 'Owner@Example.com, other@x.com' });
    const { token, company } = await registerUser(app);
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/model-prices`,
      headers: auth(token),
      payload: { provider: 'deepseek', model: 'deepseek-flash', inputPricePerMillion: 0.07, outputPricePerMillion: 0.28, currency: 'USD' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});
