/**
 * BE-12 计费路由集成测试：充值→余额视图→台账→CSV 导出全链（内存装配）。
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';

describe('BE-12 计费路由', () => {
  it('未认证拒绝', async () => {
    const { app } = await createTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/billing' });
    expect(res.statusCode).toBe(401);
  });

  it('初始余额为零，充值后余额+台账如实呈现', async () => {
    const { app } = await createTestApp();
    const { token } = await registerUser(app);

    const initial = await app.inject({ method: 'GET', url: '/api/v1/billing', headers: auth(token) });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().balance.cents).toBe(0);

    const recharge = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/recharge',
      headers: auth(token),
      payload: { amountCents: 50000, note: '首充 500 元' },
    });
    expect(recharge.statusCode).toBe(200);
    expect(recharge.json().balance.cents).toBe(50000);
    expect(recharge.json().balance.display).toBe('500.00');

    const view = await app.inject({ method: 'GET', url: '/api/v1/billing', headers: auth(token) });
    const body = view.json();
    expect(body.balance.cents).toBe(50000);
    expect(body.transactions).toHaveLength(1);
    expect(body.transactions[0].kind).toBe('RECHARGE');
    expect(body.transactions[0].note).toBe('首充 500 元');
    expect(body.summary.spend30dCents).toBe(0);
  });

  it('充值必填备注+非零金额（422）', async () => {
    const { app } = await createTestApp();
    const { token } = await registerUser(app);
    const noNote = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/recharge',
      headers: auth(token),
      payload: { amountCents: 100 },
    });
    expect(noNote.statusCode).toBe(400);
    const zero = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/recharge',
      headers: auth(token),
      payload: { amountCents: 0, note: 'x' },
    });
    expect(zero.statusCode).toBe(400);
  });

  it('CSV 导出带合计行且 content-type 正确', async () => {
    const { app } = await createTestApp();
    const { token } = await registerUser(app);
    const res = await app.inject({ method: 'GET', url: '/api/v1/billing/export', headers: auth(token) });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.body).toContain('时间,能力,任务,供应商,模型');
    expect(res.body).toContain('合计');
  });

  it('非管理员不能充值（403）', async () => {
    const { app } = await createTestApp();
    const { principal } = await registerUser(app);
    // 直接以 REVIEWER 角色签发票根验证角色守卫（JWT 即权限事实源）
    const reviewerToken = app.jwt.sign({
      tenantId: principal.tenantId,
      userId: 'u-reviewer',
      email: 'reviewer@example.com',
      role: 'REVIEWER',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/recharge',
      headers: auth(reviewerToken),
      payload: { amountCents: 100, note: '越权尝试' },
    });
    expect(res.statusCode).toBe(403);
  });
});
