/**
 * 拍板计数漏报修复：对话/批量路径裸 DRAFT 草稿合成同形 pseudo 审批项并入 pendingApprovals——
 * 审批面是「等待你决定的事」统一口径；已被审批行覆盖（含已否决）的草稿不得重复或复活。
 */
import { expect, it } from 'vitest';
import { createTestApp, registerUser } from './helpers/app.js';
import { approvedMarketFixture, verifyFixture } from './verified-fixture.js';
import { decideAutopilotApprovals, getAutopilotDashboard } from '../src/workflows/autopilot.js';
import type { AutopilotApprovalItem } from '@firefly/shared';

async function seedCustomerWithChannel(repo: any, p: any, companyId: string) {
  const [row] = await repo.createCustomerIntake(
    p,
    companyId,
    [{ legalName: 'Naked Ltd', countryCode: 'SA', email: 'n@naked.example' }],
    false,
  );
  const customerId = row!.customerId;
  await verifyFixture(repo, p, customerId);
  const channel = await repo.createCustomerChannel(p, {
    companyId,
    customerId,
    contactId: null,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'n@naked.example',
    displayName: 'Buyer',
    verificationStatus: 'VERIFIED',
    sourceUrl: null,
  });
  return { customerId, channel };
}

it('裸 DRAFT 触达草稿并入 pendingApprovals，计数不再漏报', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { customerId, channel } = await seedCustomerWithChannel(repo, p, companyId);
  const draft = await repo.createOutreachDraft(p, {
    companyId,
    customerId,
    channelId: channel.id,
    channelType: 'EMAIL',
    subject: 'Catalogue request',
    chineseText: '您好，附上我方绝缘子目录。',
    localizedText: 'Hello, please find our insulator catalogue attached.',
    targetLanguage: 'en',
    rationale: [],
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    parentDraftId: null,
  });
  const dashboard = await getAutopilotDashboard(repo, p, companyId);
  const merged = dashboard.pendingApprovals.find((a) => a.id === `conv-draft-${draft.id}`);
  expect(merged).toBeDefined();
  expect(merged!.customerName).toBe('Naked Ltd');
  expect(merged!.draftKind).toBe('outreach');
  expect(merged!.status).toBe('PENDING');
});

it('已被审批行覆盖（含已否决）的草稿不重复不复活', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { customerId, channel } = await seedCustomerWithChannel(repo, p, companyId);
  const draft = await repo.createOutreachDraft(p, {
    companyId,
    customerId,
    channelId: channel.id,
    channelType: 'EMAIL',
    subject: 'Rejected draft',
    chineseText: '这封已被老板否决。',
    localizedText: 'This one was rejected.',
    targetLanguage: 'en',
    rationale: [],
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    parentDraftId: null,
  });
  // 审批行已 REJECTED——草稿状态仍停在 DRAFT（否决不回写草稿状态的现实）
  const rejectedItem: AutopilotApprovalItem = {
    id: 'rejected-cover-1',
    companyId,
    kind: 'OUTREACH_FIRST',
    riskTier: 'L2_BATCH',
    status: 'REJECTED',
    customerId,
    customerName: 'Naked Ltd',
    countryCode: 'SA',
    channelId: channel.id,
    toEmail: 'n@naked.example',
    draftId: draft.id,
    draftKind: 'outreach',
    subject: 'Rejected draft',
    previewText: '',
    chineseSummary: '',
    createdAt: new Date().toISOString(),
    revision: 0,
  };
  await repo.updateWorkspaceRecord(p, companyId, 'AUTOPILOT_BATCH', rejectedItem.id, rejectedItem as unknown as Record<string, unknown>);
  const dashboard = await getAutopilotDashboard(repo, p, companyId);
  expect(dashboard.pendingApprovals.find((a) => a.id === `conv-draft-${draft.id}`)).toBeUndefined();
  expect(dashboard.pendingApprovals.find((a) => a.draftId === draft.id)).toBeUndefined();
});

it('已复核（非 DRAFT）的草稿不进入合并', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { customerId, channel } = await seedCustomerWithChannel(repo, p, companyId);
  const draft = await repo.createOutreachDraft(p, {
    companyId,
    customerId,
    channelId: channel.id,
    channelType: 'EMAIL',
    subject: 'Reviewed one',
    chineseText: '已复核过的。',
    localizedText: 'Reviewed.',
    targetLanguage: 'en',
    rationale: [],
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    parentDraftId: null,
  });
  await repo.transitionOutreachDraft(p, draft.id, 'DRAFT', 'REVIEWED');
  const dashboard = await getAutopilotDashboard(repo, p, companyId);
  expect(dashboard.pendingApprovals.find((a) => a.id === `conv-draft-${draft.id}`)).toBeUndefined();
});

/* ---------- 批示包裸草稿决策（P1 死按钮修复行为锁） ---------- */

async function seedNakedDraft(repo: any, p: any, companyId: string, name = 'Naked Ltd') {
  const [row] = await repo.createCustomerIntake(p, companyId, [{ legalName: name, countryCode: 'SA', email: 'n@naked.example' }], false);
  const customerId = row!.customerId;
  await verifyFixture(repo, p, customerId);
  const channel = await repo.createCustomerChannel(p, {
    companyId,
    customerId,
    contactId: null,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'n@naked.example',
    displayName: 'Buyer',
    verificationStatus: 'OPERATOR_CONFIRMED',
    sourceUrl: null,
  });
  const draft = await repo.createOutreachDraft(p, {
    companyId,
    customerId,
    channelId: channel.id,
    channelType: 'EMAIL',
    subject: 'Catalogue request',
    chineseText: '您好，附上我方绝缘子目录。',
    localizedText: 'Hello, please find our catalogue attached.',
    targetLanguage: 'en',
    rationale: [],
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    parentDraftId: null,
  });
  return { customerId, channel, draft };
}

it('批准裸草稿：processed=1、草稿 DRAFT→REVIEWED 且不再现于待审面，无机器闸误伤', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { draft } = await seedNakedDraft(repo, p, companyId);

  const deps = { env: (app as any).env ?? {}, repository: repo, modelGateway: (app as any).modelGateway ?? {} } as any;
  const result = await decideAutopilotApprovals(deps, p, companyId, { ids: [`conv-draft-${draft.id}`], decision: 'APPROVE' });
  expect(result.processed).toBe(1);
  expect(result.approved).toBe(1);
  expect(result.manualCopyCount).toBe(1);
  expect(result.failed).toHaveLength(0);

  const after = await repo.getOutreachDraft(p, draft.id);
  expect(after?.status).toBe('REVIEWED');
  expect(after?.executionNote).toContain('批示包批复准发');

  const dashboard = await getAutopilotDashboard(repo, p, companyId);
  expect(dashboard.pendingApprovals.find((a) => a.id === `conv-draft-${draft.id}`)).toBeUndefined();
});

it('驳回裸草稿：草稿作废 SUPERSEDED 且经验沉淀计数入账', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { draft } = await seedNakedDraft(repo, p, companyId, 'Rejectable Ltd');

  const deps = { env: {}, repository: repo, modelGateway: {} } as any;
  const result = await decideAutopilotApprovals(deps, p, companyId, {
    ids: [`conv-draft-${draft.id}`],
    decision: 'REJECT',
    reason: '不要再提免费样品',
  });
  expect(result.processed).toBe(1);
  expect(result.rejected).toBe(1);
  const after = await repo.getOutreachDraft(p, draft.id);
  expect(after?.status).toBe('SUPERSEDED');
  expect(after?.executionNote).toContain('不要再提免费样品');
});

it('已排除客户的裸草稿批准被拒并给出诚实原因，草稿保持 DRAFT', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { draft, customerId } = await seedNakedDraft(repo, p, companyId, 'Excluded Ltd');
  await repo.updateCustomer(p, customerId, { status: 'DISQUALIFIED' });

  const deps = { env: {}, repository: repo, modelGateway: {} } as any;
  const result = await decideAutopilotApprovals(deps, p, companyId, { ids: [`conv-draft-${draft.id}`], decision: 'APPROVE' });
  expect(result.failed).toHaveLength(1);
  expect(result.failed[0]!.error).toContain('已排除');
  expect(result.approved).toBe(0);
  const after = await repo.getOutreachDraft(p, draft.id);
  expect(after?.status).toBe('DRAFT');
});

it('重复决策竞态安全：第二次批准跳过（草稿已非 DRAFT）', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { draft } = await seedNakedDraft(repo, p, companyId, 'Race Ltd');

  const deps = { env: {}, repository: repo, modelGateway: {} } as any;
  const first = await decideAutopilotApprovals(deps, p, companyId, { ids: [`conv-draft-${draft.id}`], decision: 'APPROVE' });
  expect(first.approved).toBe(1);
  const second = await decideAutopilotApprovals(deps, p, companyId, { ids: [`conv-draft-${draft.id}`], decision: 'APPROVE' });
  expect(second.processed).toBe(0);
  expect(second.approved).toBe(0);
});
