import { describe, expect, it, vi } from 'vitest';
import { FakeModelGateway } from '@firefly/domain';
import { verifyFixture } from './verified-fixture.js';
import { auth, createTestApp, registerUser } from './helpers/app.js';
import type { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;
const principalOf = (user: RegisteredUser): Principal => ({ ...user.principal, role: user.principal.role as Principal['role'] });

/**
 * 外贸注册名本地化回路行为锁。
 * 缺陷史：本地化层纪律「不音译公司名」+画像无 foreignTradeName 槽位 → 越南语稿裸插中文注册名，
 * 买家无法阅读。修复后：画像结构化槽位 → edit-draft 重译注入 → 本地化逐字使用；缺失时保留中文原名。
 */

async function customerWithVerifiedEmail(repository: MemoryRepository, user: RegisteredUser, companyId: string) {
  const principal = principalOf(user);
  await repository.createCustomerIntake(
    principal,
    companyId,
    [
      {
        legalName: '外贸名测试采购商',
        countryCode: 'VN',
        domain: 'buyer-vn.example.com',
        contact: 'Buyer',
        email: 'buyer@buyer-vn.example.com',
      },
    ],
    false,
  );
  const customer = (await repository.listCustomers(principal, companyId))[0];
  if (!customer) throw new Error('测试客户创建失败');
  const channel = await repository.createCustomerChannel(principal, {
    companyId,
    customerId: customer.id,
    contactId: customer.contacts[0]?.id ?? null,
    type: 'EMAIL',
    scope: 'CONTACT',
    address: 'buyer@buyer-vn.example.com',
    displayName: 'Buyer',
    verificationStatus: 'VERIFIED',
    sourceUrl: null,
  });
  return { principal, customer, channel };
}

async function draftFixture(repository: MemoryRepository, principal: Principal, companyId: string, customerId: string, channelId: string) {
  return repository.createOutreachDraft(principal, {
    companyId,
    customerId,
    channelId,
    channelType: 'EMAIL',
    targetLanguage: 'Vietnamese',
    subject: 'Cách điện thủy tinh',
    chineseText: '尊敬的客户：我司主营钢化玻璃绝缘子，请问贵方下一批采购计划的时间窗口？',
    localizedText: 'Kính gửi Quý Công ty...',
    rationale: [],
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    parentDraftId: null,
  });
}

describe('外贸注册名本地化回路', () => {
  it('画像含 foreignTradeName 时 edit-draft 重译注入该名', async () => {
    const modelGateway = new FakeModelGateway();
    const { app, repository } = await createTestApp({}, { modelGateway });
    try {
      const user = await registerUser(app);
      const principal = principalOf(user);
      const { customer, channel } = await customerWithVerifiedEmail(repository, user, user.company.id);
      await verifyFixture(repository, principal, customer.id);
      await repository.createProfile(principal, {
        companyId: user.company.id,
        modelProvider: 'fake',
        modelName: 'fake',
        modelMode: 'simulated',
        profile: {
          companyIdentity: {
            businessNature: '制造企业',
            developmentStage: '起步期',
            headquarters: '中国四川',
            facilities: [],
            businessScope: [],
            foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.',
          },
        },
        claims: [],
      });
      const original = await draftFixture(repository, principal, user.company.id, customer.id, channel.id);
      const spy = vi.spyOn(modelGateway, 'localizeOutreachDraft');
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          action: 'edit-draft',
          payload: {
            draftId: original.id,
            body: '尊敬的客户：我司主营钢化玻璃绝缘子，请问贵方下一批采购招标的时间窗口和供应商注册资料要求？',
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toMatchObject({ foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' });
    } finally {
      await app.close();
    }
  });

  it('画像缺 foreignTradeName 槽位时注入 null（本地化层保留中文原名严禁音译）', async () => {
    const modelGateway = new FakeModelGateway();
    const { app, repository } = await createTestApp({}, { modelGateway });
    try {
      const user = await registerUser(app);
      const principal = principalOf(user);
      const { customer, channel } = await customerWithVerifiedEmail(repository, user, user.company.id);
      await verifyFixture(repository, principal, customer.id);
      await repository.createProfile(principal, {
        companyId: user.company.id,
        modelProvider: 'fake',
        modelName: 'fake',
        modelMode: 'simulated',
        profile: {
          companyIdentity: {
            businessNature: '制造企业',
            developmentStage: '起步期',
            headquarters: '中国四川',
            facilities: [],
            businessScope: [],
          },
        },
        claims: [],
      });
      const original = await draftFixture(repository, principal, user.company.id, customer.id, channel.id);
      const spy = vi.spyOn(modelGateway, 'localizeOutreachDraft');
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          action: 'edit-draft',
          payload: {
            draftId: original.id,
            body: '尊敬的客户：我司主营钢化玻璃绝缘子，请问贵方下一批采购招标的时间窗口和供应商注册资料要求？',
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toMatchObject({ foreignTradeName: null });
    } finally {
      await app.close();
    }
  });

  it('企业尚无画像时注入 null 不阻塞改稿（安全降级）', async () => {
    const modelGateway = new FakeModelGateway();
    const { app, repository } = await createTestApp({}, { modelGateway });
    try {
      const user = await registerUser(app);
      const principal = principalOf(user);
      const { customer, channel } = await customerWithVerifiedEmail(repository, user, user.company.id);
      await verifyFixture(repository, principal, customer.id);
      const original = await draftFixture(repository, principal, user.company.id, customer.id, channel.id);
      const spy = vi.spyOn(modelGateway, 'localizeOutreachDraft');
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          action: 'edit-draft',
          payload: {
            draftId: original.id,
            body: '尊敬的客户：我司主营钢化玻璃绝缘子，请问贵方下一批采购招标的时间窗口和供应商注册资料要求？',
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toMatchObject({ foreignTradeName: null });
    } finally {
      await app.close();
    }
  });

  it('企业主体记录 foreignTradeName 优先于画像槽位注入（注册孪生为权威源）', async () => {
    const modelGateway = new FakeModelGateway();
    const { app, repository } = await createTestApp({}, { modelGateway });
    try {
      const user = await registerUser(app);
      const principal = principalOf(user);
      const company = await repository.createCompany(principal, {
        legalName: '四川安玻电力科技有限公司',
        displayName: '安玻电力',
        countryCode: 'CN',
        foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.',
      });
      const { customer, channel } = await customerWithVerifiedEmail(repository, user, company.id);
      await verifyFixture(repository, principal, customer.id);
      await repository.createProfile(principal, {
        companyId: company.id,
        modelProvider: 'fake',
        modelName: 'fake',
        modelMode: 'simulated',
        profile: {
          companyIdentity: {
            businessNature: '制造企业',
            developmentStage: '起步期',
            headquarters: '中国四川',
            facilities: [],
            businessScope: [],
            foreignTradeName: 'AI Suggested Different Name Ltd.',
          },
        },
        claims: [],
      });
      const original = await draftFixture(repository, principal, company.id, customer.id, channel.id);
      const spy = vi.spyOn(modelGateway, 'localizeOutreachDraft');
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          action: 'edit-draft',
          payload: {
            draftId: original.id,
            body: '尊敬的客户：我司主营钢化玻璃绝缘子，请问贵方下一批采购招标的时间窗口和供应商注册资料要求？',
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toMatchObject({ foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' });
    } finally {
      await app.close();
    }
  });
});
