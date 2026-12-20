import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { scheduleOutboundFollowUp } from '../src/workflows/outbound-follow-up.js';
import { startPostQuoteFollowUpSequence } from '../src/workflows/autopilot.js';
import { it, expect } from 'vitest';
import { assertQuoteCurrent } from '../src/routes/trade-orders.js';
import { updateGlobalMarketPortfolio } from '../src/workflows/global-market-portfolio.js';
import { salesContext } from '../src/workflows/sales-decision.js';
import { getAutopilotPolicy, dispatchApprovalDraft, sequenceDue } from '../src/workflows/autopilot.js';
import type { OutreachSequenceRecord } from '@firefly/shared';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { approvedMarketFixture, verifyFixture } from './verified-fixture.js';
import { runAutopilotCycle, saveAutopilotPolicy, listApprovalItems } from '../src/workflows/autopilot.js';
import { testEnv } from '../src/env.js';
import { FakeModelGateway } from '@firefly/domain';
it('手动暂停作废待发草稿，过期也不恢复；已停止序列不可复活', async () => {
  const { app, repository: r } = await createTestApp();
  try {
    const u = await registerUser(app),
      p = { ...u.principal, role: 'OWNER' as const },
      id = u.company.id;
    await approvedMarketFixture(r, p, id);
    const [row] = await r.createCustomerIntake(
      p,
      id,
      [{ legalName: 'Alpha Ltd', countryCode: 'GB', sourceType: 'OWN', email: 'buyer@example.com' }],
      false,
    );
    const c = row!.customerId;
    await verifyFixture(r, p, c);
    const addr = await r.createCustomerChannel(p, {
      companyId: id,
      customerId: c,
      contactId: null,
      type: 'EMAIL',
      scope: 'CONTACT',
      address: 'buyer@example.com',
      displayName: 'Buyer',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const conv = await r.ensureConversation(p, id, c);
    const ts = new Date(Date.now() - 86400000).toISOString();
    await r.createConversationMessage(p, {
      companyId: id,
      customerId: c,
      conversationId: conv.id,
      channelId: addr.id,
      channelType: 'EMAIL',
      direction: 'OUTBOUND',
      origin: 'MANUAL_IMPORT',
      originalText: 'Introduction',
      chineseText: '介绍',
      occurredAt: ts,
    });
    await r.updateConversation(p, conv.id, { state: 'WAITING_CUSTOMER' });
    await saveAutopilotPolicy(r, p, id, {
      enabled: true,
      mode: 'SUPERVISED_BATCH',
      autoFollowUpSequence: true,
      autoEnrichAndImport: false,
      autoRefreshCustomerIntel: false,
    });
    await r.updateWorkspaceRecord(p, id, 'OUTREACH_SEQUENCE', c, {
      customerId: c,
      customerName: 'Alpha Ltd',
      countryCode: 'GB',
      channelId: addr.id,
      status: 'ACTIVE',
      currentStep: 1,
      maxSteps: 3,
      lastSentAt: ts,
      nextStepAt: ts,
      updatedAt: ts,
      revision: 1,
    });
    const deps = { repository: r, modelGateway: new FakeModelGateway(), env: testEnv() };
    await runAutopilotCycle(deps, p, id);
    const pending = (await listApprovalItems(r, p, id))[0]!;
    expect(pending).toMatchObject({ kind: 'SEQUENCE_FOLLOWUP', status: 'PENDING', riskTier: 'L3_REDLINE' });
    const a = await app.inject({
      method: 'POST',
      url: '/api/v1/companies/' + id + '/mail-center/sequences/' + c + '/toggle',
      headers: auth(u.token),
      payload: { action: 'PAUSE' },
    });
    expect(a.json().sequence).toMatchObject({ status: 'PAUSED', pauseKind: 'MANUAL' });
    expect((await r.getReplyDraft(p, pending.draftId))?.status).toBe('SUPERSEDED');
    expect((await listApprovalItems(r, p, id))[0]?.status).toBe('REJECTED');
    await expect(dispatchApprovalDraft(deps, p, id, pending, await getAutopilotPolicy(r, p, id))).rejects.toThrow('暂停');
    const t = await runAutopilotCycle({ repository: r, modelGateway: new FakeModelGateway(), env: testEnv() }, p, id);
    expect([t.queuedForApproval, t.autoSent]).toEqual([0, 0]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/companies/' + id + '/mail-center/sequences/' + c + '/toggle',
      headers: auth(u.token),
      payload: { action: 'RESUME' },
    });
    expect(res.json().sequence.status).toBe('ACTIVE');
    const at = new Date().toISOString();
    await r.createConversationMessage(p, {
      companyId: id,
      customerId: c,
      conversationId: conv.id,
      channelId: addr.id,
      channelType: 'EMAIL',
      direction: 'INBOUND',
      origin: 'MANUAL_IMPORT',
      originalText: 'Please send a quotation today and follow up in two months.',
      chineseText: '请今天报价，两个月后再联系',
      occurredAt: at,
    });
    await r.updateConversation(p, conv.id, { state: 'NEEDS_REPLY' });
    await runAutopilotCycle(deps, p, id);
    const rfq = (await listApprovalItems(r, p, id)).find((item) => item.status === 'PENDING');
    expect(rfq).toMatchObject({ kind: 'RFQ_RESPONSE', riskTier: 'L3_REDLINE' });
    expect(Date.parse((await r.getCustomerConversation(p, c))!.followUpAt!)).toBeGreaterThan(Date.parse(at) + 50 * 86400000);
    expect((await r.listWorkspaceRecords(p, id, 'OUTREACH_SEQUENCE', c))[0]!.data['status']).toBe('STOPPED_REPLY');
    const beforeReply = (await r.getCustomerConversation(p, c))!;
    const sent = await r.createConversationMessage(p, {
      companyId: id,
      customerId: c,
      conversationId: conv.id,
      channelId: addr.id,
      channelType: 'EMAIL',
      direction: 'OUTBOUND',
      origin: 'MANUAL_IMPORT',
      originalText: 'Quotation',
      chineseText: '报价',
      occurredAt: new Date(Date.parse(at) + 500).toISOString(),
    });
    const plan = await scheduleOutboundFollowUp(r, p, beforeReply, sent, rfq!.draftId);
    expect(plan?.dueAt).toBe(beforeReply.followUpAt);
    const quoteId = crypto.randomUUID();
    await r.createQuoteVersion({
      tenantId: p.tenantId,
      actorId: p.userId,
      companyId: id,
      idempotencyKey: quoteId,
      requestHash: quoteId,
      candidate: { id: quoteId, createdAt: new Date().toISOString(), input: { customerId: c } },
    });
    const post = await startPostQuoteFollowUpSequence(r, p, id, {
      customerId: c,
      customerName: 'Alpha Ltd',
      countryCode: 'GB',
      channelId: addr.id,
      quoteVersionId: quoteId,
    });
    expect(post).toMatchObject({ status: 'PAUSED', pauseKind: 'CUSTOMER', nextStepAt: beforeReply.followUpAt });
    await r.createConversationMessage(p, {
      companyId: id,
      customerId: c,
      conversationId: conv.id,
      channelId: addr.id,
      channelType: 'EMAIL',
      direction: 'INBOUND',
      origin: 'MANUAL_IMPORT',
      originalText: 'We have changed the specification.',
      chineseText: '规格已修改',
      occurredAt: new Date(Date.parse(at) + 1000).toISOString(),
    });
    await expect(dispatchApprovalDraft(deps, p, id, rfq!, await getAutopilotPolicy(r, p, id))).rejects.toThrow('往来已更新');
    await runAutopilotCycle(deps, p, id);
    expect((await r.listWorkspaceRecords(p, id, 'OUTREACH_SEQUENCE', c))[0]!.data['status']).toBe('STOPPED_REPLY');
    expect((await listApprovalItems(r, p, id)).find((a) => a.id === rfq!.id)?.status).toBe('REJECTED');
    const stop = await app.inject({
      method: 'POST',
      url: '/api/v1/companies/' + id + '/mail-center/sequences/' + c + '/toggle',
      headers: auth(u.token),
      payload: { action: 'RESUME' },
    });
    expect(stop.statusCode).toBe(409);
    await updateGlobalMarketPortfolio(r, p, id, { excludeCountries: ['GB'] });
    await updateGlobalMarketPortfolio(r, p, id, { resumeCountries: ['GB'], addCountries: ['GB'] });
    expect((await salesContext(r, p, id)).blockedCountries).toContain('GB');
    const tool = createServerTools().find((t) => t.name === 'customer_sales_plan')!;
    const result = await tool.execute(
      { repository: r, principal: p, companyId: id, env: testEnv() } as ServerToolContext,
      tool.inputSchema.parse({ customerId: c }),
    );
    expect(result.output).toMatchObject({ decision: { route: 'HOLD' } });
    const snapshot = await app.inject({ method: 'GET', url: '/api/v1/companies/' + id + '/workbench', headers: auth(u.token) });
    expect(snapshot.json().customers.find((x: { id: string }) => x.id === c).salesProducts[0].route).toBe('HOLD');
  } finally {
    await app.close();
  }
});
it('只有到期的外出回复可恢复，未注明的旧暂停保持不动', () => {
  const now = new Date('2026-04-04');
  const seq = { status: 'PAUSED', nextStepAt: '2026-03-01', currentStep: 1, maxSteps: 3 } as OutreachSequenceRecord;
  expect(sequenceDue(seq, now)).toBe(false);
  expect(sequenceDue({ ...seq, pauseKind: 'ABSENCE' }, now)).toBe(true);
  expect(sequenceDue({ ...seq, pauseKind: 'MANUAL', lastIntent: 'OOO_AUTO_REPLY' }, now)).toBe(false);
});
it('正式报价按企业日期含截止日，试算、无效日期、已过期和未生效都不发送', () => {
  const today = '2026-12-16';
  expect(() => assertQuoteCurrent({ validUntil: today }, today)).not.toThrow();
  for (const input of [
    { validUntil: '2026-12-15' },
    { validUntil: '2027-02-29' },
    { validUntil: today, simulation: true },
    {},
    { date: '2027-01-01', validUntil: '2027-02-10' },
  ])
    expect(() => assertQuoteCurrent(input, today)).toThrow();
});
