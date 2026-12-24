import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { recordExternalDelivery } from '../src/workflows/manual-execution.js';
import { createServerTools } from '../src/tools/index.js';
import { loadEnv } from '../src/env.js';
import type { Principal } from '@firefly/shared';

const testEnv = loadEnv({
  ...process.env,
  NODE_ENV: 'test',
  STORAGE_BACKEND: 'memory',
  JWT_SECRET: 'draft-statemachine-test-secret-32chars',
  REDIS_URL: '',
  POSTGRES_URL: '',
  DATABASE_URL: '',
});

const principal: Principal = {
  tenantId: '11111111-1111-4111-8111-111111111666',
  userId: '22222222-2222-4222-8222-222222222666',
  email: 'owner@draftsm.test',
  role: 'OWNER',
};

async function fixture() {
  const repo = new MemoryRepository();
  const company = await repo.createCompany(principal, {
    displayName: '草稿状态机测试',
    legalName: '草稿状态机测试有限公司',
    industry: '装备制造',
  });
  const intake = await repo.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: 'State Machine Buyer GmbH', countryCode: 'DE', domain: 'smbuyer.de' }],
    false,
  );
  const customerId = intake[0]!.customerId!;
  await repo.updateCustomer(principal, customerId, { status: 'ACTIVE' });
  for (const task of await repo.listCustomerTasks(principal, customerId)) await repo.decideCustomerTask(principal, task.id, 'DONE');
  const channel = await repo.createCustomerChannel(principal, {
    companyId: company.id,
    customerId,
    contactId: null,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'buyer@smbuyer.de',
    displayName: 'Buyer',
    verificationStatus: 'VERIFIED',
  });
  return { repo, company, customerId, channel };
}

async function replyDraftFixture() {
  const base = await fixture();
  const { repo, company, customerId, channel } = base;
  const conversation = await repo.ensureConversation(principal, company.id, customerId);
  const draft = await repo.createReplyDraft(principal, {
    companyId: company.id,
    conversationId: conversation.id,
    customerId,
    channelId: channel.id,
    channelType: 'EMAIL',
    targetLanguage: 'German',
    subject: 'Angebot',
    chineseText: '您好，这是报价。',
    localizedText: 'Guten Tag, hier ist unser Angebot.',
    rationale: [],
    communicationSummary: '',
    missingInformation: [],
    recommendedNextAction: '等待回复',
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    parentDraftId: null,
  });
  return { ...base, conversation, draft };
}

describe('草稿执行状态机修复（F4）', () => {
  it('回复草稿 REVIEWED 直达 EXECUTED——复制态不再是执行前提（剪贴板失败不再死结）', async () => {
    const { repo, draft } = await replyDraftFixture();
    await repo.transitionReplyDraft(principal, draft.id, 'DRAFT', 'REVIEWED');

    const result = await recordExternalDelivery(repo, principal, { draftId: draft.id, kind: 'reply' });
    expect(result.draft.status).toBe('EXECUTED');
    // 往来写入统一会话
    expect(result.conversationId).toBe(draft.conversationId);
  });

  it('COPIED 中间态路径保持兼容', async () => {
    const { repo, draft } = await replyDraftFixture();
    await repo.transitionReplyDraft(principal, draft.id, 'DRAFT', 'REVIEWED');
    await repo.transitionReplyDraft(principal, draft.id, 'REVIEWED', 'COPIED');

    const result = await recordExternalDelivery(repo, principal, { draftId: draft.id, kind: 'reply' });
    expect(result.draft.status).toBe('EXECUTED');
  });

  it('outreach 草稿同样支持 REVIEWED 直达 EXECUTED', async () => {
    const { repo, company, customerId, channel } = await fixture();
    const outreach = await repo.createOutreachDraft(principal, {
      companyId: company.id,
      customerId,
      channelId: channel.id,
      channelType: 'EMAIL',
      targetLanguage: 'German',
      subject: 'Katalog',
      chineseText: '请确认目录。',
      localizedText: 'Bitte bestätigen Sie den Katalog.',
      rationale: [],
      warnings: [],
      evidenceClaimIds: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
      parentDraftId: null,
    });
    await repo.transitionOutreachDraft(principal, outreach.id, 'DRAFT', 'REVIEWED', {});

    const result = await recordExternalDelivery(repo, principal, { draftId: outreach.id, kind: 'outreach' });
    expect(result.draft.status).toBe('EXECUTED');
  });

  it('体系混淆消除：outreach_mark_copied 传入回复草稿 id 正确解析回复体系', async () => {
    const { repo, company, draft } = await replyDraftFixture();
    await repo.transitionReplyDraft(principal, draft.id, 'DRAFT', 'REVIEWED');
    const tools = createServerTools();
    const markCopied = tools.find((t) => t.name === 'outreach_mark_copied')!;
    const ctx = {
      repository: repo,
      principal,
      companyId: company.id,
      threadId: 'thread-1',
      env: testEnv,
      latestUserText: async () => '',
      workflowRunner: { startWorkflow: async () => ({ runId: 'r', status: 'running' }) } as never,
    };
    // 生产事故复现：agent 拿回复草稿 id 调 outreach_mark_copied——修复前报「草稿不存在」
    const result = await markCopied.execute!(ctx as never, { draftId: draft.id } as never);
    expect((result.output as { draft: { status: string } }).draft.status).toBe('COPIED');
    expect(result.summary).toContain('回复草稿');
  });

  it('未复核草稿仍拒绝执行登记——REVIEWED 门禁语义不松动', async () => {
    const { repo, draft } = await replyDraftFixture();
    // 停留在 DRAFT 状态
    await expect(recordExternalDelivery(repo, principal, { draftId: draft.id, kind: 'reply' })).rejects.toMatchObject({
      code: 'INVALID_DRAFT_TRANSITION',
    });
  });
});
