import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import type { Principal, Repository } from '../src/db/types.js';

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>): Principal => ({
  ...user.principal,
  role: user.principal.role as Principal['role'],
});

/** 组合同步种子：两个客户（一个可触达 READY + 已确认渠道，一个 VERIFYING 无渠道）。 */
async function seedPortfolio(repository: Repository, principal: Principal, companyId: string) {
  await repository.createCustomerIntake(
    principal,
    companyId,
    [
      { legalName: '巴西 ready 客户', countryCode: 'BR', email: 'br@example.com', buyerType: '输电运营商' },
      { legalName: '西班牙核验客户', countryCode: 'ES', email: 'es@example.com', buyerType: '电网公司' },
    ],
    false,
  );
  const [br, es] = await repository.listCustomers(principal, companyId);
  await repository.updateCustomer(principal, br!.id, { status: 'READY_FOR_OUTREACH' });
  await repository.createCustomerChannel(principal, {
    companyId,
    customerId: br!.id,
    contactId: null,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'br@example.com',
    displayName: 'br',
    verificationStatus: 'OPERATOR_CONFIRMED',
    sourceUrl: null,
  });
  return { br: (await repository.getCustomer(principal, br!.id))!, es: es! };
}

describe('customer-portfolio 经营看板', () => {
  it('queues/summary/groups 聚合与 urgency 排序', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '看板测试制造有限公司', displayName: '看板测试' });
    await seedPortfolio(repository, principal, company.id);

    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio`,
      headers: auth(user.token),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.total).toBe(2);
    expect(body.summary.all).toBe(2);
    expect(Object.keys(body.queues)).toEqual(['VERIFY', 'FIRST_TOUCH', 'REPLY', 'FOLLOW', 'OPPORTUNITY', 'ENGAGED', 'CLOSED']);
    // ready 客户有可触达渠道 → FIRST_TOUCH；核验客户无渠道 → VERIFY
    expect(body.queues.FIRST_TOUCH).toBe(1);
    expect(body.queues.VERIFY).toBe(1);
    // urgency：FIRST_TOUCH(2) 排在 VERIFY(3) 前
    expect(body.items[0].work.queue).toBe('FIRST_TOUCH');
    expect(body.items[1].work.queue).toBe('VERIFY');
    expect(body.items[0]).toHaveProperty('lastActivityAt');
    expect(body.items[0]).toHaveProperty('daysInactive');
    expect(body.items[0]).toHaveProperty('needsAction');
    // groups 维度
    expect(body.groups.country.map((row: { name: string }) => row.name).sort()).toEqual(['BR', 'ES']);
    expect(body.groups.status[0].count).toBeGreaterThan(0);
    expect(body.eligibleTotal).toBe(2);
    await app.close();
  });

  it('queue/country/search/source/view 筛选与分页', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '看板测试制造有限公司', displayName: '看板测试' });
    await seedPortfolio(repository, principal, company.id);

    const firstTouch = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?queue=FIRST_TOUCH`,
      headers: auth(user.token),
    });
    expect(firstTouch.json().total).toBe(1);
    expect(firstTouch.json().eligibleTotal).toBe(2);

    const country = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?country=BR`,
      headers: auth(user.token),
    });
    expect(country.json().total).toBe(1);
    expect(country.json().items[0].customer.countryCode).toBe('BR');

    const search = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?search=${encodeURIComponent('西班牙')}`,
      headers: auth(user.token),
    });
    expect(search.json().total).toBe(1);
    expect(search.json().items[0].customer.legalName).toContain('西班牙');

    const noHit = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?search=zzz-none`,
      headers: auth(user.token),
    });
    expect(noHit.json().total).toBe(0);

    // 手工录入客户带 intakeReferences → OWN
    const own = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?source=OWN`,
      headers: auth(user.token),
    });
    expect(own.json().total).toBe(2);
    const discovery = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?source=DISCOVERY`,
      headers: auth(user.token),
    });
    expect(discovery.json().total).toBe(0);

    // 分页：pageSize=10（下限）一页全取；page=2 为空
    const page2 = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?page=2&pageSize=10`,
      headers: auth(user.token),
    });
    expect(page2.json().items).toHaveLength(0);
    expect(page2.json().total).toBe(2);

    // 跨租户 404
    const other = await registerUser(app, 'other@example.com');
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/customer-portfolio`, headers: auth(other.token) }))
        .statusCode,
    ).toBe(404);
    await app.close();
  });

  it('view=NEEDS_ACTION 过滤到期动作；assignee=me 过滤负责人', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '看板测试制造有限公司', displayName: '看板测试' });
    const { br } = await seedPortfolio(repository, principal, company.id);
    // 到期下一步 → needsAction
    await repository.updateCustomer(principal, br.id, {
      nextAction: '联系采购',
      nextActionAt: new Date(Date.now() - 3600_000).toISOString(),
    });

    const needsAction = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?view=NEEDS_ACTION`,
      headers: auth(user.token),
    });
    expect(needsAction.json().total).toBe(1);
    expect(needsAction.json().items[0].customer.id).toBe(br.id);
    expect(needsAction.json().items[0].needsAction).toBe(true);

    const mine = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?assignee=me`,
      headers: auth(user.token),
    });
    expect(mine.json().total).toBe(2);
    const nobody = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?assignee=11111111-1111-4111-8111-111111111111`,
      headers: auth(user.token),
    });
    expect(nobody.json().total).toBe(0);
    await app.close();
  });
});
