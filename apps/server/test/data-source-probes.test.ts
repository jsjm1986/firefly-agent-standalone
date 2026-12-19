/**
 * BE-02 数据源注册表：连通实测探针 + 三态推导 + 端点集成。
 *
 * 关键断言：
 * - 探针命中各源正确的零成本端点与认证形态；
 * - 密钥未配置时不发任何请求直接返回失败事实；
 * - 网络异常/限频/密钥拒绝都归一化为失败结果不向上抛；
 * - 三态推导：KEY_MISSING / CONFIGURED / VERIFIED，最近失败压倒历史成功；
 * - 端点 POST probe 落健康记录，GET sources 合并后呈现 accessState。
 */
import { describe, expect, it } from 'vitest';
import {
  createMemoryDataSourceHealthStore,
  deriveAccessState,
  mergeSourceHealth,
  probeDataSource,
  type FetcherLike,
} from '../src/workflows/data-source-probes.js';
import type { ServerEnv } from '../src/env.js';

const env = (overrides: Partial<ServerEnv> = {}) => ({ ...overrides }) as ServerEnv;

const mockFetcher = (status: number, body = '{}', capture?: { urls: string[]; headers: Record<string, string>[] }): FetcherLike => {
  return async (url, init) => {
    capture?.urls.push(url);
    capture?.headers.push(init?.headers ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => body };
  };
};

describe('BE-02 探针端点与认证形态', () => {
  it('gleif 探针命中单行查询端点', async () => {
    const capture = { urls: [] as string[], headers: [] as Record<string, string>[] };
    const outcome = await probeDataSource('gleif_lei', env(), mockFetcher(200, '{}', capture));
    expect(outcome.ok).toBe(true);
    expect(outcome.consumesQuota).toBe(false);
    expect(capture.urls[0]).toContain('api.gleif.org/api/v1/lei-records');
    expect(capture.urls[0]).toContain('page[size]=1');
  });

  it('apollo 探针用 auth_health 健康检查端点且不消耗配额', async () => {
    const capture = { urls: [] as string[], headers: [] as Record<string, string>[] };
    const outcome = await probeDataSource('apollo', env({ APOLLO_API_KEY: 'k' }), mockFetcher(200, '{}', capture));
    expect(outcome.ok).toBe(true);
    expect(capture.urls[0]).toContain('auth_health');
    expect(capture.headers[0]?.['x-api-key']).toBe('k');
  });

  it('hunter 探针用账户信息端点', async () => {
    const capture = { urls: [] as string[], headers: [] as Record<string, string>[] };
    const outcome = await probeDataSource('hunter', env({ HUNTER_API_KEY: 'hk' }), mockFetcher(200, '{}', capture));
    expect(outcome.ok).toBe(true);
    expect(capture.urls[0]).toContain('/v2/account');
  });

  it('deepseek 探针走 models 端点带 Bearer 认证', async () => {
    const capture = { urls: [] as string[], headers: [] as Record<string, string>[] };
    const outcome = await probeDataSource('deepseek_web_search', env({ DEEPSEEK_API_KEY: 'sk-test' }), mockFetcher(200, '{}', capture));
    expect(outcome.ok).toBe(true);
    expect(capture.urls[0]).toContain('/models');
    expect(capture.headers[0]?.authorization).toBe('Bearer sk-test');
  });
});

describe('BE-02 失败事实归一化', () => {
  it('密钥未配置时不发请求直接失败', async () => {
    const capture = { urls: [] as string[], headers: [] as Record<string, string>[] };
    const outcome = await probeDataSource('hunter', env(), mockFetcher(200, '{}', capture));
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain('未配置');
    expect(capture.urls).toHaveLength(0);
  });

  it('密钥被拒绝（401）给出语义化摘要', async () => {
    const outcome = await probeDataSource('apollo', env({ APOLLO_API_KEY: 'bad' }), mockFetcher(401));
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain('密钥被拒绝');
  });

  it('网络异常归一化为失败结果而不抛出', async () => {
    const throwing: FetcherLike = async () => {
      throw new Error('ECONNREFUSED');
    };
    const outcome = await probeDataSource('gleif_lei', env(), throwing);
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain('ECONNREFUSED');
  });

  it('能力型源无探针返回说明', async () => {
    const outcome = await probeDataSource('official_website_probe', env(), mockFetcher(200));
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain('能力型');
  });
});

describe('BE-02 三态推导与合并', () => {
  it('需密钥未配置为 KEY_MISSING', () => {
    expect(deriveAccessState({ requiresKey: true, configured: false }, undefined)).toBe('KEY_MISSING');
  });

  it('免密钥但从未实测为 CONFIGURED', () => {
    expect(deriveAccessState({ requiresKey: false, configured: true }, undefined)).toBe('CONFIGURED');
  });

  it('最近实测通过为 VERIFIED', () => {
    const health = { sourceKey: 'x', probeCount: 1, lastSuccessAt: '2026-01-01T00:00:00Z' };
    expect(deriveAccessState({ requiresKey: false, configured: true }, health)).toBe('VERIFIED');
  });

  it('最近失败压倒历史成功回落 CONFIGURED', () => {
    const health = {
      sourceKey: 'x',
      probeCount: 2,
      lastSuccessAt: '2026-01-01T00:00:00Z',
      lastErrorAt: '2026-01-02T00:00:00Z',
      lastError: 'timeout',
    };
    expect(deriveAccessState({ requiresKey: false, configured: true }, health)).toBe('CONFIGURED');
  });

  it('失败后再次成功恢复 VERIFIED', () => {
    const health = {
      sourceKey: 'x',
      probeCount: 3,
      lastSuccessAt: '2026-01-03T00:00:00Z',
      lastErrorAt: '2026-01-02T00:00:00Z',
      lastError: 'timeout',
    };
    expect(deriveAccessState({ requiresKey: false, configured: true }, health)).toBe('VERIFIED');
  });

  it('合并视图携带健康字段与 probeSupported', async () => {
    const store = createMemoryDataSourceHealthStore();
    await store.recordProbe('gleif_lei', { ok: true, detail: 'ok', latencyMs: 100, consumesQuota: false }, '2026-01-01T00:00:00.000Z');
    const merged = mergeSourceHealth([{ key: 'gleif_lei', requiresKey: false, configured: true }], await store.listAll());
    expect(merged[0]?.accessState).toBe('VERIFIED');
    expect(merged[0]?.probeCount).toBe(1);
    expect(merged[0]?.lastLatencyMs).toBe(100);
    expect(merged[0]?.probeSupported).toBe(true);
  });

  it('memory store 累计探测计数并保留历史成功时间', async () => {
    const store = createMemoryDataSourceHealthStore();
    await store.recordProbe('x', { ok: true, detail: 'ok', latencyMs: 50, consumesQuota: false }, '2026-01-01T00:00:00.000Z');
    const rec = await store.recordProbe(
      'x',
      { ok: false, detail: 'boom', latencyMs: 60, consumesQuota: false },
      '2026-01-02T00:00:00.000Z',
    );
    expect(rec.probeCount).toBe(2);
    expect(rec.lastSuccessAt).toBe('2026-01-01T00:00:00.000Z');
    expect(rec.lastErrorAt).toBe('2026-01-02T00:00:00.000Z');
    expect(rec.lastError).toBe('boom');
  });
});

describe('BE-02 端点集成', () => {
  it('POST probe 落健康记录且 GET sources 合并呈现 VERIFIED', async () => {
    const { createTestApp, registerUser, auth } = await import('./helpers/app.js');
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.gleif.org')) return jsonRes({ data: [] });
      return jsonRes({}, 404);
    }) as typeof fetch;
    const fixture = await createTestApp({}, { fetchFn });
    const user = await registerUser(fixture.app);
    const company = await fixture.repository.createCompany(user.principal, {
      legalName: '测试企业',
      displayName: '测试企业',
      industry: '测试',
    });

    // 探测前：免 Key 源从未实测 → CONFIGURED
    const before = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/intelligence/sources`,
      headers: auth(user.token),
    });
    const beforeSources = before.json().sources as Array<{ key: string; accessState: string }>;
    expect(beforeSources.find((s) => s.key === 'gleif_lei')?.accessState).toBe('CONFIGURED');
    // 需密钥未配 → KEY_MISSING
    expect(beforeSources.find((s) => s.key === 'hunter')?.accessState).toBe('KEY_MISSING');
    // 新增骨干源在册
    expect(beforeSources.some((s) => s.key === 'un_comtrade')).toBe(true);
    expect(beforeSources.some((s) => s.key === 'uk_trade_info')).toBe(true);
    expect(beforeSources.some((s) => s.key === 'ror_registry')).toBe(true);

    // 触发 gleif 连通实测
    const probeRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/intelligence/sources/gleif_lei/probe`,
      headers: auth(user.token),
      payload: {},
    });
    expect(probeRes.statusCode).toBe(200);
    const probeBody = probeRes.json();
    expect(probeBody.outcome.ok).toBe(true);
    expect(probeBody.health.probeCount).toBe(1);
    expect(probeBody.health.lastSuccessAt).toBeTruthy();

    // 探测后：合并视图升级为 VERIFIED
    const after = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/intelligence/sources`,
      headers: auth(user.token),
    });
    const afterSources = after.json().sources as Array<{ key: string; accessState: string; lastSuccessAt?: string; probeCount?: number }>;
    const gleif = afterSources.find((s) => s.key === 'gleif_lei');
    expect(gleif?.accessState).toBe('VERIFIED');
    expect(gleif?.probeCount).toBe(1);
    expect(gleif?.lastSuccessAt).toBeTruthy();
    // 未探测的源不受影响
    expect(afterSources.find((s) => s.key === 'sec_edgar')?.accessState).toBe('CONFIGURED');
  });

  it('未知数据源返回 404，密钥未配的源探测为失败事实而非异常', async () => {
    const { createTestApp, registerUser, auth } = await import('./helpers/app.js');
    const fixture = await createTestApp();
    const user = await registerUser(fixture.app);
    const company = await fixture.repository.createCompany(user.principal, {
      legalName: '测试企业',
      displayName: '测试企业',
      industry: '测试',
    });
    const bad = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/intelligence/sources/nonexistent_source/probe`,
      headers: auth(user.token),
      payload: {},
    });
    expect(bad.statusCode).toBe(404);

    const noKey = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/intelligence/sources/hunter/probe`,
      headers: auth(user.token),
      payload: {},
    });
    expect(noKey.statusCode).toBe(200);
    expect(noKey.json().outcome.ok).toBe(false);
    expect(noKey.json().outcome.detail).toContain('未配置');
  });
});
