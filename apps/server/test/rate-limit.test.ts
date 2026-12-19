/**
 * 速率限制专项（安全终审 Wave 1）：此前全平台零限流——登录可在线爆破、AI 端点无成本放大防护。
 * 键维度纪律：cf-connecting-ip 优先（隧道拓扑真实客户端 IP），消息端点按票根分桶。
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { rateLimitKey, rateLimitIdentityKey } from '../src/rate-limit.js';

const wrongLogin = (app: any, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers,
    payload: { login: 'nobody@example.com', password: 'wrong-password' },
  });

describe('速率限制', () => {
  it('keyGenerator：cf-connecting-ip 优先，xff 次选，裸 ip 兜底', () => {
    expect(rateLimitKey({ headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9' }, ip: '127.0.0.1' })).toBe('ip:1.2.3.4');
    expect(rateLimitKey({ headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1' }, ip: '127.0.0.1' })).toBe('ip:9.9.9.9');
    expect(rateLimitKey({ headers: {}, ip: '127.0.0.1' })).toBe('ip:127.0.0.1');
  });

  it('identityKey：票根分桶且哈希不落明文；无票根回退 IP', () => {
    const k1 = rateLimitIdentityKey({ headers: { authorization: 'Bearer token-aaa' }, ip: '127.0.0.1' });
    const k2 = rateLimitIdentityKey({ headers: { authorization: 'Bearer token-bbb' }, ip: '127.0.0.1' });
    expect(k1).toMatch(/^tok:[0-9a-f]{24}$/);
    expect(k1).not.toBe(k2);
    expect(k1).not.toContain('token-aaa');
    expect(rateLimitIdentityKey({ headers: {}, ip: '5.6.7.8' })).toBe('ip:5.6.7.8');
  });

  it('登录超限 429 中文提示——爆破在 5 分钟窗口内被封顶', async () => {
    const { app } = await createTestApp({ RATE_LIMIT_LOGIN_MAX: 3 });
    for (let i = 0; i < 3; i++) {
      const res = await wrongLogin(app);
      expect(res.statusCode).toBe(401);
    }
    const blocked = await wrongLogin(app);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    expect(blocked.json().error.message).toContain('5 分钟');
  });

  it('cf-connecting-ip 分桶独立——分布式来源不共享配额', async () => {
    const { app } = await createTestApp({ RATE_LIMIT_LOGIN_MAX: 2 });
    const ipA = { 'cf-connecting-ip': '1.1.1.1' };
    await wrongLogin(app, ipA);
    await wrongLogin(app, ipA);
    const blockedA = await wrongLogin(app, ipA);
    expect(blockedA.statusCode).toBe(429);
    // IP-B 不受影响
    const resB = await wrongLogin(app, { 'cf-connecting-ip': '2.2.2.2' });
    expect(resB.statusCode).toBe(401);
  });

  it('限额内正常登录不受影响', async () => {
    const { app } = await createTestApp({ RATE_LIMIT_LOGIN_MAX: 3 });
    await registerUser(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { login: 'owner@example.com', password: 'passw0rd123' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().token).toBeTruthy();
  });

  it('注册超限 429——批量注册脚本被 hourly 窗口封顶', async () => {
    const { app } = await createTestApp({ RATE_LIMIT_REGISTER_MAX: 2 });
    for (const email of ['a1@example.com', 'a2@example.com']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { tenantName: '企业', displayName: '测试员', email, password: 'passw0rd123' },
      });
      expect(res.statusCode).toBe(201);
    }
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { tenantName: '企业', displayName: '测试员', email: 'a3@example.com', password: 'passw0rd123' },
    });
    expect(blocked.statusCode).toBe(429);
  });

  it('对话消息端点按票根分桶超限 429——AI 成本放大有硬顶', async () => {
    const { app } = await createTestApp({ RATE_LIMIT_MESSAGES_MAX: 3 });
    const { token } = await registerUser(app);
    const ghostThread = '00000000-0000-0000-0000-000000000000';
    // 限流钩子先于业务处理器——不存在线程返回 404，超限后同一票根 429
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/threads/${ghostThread}/messages`,
        headers: auth(token),
        payload: { content: 'hi' },
      });
      expect(res.statusCode).toBe(404);
    }
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${ghostThread}/messages`,
      headers: auth(token),
      payload: { content: 'hi' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    // 另一票根独立分桶不受影响
    const other = await registerUser(app, 'other@example.com', '另一企业');
    const resOther = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${ghostThread}/messages`,
      headers: auth(other.token),
      payload: { content: 'hi' },
    });
    expect(resOther.statusCode).toBe(404);
  });
});
