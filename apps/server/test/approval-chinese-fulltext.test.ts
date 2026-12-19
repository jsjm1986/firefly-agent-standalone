/**
 * 批示包中文全文富化（安全终审 UX 整改）：老板批复必须基于读懂的完整信息——
 * 120 字截断摘要+外语全文确认弹窗=盲批。读取时拼接草稿中文全文，覆盖存量条目。
 */
import { expect, it } from 'vitest';
import { createTestApp, registerUser } from './helpers/app.js';
import { approvedMarketFixture, verifyFixture } from './verified-fixture.js';
import { getAutopilotDashboard } from '../src/workflows/autopilot.js';
import type { AutopilotApprovalItem } from '@firefly/shared';

it('dashboard 待批示条目携带中文全文，不再是 120 字截断摘要', async () => {
  const { app: app2, repository: repo } = await createTestApp();
  const user = await registerUser(app2);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const [row] = await repo.createCustomerIntake(
    p,
    companyId,
    [{ legalName: 'Gamma Ltd', countryCode: 'GB', email: 'g@gamma.example' }],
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
    address: 'g@gamma.example',
    displayName: 'Buyer',
    verificationStatus: 'VERIFIED',
    sourceUrl: null,
  });
  // 中文全文超过 120 字——富化前只能看到截断版
  const longChinese = '尊敬的客户您好，'.repeat(30) + '期待合作。';
  const draft = await repo.createOutreachDraft(p, {
    companyId,
    customerId,
    channelId: channel.id,
    channelType: 'EMAIL',
    subject: 'Catalogue',
    chineseText: longChinese,
    localizedText: 'Dear customer, looking forward to cooperation.',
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
  const item: AutopilotApprovalItem = {
    id: 'fulltext-test-1',
    companyId,
    kind: 'OUTREACH_FIRST',
    riskTier: 'L3_REDLINE',
    status: 'PENDING',
    customerId,
    customerName: 'Gamma Ltd',
    countryCode: 'GB',
    channelId: channel.id,
    toEmail: 'g@gamma.example',
    draftId: draft.id,
    draftKind: 'outreach',
    subject: 'Catalogue',
    previewText: 'Dear customer...',
    chineseSummary: longChinese.slice(0, 120),
    createdAt: new Date().toISOString(),
    revision: 0,
  };
  await repo.updateWorkspaceRecord(p, companyId, 'AUTOPILOT_BATCH', item.id, item as unknown as Record<string, unknown>);
  const dashboard = await getAutopilotDashboard(repo, p, companyId);
  const pending = dashboard.pendingApprovals.find((a) => a.id === item.id);
  expect(pending).toBeDefined();
  expect(pending!.chineseFullText).toBe(longChinese);
  expect(pending!.chineseFullText!.length).toBeGreaterThan(120);
});
