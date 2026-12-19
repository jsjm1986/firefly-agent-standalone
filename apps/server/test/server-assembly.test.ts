/**
 * 生产就绪阻断项修复的装配层测试：
 * 1. 模型网关按 MODEL_PROVIDER 接线（fake/openai/hybrid 实例类型 + production fake 拒绝 + 生产缺 DATABASE_URL fail-fast）；
 * 2. GET /api/v1/audit-events 端点（limit 契约对齐旧 audit.js：上限 200，缺省 50）；
 * 5. 非 UUID 入参 500→4xx（ui-actions payload、路由参数），complete-task 虚拟任务回退不受误伤；
 * 6. review-content 死路径已移除（404 而非 500）。
 */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { FakeModelGateway, HybridModelGateway, OpenAiModelGateway } from '@firefly/domain';
import { FakeChatProvider, FallbackChatProvider, OpenAiCompatibleChatProvider, OpenAiResponsesProvider } from '@firefly/harness';
import { buildChatProvider, buildModelGateway, buildServer } from '../src/server.js';
import { loadEnv, testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { createTestApp, registerUser, auth } from './helpers/app.js';

describe('模型网关装配 · MODEL_PROVIDER 接线', () => {
  it('fake → FakeModelGateway', () => {
    expect(buildModelGateway(testEnv({ MODEL_PROVIDER: 'fake' }))).toBeInstanceOf(FakeModelGateway);
  });

  it('openai → OpenAiModelGateway（缺 key 抛中文错误）', () => {
    const gateway = buildModelGateway(testEnv({ MODEL_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test' }));
    expect(gateway).toBeInstanceOf(OpenAiModelGateway);
    expect(() => buildModelGateway(testEnv({ MODEL_PROVIDER: 'openai', OPENAI_API_KEY: undefined }))).toThrow(/OPENAI_API_KEY/);
  });

  it('hybrid → HybridModelGateway（openai+deepseek 双配置；缺任一键拒绝）', () => {
    const gateway = buildModelGateway(testEnv({ MODEL_PROVIDER: 'hybrid', OPENAI_API_KEY: 'sk-test', DEEPSEEK_API_KEY: 'ds-test' }));
    expect(gateway).toBeInstanceOf(HybridModelGateway);
    const hybrid = gateway as HybridModelGateway;
    expect(hybrid.openai).toBeInstanceOf(OpenAiModelGateway);
    expect(hybrid.deepseek).toBeInstanceOf(OpenAiModelGateway);
    expect((hybrid.deepseek as OpenAiModelGateway).providerName).toBe('deepseek');
    expect(() => buildModelGateway(testEnv({ MODEL_PROVIDER: 'hybrid', OPENAI_API_KEY: 'sk-test', DEEPSEEK_API_KEY: undefined }))).toThrow(
      /DEEPSEEK_API_KEY/,
    );
  });

  it('openai + 同时配置 DEEPSEEK_API_KEY → 自动装配为优先 OpenAI + 没 tokens 自动切 DeepSeek', () => {
    const gateway = buildModelGateway(testEnv({ MODEL_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', DEEPSEEK_API_KEY: 'ds-test' }));
    expect(gateway).toBeInstanceOf(HybridModelGateway);
    expect((gateway as HybridModelGateway).getStatus().mode).toBe('openai-with-deepseek-fallback');

    const chat = buildChatProvider(testEnv({ MODEL_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', DEEPSEEK_API_KEY: 'ds-test' }));
    expect(chat).toBeInstanceOf(FallbackChatProvider);
    expect((chat as FallbackChatProvider).getStatus()).toMatchObject({ activeProvider: 'OpenAI', inFallback: false });
  });

  it('buildChatProvider 按配置装配：hybrid 双 key → FallbackChatProvider；deepseek → DeepSeek；仅 openai → OpenAI；fake → Fake', () => {
    expect(buildChatProvider(testEnv({ MODEL_PROVIDER: 'fake' }))).toBeInstanceOf(FakeChatProvider);
    expect(buildChatProvider(testEnv({ MODEL_PROVIDER: 'hybrid', OPENAI_API_KEY: 'sk-test', DEEPSEEK_API_KEY: 'ds-test' }))).toBeInstanceOf(
      FallbackChatProvider,
    );
    expect(buildChatProvider(testEnv({ MODEL_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test' }))).toBeInstanceOf(OpenAiResponsesProvider);
    expect(buildChatProvider(testEnv({ MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'ds-test' }))).toBeInstanceOf(
      OpenAiCompatibleChatProvider,
    );
    const dsGw = buildModelGateway(testEnv({ MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'ds-test' }));
    expect(dsGw).toBeInstanceOf(OpenAiModelGateway);
    expect((dsGw as OpenAiModelGateway).providerName).toBe('deepseek');
  });

  it('production 下 fake 拒绝启动（绕过 loadEnv 直接注入也被装配层拦截）', async () => {
    expect(() => buildModelGateway(testEnv({ NODE_ENV: 'production', MODEL_PROVIDER: 'fake' }))).toThrow(/生产环境禁止使用 fake/);
    await expect(
      buildServer({
        env: testEnv({ NODE_ENV: 'production', MODEL_PROVIDER: 'fake', DATABASE_URL: undefined }),
        repository: new MemoryRepository(),
        runMigrations: false,
      }),
    ).rejects.toThrow(/生产环境禁止使用 fake/);
  });

  it('production 无 DATABASE_URL → fail-fast（不再仅告警回落内存）', async () => {
    await expect(
      buildServer({
        env: testEnv({ NODE_ENV: 'production', MODEL_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', DATABASE_URL: undefined }),
        runMigrations: false,
      }),
    ).rejects.toThrow(/DATABASE_URL/);
  });

  it('非 production 缺省仍可内存仓储 + fake 启动（开发/测试不受影响）', async () => {
    const app = await buildServer({ env: testEnv(), runMigrations: false });
    const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(health.statusCode).toBe(200);
    // 脱敏契约（A3 暴露面整改）：未认证仅知存活——拓扑明细不得泄露给未认证探测。
    expect(health.json()).toEqual({ ok: true });
    // 认证后拓扑明细可见——内存模式核验走认证路径（原断言意图不丢失）。
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { tenantName: '健康测试', displayName: '测试员', email: 'health@example.com', password: 'passw0rd123' },
    });
    expect(reg.statusCode).toBe(201);
    const token = (reg.json() as { token: string }).token;
    const authed = await app.inject({ method: 'GET', url: '/api/v1/health', headers: { authorization: `Bearer ${token}` } });
    expect(authed.json().database.mode).toBe('memory');
    await app.close();
  });
});

describe('env picklist 键完整性', () => {
  it('loadEnv 不丢 DEEPSEEK_MODEL_VISION / ZOHO_* / PUBLIC_APP_URL / MAX_UPLOAD_BYTES', () => {
    const env = loadEnv({
      JWT_SECRET: 'test-secret-test-secret',
      DEEPSEEK_MODEL_VISION: 'deepseek-vision-x',
      ZOHO_ACCOUNTS_BASE_URL: 'https://accounts.zoho.eu',
      ZOHO_MAIL_BASE_URL: 'https://mail.zoho.eu',
      PUBLIC_APP_URL: 'https://ai.egoint.com',
      MAX_UPLOAD_BYTES: '1048576',
    });
    expect(env.DEEPSEEK_MODEL_VISION).toBe('deepseek-vision-x');
    expect(env.ZOHO_ACCOUNTS_BASE_URL).toBe('https://accounts.zoho.eu');
    expect(env.ZOHO_MAIL_BASE_URL).toBe('https://mail.zoho.eu');
    expect(env.PUBLIC_APP_URL).toBe('https://ai.egoint.com');
    expect(env.MAX_UPLOAD_BYTES).toBe(1048576);
  });

  it('production + MODEL_PROVIDER=fake 在 loadEnv 层即被拒绝', () => {
    expect(() => loadEnv({ NODE_ENV: 'production', JWT_SECRET: 'test-secret-test-secret', MODEL_PROVIDER: 'fake' })).toThrow(/fake/);
  });
});

describe('GET /api/v1/audit-events', () => {
  it('返回审计事件（按动作留痕），未认证 401', async () => {
    const { app } = await createTestApp();
    const user = await registerUser(app);
    await app.inject({
      method: 'POST',
      url: '/api/v1/companies',
      headers: auth(user.token),
      payload: { legalName: '审计测试制造有限公司', displayName: '审计测试' },
    });
    const response = await app.inject({ method: 'GET', url: '/api/v1/audit-events', headers: auth(user.token) });
    expect(response.statusCode).toBe(200);
    const items = response.json().items as Array<{ action: string }>;
    expect(items.some((row) => row.action === 'company.created')).toBe(true);

    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/audit-events' });
    expect(anonymous.statusCode).toBe(401);
    await app.close();
  });

  it('limit 契约：上限 200（201 与 0 均 400），合法值生效', async () => {
    const { app } = await createTestApp();
    const user = await registerUser(app);
    const tooMany = await app.inject({ method: 'GET', url: '/api/v1/audit-events?limit=201', headers: auth(user.token) });
    expect(tooMany.statusCode).toBe(400);
    const zero = await app.inject({ method: 'GET', url: '/api/v1/audit-events?limit=0', headers: auth(user.token) });
    expect(zero.statusCode).toBe(400);
    const ok = await app.inject({ method: 'GET', url: '/api/v1/audit-events?limit=200', headers: auth(user.token) });
    expect(ok.statusCode).toBe(200);
    await app.close();
  });
});

describe('非 UUID 入参 · 500→4xx', () => {
  it('ui-actions payload 非 UUID customerId → 400 VALIDATION_ERROR（不再 500）', async () => {
    const { app } = await createTestApp();
    const user = await registerUser(app);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { action: 'update-customer', payload: { customerId: 'not-a-uuid', patch: { nextAction: 'x' } } },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
    await app.close();
  });

  it('threads 路由参数非 UUID → 400 而非 500/404', async () => {
    const { app } = await createTestApp();
    const user = await registerUser(app);
    const events = await app.inject({ method: 'GET', url: '/api/v1/threads/not-a-uuid/events', headers: auth(user.token) });
    expect(events.statusCode).toBe(400);
    const body = events.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    await app.close();
  });

  it('complete-task 非 UUID taskId 走虚拟清单回退（合法分支不受影响）', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { action: 'complete-task', payload: { taskId: 'workflow-virtual-task-1', label: '虚拟任务' } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().message).toBe('任务已标记完成');
    const audits = await repository.listAudit(
      { tenantId: user.principal.tenantId, userId: user.principal.userId, email: user.principal.email, role: 'OWNER' },
      10,
    );
    expect(audits.some((row) => row.action === 'TASK_CHECKLIST_COMPLETED')).toBe(true);
    await app.close();
  });

  it('review-content / export-content 死动作已移除 → 404 UI_ACTION_NOT_FOUND（不再 500）', async () => {
    const { app } = await createTestApp();
    const user = await registerUser(app);
    for (const action of ['review-content', 'export-content']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: { action, payload: { projectId: randomUUID() } },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('UI_ACTION_NOT_FOUND');
    }
    await app.close();
  });
});
