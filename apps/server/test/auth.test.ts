import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';

describe('鉴权', () => {
  it('注册后可登录、/me 返回身份；错误密码统一 INVALID_CREDENTIALS', async () => {
    const { app } = await createTestApp();
    const registered = await registerUser(app);
    expect(registered.principal.role).toBe('OWNER');
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { login: 'owner@example.com', password: 'wrong-password-1' },
    });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('INVALID_CREDENTIALS');
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { login: 'owner@example.com', password: 'passw0rd123' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().principal.credentialSession).toBeUndefined();
    const token = login.json().token as string;
    const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(token) });
    expect(me.statusCode).toBe(200);
    expect(me.json().principal.email).toBe('owner@example.com');
    expect(me.json().member.id).toBe(registered.principal.userId);
    await app.close();
  });

  it('重复邮箱注册返回中文 409；未认证访问返回统一错误信封', async () => {
    const { app } = await createTestApp();
    await registerUser(app);
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { tenantName: '测试企业', displayName: '测试员', email: 'owner@example.com', password: 'passw0rd123' },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('EMAIL_ALREADY_REGISTERED');
    const unauth = await app.inject({ method: 'GET', url: '/api/v1/me' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe('UNAUTHENTICATED');
    expect(unauth.json().requestId).toBeTruthy();
    await app.close();
  });

  it('SELF_REGISTRATION_ENABLED=false 时拒绝注册；生产 fake 配置在 env 层拒绝', async () => {
    const { app } = await createTestApp({ SELF_REGISTRATION_ENABLED: false });
    expect((await app.inject('/api/v1/auth/config')).json()).toEqual({ selfRegistrationEnabled: false });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { tenantName: '测试企业', displayName: '测试员', email: 'a@example.com', password: 'passw0rd123' },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('REGISTRATION_DISABLED');
    await app.close();
  });

  it('租户/成员已不存在（stale token）→ 401 SESSION_PRINCIPAL_NOT_FOUND（对照旧系统 auth-isolation.test.js L29-37）', async () => {
    // 同一 JWT_SECRET（testEnv 默认）下，应用 A 签发的 token 在全新空库应用 B 上请求：
    // JWT 签名有效但租户与成员都已不存在，必须按「登录身份已失效」拒绝。
    const first = await createTestApp();
    const session = await registerUser(first.app);
    const second = await createTestApp();
    const response = await second.app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(session.token) });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('SESSION_PRINCIPAL_NOT_FOUND');
    expect(response.json().error.message).toContain('登录身份已失效');
    await first.app.close();
    await second.app.close();
  });

  it('成员被禁用（status 非 ACTIVE）→ 401 认证边界吊销（账号已停用）', async () => {
    // 语义分层（平台吊销链引入后）：行政停用是刻意的吊销动作，在 authenticate 热路径
    // 即被拦截（全端点生效，不止 /me）；SESSION_PRINCIPAL_NOT_FOUND 保留给身份数据
    // 腐败/缺失（stale token、成员行不存在）的异常态——两者都是 401 但信号不同。
    const { app, repository } = await createTestApp();
    const session = await registerUser(app);
    // 白盒禁用成员（memory repository 公开 members 表）。
    const member = repository.members.get(session.principal.userId);
    expect(member).toBeTruthy();
    repository.members.set(session.principal.userId, { ...member!, status: 'DISABLED' });
    const response = await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(session.token) });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.message).toContain('停用');
    await app.close();
  });

  it('成员被移出租户（删除成员行）→ 401 SESSION_PRINCIPAL_NOT_FOUND', async () => {
    const { app, repository } = await createTestApp();
    const session = await registerUser(app);
    repository.members.delete(session.principal.userId);
    const response = await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(session.token) });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('SESSION_PRINCIPAL_NOT_FOUND');
    await app.close();
  });
});
