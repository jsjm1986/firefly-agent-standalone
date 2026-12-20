/**
 * 托管发信 UNCERTAIN 接线测试（安全终审 Wave 1）：结局不确定时草稿卡死 SENDING
 * 等待人工核对——绝不回退 REVIEWED 授权无感知重发（重复冷邮件=发件域信誉熔断）。
 * 对照组：DATA 提交前的明确失败仍安全回退 REVIEWED 不锁死客户。
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { approvedMarketFixture, verifyFixture } from './verified-fixture.js';
import { saveAutopilotPolicy, dispatchApprovalDraft, getAutopilotPolicy } from '../src/workflows/autopilot.js';
import { FakeModelGateway } from '@firefly/domain';
import { testEnv } from '../src/env.js';
import type { SmtpTransport } from '../src/mail/smtp-imap.js';
import type { AutopilotApprovalItem } from '@firefly/shared';

const KEY = 'test-encryption-key-for-uncertain-32b';

async function fixture(transport: SmtpTransport) {
  const { app, repository: r } = await createTestApp({ EMAIL_TOKEN_ENCRYPTION_KEY: KEY }, { smtpTransport: transport });
  const u = await registerUser(app);
  const p = { ...u.principal, role: 'OWNER' as const };
  const companyId = u.company.id;
  await approvedMarketFixture(r, p, companyId);
  const [row] = await r.createCustomerIntake(
    p,
    companyId,
    [{ legalName: 'Beta Ltd', countryCode: 'GB', email: 'buyer@beta.example' }],
    false,
  );
  const customerId = row!.customerId;
  await verifyFixture(r, p, customerId);
  const channel = await r.createCustomerChannel(p, {
    companyId,
    customerId,
    contactId: null,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'buyer@beta.example',
    displayName: 'Buyer',
    verificationStatus: 'VERIFIED',
    sourceUrl: null,
  });
  // SMTP 邮箱配置走真实 API（加密落库链）
  const save = await app.inject({
    method: 'PUT',
    url: `/api/v1/companies/${companyId}/smtp-mailbox`,
    headers: auth(u.token),
    payload: {
      displayName: 'Export',
      senderEmail: 'export@factory.example',
      smtpHost: 'smtp.factory.example',
      smtpPort: 465,
      smtpSecure: true,
      smtpUser: 'export@factory.example',
      smtpPassword: 'super-secret',
      imapHost: 'imap.factory.example',
      imapPort: 993,
      imapSecure: true,
      enabled: true,
    },
  });
  expect(save.statusCode).toBe(200);
  // REVIEWED 态 outreach 草稿
  const draft = await r.createOutreachDraft(p, {
    companyId,
    customerId,
    channelId: channel.id,
    channelType: 'EMAIL',
    subject: 'Catalogue',
    chineseText: '您好',
    localizedText: 'Hello, may I send a catalogue?',
    targetLanguage: 'en',
    rationale: [],
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    parentDraftId: null,
  });
  await r.transitionOutreachDraft(p, draft.id, 'DRAFT', 'REVIEWED');
  const item: AutopilotApprovalItem = {
    id: 'test-item-1',
    companyId,
    kind: 'OUTREACH_FIRST',
    riskTier: 'L3_REDLINE',
    status: 'APPROVED',
    customerId,
    customerName: 'Beta Ltd',
    countryCode: 'GB',
    channelId: channel.id,
    toEmail: 'buyer@beta.example',
    draftId: draft.id,
    draftKind: 'outreach',
    subject: 'Catalogue',
    previewText: '',
    chineseSummary: '',
    createdAt: new Date().toISOString(),
    revision: 0,
  };
  const deps = {
    repository: r,
    modelGateway: new FakeModelGateway(),
    env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: KEY }),
    smtpTransport: transport,
  };
  await saveAutopilotPolicy(r, p, companyId, { enabled: true });
  return { r, p, companyId, draft, item, deps, customerId };
}

describe('托管发信 UNCERTAIN 接线', () => {
  it('结局不确定错误（smtpOutcomeUncertain）：草稿卡死 SENDING 不回退+审计留痕', async () => {
    const uncertainTransport: SmtpTransport = {
      async verify() {},
      async send() {
        const err = new Error('SMTP 连接超时') as Error & { smtpOutcomeUncertain?: boolean };
        err.smtpOutcomeUncertain = true;
        throw err;
      },
    };
    const { r, p, companyId, draft, item, deps } = await fixture(uncertainTransport);
    const policy = await getAutopilotPolicy(r, p, companyId);
    await expect(dispatchApprovalDraft(deps, p, companyId, item, policy)).rejects.toThrow('超时');
    const after = await r.getOutreachDraft(p, draft.id);
    expect(after?.status).toBe('SENDING'); // 关键断言：绝不回退 REVIEWED
    const audits = await r.listAudit(p, 100);
    expect(audits.some((a) => a.action === 'email.send_outcome_uncertain')).toBe(true);
  });

  it('对照：DATA 提交前的普通超时仍安全回退 REVIEWED——不锁死客户', async () => {
    const preDataTimeout: SmtpTransport = {
      async verify() {},
      async send() {
        throw new Error('SMTP 连接超时'); // 无打标——pre-data 相位失败
      },
    };
    const { r, p, companyId, draft, item, deps } = await fixture(preDataTimeout);
    const policy = await getAutopilotPolicy(r, p, companyId);
    await expect(dispatchApprovalDraft(deps, p, companyId, item, policy)).rejects.toThrow('超时');
    const after = await r.getOutreachDraft(p, draft.id);
    expect(after?.status).toBe('REVIEWED');
  });
});
