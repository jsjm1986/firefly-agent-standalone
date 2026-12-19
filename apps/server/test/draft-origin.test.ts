/**
 * FE-07④ 草稿来源徽章：AI/AUTO/MANUAL 三元经仓储落库读回。
 * 创建点接线事实：autopilot 系统周期两处显式 'AUTO'；邮件中心手动保存 'MANUAL'；
 * conversation_reply 等用户触发路径缺省 'AI'；换版（relocalize）继承母版 origin。
 */
import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { hashPassword } from '@firefly/domain';

async function seed() {
  const repository = new MemoryRepository();
  const { principal } = await repository.registerTenantOwner({
    email: 'owner@example.com',
    tenantName: '测试企业',
    displayName: '测试员',
    passwordHash: await hashPassword('passw0rd123'),
  });
  const company = await repository.createCompany(principal, {
    legalName: '测试制造有限公司',
    displayName: '测试制造',
    industry: '泵业',
  });
  await repository.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: 'Acme Pumps', countryCode: 'DE', email: 'buyer@acme.example.com' }],
    false,
  );
  const customer = (await repository.listCustomers(principal, company.id))[0];
  if (!customer) throw new Error('测试客户创建失败');
  const channels = await repository.listCustomerChannels(principal, customer.id);
  const channel =
    channels[0] ??
    (await repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: customer.id,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'buyer@acme.example.com',
    }));
  return { repository, principal, company, customer, channel };
}

const baseOutreach = {
  channelType: 'EMAIL',
  targetLanguage: 'en',
  subject: 'Intro',
  chineseText: '您好',
  localizedText: 'Hello',
  rationale: ['测试'],
  warnings: [],
  evidenceClaimIds: [],
  modelProvider: 'fake',
  modelName: 'fake',
  modelMode: 'real',
  parentDraftId: null,
};

describe('草稿来源标记（FE-07④）', () => {
  it('outreach 草稿：缺省 AI、显式 AUTO/MANUAL 均落库读回', async () => {
    const { repository, principal, company, customer, channel } = await seed();
    const common = { ...baseOutreach, companyId: company.id, customerId: customer.id, channelId: channel.id };

    const defaulted = await repository.createOutreachDraft(principal, { ...common, customerId: customer.id });
    expect(defaulted.origin ?? 'AI').toBe('AI');

    const auto = await repository.createOutreachDraft(principal, {
      ...common,
      channelId: (
        await repository.createCustomerChannel(principal, {
          companyId: company.id,
          customerId: customer.id,
          type: 'EMAIL',
          scope: 'COMPANY',
          address: 'second@acme.example.com',
        })
      ).id,
      origin: 'AUTO',
    });
    expect(auto.origin).toBe('AUTO');

    const manual = await repository.createOutreachDraft(principal, {
      ...common,
      channelId: (
        await repository.createCustomerChannel(principal, {
          companyId: company.id,
          customerId: customer.id,
          type: 'EMAIL',
          scope: 'COMPANY',
          address: 'third@acme.example.com',
        })
      ).id,
      origin: 'MANUAL',
    });
    expect(manual.origin).toBe('MANUAL');

    const listed = await repository.listOutreachDrafts(principal, customer.id);
    expect(listed.map((d) => d.origin).sort()).toEqual(['AI', 'AUTO', 'MANUAL']);
  });

  it('reply 草稿：AUTO 落库且换版链上 origin 可继承透传', async () => {
    const { repository, principal, company, customer, channel } = await seed();
    const convo = await repository.ensureConversation(principal, company.id, customer.id);
    const base = {
      companyId: company.id,
      conversationId: convo.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      targetLanguage: 'en',
      subject: 'Re: hello',
      chineseText: '回复',
      localizedText: 'Reply',
      rationale: ['测试'],
      communicationSummary: '测试往来',
      missingInformation: [],
      recommendedNextAction: '跟进',
      warnings: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'real',
    };
    const parent = await repository.createReplyDraft(principal, { ...base, origin: 'AUTO', parentDraftId: null });
    expect(parent.origin).toBe('AUTO');

    // 换版：threads relocalize 路径显式继承母版 origin（此处模拟同一透传语义）
    const child = await repository.createReplyDraft(principal, {
      ...base,
      localizedText: 'Reply v2',
      origin: parent.origin ?? 'AI',
      parentDraftId: parent.id,
    });
    expect(child.origin).toBe('AUTO');
    expect(child.version).toBe(parent.version + 1);

    const listed = await repository.listReplyDrafts(principal, convo.id);
    expect(listed.every((d) => d.origin === 'AUTO')).toBe(true);
  });

  it('创建点接线静态核验：autopilot 两处 AUTO、邮件中心 MANUAL、threads 继承', async () => {
    const { readFileSync } = await import('node:fs');
    const autopilot = readFileSync(new URL('../src/workflows/autopilot.ts', import.meta.url), 'utf8');
    const autoCount = (autopilot.match(/origin: 'AUTO'/g) ?? []).length;
    expect(autoCount).toBeGreaterThanOrEqual(2);

    const mailCenter = readFileSync(new URL('../src/routes/mail-center.ts', import.meta.url), 'utf8');
    expect((mailCenter.match(/origin: 'MANUAL'/g) ?? []).length).toBeGreaterThanOrEqual(2);

    const threads = readFileSync(new URL('../src/routes/threads.ts', import.meta.url), 'utf8');
    expect(threads).toContain('origin: found.draft.origin');
  });
});
