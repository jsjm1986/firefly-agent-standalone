/** review_generate 工作流测试：全链路产出快照+actions、指纹幂等重放、approved-claims 门槛。 */
import { describe, expect, it } from 'vitest';
import { createWorkflowFixture, runWorkflow, seedCompanyWithProfile, type WorkflowFixture } from './helpers/workflows.js';
import type { Customer } from '../src/db/types.js';

const PERIOD = { periodStart: '2020-01-01T00:00:00.000Z', periodEnd: '2100-01-01T00:00:00.000Z' };
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

async function seedOperatingData(fixture: WorkflowFixture, companyId: string) {
  const { repository, principal } = fixture;
  const market = await repository.createMarketAnalysis(principal, {
    companyId,
    profileVersionId: (await repository.getLatestProfile(principal, companyId))!.id,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    scope: {},
    analysis: {},
    evidence: [],
  } as never);
  const leadInput = (name: string, domain: string, index: number) => ({
    legalName: name,
    domain,
    countryCode: 'ES',
    buyerType: '输电EPC',
    fitScore: 90 - index,
    intentScore: 80 - index,
    reachabilityScore: 70 - index,
    dedupeKey: `ES:${domain}`,
    profile: {},
    evidence: [],
    contacts: [],
  });
  const { leads } = await repository.createDiscoveryJob(principal, {
    companyId,
    marketAnalysisId: market.analysis.id,
    mode: 'ICP',
    criteria: {},
    targetCount: 2,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    leads: [leadInput('Alpha Grid', 'alpha-grid.example', 0), leadInput('Beta Lines', 'beta-lines.example', 1)],
  } as never);
  const collected = await repository.collectLeads(
    principal,
    companyId,
    leads.map((lead) => lead.id),
    null,
  );
  const [customerA, customerB] = collected.customers as [Customer, Customer];

  // 两家客户均执行首次触达（DRAFT→REVIEWED→COPIED→EXECUTED）。
  const executeDraft = async (customer: Customer) => {
    const channel = await repository.createCustomerChannel(principal, {
      companyId,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: `info@${customer.domain ?? 'example.com'}`,
      displayName: '测试联系人',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    } as never);
    const draft = await repository.createOutreachDraft(principal, {
      companyId,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      targetLanguage: 'English',
      subject: '测试主题',
      chineseText: '测试中文稿',
      localizedText: 'test localized',
      rationale: [],
      warnings: [],
      evidenceClaimIds: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      parentDraftId: null,
    } as never);
    await repository.transitionOutreachDraft(principal, draft.id, 'DRAFT', 'REVIEWED');
    await repository.transitionOutreachDraft(principal, draft.id, 'REVIEWED', 'COPIED');
    return repository.transitionOutreachDraft(principal, draft.id, 'COPIED', 'EXECUTED');
  };
  await executeDraft(customerA);
  await executeDraft(customerB);

  // 客户 A 有一通会话：我方外发后客户真实回复。
  const conversation = await repository.ensureConversation(principal, companyId, customerA.id);
  const channelA = (await repository.listCustomerChannels(principal, customerA.id))[0]!;
  await repository.createConversationMessage(principal, {
    companyId,
    conversationId: conversation.id,
    customerId: customerA.id,
    channelId: channelA.id,
    channelType: 'EMAIL',
    direction: 'INBOUND',
    origin: 'MANUAL_IMPORT',
    originalText: 'Please share type-test reports.',
    chineseText: '请提供型式试验报告。',
    externalReference: null,
    occurredAt: later(1),
  } as never);

  // 客户 B 有开放跟进计划；客户 A 建立一个商机。
  await repository.replaceOpenFollowUpPlan(principal, {
    companyId,
    customerId: customerB.id,
    conversationId: (await repository.ensureConversation(principal, companyId, customerB.id)).id,
    ownerUserId: principal.userId,
    priority: 'MEDIUM',
    reason: 'WAITING_TIMEOUT',
    dueAt: later(24),
    suggestedChannelId: null,
    suggestedChannelType: null,
    communicationSummary: '',
    enterpriseSignalSummary: '',
    enterpriseSignalObservedAt: null,
    missingInformation: [],
    riskAssessment: '',
    recommendedAction: '',
    messageGoal: '',
    rationale: [],
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
  } as never);
  await repository.createOpportunity(principal, {
    companyId,
    customerId: customerA.id,
    conversationId: conversation.id,
    title: '测试商机',
    ownerUserId: principal.userId,
    demandSummary: '需求摘要',
    customerNextStep: '客户下一步',
    sellerNextStep: '我方下一步',
    nextStepAt: later(72),
    demandConfirmed: true,
    customerWillingNextStep: true,
    quantityOrTimelineConfirmed: false,
    technicalFitVerified: false,
    decisionChain: [],
    missingConditions: [],
    riskSummary: '',
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
  } as never);
  return { customerA, customerB };
}

describe('review_generate 工作流', () => {
  it('全流程产出复盘快照与改进动作，指标与旧系统口径一致', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    await seedOperatingData(fixture, company.id);

    const run = await runWorkflow(fixture, 'review_generate', { companyId: company.id, ...PERIOD });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'check-approved-claims', 'consume-quota', 'call-model', 'validate', 'persist']);

    const output = run.output as {
      review: {
        id: string;
        metrics: Record<string, unknown>;
        stageLosses: Array<{ stage: string; count: number; explanation: string }>;
        limitations: string[];
        modelProvider: string;
        executiveConclusion: string;
      };
      actions: Array<{ status: string; area: string }>;
      replayed: boolean;
    };
    expect(output.replayed).toBe(false);
    // 指标口径：2 条线索采集 2 家、2 家执行触达、1 家回复、1 个商机、1 家在跟进。
    expect(output.review.metrics['discovered']).toBe(2);
    expect(output.review.metrics['collected']).toBe(2);
    expect(output.review.metrics['discoveryCollected']).toBe(2);
    expect(output.review.metrics['outreachExecuted']).toBe(2);
    expect(output.review.metrics['customersReplied']).toBe(1);
    expect(output.review.metrics['opportunitiesCreated']).toBe(1);
    expect(output.review.metrics['customersInFollowUp']).toBe(1);
    expect(output.review.metrics['unavailableMetrics']).toEqual(['邮件送达率', '邮件打开率', '社媒已读率', '成交金额']);
    // 阶段损失全部带解释（模型命中或兜底文案）。
    expect(output.review.stageLosses.length).toBe(5);
    for (const loss of output.review.stageLosses) expect(loss.explanation.length).toBeGreaterThan(0);
    // 限制说明 = 装配口径 + 模型限制合并。
    expect(output.review.limitations.some((x) => x.includes('回复率按期内已外发客户去重'))).toBe(true);
    expect(output.review.limitations.some((x) => x.includes('当前模拟模型只用于验证复盘流程'))).toBe(true);
    // 模型溯源来自顶层 provider/model/mode（modelMeta 修复验证）。
    expect(output.review.modelProvider).toBe('firefly');
    expect(output.review.executiveConclusion.length).toBeGreaterThan(0);
    // 改进动作落库为 PROPOSED。
    expect(output.actions.length).toBeGreaterThanOrEqual(3);
    expect(output.actions.every((action) => action.status === 'PROPOSED')).toBe(true);
    expect(output.actions.some((action) => action.area === 'ACQUISITION')).toBe(true);
    // 审计写入且 requestId 为步骤幂等键。
    const audits = await fixture.repository.listAudit(fixture.principal, 20);
    const audit = audits.find((row) => row.action === 'WORKFLOW_REVIEW_GENERATE');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(output.review.id);
    expect(String(audit?.requestId)).toContain(':persist:');
  });

  it('同公司同周期同指纹重放返回已有快照，不重复落库', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    await seedOperatingData(fixture, company.id);

    const first = await runWorkflow(fixture, 'review_generate', { companyId: company.id, ...PERIOD });
    expect(first.status).toBe('completed');
    const firstOutput = first.output as { review: { id: string }; replayed: boolean };
    expect(firstOutput.replayed).toBe(false);

    const second = await runWorkflow(fixture, 'review_generate', { companyId: company.id, ...PERIOD });
    expect(second.status).toBe('completed');
    const secondOutput = second.output as { review: { id: string }; actions: unknown[]; replayed: boolean };
    expect(secondOutput.replayed).toBe(true);
    expect(secondOutput.review.id).toBe(firstOutput.review.id);
    expect(secondOutput.actions.length).toBeGreaterThan(0);
    // 审计只有一次创建记录（重放不写新审计）。
    const audits = await fixture.repository.listAudit(fixture.principal, 50);
    expect(audits.filter((row) => row.action === 'WORKFLOW_REVIEW_GENERATE').length).toBe(1);
  });

  it('经营数据变化后指纹变化，生成新快照', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const { customerB } = await seedOperatingData(fixture, company.id);

    const first = await runWorkflow(fixture, 'review_generate', { companyId: company.id, ...PERIOD });
    const firstId = (first.output as { review: { id: string } }).review.id;

    // 新增一条客户 B 的入站回复 → 指标变化 → 指纹变化。
    const conversation = await repository_getConversation(fixture, customerB.id);
    const channelB = (await fixture.repository.listCustomerChannels(fixture.principal, customerB.id))[0]!;
    await fixture.repository.createConversationMessage(fixture.principal, {
      companyId: company.id,
      conversationId: conversation.id,
      customerId: customerB.id,
      channelId: channelB.id,
      channelType: 'EMAIL',
      direction: 'INBOUND',
      origin: 'MANUAL_IMPORT',
      originalText: 'We are interested.',
      chineseText: '我们有兴趣。',
      externalReference: null,
      occurredAt: later(2),
    } as never);

    const second = await runWorkflow(fixture, 'review_generate', { companyId: company.id, ...PERIOD });
    const secondOutput = second.output as { review: { id: string; metrics: Record<string, unknown> }; replayed: boolean };
    expect(secondOutput.replayed).toBe(false);
    expect(secondOutput.review.id).not.toBe(firstId);
    expect(secondOutput.review.metrics['customersReplied']).toBe(2);
  });

  it('无已批准事实主张时触发门槛失败', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture, { approveClaims: false });
    const run = await runWorkflow(fixture, 'review_generate', { companyId: company.id, ...PERIOD });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('至少需要一条已批准的企业事实主张');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('结束时间早于开始时间以中文校验错误失败', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'review_generate', {
      companyId: company.id,
      periodStart: '2024-02-01T00:00:00.000Z',
      periodEnd: '2024-01-01T00:00:00.000Z',
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('结束时间必须晚于开始时间');
  });
});

async function repository_getConversation(fixture: WorkflowFixture, customerId: string) {
  const conversation = await fixture.repository.getCustomerConversation(fixture.principal, customerId);
  if (!conversation) throw new Error('测试会话不存在');
  return conversation;
}
