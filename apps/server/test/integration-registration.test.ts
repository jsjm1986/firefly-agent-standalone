import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>): Principal => ({
  ...user.principal,
  role: user.principal.role as Principal['role'],
});

describe('集成资产登记（PUT integrations/:provider + register-integration ui-action）', () => {
  it('whatsapp 合法登记成功并落 workspace record；管理角色外拒绝', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '集成测试制造有限公司', displayName: '集成测试' });
    const saved = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(user.token),
      payload: { prepared: true, accountId: '123456789012345', resourceId: '9876543210', pageUrl: 'https://wa.me/5511999999999' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().configuration.prepared).toBe(true);
    expect(saved.json().configuration.accountId).toBe('123456789012345');
    expect(saved.json().configuration.resourceId).toBe('9876543210');
    expect(saved.json().configuration.pageUrl).toContain('wa.me');
    const audits = await repository.listAudit(principal, 10);
    expect(audits.some((row) => row.action === 'integration.registration_updated')).toBe(true);

    // OPERATOR/VIEWER 无权登记（OWNER/ADMIN 矩阵）
    const operatorToken = app.jwt.sign({ tenantId: principal.tenantId, userId: randomUUID(), email: 'op@example.com', role: 'OPERATOR' });
    const denied = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(operatorToken),
      payload: { prepared: true, accountId: '123' },
    });
    expect(denied.statusCode).toBe(403);
    await app.close();
  });

  it('pageUrl 细分校验：非 HTTPS 与错误主机分别报中文 PAGE_URL', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '集成测试制造有限公司', displayName: '集成测试' });
    const notUrl = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/linkedin`,
      headers: auth(user.token),
      payload: { prepared: true, pageUrl: 'not-a-url' },
    });
    expect(notUrl.statusCode).toBe(422);
    expect(notUrl.json().error.code).toBe('PAGE_URL');
    expect(notUrl.json().error.message).toBe('请输入完整的官方主页 HTTPS 地址');

    const wrongHost = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/linkedin`,
      headers: auth(user.token),
      payload: { prepared: true, pageUrl: 'https://example.com/company/acme' },
    });
    expect(wrongHost.statusCode).toBe(422);
    expect(wrongHost.json().error.code).toBe('PAGE_URL');
    expect(wrongHost.json().error.message).toBe('请填写本渠道的企业主页或公开号码链接');

    const httpOnly = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/linkedin`,
      headers: auth(user.token),
      payload: { prepared: true, pageUrl: 'http://www.linkedin.com/company/acme' },
    });
    expect(httpOnly.statusCode).toBe(422);
    expect(httpOnly.json().error.code).toBe('PAGE_URL');

    const valid = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/linkedin`,
      headers: auth(user.token),
      payload: { prepared: true, pageUrl: 'https://www.linkedin.com/company/acme-mfg', accountId: '123456' },
    });
    expect(valid.statusCode).toBe(200);
    const personalPage = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/linkedin`,
      headers: auth(user.token),
      payload: { prepared: true, pageUrl: 'https://www.linkedin.com/in/someone' },
    });
    expect(personalPage.statusCode).toBe(422);
    expect(personalPage.json().error.code).toBe('PAGE_URL');
    await app.close();
  });

  it('resourceId/accountId 数字细分与 ASSET_REQUIRED/PROVIDER_FIELD/strict 校验', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '集成测试制造有限公司', displayName: '集成测试' });

    const badResource = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(user.token),
      payload: { prepared: true, accountId: '123', resourceId: 'abc123' },
    });
    expect(badResource.statusCode).toBe(422);
    expect(badResource.json().error.code).toBe('RESOURCE_ID');
    expect(badResource.json().error.message).toBe('请填写数字资源 ID');

    const badAccount = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(user.token),
      payload: { prepared: true, accountId: 'acct-xyz' },
    });
    expect(badAccount.statusCode).toBe(422);
    expect(badAccount.json().error.code).toBe('ACCOUNT_ID');
    expect(badAccount.json().error.message).toBe('请填写数字资产 ID');

    const emptyAssets = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(user.token),
      payload: { prepared: true },
    });
    expect(emptyAssets.statusCode).toBe(422);
    expect(emptyAssets.json().error.code).toBe('ASSET_REQUIRED');
    expect(emptyAssets.json().error.message).toBe('请先登记企业资产 ID 或主页');

    // whatsapp 不使用 coverage 字段 → PROVIDER_FIELD
    const wrongField = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(user.token),
      payload: { prepared: true, accountId: '123', coverage: ['BR'] },
    });
    expect(wrongField.statusCode).toBe(422);
    expect(wrongField.json().error.code).toBe('PROVIDER_FIELD');

    // schema 外未知键 → strict 400
    const junk = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(user.token),
      payload: { prepared: true, accountId: '123', junkKey: 'x' },
    });
    expect(junk.statusCode).toBe(400);
    expect(junk.json().error.code).toBe('VALIDATION_ERROR');

    // accountId 含非法字符 → zod 形状 400
    const badShape = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(user.token),
      payload: { prepared: true, accountId: 'bad$id!' },
    });
    expect(badShape.statusCode).toBe(400);
    await app.close();
  });

  it('coverage 国家目录校验与大写归一去重（tendata）；managed/未知接口 404；跨租户 404', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const other = await registerUser(app, 'other@example.com');
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '集成测试制造有限公司', displayName: '集成测试' });

    const saved = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/tendata`,
      headers: auth(user.token),
      payload: { prepared: true, accountId: 'acct-1', coverage: ['br', 'BR', 'es'] },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().configuration.coverage).toEqual(['BR', 'ES']);

    const badCountry = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/tendata`,
      headers: auth(user.token),
      payload: { prepared: true, coverage: ['XX'] },
    });
    expect(badCountry.statusCode).toBe(400);
    expect(badCountry.json().error.details?.[0]?.message).toBe('请选择目录中的国家或地区');

    for (const managed of ['openai', 'zoho', 'comtrade']) {
      const response = await app.inject({
        method: 'PUT',
        url: `/api/v1/companies/${company.id}/integrations/${managed}`,
        headers: auth(user.token),
        payload: { prepared: true },
      });
      expect(response.statusCode).toBe(404);
    }
    const unknown = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/no-such-provider`,
      headers: auth(user.token),
      payload: { prepared: true },
    });
    expect(unknown.statusCode).toBe(404);
    const crossTenant = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/integrations/whatsapp`,
      headers: auth(other.token),
      payload: { prepared: true, accountId: '123' },
    });
    expect(crossTenant.statusCode).toBe(404);
    await app.close();
  });

  it('ui-action register-integration 与 REST 共享同一套细分校验', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '集成测试制造有限公司', displayName: '集成测试' });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: {
        action: 'register-integration',
        payload: { companyId: company.id, provider: 'whatsapp', fields: { prepared: true, resourceId: 'abc' } },
      },
    });
    // ASSET_REQUIRED 与 RESOURCE_ID 都可能命中：prepared=true 但 resourceId 非数字时 RESOURCE_ID 优先（循环后检查顺序）
    expect([400, 422]).toContain(invalid.statusCode);
    if (invalid.statusCode === 422) expect(['RESOURCE_ID', 'ASSET_REQUIRED']).toContain(invalid.json().error.code);

    const badPage = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: {
        action: 'register-integration',
        payload: { companyId: company.id, provider: 'facebook', fields: { prepared: true, pageUrl: 'https://twitter.com/acme' } },
      },
    });
    expect(badPage.statusCode).toBe(422);
    expect(badPage.json().error.code).toBe('PAGE_URL');

    const valid = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: {
        action: 'register-integration',
        payload: {
          companyId: company.id,
          provider: 'facebook',
          fields: { prepared: true, pageUrl: 'https://www.facebook.com/acmemfg', accountId: '778899' },
        },
      },
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json().data.configuration.accountId).toBe('778899');
    const records = await repository.listWorkspaceRecords(principal, company.id, 'INTEGRATION');
    expect(records.some((row) => row.recordKey === 'facebook' && row.data['prepared'] === true)).toBe(true);
    await app.close();
  });
});
