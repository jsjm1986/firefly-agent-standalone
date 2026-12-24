import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { seedAnboDemo } from '@firefly/domain';
import { createDeterministicTestApp } from './helpers/deterministic.js';
import { auth, registerUser } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';

async function seededFixture() {
  const fixture = await createDeterministicTestApp();
  const user = await registerUser(fixture.app);
  const principal = { ...user.principal, role: 'OWNER' as const } as Principal;
  const seeded = await seedAnboDemo(fixture.repository as never, principal as never);
  return { ...fixture, user, principal, seeded };
}

async function uiAction(
  app: Awaited<ReturnType<typeof createDeterministicTestApp>>['app'],
  token: string,
  action: string,
  payload: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return app.inject({ method: 'POST', url: '/api/v1/ui-actions', headers: auth(token), payload: { action, payload, ...extra } });
}

describe('确定性 ui-actions · 客户与会话', () => {
  it('import-messages 批量导入、幂等去重、联动客户状态并持久化 UI 事件', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: seeded.company.id, title: '确定性动作' },
    });
    const threadId = created.json().thread.id as string;
    // 演示客户列表顺序不固定，明确验证 READY_FOR_OUTREACH 收到回复后的状态变化。
    const customer = (await repository.listCustomers(principal, seeded.company.id)).find((c) => c.status === 'READY_FOR_OUTREACH')!;
    const channel = (await repository.listCustomerChannels(principal, customer.id))[0]!;
    // 时间必须晚于种子数据（种子消息按 Date.now() 相对生成）：只有本批消息位于时间线末端，
    // 客户状态联动才会触发；固定日期会随墙钟漂移产生偶发失败。
    const base = Date.now() + 60_000;
    const messages = [
      {
        direction: 'OUTBOUND',
        channelType: channel.type,
        sentAt: new Date(base).toISOString(),
        originalText: 'We share the technical index.',
        externalReference: 'ui-import-out-1',
      },
      {
        direction: 'INBOUND',
        channelType: channel.type,
        sentAt: new Date(base + 300_000).toISOString(),
        originalText: 'Please send type test reports.',
        chineseText: '请发送型式试验报告。',
        externalReference: 'ui-import-in-1',
      },
    ];
    const first = await uiAction(
      app,
      user.token,
      'import-messages',
      { customerId: customer.id, messages },
      { threadId, blockId: 'message-block' },
    );
    expect(first.statusCode).toBe(200);
    expect(first.json().data.importedCount).toBe(2);
    expect(first.json().data.duplicateCount).toBe(0);
    const conversation = await repository.getCustomerConversation(principal, customer.id);
    expect(conversation).toBeTruthy();
    expect(
      (await repository.listConversationMessages(principal, conversation!.id)).some((row) => row.externalReference === 'ui-import-in-1'),
    ).toBe(true);
    expect((await repository.getCustomer(principal, customer.id))?.status).toBe('ACTIVE');
    const events = await app.runtime.listEvents(threadId);
    expect(events.some((event) => event.type === 'ui_block' && event.payload['replaceBlockId'] === 'message-block')).toBe(true);

    const repeat = await uiAction(app, user.token, 'import-messages', { customerId: customer.id, messages });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().data.importedCount).toBe(0);
    expect(repeat.json().data.duplicateCount).toBe(2);
    const audits = await repository.listAudit(principal, 30);
    expect(audits.some((row) => row.action === 'CONVERSATION_MESSAGES_IMPORTED')).toBe(true);
    await app.close();
  });

  it('register-channel 校验归属并登记；update-customer 执行 READY_FOR_OUTREACH 双门槛', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const job = (await repository.listCompanyDiscoveryJobs(principal, seeded.company.id))[0]!;
    const leads = await repository.listDiscoveryLeads(principal, job.id);
    const existing = await repository.listCustomers(principal, seeded.company.id);
    const lead = leads.find((item) => !existing.some((customer) => customer.sourceLeadId === item.id))!;
    const customer = (await repository.collectLeads(principal, seeded.company.id, [lead.id], null)).customers[0]!;

    const blocked = await uiAction(app, user.token, 'update-customer', {
      customerId: customer.id,
      patch: { status: 'READY_FOR_OUTREACH' },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('CUSTOMER_TASKS_PENDING');

    const badChannel = await uiAction(app, user.token, 'register-channel', {
      customerId: customer.id,
      type: 'WHATSAPP',
      value: '123',
      confirmOwnership: true,
    });
    expect(badChannel.statusCode).toBe(400);
    const registered = await uiAction(app, user.token, 'register-channel', {
      customerId: customer.id,
      type: 'EMAIL',
      value: 'procurement@example.com',
      confirmOwnership: true,
    });
    expect(registered.statusCode).toBe(200);
    expect(registered.json().data.channel.verificationStatus).toBe('OPERATOR_CONFIRMED');
    expect(registered.json().updates.length).toBeGreaterThan(0);

    for (const task of await repository.listCustomerTasks(principal, customer.id)) {
      await repository.decideCustomerTask(principal, task.id, 'DONE');
    }
    const plannedAt = '2026-02-01T09:00:00.000Z';
    const updated = await uiAction(app, user.token, 'update-customer', {
      customerId: customer.id,
      patch: { status: 'READY_FOR_OUTREACH', nextAction: '发送首轮触达', plannedAt, tags: ['重点'] },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data.customer.status).toBe('READY_FOR_OUTREACH');
    expect(updated.json().data.customer.nextActionAt).toBe(plannedAt);
    const audits = await repository.listAudit(principal, 30);
    expect(audits.some((row) => row.action === 'CUSTOMER_CHANNEL_REGISTERED')).toBe(true);
    expect(audits.some((row) => row.action === 'CUSTOMER_UPDATED')).toBe(true);
    await app.close();
  });

  it('Groschopp 场景：发现链 UNVERIFIED 邮箱下发核验面板，同址登记原位升格不留重复', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const job = (await repository.listCompanyDiscoveryJobs(principal, seeded.company.id))[0]!;
    const leads = await repository.listDiscoveryLeads(principal, job.id);
    const existing = await repository.listCustomers(principal, seeded.company.id);
    const lead = leads.find((item) => !existing.some((customer) => customer.sourceLeadId === item.id))!;
    const customer = (await repository.collectLeads(principal, seeded.company.id, [lead.id], null)).customers[0]!;

    // 发现链深研官网落库的未验证邮箱（buyer-intelligence 工作流语义，Groschopp 实况复刻）
    const discovered = await repository.createCustomerChannel(principal, {
      companyId: seeded.company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'info@groschopp.example',
      displayName: `${customer.legalName} · EMAIL`,
      verificationStatus: 'UNVERIFIED',
      sourceUrl: 'https://www.groschopp.example/contact',
    });

    // 核验端点必须把未验证渠道下发——面板据此刻一键确认，否则用户只能盲目重打
    const headers = auth(user.token);
    const inspect = await app.inject({ url: `/api/v1/customers/${customer.id}/verification`, headers });
    expect(inspect.statusCode).toBe(200);
    const candidates = inspect.json().unverifiedChannels as Array<{ id: string; address: string; sourceUrl: string | null }>;
    expect(candidates.some((row) => row.id === discovered.id && row.address === 'info@groschopp.example')).toBe(true);
    expect(candidates.find((row) => row.id === discovered.id)?.sourceUrl).toBe('https://www.groschopp.example/contact');
    expect(inspect.json().hasConfirmedChannel).toBe(false);

    // 一键确认 = 同址同型再登记：原位升格为人工确认，渠道总数不变、行 id 不变
    const before = await repository.listCustomerChannels(principal, customer.id);
    const confirmed = await uiAction(app, user.token, 'register-channel', {
      customerId: customer.id,
      type: 'EMAIL',
      value: 'info@groschopp.example',
      confirmOwnership: true,
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json().data.channel.id).toBe(discovered.id);
    expect(confirmed.json().data.channel.verificationStatus).toBe('OPERATOR_CONFIRMED');
    const after = await repository.listCustomerChannels(principal, customer.id);
    expect(after.filter((row) => row.type === 'EMAIL' && row.address === 'info@groschopp.example').length).toBe(1);
    expect(after.length).toBe(before.length);

    // 双门槛之渠道门即时通行
    const reinspect = await app.inject({ url: `/api/v1/customers/${customer.id}/verification`, headers });
    expect(reinspect.json().hasConfirmedChannel).toBe(true);
    // info@groschopp.example 原位升格后不再出现在未验证清单——
    // 残余候选只许是联系人附着邮箱虚拟候选（桥语义：Faisal 的在册邮箱尚未成渠，
    // 上浮待确认是设计意图而非噪声——b64a67a 前桥时代的「length=0」预期已随桥落地失效）。
    const remaining = reinspect.json().unverifiedChannels as Array<{ id: string; address: string }>;
    expect(remaining.some((row) => row.address === 'info@groschopp.example')).toBe(false);
    for (const row of remaining) expect(row.id.startsWith('contact-email:')).toBe(true);
    await app.close();
  });

  it('memory-add 校验来源消息、中文七类与乐观版本', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const customer = (await repository.listCustomers(principal, seeded.company.id))[0]!;
    const conversation = await repository.getCustomerConversation(principal, customer.id);
    const message = conversation ? (await repository.listConversationMessages(principal, conversation.id))[0] : null;
    expect(message).toBeTruthy();
    const added = await uiAction(app, user.token, 'memory-add', {
      customerId: customer.id,
      kind: '需求',
      key: 'memory-ui-1',
      content: '客户需要型号级型式试验报告索引。',
      sourceMessageId: message!.id,
      expectedVersion: 0,
    });
    expect(added.statusCode).toBe(200);
    expect(added.json().data.entries.some((entry: { key: string }) => entry.key === 'memory-ui-1')).toBe(true);
    const withoutVersion = await uiAction(app, user.token, 'memory-add', {
      customerId: customer.id,
      kind: '我方承诺',
      key: 'memory-ui-no-version',
      content: '我方承诺只发送匹配型号的资料索引。',
    });
    expect(withoutVersion.statusCode).toBe(200);
    const stale = await uiAction(app, user.token, 'memory-add', {
      customerId: customer.id,
      kind: '待确认',
      key: 'memory-ui-2',
      content: '等待确认项目时间。',
      sourceMessageId: message!.id,
      expectedVersion: 0,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('MEMORY_CHANGED');
    const missingSource = await uiAction(app, user.token, 'memory-add', {
      customerId: customer.id,
      kind: '异议',
      content: '客户担心交期。',
      sourceMessageId: randomUUID(),
      expectedVersion: 1,
    });
    expect(missingSource.statusCode).toBe(404);
    const audits = await repository.listAudit(principal, 30);
    expect(audits.some((row) => row.action === 'CUSTOMER_MEMORY_ADDED')).toBe(true);
    await app.close();
  });
});

describe('确定性 ui-actions · 市场、复盘、商机、内容与集成', () => {
  it('decide-review-action 支持 APPLIED/REJECTED、记录 comment，REVIEWER 可执行', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const review = await repository.getLatestReviewSnapshot(principal, seeded.company.id);
    const action = (await repository.listReviewActions(principal, review!.id))[0]!;
    const reviewerToken = app.jwt.sign({
      tenantId: principal.tenantId,
      userId: randomUUID(),
      email: 'reviewer@example.com',
      role: 'REVIEWER',
    });
    const response = await uiAction(app, reviewerToken, 'decide-review-action', {
      actionId: action.id,
      decision: 'APPLIED',
      comment: '本周先落实前两项。',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.action.status).toBe('APPLIED');
    const repeat = await uiAction(app, user.token, 'decide-review-action', { actionId: action.id, decision: 'REJECTED' });
    expect(repeat.statusCode).toBe(409);
    const audits = await repository.listAudit(principal, 30);
    const audit = audits.find((row) => row.action === 'REVIEW_ACTION_DECIDED');
    expect((audit?.after as { comment?: string }).comment).toBe('本周先落实前两项。');
    await app.close();
  });

  it('upsert-buyer-review 强制执行 REASON_REQUIRED 四枚举并支持 ACTIVE 恢复', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const job = (await repository.listCompanyDiscoveryJobs(principal, seeded.company.id))[0]!;
    const lead = (await repository.listDiscoveryLeads(principal, job.id))[0]!;
    const missingReason = await uiAction(app, user.token, 'upsert-buyer-review', { jobId: job.id, leadId: lead.id, status: 'DEFERRED' });
    expect(missingReason.statusCode).toBe(422);
    expect(missingReason.json().error.code).toBe('REASON_REQUIRED');
    const deferred = await uiAction(app, user.token, 'upsert-buyer-review', {
      jobId: job.id,
      leadId: lead.id,
      status: 'DEFERRED',
      reason: '主体待核实',
    });
    expect(deferred.statusCode).toBe(200);
    expect(deferred.json().data.record.data.state).toBe('DEFERRED');
    const active = await uiAction(app, user.token, 'upsert-buyer-review', { jobId: job.id, leadId: lead.id, status: 'ACTIVE' });
    expect(active.statusCode).toBe(200);
    expect(active.json().data.record.data.state).toBe('OPEN');
    expect(active.json().data.record.data.status).toBe('ACTIVE');
    const openAlias = await uiAction(app, user.token, 'upsert-buyer-review', { jobId: job.id, leadId: lead.id, status: 'OPEN' });
    expect(openAlias.statusCode).toBe(200);
    expect(openAlias.json().data.record.data.state).toBe('OPEN');
    const audits = await repository.listAudit(principal, 30);
    expect(audits.some((row) => row.action === 'BUYER_REVIEW_UPDATED')).toBe(true);
    await app.close();
  });

  it('set-target-market-status 按记录更新 ACTIVE/PAUSED', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const record = await repository.updateWorkspaceRecord(principal, seeded.company.id, 'TARGET_MARKET', 'market-key-1', {
      countryCode: 'ID',
      state: 'ACTIVE',
    });
    const paused = await uiAction(app, user.token, 'set-target-market-status', { targetMarketId: record.id, status: 'PAUSED' });
    expect(paused.statusCode).toBe(200);
    expect(paused.json().data.target.state).toBe('PAUSED');
    const missing = await uiAction(app, user.token, 'set-target-market-status', { targetMarketId: randomUUID(), status: 'ACTIVE' });
    expect(missing.statusCode).toBe(404);
    const audits = await repository.listAudit(principal, 20);
    expect(audits.some((row) => row.action === 'TARGET_MARKET_STATUS_UPDATED')).toBe(true);
    await app.close();
  });

  it('update-opportunity 走 validateStage/WON/LOST 门槛，decide-opportunity-task 幂等拒绝重复处理', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const opportunity = (await repository.listOpportunities(principal, seeded.company.id)).find(
      (item) => item.stage === 'NEED_CLARIFICATION',
    )!;
    const skipped = await uiAction(app, user.token, 'update-opportunity', {
      opportunityId: opportunity.id,
      stage: 'SOLUTION_COORDINATION',
    });
    expect(skipped.statusCode).toBe(409);
    expect(skipped.json().error.code).toBe('STAGE_SKIP_NOT_ALLOWED');
    const lostWithoutReason = await uiAction(app, user.token, 'update-opportunity', { opportunityId: opportunity.id, status: 'LOST' });
    expect(lostWithoutReason.statusCode).toBe(400);
    expect(lostWithoutReason.json().error.code).toBe('LOST_REASON_REQUIRED');
    const updated = await uiAction(app, user.token, 'update-opportunity', {
      opportunityId: opportunity.id,
      stage: 'TECHNICAL_VALIDATION',
      demandSummary: '客户已说明线路环境与资料诉求',
      customerNextStep: '客户提供污染等级和数量',
      sellerNextStep: '完成型号技术核验',
      nextStepAt: '2026-02-10T09:00:00.000Z',
      technicalFitVerified: true,
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data.opportunity.stage).toBe('TECHNICAL_VALIDATION');
    expect(updated.json().data.opportunity.technicalFitVerified).toBe(true);
    expect(updated.json().data.opportunity.demandSummary).toBe('客户已说明线路环境与资料诉求');

    const task = (await repository.listOpportunityTasks(principal, opportunity.id)).find((item) => item.status === 'TODO')!;
    const reviewerToken = app.jwt.sign({
      tenantId: principal.tenantId,
      userId: randomUUID(),
      email: 'reviewer@example.com',
      role: 'REVIEWER',
    });
    expect((await uiAction(app, reviewerToken, 'decide-opportunity-task', { taskId: task.id, decision: 'DONE' })).statusCode).toBe(403);
    const decided = await uiAction(app, user.token, 'decide-opportunity-task', {
      taskId: task.id,
      decision: 'DONE',
      result: '技术核验完成',
    });
    expect(decided.statusCode).toBe(200);
    expect(decided.json().data.task.result).toBe('技术核验完成');
    const repeat = await uiAction(app, user.token, 'decide-opportunity-task', { taskId: task.id, decision: 'CANCELLED' });
    expect(repeat.statusCode).toBe(409);
    const audits = await repository.listAudit(principal, 30);
    expect(audits.some((row) => row.action === 'OPPORTUNITY_UPDATED')).toBe(true);
    expect(audits.some((row) => row.action === 'OPPORTUNITY_TASK_DECIDED')).toBe(true);
    await app.close();
  });

  it('transition-content 完成 DRAFT→REVIEWED→EXPORTED，export 仅操作角色可用', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const project = await repository.createContentProject(principal, {
      companyId: seeded.company.id,
      format: 'ARTICLE',
      platform: 'LINKEDIN',
      audience: '输电 EPC',
      targetLanguage: 'English',
      assetIds: [],
      parentProjectId: null,
      chineseTitle: '型号资料索引',
      chineseBody: '正文',
      localizedTitle: 'Technical index',
      localizedBody: 'Body',
      visualBrief: '',
      storyboard: [],
      callToAction: '联系',
      evidenceClaimIds: [],
      warnings: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
    });
    const reviewed = await uiAction(app, user.token, 'transition-content', { projectId: project.id, action: 'review' });
    expect(reviewed.statusCode).toBe(200);
    expect(reviewed.json().data.project.status).toBe('REVIEWED');
    const reviewerToken = app.jwt.sign({
      tenantId: principal.tenantId,
      userId: randomUUID(),
      email: 'reviewer@example.com',
      role: 'REVIEWER',
    });
    const reviewerExport = await uiAction(app, reviewerToken, 'transition-content', { projectId: project.id, action: 'export' });
    expect(reviewerExport.statusCode).toBe(403);
    const exported = await uiAction(app, user.token, 'transition-content', { projectId: project.id, action: 'export' });
    expect(exported.statusCode).toBe(200);
    expect(exported.json().data.project.status).toBe('EXPORTED');
    const repeat = await uiAction(app, user.token, 'transition-content', { projectId: project.id, action: 'export' });
    expect(repeat.statusCode).toBe(409);
    const audits = await repository.listAudit(principal, 30);
    expect(audits.some((row) => row.action === 'CONTENT_REVIEWED')).toBe(true);
    expect(audits.some((row) => row.action === 'CONTENT_EXPORTED')).toBe(true);
    await app.close();
  });

  it('register-integration 按 provider 字段白名单与资产门槛登记，且仅 OWNER/ADMIN', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const operatorToken = app.jwt.sign({
      tenantId: principal.tenantId,
      userId: randomUUID(),
      email: 'operator@example.com',
      role: 'OPERATOR',
    });
    const forbidden = await uiAction(app, operatorToken, 'register-integration', {
      provider: 'whatsapp',
      fields: { prepared: true, accountId: '12345' },
      companyId: seeded.company.id,
    });
    expect(forbidden.statusCode).toBe(403);
    const assetRequired = await uiAction(app, user.token, 'register-integration', {
      provider: 'whatsapp',
      fields: { prepared: true },
      companyId: seeded.company.id,
    });
    expect(assetRequired.statusCode).toBe(422);
    expect(assetRequired.json().error.code).toBe('ASSET_REQUIRED');
    const wrongField = await uiAction(app, user.token, 'register-integration', {
      provider: 'whatsapp',
      fields: { prepared: false, coverage: ['BR'] },
      companyId: seeded.company.id,
    });
    expect(wrongField.statusCode).toBe(422);
    expect(wrongField.json().error.code).toBe('PROVIDER_FIELD');
    const registered = await uiAction(app, user.token, 'register-integration', {
      provider: 'whatsapp',
      fields: { prepared: true, accountId: '12345', resourceId: '67890' },
      companyId: seeded.company.id,
    });
    expect(registered.statusCode).toBe(200);
    expect(registered.json().data.configuration.accountId).toBe('12345');
    expect(registered.json().data.configuration.prepared).toBe(true);
    const audits = await repository.listAudit(principal, 30);
    expect(audits.some((row) => row.action === 'INTEGRATION_REGISTERED')).toBe(true);
    await app.close();
  });

  it('complete-task 对客户核验任务开放 REVIEWER（对齐旧 customer-tasks decision 角色矩阵）', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const job = (await repository.listCompanyDiscoveryJobs(principal, seeded.company.id))[0]!;
    const leads = await repository.listDiscoveryLeads(principal, job.id);
    const existing = await repository.listCustomers(principal, seeded.company.id);
    const lead = leads.find((item) => !existing.some((customer) => customer.sourceLeadId === item.id))!;
    const customer = (await repository.collectLeads(principal, seeded.company.id, [lead.id], null)).customers[0]!;
    const task = (await repository.listCustomerTasks(principal, customer.id)).find((item) => item.type === 'COMPANY_REVIEW')!;
    const reviewerToken = app.jwt.sign({
      tenantId: principal.tenantId,
      userId: randomUUID(),
      email: 'reviewer@example.com',
      role: 'REVIEWER',
    });
    // bug6 回归：reviewerAllowedActions 里的死键 decide-customer-task 已对齐为真实动作 complete-task
    const decided = await uiAction(app, reviewerToken, 'complete-task', { taskId: task.id, label: task.title });
    expect(decided.statusCode, decided.body).toBe(200);
    expect((await repository.getCustomerTask(principal, task.id))?.status).toBe('DONE');
    // 写操作（非复核类）对 REVIEWER 仍然拒绝
    const customer2 = (await repository.listCustomers(principal, seeded.company.id))[0]!;
    const writeBlocked = await uiAction(app, reviewerToken, 'update-customer', {
      customerId: customer2.id,
      patch: { nextAction: '越权写入' },
    });
    expect(writeBlocked.statusCode).toBe(403);
    await app.close();
  });

  it('import-leads 拦截已 DEFERRED 候选（Memory 层 regression，PG 侧见 pg-routes-regression）', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const job = (await repository.listCompanyDiscoveryJobs(principal, seeded.company.id))[0]!;
    const leads = await repository.listDiscoveryLeads(principal, job.id);
    const existing = await repository.listCustomers(principal, seeded.company.id);
    const fresh = leads.filter((item) => !existing.some((customer) => customer.sourceLeadId === item.id));
    const [deferredLead, openLead] = fresh;
    const defer = await uiAction(app, user.token, 'upsert-buyer-review', {
      jobId: job.id,
      leadId: deferredLead!.id,
      status: 'DEFERRED',
      reason: '产品不匹配',
    });
    expect(defer.statusCode).toBe(200);
    const blocked = await uiAction(app, user.token, 'import-leads', { companyId: seeded.company.id, leadIds: [deferredLead!.id] });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('BUYER_DEFERRED');
    expect((await repository.listCustomers(principal, seeded.company.id)).some((c) => c.sourceLeadId === deferredLead!.id)).toBe(false);
    if (openLead) {
      const imported = await uiAction(app, user.token, 'import-leads', { companyId: seeded.company.id, leadIds: [openLead.id] });
      expect(imported.statusCode).toBe(200);
    }
    await app.close();
  });
  it('同一客户连续操作时详情卡链式替换而非重复堆叠', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const customer = (await repository.listCustomers(principal, seeded.company.id))[0]!;
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: seeded.company.id, title: '客户详情链式替换' },
    });
    const threadId = created.json().thread.id as string;

    const first = await uiAction(
      app,
      user.token,
      'memory-add',
      { customerId: customer.id, kind: '需求', key: 'chain-memory-1', content: '第一条记忆。' },
      { threadId },
    );
    expect(first.statusCode).toBe(200);
    const second = await uiAction(
      app,
      user.token,
      'memory-add',
      { customerId: customer.id, kind: '需求', key: 'chain-memory-2', content: '第二条记忆。' },
      { threadId },
    );
    expect(second.statusCode).toBe(200);

    const panels = (await app.runtime.listEvents(threadId)).flatMap((event) => {
      const block = event.type === 'ui_block' ? (event.payload['block'] as { id?: string; component?: string } | undefined) : undefined;
      return block?.component === 'CustomerDetailPanel'
        ? [{ blockId: block.id!, replaceBlockId: event.payload['replaceBlockId'] as string | undefined }]
        : [];
    });
    expect(panels.length).toBe(2);
    // 首次没有前卡可替换，追加在流尾；第二次必须链式替换首张，归并后全线程始终只有一张活卡。
    expect(panels[0]!.replaceBlockId).toBeUndefined();
    expect(panels[1]!.replaceBlockId).toBe(panels[0]!.blockId);
    await app.close();
  });
});

describe('ui-actions 块身份稳定性（防抖动基石）', () => {
  it('approve-claim 替换块的 id 必须复用原 blockId（前端 key 稳定才不重挂载）', async () => {
    const { app, repository, user, principal, seeded } = await seededFixture();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: seeded.company.id, title: '块身份测试' },
    });
    const threadId = created.json().thread.id as string;
    // 种子画像里的待确认事实
    const profile = await repository.getLatestProfile(principal, seeded.company.id);
    expect(profile).toBeTruthy();
    const claims = await repository.listClaims(principal, profile!.id);
    // 种子事实已全批准——本测试语义在块身份而非前态，任取一条复核决议照常执行
    const pending = claims[0];
    expect(pending).toBeTruthy();

    const res = await uiAction(app, user.token, 'approve-claim', { claimId: pending!.id }, { threadId, blockId: 'review-block-stable-id' });
    expect(res.statusCode, res.body).toBe(200);
    // 响应块 id 必须等于原 blockId——否则前端 key 变化导致整卡重挂载、折叠态灭失、滚动锚定失效
    expect(res.json().block?.id).toBe('review-block-stable-id');
    // 持久化到线程时间线的 ui_block 事件同样必须复用原 id（回放一致性）
    const events = await app.runtime.listEvents(threadId);
    const uiEvents = events.filter((event) => event.type === 'ui_block');
    expect(uiEvents.length).toBeGreaterThan(0);
    const replacement = uiEvents.find((event) => event.payload['replaceBlockId'] === 'review-block-stable-id');
    expect(replacement).toBeTruthy();
    expect((replacement!.payload['block'] as { id: string }).id).toBe('review-block-stable-id');
  });
});
