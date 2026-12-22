/**
 * 培育节奏闸相位归位（死锁修复行为锁）：
 * 培育闸只约束真实联络（执行/复制外发），不约束内部准备（拟稿/复核）——
 * 拟稿不联络客户，预备相位放行恰是培育期结束即发的正确姿势；
 * 全闸时代「批不准（依据过期须重拟）×拟不出（培育闸）」合成用户死锁（GUI 仿真实测复现）。
 */
import { expect, it } from 'vitest';
import { createTestApp, registerUser } from './helpers/app.js';
import { approvedMarketFixture, verifyFixture } from './verified-fixture.js';
import { assertContact } from '../src/db/customer-verification.js';

async function seedNurturingCustomer(repo: any, p: any, companyId: string) {
  const [row] = await repo.createCustomerIntake(
    p,
    companyId,
    [{ legalName: 'Nurture Ltd', countryCode: 'SA', email: 'n@nurture.example' }],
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
    address: 'n@nurture.example',
    displayName: 'Buyer',
    verificationStatus: 'OPERATOR_CONFIRMED',
    sourceUrl: null,
  });
  // 培育期至未来——节奏闸生效态
  await repo.updateCustomer(p, customerId, {
    status: 'NURTURING',
    nextActionAt: new Date(Date.now() + 7 * 86400000).toISOString(),
  });
  return { customerId, channel };
}

it('培育期客户的拟稿/复核预备相位放行，执行相位仍拦截', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { customerId, channel } = await seedNurturingCustomer(repo, p, companyId);
  const target = { companyId, customerId, channelId: channel.id };

  // 锁 1：预备相位（拟稿/复核）放行——死锁破解之本
  await expect(assertContact(repo, p, target, 'reply', undefined, { preparation: true })).resolves.toBeTruthy();
  // 锁 2：执行相位（默认）仍拦截——节奏纪律在联络点原位保留
  await expect(assertContact(repo, p, target, 'reply')).rejects.toMatchObject({ code: 'CONTACT_PAUSED' });
  await expect(assertContact(repo, p, target, 'outreach')).rejects.toMatchObject({ code: 'CONTACT_PAUSED' });
  // 锁 2b：outreach 预备相位放行——NURTURING 是核验后状态（全库惯例），readiness 闸管
  // 「能不能」不管「什么时候」；首触预备恰是培育期结束即发的正确姿势（修复前此处
  // CUSTOMER_NOT_READY 误拦且消息事实错误——培育客户核验早已完成）
  await expect(assertContact(repo, p, target, 'outreach', undefined, { preparation: true })).resolves.toBeTruthy();
});

it('停联强信号在两相位都拦截——豁免仅针对培育节奏弱信号', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { customerId, channel } = await seedNurturingCustomer(repo, p, companyId);
  // 停联（stop）——客户明确退订级强信号
  await repo.updateWorkspaceRecord(p, companyId, 'CONTACT_PREFERENCE', customerId, {
    revision: 0,
    action: 'stop',
    reason: '客户明确要求停止联系',
    until: null,
    acknowledged: null,
  });
  const target = { companyId, customerId, channelId: channel.id };
  // 预备相位仍须拦截——为已停联客户拟稿是浪费且危险
  await expect(assertContact(repo, p, target, 'reply', undefined, { preparation: true })).rejects.toMatchObject({
    code: 'CONTACT_STOPPED',
  });
  await expect(assertContact(repo, p, target, 'reply')).rejects.toMatchObject({ code: 'CONTACT_STOPPED' });
});

it('NEEDS_REPLY 豁免在两相位均保持——买家待复场景本就不该闸', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { customerId, channel } = await seedNurturingCustomer(repo, p, companyId);
  // 买家来信——会话转入 NEEDS_REPLY
  const conv = await repo.ensureConversation(p, companyId, customerId);
  await repo.createConversationMessage(p, {
    companyId,
    customerId,
    conversationId: conv.id,
    channelId: channel.id,
    channelType: 'EMAIL',
    direction: 'INBOUND',
    origin: 'MANUAL_IMPORT',
    originalText: 'Please send your catalogue.',
    chineseText: '请寄目录。',
    externalReference: null,
    occurredAt: new Date().toISOString(),
  });
  const target = { companyId, customerId, channelId: channel.id };
  // 执行相位亦放行（NEEDS_REPLY 既有豁免不被本次改动侵蚀）
  await expect(assertContact(repo, p, target, 'reply')).resolves.toBeTruthy();
});

it('死锁出口端到端：培育期客户回复复核通过（200），复制外发仍被节奏闸（409）', async () => {
  const { app, repository: repo } = await createTestApp();
  const user = await registerUser(app);
  const p = { ...user.principal, role: 'OWNER' as const };
  const companyId = user.company.id;
  await approvedMarketFixture(repo, p, companyId);
  const { customerId, channel } = await seedNurturingCustomer(repo, p, companyId);
  // 复刻 Java Grid 死锁现场：会话有往来但状态漂移为 NURTURING（非 NEEDS_REPLY 豁免态）
  const conv = await repo.ensureConversation(p, companyId, customerId);
  await repo.createConversationMessage(p, {
    companyId,
    customerId,
    conversationId: conv.id,
    channelId: channel.id,
    channelType: 'EMAIL',
    direction: 'INBOUND',
    origin: 'MANUAL_IMPORT',
    originalText: 'Send technical review files.',
    chineseText: '请发技术评审资料。',
    externalReference: null,
    occurredAt: new Date(Date.now() - 86400000).toISOString(),
  });
  await repo.updateConversation(p, conv.id, { state: 'NURTURING' });
  const draft = await repo.createReplyDraft(p, {
    companyId,
    conversationId: conv.id,
    customerId,
    channelId: channel.id,
    channelType: 'EMAIL',
    targetLanguage: 'en',
    subject: 'Re: technical review',
    chineseText: '您好，附上技术评审资料。',
    localizedText: 'Hello, please find the technical review files.',
    rationale: [],
    communicationSummary: '技术评审往来',
    missingInformation: [],
    recommendedNextAction: '发送',
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    parentDraftId: null,
  });
  const headers = { authorization: `Bearer ${user.token}` };
  const thread = await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { companyId, title: 't' } });
  const threadId = thread.json().thread.id as string;

  // 出口一：回复复核通过——培育闸不再错杀内部准备（修复前此处 409 CONTACT_PAUSED，死锁合成）
  const reviewed = await app.inject({
    method: 'POST',
    url: '/api/v1/ui-actions',
    headers,
    payload: { threadId, action: 'review-draft', payload: { draftId: draft.id } },
  });
  if (reviewed.statusCode !== 200) console.log('REVIEW-ERR:', JSON.stringify(reviewed.json()));
  expect(reviewed.statusCode).toBe(200);
  expect((await repo.getReplyDraft(p, draft.id))?.status).toBe('REVIEWED');

  // 纪律原位：复制外发（人工发送最后控制点）仍被培育闸拦截——节奏管教在真实联络点
  const copied = await app.inject({
    method: 'POST',
    url: '/api/v1/ui-actions',
    headers,
    payload: { threadId, action: 'mark-copied', payload: { draftId: draft.id } },
  });
  expect(copied.statusCode).toBe(409);
  expect(copied.json().error.code).toBe('CONTACT_PAUSED');
  expect((await repo.getReplyDraft(p, draft.id))?.status).toBe('REVIEWED');
});
