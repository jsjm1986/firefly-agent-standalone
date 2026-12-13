import { loadCustomerQueue } from '../src/workflows/customer-queue.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '@firefly/shared';
import { MemoryRepository } from '../src/db/memory-repository.js';
import type { CreateConversationMessageInput, CreateOpportunityInput } from '../src/db/types.js';
import { buyerIdentity, discoveryFeedback, saveBuyerFeedback } from '../src/workflows/buyer-feedback.js';

const criteria = { product: 'Pump A1', countries: ['BR'] };
const p: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'owner@example.test', role: 'OWNER' };
const future = '2099-01-01T00:00:00Z';

function setup() {
  const repository = new MemoryRepository();
  const companyId = randomUUID();
  const feedback = () => discoveryFeedback(repository, p, companyId, criteria);
  async function buyer(
    name: string,
    {
      buyerType = '工厂',
      countryCode = 'BR',
      product = criteria.product,
      modelMode = 'live',
      domain = name + '.example',
      verified = true,
      own = false,
      profile = {},
    } = {},
  ) {
    const { job, leads } = await repository.createDiscoveryJob(p, {
      companyId,
      marketAnalysisId: randomUUID(),
      mode: 'ICP',
      criteria: { product, countries: [countryCode] },
      targetCount: 1,
      modelProvider: 'fixture',
      modelName: 'fixture',
      modelMode,
      leads: [
        {
          legalName: name,
          domain,
          countryCode,
          buyerType,
          fitScore: 90,
          intentScore: 80,
          reachabilityScore: 70,
          dedupeKey: name,
          profile,
          evidence: [],
          contacts: [
            {
              fullName: 'Buyer',
              jobTitle: '采购',
              email: 'private@' + domain,
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
              verificationStatus: 'PUBLIC_SOURCE',
            },
          ],
        },
      ],
    });
    const lead = leads[0]!;
    const customerId = own
      ? (await repository.createCustomerIntake(p, companyId, [{ legalName: name, countryCode, buyerType, domain }], false))[0]!.customerId
      : (
          await repository.collectLeads(p, companyId, [lead.id], {
            jobId: job.id,
            reportId: job.marketAnalysisId,
            product,
            version: 1,
            collectedAt: '2025-01-01T00:00:00Z',
          })
        ).customers[0]!.id;
    await repository.updateCustomer(p, customerId, { status: 'ACTIVE' });
    const channel = await repository.createCustomerChannel(p, {
      companyId,
      customerId,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'private@' + domain,
      displayName: '采购部门',
      contactId: null,
      verificationStatus: verified ? 'OPERATOR_CONFIRMED' : 'UNVERIFIED',
      sourceUrl: null,
    });
    const conversationId = (await repository.ensureConversation(p, companyId, customerId)).id;
    const message = (text: string, other: Partial<CreateConversationMessageInput> = {}) =>
      repository.createConversationMessage(p, {
        companyId,
        customerId,
        conversationId,
        channelId: channel.id,
        channelType: 'EMAIL',
        origin: 'MANUAL_IMPORT',
        direction: 'INBOUND',
        originalText: text,
        chineseText: '仅译文含有询价和机密',
        externalReference: null,
        occurredAt: '2025-09-01T00:00:00Z',
        ...other,
      });
    const opportunity = (other: Partial<CreateOpportunityInput> = {}) =>
      repository.createOpportunity(p, {
        companyId,
        customerId,
        conversationId,
        title: product,
        demandSummary: '内部报价不得公开',
        ownerUserId: p.userId,
        nextStepAt: future,
        customerNextStep: '核实采购预算',
        sellerNextStep: '准备报价',
        demandConfirmed: true,
        customerWillingNextStep: true,
        quantityOrTimelineConfirmed: true,
        technicalFitVerified: true,
        decisionChain: [],
        missingConditions: [],
        riskSummary: '',
        modelProvider: 'fixture',
        modelName: 'fixture',
        modelMode,
        ...other,
      });
    const review = (change: Parameters<typeof saveBuyerFeedback>[4]) => saveBuyerFeedback(repository, p, job, lead, change);
    return { customerId, channel, message, opportunity, review, identity: buyerIdentity(countryCode, name) };
  }
  return { repository, companyId, buyer, feedback };
}

describe('同企业、产品和市场的买家反馈', () => {
  it('同一企业只算最强信号，单家成交不会改变偏好，新增证据可解释、可复查', async () => {
    const { buyer, feedback, repository } = setup();
    const first = await buyer('private-company');
    await first.review({ outcome: 'QUALIFIED', note: '私密复核说明' });
    await first.message('Please quote for Pump A1');
    await first.message('RFQ, reply to private@domain.example');
    const deal = await first.opportunity();
    expect((await feedback()).learning).toMatchObject([{ score: 5, opportunities: 1, qualified: 0, rfqs: 0 }]);
    await repository.updateOpportunity(p, deal.id, { status: 'WON' });
    expect(await feedback()).toMatchObject({ strategy: [], learning: [{ score: 8, won: 1, priority: 'NEUTRAL' }] });
    const second = await buyer('other-company');
    await second.message('Please send your prices', { origin: 'ZOHO_API_SYNC', externalReference: 'zoho:inbox-id' });
    await second.message('Thank you', { occurredAt: '2025-09-02T00:00:00Z' });
    const result = await feedback();
    expect(result.learning).toEqual([
      {
        countryCode: 'BR',
        buyerType: '工厂',
        priority: 'PREFER',
        score: 12,
        qualified: 0,
        replies: 0,
        rfqs: 1,
        opportunities: 0,
        won: 1,
        noFit: 0,
      },
    ]);
    expect(result.strategy).toEqual([{ product: criteria.product, countryCode: 'BR', preferBuyerTypes: ['工厂'], excludeBuyerTypes: [] }]);
    expect(JSON.stringify([result.learning, result.strategy])).not.toMatch(/private|other-company|私密|报价|机密|inbox-id|@/);
    expect((await feedback()).learning).toEqual(result.learning);
    await repository.updateOpportunity(p, deal.id, { status: 'LOST' });
    expect(await feedback()).toMatchObject({ strategy: [], outcomes: [], learning: [{ rfqs: 1, won: 0 }] });
  });

  it('人工偏好在前，排除同义买方类型，合格与不匹配按企业计分并可撤销', async () => {
    const { buyer, feedback, repository, companyId } = setup();
    const a = await buyer('alpha'),
      b = await buyer('beta'),
      c = await buyer('gamma');
    await a.review({ outcome: 'QUALIFIED' });
    await b.review({ outcome: 'QUALIFIED' });
    await c.review({ outcome: 'NO_FIT', state: 'DEFERRED' });
    expect(await feedback()).toMatchObject({ learning: [{ qualified: 2, noFit: 1, score: 1, priority: 'NEUTRAL' }], strategy: [] });
    await c.review({ outcome: null, state: 'OPEN' });
    const policy = { product: criteria.product, countryCode: 'BR', preferBuyerTypes: ['政府采购'], excludeBuyerTypes: [] };
    await repository.updateWorkspaceRecord(p, companyId, 'BUYER_REVIEW', 'strategy:manual', policy);
    expect((await feedback()).strategy[0]?.preferBuyerTypes).toEqual(['政府采购', '工厂']);
    await repository.updateWorkspaceRecord(p, companyId, 'BUYER_REVIEW', 'strategy:manual', { excludeBuyerTypes: ['manufacturer'] });
    expect(await feedback()).toMatchObject({
      outcomes: [],
      strategy: [{ preferBuyerTypes: ['政府采购'] }],
      learning: [{ priority: 'EXCLUDED' }],
    });
  });

  it('拒联、暂停、淘汰、暂缓优先于历史正反馈，错误联系方式只保留本地过滤用途', async () => {
    const { buyer, feedback, repository, companyId } = setup();
    const stop = await buyer('optout'),
      pause = await buyer('paused'),
      closed = await buyer('closed');
    const bad = await buyer('bad'),
      defer = await buyer('deferred'),
      later = await buyer('later');
    for (const customer of [stop, pause, closed, bad, defer, later]) {
      await customer.review({ outcome: 'RFQ' });
      await customer.message('Please quote');
      await customer.opportunity();
    }
    await stop.message('Please do not contact us');
    await repository.updateWorkspaceRecord(p, companyId, 'CONTACT_PREFERENCE', pause.customerId, { action: 'pause', until: future });
    await repository.updateCustomer(p, closed.customerId, { status: 'DISQUALIFIED' });
    await bad.review({ outcome: 'BAD_CONTACT' });
    await defer.review({ outcome: null, state: 'DEFERRED', reason: '主体待核实' });
    await later.review({ outcome: 'NOT_NOW', state: 'DEFERRED', revisitOn: '2099-01-01' });
    const result = await feedback();
    expect(result.learning).toEqual([]);
    expect(result.strategy).toEqual([]);
    expect(result.excludedBuyers).toEqual(new Set([stop.identity, pause.identity, closed.identity, defer.identity, later.identity]));
    expect(result.excludedDomains).toEqual(new Set(['optout.example', 'paused.example']));
    expect(result.badContacts.get(bad.identity)).toEqual(['private@bad.example']);
    expect(result.outcomes.map((item) => item.outcome).sort()).toEqual(['BAD_CONTACT', 'NOT_NOW']);
    await later.review({ outcome: 'NOT_NOW', state: 'DEFERRED', revisitOn: '2020-01-01' });
    await defer.review({ outcome: null, state: 'OPEN' });
    expect(await feedback()).toMatchObject({ learning: [{ opportunities: 2 }] });
  });

  it('仅同范围、归属明确的客户本人来信可计分，同集团多法人不按域名合并', async () => {
    const { buyer, feedback, repository, companyId } = setup();
    const a = await buyer('named-a', { domain: 'group.example' });
    const b = await buyer('named-b', { domain: 'group.example' });
    await a.message('unsubscribe');
    await b.message('RFQ');
    await (await buyer('overseas', { countryCode: 'ES' })).message('RFQ');
    await (await buyer('not-linked', { product: 'Pump A10' })).message('RFQ');
    await (await buyer('wrong-product')).message('RFQ for Pump A10');
    await (await buyer('training', { modelMode: 'curated-demo' })).message('RFQ');
    await (await buyer('fake', { profile: { sourceType: 'EXERCISE' } })).message('RFQ');
    await (await buyer('identity', { profile: { sourceQuality: { identity: 'TO_CONFIRM' } } })).message('RFQ');
    await (await buyer('no-channel', { verified: false })).message('RFQ');
    await (await buyer('foreign-channel')).message('RFQ', { channelId: b.channel.id });
    await (await buyer('unverified-zoho')).message('RFQ', { origin: 'ZOHO_API_SYNC', externalReference: null });
    await (await buyer('own-false', { own: true })).message('RFQ for pump A10');
    await (await buyer('own-real', { own: true })).message('RFQ for pump a1');
    const multi = await buyer('multiple');
    await buyer('multiple', { product: 'Pump A10' });
    await multi.message('RFQ, no product specified');
    const result = await feedback();
    expect(result.learning).toMatchObject([{ rfqs: 2, score: 8 }]);
    expect(result.excludedDomains.size).toBe(0);
    expect(result.excludedBuyers).toEqual(new Set([a.identity]));
    expect((await discoveryFeedback(repository, { ...p, tenantId: randomUUID() }, companyId, criteria)).learning).toEqual([]);
    expect((await discoveryFeedback(repository, p, randomUUID(), criteria)).learning).toEqual([]);
    await multi.message('RFQ for pump a1');
    expect((await feedback()).learning).toMatchObject([{ rfqs: 3 }]);
  });

  it('忽略退信、自动回复与引用询盘，仅普通来信不自动调高优先级，批量读取会话', async () => {
    const { buyer, feedback, repository } = setup();
    const select = vi.spyOn(repository, 'listRecentConversationMessages');
    for (const text of ['Out of office, RFQ', 'Delivery failed: RFQ', 'Not interested in this RFQ', '> RFQ', 'No need for a quotation']) {
      await (await buyer(randomUUID())).message(text);
    }
    await (await buyer('outbound')).message('RFQ', { direction: 'OUTBOUND' });
    await (await buyer('sensitive-type', { buyerType: 'Purchasing buyer@example.test' })).message('Please quote');
    for (let index = 0; index < 5; index++) {
      const item = await buyer('reply' + index);
      await item.message('Thank you\nOn Monday, John wrote:\nRFQ');
      await item.opportunity({ demandConfirmed: false });
    }
    expect(await feedback()).toMatchObject({ strategy: [], learning: [{ score: 5, replies: 5, rfqs: 0, priority: 'NEUTRAL' }] });
    expect(select).toHaveBeenCalledTimes(1);
  });
});

it('反馈直接改变看板动作，价格异议、退信和暂缓不算询价，引用的旧邮件不参与', async () => {
  const { buyer, repository, companyId, feedback } = setup();
  const rows = [
    ['Please quote for Pump A1', '可能在询价'],
    ['The price is too high for Pump A1', '价格有异议'],
    ['I am not responsible for procurement', '不负责'],
    ['Out of office\n> Please quote for Pump A1', '自动回复'],
    ['Contact me next month\nFrom: X\nPlease quote', '稍后再谈'],
    ['Please send a sample of Pump A1', '样品'],
    ['Do not contact me', '停止联系'],
  ];
  for (const [i, [body]] of rows.entries()) await (await buyer('advice' + i)).message(body!);
  const queue = await loadCustomerQueue(repository, p, companyId);
  for (const c of await repository.listCustomers(p, companyId)) {
    const expected = rows[Number(c.legalName.slice(6))]![1]!;
    expect(queue(c).action.text).toContain(expected);
  }
  expect((await feedback()).learning).toMatchObject([{ rfqs: 1, replies: 1 }]);
});
