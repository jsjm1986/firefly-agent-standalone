/**
 * SaaS 账号管理面：运营开户 / 扁平账号清单 / 重置密码 / 删除账号全链。
 * 防线语义：禁删自己、末位 ACTIVE OWNER 不可删、确认邮箱逐字核验。
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser } from './helpers/app.js';

const auth = (token: string) => ({ authorization: 'Bearer ' + token });

describe('平台账号管理（SaaS 运营面）', () => {
  it('运营开户：租户+负责人一次成、种子额度入账、可立即登录、审计落痕', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');

    const provision = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants',
      headers: auth(operator.token),
      payload: { tenantName: '代开企业', displayName: '客户王工', email: 'provisioned@example.com', password: 'passw0rd123' },
    });
    expect(provision.statusCode).toBe(201);

    // 新账号立即可登录（与自助注册同链实证）
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'provisioned@example.com', password: 'passw0rd123' },
    });
    expect(login.statusCode).toBe(200);

    // 邮箱冲突 409
    const dup = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants',
      headers: auth(operator.token),
      payload: { tenantName: '重复开户', displayName: '某人', email: 'provisioned@example.com', password: 'passw0rd123' },
    });
    expect(dup.statusCode).toBe(409);

    // 审计落痕
    const audits = await app.inject({ method: 'GET', url: '/api/v1/audit-events?limit=20', headers: auth(operator.token) });
    const items = (audits.json() as { items: Array<{ action: string }> }).items;
    expect(items.some((e) => e.action === 'platform.tenant_provisioned')).toBe(true);
    await app.close();
  });

  it('运营开户种子额度覆盖：显式 seedCents 优先于全局缺省，封顶防手滑', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');

    // 显式 $10 覆盖缺省 $50——批量试用开户的成本阀门
    const provision = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants',
      headers: auth(operator.token),
      payload: { tenantName: '试用企业', displayName: '试用负责人', email: 'trial@example.com', password: 'passw0rd123', seedCents: 1000 },
    });
    expect(provision.statusCode).toBe(201);
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'trial@example.com', password: 'passw0rd123' },
    });
    const billing = await app.inject({ method: 'GET', url: '/api/v1/billing', headers: auth(login.json().token) });
    expect(billing.json().balance.cents).toBe(1000);

    // 缺省仍走全局 $50
    const provisionDefault = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants',
      headers: auth(operator.token),
      payload: { tenantName: '缺省企业', displayName: '缺省负责人', email: 'default@example.com', password: 'passw0rd123' },
    });
    expect(provisionDefault.statusCode).toBe(201);
    const loginDefault = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'default@example.com', password: 'passw0rd123' },
    });
    const billingDefault = await app.inject({ method: 'GET', url: '/api/v1/billing', headers: auth(loginDefault.json().token) });
    expect(billingDefault.json().balance.cents).toBe(5000);

    // 超额封顶——十万分之一手滑不会变成一万美金
    const overflow = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/tenants',
      headers: auth(operator.token),
      payload: { tenantName: '超额企业', displayName: '某人', email: 'overflow@example.com', password: 'passw0rd123', seedCents: 99999999 },
    });
    expect(overflow.statusCode).toBe(400);
    await app.close();
  });

  it('扁平账号清单：跨租户聚合+租户名联查+搜索过滤+不含他租户业务内容', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    await registerUser(app, 'zhangsan@example.com', '张三企业');

    const all = await app.inject({ method: 'GET', url: '/api/v1/platform/users', headers: auth(operator.token) });
    expect(all.statusCode).toBe(200);
    const { users } = all.json() as { users: Array<Record<string, unknown>> };
    expect(users.length).toBeGreaterThanOrEqual(2);
    const row = users.find((u) => u.email === 'zhangsan@example.com');
    expect(row).toBeTruthy();
    expect(row!.tenantName).toBe('张三企业');
    expect(row!.role).toBe('OWNER');

    const filtered = await app.inject({ method: 'GET', url: '/api/v1/platform/users?search=zhangsan', headers: auth(operator.token) });
    const filteredUsers = (filtered.json() as { users: Array<Record<string, unknown>> }).users;
    expect(filteredUsers.length).toBe(1);
    expect(filteredUsers[0]!.email).toBe('zhangsan@example.com');
    await app.close();
  });

  it('重置密码：新密码即时生效旧密码失效、审计不含密码', async () => {
    const { app } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    const victim = await registerUser(app, 'resetme@example.com', '被重置企业');
    void victim;

    // 先查出 victim userId
    const list = await app.inject({ method: 'GET', url: '/api/v1/platform/users?search=resetme', headers: auth(operator.token) });
    const userId = (list.json() as { users: Array<{ id: string }> }).users[0]!.id;

    const reset = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/users/' + userId + '/password',
      headers: auth(operator.token),
      payload: { password: 'newpassw0rd99' },
    });
    expect(reset.statusCode).toBe(200);

    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'resetme@example.com', password: 'passw0rd123' },
    });
    expect(oldLogin.statusCode).toBe(401);
    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'resetme@example.com', password: 'newpassw0rd99' },
    });
    expect(newLogin.statusCode).toBe(200);

    // 审计纪律：action 在、after 不含任何密码字样
    const audits = await app.inject({ method: 'GET', url: '/api/v1/audit-events?limit=20', headers: auth(operator.token) });
    const items = (audits.json() as { items: Array<{ action: string; after?: unknown }> }).items;
    const record = items.find((e) => e.action === 'platform.password_reset');
    expect(record).toBeTruthy();
    expect(JSON.stringify(record!.after)).not.toContain('newpassw0rd');
    await app.close();
  });

  it('删除账号：成员可删且登录即死；末位 OWNER 409；删自己 400；确认邮箱不符 400', async () => {
    const { app, repository } = await createTestApp();
    const operator = await registerUser(app, 'owner@example.com', '平台自营');
    const victim = await registerUser(app, 'deleteme@example.com', '删人企业');
    void victim;

    const list = await app.inject({ method: 'GET', url: '/api/v1/platform/users', headers: auth(operator.token) });
    const users = (list.json() as { users: Array<{ id: string; email: string; role: string }> }).users;
    const victimRow = users.find((u) => u.email === 'deleteme@example.com')!;
    const operatorRow = users.find((u) => u.email === 'owner@example.com')!;

    // 确认邮箱不符
    const wrongConfirm = await app.inject({
      method: 'DELETE',
      url: '/api/v1/platform/users/' + victimRow.id,
      headers: auth(operator.token),
      payload: { confirmEmail: 'typo@example.com' },
    });
    expect(wrongConfirm.statusCode).toBe(400);
    expect(wrongConfirm.json().error.code).toBe('CONFIRM_EMAIL_MISMATCH');

    // 末位 ACTIVE OWNER 拒删
    const soleOwner = await app.inject({
      method: 'DELETE',
      url: '/api/v1/platform/users/' + victimRow.id,
      headers: auth(operator.token),
      payload: { confirmEmail: 'deleteme@example.com' },
    });
    expect(soleOwner.statusCode).toBe(409);
    expect(soleOwner.json().error.code).toBe('SOLE_OWNER');

    // 禁删自己
    const selfDel = await app.inject({
      method: 'DELETE',
      url: '/api/v1/platform/users/' + operatorRow.id,
      headers: auth(operator.token),
      payload: { confirmEmail: 'owner@example.com' },
    });
    expect(selfDel.statusCode).toBe(400);
    expect(selfDel.json().error.code).toBe('SELF_DELETE_FORBIDDEN');

    // 白盒补一个 OWNER 后受害账号可删（不再是末位）
    const members = [...repository.members.values()].filter((m) => m.tenantId === victimRow.id || m.email === 'deleteme@example.com');
    void members;
    const victimMember = repository.members.get(victimRow.id);
    expect(victimMember).toBeTruthy();
    // 直接降级受害者为 VIEWER——不再是 OWNER，防线自然解除
    repository.members.set(victimRow.id, { ...victimMember!, role: 'VIEWER' });

    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/platform/users/' + victimRow.id,
      headers: auth(operator.token),
      payload: { confirmEmail: 'deleteme@example.com' },
    });
    expect(del.statusCode).toBe(200);

    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'deleteme@example.com', password: 'passw0rd123' },
    });
    expect(login.statusCode).toBe(401);

    // 清单已无此人
    const after = await app.inject({ method: 'GET', url: '/api/v1/platform/users?search=deleteme', headers: auth(operator.token) });
    expect((after.json() as { users: unknown[] }).users.length).toBe(0);
    await app.close();
  });
});
