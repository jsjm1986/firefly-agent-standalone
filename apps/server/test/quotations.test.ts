import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { tradeCore } from '@firefly/domain';
import { auth, registerUser } from './helpers/app.js';
import { createDeterministicTestApp } from './helpers/deterministic.js';
import type { BuiltServer } from '../src/server.js';
import type { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;

const principalOf = (user: RegisteredUser): Principal => ({ ...user.principal, role: user.principal.role as Principal['role'] });

async function setupCompanyCustomer(app: BuiltServer, repository: MemoryRepository, user: RegisteredUser, domain = 'buyer.invalid') {
  const principal = principalOf(user);
  const company = await repository.createCompany(principal, { legalName: '测试制造有限公司', displayName: '测试制造', countryCode: 'CN' });
  await repository.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: '演练采购商', countryCode: 'US', domain, buyerType: '进口商' }],
    false,
  );
  const customer = (await repository.listCustomers(principal, company.id))[0];
  if (!customer) throw new Error('测试客户创建失败');
  return { principal, company, customer };
}

function validQuote(customerId: string) {
  const quote = tradeCore.demo();
  quote.customerId = customerId;
  return quote;
}

function viewerToken(app: BuiltServer, user: RegisteredUser, role: 'VIEWER' | 'REVIEWER' = 'VIEWER'): string {
  return app.jwt.sign({ tenantId: user.principal.tenantId, userId: randomUUID(), email: `${role.toLowerCase()}@example.com`, role });
}

describe('报价确定性 API', () => {
  it('保存前服务端权威校验，失败返回中文问题清单 details', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const { company, customer } = await setupCompanyCustomer(app, repository, user);
    const incomplete = tradeCore.makeQuote();
    incomplete.customerId = customer.id;

    const calculate = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations/calculate`,
      headers: auth(user.token),
      payload: incomplete,
    });
    expect(calculate.statusCode).toBe(200);
    expect(calculate.json().calculation.ready).toBe(false);
    expect(calculate.json().calculation.issues.length).toBeGreaterThan(0);

    const save = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
      payload: incomplete,
    });
    expect(save.statusCode).toBe(422);
    expect(save.json().error.code).toBe('QUOTE_INCOMPLETE');
    expect(save.json().error.message).toBe('报价存在未完成的核算项');
    expect(Array.isArray(save.json().error.details)).toBe(true);
    expect(save.json().error.details.length).toBeGreaterThan(0);
    expect(save.json().error.details.every((issue: { message?: string }) => /[一-龥]/.test(String(issue.message)))).toBe(true);
    await app.close();
  });

  it('幂等键同内容重放返回原版本，不同内容返回 409；revision 服务端递增且快照不可变', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const { company, customer } = await setupCompanyCustomer(app, repository, user);
    const input = validQuote(customer.id);
    input.id = 'client-controlled';
    input.revision = 999;
    const key = randomUUID();

    const first = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': key },
      payload: input,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().replayed).toBe(false);
    expect(first.json().version.revision).toBe(1);
    expect(first.json().version.id).not.toBe('client-controlled');
    expect(first.json().version.immutable).toBe(true);
    expect(first.json().version.status).toBe('DRAFT');
    expect(first.json().version.result.computedTotal).toBeTruthy();

    const replay = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': key },
      payload: input,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().replayed).toBe(true);
    expect(replay.json().version.id).toBe(first.json().version.id);

    const changed = { ...input, notes: '内容已经变化' };
    const conflict = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': key },
      payload: changed,
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

    const second = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
      payload: input,
    });
    expect(second.statusCode).toBe(201);
    expect(second.json().version.revision).toBe(2);
    expect(second.json().version.id).not.toBe(first.json().version.id);
    await app.close();
  });

  it('模板与演练算例端点保持旧契约，真实客户禁止 simulation', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const { company, customer } = await setupCompanyCustomer(app, repository, user);
    const template = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/quotations/template`,
      headers: auth(user.token),
    });
    expect(template.statusCode).toBe(200);
    expect(template.json().template.schema).toBe(1);
    expect(template.json().terms).toContain('CIF');
    expect(template.json().currencies).toContain('USD');
    expect(template.json().bases.shipment).toBe('每票');

    const example = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/quotations/template?example=1&customerId=${customer.id}`,
      headers: auth(user.token),
    });
    expect(example.statusCode).toBe(200);
    expect(example.json().template.simulation).toBe(true);
    expect(example.json().template.customerId).toBe(customer.id);

    await repository.createCustomerIntake(
      principalOf(user),
      company.id,
      [{ legalName: '真实采购商', countryCode: 'US', domain: 'real-buyer.example.com', buyerType: '进口商' }],
      false,
    );
    const realCustomer = (await repository.listCustomers(principalOf(user), company.id)).find((item) => item.legalName === '真实采购商');
    if (!realCustomer) throw new Error('真实客户创建失败');
    const simulation = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
      payload: validQuote(realCustomer.id),
    });
    expect(simulation.statusCode).toBe(422);
    expect(simulation.json().error.code).toBe('SIMULATION_NOT_ALLOWED');
    await app.close();
  });

  it('跨租户访问企业与报价均返回 404，低角色不能写报价', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const other = await registerUser(app, 'other@example.com');
    const { company, customer } = await setupCompanyCustomer(app, repository, user);
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
      payload: validQuote(customer.id),
    });
    expect(created.statusCode).toBe(201);
    const quoteId = created.json().version.id as string;

    const crossCompany = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/quotations`, headers: auth(other.token) });
    expect(crossCompany.statusCode).toBe(404);
    const crossVersion = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/quotations/${quoteId}`,
      headers: auth(other.token),
    });
    expect(crossVersion.statusCode).toBe(404);

    const viewer = viewerToken(app, user);
    const calculate = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations/calculate`,
      headers: auth(viewer),
      payload: validQuote(customer.id),
    });
    expect(calculate.statusCode).toBe(403);
    expect(calculate.json().error.code).toBe('FORBIDDEN');
    const save = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(viewer), 'idempotency-key': randomUUID() },
      payload: validQuote(customer.id),
    });
    expect(save.statusCode).toBe(403);

    const ownerRead = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/quotations/${quoteId}`,
      headers: auth(user.token),
    });
    expect(ownerRead.statusCode).toBe(200);
    expect(ownerRead.json().version.id).toBe(quoteId);
    const list = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/quotations`, headers: auth(user.token) });
    expect(list.statusCode).toBe(200);
    expect(list.json().items[0].id).toBe(quoteId);
    expect(list.json().items[0].total).toBeTruthy();
    await app.close();
  });
});
