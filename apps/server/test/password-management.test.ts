/**
 * 密码管理链（安全终审 Wave 1）：141 家批次租户持初始密码——自助改密是凭证卫生基本盘，
 * OWNER 重置成员是租户内恢复路径（平台侧重置兜底本已存在）。此前忘记密码=永久锁死。
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';

describe('密码管理链', () => {
  it('自助改密：核验当前密码→新密码生效→旧密码作废', async () => {
    const { app } = await createTestApp();
    const { token } = await registerUser(app);

    // 错误的当前密码被拒
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: auth(token),
      payload: { currentPassword: 'wrong-pass-1', newPassword: 'newpass12345' },
    });
    expect(wrong.statusCode).toBe(400);

    // 弱新密码被拒（需字母+数字）
    const weak = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: auth(token),
      payload: { currentPassword: 'passw0rd123', newPassword: 'onlyletters' },
    });
    expect(weak.statusCode).toBe(400);

    // 正确链路
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: auth(token),
      payload: { currentPassword: 'passw0rd123', newPassword: 'newpass12345' },
    });
    expect(ok.statusCode).toBe(200);

    // 新密码可登录
    const relogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { login: 'owner@example.com', password: 'newpass12345' },
    });
    expect(relogin.statusCode).toBe(200);
    // 旧密码作废
    const stale = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { login: 'owner@example.com', password: 'passw0rd123' },
    });
    expect(stale.statusCode).toBe(401);
  });

  it('OWNER 重置成员密码：目标成员新密码生效；跨租户统一 404', async () => {
    const { app } = await createTestApp();
    const owner = await registerUser(app);
    // 真实邀请流建同租户成员
    const invited = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/invitations',
      headers: auth(owner.token),
      payload: { email: 'member@example.com', role: 'REVIEWER' },
    });
    expect(invited.statusCode).toBe(201);
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/accept-invitation',
      payload: { token: invited.json().invitationToken, displayName: '成员', password: 'memberpass1' },
    });
    expect(accepted.statusCode).toBe(201);
    const memberId = accepted.json().principal.userId;

    const reset = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/members/${memberId}/reset-password`,
      headers: auth(owner.token),
      payload: { newPassword: 'resetpass999' },
    });
    expect(reset.statusCode).toBe(200);

    // 新密码生效、旧密码作废
    const relogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { login: 'member@example.com', password: 'resetpass999' },
    });
    expect(relogin.statusCode).toBe(200);
    const stale = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { login: 'member@example.com', password: 'memberpass1' },
    });
    expect(stale.statusCode).toBe(401);

    // 跨租户统一 404（防枚举）：另一企业 OWNER 重置本租户成员
    const outsider = await registerUser(app, 'outsider@example.com', '另一企业');
    const cross = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/members/${memberId}/reset-password`,
      headers: auth(outsider.token),
      payload: { newPassword: 'evilpass1234' },
    });
    expect(cross.statusCode).toBe(404);
  });

  it('REVIEWER 角色重置成员密码被拒（403）', async () => {
    const { app } = await createTestApp();
    const { principal, token } = await registerUser(app);
    void principal;
    const reviewerToken = app.jwt.sign({
      tenantId: 't-any',
      userId: 'u-any',
      email: 'r@example.com',
      role: 'REVIEWER',
    });
    void token;
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/members/00000000-0000-0000-0000-000000000000/reset-password',
      headers: auth(reviewerToken),
      payload: { newPassword: 'whatever1234' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('改密端点限流与登录同闸（密码 oracle 不免疫爆破）', async () => {
    const { app } = await createTestApp({ RATE_LIMIT_LOGIN_MAX: 2 });
    const { token } = await registerUser(app);
    for (let i = 0; i < 2; i++) {
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/change-password',
        headers: auth(token),
        payload: { currentPassword: 'wrong', newPassword: 'newpass12345' },
      });
    }
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: auth(token),
      payload: { currentPassword: 'passw0rd123', newPassword: 'newpass12345' },
    });
    expect(blocked.statusCode).toBe(429);
  });
});
