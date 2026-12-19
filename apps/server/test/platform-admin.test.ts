/**
 * 平台运营后台全链：名册闸 → 清单/详情投影 → 停用生命周期 → 认证吊销与登录拒绝 → 恢复。
 * 吊销语义：操作端立即失效（invalidateAccountStatusCache），不等 30s TTL。
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser } from './helpers/app.js';

describe('平台运营后台', () => {
  it('名册外账号访问平台端点一律 403，名册为空即整体关闭', async () => {
    const { app } = await createTestApp();
    const outsider = await registerUser(app, 'outsider@example.com', '外部企业');
    const denied = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/tenants',
      headers: { authorization: 'Bearer ' + outsider.token },
    });
    expect(denied.statusCode).toBe(403);

    const closed = await createTestApp({ PLATFORM_OPERATOR_EMAILS: '' });
    const nobody = await registerUser(closed.app, 'owner@example.com', '任意企业');
    const shut = await closed.app.inject({
      method: 'GET',
      url: '/api/v1/platform/tenants',
      headers: { authorization: 'Bearer ' + nobody.token },
    });
    expect(shut.statusCode).toBe(403);
    await closed.app.close();
    await app.close();
  });

  it('名册操作员拉取跨租户清单：元数据与计数齐备且无业务内容', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    const tenantB = await registerUser(app, 'second@example.com', '第二企业');
    expect(tenantB.principal.tenantId).not.toBe(operator.principal.tenantId);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/tenants',
      headers: { authorization: 'Bearer ' + operator.token },
    });
    expect(response.statusCode).toBe(200);
    const { tenants } = response.json() as { tenants: Array<Record<string, unknown>> };
    expect(tenants.length).toBeGreaterThanOrEqual(2);
    const row = tenants.find((t) => t.name === '第二企业');
    expect(row).toBeTruthy();
    expect(row!.status).toBe('ACTIVE');
    expect(row!.userCount).toBe(1);
    expect(row!.companyCount).toBe(1);
    expect(typeof row!.balanceCents).toBe('number');
    // 隐私纪律：清单行不得携带任何成员邮箱或业务字段
    expect(JSON.stringify(row)).not.toContain('second@example.com');
    await app.close();
  });

  it('停用租户：成员立即被吊销（API 401）且登录被拒；恢复后回通', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    const victim = await registerUser(app, 'victim@example.com', '问题企业');

    // 停用前受害方 API 通畅
    const before = await app.inject({
      method: 'GET',
      url: '/api/v1/workspace/companies',
      headers: { authorization: 'Bearer ' + victim.token },
    });
    expect(before.statusCode).toBe(200);

    const flip = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants/' + victim.principal.tenantId + '/status',
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { status: 'DISABLED', note: '测试停用' },
    });
    expect(flip.statusCode).toBe(200);

    // 已签发令牌立即失效（操作端缓存吊销，不等 TTL）
    const after = await app.inject({
      method: 'GET',
      url: '/api/v1/workspace/companies',
      headers: { authorization: 'Bearer ' + victim.token },
    });
    expect(after.statusCode).toBe(401);

    // 新登录同样被拒
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'victim@example.com', password: 'passw0rd123' },
    });
    expect(login.statusCode).toBe(403);

    // 恢复后重新登录回通
    await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants/' + victim.principal.tenantId + '/status',
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { status: 'ACTIVE' },
    });
    const relogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'victim@example.com', password: 'passw0rd123' },
    });
    expect(relogin.statusCode).toBe(200);
    await app.close();
  });

  it('停用单个成员：同租户其他成员不受影响', async () => {
    const { app, repository } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    const victim = await registerUser(app, 'solo@example.com', '成员级企业');

    const flip = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/users/' + victim.principal.userId + '/status',
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { status: 'DISABLED', note: '成员级停用' },
    });
    expect(flip.statusCode).toBe(200);

    const revoked = await app.inject({
      method: 'GET',
      url: '/api/v1/workspace/companies',
      headers: { authorization: 'Bearer ' + victim.token },
    });
    expect(revoked.statusCode).toBe(401);

    // 操作员自己仍通畅（租户级未动）
    const operatorStill = await app.inject({
      method: 'GET',
      url: '/api/v1/workspace/companies',
      headers: { authorization: 'Bearer ' + operator.token },
    });
    expect(operatorStill.statusCode).toBe(200);

    // 登录链同步拒绝（auth_identities 状态联动）
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'solo@example.com', password: 'passw0rd123' },
    });
    expect(login.statusCode).toBe(401);
    await app.close();
  });

  it('租户详情：成员/企业/用量三块投影齐备', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    const detail = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/tenants/' + operator.principal.tenantId,
      headers: { authorization: 'Bearer ' + operator.token },
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      tenant: { name: string };
      members: Array<{ email: string; role: string }>;
      companies: Array<{ name: string }>;
      usageByCapability: unknown[];
    };
    expect(body.tenant.name).toBe('平台自营');
    expect(body.members.some((m) => m.email === 'owner@example.com' && m.role === 'OWNER')).toBe(true);
    expect(body.companies.length).toBe(1);
    expect(Array.isArray(body.usageByCapability)).toBe(true);
    await app.close();
  });
});
