import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>) => ({ ...user.principal, role: 'OWNER' as const });

describe('workspace / ui-actions / 隔离 / seed', () => {
  it('workspace/open 与 summary 聚合；跨租户企业详情为 404', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const company = await repository.createCompany(principalOf(user), { legalName: '一号制造', displayName: '一号' });
    const open = await app.inject({
      method: 'POST',
      url: '/api/v1/workspace/open',
      headers: auth(user.token),
      payload: { companyId: company.id },
    });
    expect(open.statusCode).toBe(200);
    expect(open.json().company.id).toBe(company.id);
    expect(open.json()).toHaveProperty('customers');
    expect(open.json()).toHaveProperty('audit');
    const summary = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/workspace/summary`,
      headers: auth(user.token),
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().metrics.customers).toBe(0);
    const other = await registerUser(app, 'other@example.com');
    const forbidden = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/workspace/summary`,
      headers: auth(other.token),
    });
    expect(forbidden.statusCode).toBe(404);
    await app.close();
  });

  it('integrations 与 billing summary 返回旧系统语义', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const company = await repository.createCompany(principalOf(user), { legalName: '一号制造', displayName: '一号' });
    const integrations = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/integrations`,
      headers: auth(user.token),
    });
    expect(integrations.statusCode).toBe(200);
    expect(integrations.json().integrations.some((row: { id: string }) => row.id === 'openai')).toBe(true);
    // 双轨归口后账单唯一事实源为余额制端点：注册租户获种子额度 5000 分（NEW_TENANT_CREDIT_CENTS 默认）。
    const billing = await app.inject({ method: 'GET', url: '/api/v1/billing', headers: auth(user.token) });
    expect(billing.statusCode).toBe(200);
    expect(billing.json().balance.cents).toBe(5000);
    expect(Array.isArray(billing.json().events)).toBe(true);
    await app.close();
  });

  it('ui-actions 复核 claim 写入决策并审计；未知动作 404', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const p = principalOf(user);
    const company = await repository.createCompany(p, { legalName: '一号制造', displayName: '一号' });
    const profileResult = await repository.createProfile(p, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: { summary: '测试' },
      claims: [{ category: 'PRODUCT', claimText: '主营产品为测试设备', confidence: 0.9, sensitive: false }],
    } as never);
    const claim = profileResult.claims[0]!;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { action: 'approve-claim', payload: { claimId: claim.id, profileVersionId: profileResult.profile.id } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().ok).toBe(true);
    const claimsAfter = await repository.listClaims(p, profileResult.profile.id);
    expect(claimsAfter.find((row) => row.id === claim.id)?.status).toBe('APPROVED');
    const auditRows = await repository.listAudit(p, 10);
    expect(auditRows.some((row) => row.action === 'CLAIM_APPROVED')).toBe(true);
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { action: 'no-such', payload: {} },
    });
    expect(unknown.statusCode).toBe(404);
    await app.close();
  });

  it('演示登录触发安玻幂等 seed，workspace/open 可读企业数据', async () => {
    const { app } = await createTestApp();
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'egoint', password: 'demo-pass-123' } });
    expect(login.statusCode).toBe(200);
    const token = login.json().token as string;
    const open = await app.inject({ method: 'POST', url: '/api/v1/workspace/open', headers: auth(token), payload: {} });
    expect(open.statusCode).toBe(200);
    expect(open.json().company).toBeTruthy();
    expect(open.json().customers.length).toBeGreaterThan(0);
    // 第二次登录再次 seed 不应导致企业/客户数量爆炸（幂等）
    const firstCount = open.json().customers.length as number;
    await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'egoint', password: 'demo-pass-123' } });
    const second = await app.inject({ method: 'POST', url: '/api/v1/workspace/open', headers: auth(token), payload: {} });
    expect(second.json().customers.length).toBe(firstCount);
    await app.close();
  });
});
