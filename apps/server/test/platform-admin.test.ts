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

  it('硬删除：已停用租户数据全清、成员登录拒绝、审计在操作员流存活', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    const victim = await registerUser(app, 'doomed@example.com', '待删企业');

    // 先停用（删除的法定前置态）
    await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants/' + victim.principal.tenantId + '/status',
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { status: 'DISABLED' },
    });

    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/platform/tenants/' + victim.principal.tenantId,
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { confirmName: '待删企业' },
    });
    expect(del.statusCode).toBe(200);

    // 清单再无此租户
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/tenants',
      headers: { authorization: 'Bearer ' + operator.token },
    });
    expect((list.json() as { tenants: Array<{ id: string }> }).tenants.some((t) => t.id === victim.principal.tenantId)).toBe(false);

    // 身份随数据销毁——登录拒绝（用户已不存在）
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'doomed@example.com', password: 'passw0rd123' },
    });
    expect(login.statusCode).toBe(401);
    // 已签发令牌同样死亡
    const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: 'Bearer ' + victim.token } });
    expect(me.statusCode).toBe(401);

    // 审计存活于操作员租户流（目标审计已随灰——这是设计而非缺陷）
    const audits = await app.inject({
      method: 'GET',
      url: '/api/v1/audit-events?limit=50',
      headers: { authorization: 'Bearer ' + operator.token },
    });
    const events = (audits.json() as { items?: Array<{ action: string; after?: { tenantName?: string } }> }).items ?? [];
    const record = events.find((e) => e.action === 'platform.tenant_deleted');
    expect(record).toBeTruthy();
    expect(record!.after?.tenantName).toBe('待删企业');
    await app.close();
  });

  it('硬删除防线：在用租户 409 / 本租户 400 / 键名不符 400', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    const victim = await registerUser(app, 'active@example.com', '在用企业');

    // 在用租户拒绝（须先停用）
    const active = await app.inject({
      method: 'DELETE',
      url: '/api/v1/platform/tenants/' + victim.principal.tenantId,
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { confirmName: '在用企业' },
    });
    expect(active.statusCode).toBe(409);
    expect(active.json().error.code).toBe('TENANT_MUST_BE_DISABLED');

    // 本租户绝对禁止（即使已停用）
    const selfDel = await app.inject({
      method: 'DELETE',
      url: '/api/v1/platform/tenants/' + operator.principal.tenantId,
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { confirmName: '平台自营' },
    });
    expect(selfDel.statusCode).toBe(400);
    expect(selfDel.json().error.code).toBe('SELF_DELETE_FORBIDDEN');

    // 键名不符拒绝
    await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants/' + victim.principal.tenantId + '/status',
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { status: 'DISABLED' },
    });
    const wrongName = await app.inject({
      method: 'DELETE',
      url: '/api/v1/platform/tenants/' + victim.principal.tenantId,
      headers: { authorization: 'Bearer ' + operator.token },
      payload: { confirmName: '打错的名字' },
    });
    expect(wrongName.statusCode).toBe(400);
    expect(wrongName.json().error.code).toBe('CONFIRM_NAME_MISMATCH');

    // 三道拒绝后租户仍在（无意外副作用）
    const still = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/tenants/' + victim.principal.tenantId,
      headers: { authorization: 'Bearer ' + operator.token },
    });
    expect(still.statusCode).toBe(200);
    await app.close();
  });
});
