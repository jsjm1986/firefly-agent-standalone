import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { Principal } from '@firefly/shared';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { savePreference } from '../src/db/contact-policy.js';
import type { CreateConversationMessageInput } from '../src/db/types.js';
import { latestPurchase, reviewRelationships } from '../src/workflows/relationship-care.js';

const p: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'owner@example.org', role: 'OWNER' };
const day = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * day).toISOString();

async function setup() {
  const repo = new MemoryRepository();
  const { id: companyId } = await repo.createCompany(p, { displayName: 'Seller', legalName: 'Seller Limited' });
  const review = (options: Parameters<typeof reviewRelationships>[3] = {}) => reviewRelationships(repo, p, companyId, options);
  async function customer(domain = 'northharbour.co.uk') {
    const customerId = (
      await repo.createCustomerIntake(
        p,
        companyId,
        [{ legalName: 'Harbour ' + domain, countryCode: 'GB', buyerType: '总包', domain }],
        false,
      )
    )[0]!.customerId;
    await repo.updateCustomer(p, customerId, { status: 'ACTIVE' });
    // 核验任务收尾：ACTIVE 客户语义上已完成核验（intake 现在随建任务，Groschopp 根治后行为变更）
    for (const task of await repo.listCustomerTasks(p, customerId)) await repo.decideCustomerTask(p, task.id, 'DONE');
    const { id: channelId } = await repo.createCustomerChannel(p, {
      companyId,
      customerId,
      scope: 'COMPANY',
      type: 'EMAIL',
      address: 'buyer@' + domain,
      contactId: null,
      displayName: '采购',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    });
    const { id: conversationId } = await repo.ensureConversation(p, companyId, customerId);
    const message = (text: string, patch: Partial<CreateConversationMessageInput> = {}) =>
      repo.createConversationMessage(p, {
        companyId,
        customerId,
        conversationId,
        channelId,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: text,
        chineseText: '仅翻译出现询价',
        externalReference: null,
        occurredAt: ago(1),
        ...patch,
      });
    return { customerId, conversationId, channelId, message };
  }
  return { repo, companyId, customer, review };
}

it('预览只读，真实询价排第一，并发同一轮只产生一个内部计划，客户原文不写入摘要', async () => {
  const { repo, companyId, customer, review } = await setup();
  const slow = await customer();
  await slow.message('Proposal', { direction: 'OUTBOUND', occurredAt: ago(21) });
  const urgent = await customer('southharbour.co.uk');
  await urgent.message('Please quote for private order 24568', { origin: 'ZOHO_API_SYNC', externalReference: 'zoho:xyz' });
  const preview = await review({ limit: 1 });
  expect(preview).toMatchObject({ checked: 2, created: 0, skipped: 1, items: [{ customerId: urgent.customerId, kind: 'REPLY' }] });
  expect(preview.items[0]?.next).toContain('规格');
  expect(await repo.listFollowUpPlans(p, companyId)).toEqual([]);
  const batches = await Promise.all([review({ apply: true }), review({ apply: true })]);
  expect(batches.reduce((n, b) => n + b.created, 0)).toBe(2);
  const plans = await repo.listFollowUpPlans(p, companyId);
  expect(plans).toHaveLength(2);
  expect(plans.every((plan) => plan.suggestedChannelId === null)).toBe(true);
  expect(repo.audits.filter((a) => a.action === 'follow_up.relationship_review')).toHaveLength(2);
  expect(JSON.stringify([batches, plans])).not.toMatch(/24568|private order|zoho:xyz/);
  expect((await review({ apply: true })).created).toBe(0);
  expect(repo.conversationMessages.size).toBe(2);
});

it('逐步降频，从上次复核时间重新计时；新来信中断等待且不会被旧计划的自动取消遮住', async () => {
  const { customer, review, repo } = await setup();
  const c = await customer();
  await c.message('Proposal', { direction: 'OUTBOUND', occurredAt: ago(8) });
  const first = await review({ apply: true });
  expect(first.items[0]?.why).toContain('7 天');
  await repo.completeFollowUpPlan(p, first.items[0]!.planId!, null);
  expect((await review({ now: Date.now() + 13 * day })).items).toEqual([]);
  const next = await review({ apply: true, now: Date.now() + 15 * day });
  expect(next.items[0]?.why).toContain('14 天');
  const arrival = Date.now() + 16 * day;
  await c.message('Please send samples', { occurredAt: new Date(arrival).toISOString() });
  const incoming = await review({ apply: true, now: arrival });
  expect(incoming.items[0]?.why).toContain('样品');
});

it('未到约定日期、明确另约时间或暂停时不建任务，约定到期只提醒核对', async () => {
  const { repo, companyId, customer, review } = await setup();
  const c = await customer();
  const date = ago(-15).slice(0, 10);
  await c.message('Please check back on ' + date);
  expect((await review()).items).toEqual([]);
  expect((await review({ now: Date.now() + 16 * day })).items).toMatchObject([{ kind: 'PROMISE', dueAt: date + 'T00:00:00.000Z' }]);
  await c.message('Please quote for 200 pieces', { occurredAt: ago(0) });
  await savePreference(repo, p, companyId, {
    customerId: c.customerId,
    action: 'pause',
    reason: '按客户要求',
    revision: 0,
    acknowledged: null,
    until: ago(-20),
  });
  expect((await review({ apply: true })).created).toBe(0);
});

it('退订、退信、找错人、含混暂缓、演练地址和没有执行证据的伪外发记录均跳过', async () => {
  const { customer, review } = await setup();
  const texts = ['unsubscribe', 'Delivery failed', 'Wrong person', 'Please check back later', 'Not interested', '> RFQ'];
  for (const [i, text] of texts.entries()) await (await customer('north' + i + '.co.uk')).message(text);
  await (await customer('example.org')).message('RFQ');
  await (await customer('example.invalid')).message('RFQ');
  await (await customer('westharbour.co.uk')).message('Please quote', { origin: 'ZOHO_API_SYNC' });
  await (await customer()).message('Quotation', { direction: 'OUTBOUND', origin: 'OUTREACH_EXECUTION', occurredAt: ago(60) });
  expect((await review({ apply: true })).items).toEqual([]);
});

it('暂停运行或人工计划抢先写入时，不撤销已有任务，不重复创建', async () => {
  const { customer, review, repo, companyId } = await setup();
  const c = await customer();
  await c.message('RFQ');
  const active = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  expect((await review({ apply: true, active })).created).toBe(0);
  const original = repo.replaceOpenFollowUpPlan.bind(repo);
  vi.spyOn(repo, 'replaceOpenFollowUpPlan').mockImplementationOnce(async (principal, input) => {
    await original(principal, { ...input, id: randomUUID(), reason: 'SIGNAL_REVIEW', recommendedAction: '人工计划' });
    return original(principal, input);
  });
  expect((await review({ apply: true })).created).toBe(0);
  expect(await repo.listFollowUpPlans(p, companyId)).toMatchObject([{ status: 'OPEN', recommendedAction: '人工计划' }]);
});

it('客户档案约定、待办、草稿、模糊的会话与同地址不同客户应分别受控', async () => {
  const { customer, review, repo, companyId } = await setup();
  const c = await customer();
  await c.message('Quotation', { direction: 'OUTBOUND', occurredAt: ago(20) });
  await repo.updateCustomer(p, c.customerId, { nextActionAt: ago(-7) });
  expect((await review()).items).toEqual([]);
  await repo.updateCustomer(p, c.customerId, { nextActionAt: ago(2) });
  expect((await review()).items).toMatchObject([{ kind: 'PROMISE' }]);
  const taskId = randomUUID();
  repo.customerTasks.set(taskId, {
    id: taskId,
    tenantId: p.tenantId,
    companyId,
    customerId: c.customerId,
    type: 'CHANNEL_VERIFY',
    status: 'TODO',
    title: '核实邮箱',
    createdAt: ago(1),
    completedAt: null,
    dueAt: null,
    assigneeUserId: p.userId,
  });
  expect((await review()).items).toEqual([]);
  await repo.decideCustomerTask(p, taskId, 'DONE');
  const drafts = vi
    .spyOn(repo, 'openDrafts')
    .mockResolvedValue([{ id: 'copy', customerId: c.customerId, status: 'COPIED', kind: 'reply' }]);
  expect((await review()).items).toEqual([]);
  drafts.mockRestore();
  await repo.updateConversation(p, c.conversationId, { state: 'NEEDS_REPLY' });
  expect((await review()).items).toEqual([]);
  await repo.updateConversation(p, c.conversationId, { state: 'WAITING_CUSTOMER' });
  const other = await customer('otherharbour.co.uk');
  await repo.createCustomerChannel(p, {
    companyId,
    customerId: other.customerId,
    scope: 'COMPANY',
    type: 'EMAIL',
    address: 'buyer@northharbour.co.uk',
    contactId: null,
    displayName: '采购',
    verificationStatus: 'VERIFIED',
    sourceUrl: null,
  });
  expect((await review()).items).toEqual([]);
});

it('已执行外发需对应真实完成的草稿，模拟生成、待确认和近期已发均不催促', async () => {
  const { customer, review, repo, companyId } = await setup();
  const c = await customer();
  const draft = await repo.createOutreachDraft(p, {
    companyId,
    customerId: c.customerId,
    channelId: c.channelId,
    channelType: 'EMAIL',
    targetLanguage: 'English',
    subject: 'Offer',
    chineseText: '报价',
    localizedText: 'Offer',
    rationale: [],
    warnings: [],
    evidenceClaimIds: [],
    modelProvider: 'primary',
    modelName: 'writer',
    modelMode: 'simulated',
    parentDraftId: null,
  });
  const sent = ago(10);
  repo.outreachDrafts.set(draft.id, { ...draft, status: 'EXECUTED', executedAt: sent });
  await c.message('Offer', { direction: 'OUTBOUND', origin: 'OUTREACH_EXECUTION', occurredAt: sent });
  expect((await review()).items).toEqual([]);
  repo.outreachDrafts.set(draft.id, { ...draft, modelMode: 'live', status: 'EXECUTED', executedAt: sent });
  expect((await review()).items).toMatchObject([{ kind: 'REVIEW' }]);
  expect((await review({ now: Date.parse(sent) + 3 * day })).items).toEqual([]);
  repo.outreachDrafts.set(draft.id, { ...draft, modelMode: 'live', status: 'SENDING' });
  expect((await review({ apply: true })).items).toEqual([]);
});

it('历史询价先复核，不清楚哪一封是最后的消息时跳过', async () => {
  const { customer, review } = await setup();
  const c = await customer();
  const when = ago(80);
  await c.message('Please quote', { occurredAt: when });
  expect((await review()).items).toMatchObject([{ kind: 'CHECK' }]);
  await c.message('Quotation', { direction: 'OUTBOUND', occurredAt: when });
  expect((await review({ apply: true })).items).toEqual([]);
});

it('已有商机和已排除的客户不再分派复核', async () => {
  const { customer, review, repo, companyId } = await setup();
  const c = await customer();
  await c.message('Please quote');
  await repo.createOpportunity(p, {
    companyId,
    customerId: c.customerId,
    conversationId: c.conversationId,
    title: 'RFQ',
    ownerUserId: p.userId,
    demandSummary: '报价单',
    customerNextStep: '确认',
    sellerNextStep: '准备',
    nextStepAt: ago(-5),
    demandConfirmed: true,
    customerWillingNextStep: true,
    quantityOrTimelineConfirmed: false,
    technicalFitVerified: false,
    decisionChain: [],
    missingConditions: [],
    riskSummary: '',
    modelProvider: 'vendor',
    modelName: 'writer',
    modelMode: 'live',
  });
  const other = await customer('southharbour.co.uk');
  await other.message('Please quote');
  await repo.updateCustomer(p, other.customerId, { status: 'DISQUALIFIED' });
  expect((await review({ apply: true })).items).toEqual([]);
});
it('新询价预警匹配国家、企业全称和官网，拒绝过期、企业级和待审记录', () => {
  const now = Date.parse('2026-12-12'),
    customer = { countryCode: 'FR', legalName: 'North', domain: 'north.fr' } as never;
  const event = { kind: 'RFQ', scope: 'PRODUCT', published: '2026-12-11', deadline: '2026-12-21', checkedAt: '2026-12-12' };
  const row = {
    company: 'North',
    website: 'https://north.fr',
    review: { fit: 'POTENTIAL' },
    identityChecked: true,
    sourcing: { signals: [event] },
  };
  const find = (change: object) =>
    latestPurchase(customer, [{ product: 'consulting', country: 'FR', candidates: [{ ...row, ...change }] }] as never, now);
  expect(find({})).toMatchObject({ product: 'consulting', deadline: event.deadline });
  for (const change of [
    { website: 'https://other.fr' },
    { company: 'North Ltd' },
    { review: { fit: 'REVIEW' } },
    { priority: 'HOLD' },
    { sourcing: { signals: [{ ...event, scope: 'COMPANY' }] } },
    { sourcing: { signals: [{ ...event, deadline: '2026-12-01' }] } },
  ])
    expect(find(change)).toBeUndefined();
});
it('已履约的同商品订单在复购窗口提前复核，新任务只创建一次，明确的订单约定优先', async () => {
  const { customer, review, repo, companyId } = await setup();
  const c = await customer();
  const reserve = await customer('scheduled.co.uk');
  for (const target of [c, reserve]) {
    await target.message('Follow-up', { direction: 'OUTBOUND', occurredAt: ago(5) });
    for (const delta of [81, 51, 21]) {
      const ref = randomUUID();
      await repo.writeWorkspaceRevision(p, companyId, 'TRADE_ORDER', ref, 0, {
        quoteId: randomUUID(),
        orderRef: ref,
        customerId: target.customerId,
        confirmation: 'ok',
        opportunityId: null,
        total: '100',
        currency: 'USD',
        ...(target === reserve && delta === 21 ? { repurchaseAt: ago(-10).slice(0, 10) } : {}),
        goods: [{ id: '1', quantity: '2', description: 'Standard gasket 22', unit: 'box', unitPrice: '50', amount: '100' }],
        entries: [{ type: 'SHIPMENT', reference: ref, occurredOn: ago(delta).slice(0, 10), final: true }],
      });
    }
  }
  const first = await review({ apply: true });
  expect(first.items).toMatchObject([{ customerId: c.customerId, kind: 'CHECK', why: expect.stringContaining('复购') }]);
  expect(first.skipReasons).toContainEqual({ reason: '已有订单复购计划', count: 1 });
  expect((await review({ apply: true })).created).toBe(0);
});
