import { saveMarketSelection } from '../src/workflows/market-selection.js';
import { describe, expect, it } from 'vitest';
import { validateUiBlock, type UiBlock } from '@firefly/shared';
import { FakeModelGateway, seedAnboDemo } from '@firefly/domain';
import { MemoryHarnessStore } from '@firefly/harness';
import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { createMemoryMeteringStore } from '../src/model/metering.js';
import { WorkflowCompletionUiBinder } from '../src/tools/workflow-completion.js';
import { testEnv } from '../src/env.js';
import { createTestApp, registerUser, auth } from './helpers/app.js';

const noUndefined = (value: unknown, path = 'props'): string[] => {
  if (value === undefined) return [path];
  if (Array.isArray(value)) return value.flatMap((item, index) => noUndefined(item, `${path}[${index}]`));
  if (typeof value === 'object' && value !== null)
    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => noUndefined(item, `${path}.${key}`));
  return [];
};

function assertValidBlocks(blocks: UiBlock[] | undefined, tool: string) {
  expect(blocks, `${tool} 应产出 UI 块`).toBeTruthy();
  expect(blocks!.length, `${tool} 至少一个 UI 块`).toBeGreaterThan(0);
  for (const block of blocks!) {
    const validation = validateUiBlock(block);
    expect(validation, `${tool} 的 ${block.component} 校验：${validation.ok ? 'ok' : validation.error}`).toEqual({ ok: true });
    expect(noUndefined(block.props), `${tool} 不得输出 undefined 字段`).toEqual([]);
  }
}

async function fixture() {
  const fixture = await createTestApp();
  const user = await registerUser(fixture.app);
  const principal = { ...user.principal, role: 'OWNER' as const };
  const seeded = await seedAnboDemo(fixture.repository as never, principal as never);
  const ctx: ServerToolContext = {
    principal,
    companyId: seeded.company.id,
    threadId: 'ui-test-thread',
    env: testEnv(),
    repository: fixture.repository,
    metering: createMemoryMeteringStore(),
    workflowRunner: fixture.workflowRunner,
    modelGateway: new FakeModelGateway(),
  };
  return { ...fixture, user, principal, seeded, ctx };
}

describe('业务 UI 组件升级 · 工具输出契约', () => {
  it('16 个读工具均产出可通过 validateUiBlock 的业务组件', async () => {
    const { app, repository, seeded, ctx } = await fixture();
    const tools = new Map(createServerTools().map((tool) => [tool.name, tool] as const));
    const customers = await repository.listCustomers(ctx.principal, seeded.company.id);
    const conversations = await repository.listConversations(ctx.principal, seeded.company.id);
    expect(customers.length).toBeGreaterThan(0);
    expect(conversations.length).toBeGreaterThan(0);

    // 补足 seed 未覆盖的内容项目与报价版本，确保对应业务组件走真实 repository 数据。
    await repository.createContentProject(ctx.principal, {
      companyId: seeded.company.id,
      format: 'ARTICLE',
      platform: 'LINKEDIN',
      audience: '输电 EPC 采购与技术负责人',
      targetLanguage: 'English',
      assetIds: [],
      parentProjectId: null,
      chineseTitle: '绝缘子技术资料索引如何缩短预审周期',
      chineseBody: '面向输电 EPC 的技术资料准备建议。',
      localizedTitle: 'Technical files for insulator prequalification',
      localizedBody: 'How model-level evidence helps EPC review.',
      visualBrief: '',
      storyboard: [],
      callToAction: '索取资料索引',
      evidenceClaimIds: [],
      warnings: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
    } as never);
    await repository.createQuoteVersion({
      tenantId: ctx.principal.tenantId,
      companyId: seeded.company.id,
      actorId: ctx.principal.userId,
      idempotencyKey: 'quote-ui-test-0001',
      requestHash: 'hash',
      candidate: {
        id: '11111111-1111-4111-8111-111111111111',
        workspaceId: seeded.company.id,
        revision: 1,
        status: 'DRAFT',
        createdAt: new Date().toISOString(),
        inputFingerprint: 'x',
        input: { currency: 'USD', term: 'CIF', simulation: true },
        result: {
          ready: true,
          computedTotal: '12800.00',
          tradeLabel: 'CIF 上海 · Incoterms® 2020',
          issues: [],
          warnings: [{ code: 'TEST_WARNING', message: '演练报价请复核物流费', path: 'costs.freight' }],
          dates: { quote: new Date().toISOString(), validUntil: new Date().toISOString() },
        },
        customer: { name: customers[0]!.legalName },
        seller: { name: '测试企业' },
      } as never,
    } as never);

    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['workspace_get_overview', {}, 'MetricRow'],
      ['customer_list', {}, 'CustomerTable'],
      ['customer_get_queue', {}, 'CustomerTable'],
      ['customer_get_detail', { customerId: customers[0]!.id }, 'CustomerDetailPanel'],
      ['conversation_get', { conversationId: conversations[0]!.id }, 'ConversationTimeline'],
      ['followup_list', {}, 'FollowUpList'],
      ['opportunity_list', {}, 'OpportunityChecklist'],
      ['market_get_latest', {}, 'MarketComparisonTable'],
      ['discovery_get_latest', {}, 'LeadTable'],
      ['profile_get', {}, 'CompanyProfileSummary'],
      ['claims_list', {}, 'ClaimReviewList'],
      ['quote_list', {}, 'DataTable'],
      ['review_get_latest', {}, 'ReviewReportCard'],
      ['content_list', {}, 'ContentProjectCard'],
      ['integration_list', {}, 'IntegrationStatusList'],
      ['billing_get_summary', {}, 'MetricRow'],
    ];
    for (const [name, input, component] of cases) {
      const result = await tools.get(name)!.execute(ctx, input);
      assertValidBlocks(result.ui, name);
      expect(
        result.ui!.some((block) => block.component === component),
        `${name} 应包含 ${component}`,
      ).toBe(true);
    }
    const quoteResult = await tools.get('quote_list')!.execute(ctx, {});
    expect(quoteResult.ui!.some((block) => block.component === 'QuotationIssues')).toBe(true);
    await app.close();
  });

  it('空数据读工具降级为中文 Notice，且不破坏校验', async () => {
    const { app, repository, user } = await createTestApp().then(async (base) => ({ ...base, user: await registerUser(base.app) }));
    const principal = { ...user.principal, role: 'OWNER' as const };
    const company = await repository.createCompany(principal, { legalName: '空数据制造有限公司', displayName: '空数据制造' });
    const ctx: ServerToolContext = {
      principal,
      companyId: company.id,
      env: testEnv(),
      repository,
      workflowRunner: app.workflowRunner,
      modelGateway: new FakeModelGateway(),
    };
    const tools = new Map(createServerTools().map((tool) => [tool.name, tool] as const));
    for (const name of ['customer_list', 'customer_get_queue', 'followup_list', 'opportunity_list', 'content_list'] as const) {
      const result = await tools.get(name)!.execute(ctx, {});
      assertValidBlocks(result.ui, name);
      expect(result.ui![0]!.component).toBe('Notice');
    }
    await app.close();
  });

  it('工作流完成后按 replaceBlockId 更新进度并追加业务结果组件', async () => {
    const { app, repository, principal, seeded, workflowRunner } = await fixture();
    const harnessStore = new MemoryHarnessStore();
    const now = new Date().toISOString();
    await harnessStore.createThread({
      id: 'workflow-ui-thread',
      title: '工作流 UI',
      tenantId: principal.tenantId,
      userId: principal.userId,
      companyId: seeded.company.id,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    const binder = new WorkflowCompletionUiBinder({ repository, workflowRunner, harnessStore });
    binder.start();
    const ctx: ServerToolContext = {
      principal,
      companyId: seeded.company.id,
      threadId: 'workflow-ui-thread',
      env: testEnv(),
      repository,
      workflowRunner,
      workflowUiBinder: binder,
      modelGateway: new FakeModelGateway(),
    };
    const profile = await repository.getLatestProfile(principal, seeded.company.id);
    const report = await repository.createMarketAnalysis(principal, {
      companyId: seeded.company.id,
      profileVersionId: profile!.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
      scope: { product: '玻璃制绝缘子', countries: ['ES'] },
      analysis: {},
      evidence: [],
    });
    await saveMarketSelection(repository, principal, seeded.company.id, report.analysis, { countryCodes: ['ES'], state: 'ACTIVE' });
    const tool = createServerTools().find((item) => item.name === 'discovery_start')!;
    const started = await tool.execute(ctx, { targetCount: 1 });
    const progressId = started.ui![0]!.id;
    let events = await harnessStore.listEvents('workflow-ui-thread');
    for (let attempt = 0; attempt < 80 && !events.some((event) => event.type === 'ui_block'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      events = await harnessStore.listEvents('workflow-ui-thread');
    }
    const uiEvents = events.filter((event) => event.type === 'ui_block');
    const terminal = uiEvents.find((event) => event.payload['replaceBlockId'] === progressId);
    expect(terminal, '终态进度块应替换初始 WorkflowProgress').toBeTruthy();
    expect(((terminal!.payload['block'] as UiBlock).props as Record<string, unknown>)['status']).toBe('completed');
    const business = uiEvents.map((event) => event.payload['block'] as UiBlock).filter((block) => block.component !== 'WorkflowProgress');
    expect(business.length, '完成后应追加业务组件').toBeGreaterThan(0);
    assertValidBlocks(business, 'workflow completion');
    await binder.stop();
    await app.close();
  });

  it('关键组件携带旧前端级高密度字段与动作载荷', async () => {
    const { app, repository, seeded, ctx } = await fixture();
    const tools = new Map(createServerTools().map((tool) => [tool.name, tool] as const));
    const market = await repository.getLatestMarketAnalysis(ctx.principal, seeded.company.id);
    expect(market).toBeTruthy();
    await repository.updateWorkspaceRecord(ctx.principal, seeded.company.id, 'TARGET_MARKET', `${market!.id}:DE`, {
      countryCode: 'DE',
      reportId: market!.id,
      reportVersion: market!.version,
      product: '玻璃制绝缘子',
      hsCode: '854610',
      buyerSegments: ['输电 EPC'],
      state: 'PAUSED',
    } as never);
    const marketResult = await tools.get('market_get_latest')!.execute(ctx, {});
    assertValidBlocks(marketResult.ui, 'market_get_latest');
    const selector = marketResult.ui!.find((block) => block.component === 'TargetMarketSelector')!;
    expect((selector.props as Record<string, unknown>)['targetMarkets']).toBeTruthy();
    // 兼容期双键（TODO 契约收敛）：现行前端渲染器读 existingTargets，服务端同数据双发。
    expect((selector.props as Record<string, unknown>)['existingTargets']).toEqual(
      (selector.props as Record<string, unknown>)['targetMarkets'],
    );

    const job = (await repository.listCompanyDiscoveryJobs(ctx.principal, seeded.company.id))[0]!;
    const lead = (await repository.listDiscoveryLeads(ctx.principal, job.id))[0]!;
    await repository.updateWorkspaceRecord(ctx.principal, seeded.company.id, 'BUYER_REVIEW', `${job.id}:${lead.id}`, {
      state: 'DEFERRED',
      reason: '主体待核实',
    } as never);
    const discovery = await tools.get('discovery_get_latest')!.execute(ctx, {});
    assertValidBlocks(discovery.ui, 'discovery_get_latest');
    const leadRows = (discovery.ui!.find((block) => block.component === 'LeadTable')!.props as Record<string, unknown>)['leads'] as Array<
      Record<string, unknown>
    >;
    expect(leadRows[0]).toMatchObject({ jobId: job.id, reviewStatus: 'DEFERRED', reviewReason: '主体待核实' });
    const detail = await tools.get('discovery_get_latest')!.execute(ctx, { leadId: lead.id });
    assertValidBlocks(detail.ui, 'discovery lead detail');
    for (const component of ['KeyValueGrid', 'MarkdownText', 'ActionBar'])
      expect(detail.ui!.some((block) => block.component === component)).toBe(true);
    const actionBar = detail.ui!.find((block) => block.component === 'ActionBar')!;
    expect(JSON.stringify(actionBar.props)).toContain('upsert-buyer-review');

    const customer = (await repository.listCustomers(ctx.principal, seeded.company.id))[0]!;
    await tools
      .get('customer_update_memory')!
      .execute(ctx, { customerId: customer.id, key: '测试记忆', text: '客户要求先补供应商注册资料。', kind: 'DEMAND', expectedVersion: 0 });
    const customerDetail = await tools.get('customer_get_detail')!.execute(ctx, { customerId: customer.id });
    assertValidBlocks(customerDetail.ui, 'customer_get_detail');
    expect(customerDetail.ui!.some((block) => block.component === 'SchemaForm')).toBe(true);
    const panel = customerDetail.ui!.find((block) => block.component === 'CustomerDetailPanel')!;
    expect((panel.props as Record<string, unknown>)['memories']).toBeTruthy();

    const conversation = (await repository.listConversations(ctx.principal, seeded.company.id))[0]!;
    const timeline = await tools.get('conversation_get')!.execute(ctx, { conversationId: conversation.id });
    const message = (
      (timeline.ui!.find((block) => block.component === 'ConversationTimeline')!.props as Record<string, unknown>)['messages'] as Array<
        Record<string, unknown>
      >
    )[0];
    expect(message['originalText']).toBeTruthy();
    expect(message['chineseText']).toBeTruthy();

    const opportunities = await tools.get('opportunity_list')!.execute(ctx, {});
    assertValidBlocks(opportunities.ui, 'opportunity_list');
    expect(
      opportunities.ui!.some(
        (block) =>
          block.component === 'TaskChecklist' && (block.props as Record<string, unknown>)['completeAction'] === 'decide-opportunity-task',
      ),
    ).toBe(true);

    const review = await tools.get('review_get_latest')!.execute(ctx, {});
    assertValidBlocks(review.ui, 'review_get_latest');
    const report = review.ui!.find((block) => block.component === 'ReviewReportCard')!;
    expect((report.props as Record<string, unknown>)['actions']).toBeTruthy();
    expect(review.ui!.some((block) => block.component === 'MetricRow')).toBe(true);
    expect(review.ui!.some((block) => block.component === 'KeyValueGrid')).toBe(true);
    await app.close();
  });
});

describe('业务 UI 组件升级 · ui-actions', () => {
  it('approve-claim 不再要求 schema 外的 profileVersionId，并返回 replaceBlockId 更新块', async () => {
    const { app, repository, user, principal, seeded } = await fixture();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: seeded.company.id, title: 'UI 动作' },
    });
    const threadId = created.json().thread.id as string;
    const profile = await repository.getLatestProfile(principal, seeded.company.id);
    const claim =
      (await repository.listClaims(principal, profile!.id)).find((item) => !['APPROVED', 'REJECTED'].includes(item.status)) ??
      (await repository.listClaims(principal, profile!.id))[0]!;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { blockId: 'claim-block-1', threadId, action: 'approve-claim', payload: { claimId: claim.id } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().replaceBlockId).toBe('claim-block-1');
    assertValidBlocks([response.json().block], 'approve-claim');
    const events = await app.runtime.listEvents(threadId);
    expect(events.some((event) => event.type === 'ui_block' && event.payload['replaceBlockId'] === 'claim-block-1')).toBe(true);
    await app.close();
  });

  it('import-leads/select-leads 接线 collectLeads，open-customer 返回详情块', async () => {
    const { app, repository, user, principal, seeded } = await fixture();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: seeded.company.id, title: '导入' },
    });
    const threadId = created.json().thread.id as string;
    const jobs = await repository.listCompanyDiscoveryJobs(principal, seeded.company.id);
    const leads = await repository.listDiscoveryLeads(principal, jobs[0]!.id);
    const existingCustomers = await repository.listCustomers(principal, seeded.company.id);
    const fresh = leads.find((lead) => !existingCustomers.some((customer) => customer.sourceLeadId === lead.id)) ?? leads[0]!;
    const imported = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { blockId: 'lead-block', threadId, action: 'import-leads', payload: { leadIds: [fresh.id] } },
    });
    expect(imported.statusCode).toBe(200);
    expect(imported.json().replaceBlockId).toBe('lead-block');
    expect(imported.json().updates.some((update: { block: { component: string } }) => update.block.component === 'CustomerTable')).toBe(
      true,
    );
    const alias = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { threadId, action: 'select-leads', payload: { leadIds: [fresh.id] } },
    });
    expect(alias.statusCode).toBe(200);
    const customer = (await repository.listCustomers(principal, seeded.company.id)).find((item) => item.sourceLeadId === fresh.id);
    expect(customer).toBeTruthy();
    const opened = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { threadId, action: 'open-customer', payload: { customerId: customer!.id } },
    });
    expect(opened.statusCode).toBe(200);
    expect(opened.json().block.component).toBe('CustomerDetailPanel');
    assertValidBlocks([opened.json().block], 'open-customer');
    await app.close();
  });

  it('review/edit/mark-copied 草稿动作保持状态机并返回可校验更新块', async () => {
    const { app, repository, user, principal, seeded } = await fixture();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: seeded.company.id, title: '草稿' },
    });
    const threadId = created.json().thread.id as string;
    const customer = (await repository.listCustomers(principal, seeded.company.id)).find((c) => c.status === 'READY_FOR_OUTREACH')!;
    const channel = (await repository.listCustomerChannels(principal, customer.id))[0]!;
    const draft = await repository.createOutreachDraft(principal, {
      companyId: seeded.company.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: channel.type,
      targetLanguage: 'English',
      subject: 'Technical files',
      chineseText: '您好，我们希望先确认项目技术条件，再提供对应型号的资料索引。',
      localizedText: 'Hello, we would first confirm project conditions and then share the model-level technical file index.',
      rationale: [],
      warnings: [],
      evidenceClaimIds: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
      parentDraftId: null,
    } as never);
    const reviewed = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { threadId, action: 'review-draft', payload: { draftId: draft.id } },
    });
    expect(reviewed.statusCode).toBe(200);
    expect(reviewed.json().updates.every((update: { block: UiBlock }) => validateUiBlock(update.block).ok)).toBe(true);
    const copied = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: { threadId, action: 'mark-copied', payload: { draftId: draft.id } },
    });
    expect(copied.statusCode).toBe(200);
    expect((await repository.getOutreachDraft(principal, draft.id))?.status).toBe('COPIED');
    const draft2 = await repository.createOutreachDraft(principal, {
      companyId: seeded.company.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: channel.type,
      targetLanguage: 'English',
      subject: 'Technical files',
      chineseText: '您好，我们希望先确认项目技术条件，再提供对应型号的资料索引。',
      localizedText: 'Hello, we would first confirm project conditions and then share the model-level technical file index.',
      rationale: [],
      warnings: [],
      evidenceClaimIds: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
      parentDraftId: null,
    } as never);
    const edited = await app.inject({
      method: 'POST',
      url: '/api/v1/ui-actions',
      headers: auth(user.token),
      payload: {
        threadId,
        action: 'edit-draft',
        payload: { draftId: draft2.id, body: '您好，请先确认电压等级、机械强度和项目时间，我们再提供匹配的型号资料索引。' },
      },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().updates.length).toBeGreaterThan(0);
    expect((await repository.getOutreachDraft(principal, draft2.id))?.status).toBe('SUPERSEDED');
    await app.close();
  });
});
