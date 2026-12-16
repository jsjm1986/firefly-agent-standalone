import { verifyFixture } from './verified-fixture.js';
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import type { Principal, Repository } from '../src/db/types.js';

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>): Principal => ({
  ...user.principal,
  role: user.principal.role as Principal['role'],
});

/** 直接经 repository 造画像 + 已批准 claim（确定性模型）。 */
async function seedApprovedProfile(repository: Repository, principal: Principal, companyId: string) {
  const result = await repository.createProfile(principal, {
    companyId,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    profile: {
      companySummary: { zh: '测试企业摘要' },
      companyIdentity: { businessNature: '工业制造企业' },
      coreProducts: [{ nameZh: '钢化玻璃绝缘子' }],
    },
    claims: [{ category: 'core_product', claimText: '主营钢化玻璃绝缘子', confidence: 0.9, sensitive: false }],
  } as never);
  await repository.decideClaim(principal, result.claims[0]!.id, 'APPROVED');
  return result;
}

async function seedReadyCustomer(repository: Repository, principal: Principal, companyId: string) {
  await repository.createCustomerIntake(
    principal,
    companyId,
    [{ legalName: '巴西买家', countryCode: 'BR', email: 'buyer@example.com', buyerType: '输电运营商' }],
    false,
  );
  const [customer] = await repository.listCustomers(principal, companyId);
  await verifyFixture(repository, principal, customer!.id);
  const channel = await repository.createCustomerChannel(principal, {
    companyId,
    customerId: customer!.id,
    contactId: null,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'buyer@example.com',
    displayName: '买家',
    verificationStatus: 'OPERATOR_CONFIRMED',
    sourceUrl: null,
  });
  return { customer: (await repository.getCustomer(principal, customer!.id))!, channel };
}

describe('POST outreach-batches REST 端点', () => {
  it('多联系人需显式选择，同一地址对应渠道必须一致，草稿记录沟通方向', async () => {
    const { app, repository } = await createTestApp();
    try {
      const u = await registerUser(app);
      const principal = principalOf(u);
      const company = u.company;
      await seedApprovedProfile(repository, principal, company.id);
      const { customer } = await seedReadyCustomer(repository, principal, company.id);
      const other = await repository.createCustomerChannel(principal, {
        customerId: customer.id,
        companyId: company.id,
        type: 'EMAIL',
        scope: 'COMPANY',
        contactId: null,
        displayName: '采购',
        address: 'second@example.com',
        sourceUrl: null,
        verificationStatus: 'OPERATOR_CONFIRMED',
      });
      const send = (extra: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/companies/' + company.id + '/outreach-batches',
          headers: auth(u.token),
          payload: { customerIds: [customer.id], ...extra },
        });
      expect((await send({ channelStrategy: 'EMAIL' })).json().skipped[0].code).toBe('RECIPIENT_REQUIRED');
      const channels = { [customer.id]: other.id };
      expect((await send({ channels, channelStrategy: 'WHATSAPP' })).json().summary.generated).toBe(0);
      const draft = (await send({ channels, channelStrategy: 'EMAIL', focus: ['样品或试用'] })).json().items[0].draft;
      expect(draft.channelId).toBe(other.id);
      expect(draft.rationale.join(' ')).toContain('样品或试用');
    } finally {
      await app.close();
    }
  });
  it('生成草稿批次：目标语言推断/批次摘要/幂等重生成；角色与租户隔离', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '外联测试制造有限公司', displayName: '外联测试' });
    await seedApprovedProfile(repository, principal, company.id);
    const { customer } = await seedReadyCustomer(repository, principal, company.id);

    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/outreach-batches`,
      headers: auth(user.token),
      payload: { customerIds: [customer.id] },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body.batchId).toBeTruthy();
    expect(body.summary).toEqual({ requested: 1, generated: 1, skipped: 0 });
    expect(body.items).toHaveLength(1);
    expect(body.items[0].customer.id).toBe(customer.id);
    expect(body.items[0].draft.targetLanguage).toBe('Portuguese');
    expect(body.reviewRequired).toBe(true);
    expect(body.manualExecutionOnly).toBe(true);

    // 幂等再生成：第二次依然 201（parent 链替换式）
    const second = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/outreach-batches`,
      headers: auth(user.token),
      payload: { customerIds: [customer.id] },
    });
    expect(second.statusCode).toBe(201);
    expect(second.json().summary.generated).toBe(1);

    // VIEWER 无写权限 / 跨租户 404
    const viewerToken = app.jwt.sign({ tenantId: principal.tenantId, userId: 'viewer-user', email: 'v@example.com', role: 'VIEWER' });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/companies/${company.id}/outreach-batches`,
          headers: auth(viewerToken),
          payload: { customerIds: [customer.id] },
        })
      ).statusCode,
    ).toBe(403);
    const other = await registerUser(app, 'other@example.com');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/companies/${company.id}/outreach-batches`,
          headers: auth(other.token),
          payload: { customerIds: [customer.id] },
        })
      ).statusCode,
    ).toBe(404);
    await app.close();
  });

  it('门槛与跳过语义：无画像 409 / 无批准事实 409 / 未就绪客户与缺渠道进 skipped', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '外联测试制造有限公司', displayName: '外联测试' });
    const { customer } = await seedReadyCustomer(repository, principal, company.id);

    // customerIds 必填（缺省 → 400 VALIDATION_ERROR）
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/companies/${company.id}/outreach-batches`,
          headers: auth(user.token),
          payload: {},
        })
      ).statusCode,
    ).toBe(400);

    // 无画像 → 409 PROFILE_REQUIRED
    const noProfile = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/outreach-batches`,
      headers: auth(user.token),
      payload: { customerIds: [customer.id] },
    });
    expect(noProfile.statusCode).toBe(409);
    expect(noProfile.json().error.code).toBe('PROFILE_REQUIRED');

    // 画像存在但无已批准事实 → 409 APPROVED_CLAIM_REQUIRED
    const unapproved = await repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
      profile: { companySummary: { zh: 'x' } },
      claims: [{ category: 'core_product', claimText: '未批准事实', confidence: 0.5, sensitive: false }],
    } as never);
    const noClaims = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/outreach-batches`,
      headers: auth(user.token),
      payload: { customerIds: [customer.id] },
    });
    expect(noClaims.statusCode).toBe(409);
    expect(noClaims.json().error.code).toBe('APPROVED_CLAIM_REQUIRED');

    // 批准后：核验中客户进 skipped(CUSTOMER_NOT_READY)；无渠道 READY 客户进 skipped(CHANNEL_NOT_READY)
    await repository.decideClaim(principal, unapproved.claims[0]!.id, 'APPROVED');
    await repository.createCustomerIntake(
      principal,
      company.id,
      [
        { legalName: '核验客户', countryCode: 'ES', email: 'es@example.com' },
        { legalName: '无渠道客户', countryCode: 'FR', email: 'fr@example.com' },
      ],
      false,
    );
    const all = await repository.listCustomers(principal, company.id);
    const verifying = all.find((row) => row.legalName === '核验客户')!;
    const noChannel = all.find((row) => row.legalName === '无渠道客户')!;
    await repository.updateCustomer(principal, noChannel.id, { status: 'READY_FOR_OUTREACH' });

    const mixed = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/outreach-batches`,
      headers: auth(user.token),
      payload: { customerIds: [verifying.id, noChannel.id, customer.id] },
    });
    expect(mixed.statusCode).toBe(201);
    const summary = mixed.json().summary;
    expect(summary.requested).toBe(3);
    expect(summary.generated).toBe(1);
    expect(summary.skipped).toBe(2);
    const codes = mixed
      .json()
      .skipped.map((row: { code: string }) => row.code)
      .sort();
    expect(codes).toEqual(['CHANNEL_NOT_READY', 'CUSTOMER_NOT_READY']);
    await app.close();
  });
});

describe('company-media 端点', () => {
  it('普通租户清单为空；未认证 401；未知 hash 的 open/file 均 404', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '影像测试制造有限公司', displayName: '影像测试' });

    // 未认证 → 401
    expect((await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/company-media` })).statusCode).toBe(401);
    // 非私有案例空间 → 空清单（且当前公开仓库影像目录本就为空，双系统一致）
    const list = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/company-media`, headers: auth(user.token) });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toEqual([]);
    expect(list.headers['cache-control']).toContain('no-store');

    // 未知 hash → open 404
    const open = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/company-media/deadbeef/open`,
      headers: auth(user.token),
    });
    expect(open.statusCode).toBe(404);

    // file 端点无 authenticate：伪造签名/过期 expires/未知 hash 一律 404（签名本身即授权，错漏即不存在）
    const file = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/company-media/deadbeef/file?expires=9999999999&signature=${'0'.repeat(64)}`,
    });
    expect(file.statusCode).toBe(404);
    const noParams = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/company-media/deadbeef/file` });
    expect(noParams.statusCode).toBe(404);
    await app.close();
  });
});
