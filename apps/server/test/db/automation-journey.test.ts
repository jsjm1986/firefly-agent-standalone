import { materialUpload } from '../helpers/material-upload.js';
import { verifyFixture } from '../verified-fixture.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeModelGateway, tradeCore } from '@firefly/domain';
import type { ChatProvider } from '@firefly/harness';
import { buildServer, type BuiltServer } from '../../src/server.js';
import { testEnv } from '../../src/env.js';
import { scheduleCompanyInbox } from '../../src/routes/email-connections.js';
import { recoverEnabledAutopilotWorkflows } from '../../src/workflows/autopilot.js';
import type { Principal } from '../../src/db/types.js';
import { auth, registerUser } from '../helpers/app.js';
import { createFetchRecorder, passingDns } from '../helpers/deterministic.js';

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';
const probe = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 1200 });
const reachable = await probe.query('SELECT 1').then(
  () => true,
  () => false,
);
await probe.end();
const json = (data: unknown) => Response.json(data);

async function seed(app: BuiltServer) {
  const user = await registerUser(app, `journey-${randomUUID()}@example.com`);
  const principal = { ...user.principal, role: 'OWNER' } satisfies Principal;
  const repository = app.repository;
  const company = user.company;
  const profile = await repository.createProfile(principal, {
    companyId: company.id,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    profile: { summary: '生产玻璃绝缘子' },
    claims: [{ category: 'PRODUCT', claimText: '供应玻璃绝缘子', confidence: 0.99, sensitive: false }],
  });
  await repository.decideClaim(principal, profile.claims[0]!.id, 'APPROVED');
  return { user, principal, company, repository, headers: auth(user.token) };
}

async function terminal(app: BuiltServer, runId: string) {
  return vi.waitFor(
    async () => {
      const run = await app.workflowRunner.queryRun(runId);
      expect(['completed', 'failed']).toContain(run.status);
      return run;
    },
    { timeout: 12_000, interval: 100 },
  );
}

describe.skipIf(!reachable)('外贸自动化旅程与持久化写入', () => {
  let app: BuiltServer;
  const gateway = new FakeModelGateway();
  const emails = createFetchRecorder();
  const env = testEnv({
    DATABASE_URL: databaseUrl,
    ZOHO_CLIENT_ID: 'journey-test-client',
    ZOHO_CLIENT_SECRET: 'journey-test-secret',
    ZOHO_REDIRECT_URI: 'https://app.example.com/api/v1/email-connections/zoho/callback',
    EMAIL_TOKEN_ENCRYPTION_KEY: 'journey-fixture-only-email-key',
  });
  let uploadDir: string;
  beforeAll(async () => {
    uploadDir = await mkdtemp(join(tmpdir(), 'firefly-journey-'));
    app = await buildServer({
      env: { ...env, UPLOAD_DIR: uploadDir },
      modelGateway: gateway,
      emailDns: passingDns,
      fetchFn: emails.fetchFn,
    });
  });
  afterAll(async () => {
    await app?.close();
    if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
  });

  it.each(['CIF', 'SERVICE'])('双行业用户旅程 %s 单一主体从已确认资料到交付、回款与复查', async (term) => {
    const service = term === 'SERVICE';
    const product = service ? '多语种软件订阅' : '玻璃绝缘子';
    const text =
      '本企业的核心产品为' + product + '，提供相关技术支持和实施培训，主要' + (service ? '用于出海企业的文档管理' : '用于高压输电线路');
    const { principal, company, token } = await registerUser(app, randomUUID() + '@example.com', product + '企业');
    const p = { ...principal, role: 'OWNER' as const },
      companyId = company.id,
      repo = app.repository,
      headers = auth(token);
    const base = '/api/v1/companies/' + companyId;
    const thread = (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} })).json().thread;
    const material = await materialUpload(app, headers, thread)({ 'product.txt': text }, { type: 'existing', companyId });
    expect(material.companyId).toBe(companyId);
    const source = (await repo.listSources(p, companyId)).find((row) => row.status === 'READY' && row.extractedText.includes(text))!;
    expect(source).toBeDefined();
    const fixture = { companyId, modelProvider: 'fixture', modelName: 'fixture', modelMode: 'live' };
    const { profile, claims } = await repo.createProfile(p, {
      ...fixture,
      profile: {},
      claims: ['CORE_PRODUCT', 'APPLICATION'].map((category) => ({
        category,
        product,
        claimText: text,
        evidenceSourceId: source.id,
        evidenceExcerpt: text,
        evidenceOrdinal: 0,
        confidence: 0.99,
        sensitive: false,
      })),
    });
    for (const c of claims) await repo.decideClaim(p, c.id, 'APPROVED');
    const { analysis } = await repo.createMarketAnalysis(p, {
      ...fixture,
      profileVersionId: profile.id,
      scope: { product, countries: ['BR'] },
      analysis: { sourceStatus: 'SOURCE_CHECKED', priorityCountries: [{ countryCode: 'BR', evidenceStatus: 'SOURCE_CHECKED' }] },
      evidence: [],
    });
    const { saveMarketSelection } = await import('../../src/workflows/market-selection.js');
    await saveMarketSelection(repo, p, companyId, analysis, { countryCodes: ['BR'], state: 'ACTIVE' });
    const row = {
      legalName: 'Buyer Brasil',
      dedupeKey: 'BR:buyer',
      domain: 'buyer.example',
      countryCode: 'BR',
      buyerType: '企业',
      fitScore: 85,
      intentScore: 50,
      reachabilityScore: 0,
      profile: {},
      contacts: [],
      evidence: [],
    };
    await repo.createDiscoveryJob(p, {
      ...fixture,
      marketAnalysisId: analysis.id,
      mode: 'FOCUS',
      criteria: { product },
      targetCount: 1,
      leads: [row],
    });
    const bench = async () => (await app.inject({ url: base + '/workbench', headers })).json();
    const lead = (await bench()).leads[0];
    expect(lead).toMatchObject({ product, legalName: row.legalName });
    const collected = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: { action: 'import-leads', payload: { companyId, jobId: lead.jobId, leadIds: [lead.id] } },
    });
    expect(collected.statusCode, collected.body).toBe(200);
    const customer = (await bench()).customers[0];
    expect(customer).toMatchObject({ sourceLeadId: lead.id });
    const mailbox = base + '/email-connection',
      buyer = 'buyer@buyer.example',
      sender = 'sales@manufacturer.example';
    const channel = await repo.createCustomerChannel(p, {
      companyId: company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: buyer,
      displayName: 'Buyer',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    });
    let requests = 0;
    emails.setHandler((url, init) => {
      if (url.includes('/oauth/v2/token'))
        return json({ access_token: 'fixture-token', refresh_token: 'fixture-refresh', expires_in: 3600 });
      if (url.endsWith('/api/accounts')) return json({ data: [{ accountId: 'test-account', primaryEmailAddress: sender }] });
      if (url.endsWith('/messages') && init?.method === 'POST') {
        requests++;
        return json({ data: { messageId: 'fixture-' + requests } });
      }
      return new Response('', { status: 404 });
    });
    const post = (url: string, payload = {}) => app.inject({ method: 'POST', url, headers, payload });
    await app.inject({
      method: 'PUT',
      url: mailbox,
      headers,
      payload: { domain: 'manufacturer.example', primarySender: sender, replyAddress: sender },
    });
    await post(mailbox + '/dns-check');
    const state = new URL((await post(mailbox + '/oauth/start')).json().authorizationUrl).searchParams.get('state');
    await app.inject({ url: '/api/v1/email-connections/zoho/callback?code=fixture&state=' + encodeURIComponent(state!), headers });
    await verifyFixture(repo, p, customer.id);
    const draft = await repo.createOutreachDraft(p, {
      companyId: company.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      subject: 'Hello',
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

    const path = '/api/v1/outreach-drafts/' + draft.id;
    const preview = (await app.inject({ url: path + '/email-preview', headers })).json();
    expect((await post(path + '/send-email', preview)).statusCode).toBe(409);
    const review = await post('/api/v1/ui-actions', { action: 'review-draft', payload: { draftId: draft.id } });
    expect(review.statusCode, review.body).toBe(200);
    const send = await post(path + '/send-email', preview);
    expect(send.statusCode, send.body).toBe(200);
    await post(path + '/send-email', preview);
    expect(requests).toBe(1);
    const conversation = await repo.getCustomerConversation(p, customer.id);
    const receive = (originalText: string) =>
      repo.createConversationMessage(p, {
        companyId,
        customerId: customer.id,
        conversationId: conversation!.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText,
        chineseText: originalText.includes('remove') ? '请退订并停止联系。' : '请报价 300 单位。',
        externalReference: null,
        occurredAt: new Date().toISOString(),
      });
    await receive('Please send a quote for 300 units.');
    expect((await repo.listConversationMessages(p, conversation!.id)).map((m) => m.direction)).toEqual(['OUTBOUND', 'INBOUND']);
    const q = tradeCore.demo();
    q.term = term;
    q.simulation = false;
    q.customerId = customer.id;
    q.goods[0]!.description = product;
    if (service) {
      q.route.origin = 'Cloud subscription';
      q.conditions.packingIncluded = false;
      q.goods[0]!.unit = 'license';
    }
    const quote = await app.inject({
      url: base + '/quotations',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      method: 'POST',
      payload: q,
    });
    expect(quote.statusCode, quote.body).toBe(201);
    const { id: quoteId, result } = quote.json().version;
    expect(Number(result.logisticsSubtotal) > 0).toBe(!service);
    expect(result.tradeLabel.includes('Incoterms')).toBe(!service);
    const doc = (payload: Record<string, unknown>) =>
      app.inject({ url: base + '/quotations/' + quoteId + '/documents', method: 'POST', headers, payload });
    expect((await doc({ type: 'QUOTATION' })).statusCode).toBe(200);
    if (service) expect((await doc({ type: 'PACKING' })).json().error.code).toBe('SERVICE_NO_PACKING');
    const orders = base + '/trade-orders';
    const created = await app.inject({
      url: orders,
      headers,
      method: 'POST',
      payload: { quoteId, orderRef: 'PO-001', confirmation: '双方确认订单', repurchaseAt: '2024-05-06' },
    });
    expect(created.statusCode, created.body).toBe(200);
    const orderId = created.json().order.id;
    const record = (revision: number, entry: Record<string, unknown>) =>
      app.inject({ url: orders + '/' + orderId, headers, method: 'PATCH', payload: { action: 'RECORD', revision, entry } });
    expect((await record(1, { type: 'SHIPMENT', reference: 'DELIVERY-001', occurredOn: '2024-01-02', final: true })).statusCode).toBe(200);
    expect(
      (await doc({ type: 'INVOICE', orderId, shipmentRef: 'DELIVERY-001', bank: 'Beneficiary: T\nBank: B\nA/C No.: 1' })).statusCode,
    ).toBe(200);
    const paid = await record(2, { type: 'PAYMENT', amount: result.computedTotal, reference: 'BANK-002', occurredOn: '2024-01-05' });
    expect(paid.json().order).toMatchObject({ paid: true, shipped: true, due: ['REPURCHASE'] });
    expect((await bench()).orders[0]).toMatchObject({ customerId: customer.id, shipped: !service });
    await receive('Please remove me from your mailing list.');
    const { assertContact } = await import('../../src/db/customer-verification.js');
    await expect(assertContact(repo, p, { companyId, customerId: customer.id, channelId: channel.id }, 'outreach')).rejects.toMatchObject({
      code: 'CONTACT_STOPPED',
    });
    expect(requests).toBe(1);
    emails.calls.length = 0;
  });
  it('开户直接使用本方服务资料，原文、商机和定时研究均按企业隔离，计划受市场和版本约束', async () => {
    const { principal: owner, company, token } = await registerUser(app, 'brief-' + randomUUID() + '@example.com', '星途咨询');
    const p = { ...owner, role: 'OWNER' as const };
    const headers = auth(token);
    const repo = app.repository;
    expect(await repo.listCompanies(p)).toMatchObject([{ id: company.id, legalName: '星途咨询' }]);
    expect(await repo.listAudit(p, 10)).toContainEqual(expect.objectContaining({ action: 'COMPANY_PROVISIONED', entityId: company.id }));
    const created = await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} });
    expect(created.json().thread.companyId).toBe(company.id);
    const product = '多语种技术文档本地化';
    const use = '为出海企业提供多语种技术文档本地化，支持安装指导和售后培训。';
    const material = (kind: string, title: string, text: string) =>
      repo.createSource(
        p,
        {
          companyId: company.id,
          kind,
          title,
          sha256: randomUUID().replaceAll('-', '').repeat(2),
          mimeType: 'text/plain',
          extractedText: text,
        },
        [text],
      );
    const source = await material('other', '业务介绍', use);
    await material('项目与报价', '私有报价', use + '报价明细');
    const { profile, claims } = await repo.createProfile(p, {
      companyId: company.id,
      profile: { idealBuyers: [{ segment: '出海企业' }] },
      modelProvider: 'fixture',
      modelName: 'fixture',
      modelMode: 'live',
      claims: ['CORE_PRODUCT', 'APPLICATION'].map((category) => ({
        category,
        product,
        claimText: use,
        evidenceSourceId: source.id,
        evidenceExcerpt: use,
        evidenceOrdinal: 0,
        confidence: 0.98,
        sensitive: false,
      })),
    });
    const brief = async () => (await app.inject({ url: '/api/v1/workspace/brief', headers })).json();
    // 信任倒置：证据事实无需等待批准即满足内部就绪（ready: true）；
    // pendingCount/confirmedCount 如实保留核验状态——理解进度与核验状态自此分离。
    expect(await brief()).toMatchObject({
      sourceCount: 1,
      pendingCount: 2,
      confirmedCount: 0,
      products: [{ name: product, ready: true }],
    });
    const { searchEnterpriseSources } = await import('../../src/workflows/enterprise-brief.js');
    expect((await searchEnterpriseSources(repo, p, company.id, '售后培训', 5)).passages).toMatchObject([
      { title: '业务介绍', excerpt: use },
    ]);
    const hits = await searchEnterpriseSources(repo, p, company.id, '应用场景 安装指导 售后培训 报价明细', 5);
    expect(hits.passages).toMatchObject([{ title: '业务介绍', matched: ['安装指导', '售后培训'], exact: false, excerpt: use }]);
    expect((await searchEnterpriseSources(repo, p, company.id, '报价明细', 5)).passages).toHaveLength(0);
    for (const claim of claims) await repo.decideClaim(p, claim.id, 'APPROVED');
    const { analysis } = await repo.createMarketAnalysis(p, {
      companyId: company.id,
      profileVersionId: profile.id,
      modelProvider: 'fixture',
      modelName: 'fixture',
      modelMode: 'live',
      scope: { product, countries: ['BR'] },
      analysis: { sourceStatus: 'SOURCE_CHECKED', priorityCountries: [{ countryCode: 'BR', evidenceStatus: 'SOURCE_CHECKED' }] },
      evidence: [],
    });
    const { saveMarketSelection } = await import('../../src/workflows/market-selection.js');
    const selected = await saveMarketSelection(repo, p, company.id, analysis, { countryCodes: ['BR'], state: 'ACTIVE' });
    const targetId = selected.records[0]!.id;
    expect(await brief()).toMatchObject({
      products: [{ ready: true, uses: [use] }],
      markets: [{ selected: true, targetId }],
      hints: { buyers: ['出海企业'] },
    });
    const other = await registerUser(app, 'brief-foreign-' + randomUUID() + '@example.com');
    expect((await app.inject({ url: '/api/v1/workspace/brief?companyId=' + company.id, headers: auth(other.token) })).statusCode).toBe(404);
    const url = '/api/v1/workspace/buyer-plans';
    const body = { companyId: company.id, targetId, action: 'start', dailyLimit: 2, days: 2 };
    const post = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', headers, url, payload: { ...body, confirm: true, ...payload } });
    const preview = await post({ confirm: false });
    expect(preview.statusCode, preview.body).toBe(200);
    const { revision, basis } = preview.json().preview;
    expect((await post({ revision })).statusCode).toBe(409);
    expect((await post({ revision, basis })).statusCode).toBe(200);
    expect((await post({ revision, basis })).statusCode).toBe(409);
    const plan = async () => (await app.inject({ url: url + '?companyId=' + company.id, headers })).json().plans[0];
    await vi.waitFor(async () => expect(await plan()).toMatchObject({ status: 'ACTIVE', completed: 1, simulated: true }), {
      timeout: 9000,
    });
    const state = await plan();
    expect(state.total).toBeGreaterThan(0);
    expect(state.total).toBeLessThanOrEqual(2);
    expect((await post({ action: 'pause', revision: state.revision })).statusCode).toBe(200);
    expect((await post({ action: 'resume', revision: state.revision })).statusCode).toBe(409);
    await repo.updateWorkspaceRecord(p, company.id, 'TARGET_MARKET', selected.records[0]!.recordKey, { state: 'PAUSED' });
    expect((await post({ action: 'resume', revision: (await plan()).revision })).statusCode).toBe(409);
    expect((await post({ action: 'cancel', revision: (await plan()).revision })).statusCode).toBe(200);
    expect(await plan()).toMatchObject({ status: 'CANCELLED', nextAt: null });
    const batch = '/api/v1/workspace/buyer-batches/' + state.lastJobId + '?companyId=' + company.id;
    const leads = (await app.inject({ url: batch, headers })).json().leads;
    expect(leads).toHaveLength(state.total);
    expect(leads[0]).toMatchObject({ status: '模拟候选', source: '', checked: false });
    expect((await app.inject({ url: batch, headers: auth(other.token) })).statusCode).toBe(404);
    await repo.updateWorkspaceRecord(p, company.id, 'TARGET_MARKET', selected.records[0]!.recordKey, { state: 'ACTIVE' });
    const again = (await post({ confirm: false, days: 1 })).json().preview;
    expect((await post({ revision: again.revision, basis: again.basis, days: 1 })).statusCode).toBe(200);
    await vi.waitFor(async () => expect(await plan()).toMatchObject({ status: 'COMPLETED', completed: 1, lastCount: 0, total: 0 }), {
      timeout: 9000,
    });
    expect(await repo.openDrafts(p, company.id)).toHaveLength(0);
  }, 25000);

  it('对话补录先展示原文，请求获批后才入库，并由新对话复用服务信息', async () => {
    const { token, company, principal } = await registerUser(app, 'note-' + randomUUID() + '@example.com', '海帆咨询');
    const p = { ...principal, role: 'OWNER' as const };
    const headers = auth(token);
    const thread = async () =>
      (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} })).json().thread.id as string;
    const threadId = await thread();
    const content = '主营服务：软件本地化服务\n服务场景：帮助企业软件厂商提供德语用户界面与术语管理。';
    const posted = await app.inject({ method: 'POST', headers, url: '/api/v1/threads/' + threadId + '/messages', payload: { content } });
    expect(posted.statusCode, posted.body).toBe(202);
    const runId = posted.json().run.id;
    expect((await app.runtime.waitForRun(runId, { timeoutMs: 4000, until: ['waiting_approval', 'completed', 'failed'] })).status).toBe(
      'waiting_approval',
    );
    const [pending] = await app.runtime.listPendingApprovals(threadId);
    expect(pending).toMatchObject({ tool: 'profile_add_note', args: { text: content, companyId: company.id } });
    expect(pending!.description).toContain(content);
    expect(pending!.description).not.toContain('profile_add_note');
    expect(await app.repository.listSources(p, company.id)).toHaveLength(0);
    const approved = await app.inject({
      method: 'POST',
      headers,
      url: '/api/v1/approvals/' + pending!.id + '/decision',
      payload: { decision: 'approved' },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect((await app.runtime.waitForRun(runId, { timeoutMs: 12000 })).status).toBe('completed');
    expect(await app.repository.listSources(p, company.id)).toMatchObject([{ extractedText: content }]);
    expect(await app.repository.listAudit(p, 30)).toContainEqual(expect.objectContaining({ action: 'PROFILE_NOTE_ADDED' }));
    const latest = await app.repository.getLatestProfile(p, company.id);
    const claims = await app.repository.listClaims(p, latest!.id);
    for (const claim of claims.filter((c) => c.evidenceExcerpt)) await app.repository.decideClaim(p, claim.id, 'APPROVED');
    const brief = await app.inject({ headers, url: '/api/v1/workspace/brief' });
    expect(brief.json()).toMatchObject({ sourceCount: 1, products: [{ name: '软件本地化服务', ready: true }] });
    const fresh = await thread();
    const read = await app.inject({
      method: 'POST',
      headers,
      url: '/api/v1/threads/' + fresh + '/messages',
      payload: { content: '企业简报' },
    });
    await app.runtime.waitForRun(read.json().run.id, { timeoutMs: 4000 });
    const history = (await app.inject({ headers, url: '/api/v1/threads/' + fresh + '/events' })).json().events;
    expect(JSON.stringify(history)).toContain('软件本地化服务');
    expect(JSON.stringify(history)).not.toContain('绝缘子');
  }, 23000);

  it('按业务事实给出一个下一步，完成资料复核后才引导选择市场和筛选买家', async () => {
    const user = await registerUser(app, `guide-${randomUUID()}@example.com`);
    const principal = { ...user.principal, role: 'OWNER' } satisfies Principal;
    const headers = auth(user.token);
    const repository = app.repository;
    const get = async (threadId?: string) => {
      const response = await app.inject({ url: '/api/v1/workspace/next-step' + (threadId ? `?threadId=${threadId}` : ''), headers });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    expect(await get()).toMatchObject({ action: { kind: 'upload' } });
    const company = user.company;
    const created = await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { companyId: company.id } });
    const threadId = created.json().thread.id as string;
    const other = await registerUser(app, `guide-other-${randomUUID()}@example.com`);
    expect((await app.inject({ url: `/api/v1/workspace/next-step?threadId=${threadId}`, headers: auth(other.token) })).statusCode).toBe(
      404,
    );
    expect((await app.inject({ url: `/api/v1/workspace/next-step?companyId=${company.id}`, headers: auth(other.token) })).statusCode).toBe(
      404,
    );

    const product = '工业循环水泵';
    const description = '产品目录明确说明企业生产工业循环水泵。';
    const application = '工业循环水泵主要用于工厂的冷却水循环系统。';
    const source = await repository.createSource(
      principal,
      {
        companyId: company.id,
        kind: 'other',
        title: '验收产品目录',
        sha256: randomUUID().replaceAll('-', '').repeat(2),
        mimeType: 'text/plain',
        extractedText: description + '\n' + application,
      },
      [description, application],
    );
    expect((await get(threadId)).action.label).toBe('用已有资料整理');
    const first = await repository.createProfile(principal, {
      companyId: company.id,
      profile: {},
      modelProvider: 'fixture',
      modelName: 'fixture',
      modelMode: 'simulated',
      claims: [],
    });
    const clarification = await app.workflowRunner.startWorkflow(
      'profile_clarification',
      {
        companyId: company.id,
        threadId,
        userId: principal.userId,
        profileId: first.profile.id,
      },
      { tenantId: principal.tenantId },
    );
    await vi.waitFor(async () => expect((await app.workflowRunner.queryRun(clarification.runId)).status).toBe('waiting'), {
      timeout: 4000,
    });
    const { profile, claims } = await repository.createProfile(principal, {
      companyId: company.id,
      profile: {},
      modelProvider: 'fixture',
      modelName: 'fixture',
      modelMode: 'simulated',
      claims: [
        {
          category: 'CORE_PRODUCT',
          product,
          claimText: description,
          evidenceSourceId: source.id,
          evidenceExcerpt: description,
          confidence: 0.98,
          sensitive: false,
        },
        {
          category: 'APPLICATION',
          product,
          claimText: application,
          evidenceSourceId: source.id,
          evidenceExcerpt: application,
          confidence: 0.98,
          sensitive: false,
        },
      ],
    });
    // 信任倒置：证据事实（含 DRAFT）即满足内部就绪——引导直接推进市场研究，不再推复核流水线
    expect(await get(threadId)).toMatchObject({ title: '研究哪里值得开发', action: { kind: 'draft', label: '填写市场研究任务' } });
    const hasSources = await app.workflowRunner.startWorkflow(
      'profile_clarification',
      {
        companyId: company.id,
        threadId,
        userId: principal.userId,
        profileId: profile.id,
      },
      { tenantId: principal.tenantId },
    );
    // 方向级首问预结清（1.3①）：本旅程验证市场引导链而非方向流——合作模式已答记录直接落库，
    // 抑制 direction 提问使链路聚焦（方向流端到端验证在 profile-clarification-direction.test.ts）。
    await repository.writeWorkspaceRevision(principal, company.id, 'PROFILE_GAP', 'direction:cooperation-mode', 0, {
      key: 'direction:cooperation-mode',
      field: 'direction',
      status: 'REVIEW_REQUIRED',
      answerText: '以整车出口为主，也可承接OEM代工。',
    } as never);
    expect((await terminal(app, hasSources.runId)).output).toMatchObject({ status: 'no_question' });
    const approve = async (claimId: string) =>
      app.inject({ method: 'POST', url: '/api/v1/ui-actions', headers, payload: { action: 'approve-claim', payload: { claimId } } });
    const secondCompany = await repository.createCompany(principal, { legalName: '另一个企业', displayName: '第二企业' });
    const secondThread = (
      await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { companyId: secondCompany.id } })
    ).json().thread.id;
    const unscoped = await app.inject({ method: 'POST', url: '/api/v1/workspace/open', headers, payload: {} });
    expect(unscoped.json().company).toBeNull();
    expect(unscoped.json().companies).toHaveLength(2);
    const stale = (action: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/v1/ui-actions', headers, payload: { action, threadId: secondThread, payload } });
    expect((await stale('approve-claim', { claimId: claims[0]!.id })).statusCode).toBe(404);
    expect((await repository.listClaims(principal, profile.id)).find((c) => c.id === claims[0]!.id)?.status).not.toBe('APPROVED');
    expect((await approve(claims[0]!.id)).statusCode).toBe(200);
    // 核验是抽查权利而非进程闸门——批准与否不改变内部就绪与引导方向
    expect(await get(threadId)).toMatchObject({ title: '研究哪里值得开发', action: { kind: 'draft', label: '填写市场研究任务' } });
    expect((await approve(claims[1]!.id)).statusCode).toBe(200);
    const question = await app.inject({ url: '/api/v1/threads/' + threadId + '/profile-clarifications/' + clarification.runId, headers });
    expect(question.json()).toMatchObject({ status: 'completed', editable: false });
    expect((await repository.listWorkspaceRecords(principal, company.id, 'PROFILE_GAP'))[0]?.data['status']).toBe('RESOLVED');
    expect(await get(threadId)).toMatchObject({ action: { kind: 'draft', text: expect.stringContaining(product) } });

    const { analysis: report } = await repository.createMarketAnalysis(principal, {
      companyId: company.id,
      profileVersionId: profile.id,
      modelProvider: 'fixture',
      modelName: 'fixture',
      modelMode: 'live',
      scope: { product, countries: ['BR', 'ES'], informationReadiness: { state: 'READY' } },
      analysis: {
        sourceStatus: 'SOURCE_CHECKED',
        priorityCountries: [
          { countryCode: 'BR', score: 84, evidenceStatus: 'SOURCE_CHECKED' },
          { countryCode: 'ES', score: 89, evidenceStatus: 'TO_CONFIRM' },
        ],
      },
      evidence: [],
    });
    expect(await get(threadId)).toMatchObject({
      action: {
        kind: 'review',
        block: {
          component: 'TargetMarketSelector',
          props: { reportId: report.id, markets: [{ countryCode: 'BR' }] },
        },
      },
    });
    const result = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: {
        action: 'select-markets',
        threadId,
        payload: { companyId: company.id, reportId: report.id, reportVersion: report.version, countryCodes: ['BR'] },
      },
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(await get(threadId)).toMatchObject({ action: { kind: 'draft', text: expect.stringContaining('巴西') } });
    const started = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: {
        action: 'select-markets',
        threadId,
        payload: {
          companyId: company.id,
          reportId: report.id,
          reportVersion: report.version,
          countryCodes: ['BR'],
          startMatching: true,
          targetCount: 2,
        },
      },
    });
    expect(started.statusCode, started.body).toBe(200);
    expect((await terminal(app, started.json().data.runIds[0])).status).toBe('completed');
    const next = await get(threadId);
    expect(next).toMatchObject({ action: { kind: 'review', block: { component: 'LeadTable' } } });

    const marketStatus = (status: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers,
        payload: {
          action: 'set-target-market-status',
          threadId,
          payload: { targetMarketId: result.json().data.records[0].id, status },
        },
      });
    const discoveryProgress = async () =>
      (await app.inject({ url: '/api/v1/companies/' + company.id + '/journey-status', headers }))
        .json()
        .steps.find((s: { code: string }) => s.code === 'DISCOVERY');
    expect(
      (await stale('set-target-market-status', { targetMarketId: result.json().data.records[0].id, status: 'PAUSED' })).statusCode,
    ).toBe(404);
    expect((await discoveryProgress()).count).toBeGreaterThan(0);
    expect((await marketStatus('PAUSED')).statusCode).toBe(200);
    expect((await discoveryProgress()).count).toBe(0);
    expect((await get(threadId)).action.block?.component).not.toBe('LeadTable');
    const candidate = next.action.block.props.leads[0];
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: {
        action: 'import-leads',
        threadId,
        payload: { companyId: company.id, jobId: candidate.jobId, leadIds: [candidate.leadId] },
      },
    });
    expect(blocked.json().error.code).toBe('MARKET_PAUSED');
    expect((await marketStatus('ACTIVE')).statusCode).toBe(200);
    await repository.decideClaim(principal, claims[1]!.id, 'REJECTED');
    const changed = await get(threadId);
    expect(changed.title).toBe('补齐产品或用途');

    const lead = next.action.block.props.leads[0];
    const imported = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: {
        action: 'import-leads',
        threadId,
        payload: { companyId: company.id, jobId: lead.jobId, leadIds: [lead.leadId] },
      },
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const customerId = imported.json().data.customers[0].id as string;
    const path = `/api/v1/customers/${customerId}/verification`;
    const inspect = async () => (await app.inject({ url: path, headers })).json();
    const initial = await inspect();
    expect(initial).toMatchObject({ hasConfirmedChannel: false, pendingTasks: expect.any(Number), canReview: true, canWrite: true });
    const channelTask = initial.tasks.find((task: { type: string }) => task.type === 'CHANNEL_VERIFY');
    expect(channelTask).toBeDefined();
    expect(await get(threadId)).toMatchObject({
      title: '核对一位客户',
      canDefer: true,
      action: { to: expect.stringContaining('panel=ops') },
    });
    expect((await app.inject({ url: path, headers: auth(other.token) })).statusCode).toBe(404);
    const work = (action: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/v1/ui-actions', headers, payload: { action, payload } });
    expect((await work('complete-task', { taskId: channelTask.id })).statusCode).toBe(409);
    expect((await work('update-customer', { customerId, patch: { status: 'READY_FOR_OUTREACH' } })).statusCode).toBe(409);
    expect(
      (await work('register-channel', { customerId, type: 'EMAIL', value: 'guide-buyer@example.invalid', confirmOwnership: true }))
        .statusCode,
    ).toBe(200);
    expect((await work('update-customer', { customerId, patch: { status: 'ACTIVE' } })).statusCode).toBe(409);
    for (const task of initial.tasks) expect((await work('complete-task', { taskId: task.id })).statusCode).toBe(200);
    expect(await inspect()).toMatchObject({ hasConfirmedChannel: true, pendingTasks: 0 });
    expect((await work('update-customer', { customerId, patch: { status: 'READY_FOR_OUTREACH' } })).statusCode).toBe(200);
    // The application fact was revoked above. Verifying a channel cannot reinstate it.
    expect(await get(threadId)).toMatchObject({ title: '补齐产品或用途' });
  });

  it('缺少目标市场时保存匹配待办，用户确认以后接着用原条件匹配', async () => {
    const { company, headers, principal, repository } = await seed(app);
    const { thread } = (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} })).json();
    const companyScope = { companyId: company.id, userId: principal.userId, threadId: thread.id };
    const runOptions = { tenantId: principal.tenantId };
    const initial = await app.workflowRunner.startWorkflow(
      'buyer_development',
      {
        ...companyScope,
        product: '玻璃绝缘子',
        countryCode: 'BR',
        targetCount: 2,
        resumeMatching: true,
      },
      runOptions,
    );
    const blocked = await terminal(app, initial.runId);
    expect(blocked.output).toMatchObject({
      status: 'needs_input',
      code: 'TARGET_MARKET_REQUIRED',
      taskId: initial.runId,
      countryCode: 'BR',
      product: '玻璃绝缘子',
    });
    expect(await repository.listCompanyDiscoveryJobs(principal, company.id)).toEqual([]);
    const task = (await repository.listWorkspaceRecords(principal, company.id, 'BUYER_MATCH_TASK', initial.runId))[0]!;
    expect(task.data).toMatchObject({ status: 'WAITING', targetCount: 2 });
    const prepared = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: {
        threadId: thread.id,
        action: 'research-buyer-market',
        payload: { taskId: initial.runId, attemptId: initial.runId },
      },
    });
    expect(prepared.statusCode, prepared.body).toBe(200);
    const report = (await terminal(app, prepared.json().data.runId)).output as { analysis: { id: string; version: number } };
    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: {
        threadId: thread.id,
        action: 'select-markets',
        payload: { reportId: report.analysis.id, reportVersion: report.analysis.version, countryCodes: ['BR'] },
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const resumed = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: {
        threadId: thread.id,
        action: 'resume-buyer-matching',
        payload: { taskId: initial.runId, attemptId: initial.runId },
      },
    });
    expect(resumed.statusCode, resumed.body).toBe(200);
    const done = await terminal(app, resumed.json().data.runId);
    expect(done.output).toMatchObject({ job: { marketAnalysisId: report.analysis.id, targetCount: 2, criteria: { countries: ['BR'] } } });
    expect((await repository.listWorkspaceRecords(principal, company.id, 'BUYER_MATCH_TASK', initial.runId))[0]!.data['status']).toBe(
      'COMPLETED',
    );
  });

  it('同一 Agent 回合拿到获客结果，重启后也能沿用原报告', async () => {
    // 套件共享服务也会恢复同库的待办。重启测试只允许本例的两个服务依次接管，
    // 否则共享的 FakeChatProvider 可能先完成该回合，绕过下方的结果断言。
    await app.close();
    let completeWithResult = false;
    const provider: ChatProvider = {
      async chat(request) {
        if (request.messages.some((message) => message.role === 'tool' && message.content.includes('marketAnalysisId'))) {
          completeWithResult = true;
          return { content: '已拿到候选结果。', toolCalls: [] };
        }
        return {
          content: null,
          toolCalls: [
            { id: 'prepare-brazil', name: 'prepare_market_buyers', args: { countryCode: 'BR', product: '玻璃绝缘子', targetCount: 2 } },
          ],
        };
      },
    };
    const first = await buildServer({ env, modelGateway: gateway, chatProvider: provider, runMigrations: false });
    let closed = false;
    let second: BuiltServer | undefined;
    try {
      const { company, headers, principal } = await seed(first);
      const created = await first.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { companyId: company.id } });
      expect(created.statusCode).toBe(201);
      const threadId = created.json().thread.id as string;
      const study = await first.workflowRunner.startWorkflow(
        'market_research',
        {
          companyId: company.id,
          userId: principal.userId,
          scope: { product: '玻璃绝缘子', countries: ['BR'] },
        },
        { tenantId: principal.tenantId },
      );
      const researched = await terminal(first, study.runId);
      expect(researched.status, researched.error ?? '').toBe('completed');
      const report = (researched.output as { analysis: { id: string; version: number } }).analysis;
      const newest = await first.workflowRunner.startWorkflow(
        'market_research',
        {
          companyId: company.id,
          userId: principal.userId,
          scope: { product: '复合绝缘子', countries: ['BR'] },
        },
        { tenantId: principal.tenantId },
      );
      expect((await terminal(first, newest.runId)).status).toBe('completed');
      const selected = await first.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers,
        payload: {
          threadId,
          action: 'select-markets',
          payload: { reportId: report.id, reportVersion: report.version, countryCodes: ['BR'] },
        },
      });
      expect(selected.statusCode, selected.body).toBe(200);
      expect(selected.json().data.records[0].data).toMatchObject({
        countryCode: 'BR',
        reportId: report.id,
        reportVersion: report.version,
        product: '玻璃绝缘子',
      });
      const started = await first.inject({
        method: 'POST',
        url: `/api/v1/threads/${threadId}/messages`,
        headers,
        payload: { content: '找两家巴西玻璃绝缘子的买家' },
      });
      const runId = started.json().run.id as string;
      const pending = await first.runtime.waitForRun(runId, { until: ['waiting_approval', 'failed'] });
      expect(pending.status).toBe('waiting_approval');
      const approval = await first.inject({
        method: 'POST',
        url: `/api/v1/approvals/${pending.pendingApprovalId}/decision`,
        headers,
        payload: { decision: 'approved' },
      });
      expect(approval.statusCode).toBe(200);
      const waiting = await first.runtime.waitForRun(runId, { until: ['waiting_tool', 'failed'] });
      expect(waiting.status).toBe('waiting_tool');
      const childId = waiting.pendingTool!.ref;
      await first.close();
      closed = true;
      second = await buildServer({ env, modelGateway: gateway, chatProvider: provider, runMigrations: false });
      const child = await terminal(second, childId);
      expect(child.status, child.error ?? '').toBe('completed');
      expect(child.output).toMatchObject({ reusedReport: true, analysis: { id: report.id } });
      expect(child.completedSteps.some((step) => step.startsWith('buyers-'))).toBe(true);
      const finished = await second.runtime.waitForRun(runId, { timeoutMs: 12_000 });
      expect(finished.status).toBe('completed');
      expect(completeWithResult).toBe(true);
      const eventsResponse = await second.inject({ url: `/api/v1/threads/${threadId}/events`, headers });
      const events = eventsResponse.json().events as Array<{
        type: string;
        payload: { toolCallId?: string; ok?: boolean; block?: { component: string } };
      }>;
      expect(
        events.filter((event) => event.type === 'tool_result' && event.payload.toolCallId === 'prepare-brazil' && event.payload.ok),
      ).toHaveLength(1);
      expect(events.filter((event) => event.type === 'ui_block').map((event) => event.payload.block?.component)).toContain(
        'MarketComparisonTable',
      );

      const next = await second.workflowRunner.startWorkflow(
        'buyer_development',
        { companyId: company.id, userId: principal.userId, countryCode: 'BR', product: '玻璃绝缘子', targetCount: 2 },
        { tenantId: principal.tenantId },
      );
      const reused = await terminal(second, next.runId);
      expect(reused.status, reused.error ?? '').toBe('completed');
      expect(reused.output).toMatchObject({ reusedReport: true });
      expect(reused.completedSteps.some((step) => step.startsWith('research-'))).toBe(false);
      const confirmAndMatch = () =>
        second!.inject({
          method: 'POST',
          url: '/api/v1/ui-actions',
          headers,
          payload: {
            threadId,
            blockId: 'fixture-market-report',
            action: 'select-markets',
            payload: { reportId: report.id, reportVersion: report.version, countryCodes: ['BR'], startMatching: true },
          },
        });
      const launched = await confirmAndMatch();
      expect(launched.statusCode, launched.body).toBe(200);
      const [matchingRun] = launched.json().data.runIds;
      expect(matchingRun).toBeTruthy();
      const scoped = await terminal(second, matchingRun);
      expect(scoped.status, scoped.error ?? '').toBe('completed');
      expect(scoped.output).toMatchObject({
        job: {
          marketAnalysisId: report.id,
          criteria: { product: '玻璃绝缘子', countries: ['BR'] },
        },
      });
      expect((await confirmAndMatch()).json().data.runIds).toEqual([matchingRun]);
      expect(await second.repository.listMarketAnalyses(principal, company.id)).toHaveLength(2);
    } finally {
      if (!closed) await first.close();
      await second?.close();
      app = await buildServer({ env, modelGateway: gateway, emailDns: passingDns, fetchFn: emails.fetchFn });
    }
  }, 30_000);

  it('联系人跨渠道限制在新来信后仍生效，明确恢复须复核最新请求，跨企业不可访问', async () => {
    const { company, principal: p, repository: repo, headers } = await seed(app);
    const other = await registerUser(app, randomUUID() + '@example.com');
    const companyId = company.id;
    await repo.createCustomerIntake(p, companyId, [{ legalName: 'Buyer Trading', countryCode: 'BR', domain: 'buyer.example' }], false);
    const [c] = await repo.listCustomers(p, companyId);
    const customerId = c!.id;
    await verifyFixture(repo, p, customerId);
    const channel = await repo.createCustomerChannel(p, {
      companyId,
      customerId,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'team@buyer.example',
      displayName: 'Buyer',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    });
    const target = { companyId, customerId, channelId: channel.id };
    const { assertContact } = await import('../../src/db/customer-verification.js');
    const url = '/api/v1/workspace/development?companyId=' + companyId;
    const get = async () => (await app.inject({ url, headers })).json();
    const change = (payload: Record<string, unknown>, token?: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/workspace/contact-preference',
        headers: token ? auth(token) : headers,
        payload: { companyId, customerId, confirm: false, ...payload },
      });
    const pause = { action: 'pause', reason: '预算会议后再看', until: new Date(Date.now() + 86400000).toISOString() };
    expect((await app.inject({ url, headers: auth(other.token) })).statusCode).toBe(404);
    expect((await change(pause, other.token)).statusCode).toBe(404);
    expect((await change({ ...pause, until: '2020-01-01T00:00:00Z' })).statusCode).toBe(400);
    const args = (await change(pause)).json().args;
    expect((await get()).accounts[0].action).toBe('introduce');
    expect((await change({ ...args, confirm: true })).statusCode).toBe(200);
    expect((await change({ ...args, confirm: true })).statusCode).toBe(409);
    expect((await get()).accounts[0]).toMatchObject({ action: 'blocked', due: pause.until });
    await expect(assertContact(repo, p, target, 'outreach')).rejects.toMatchObject({ code: 'CONTACT_PAUSED' });
    const conv = await repo.ensureConversation(p, companyId, customerId);
    let at = Date.now() - 10000;
    const receive = (originalText: string) =>
      repo.createConversationMessage(p, {
        ...target,
        conversationId: conv.id,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText,
        chineseText: '译文',
        externalReference: null,
        occurredAt: new Date((at += 1000)).toISOString(),
      });
    const resume = { action: 'resume', reason: '客户在展会上确认愿意接收技术资料' };
    const expired = (await change(resume)).json().args;
    await receive('Please remove me from your mailing list.');
    await receive('Thank you.');
    expect((await change({ ...expired, confirm: true })).statusCode).toBe(409);
    expect((await change(pause)).statusCode).toBe(409);
    expect((await get()).accounts[0]).toMatchObject({ action: 'blocked', due: null });
    await expect(assertContact(repo, p, target, 'reply')).rejects.toMatchObject({ code: 'CONTACT_STOPPED' });
    const ok = (await change(resume)).json().args;
    expect((await change({ ...ok, confirm: true })).statusCode).toBe(200);
    await receive('Please send the document.\nOn Monday, a buyer wrote:\nDo not contact me');
    expect((await get()).accounts[0].action).toBe('reply');
    await repo.updateConversation(p, conv.id, { state: 'WAITING_CUSTOMER' });
    expect((await get()).accounts[0]).toMatchObject({ action: 'check', why: '最新消息与会话状态不一致' });
    await repo.updateConversation(p, conv.id, { state: 'NEEDS_REPLY' });
    expect((await assertContact(repo, p, target, 'reply')).id).toBe(channel.id);
    await receive('Cancelar');
    expect((await get()).accounts[0].action).toBe('blocked');
    expect(await repo.listAudit(p, 20)).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'CONTACT_RESUME' })]));
  });

  it('回复草稿保留引用依据，撤回事实后邮件复核被阻止', async () => {
    const { company, principal, repository, headers } = await seed(app);
    await repository.createCustomerIntake(
      principal,
      company.id,
      [{ legalName: 'Draft Evidence Buyer', countryCode: 'BR', email: 'buyer@example.invalid' }],
      false,
    );
    const customer = (await repository.listCustomers(principal, company.id))[0]!;
    await verifyFixture(repository, principal, customer.id);
    const channel = await repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'buyer@example.invalid',
      displayName: 'Buyer',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    });
    const conversation = await repository.ensureConversation(principal, company.id, customer.id);
    const [claim] = await repository.listCompanyClaims(principal, company.id);
    const draft = await repository.createReplyDraft(principal, {
      companyId: company.id,
      conversationId: conversation.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      subject: 'Re: requirement',
      targetLanguage: 'en',
      chineseText: '根据已确认产品事实回复。',
      localizedText: 'Thank you for your inquiry.',
      rationale: [],
      communicationSummary: '来信咨询产品。',
      missingInformation: [],
      recommendedNextAction: '核对规格',
      warnings: [],
      evidenceClaimIds: [claim!.id],
      modelProvider: 'fixture',
      modelName: 'fixture',
      modelMode: 'simulated',
      parentDraftId: null,
    });
    expect((await repository.getReplyDraft(principal, draft.id))?.evidenceClaimIds).toEqual([claim!.id]);
    await repository.decideClaim(principal, claim!.id, 'REJECTED');
    const response = await app.inject({ method: 'POST', url: `/api/v1/reply-drafts/${draft.id}/review-email`, headers });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe('DRAFT_EVIDENCE_CHANGED');
  });

  it('内部事实不得对外引用，撤回事实后导出保留可重试的复核状态', async () => {
    const paidApp = await buildServer({ env: { ...env, BILLING_ENFORCEMENT_ENABLED: true }, modelGateway: gateway, runMigrations: false });
    try {
      const { company, principal, headers, repository } = await seed(paidApp);
      const { claims } = await repository.createProfile(principal, {
        companyId: company.id,
        modelProvider: 'fake',
        modelName: 'fake',
        modelMode: 'simulated',
        profile: {},
        claims: [{ claimText: '内部成本示例为单台1750元', category: 'COST', sensitive: true, confidence: 1 }],
      });
      await repository.decideClaim(principal, claims[0]!.id, 'APPROVED');
      const asset = await repository.createContentAsset(principal, {
        companyId: company.id,
        type: 'IMAGE',
        originalName: 'photo.jpg',
        mimeType: 'image/jpeg',
        storageKey: randomUUID(),
        sha256: 'a'.repeat(64),
        sizeBytes: 123,
        description: '本地素材',
        rightsConfirmed: true,
        publicApproved: true,
      });
      const action = (projectId: string, action: string) =>
        paidApp.inject({
          method: 'POST',
          url: '/api/v1/ui-actions',
          headers,
          payload: { action: 'transition-content', payload: { projectId, action } },
        });
      const generate = async () => {
        const run = await paidApp.workflowRunner.startWorkflow(
          'content_generate',
          {
            companyId: company.id,
            userId: principal.userId,
            assetIds: [asset.id],
            platform: 'LINKEDIN',
            format: 'ARTICLE',
            targetLanguage: 'en',
            audience: '采购商',
          },
          { tenantId: principal.tenantId },
        );
        const done = await terminal(paidApp, run.runId);
        expect(done.status, done.error).toBe('completed');
        const { project } = done.output as { project: { id: string; evidenceClaimIds: string[] } };
        expect(project.evidenceClaimIds).not.toContain(claims[0]!.id);
        expect(project.evidenceClaimIds.length).toBeGreaterThan(0);
        expect((await action(project.id, 'review')).statusCode).toBe(200);
        return project;
      };
      const first = await generate();
      const second = await generate();
      const results = await Promise.all([action(first.id, 'export'), action(first.id, 'export')]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      await repository.decideClaim(principal, second.evidenceClaimIds[0]!, 'REJECTED');
      expect((await action(second.id, 'export')).json().error.code).toBe('DRAFT_EVIDENCE_CHANGED');
    } finally {
      await paidApp.close();
    }
  }, 20000);

  it('多邮箱必须指定收件人，保留排除标记，分段取回 51 条往来并按原渠道回复', async () => {
    const { company, headers, principal, repository } = await seed(app);
    await repository.createCustomerIntake(principal, company.id, [{ legalName: 'Manual Import', countryCode: 'BR' }], false);
    const customer = (await repository.listCustomers(principal, company.id))[0]!;
    const addresses = [];
    for (const address of ['sales@buyer.example', 'purchase@buyer.example']) {
      addresses.push(
        await repository.createCustomerChannel(principal, {
          companyId: company.id,
          customerId: customer.id,
          contactId: null,
          type: 'EMAIL',
          scope: 'COMPANY',
          address,
          displayName: 'Buyer',
          verificationStatus: 'VERIFIED',
          sourceUrl: null,
        }),
      );
    }
    const importBatch = (messages: unknown[]) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers,
        payload: { action: 'import-messages', payload: { customerId: customer.id, messages } },
      });
    const sample = {
      originalText: 'Please send 6500 units.',
      channelType: 'EMAIL',
      direction: 'INBOUND',
      sentAt: new Date().toISOString(),
    };
    expect((await importBatch([sample])).json().error.code).toBe('CHANNEL_AMBIGUOUS');
    await repository.updateCustomer(principal, customer.id, { status: 'DISQUALIFIED' });
    const batch = Array.from({ length: 51 }, (_, i) => ({
      ...sample,
      sentAt: new Date(Date.now() - (52 - i) * 1000).toISOString(),
      channelId: addresses[0]!.id,
      originalText: i === 0 ? sample.originalText : 'RFQ ' + i,
    }));
    expect((await importBatch(batch)).statusCode).toBe(200);
    expect((await importBatch(batch.slice(-1))).json().data.duplicateCount).toBe(1);
    expect((await repository.getCustomer(principal, customer.id))!.status).toBe('DISQUALIFIED');
    const bundle = await app.inject({ method: 'POST', url: '/api/v1/workspace/open', headers, payload: { companyId: company.id } });
    const c = bundle.json().conversations[0];
    expect(c.messageCount).toBe(51);
    expect(c.messages).toHaveLength(50);
    const history = await app.inject({ url: '/api/v1/customers/' + customer.id + '/messages?before=' + c.messages[0].id, headers });
    expect(history.json().messages).toMatchObject([{ originalText: sample.originalText, channelId: addresses[0]!.id }]);
    await verifyFixture(repository, principal, customer.id);
    const result = await app.workflowRunner.startWorkflow(
      'conversation_reply',
      { companyId: company.id, conversationId: c.id, userId: principal.userId },
      { tenantId: principal.tenantId },
    );
    expect((await terminal(app, result.runId)).output).toMatchObject({ draft: { channelId: addresses[0]!.id } });
  });

  it('企业邮箱超时冻结同一客户的新旧草稿，核对后只登记一次', async () => {
    const { company, headers, principal, repository } = await seed(app);
    const base = '/api/v1/companies/' + company.id + '/email-connection';
    const sender = 'sales@manufacturer.example';
    const buyer = 'buyer@buyer.example';
    await repository.createCustomerIntake(
      principal,
      company.id,
      [{ legalName: 'Verify dispatch', countryCode: 'BR', domain: 'buyer.example' }],
      false,
    );
    const customer = (await repository.listCustomers(principal, company.id))[0]!;
    const channel = await repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: buyer,
      displayName: 'Buyer',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    });
    let requests = 0;
    emails.setHandler((url, init) => {
      if (url.includes('/oauth/v2/token'))
        return json({ access_token: 'fixture-token', refresh_token: 'fixture-refresh', expires_in: 3600 });
      if (url.endsWith('/api/accounts')) return json({ data: [{ accountId: 'test-account', primaryEmailAddress: sender }] });
      if (url.endsWith('/messages') && init?.method === 'POST') {
        requests++;
        throw new Error('timeout');
      }
      return new Response('', { status: 404 });
    });
    const post = (url: string, payload = {}) => app.inject({ method: 'POST', url, headers, payload });
    await app.inject({
      method: 'PUT',
      url: base,
      headers,
      payload: { domain: 'manufacturer.example', primarySender: sender, replyAddress: sender },
    });
    await post(base + '/dns-check');
    const state = new URL((await post(base + '/oauth/start')).json().authorizationUrl).searchParams.get('state');
    await app.inject({ url: '/api/v1/email-connections/zoho/callback?code=fixture&state=' + encodeURIComponent(state!), headers });
    await verifyFixture(repository, principal, customer.id);
    const prepare = async () => {
      const draft = await repository.createOutreachDraft(principal, {
        companyId: company.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        subject: 'Hello',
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
      await repository.transitionOutreachDraft(principal, draft.id, 'DRAFT', 'REVIEWED');
      const path = '/api/v1/outreach-drafts/' + draft.id;
      const preview = (await app.inject({ url: path + '/email-preview', headers })).json();
      return { path, draft, send: () => post(path + '/send-email', preview) };
    };
    const first = await prepare();
    const run = await app.workflowRunner.startWorkflow(
      'outreach_generate',
      {
        companyId: company.id,
        customerId: customer.id,
        channelId: channel.id,
        targetLanguage: 'en',
        reuseCurrent: true,
        userId: principal.userId,
      },
      { tenantId: principal.tenantId },
    );
    expect((await terminal(app, run.runId)).output).toMatchObject({ draft: { id: first.draft.id } });
    expect(await repository.listOutreachDrafts(principal, customer.id)).toHaveLength(1);
    const preferenceUrl = '/api/v1/workspace/contact-preference';
    const set = async (action: string, reason: string) => {
      const base = { companyId: company.id, customerId: customer.id, action, reason };
      const preview = (await post(preferenceUrl, { ...base, confirm: false })).json();
      expect((await post(preferenceUrl, { ...base, ...preview.args, confirm: true })).statusCode).toBe(200);
    };
    await set('stop', '客户退订');
    expect((await first.send()).json().error.code).toBe('CONTACT_STOPPED');
    expect(requests).toBe(0);
    await set('resume', '客户已书面同意接收');
    const second = await prepare();
    await repository.updateCustomer(principal, customer.id, { status: 'DISQUALIFIED' });
    expect((await app.inject({ url: first.path + '/email-preview', headers })).statusCode).toBe(409);
    expect((await first.send()).statusCode).toBe(409);
    expect(requests).toBe(0);
    await verifyFixture(repository, principal, customer.id);
    expect((await first.send()).statusCode).toBe(502);
    expect((await second.send()).statusCode).toBe(409);
    expect(requests).toBe(1);
    const check = async (sent: boolean) => {
      const row = await repository.getOutreachDraft(principal, first.draft.id);
      const payload = { sent, evidence: sent ? 'message-123' : '企业邮件日志核实未提交', updatedAt: row!.updatedAt };
      return post(first.path + '/resolve-email', payload);
    };
    expect((await check(false)).json().status).toBe('REVIEWED');
    const attempts = await Promise.all([first.send(), second.send()]);
    expect(attempts.map((a) => a.statusCode).sort()).toEqual([409, 502]);
    expect(requests).toBe(2);
    const reserved = (await repository.getOutreachDraft(principal, first.draft.id))?.status === 'SENDING' ? first : second;
    const row = await repository.getOutreachDraft(principal, reserved.draft.id);
    const confirm = () => post(reserved.path + '/resolve-email', { sent: true, evidence: 'message-123', updatedAt: row!.updatedAt });
    expect((await confirm()).json().status).toBe('EXECUTED');
    expect((await confirm()).statusCode).toBe(409);
    const c = await repository.getCustomerConversation(principal, customer.id);
    expect(await repository.listConversationMessages(principal, c!.id)).toHaveLength(1);
    expect(await repository.listFollowUpPlans(principal, company.id, 'OPEN')).toHaveLength(1);
    emails.calls.length = 0;
  });

  it('收件拟稿与发送回执、带商机的报价、订单履约、单证和复盘互通', async () => {
    const { company, headers, principal, repository } = await seed(app);
    const companyBase = `/api/v1/companies/${company.id}`;
    const mailboxBase = `${companyBase}/email-connection`;
    const sender = 'sales@manufacturer.example';
    const buyer = 'buyer@buyer.example';
    await repository.createCustomerIntake(
      principal,
      company.id,
      [{ legalName: 'Confirmed Buyer', domain: 'buyer.example', email: buyer, countryCode: 'BR' }],
      false,
    );
    const customer = (await repository.listCustomers(principal, company.id))[0]!;
    await repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: buyer,
      displayName: 'Buyer',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    });
    // 核验任务收尾：intake 现随建核验清单——本测试目标是收件拟稿链，核验链覆盖见获客导入核验用例
    for (const task of await repository.listCustomerTasks(principal, customer.id))
      await repository.decideCustomerTask(principal, task.id, 'DONE');

    emails.setHandler((url, init) => {
      if (url.includes('/oauth/v2/token'))
        return json({ access_token: 'fixture-token', refresh_token: 'fixture-refresh', expires_in: 3600 });
      if (url.endsWith('/api/accounts')) return json({ data: [{ accountId: 'test-account', primaryEmailAddress: sender }] });
      if (url.includes('/messages/search'))
        return json({ data: [{ messageId: 'received-1', folderId: 'inbox', fromAddress: buyer, receivedTime: Date.now() - 30_000 }] });
      if (url.endsWith('/content'))
        return json({ data: { content: 'Please send a quotation for 300 insulators with a lead time of two months.' } });
      if (url.endsWith('/messages') && init?.method === 'POST') return json({ data: { messageId: 'outbound-1' } });
      return new Response('', { status: 404 });
    });
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: mailboxBase,
          headers,
          payload: { domain: 'manufacturer.example', primarySender: sender, replyAddress: sender },
        })
      ).statusCode,
    ).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${mailboxBase}/dns-check`, headers })).statusCode).toBe(200);
    const oauth = await app.inject({ method: 'POST', url: `${mailboxBase}/oauth/start`, headers });
    const state = new URL(oauth.json().authorizationUrl).searchParams.get('state');
    const connected = await app.inject({ url: `/api/v1/email-connections/zoho/callback?code=fixture&state=${encodeURIComponent(state!)}` });
    expect(connected.headers.location).toContain('emailConnected=1');
    const started = await app.inject({ method: 'POST', url: `${mailboxBase}/triage`, headers });
    expect(started.statusCode).toBe(202);
    const received = await terminal(app, started.json().runId);
    expect(received.output).toMatchObject({ imported: 1, drafts: [], skipped: [{ message: expect.stringContaining('先完成客户核验') }] });
    const verifyGuide = await app.inject({
      url: '/api/v1/workspace/next-step?companyId=' + company.id + '&customerId=' + customer.id + '&intent=prepare-reply',
      headers,
    });
    expect(verifyGuide.json().action.to).toContain('panel=ops');
    const verified = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers,
      payload: {
        action: 'update-customer',
        payload: { customerId: customer.id, patch: { status: 'READY_FOR_OUTREACH' } },
      },
    });
    expect(verified.statusCode, verified.body).toBe(200);
    const retry = await app.inject({ method: 'POST', url: mailboxBase + '/triage', headers });
    const triaged = await terminal(app, retry.json().runId);
    expect(triaged.status, triaged.error ?? '').toBe('completed');
    expect(triaged.output).toMatchObject({ imported: 0, drafts: [{ status: 'DRAFT' }] });
    const [draft] = (triaged.output as { drafts: Array<{ id: string }> }).drafts;
    const guide = await app.inject({ url: `/api/v1/workspace/next-step?companyId=${company.id}`, headers });
    expect(guide.json()).toMatchObject({ action: { kind: 'link', to: expect.stringContaining(customer.id) } });
    const replyGuide = await app.inject({
      url: `/api/v1/workspace/next-step?companyId=${company.id}&customerId=${customer.id}&intent=prepare-reply`,
      headers,
    });
    expect(replyGuide.json()).toMatchObject({ action: { kind: 'draft', text: expect.stringContaining('复用已有回复草稿') } });
    const repeated = await app.inject({ method: 'POST', url: `${mailboxBase}/triage`, headers });
    expect((await terminal(app, repeated.json().runId)).output).toMatchObject({
      imported: 0,
      drafts: [],
      reusedDrafts: [{ id: draft!.id }],
    });
    const prepared = await app.workflowRunner.startWorkflow(
      'prepare_rfq',
      { companyId: company.id, customerId: customer.id, userId: principal.userId },
      { tenantId: principal.tenantId },
    );
    const rfq = await terminal(app, prepared.runId);
    expect(rfq.status, rfq.error ?? '').toBe('completed');
    expect(rfq.output).toMatchObject({ draft: { id: draft!.id }, opportunity: null, assessment: expect.any(Object) });
    const draftBase = `/api/v1/reply-drafts/${draft!.id}`;
    const preview = (await app.inject({ url: `${draftBase}/email-preview`, headers })).json();
    const send = (payload = preview) => app.inject({ method: 'POST', url: `${draftBase}/send-email`, headers, payload });
    expect((await send()).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `${draftBase}/review-email`, headers })).statusCode).toBe(200);
    expect((await send({ ...preview, to: 'another@example.com' })).statusCode).toBe(409);
    const sent = await send();
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json().draft).toMatchObject({ status: 'EXECUTED', externalReference: 'outbound-1' });
    expect((await send()).statusCode).toBe(200);
    expect(emails.calls.filter((call) => call.url.endsWith('/messages') && call.init?.method === 'POST')).toHaveLength(1);
    const conversation = await repository.getCustomerConversation(principal, customer.id);
    const timeline = await repository.listConversationMessages(principal, conversation!.id);
    expect(timeline.map((msg) => msg.origin)).toEqual(['ZOHO_API_SYNC', 'ZOHO_API']);
    expect((await repository.getReplyDraft(principal, draft!.id))?.basisMessageId).toBe(timeline[0]!.id);
    const [plan] = await repository.listFollowUpPlans(principal, company.id, 'OPEN');
    expect(plan).toMatchObject({ reason: 'WAITING_TIMEOUT', customerId: customer.id, id: timeline[1]!.id });
    const refreshed = await app.workflowRunner.startWorkflow(
      'followup_refresh',
      {
        companyId: company.id,
        userId: principal.userId,
        incremental: true,
      },
      { tenantId: principal.tenantId },
    );
    expect((await terminal(app, refreshed.runId)).output).toMatchObject({ reused: 1, plans: [{ id: plan!.id, dueAt: plan!.dueAt }] });
    const secondRfq = await app.workflowRunner.startWorkflow(
      'prepare_rfq',
      { companyId: company.id, customerId: customer.id, userId: principal.userId },
      { tenantId: principal.tenantId },
    );
    expect((await terminal(app, secondRfq.runId)).output).toMatchObject({ draft: null, inquiry: { status: 'AWAITING_CUSTOMER' } });
    const automation = `${mailboxBase}/automation`;
    expect((await app.inject({ method: 'PUT', url: automation, headers, payload: { enabled: true } })).statusCode).toBe(200);
    const [setting] = await repository.listWorkspaceRecords(principal, company.id, 'MAILBOX_AUTOMATION');
    const subscription = String(setting!.data['subscription']);
    const scheduled = await scheduleCompanyInbox(app.workflowRunner, principal, company.id, subscription, new Date().toISOString());
    const autoRun = await terminal(app, scheduled.runId);
    expect(autoRun.output).toMatchObject({ imported: 0, drafts: [] });
    expect(autoRun.completedSteps).toContain('schedule-inbox-check');
    expect((await app.inject({ method: 'PUT', url: automation, headers, payload: { enabled: false } })).statusCode).toBe(200);
    const afterDisable = await scheduleCompanyInbox(app.workflowRunner, principal, company.id, subscription, new Date().toISOString());
    const disabledRun = await terminal(app, afterDisable.runId);
    expect(disabledRun.completedSteps).not.toContain('sync-inbox');

    const opportunity = await repository.createOpportunity(principal, {
      companyId: company.id,
      customerId: customer.id,
      conversationId: conversation!.id,
      title: '采购询价',
      ownerUserId: principal.userId,
      demandSummary: '300 件绝缘子',
      customerNextStep: '复核报价',
      sellerNextStep: '准备报价',
      nextStepAt: new Date().toISOString(),
      demandConfirmed: true,
      customerWillingNextStep: true,
      quantityOrTimelineConfirmed: true,
      technicalFitVerified: true,
      decisionChain: [],
      missingConditions: [],
      riskSummary: '待核验交期',
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
    });
    const quoteResponse = await app.inject({
      method: 'POST',
      url: `${companyBase}/quotations`,
      headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: { ...tradeCore.demo(), customerId: customer.id, simulation: false, opportunityId: opportunity.id },
    });
    expect(quoteResponse.statusCode, quoteResponse.body).toBe(201);
    const quote = quoteResponse.json().version;
    expect(quote.opportunityId).toBe(opportunity.id);
    const orders = `${companyBase}/trade-orders`;
    const create = () =>
      app.inject({
        method: 'POST',
        url: orders,
        headers,
        payload: { quoteId: quote.id, orderRef: 'PO-001', confirmation: '双方已确认的采购订单', shipDueAt: '2024-01-01' },
      });
    const created = await create();
    expect(created.statusCode, created.body).toBe(200);
    const order = created.json().order;
    expect(order).toMatchObject({ due: ['SHIPMENT'], opportunityId: opportunity.id });
    expect((await create()).json().order.id).toBe(order.id);
    const postponed = await app.inject({
      method: 'PATCH',
      url: `${orders}/${order.id}`,
      headers,
      payload: { action: 'SCHEDULE', revision: 1, paymentDueAt: '2024-01-04', note: '按客户确认调整付款日' },
    });
    expect(postponed.statusCode, postponed.body).toBe(200);
    expect(postponed.json().order).toMatchObject({ shipDueAt: '2024-01-01', paymentDueAt: '2024-01-04', due: ['SHIPMENT', 'PAYMENT'] });
    const record = (revision: number, entry: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `${orders}/${order.id}`, headers, payload: { action: 'RECORD', revision, entry } });
    const shipped = await record(2, { type: 'SHIPMENT', reference: 'BL-001', occurredOn: '2024-01-02', final: true });
    expect(shipped.statusCode, shipped.body).toBe(200);
    const booking = { type: 'PAYMENT', reference: 'BANK-001', amount: quote.result.computedTotal, occurredOn: '2024-01-05' };
    expect((await record(1, booking)).statusCode).toBe(409);
    const paid = await record(3, booking);
    expect(paid.statusCode, paid.body).toBe(200);
    expect(paid.json().order).toMatchObject({ shipped: true, paid: true, balance: '0', due: [] });
    expect((await record(3, { ...booking, reference: 'ｂａｎｋ-００１' })).json().order.revision).toBe(4);
    const repurchase = await record(4, { type: 'REPURCHASE', reference: '复购沟通记录', occurredOn: '2024-01-06' });
    expect(repurchase.statusCode).toBe(200);

    const docUrl = `${companyBase}/quotations/${quote.id}/documents`;
    const invoice = (shipmentRef: string) =>
      app.inject({
        method: 'POST',
        url: docUrl,
        headers,
        payload: { type: 'INVOICE', orderId: order.id, shipmentRef, bank: 'Beneficiary: T\nBank: B\nA/C No.: 1' },
      });
    expect((await invoice('UNRECORDED')).statusCode).toBe(422);
    const document = await invoice('BL-001');
    expect(document.statusCode, document.body).toBe(200);
    expect(document.json().document).toMatchObject({ orderRef: 'PO-001', shipmentRef: 'BL-001' });
    const otherUser = await registerUser(app, `other-${randomUUID()}@example.com`);
    expect((await app.inject({ url: orders, headers: auth(otherUser.token) })).statusCode).toBe(404);

    const review = await app.workflowRunner.startWorkflow(
      'review_generate',
      {
        companyId: company.id,
        userId: principal.userId,
        periodStart: '2024-01-01T00:00:00Z',
        periodEnd: '2100-01-01T00:00:00Z',
      },
      { tenantId: principal.tenantId },
    );
    const report = await terminal(app, review.runId);
    expect(report.status, report.error ?? '').toBe('completed');
    expect(report.output).toMatchObject({
      review: { metrics: { confirmedOrders: 1, ordersShipped: 1, recordedPayments: 1, repurchaseFollowUps: 1 } },
    });
    const amounts = (
      report.output as { review: { metrics: { tradeAmounts: Array<{ currency: string; received: string; ordered: string }> } } }
    ).review.metrics.tradeAmounts;
    expect(amounts).toEqual([
      { currency: quote.input.currency, ordered: paid.json().order.received, received: paid.json().order.received, overpaid: '0' },
    ]);
    expect((await create()).json().error.code).toBe('ORDER_DATES_CHANGED');
    const excess = { ...booking, reference: 'BANK-002' };
    expect((await record(5, excess)).json().error.code).toBe('OVERPAYMENT_CONFIRMATION');
    expect((await record(5, { ...excess, confirmExcess: true, reason: '核实多付' })).json().order.overpaid).toBe('8277.32');
    const correction = {
      type: 'REVERSAL',
      paymentRef: excess.reference,
      reference: 'FIX-001',
      reason: '原凭据错误',
      occurredOn: '2024-02-01',
    };
    expect((await record(6, correction)).json().order.overpaid).toBe('0');
    expect((await record(7, { ...correction, reference: 'FIX-002' })).statusCode).toBe(409);
    const split = (
      await app.inject({
        method: 'POST',
        url: orders,
        headers,
        payload: { quoteId: quote.id, orderRef: 'PO-002', confirmation: '分批发运' },
      })
    ).json().order;
    const ship = (revision: number, quantity: string, final: boolean) =>
      app.inject({
        method: 'PATCH',
        url: orders + '/' + split.id,
        headers,
        payload: {
          action: 'RECORD',
          revision,
          entry: { type: 'SHIPMENT', reference: 'BL-' + revision, occurredOn: '2024-01-05', final, items: [{ id: 'item-1', quantity }] },
        },
      });
    expect((await ship(1, '200', true)).statusCode).toBe(422);
    expect((await ship(1, '200', false)).statusCode).toBe(200);
    expect((await ship(2, '401', true)).statusCode).toBe(422);
    expect((await ship(2, '400', true)).json().order.shipped).toBe(true);
    for (const [ref, quantity, shipmentTotal] of [
      ['BL-1', '200', '2759.11'],
      ['BL-2', '400', '5518.21'],
    ]) {
      const invoice = await app.inject({
        method: 'POST',
        url: docUrl,
        headers,
        payload: { type: 'INVOICE', orderId: split.id, shipmentRef: ref, bank: 'Beneficiary: T\nBank: B\nA/C No.: 1' },
      });
      expect(invoice.json().document).toMatchObject({ shipmentTotal, items: [{ quantity, amount: shipmentTotal }] });
      const packing = await app.inject({
        method: 'POST',
        url: docUrl,
        headers,
        payload: { type: 'PACKING', orderRef: 'PO-002', shipmentRef: ref, packages: '10', marks: 'Q-01', grossKg: '50', netKg: '45' },
      });
      expect(packing.json().document).toMatchObject({ orderId: split.id, shipmentTotal, items: [{ quantity, amount: shipmentTotal }] });
    }
  }, 25_000);

  it('PostgreSQL 真实 RLS 下多发件箱轮询池持久化与托管看门狗断流自愈（recoverEnabledAutopilotWorkflows）', async () => {
    const { company, headers, principal } = await seed(app);

    // 1. 校验 SMTP_MAILBOX 轮询池写入 PostgreSQL 满足 workspace_business_records_kind_check
    const addSender = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/pool`,
      headers,
      payload: {
        displayName: 'PG Pool Sender',
        senderEmail: 'pool-pg@anbo.test',
        smtpHost: 'smtp.qiye.aliyun.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'pool-pg@anbo.test',
        smtpPassword: 'pg-secret-password',
        dailyLimit: 25,
        enabled: true,
      },
    });
    expect(addSender.statusCode, addSender.body).toBe(200);
    expect(addSender.json().items).toHaveLength(1);
    expect(addSender.body).not.toContain('pg-secret-password');

    // 2. 直接在数据库写入已启用的 AUTOPILOT_POLICY（模拟宿主机重启后工作流丢失，无活跃 durable_runs）
    const lostActivation = randomUUID();
    await app.repository.updateWorkspaceRecord(principal, company.id, 'AUTOPILOT_POLICY', 'primary', {
      enabled: true,
      mode: 'SUPERVISED_BATCH',
      activation: lostActivation,
      cycleIntervalMinutes: 60,
      dailySendCap: 30,
      warmupEnabled: true,
      respectBuyerWorkHours: true,
      autoEnrichAndImport: true,
      allowRoleEmailFallback: true,
      autoFollowUpSequence: true,
      autoFollowUpPostQuote: true,
      autoCaptureColdRfq: true,
      autoHandleOooAndReferral: true,
      autoReplyRoutineInquiry: false,
      bounceCircuitThresholdPct: 8,
      dailyEnrichCap: 20,
      minSendIntervalSec: 90,
      digestHour: 9,
    });

    const pgPool = new Pool({ connectionString: databaseUrl });
    try {
      // 第一次看门狗扫描：必须跨越 RLS 定位到该企业并拉起 autopilot_cycle
      const r1 = await recoverEnabledAutopilotWorkflows({
        pool: pgPool,
        repository: app.repository,
        workflowRunner: app.workflowRunner,
      });
      expect(r1.checked).toBeGreaterThanOrEqual(1);
      expect(r1.recovered).toBeGreaterThanOrEqual(1);

      // 立即第二次扫描：已有活跃 durable_runs，应幂等不再重复拉起（0 条新恢复）
      const r2 = await recoverEnabledAutopilotWorkflows({
        pool: pgPool,
        repository: app.repository,
        workflowRunner: app.workflowRunner,
      });
      expect(r2.recovered).toBe(0);
    } finally {
      await pgPool.end();
    }

    // 3. 校验 TRADE_ASSESSMENT 写入 PostgreSQL（满足 20261228_trade_capability_assessment.sql 迁移约束）
    const assessRun = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/trade-assessment/run`,
      headers,
      payload: { industry: 'EQUIPMENT_MFG' },
    });
    expect(assessRun.statusCode, assessRun.body).toBe(200);
    expect(assessRun.json().assessment.version).toBe(1);
    const assessGet = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/trade-assessment`,
      headers,
    });
    expect(assessGet.statusCode).toBe(200);
    expect(assessGet.json().latest.version).toBe(1);
    // 预算基线实测 ~18.7s（看门狗双扫+评估链路真实时延）——20s 零余量会把 CPU 争用放大成红测
  }, 35_000);
});
