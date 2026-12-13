/**
 * 配额修复回归（项 7/8）：
 * - edit-draft（重新本地化）对齐旧 relocalize 端点扣 AI_ACTION；
 * - transition-content 导出配额在 CAS 成功后扣减，重复导出 409 不再烧配额。
 */
import { describe, expect, it } from 'vitest';
import { seedAnboDemo } from '@firefly/domain';
import { createDeterministicTestApp } from './helpers/deterministic.js';
import { auth, registerUser } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';

async function fixtureWithBilling() {
  const fixture = await createDeterministicTestApp({ BILLING_ENFORCEMENT_ENABLED: true });
  const user = await registerUser(fixture.app);
  const principal = { ...user.principal, role: 'OWNER' as const } as Principal;
  const seeded = await seedAnboDemo(fixture.repository as never, principal as never);
  await fixture.repository.ensureTrialSubscription(principal, 14);
  return { ...fixture, user, principal, seeded };
}

async function counterUsed(
  repository: Awaited<ReturnType<typeof fixtureWithBilling>>['repository'],
  principal: Principal,
  metric: string,
): Promise<number> {
  const subscription = await repository.getActiveSubscription(principal);
  const counters = await repository.getUsageCounters(principal, String(subscription?.currentPeriodStart ?? ''));
  return counters.find((row) => row.metric === metric)?.used ?? 0;
}

describe('ui-actions 配额接线', () => {
  it('edit-draft 扣减 AI_ACTION（对齐旧 relocalize 端点）', async () => {
    const { app, repository, user, principal, seeded } = await fixtureWithBilling();
    const customer = (await repository.listCustomers(principal, seeded.company.id)).find((c) => c.status === 'READY_FOR_OUTREACH')!;
    const channel = (await repository.listCustomerChannels(principal, customer.id)).find(
      (c) => c.type === 'EMAIL' && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus),
    )!;
    const draft = await repository.createOutreachDraft(principal, {
      companyId: seeded.company.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: channel.type,
      targetLanguage: 'English',
      subject: 'Technical index',
      chineseText: '您好，想确认贵司的采购时间线与技术要求，我们再提供匹配的型号资料索引。',
      localizedText: 'Hello, we would like to confirm your procurement timeline.',
      rationale: ['依据'],
      warnings: [],
      evidenceClaimIds: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
      parentDraftId: null,
    } as never);
    const before = await counterUsed(repository, principal, 'AI_ACTION');
    const edited = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: {
        action: 'edit-draft',
        payload: { draftId: draft.id, body: '您好，请先确认电压等级、机械强度和项目时间，我们再提供匹配的型号资料索引。' },
      },
    });
    expect(edited.statusCode).toBe(200);
    expect(await counterUsed(repository, principal, 'AI_ACTION')).toBe(before + 1);
    await app.close();
  });

  it('导出配额在 CAS 成功后扣：重复导出 409 不再烧 CONTENT_EXPORT 配额', async () => {
    const { app, repository, user, principal, seeded } = await fixtureWithBilling();
    const project = await repository.createContentProject(principal, {
      companyId: seeded.company.id,
      format: 'ARTICLE',
      platform: 'LINKEDIN',
      audience: '输电 EPC',
      targetLanguage: 'English',
      assetIds: [],
      parentProjectId: null,
      chineseTitle: '型号资料索引',
      chineseBody: '正文',
      localizedTitle: 'Technical index',
      localizedBody: 'Body',
      visualBrief: '',
      storyboard: [],
      callToAction: '联系',
      evidenceClaimIds: [],
      warnings: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
    });
    const ui = (action: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/v1/ui-actions', headers: auth(user.token), payload: { action, payload } });
    expect((await ui('transition-content', { projectId: project.id, action: 'review' })).statusCode).toBe(200);
    const before = await counterUsed(repository, principal, 'CONTENT_EXPORT');
    expect((await ui('transition-content', { projectId: project.id, action: 'export' })).statusCode).toBe(200);
    const afterFirst = await counterUsed(repository, principal, 'CONTENT_EXPORT');
    expect(afterFirst).toBe(before + 1);
    // 重复导出：409 且配额不再增加（修复前 transition 前扣减会白烧一次）。
    const repeat = await ui('transition-content', { projectId: project.id, action: 'export' });
    expect(repeat.statusCode).toBe(409);
    expect(await counterUsed(repository, principal, 'CONTENT_EXPORT')).toBe(afterFirst);
    // review 路径不扣 CONTENT_EXPORT。
    expect(await counterUsed(repository, principal, 'CONTENT_EXPORT')).toBe(afterFirst);
    await app.close();
  });
});
