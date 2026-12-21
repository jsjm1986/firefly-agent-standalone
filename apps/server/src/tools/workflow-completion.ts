/**
 * 工作流完成后的业务 UI 投影。
 *
 * write 工具只负责启动 durable workflow 并立即渲染 WorkflowProgress；本绑定器订阅
 * WorkflowRunner 的终态事件，把初始进度块就地替换为终态进度，并向同一线程追加
 * 对应的业务结果组件。实现只依赖 apps/server 内装配，不侵入 harness/durable 包。
 */
import { createHash } from 'node:crypto';
import { workflowLabel } from '../workflows/workflow-labels.js';
import { validateUiBlock, type AgentEvent, type Principal, type UiBlock } from '@firefly/shared';
import type { HarnessStore } from '@firefly/harness';
import type {
  Claim,
  Customer,
  FollowUpPlan,
  LeadCompany,
  MarketAnalysis,
  MarketEvidence,
  Opportunity,
  OutreachDraft,
  ProfileVersion,
  ReplyDraft,
  Repository,
} from '../db/types.js';
import {
  resumableResearchWorkflows,
  type WorkflowProgressEvent,
  type WorkflowRunSnapshot,
  type WorkflowRunner,
} from '../workflows/runner.js';
import { MATERIALS_WORKFLOW } from '../workflows/source-intake.js';
import { CLARIFICATION_WORKFLOW, PROFILE_REMINDER_WORKFLOW } from '../workflows/profile-clarification.js';
import type { MatchedBuyerBatch } from '../workflows/buyer-matching.js';
import { reportCountries, scopeText } from '../workflows/market-selection.js';
import { normalizedFactText } from '../db/profile-facts.js';
import { OUTREACH_BATCH_WORKFLOW, type OutreachBatchResult } from '../workflows/outreach-batch.js';
import {
  claimReviewListBlock,
  countryZh,
  companyProfileSummaryBlock,
  contentProjectCardBlocks,
  emptyNotice,
  followUpListBlock,
  leadTableBlock,
  procurementNoticeBlock,
  buyerScopeReviewBlock,
  procurementCoverageBlock,
  marketAnalysisBlocks,
  opportunityAssessmentBlock,
  opportunityChecklistBlock,
  outreachDraftEditorBlocks,
  opportunityDetailBlocks,
  reviewReportBlocks,
  successNotice,
  targetMarketSelectorBlock,
  uiBlock,
} from './ui-blocks.js';

const rec = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const compact = (obj: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
type Binding = { threadId: string; progressBlockId?: string };
type OutcomeListener = (args: { snapshot: WorkflowRunSnapshot; sourceThreadId: string; workflowLabel: string }) => Promise<void>;
type Deps = { repository: Repository; workflowRunner: WorkflowRunner; harnessStore: HarnessStore; onOutcome?: OutcomeListener };

function terminalProgressBlock(snapshot: WorkflowRunSnapshot): UiBlock {
  const ok = snapshot.status === 'completed';
  const waiting = rec(snapshot.output)['status'] === 'needs_input';
  return uiBlock(
    'WorkflowProgress',
    compact({
      workflow: snapshot.workflow,
      runId: snapshot.runId,
      status: snapshot.status,
      completedSteps: snapshot.completedSteps,
      detail: waiting
        ? '已保存业务进度，待补充资料或确认后可继续'
        : ok
          ? `工作流「${workflowLabel(snapshot.workflow)}」已完成`
          : `工作流「${workflowLabel(snapshot.workflow)}」失败：${snapshot.error ?? '未知原因'}`,
    }),
    '更新工作流终态进度',
  );
}

export function pendingBuyerMatchBlocks(taskId: string, task: Record<string, unknown>): UiBlock[] {
  const research = [
    'TARGET_MARKET_REQUIRED',
    'TARGET_MARKET_NOT_FOUND',
    'TARGET_CHANGED',
    'MARKET_ANALYSIS_STALE',
    'MARKET_SOURCE_REQUIRED',
    'TARGET_RESEARCH_REQUIRED',
  ].includes(String(task['code']));
  const payload = { taskId, attemptId: task['attemptId'] };
  return [
    emptyNotice(
      [countryZh(task['countryCode']), task['product'], '买家匹配待继续'].filter(Boolean).join(' · '),
      typeof task['message'] === 'string' ? task['message'] : '先补齐依据并确认目标市场，再继续此任务。',
    ),
    uiBlock(
      'ActionBar',
      {
        actions: [
          { action: 'resume-buyer-matching', label: '检查并继续匹配', style: 'primary', payload },
          ...(research ? [{ action: 'research-buyer-market', label: '准备该市场的报告', payload }] : []),
        ],
      },
      '继续已保存的买家匹配',
    ),
  ];
}

export function outreachBatchBlocks(result: OutreachBatchResult): UiBlock[] {
  const { items, skipped, summary } = result;
  return [
    uiBlock(
      'Notice',
      {
        level: skipped.length ? 'warning' : 'success',
        title: '批量触达草稿已准备',
        content: `已生成 ${summary.generated} 份待复核草稿，${summary.skipped} 家跳过。`,
      },
      '查看批量拟稿结果',
    ),
    ...(skipped.length
      ? [
          uiBlock(
            'DataTable',
            {
              title: '本批未拟稿的客户',
              columns: [
                { key: 'legalName', title: '客户' },
                { key: 'reason', title: '原因' },
              ],
              rows: skipped.map(({ legalName, reason }) => ({ legalName, reason })),
            },
            '查看跳过原因',
          ),
        ]
      : []),
    ...items.flatMap(({ customer, draft }) => outreachDraftEditorBlocks(draft, customer.legalName, '首次触达')),
  ];
}

function failureBlock(workflow: string, message: string, retryRunId?: string): UiBlock {
  return uiBlock(
    'ErrorRecoveryCard',
    {
      title: `${workflowLabel(workflow)}未完成`,
      message,
      code: 'WORKFLOW_FAILED',
      retryable: Boolean(retryRunId),
      ...(retryRunId ? { retryAction: 'retry-workflow', retryPayload: { runId: retryRunId } } : {}),
    },
    '说明工作流失败原因',
    retryRunId ? `workflow-failure-${retryRunId}` : undefined,
  );
}

function actorOf(snapshot: WorkflowRunSnapshot): Principal | null {
  const input = rec(snapshot.input);
  if (typeof input['userId'] !== 'string') return null;
  return { tenantId: snapshot.tenantId, userId: input['userId'], email: 'workflow@firefly.local', role: 'OWNER' };
}

/** 按工作流输出形状投影业务结果块。输出不可识别时降级为中文说明，不抛错。 */
export async function buildWorkflowOutcomeBlocks(repository: Repository, snapshot: WorkflowRunSnapshot): Promise<UiBlock[]> {
  const principal = actorOf(snapshot);
  const input = rec(snapshot.input);
  const output = rec(snapshot.output);
  const companyId = typeof input['companyId'] === 'string' ? input['companyId'] : '';
  if (!principal || !companyId) return [emptyNotice('任务已完成', '工作流已完成，但输出缺少工作区上下文，无法生成结构化结果。')];

  switch (snapshot.workflow) {
    case PROFILE_REMINDER_WORKFLOW:
      return output['remind'] && typeof output['runId'] === 'string'
        ? [
            emptyNotice('画像补资料已到期', String(output['question'] ?? '请检查之前延期的资料')),
            uiBlock('ProfileClarification', { runId: output['runId'] }, '继续延期的画像问题'),
          ]
        : [];
    case 'profile_analysis': {
      const profile = rec(output['profile']) as unknown as ProfileVersion;
      const claims = Array.isArray(output['claims']) ? (output['claims'] as Claim[]) : [];
      const [company, sources] = await Promise.all([
        repository.getCompany(principal, companyId),
        repository.listSources(principal, companyId),
      ]);
      const blocks = [companyProfileSummaryBlock(profile, company)];
      // 批次 C 差异标注前端可见化（方案 5.2「明确标注变化」）：重复摄入时用户先看懂「这次变了什么」——
      // 新增与继承分别计数；继承即已复核结果不重审，全部新增（首次摄入）时不赘述。
      const diff = rec(output['diff']);
      const added = typeof diff?.['added'] === 'number' ? (diff['added'] as number) : null;
      const inherited = typeof diff?.['inherited'] === 'number' ? (diff['inherited'] as number) : null;
      if (inherited !== null && inherited > 0) {
        blocks.push(
          uiBlock(
            'Notice',
            {
              level: 'info',
              title: '本次摄入变化',
              content: `新增 ${added ?? 0} 条事实；${inherited} 条沿用已复核结论，无需重复审批。`,
            },
            '摄入差异摘要',
          ),
        );
      }
      const claimsBlock = await claimReviewListBlock(repository, principal, companyId, claims, sources);
      if (claimsBlock) blocks.push(claimsBlock);
      if (typeof output['clarificationRunId'] === 'string') {
        blocks.push(uiBlock('ProfileClarification', { runId: output['clarificationRunId'] }, '在当前对话补充缺失的企业事实'));
      }
      return blocks;
    }
    case 'market_research': {
      const analysis = rec(output['analysis']) as unknown as MarketAnalysis;
      const targetRecords = await repository.listWorkspaceRecords(principal, companyId, 'TARGET_MARKET');
      const blocks = marketAnalysisBlocks(analysis, (Array.isArray(output['evidence']) ? output['evidence'] : []) as MarketEvidence[]);
      const selector = targetMarketSelectorBlock(analysis, [], targetRecords);
      if (selector) blocks.push(selector);
      return blocks;
    }
    case 'buyer_enrichment':
    case 'buyer_development':
    case 'buyer_discovery': {
      if (output['status'] === 'needs_input' && typeof output['taskId'] === 'string') {
        const blocks = pendingBuyerMatchBlocks(output['taskId'], output);
        if (['TARGET_MARKET_REQUIRED', 'TARGET_MARKET_AMBIGUOUS'].includes(String(output['code']))) {
          const country = String(output['countryCode'] ?? '');
          const product = normalizedFactText(scopeText(output['product']));
          const reports = await repository.listMarketAnalyses(principal, companyId);
          const report = reports.find(
            (candidate) =>
              candidate.status === 'COMPLETED' &&
              reportCountries(candidate).has(country) &&
              (!product || normalizedFactText(scopeText(candidate.scope['product'])) === product),
          );
          const selector = report
            ? targetMarketSelectorBlock(report, [country], await repository.listWorkspaceRecords(principal, companyId, 'TARGET_MARKET'))
            : null;
          if (selector) blocks.push(selector);
        }
        if (typeof output['clarificationRunId'] === 'string') {
          blocks.push(uiBlock('ProfileClarification', { runId: output['clarificationRunId'] }, '补齐匹配所需的产品事实'));
        }
        return blocks;
      }
      const leads = (Array.isArray(output['leads']) ? output['leads'] : []) as LeadCompany[];
      const reused = (Array.isArray(output['reusedBatches']) ? output['reusedBatches'] : []) as MatchedBuyerBatch[];
      const reusedBlocks = await Promise.all(
        reused.map(async ({ job, leads: saved }) =>
          leadTableBlock(
            saved,
            await repository.listWorkspaceRecords(principal, companyId, 'BUYER_REVIEW', `${job.id}:`),
            '已匹配买家 · 原始记录',
          ),
        ),
      );
      const jobId = typeof rec(output['job'])['id'] === 'string' ? String(rec(output['job'])['id']) : (leads[0]?.discoveryJobId ?? '');
      const reviews = jobId ? await repository.listWorkspaceRecords(principal, companyId, 'BUYER_REVIEW', `${jobId}:`) : [];
      const report = rec(output['analysis']);
      const criteria = rec(rec(output['job'])['criteria']);
      const procurement = procurementNoticeBlock(criteria['publicProcurement']);
      const review = buyerScopeReviewBlock(criteria['buyerScopeReview']);
      const coverage = procurementCoverageBlock(criteria['procurementCoverage']);
      return [
        ...(typeof output['sourceWarning'] === 'string' ? [emptyNotice('公开采购来源', output['sourceWarning'])] : []),
        ...(typeof output['warning'] === 'string' ? [emptyNotice('演练获客结果', output['warning'])] : []),
        ...(report['id']
          ? marketAnalysisBlocks(
              report as unknown as MarketAnalysis,
              (Array.isArray(output['evidence']) ? output['evidence'] : []) as MarketEvidence[],
            )
          : []),
        ...(procurement ? [procurement] : []),
        ...(review ? [review] : []),
        ...(coverage ? [coverage] : []),
        ...reusedBlocks.filter((block): block is UiBlock => Boolean(block)),
        ...[
          leadTableBlock(leads, reviews) ??
            (!reused.length ? emptyNotice('获客任务已完成', '本次获客没有发现符合最低质量要求的线索，可调整市场或客群条件后重试。') : null),
        ].filter((block): block is UiBlock => Boolean(block)),
      ];
    }
    case 'outreach_generate':
    case 'conversation_reply': {
      const draft = rec(output['draft']) as unknown as OutreachDraft | ReplyDraft;
      const customer = typeof draft.customerId === 'string' ? await repository.getCustomer(principal, draft.customerId) : null;
      return outreachDraftEditorBlocks(draft, customer?.legalName, snapshot.workflow === 'outreach_generate' ? '首次触达' : '会话回复');
    }
    case OUTREACH_BATCH_WORKFLOW:
      return outreachBatchBlocks(snapshot.output as OutreachBatchResult);
    case 'followup_refresh': {
      const [plans, customers] = await Promise.all([
        repository.listFollowUpPlans(principal, companyId, 'OPEN'),
        repository.listCustomers(principal, companyId),
      ]);
      return [
        followUpListBlock(plans as FollowUpPlan[], customers, '刷新后的跟进任务') ??
          emptyNotice('暂无待跟进任务', '跟进计划已刷新，当前没有需要处理的开放任务。'),
      ];
    }
    case 'mailbox_triage': {
      const drafts = (Array.isArray(output['drafts']) ? output['drafts'] : []) as ReplyDraft[];
      const reused = (Array.isArray(output['reusedDrafts']) ? output['reusedDrafts'] : []) as ReplyDraft[];
      const draftBlocks = await Promise.all(
        [...drafts, ...reused].map(async (draft) => {
          const customer = await repository.getCustomer(principal, draft.customerId);
          return outreachDraftEditorBlocks(draft, customer?.legalName, '会话回复');
        }),
      );
      const skipped = Array.isArray(output['skipped']) ? output['skipped'] : [];
      return [
        successNotice(
          '收件箱已处理',
          `导入 ${Number(output['imported'] ?? 0)} 封来信，新建 ${drafts.length} 份草稿，沿用 ${reused.length} 份待审草稿。${Number(output['dueFollowUps'] ?? 0)} 个跟进已到期。${skipped.length ? `有 ${skipped.length} 个会话需要处理。` : ''}`,
        ),
        ...draftBlocks.flat(),
      ];
    }
    case 'prepare_rfq':
    case 'opportunity_assess': {
      const assessment = rec(output['assessment']);
      const opportunityOutput = rec(output['opportunity']);
      const customerId =
        typeof input['customerId'] === 'string'
          ? input['customerId']
          : typeof opportunityOutput['customerId'] === 'string'
            ? opportunityOutput['customerId']
            : '';
      const customer = customerId ? await repository.getCustomer(principal, customerId) : null;
      const draft = output['draft'] as ReplyDraft | null | undefined;
      const inquiry = rec(output['inquiry']);
      const draftBlocks = draft
        ? outreachDraftEditorBlocks(draft, customer?.legalName, '会话回复')
        : inquiry['status'] === 'AWAITING_CUSTOMER'
          ? [emptyNotice('等待客户进一步回复', '该会话的最新一条往来已经发给客户。')]
          : inquiry['status'] === 'NEEDS_ATTENTION'
            ? [emptyNotice('回复需要继续处理', String(rec(inquiry['issue'])['message'] ?? '请检查最新往来和可引用的产品事实。'))]
            : [];
      if (opportunityOutput['id']) {
        const opportunity = opportunityOutput as unknown as Opportunity;
        const tasks = await repository.listOpportunityTasks(principal, opportunity.id);
        return [...opportunityDetailBlocks(opportunity, tasks, customer?.legalName), ...draftBlocks];
      }
      return [opportunityAssessmentBlock(assessment, customer?.legalName), ...draftBlocks];
    }
    case 'review_generate': {
      const review = rec(output['review']);
      const actions = Array.isArray(output['actions']) ? output['actions'] : [];
      if (review['id']) return reviewReportBlocks(review as never, actions as never);
      return [emptyNotice('经营复盘已完成', '复盘工作流已完成，但输出中没有可渲染的复盘快照。')];
    }
    case 'content_generate': {
      const project = rec(output['project']);
      if (project['id']) return contentProjectCardBlocks([project as never]);
      return [emptyNotice('内容项目已生成', '内容工作流已完成，但输出中没有可渲染的内容项目。')];
    }
    case 'source_extraction':
    case 'screenshot_parse':
    case 'email_sync':
      return [
        successNotice(
          `${workflowLabel(snapshot.workflow)}已完成`,
          typeof output['message'] === 'string'
            ? output['message']
            : '该后台任务已完成；涉及人工确认或外部同步的结果请继续在对应工作台处理。',
        ),
      ];
    default:
      return [successNotice('后台任务已完成', `工作流「${workflowLabel(snapshot.workflow)}」已完成。`)];
  }
}

export class WorkflowCompletionUiBinder {
  private readonly repository: Repository;
  private readonly workflowRunner: WorkflowRunner;
  private readonly harnessStore: HarnessStore;
  private readonly bindings = new Map<string, Binding>();
  private readonly projecting = new Set<string>();
  private readonly listeners = new Map<string, Set<(event: AgentEvent) => void>>();
  private onOutcome: OutcomeListener | undefined;
  private unsubscribe: (() => void) | null = null;

  constructor(deps: Deps) {
    this.repository = deps.repository;
    this.workflowRunner = deps.workflowRunner;
    this.harnessStore = deps.harnessStore;
    this.onOutcome = deps.onOutcome;
  }

  setOutcomeListener(listener: OutcomeListener): void {
    this.onOutcome = listener;
  }

  /** write 工具启动工作流后登记线程归属；内存执行器很快完成时靠它避免竞态。 */
  bind(runId: string, threadId: string | undefined, progressBlockId?: string): void {
    if (!threadId) return;
    this.bindings.set(runId, compact({ threadId, progressBlockId }) as Binding);
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.workflowRunner.onEvent((event) => {
      void this.handle(event).catch(() => undefined);
    });
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  subscribe(threadId: string, listener: (event: AgentEvent) => void): () => void {
    let set = this.listeners.get(threadId);
    if (!set) {
      set = new Set();
      this.listeners.set(threadId, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }

  private emit(threadId: string, event: AgentEvent): void {
    for (const listener of this.listeners.get(threadId) ?? []) {
      try {
        listener(event);
      } catch {
        /* 订阅者异常不影响投影 */
      }
    }
  }

  /** 崩溃重启后的兜底：扫描线程中已持久化的 WorkflowProgress 块，恢复 runId → threadId 映射。 */
  private async resolveBinding(runId: string, tenantId: string): Promise<Binding | null> {
    const known = this.bindings.get(runId);
    if (known) return known;
    const threads = await this.harnessStore.listThreads({ tenantId });
    for (const thread of threads) {
      const events = await this.harnessStore.listEvents(thread.id);
      for (const event of events) {
        if (event.type !== 'ui_block') continue;
        const block = rec(event.payload['block']);
        const props = rec(block['props']);
        if (block['component'] === 'WorkflowProgress' && props['runId'] === runId && typeof block['id'] === 'string') {
          const binding: Binding = { threadId: thread.id, progressBlockId: block['id'] };
          this.bindings.set(runId, binding);
          return binding;
        }
      }
    }
    return null;
  }

  private async appendBlock(threadId: string, value: UiBlock, projection: string, replaceBlockId?: string): Promise<void> {
    // 完成通知和崩溃恢复可能由不同工作进程同时收到。同一轮的同一张卡只占一个事件序号。
    const hash = createHash('sha256').update([threadId, projection, value.component].join('/')).digest('hex');
    const id = [hash.slice(0, 8), hash.slice(8, 12), '5' + hash.slice(13, 16), '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
    const block = { ...value, id };
    const validation = validateUiBlock(block);
    if (!validation.ok) return;
    const stored = await this.harnessStore.appendEvent({
      id,
      threadId,
      type: 'ui_block',
      payload: compact({ block, replaceBlockId }),
      createdAt: new Date().toISOString(),
    });
    const canonical = stored.payload['block'] as UiBlock;
    const replaced = stored.payload['replaceBlockId'];
    this.emit(threadId, { type: 'ui.block', block: canonical, ...(typeof replaced === 'string' ? { replaceBlockId: replaced } : {}) });
  }

  private async handle(event: WorkflowProgressEvent): Promise<void> {
    // 资料卡直接读取持久化任务，不需要为每一个文件步骤扫描线程并投影结果。
    if (event.workflow === MATERIALS_WORKFLOW || event.workflow === CLARIFICATION_WORKFLOW) return;
    const binding = this.bindings.get(event.runId);
    if (binding)
      this.emit(
        binding.threadId,
        compact({
          type: 'workflow.progress',
          runId: event.runId,
          workflow: event.workflow,
          status: event.status,
          step: event.step,
          detail: event.detail,
        }) as AgentEvent,
      );
    if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)) {
      const snapshot = await this.workflowRunner.queryRun(event.runId);
      if (snapshot.workflow === PROFILE_REMINDER_WORKFLOW && !rec(snapshot.output)['remind']) return;
      if (snapshot.workflow === 'mailbox_triage' && !rec(snapshot.input)['threadId'] && !binding) return;
      await this.reconcile(snapshot);
    }
  }

  async reconcile(snapshot: WorkflowRunSnapshot): Promise<void> {
    if (!['completed', 'failed', 'cancelled'].includes(snapshot.status) || this.projecting.has(snapshot.runId)) return;
    this.projecting.add(snapshot.runId);
    try {
      let binding = await this.resolveBinding(snapshot.runId, snapshot.tenantId);
      if (!binding) {
        const input = rec(snapshot.input);
        const threadId = input['threadId'];
        const thread = typeof threadId === 'string' ? await this.harnessStore.getThread(threadId) : null;
        if (
          thread?.tenantId === snapshot.tenantId &&
          thread.status === 'active' &&
          (thread.companyId ? thread.companyId === input['companyId'] : thread.userId === input['userId'])
        )
          binding = { threadId: thread.id };
      }
      if (!binding) return;
      const events = await this.harnessStore.listEvents(binding.threadId);
      const projected = events.some((event) => {
        const block = rec(event.payload['block']);
        const props = rec(block['props']);
        return (
          event.type === 'ui_block' &&
          block['component'] === 'WorkflowProgress' &&
          props['runId'] === snapshot.runId &&
          props['status'] === snapshot.status &&
          Date.parse(event.createdAt) >= Date.parse(snapshot.updatedAt)
        );
      });
      if (projected) return;
      const blocks =
        snapshot.status === 'completed'
          ? await buildWorkflowOutcomeBlocks(this.repository, snapshot).catch((error) => [
              failureBlock(snapshot.workflow, error instanceof Error ? error.message : '结果投影失败'),
            ])
          : [
              failureBlock(
                snapshot.workflow,
                snapshot.error ?? '工作流被中断或取消',
                snapshot.status === 'failed' && resumableResearchWorkflows.has(snapshot.workflow) ? snapshot.runId : undefined,
              ),
            ];
      const key = [snapshot.runId, snapshot.status, snapshot.updatedAt].join('/');
      for (const [index, block] of blocks.entries()) await this.appendBlock(binding.threadId, block, key + '/' + index);
      await this.appendBlock(binding.threadId, terminalProgressBlock(snapshot), key + '/terminal', binding.progressBlockId);
      if (this.onOutcome) {
        await this.onOutcome({ snapshot, sourceThreadId: binding.threadId, workflowLabel: workflowLabel(snapshot.workflow) }).catch(
          () => undefined,
        );
      }
    } finally {
      this.projecting.delete(snapshot.runId);
      this.bindings.delete(snapshot.runId);
    }
  }
}
