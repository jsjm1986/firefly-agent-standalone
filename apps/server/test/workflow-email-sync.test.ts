/** email_sync 工作流测试：匹配导入、zoho:messageId 去重幂等、步进式游标、连接与令牌门槛。 */
import { describe, expect, it } from 'vitest';
import { createWorkflowFixture, runWorkflow, type WorkflowFixture } from './helpers/workflows.js';
import type { EmailSyncFetchResult, EmailSyncFetcher } from '../src/workflows/definitions.js';
import type { Customer, EmailConnection } from '../src/db/types.js';

async function seedCompanyCustomer(fixture: WorkflowFixture, address = 'buyer@real-buyer.example.com') {
  const { repository, principal } = fixture;
  const company = await repository.createCompany(principal, {
    legalName: '邮箱同步测试制造有限公司',
    displayName: '邮箱同步测试',
    countryCode: 'CN',
  });
  await repository.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: '真实采购商', countryCode: 'US', domain: 'real-buyer.example.com', contact: 'Buyer', email: address }],
    false,
  );
  const customer = (await repository.listCustomers(principal, company.id))[0] as Customer;
  const channel = await repository.createCustomerChannel(principal, {
    companyId: company.id,
    customerId: customer.id,
    contactId: customer.contacts[0]?.id ?? null,
    type: 'EMAIL',
    scope: 'CONTACT',
    address,
    displayName: 'Buyer',
    verificationStatus: 'VERIFIED',
    sourceUrl: null,
  } as never);
  return { company, customer, channel };
}

async function seedConnection(fixture: WorkflowFixture, companyId: string, patch: Record<string, unknown> = {}): Promise<EmailConnection> {
  return fixture.repository.upsertEmailConnection(fixture.principal, {
    companyId,
    provider: 'ZOHO',
    domain: 'manufacturer.example',
    primarySender: 'sales@manufacturer.example',
    status: 'CONNECTED',
    providerAccountId: 'account-1',
    encryptedAccessToken: 'encrypted-access',
    encryptedRefreshToken: 'encrypted-refresh',
    ...patch,
  } as never);
}

function fakeFetcher(result: EmailSyncFetchResult, seen?: Array<{ cursor: string | null; limit: number }>): EmailSyncFetcher {
  return async ({ cursor, limit }) => {
    seen?.push({ cursor, limit });
    return result;
  };
}

const twoMails: EmailSyncFetchResult = {
  messages: [
    {
      messageId: 'msg-1',
      folderId: 'folder-1',
      fromAddress: 'Buyer <buyer@real-buyer.example.com>',
      subject: 'Type-test reports',
      text: 'Please share the type-test reports for evaluation.',
      receivedAt: new Date().toISOString(),
    },
    {
      messageId: 'msg-2',
      folderId: 'folder-1',
      fromAddress: 'stranger@unknown.example.com',
      subject: 'Spam',
      text: 'unrelated mail',
      receivedAt: new Date().toISOString(),
    },
  ],
  nextCursor: 'cursor-2',
};

describe('email_sync 工作流', () => {
  it('按客户邮箱渠道匹配导入会话，推进游标并审计', async () => {
    const seen: Array<{ cursor: string | null; limit: number }> = [];
    const fixture = createWorkflowFixture({ emailSyncFetcher: fakeFetcher(twoMails, seen) });
    const { company, customer } = await seedCompanyCustomer(fixture);
    await seedConnection(fixture, company.id);

    const run = await runWorkflow(fixture, 'email_sync', { companyId: company.id, limit: 50 });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-connection', 'fetch-messages', 'match-import', 'finalize-sync']);

    const output = run.output as { imported: number; unmatched: number; skipped: number; failed: number; syncCursor: string };
    expect(output.imported).toBe(1);
    expect(output.unmatched).toBe(1);
    expect(output.skipped).toBe(0);
    expect(output.failed).toBe(0);
    expect(output.syncCursor).toBe('cursor-2');
    // 首轮游标为 null，limit 透传。
    expect(seen[0]).toEqual({ cursor: null, limit: 50 });

    // 消息落库：INBOUND / ZOHO_API_SYNC / zoho:messageId。
    const conversation = await fixture.repository.getCustomerConversation(fixture.principal, customer.id);
    expect(conversation).toBeTruthy();
    const messages = await fixture.repository.listConversationMessages(fixture.principal, conversation!.id);
    expect(messages.length).toBe(1);
    expect(messages[0]!.direction).toBe('INBOUND');
    expect(messages[0]!.origin).toBe('ZOHO_API_SYNC');
    expect(messages[0]!.externalReference).toBe('zoho:msg-1');
    expect(messages[0]!.channelType).toBe('EMAIL');
    expect(conversation!.state).toBe('NEEDS_REPLY');

    // 收件不能替代客户核验，保留核验入口。
    const updated = await fixture.repository.getCustomer(fixture.principal, customer.id);
    expect(updated?.status).toBe('VERIFYING');

    // 连接写回 lastSyncAt / lastInboundCount / syncCursor。
    const connection = await fixture.repository.getEmailConnection(fixture.principal, company.id);
    expect(connection?.syncCursor).toBe('cursor-2');
    expect(connection?.lastSyncAt).toBeTruthy();
    expect(connection?.lastInboundCount).toBe(1);
    expect(connection?.lastError).toBeNull();

    // 审计写入且 requestId 为步骤幂等键。
    const audits = await fixture.repository.listAudit(fixture.principal, 20);
    const audit = audits.find((row) => row.action === 'WORKFLOW_EMAIL_SYNC');
    expect(audit).toBeTruthy();
    expect(String(audit?.requestId)).toContain(':finalize-sync:');
  });

  it('重复同步同一批邮件时去重幂等，游标继续步进', async () => {
    const seen: Array<{ cursor: string | null; limit: number }> = [];
    const fixture = createWorkflowFixture({ emailSyncFetcher: fakeFetcher(twoMails, seen) });
    const { company, customer } = await seedCompanyCustomer(fixture);
    await seedConnection(fixture, company.id);

    const first = await runWorkflow(fixture, 'email_sync', { companyId: company.id });
    expect((first.output as { imported: number }).imported).toBe(1);

    const second = await runWorkflow(fixture, 'email_sync', { companyId: company.id });
    expect(second.status).toBe('completed');
    const output = second.output as { imported: number; skipped: number; unmatched: number };
    expect(output.imported).toBe(0);
    expect(output.skipped).toBe(1);
    expect(output.unmatched).toBe(1);
    // 第二轮把已推进的游标传给 fetcher（步进式游标语义）。
    expect(seen[1]?.cursor).toBe('cursor-2');

    // 会话仍然只有一条消息。
    const conversation = await fixture.repository.getCustomerConversation(fixture.principal, customer.id);
    const messages = await fixture.repository.listConversationMessages(fixture.principal, conversation!.id);
    expect(messages.length).toBe(1);
  });

  it('未连接企业邮箱时以中文错误失败', async () => {
    const fixture = createWorkflowFixture({ emailSyncFetcher: fakeFetcher(twoMails) });
    const { company } = await seedCompanyCustomer(fixture);
    const run = await runWorkflow(fixture, 'email_sync', { companyId: company.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('企业邮箱尚未完成授权连接');
  });

  it('连接缺少令牌时要求重新连接', async () => {
    const fixture = createWorkflowFixture({ emailSyncFetcher: fakeFetcher(twoMails) });
    const { company } = await seedCompanyCustomer(fixture);
    await seedConnection(fixture, company.id, { encryptedAccessToken: null, encryptedRefreshToken: null });
    const run = await runWorkflow(fixture, 'email_sync', { companyId: company.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('企业邮箱授权已失效，请重新连接');
  });

  it('未配置同步 fetcher 时显式失败', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyCustomer(fixture);
    await seedConnection(fixture, company.id);
    const run = await runWorkflow(fixture, 'email_sync', { companyId: company.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('邮箱同步服务尚未配置');
  });

  it('fetcher 上报的内容失败计入失败数并写入 lastError', async () => {
    const fixture = createWorkflowFixture({
      emailSyncFetcher: fakeFetcher({ messages: [], nextCursor: null, failures: ['msg-x'] }),
    });
    const { company } = await seedCompanyCustomer(fixture);
    await seedConnection(fixture, company.id);
    const run = await runWorkflow(fixture, 'email_sync', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect((run.output as { failed: number }).failed).toBe(1);
    const connection = await fixture.repository.getEmailConnection(fixture.principal, company.id);
    expect(connection?.lastError).toContain('1 封邮件内容未能读取');
  });
});
