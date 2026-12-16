import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import type { BuyerFile, ProcurementWatch, SupplyTrace } from '@firefly/shared';
import { buildServer } from '../../src/server.js';
import { testEnv } from '../../src/env.js';
import { registerUser } from '../helpers/app.js';
import { buyerTimeline } from '../../src/workflows/buyer-timeline.js';

const databaseUrl = process.env.DATABASE_URL;
const at = new Date().toISOString();
const trace: SupplyTrace = {
  basis: 'HISTORY',
  country: 'GB',
  product: '设计服务',
  buyer: '',
  reportId: 'a',
  demands: [],
  checkedAt: at,
  gaps: [],
  sources: [],
  candidates: [
    {
      company: 'Harbour Consulting Ltd',
      companyId: '123',
      identityChecked: false,
      priority: 'CHECK',
      reason: '曾有合同',
      next: '核实续约安排',
      findings: [],
      evidence: [],
      purchases: {
        gaps: [],
        checkedAt: at,
        rows: [
          {
            buyer: 'Harbour Consulting Ltd',
            supplier: 'Studio',
            kind: 'CONTRACT',
            date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
            ref: 'C101',
            country: 'GB',
            scope: 'PRODUCT',
            origin: 'PUBLIC',
            product: '设计服务',
            url: 'https://contract.gov.uk/C101',
          },
        ],
      },
    },
  ],
};
const watch: ProcurementWatch = {
  reportId: 'a',
  product: trace.product,
  version: 1,
  countries: ['GB'],
  status: 'COMPLETED',
  revision: 1,
  days: 1,
  completed: 1,
  nextAt: null,
  checkedAt: at,
  message: '',
  gaps: [],
  signals: [],
  changes: [],
  history: [trace],
};
it('跨轮保留首见日期，重复、过期和丢失的来源不伪造采购变化，同名异号分开', () => {
  const first = buyerTimeline(watch);
  const second = buyerTimeline({ ...watch, history: [trace, trace] }, first);
  expect(second).toEqual(first);
  const updated = structuredClone(trace);
  updated.checkedAt = new Date(Date.now() + 86400000).toISOString();
  updated.candidates[0]!.purchases!.rows[0]!.ref = 'C102';
  expect(buyerTimeline({ ...watch, history: [{ ...updated, stale: true }] }, first)).toEqual(first);
  const amended = buyerTimeline({ ...watch, history: [updated] }, first);
  expect(amended[0]).toMatchObject({ firstSeen: at, lastSeen: updated.checkedAt });
  expect(amended[0]?.events).toHaveLength(2);
  expect(buyerTimeline({ ...watch, history: [] }, amended)).toEqual(amended);
  updated.candidates[0]!.companyId = '321';
  expect(buyerTimeline({ ...watch, history: [updated] }, first)).toHaveLength(2);
});
it.skipIf(!databaseUrl)(
  '同主体跨报告去重，默认企业查询，内部推迟复核按版本审批，反馈和停止联系优先',
  async () => {
    const app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl! }) });
    try {
      const owner = await registerUser(app, randomUUID() + '@example.com');
      const other = await registerUser(app, randomUUID() + '@example.com');
      const p = owner.principal,
        companyId = owner.company.id,
        repo = app.repository;
      const base = { companyId, modelProvider: 'fixture', modelName: 'fixture', modelMode: 'live' };
      const { profile } = await repo.createProfile(p, { ...base, profile: {}, claims: [] });
      for (const product of ['设计服务', '安装服务']) {
        const { analysis } = await repo.createMarketAnalysis(p, {
          ...base,
          scope: { product, countries: ['GB'] },
          profileVersionId: profile.id,
          analysis: {},
          evidence: [],
        });
        await repo.writeWorkspaceRevision(p, companyId, 'PROCUREMENT_WATCH', analysis.id, 0, {
          ...watch,
          reportId: analysis.id,
          product,
          history: [{ ...trace, product, reportId: analysis.id }],
        });
      }
      const url = '/api/v1/workspace/buyer-files',
        headers = { authorization: 'Bearer ' + owner.token };
      const read = async (q = '') => (await app.inject({ method: 'GET', url: url + q, headers })).json();
      const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: url + '/review', headers, payload });
      expect(
        (await app.inject({ method: 'GET', url: url + '?companyId=' + companyId, headers: { authorization: 'Bearer ' + other.token } }))
          .statusCode,
      ).toBe(404);
      const page = await read('?query=123&country=gb');
      expect(page).toMatchObject({ total: 1, items: [{ registration: '123', suppliers: ['Studio'], products: ['安装服务', '设计服务'] }] });
      expect(page.items[0].events).toHaveLength(2);
      const { id, basis, revision } = page.items[0];
      const threadId = (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { companyId } })).json().thread.id;
      const chat = async (content: string) => {
        const { run } = (
          await app.inject({ method: 'POST', url: '/api/v1/threads/' + threadId + '/messages', headers, payload: { content } })
        ).json();
        return app.runtime.waitForRun(run.id, { timeoutMs: 5000, until: ['waiting_approval', 'completed', 'failed'] });
      };
      expect((await chat('查看买家「Harbour Consulting Ltd」的长期商机档案，档案编号 ' + id)).status).toBe('completed');
      expect((await chat('推迟复核至2099-01-01')).status).toBe('waiting_approval');
      const [pending] = await app.runtime.listPendingApprovals(threadId);
      expect(pending).toMatchObject({ tool: 'buyer_file_review', args: { id, basis, revision, companyId, action: 'DEFER' } });
      expect((await read()).items[0].revision).toBe(0);
      const deferral = { id, basis, revision, action: 'DEFER', note: '核实交付范围' };
      expect((await post(deferral)).statusCode).toBe(422);
      const payload = { ...deferral, reviewAt: '2099-01-01' };
      expect((await Promise.all([post(payload), post(payload)])).map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect((await read()).items[0]).toMatchObject({ revision: 1, status: 'DEFERRED', reviewAt: '2099-01-01' });
      expect((await read('?dueOnly=true')).total).toBe(0);
      const brief = () => app.inject({ method: 'GET', url: '/api/v1/workspace/development', headers });
      expect((await brief()).json().buyerFileDue).toBe(0);
      expect(JSON.stringify((await read()).items[0].events)).toContain('核实交付范围');
      const customerId = (
        await repo.createCustomerIntake(
          p,
          companyId,
          [{ legalName: 'Harbour Consulting Ltd', countryCode: 'GB', buyerType: '总包', domain: 'northharbour.co.uk' }],
          false,
        )
      )[0]!.customerId;
      await repo.updateCustomer(p, customerId, { status: 'ACTIVE' });
      const { id: channelId } = await repo.createCustomerChannel(p, {
        companyId,
        customerId,
        scope: 'COMPANY',
        type: 'EMAIL',
        address: 'buyer@northharbour.co.uk',
        contactId: null,
        displayName: '采购',
        verificationStatus: 'VERIFIED',
        sourceUrl: null,
      });
      const { id: conversationId } = await repo.ensureConversation(p, companyId, customerId);
      const crm = async () => ((await read()).items as BuyerFile[]).find((x) => x.customerId === customerId)!;
      expect((await read()).total).toBe(2);
      const old = await crm();
      const input = { id: old.id, basis: old.basis, revision: 0, action: 'REVIEWED' };
      await repo.createConversationMessage(p, {
        companyId,
        customerId,
        conversationId,
        channelId,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Please quote for translation services',
        chineseText: '',
        externalReference: null,
        occurredAt: new Date().toISOString(),
      });
      expect((await post(input)).statusCode).toBe(409);
      const latest = await crm();
      expect(latest.status).toBe('DUE');
      expect((await brief()).json().buyerFileDue).toBe(1);
      expect(JSON.stringify(latest.events)).toContain('询价');
      expect((await post({ ...input, basis: latest.basis })).statusCode).toBe(200);
      expect((await crm()).status).toBe('WATCH');
      const reviewed = await crm();
      expect((await post({ ...payload, id: reviewed.id, basis: reviewed.basis, revision: reviewed.revision })).statusCode).toBe(200);
      expect((await crm()).status).toBe('DEFERRED');
      await repo.createConversationMessage(p, {
        companyId,
        customerId,
        conversationId,
        channelId,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Your price is too high',
        chineseText: '',
        externalReference: null,
        occurredAt: new Date().toISOString(),
      });
      expect(await crm()).toMatchObject({ status: 'DUE', why: '客户对价格有异议' });
      expect((await brief()).json().buyerFileDue).toBe(1);
      await repo.updateWorkspaceRecord(p, companyId, 'CONTACT_PREFERENCE', customerId, { action: 'stop', reason: '停止联系' });
      expect((await read()).held).toBe(2);
      expect(await crm()).toMatchObject({ status: 'HOLD', contacts: [], reviewAt: null });
      expect((await post({ ...input, basis: (await crm()).basis, revision: 2 })).statusCode).toBe(409);
      expect(await repo.listFollowUpPlans(p, companyId)).toHaveLength(0);
    } finally {
      await app.close();
    }
  },
  30000,
);

it.skipIf(!databaseUrl)('按产品处理暂缓，旧公告不催办，复核时间跟随最近截止日，筛选不改全局待办数', async () => {
  const app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl! }) });
  try {
    const owner = await registerUser(app, randomUUID() + '@example.com');
    const p = owner.principal,
      companyId = owner.company.id,
      repo = app.repository;
    const base = { companyId, modelProvider: 'fixture', modelName: 'fixture', modelMode: 'live' };
    const { profile } = await repo.createProfile(p, { ...base, profile: {}, claims: [] });
    const date = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    for (const product of ['设计服务', '安装服务']) {
      const { analysis } = await repo.createMarketAnalysis(p, {
        ...base,
        scope: { product, countries: ['GB'] },
        profileVersionId: profile.id,
        analysis: {},
        evidence: [],
      });
      const n = {
        title: '公开采购',
        product,
        country: 'GB',
        buyer: 'Service Buyer',
        reportId: analysis.id,
        published: date(-1),
        checked: date(0),
        deadline: date(product === '设计服务' ? 3 : 10),
        excerpt: '公开原文',
        note: '复核原文',
        stage: 'deadline',
        url: 'https://gov.uk/' + analysis.id,
      };
      await repo.writeWorkspaceRevision(p, companyId, 'PROCUREMENT_WATCH', analysis.id, 0, {
        ...watch,
        history: [],
        product,
        reportId: analysis.id,
        signals: [n, { ...n, checked: date(-7), buyer: 'Old Buyer', url: n.url + '/old' }],
      });
    }
    const url = '/api/v1/workspace/buyer-files',
      headers = { authorization: 'Bearer ' + owner.token };
    const read = async (q = '') => (await app.inject({ method: 'GET', url: url + q, headers })).json();
    expect(await read('?query=Old')).toMatchObject({ due: 0, totalDue: 1, items: [{ status: 'WATCH' }] });
    const first = (await read('?dueOnly=true')).items[0];
    expect(first.suggestedReviewAt).toBe(date(2));
    const pause = (product: string) =>
      repo.updateWorkspaceRecord(p, companyId, 'BUYER_REVIEW', product, {
        name: 'Service Buyer',
        countryCode: 'GB',
        product,
        outcome: 'NO_FIT',
        dedupeKey: 'GB|Service Buyer',
      });
    await pause('设计服务');
    const next = (await read('?dueOnly=true')).items[0];
    expect(next.value).toContain('安装服务');
    expect(next.suggestedReviewAt).toBe(date(9));
    const post = (basis: string) =>
      app.inject({ method: 'POST', url: url + '/review', headers, payload: { id: next.id, action: 'REVIEWED', basis, revision: 0 } });
    expect((await post(first.basis)).statusCode).toBe(409);
    expect((await post(next.basis)).json().item).toMatchObject({ reviewAt: date(9), status: 'WATCH' });
    await pause('安装服务');
    expect(await read('?query=Service')).toMatchObject({ totalDue: 0, held: 1, items: [{ status: 'HOLD' }] });
  } finally {
    await app.close();
  }
});

it.skipIf(!databaseUrl)('采购链记录回读只匹配同范围报告，重复复核不增加事件或外发任务', async () => {
  const app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl! }) });
  try {
    const owner = await registerUser(app, randomUUID() + '@example.com');
    const p = owner.principal,
      companyId = owner.company.id,
      repo = app.repository;
    const base = { companyId, modelProvider: 'fixture', modelName: 'fixture', modelMode: 'live' };
    const { profile } = await repo.createProfile(p, { ...base, profile: {}, claims: [] });
    const product = '企业培训';
    const { analysis } = await repo.createMarketAnalysis(p, {
      ...base,
      scope: { product, countries: ['GB'] },
      profileVersionId: profile.id,
      analysis: {},
      evidence: [],
    });
    const { saveTrails } = await import('../../src/workflows/purchase-trails.js');
    const { buyerFiles } = await import('../../src/workflows/buyer-files.js');
    const entry = {
      buyer: 'Academy',
      product,
      kind: 'PREVIEW',
      ref: 'ref01',
      date: '2024-01-10',
      country: 'GB',
      detail: '历史样本',
      url: 'https://example.org/event',
    };
    for (let i = 0; i < 2; i++)
      await saveTrails(repo, p, companyId, analysis.id, [
        entry,
        { ...entry, country: 'IE', buyer: 'Elsewhere' },
        { ...entry, product: '仓储管理', buyer: 'Other' },
      ]);
    const files = await buyerFiles(repo, p, companyId);
    expect(files.total).toBe(1);
    expect(files.items[0]?.events).toHaveLength(1);
    expect(files.items[0]?.name).toBe('Academy');
    expect(await repo.listFollowUpPlans(p, companyId)).toHaveLength(0);
  } finally {
    await app.close();
  }
});
