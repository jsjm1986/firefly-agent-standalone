import { reconcileQuestions } from '../workflows/business-state.js';
import { assertContact } from '../db/customer-verification.js';
import { confirmedOutreachChannel } from '../db/customer-verification.js';
import { buyerSegmentsSchema, requiredSignalsSchema, saveMarketSelection, scopeText } from '../workflows/market-selection.js';
import { BUYER_MATCH_WORKFLOW, buyerMatchResumeInput, resumeBuyerMatch } from '../workflows/buyer-matching.js';
import { PUBLIC_SEARCH_TERM, researchTermField } from '../workflows/procurement-evidence.js';
import { hasFactSource } from '../workflows/profile-readiness.js';
import { collectScopedLeads } from '../workflows/buyer-feedback.js';
import { assertReplyCurrent } from '../workflows/reply-basis.js';
import { recordExternalDelivery } from '../workflows/manual-execution.js';
import { assertCurrentClaimBasis, changedBusinessBasis, factsFingerprint, loadBusinessClaims } from '../db/profile-facts.js';
/**
 * 会话线程 / SSE / 审批 / UI 动作路由。
 * 所有线程先核对 tenantId，跨租户一律 404。SSE 直接写 raw reply，不走 fastify 序列化。
 */
import { randomUUID, createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, validateUiBlock, type AgentEvent, type Principal, type UiBlock } from '@firefly/shared';
import { translateEvent, type AgentRuntime, type HarnessStore, type Thread, type ThreadCategory, type ThreadKind } from '@firefly/harness';
import { assertDraftMutable, assertFollowUpCompletable, type ModelGateway } from '@firefly/domain';
import type { Repository, OutreachDraft, ReplyDraft } from '../db/types.js';
import { pageReference } from '../workflows/page-reference.js';
import { pageReferenceSchema } from '@firefly/shared';
import { authenticate, writeRoles, reviewRoles, requireRole } from '../auth/index.js';
import { resolveCompanyScope, soleWorkspaceCompany } from '../tools/company-scope.js';
import type { ServerToolContext } from '../tools/index.js';
import type { ServerEnv } from '../env.js';
import { rateLimitErrorBuilder, rateLimitIdentityKey } from '../rate-limit.js';
import type { WorkflowCompletionUiBinder } from '../tools/workflow-completion.js';
import { deterministicUiActionHandlers } from './deterministic-ui-actions.js';
import {
  buildCustomerQueueRows,
  claimReviewListBlock,
  customerDetailWithQueue,
  customerTableBlocks,
  emptyNotice,
  followUpListBlock,
  outreachDraftEditorBlocks,
  successNotice,
  targetMarketSelectorBlock,
  uiBlock,
} from '../tools/ui-blocks.js';
import { resumableResearchWorkflows, type WorkflowRunner } from '../workflows/runner.js';
import { startInvestigationLoop } from '../workflows/investigation-launch.js';

export type ThreadRoutesContext = {
  repository: Repository;
  runtime: AgentRuntime<ServerToolContext>;
  harnessStore?: HarnessStore;
  modelGateway?: ModelGateway;
  workflowUiBinder?: WorkflowCompletionUiBinder;
  workflowRunner?: WorkflowRunner;
  env?: ServerEnv;
};

async function requireThread(ctx: ThreadRoutesContext, threadId: string, tenantId: string) {
  const thread = await ctx.runtime.getThread(threadId);
  if (!thread || thread.tenantId !== tenantId) throw new AppError(404, 'THREAD_NOT_FOUND', '会话线程不存在');
  return thread;
}

async function bindDefaultCompany(ctx: ThreadRoutesContext, principal: HandlerInput['principal'], threadId: string): Promise<void> {
  const thread = await requireThread(ctx, threadId, principal.tenantId);
  if (thread.companyId || thread.status !== 'active' || !ctx.harnessStore) return;
  const company = await soleWorkspaceCompany(ctx.repository, principal);
  if (company && (await ctx.harnessStore.bindThreadCompany(thread.id, company.id))) {
    await ctx.repository.appendAudit(principal, {
      action: 'thread.default_company_bound',
      entityType: 'thread',
      entityId: thread.id,
      after: { companyId: company.id },
    });
  }
}

export type UiActionBody = {
  inlineReview?: boolean;
  blockId?: string;
  threadId?: string;
  action: string;
  payload: Record<string, unknown>;
};
export type BlockUpdate = { block: UiBlock; replaceBlockId?: string };
export type HandlerResult = { message: string; updates?: BlockUpdate[]; data?: unknown; followUpMessage?: string };
export type HandlerInput = {
  body: UiActionBody;
  principal: { tenantId: string; userId: string; email: string; role: 'OWNER' | 'ADMIN' | 'OPERATOR' | 'REVIEWER' | 'VIEWER' };
  thread: Thread | null;
};
export type UiHandler = (input: HandlerInput) => Promise<HandlerResult>;

const rec = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** 进入 uuid 列查询的 payload id 必须是 UUID，否则 PG 22P02 上浮 500（zod 抛错由全局错误处理转 400）。 */
const uuidPayload = (value: unknown, field: string): string => z.string().uuid(`${field} 必须是有效的 UUID`).parse(str(value));

function companyIdFor(ctx: ThreadRoutesContext, input: HandlerInput): Promise<string> {
  const companyId = input.body.payload['companyId'];
  return resolveCompanyScope(ctx.repository, input.principal, { companyId }, input.thread?.companyId);
}

type DraftKind = 'outreach' | 'reply';
type AnyDraft = { kind: 'outreach'; draft: OutreachDraft } | { kind: 'reply'; draft: ReplyDraft };
async function getAnyDraft(ctx: ThreadRoutesContext, principal: HandlerInput['principal'], draftId: string): Promise<AnyDraft> {
  const outreach = await ctx.repository.getOutreachDraft(principal, draftId);
  if (outreach) return { kind: 'outreach', draft: outreach };
  const reply = await ctx.repository.getReplyDraft(principal, draftId);
  if (reply) return { kind: 'reply', draft: reply };
  throw new AppError(404, 'DRAFT_NOT_FOUND', '草稿不存在');
}

async function draftUpdates(
  ctx: ThreadRoutesContext,
  principal: HandlerInput['principal'],
  draft: OutreachDraft | ReplyDraft,
  kind: DraftKind,
): Promise<BlockUpdate[]> {
  const customer = await ctx.repository.getCustomer(principal, draft.customerId);
  const purpose = kind === 'outreach' ? '首次触达' : '会话回复';
  return outreachDraftEditorBlocks(draft, customer?.legalName, purpose).map((block) => {
    const lane = block.id.endsWith('-target') ? 'target' : 'zh';
    const baseDraftId = draft.parentDraftId ?? draft.id;
    const oldId = `draft-${baseDraftId}-${lane}`;
    return { block, ...(oldId ? { replaceBlockId: oldId } : {}) };
  });
}

function handlers(ctx: ThreadRoutesContext): Record<string, UiHandler> {
  const transitionDraft = async (
    input: HandlerInput,
    expected: 'DRAFT' | 'REVIEWED',
    next: 'REVIEWED' | 'COPIED',
  ): Promise<HandlerResult> => {
    const draftId = uuidPayload(input.body.payload['draftId'], 'draftId');
    const found = await getAnyDraft(ctx, input.principal, draftId);
    if (input.thread?.companyId && found.draft.companyId !== input.thread.companyId)
      throw new AppError(404, 'DRAFT_NOT_FOUND', '草稿不存在');
    await assertCurrentClaimBasis(ctx.repository, input.principal, found.draft.companyId, found.draft.evidenceClaimIds ?? [], true);
    if (found.kind === 'reply') await assertReplyCurrent(ctx.repository, input.principal, found.draft);
    // 复核（→REVIEWED）属内部准备相位，培育节奏闸豁免；复制外发（→COPIED）是人工发送最后控制点，全闸保留
    await assertContact(ctx.repository, input.principal, found.draft, found.kind, undefined, { preparation: next === 'REVIEWED' });
    const transitioned =
      found.kind === 'outreach'
        ? await ctx.repository.transitionOutreachDraft(input.principal, draftId, expected, next, {})
        : await ctx.repository.transitionReplyDraft(input.principal, draftId, expected, next, {});
    if (!transitioned) throw new AppError(409, 'INVALID_DRAFT_TRANSITION', `草稿必须处于 ${expected} 状态`);
    await ctx.repository.appendAudit(input.principal, {
      action: `${found.kind === 'outreach' ? 'OUTREACH' : 'REPLY'}_DRAFT_${next}`,
      entityType: `${found.kind}_draft`,
      entityId: draftId,
      after: { status: next },
    });
    return {
      message: next === 'REVIEWED' ? '草稿已复核通过' : '草稿已标记为已复制',
      updates: await draftUpdates(ctx, input.principal, transitioned, found.kind),
      data: { draft: transitioned },
    };
  };

  return {
    ...deterministicUiActionHandlers(ctx),
    'approve-claim': async (input) => claimDecision(ctx, input, 'APPROVED'),
    'reject-claim': async (input) => claimDecision(ctx, input, 'REJECTED'),
    'set-public-search-term': async (input) => {
      const { claimId, text } = z.object({ claimId: z.string().uuid(), text: z.string().trim().max(160) }).parse(input.body.payload);
      const companyId = await companyIdFor(ctx, input);
      if (input.thread?.companyId && input.thread.companyId !== companyId) throw new AppError(404, 'CLAIM_NOT_FOUND', '事实主张不存在');
      const claim = (await loadBusinessClaims(ctx.repository, input.principal, companyId)).find((item) => item.id === claimId);
      if (!claim || !hasFactSource(claim) || !researchTermField(claim)) {
        throw new AppError(409, 'PUBLIC_SEARCH_FACT_REQUIRED', '请先复核带有原文的产品、用途或规格事实');
      }
      const record = await ctx.repository.updateWorkspaceRecord(input.principal, companyId, PUBLIC_SEARCH_TERM, factsFingerprint([claim]), {
        text,
      });
      await ctx.repository.appendAudit(input.principal, {
        action: 'PROFILE_PUBLIC_SEARCH_TERM_UPDATED',
        entityType: 'workspace_record',
        entityId: record.id,
        after: { claimId, enabled: Boolean(text) },
      });
      return { message: text ? '已允许将此短语用于公开检索' : '已撤回此短语的公开检索授权', data: { text } };
    },

    'open-customer': async (input) => {
      const customerId = uuidPayload(input.body.payload['customerId'], 'customerId');
      const customer = await ctx.repository.getCustomer(input.principal, customerId);
      if (!customer || (input.thread?.companyId && input.thread.companyId !== customer.companyId)) {
        throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
      }
      return {
        message: `已打开客户「${customer.legalName}」`,
        updates: [{ block: await customerDetailWithQueue(ctx.repository, input.principal, customer) }],
      };
    },

    'import-leads': async (input) => importLeads(ctx, input),
    'select-leads': async (input) => importLeads(ctx, input),
    'retry-workflow': async (input) => {
      const runner = ctx.workflowRunner;
      if (!input.thread || !runner?.retryFailedRun) throw new AppError(409, 'THREAD_REQUIRED', '请在原对话重试任务');
      const runId = uuidPayload(input.body.payload['runId'], 'runId');
      const snapshot = await runner.queryRun(runId).catch(() => null);
      const previous = rec(snapshot?.input);
      if (
        !snapshot ||
        snapshot.tenantId !== input.principal.tenantId ||
        previous['threadId'] !== input.thread.id ||
        (input.thread.companyId && previous['companyId'] !== input.thread.companyId)
      ) {
        throw new AppError(404, 'WORKFLOW_NOT_FOUND', '工作流不存在');
      }
      if (!resumableResearchWorkflows.has(snapshot.workflow))
        throw new AppError(409, 'WORKFLOW_RETRY_UNAVAILABLE', '该任务需要重新确认后启动');
      const block = uiBlock(
        'WorkflowProgress',
        { workflow: snapshot.workflow, runId, status: 'queued', detail: '从失败步骤继续，已完成步骤将沿用' },
        '展示任务恢复进度',
        runId,
      );
      ctx.workflowUiBinder?.bind(runId, input.thread.id, block.id);
      const status = await runner.retryFailedRun(runId, input.principal.tenantId);
      if (['completed', 'cancelled'].includes(status)) return { message: '任务已结束，可查阅已有结果', data: { runId, status } };
      await ctx.repository.appendAudit(input.principal, {
        action: 'RESEARCH_WORKFLOW_RETRIED',
        entityType: 'workflow_run',
        entityId: runId,
      });
      return {
        message: '已恢复任务',
        updates: [{ block, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) }],
        data: { runId, status },
      };
    },

    'enrich-buyer': async (input) => {
      if (!input.thread || !ctx.workflowRunner) throw new AppError(409, 'THREAD_REQUIRED', '请在当前对话中发起买家补查');
      const { jobId, leadId, recheckSourcesOnly } = z
        .object({ jobId: z.string().uuid(), leadId: z.string().uuid(), recheckSourcesOnly: z.boolean().optional() })
        .parse(input.body.payload);
      const job = await ctx.repository.getDiscoveryJob(input.principal, jobId);
      if (!job || (input.thread.companyId && input.thread.companyId !== job.companyId))
        throw new AppError(404, 'DISCOVERY_NOT_FOUND', '获客批次不存在');
      if (!(await ctx.repository.listDiscoveryLeads(input.principal, jobId)).some((lead) => lead.id === leadId)) {
        throw new AppError(404, 'LEAD_NOT_FOUND', '候选企业不在指定批次');
      }
      const run = await ctx.workflowRunner.startWorkflow(
        'buyer_enrichment',
        {
          companyId: job.companyId,
          userId: input.principal.userId,
          threadId: input.thread.id,
          jobId,
          leadId,
          recheckSourcesOnly,
        },
        {
          tenantId: input.principal.tenantId,
          idempotencyKey:
            (recheckSourcesOnly ? 'web:' + new Date().toISOString().slice(0, 10) + ':' : '') +
            `buyer-enrichment:${input.thread.id}:${jobId}:${leadId}`,
        },
      );
      const status =
        run.status === 'failed' && ctx.workflowRunner.retryFailedRun
          ? await ctx.workflowRunner.retryFailedRun(run.runId, input.principal.tenantId)
          : run.status;
      const block = uiBlock(
        'WorkflowProgress',
        { workflow: 'buyer_enrichment', runId: run.runId, status, detail: '正在核对买家主体、采购情报和联系人出处' },
        '展示买家补查进度',
      );
      ctx.workflowUiBinder?.bind(run.runId, input.thread.id, block.id);
      await ctx.repository.appendAudit(input.principal, {
        action: 'BUYER_ENRICHMENT_REQUESTED',
        entityType: 'lead',
        entityId: leadId,
        after: { jobId, runId: run.runId },
      });
      return { message: '买家补查已启动', updates: [{ block }] };
    },

    'select-markets': async (input) => {
      const companyId = await companyIdFor(ctx, input);
      const selection = z
        .object({
          reportId: z.string().uuid().optional(),
          reportVersion: z.number().int().positive().optional(),
          countryCodes: z.array(z.string().length(2)).min(1).max(30),
          startMatching: z.boolean().default(false),
          targetCount: z.number().int().min(1).max(100).default(10),
          buyerSegments: buyerSegmentsSchema.optional(),
          requiredSignals: requiredSignalsSchema.optional(),
          sourceMode: z.enum(['archive', 'live', 'procurement']).optional(),
          newResearch: z.boolean().optional(),
        })
        .parse(input.body.payload);
      if (!selection.reportId) throw new AppError(409, 'MARKET_REPORT_REQUIRED', '这张卡片缺少报告版本，请重新打开市场研究');
      if (input.thread?.companyId && companyId !== input.thread.companyId) {
        throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '指定市场研究版本不存在');
      }
      const report = await ctx.repository.getMarketAnalysis(input.principal, companyId, selection.reportId);
      if (!report) throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '指定市场研究版本不存在');
      const runner = ctx.workflowRunner;
      if (selection.startMatching && (!runner || !scopeText(report.scope['product']))) {
        throw new AppError(409, 'MATCH_PRODUCT_REQUIRED', '请先生成包含具体产品的市场报告，再选择市场并开始匹配');
      }
      const { countryCodes, records } = await saveMarketSelection(ctx.repository, input.principal, companyId, report, {
        ...selection,
        state: 'ACTIVE',
      });
      await ctx.repository.appendAudit(input.principal, {
        action: 'TARGET_MARKETS_SELECTED',
        entityType: 'company',
        entityId: companyId,
        after: {
          countryCodes,
          reportId: report.id,
          reportVersion: report.version,
          targetCount: selection.targetCount,
          sourceMode: selection.sourceMode ?? null,
        },
      });
      const selector = targetMarketSelectorBlock(report, countryCodes, records);
      const runIds: string[] = [];
      const updates: BlockUpdate[] = [
        {
          block: selector ?? successNotice('目标市场已确认', `已确认 ${countryCodes.length} 个目标市场。`),
          ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}),
        },
      ];
      if (selection.startMatching && runner) {
        for (const record of records) {
          const options = {
            targetCount: selection.targetCount,
            sourceMode: selection.sourceMode,
            requiredSignals: selection.requiredSignals,
            newResearch: selection.newResearch,
          };
          const idempotencyKey = createHash('sha256')
            .update(
              JSON.stringify([
                input.thread?.id,
                input.body.blockId,
                report.id,
                record.id,
                options,
                record.data['buyerSegments'],
                record.data['requiredSignals'],
              ]),
            )
            .digest('hex');
          const run = await runner.startWorkflow(
            BUYER_MATCH_WORKFLOW,
            {
              companyId,
              userId: input.principal.userId,
              threadId: input.thread?.id,
              reportId: report.id,
              targetMarketId: record.id,
              countryCode: record.data['countryCode'],
              product: record.data['product'],
              ...options,
              buyerSegments: record.data['buyerSegments'],
              resumeMatching: true,
            },
            { tenantId: input.principal.tenantId, idempotencyKey },
          );
          runIds.push(run.runId);
          if (run.alreadyExisted && run.status === 'failed' && runner.retryFailedRun) {
            run.status = await runner.retryFailedRun(run.runId, input.principal.tenantId);
          }
          if (run.alreadyExisted && ['completed', 'failed', 'cancelled'].includes(run.status) && input.thread) {
            await ctx.workflowUiBinder?.reconcile(await runner.queryRun(run.runId));
            continue;
          }
          const block = uiBlock(
            'WorkflowProgress',
            {
              workflow: BUYER_MATCH_WORKFLOW,
              runId: run.runId,
              status: run.status,
              detail: `正在匹配 ${String(record.data['countryCode'])} 的买家`,
            },
            '展示市场买家匹配进度',
            run.runId,
          );
          ctx.workflowUiBinder?.bind(run.runId, input.thread?.id, block.id);
          updates.push({ block });
        }
      }
      return { message: `已确认 ${records.length} 个目标市场`, updates, data: { records, runIds } };
    },

    'resume-buyer-matching': async (input) => {
      const runner = ctx.workflowRunner;
      if (!runner || !input.thread || input.thread.status !== 'active')
        throw new AppError(409, 'THREAD_REQUIRED', '请在活动会话中继续买家匹配');
      const resume = buyerMatchResumeInput.parse(input.body.payload);
      const companyId = await companyIdFor(ctx, input);
      const task = await resumeBuyerMatch(ctx.repository, input.principal, companyId, resume);
      const run = await runner.startWorkflow(
        BUYER_MATCH_WORKFLOW,
        {
          ...task.input,
          companyId,
          threadId: input.thread.id,
          userId: input.principal.userId,
        },
        { tenantId: input.principal.tenantId, idempotencyKey: task.key },
      );
      if (run.alreadyExisted && rec((await runner.queryRun(run.runId)).input)['threadId'] !== input.thread.id) {
        return { message: '此匹配已在另一条企业对话继续，可在工作区待办查看进度', data: { runId: run.runId } };
      }
      if (run.status === 'completed') await ctx.workflowUiBinder?.reconcile(await runner.queryRun(run.runId));
      const block = uiBlock(
        'WorkflowProgress',
        {
          workflow: BUYER_MATCH_WORKFLOW,
          runId: run.runId,
          status: run.status,
          detail: '正在检查原任务并继续匹配',
        },
        '继续已保存的买家匹配',
        run.runId,
      );
      ctx.workflowUiBinder?.bind(run.runId, input.thread.id, block.id);
      return {
        message: '正在继续买家匹配',
        data: { runId: run.runId },
        updates: [{ block, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) }],
      };
    },

    'research-buyer-market': async (input) => {
      const runner = ctx.workflowRunner;
      if (!runner || !input.thread || input.thread.status !== 'active')
        throw new AppError(409, 'THREAD_REQUIRED', '请在活动会话中准备市场报告');
      const resume = buyerMatchResumeInput.parse(input.body.payload);
      const companyId = await companyIdFor(ctx, input);
      const task = await resumeBuyerMatch(ctx.repository, input.principal, companyId, resume);
      const { countryCode, product, hsCode, application, buyerSegments, requiredSignals } = task.input;
      const run = await runner.startWorkflow(
        'market_research',
        {
          companyId,
          threadId: input.thread.id,
          userId: input.principal.userId,
          scope: {
            product,
            hsCode,
            countries: [countryCode],
            buyerSegments,
            requiredSignals,
            ...(application ? { applications: [application] } : {}),
          },
        },
        { tenantId: input.principal.tenantId, idempotencyKey: `research-market:${resume.taskId}:${resume.attemptId}:${input.thread.id}` },
      );
      const block = uiBlock(
        'WorkflowProgress',
        {
          workflow: 'market_research',
          runId: run.runId,
          status: run.status,
          detail: '正在准备此匹配任务的目标市场报告',
        },
        '展示目标市场研究进度',
        run.runId,
      );
      ctx.workflowUiBinder?.bind(run.runId, input.thread.id, block.id);
      if (run.alreadyExisted && run.status === 'completed') await ctx.workflowUiBinder?.reconcile(await runner.queryRun(run.runId));
      return { message: '已启动目标市场研究', data: { runId: run.runId }, updates: [{ block }] };
    },

    'complete-followup': async (input) => {
      const followUpId = uuidPayload(input.body.payload['followUpId'], 'followUpId');
      const plan = await ctx.repository.getFollowUpPlan(input.principal, followUpId);
      if (!plan || (input.thread?.companyId && input.thread.companyId !== plan.companyId))
        throw new AppError(404, 'FOLLOW_UP_NOT_FOUND', '跟进任务不存在');
      const conversation = await ctx.repository.getConversation(input.principal, plan.conversationId);
      assertFollowUpCompletable(plan, conversation?.state);
      const done = await ctx.repository.completeFollowUpPlan(
        input.principal,
        followUpId,
        str(input.body.payload['completionNote']) || null,
      );
      if (!done) throw new AppError(409, 'INVALID_FOLLOW_UP_STATE', '跟进任务已处理，不能重复完成');
      await ctx.repository.appendAudit(input.principal, {
        action: 'FOLLOW_UP_COMPLETED',
        entityType: 'follow_up_plan',
        entityId: followUpId,
      });
      const [plans, customers] = await Promise.all([
        ctx.repository.listFollowUpPlans(input.principal, plan.companyId),
        ctx.repository.listCustomers(input.principal, plan.companyId),
      ]);
      const block = followUpListBlock(plans, customers) ?? successNotice('跟进任务已全部完成', '当前没有待处理的跟进任务。');
      return {
        message: '跟进任务已完成',
        updates: [{ block, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) }],
        data: { plan: done },
      };
    },

    'review-draft': async (input) => transitionDraft(input, 'DRAFT', 'REVIEWED'),
    'mark-copied': async (input) => transitionDraft(input, 'REVIEWED', 'COPIED'),

    'edit-draft': async (input) => {
      if (!ctx.modelGateway) throw new AppError(500, 'MODEL_GATEWAY_NOT_CONFIGURED', '模型服务未配置，无法同步目标语言稿');
      const draftId = uuidPayload(input.body.payload['draftId'], 'draftId');
      const chineseText = z
        .string()
        .trim()
        .min(10, '修改后的中文稿至少 10 个字符')
        .max(5_000, '修改后的中文稿过长')
        .parse(input.body.payload['body']);
      const found = await getAnyDraft(ctx, input.principal, draftId);
      if (input.thread?.companyId && input.thread.companyId !== found.draft.companyId)
        throw new AppError(404, 'DRAFT_NOT_FOUND', '草稿不存在');
      const checkEditable = async (current: AnyDraft) => {
        assertDraftMutable(current.draft.status);
        if (current.kind === 'reply') await assertReplyCurrent(ctx.repository, input.principal, current.draft);
        await assertContact(ctx.repository, input.principal, current.draft, current.kind);
      };
      await checkEditable(found);
      // 署名事实源优先级与 renderCopy 一致：企业主体记录（注册孪生）> 画像槽位 > null（本地化层保留中文原名严禁音译）。
      const [companyRow, profileVersion] = await Promise.all([
        ctx.repository.getCompany(input.principal, found.draft.companyId),
        ctx.repository.getLatestProfile(input.principal, found.draft.companyId),
      ]);
      const identity = (profileVersion?.profile as Record<string, unknown> | undefined)?.['companyIdentity'] as
        | Record<string, unknown>
        | undefined;
      const profileForeign = typeof identity?.['foreignTradeName'] === 'string' ? (identity['foreignTradeName'] as string) : null;
      const foreignTradeName = companyRow?.foreignTradeName ?? profileForeign;
      const localized = await ctx.modelGateway.localizeOutreachDraft({
        channelType: found.draft.channelType,
        targetLanguage: found.draft.targetLanguage,
        chineseText,
        previousSubject: found.draft.subject,
        foreignTradeName,
      } as never);
      const common = {
        companyId: found.draft.companyId,
        customerId: found.draft.customerId,
        // 换版继承母版来源：重译/重排不改写拟稿主体。
        origin: found.draft.origin ?? 'AI',
        channelId: found.draft.channelId,
        channelType: found.draft.channelType,
        targetLanguage: found.draft.targetLanguage,
        subject: localized.subject,
        chineseText,
        localizedText: localized.localizedText,
        rationale: found.draft.rationale,
        warnings: [...new Set([...found.draft.warnings, ...localized.warnings, '正文已修改，请重新核对原有依据能否支持新内容。'])],
        evidenceClaimIds: found.draft.evidenceClaimIds ?? [],
        modelProvider: localized.provider,
        modelName: localized.model,
        modelMode: localized.mode,
        parentDraftId: found.draft.id,
      };
      // 翻译期间可能收到新来信、暂停联系或已提交发送。只在保存版本时与发信互斥。
      const next = await ctx.repository.atomic(input.principal, 'delivery:' + found.draft.customerId, async () => {
        const current = await getAnyDraft(ctx, input.principal, draftId);
        await checkEditable(current);
        if (current.draft.updatedAt !== found.draft.updatedAt || current.draft.status !== found.draft.status)
          throw new AppError(409, 'DRAFT_CHANGED', '草稿状态已变化，请刷新后重新核对。');
        const draft =
          found.kind === 'outreach'
            ? await ctx.repository.createOutreachDraft(input.principal, common as never)
            : await ctx.repository.createReplyDraft(input.principal, {
                ...common,
                conversationId: found.draft.conversationId,
                basisMessageId: found.draft.basisMessageId ?? null,
                communicationSummary: found.draft.communicationSummary,
                missingInformation: found.draft.missingInformation,
                recommendedNextAction: found.draft.recommendedNextAction,
              } as never);
        await ctx.repository.appendAudit(input.principal, {
          action: `${found.kind === 'outreach' ? 'OUTREACH' : 'REPLY'}_DRAFT_RELOCALIZED`,
          entityType: `${found.kind}_draft`,
          entityId: draft.id,
          before: { draftId, version: found.draft.version },
          after: { version: draft.version },
        });
        return draft;
      });
      return {
        message: '修改已提交，并形成新的待复核草稿版本',
        updates: await draftUpdates(ctx, input.principal, next, found.kind),
        data: { draft: next },
      };
    },

    'complete-task': async (input) => {
      const taskId = str(input.body.payload['taskId']);
      const label = str(input.body.payload['label']) || '任务';
      // 真实客户核验任务走实体流转（对齐旧 customer-workspace.js 任务决策）；
      // 查无此任务时按纯清单勾选处理（工作流编排的虚拟任务项）。
      // 非 UUID 的 taskId 一定是虚拟任务：直接走清单回退，不下发 uuid 列查询（否则 PG 22P02）。
      const task = taskId && UUID_RE.test(taskId) ? await ctx.repository.getCustomerTask(input.principal, taskId) : null;
      if (task) {
        if (input.thread?.companyId && input.thread.companyId !== task.companyId) throw new AppError(404, 'NOT_FOUND', '核验任务不存在');
        if (!['TODO', 'IN_PROGRESS'].includes(task.status)) throw new AppError(409, 'TASK_NOT_OPEN', '核验任务已处理');
        if (task.type === 'CHANNEL_VERIFY') {
          const channels = await ctx.repository.listCustomerChannels(input.principal, task.customerId);
          if (!channels.some(confirmedOutreachChannel)) {
            throw new AppError(409, 'CONFIRMED_CHANNEL_REQUIRED', '请先登记并确认至少一个真实渠道，再完成渠道核验任务');
          }
        }
        const decided = await ctx.repository.decideCustomerTask(input.principal, taskId, 'DONE');
        if (!decided) throw new AppError(409, 'TASK_NOT_OPEN', '核验任务不存在或已处理');
        await ctx.repository.appendAudit(input.principal, {
          action: 'CUSTOMER_TASK_DECIDED',
          entityType: 'customer_task',
          entityId: taskId,
          after: { decision: 'DONE' },
        });
        return {
          message: '核验任务已完成',
          updates: [
            {
              block: successNotice('任务已完成', `「${task.title}」已完成。`),
              ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}),
            },
          ],
          data: { task: decided },
        };
      }
      await ctx.repository.appendAudit(input.principal, {
        action: 'TASK_CHECKLIST_COMPLETED',
        entityType: 'thread',
        entityId: input.body.threadId ?? null,
        after: { taskId, label },
      });
      return {
        message: '任务已标记完成',
        updates: [
          {
            block: successNotice('任务已完成', `「${label}」已标记完成。`),
            ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}),
          },
        ],
      };
    },

    // 通用动态 AI2UI 交互回流闭环：允许任意跨行业 SchemaForm / ActionBar / ComparisonMatrix / EditableTable
    // 将用户确认的结构化数据落盘留痕后，直接驱动 Agent 继续执行后续业务流程。
    'agent-form-submit': async (input) => {
      const raw = input.body.payload ?? {};
      const title = (str(raw['formTitle']) || str(raw['topic']) || '结构化信息确认').slice(0, 80);
      const nextInstruction = str(raw['nextInstruction']).slice(0, 300);
      const fieldLabels =
        typeof raw['fieldLabels'] === 'object' && raw['fieldLabels'] !== null && !Array.isArray(raw['fieldLabels'])
          ? (raw['fieldLabels'] as Record<string, unknown>)
          : {};
      const metaKeys = new Set(['formTitle', 'fieldLabels', 'topic', 'nextInstruction', 'companyId', 'customerId', 'threadId', 'draftId']);
      const entries: Array<{ key: string; label: string; value: string }> = [];
      for (const [k, v] of Object.entries(raw)) {
        if (metaKeys.has(k) || v === undefined || v === null) continue;
        const formatted = Array.isArray(v)
          ? v
              .map((item) => String(item))
              .filter(Boolean)
              .join('、')
          : typeof v === 'boolean'
            ? v
              ? '是'
              : '否'
            : typeof v === 'object'
              ? JSON.stringify(v)
              : String(v).trim();
        if (!formatted) continue;
        const label = typeof fieldLabels[k] === 'string' && fieldLabels[k].trim() ? fieldLabels[k].trim() : k;
        entries.push({ key: k, label: label.slice(0, 48), value: formatted.slice(0, 500) });
        if (entries.length >= 20) break;
      }
      if (entries.length === 0) {
        throw new AppError(400, 'EMPTY_FORM_SUBMISSION', '请至少填写一项有效内容后再提交');
      }
      await ctx.repository.appendAudit(input.principal, {
        action: 'UI_ACTION_AGENT_FORM_SUBMITTED',
        entityType: 'thread',
        entityId: input.thread?.id ?? input.body.threadId ?? null,
        after: { title, fieldCount: entries.length, fields: Object.fromEntries(entries.map((e) => [e.key, e.value])) },
      });
      const receiptBlock = uiBlock(
        'KeyValueGrid',
        {
          title: `已提交 · ${title}`,
          columns: entries.length >= 4 ? 2 : 1,
          items: entries.slice(0, 12).map((e) => ({ label: e.label, value: e.value })),
        },
        '展示用户已确认提交的结构化表单回执',
      );
      const lines = [
        `我已完成「${title}」表单确认，提交内容如下：`,
        ...entries.map((e) => `- ${e.label}：${e.value}`),
        nextInstruction ? `请按以下目标继续：${nextInstruction}` : '请基于以上已确认信息继续推进下一步工作。',
      ];
      return {
        message: `已提交「${title}」，助手正在接续处理`,
        updates: [{ block: receiptBlock, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) }],
        data: { title, entries },
        followUpMessage: lines.join('\n').slice(0, 6000),
      };
    },

    'agent-choice': async (input) => {
      const raw = input.body.payload ?? {};
      const choiceLabel = (str(raw['choiceLabel']) || str(raw['label']) || str(raw['choiceKey'])).slice(0, 120);
      if (!choiceLabel) {
        throw new AppError(400, 'INVALID_CHOICE', '缺少已选择的方案名称');
      }
      const topic = str(raw['topic']).slice(0, 80);
      const choiceKey = str(raw['choiceKey']).slice(0, 64);
      const summary = str(raw['summary']).slice(0, 300);
      const nextInstruction = str(raw['nextInstruction']).slice(0, 400);
      await ctx.repository.appendAudit(input.principal, {
        action: 'UI_ACTION_AGENT_CHOICE_SELECTED',
        entityType: 'thread',
        entityId: input.thread?.id ?? input.body.threadId ?? null,
        after: { topic, choiceKey, choiceLabel },
      });
      const receiptNotice = successNotice(
        topic ? `已选定 · ${topic}` : '已选定方案',
        `您已选择「${choiceLabel}」${summary ? `（${summary}）` : ''}，助手正在按此方案继续执行。`,
      );
      const lines = [
        topic
          ? `关于「${topic}」，我决定采用：「${choiceLabel}」${choiceKey ? `（${choiceKey}）` : ''}。`
          : `我决定采用：「${choiceLabel}」。`,
        ...(summary ? [`方案摘要：${summary}`] : []),
        nextInstruction || '请严格按此选定方案立即推进下一步并给出结果。',
      ];
      return {
        message: `已选定「${choiceLabel}」`,
        updates: [{ block: receiptNotice }],
        data: { topic, choiceKey, choiceLabel },
        followUpMessage: lines.join('\n').slice(0, 4000),
      };
    },

    'agent-table-submit': async (input) => {
      const parsed = z
        .object({
          title: z.string().trim().min(1).max(100).optional(),
          nextInstruction: z.string().trim().max(400).optional(),
          columns: z
            .array(z.object({ key: z.string().min(1).max(64), title: z.string().min(1).max(64) }))
            .min(1)
            .max(8),
          rows: z
            .array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])))
            .min(1)
            .max(30),
        })
        .parse(input.body.payload);
      const title = parsed.title || '结构化表格确认';
      await ctx.repository.appendAudit(input.principal, {
        action: 'UI_ACTION_AGENT_TABLE_SUBMITTED',
        entityType: 'thread',
        entityId: input.thread?.id ?? input.body.threadId ?? null,
        after: { title, rowCount: parsed.rows.length, columnCount: parsed.columns.length },
      });
      const snapshotBlock = uiBlock(
        'DataTable',
        {
          title: `已确认 · ${title}（${parsed.rows.length} 行）`,
          columns: parsed.columns,
          rows: parsed.rows,
        },
        '展示用户已核对确认的表格快照',
      );
      const rowSummaries = parsed.rows.slice(0, 20).map((row, idx) => {
        const pairs = parsed.columns
          .map((col) => {
            const v = row[col.key];
            const txt = v === null || v === undefined || v === '' ? '—' : typeof v === 'boolean' ? (v ? '是' : '否') : String(v);
            return `${col.title}=${txt}`;
          })
          .join('，');
        return `${idx + 1}. ${pairs}`;
      });
      const lines = [
        `我已核对并提交「${title}」（共 ${parsed.rows.length} 行）：`,
        ...rowSummaries,
        parsed.nextInstruction || '请严格按我确认后的表格数据继续处理下一步。',
      ];
      return {
        message: `已提交「${title}」（${parsed.rows.length} 行），助手正在接续处理`,
        updates: [{ block: snapshotBlock, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) }],
        data: { title, rowCount: parsed.rows.length, rows: parsed.rows },
        followUpMessage: lines.join('\n').slice(0, 7500),
      };
    },

    'mark-executed': async (input) => {
      const data = await recordExternalDelivery(
        ctx.repository,
        input.principal,
        {
          draftId: uuidPayload(input.body.payload['draftId'], 'draftId'),
          externalReference: str(input.body.payload['externalReference']) || null,
          executionNote: str(input.body.payload['executionNote']) || null,
        },
        input.thread?.companyId,
      );
      const label = 'conversationId' in data.draft ? '回复' : '触达';
      return {
        message: label + '已登记执行，往来已写入统一会话',
        updates: [
          {
            block: successNotice(label + '已执行', '已确认站外发送，内容已写入统一会话时间线。'),
            ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}),
          },
        ],
        data,
      };
    },

    // 注：历史上的 review-content / export-content 两个动作已移除——
    // 无任何 UI 块、工具或前端页面派发它们（前端与 ContentProjectCard 一律走确定性动作
    // transition-content），且 review-content 把 APPROVED/REJECTED 传给枚举仅含
    // DRAFT/REVIEWED/EXPORTED/SUPERSEDED 的 transitionContentProject，是必然 500 的死路径。
  };
}

async function claimDecision(ctx: ThreadRoutesContext, input: HandlerInput, decision: 'APPROVED' | 'REJECTED'): Promise<HandlerResult> {
  const claimId = uuidPayload(input.body.payload['claimId'], 'claimId');
  const decided = await ctx.repository.decideClaim(input.principal, claimId, decision, undefined, input.thread?.companyId ?? undefined);
  if (!decided) throw new AppError(404, 'CLAIM_NOT_FOUND', '事实主张不存在');
  await ctx.repository.appendAudit(input.principal, {
    action: decision === 'APPROVED' ? 'CLAIM_APPROVED' : 'CLAIM_REJECTED',
    entityType: 'claim',
    entityId: claimId,
  });
  const [claims, sources] = await Promise.all([
    ctx.repository.listClaims(input.principal, decided.profileVersionId),
    ctx.repository.listSources(input.principal, decided.companyId),
  ]);
  const block =
    (await claimReviewListBlock(ctx.repository, input.principal, decided.companyId, claims, sources)) ??
    successNotice('企业信息复核完成', decision === 'APPROVED' ? '事实主张已批准。' : '事实主张已驳回。');
  await reconcileQuestions(ctx.repository, input.principal, decided.companyId, ctx.workflowRunner);
  const impact = await changedBusinessBasis(ctx.repository, input.principal, decided);
  return {
    message: decision === 'APPROVED' ? '事实主张已批准' : '事实主张已驳回',
    updates: [
      { block, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) },
      ...(impact.reports.length
        ? [
            {
              block: successNotice(
                '市场研究依据已更新',
                `${impact.product ?? '企业通用事实'}涉及 ${impact.reports.length} 份已保存报告和 ${impact.customers.length} 家有关联的客户，可根据新事实重新评估。`,
              ),
            },
          ]
        : []),
    ],
    data: { claim: decided, impact },
  };
}

async function importLeads(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const leadIds = [...new Set(strList(input.body.payload['leadIds']))];
  if (!leadIds.length) throw new AppError(400, 'VALIDATION_ERROR', '请选择至少一条线索');
  z.array(z.string().uuid('leadIds 必须是有效的 UUID')).parse(leadIds);
  const { jobId } = z.object({ jobId: z.string().uuid().optional() }).parse(input.body.payload);
  let companyId: string;
  if (jobId && input.thread && !input.thread.companyId && input.body.payload['companyId'] === undefined) {
    const job = await ctx.repository.getDiscoveryJob(input.principal, jobId);
    if (!job) throw new AppError(404, 'DISCOVERY_JOB_NOT_FOUND', '获客批次不存在');
    companyId = job.companyId;
  } else {
    companyId = await companyIdFor(ctx, input);
  }
  const result = await collectScopedLeads(ctx.repository, input.principal, companyId, leadIds, jobId);
  await ctx.repository.appendAudit(input.principal, {
    action: 'LEADS_IMPORTED',
    entityType: 'company',
    entityId: companyId,
    after: { leadIds, createdCount: result.createdCount, existingCount: result.existingCount },
  });
  const rows = await buildCustomerQueueRows(ctx.repository, input.principal, companyId, result.customers);
  const updates: BlockUpdate[] = [
    {
      block: successNotice('线索导入完成', `已导入 ${result.createdCount} 条新线索，${result.existingCount} 条原本已在工作台。`),
      ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}),
    },
    ...customerTableBlocks(rows, '导入后的客户').map((block) => ({ block })),
  ];
  if (!rows.length) updates.push({ block: emptyNotice('没有可导入的线索', '所选线索不存在、已失效或不属于当前企业。') });
  return { message: `已导入 ${result.createdCount} 条新线索`, updates, data: result };
}

const GENERIC_THREAD_TITLES = new Set(['', '新会话', '未命名对话', '新的对话']);

function isGenericTitle(title: string | undefined): boolean {
  return !title || GENERIC_THREAD_TITLES.has(title.trim());
}

function inferPageKeyFromTitle(title: string | undefined): string {
  const t = title ?? '';
  if (t.includes('市场')) return 'market';
  if (t.includes('客户') || t.includes('总表')) return 'portfolio';
  if (t.includes('收件箱') || t.includes('询盘') || t.includes('往来')) return 'inbox';
  if (t.includes('报价')) return 'quotation';
  if (t.includes('资料')) return 'library';
  return 'page';
}

function inferThreadCategory(text: string): ThreadCategory {
  const s = text.toLowerCase();
  if (/托管|自动发信|巡检|批示包|审批|放行|邮箱|smtp|zoho|序列|熔断/.test(s)) return 'autopilot';
  if (/报价|底价|出厂价|exw|fob|cif|pi|形式发票|询盘|rfq|回复|开发信|跟进|客户|邮件/.test(s)) return 'customer';
  if (/市场|国家|出口国|买家|获客|匹配|招标|采购|海关|补查|东南亚|马来西亚|巴西|越南|中东|欧洲/.test(s)) return 'market';
  if (/评估|诊断|一企一档|资料|画像|认证|资质|产品|产能|上传|核对|确认/.test(s)) return 'profile';
  return 'general';
}

function deriveAutoTitle(text: string, fallback = '外贸对话'): string {
  const cleaned = text
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[`#*_>[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(你好|您好|请问|麻烦|帮我|请帮我|能不能|我想|我要|可以帮我|请)[，,：:\s]*/u, '')
    .replace(/[？?！!。.;；，,\s]+$/u, '')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length <= 16 ? cleaned : cleaned.slice(0, 16) + '…';
}

export async function registerThreadRoutes(app: FastifyInstance, ctx: ThreadRoutesContext): Promise<void> {
  const actionListeners = new Map<string, Set<(event: AgentEvent) => void>>();
  const emitActionEvent = (threadId: string, event: AgentEvent) => {
    for (const listener of actionListeners.get(threadId) ?? []) {
      try {
        listener(event);
      } catch {
        /* SSE 订阅者异常不影响动作执行 */
      }
    }
  };
  const persistAndEmitUpdates = async (threadId: string | undefined, updates: BlockUpdate[] | undefined) => {
    if (!threadId || !updates?.length || !ctx.harnessStore) return;
    for (const update of updates) {
      if (!validateUiBlock(update.block).ok) continue;
      await ctx.harnessStore.appendEvent({
        id: randomUUID(),
        threadId,
        type: 'ui_block',
        createdAt: new Date().toISOString(),
        payload: { block: update.block, ...(update.replaceBlockId ? { replaceBlockId: update.replaceBlockId } : {}) },
      });
      emitActionEvent(threadId, {
        type: 'ui.block',
        block: update.block,
        ...(update.replaceBlockId ? { replaceBlockId: update.replaceBlockId } : {}),
      });
    }
  };

  const ROLE_RANK: Record<string, number> = { OWNER: 4, ADMIN: 3, OPERATOR: 2, REVIEWER: 1, VIEWER: 0 };
  const assertThreadWriteAuthority = async (caller: Principal, thread: Thread): Promise<void> => {
    if (thread.userId === caller.userId) return;
    const members = await ctx.repository.listTenantMembers(caller);
    const owner = members.find((m) => m.id === thread.userId);
    const callerRank = ROLE_RANK[caller.role] ?? 0;
    const ownerRank = owner ? (ROLE_RANK[owner.role] ?? 4) : 4;
    if (callerRank < ownerRank) {
      throw new AppError(403, 'FORBIDDEN', '当前成员权限低于该会话发起人，请新建自己的会话继续操作');
    }
  };

  app.get('/api/v1/threads', { preHandler: authenticate }, async (request) => ({
    threads: await ctx.runtime.listThreads({ tenantId: request.user.tenantId }),
  }));

  app.post('/api/v1/threads', { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const body = z
      .object({
        title: z.string().trim().min(1).max(120).optional(),
        companyId: z.string().uuid().optional(),
        kind: z.enum(['main', 'page_assist', 'topic']).optional(),
        pageKey: z.string().trim().min(1).max(40).optional(),
        reuse: z.boolean().optional(),
      })
      .parse(request.body ?? {});
    const company = body.companyId
      ? await ctx.repository.getCompany(request.user, body.companyId)
      : await soleWorkspaceCompany(ctx.repository, request.user);
    if (body.companyId && !company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');

    const inferredKind: ThreadKind = body.kind ?? (body.title?.endsWith('· 页面协助') ? 'page_assist' : 'main');
    const inferredPageKey = inferredKind === 'page_assist' ? (body.pageKey ?? inferPageKeyFromTitle(body.title)) : undefined;

    if (body.reuse) {
      const existing = await ctx.runtime.listThreads({ tenantId: request.user.tenantId });
      // 只复用当前登录成员本人名下的活跃会话，避免低权限成员复用高权限成员的会话导致越权执行
      const activeSameScope = existing.filter(
        (t) => t.status === 'active' && t.userId === request.user.userId && (company ? t.companyId === company.id : !t.companyId),
      );

      if (inferredKind === 'page_assist') {
        const candidates = activeSameScope.filter(
          (t) =>
            (t.kind === 'page_assist' && (t.pageKey === inferredPageKey || (body.title && t.title === body.title))) ||
            (body.title && t.title === body.title),
        );
        candidates.sort((a, b) => {
          const aHas = (a.messageCount ?? 0) > 0 ? 0 : 1;
          const bHas = (b.messageCount ?? 0) > 0 ? 0 : 1;
          if (aHas !== bHas) return aHas - bHas;
          return a.updatedAt < b.updatedAt ? 1 : -1;
        });
        const matched = candidates[0];
        if (matched) {
          if (ctx.harnessStore && (matched.kind !== 'page_assist' || matched.pageKey !== inferredPageKey)) {
            await ctx.harnessStore.updateThread(matched.id, {
              kind: 'page_assist',
              ...(inferredPageKey ? { pageKey: inferredPageKey } : {}),
            });
            matched.kind = 'page_assist';
            if (inferredPageKey) matched.pageKey = inferredPageKey;
          }
          return reply.code(200).send({ thread: matched, reused: true });
        }
      } else if (inferredKind === 'main') {
        const currentMain = activeSameScope.find((t) => t.kind === 'main');
        const fallbackCandidate =
          currentMain ??
          activeSameScope
            .filter((t) => t.kind !== 'page_assist' && !t.title.endsWith('· 页面协助'))
            .sort((a, b) => {
              const aHas = (a.messageCount ?? 0) > 0 ? 0 : 1;
              const bHas = (b.messageCount ?? 0) > 0 ? 0 : 1;
              if (aHas !== bHas) return aHas - bHas;
              return a.updatedAt < b.updatedAt ? 1 : -1;
            })[0];
        if (fallbackCandidate) {
          const needsPatch = fallbackCandidate.kind !== 'main' || isGenericTitle(fallbackCandidate.title);
          if (ctx.harnessStore && needsPatch) {
            const nextTitle = isGenericTitle(fallbackCandidate.title) ? (body.title ?? '外贸主对话') : fallbackCandidate.title;
            await ctx.harnessStore.updateThread(fallbackCandidate.id, {
              kind: 'main',
              title: nextTitle,
            });
            fallbackCandidate.kind = 'main';
            fallbackCandidate.title = nextTitle;
          }
          return reply.code(200).send({ thread: fallbackCandidate, reused: true });
        }
      }
    }

    const defaultTitle = body.title ?? (inferredKind === 'main' ? '外贸主对话' : undefined);
    const thread = await ctx.runtime.createThread({
      ...(defaultTitle ? { title: defaultTitle } : {}),
      ...(company ? { companyId: company.id } : {}),
      kind: inferredKind,
      ...(inferredPageKey ? { pageKey: inferredPageKey } : {}),
      tenantId: request.user.tenantId,
      userId: request.user.userId,
    });
    await ctx.repository.appendAudit(request.user, {
      action: 'thread.created',
      entityType: 'thread',
      entityId: thread.id,
      after: { title: thread.title, companyId: company?.id ?? null, kind: thread.kind ?? 'main', pageKey: thread.pageKey ?? null },
    });
    return reply.code(201).send({ thread, reused: false });
  });

  app.patch('/api/v1/threads/:threadId', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { threadId } = z.object({ threadId: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        title: z.string().trim().min(1).max(120).optional(),
        category: z.enum(['profile', 'market', 'customer', 'autopilot', 'general']).optional(),
      })
      .parse(request.body ?? {});
    const thread = await requireThread(ctx, threadId, request.user.tenantId);
    if (!ctx.harnessStore) throw new Error('会话存储未配置');
    await ctx.harnessStore.updateThread(thread.id, {
      ...(body.title ? { title: body.title } : {}),
      ...(body.category ? { category: body.category } : {}),
    });
    const updated = await ctx.runtime.getThread(thread.id);
    return { thread: updated ?? thread };
  });

  // 批次 D 统一调查入口（方案 6.1）：对话/市场页/托管共用同一启动服务——
  // 按钮入口真实进入新调查循环（非旧勘探管道），相同目标复用语义跨入口一致。
  app.post('/api/v1/companies/:companyId/investigations', { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await ctx.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const body = z
      .object({
        goal: z.string().trim().min(4).max(300),
        countryCode: z.string().trim().min(2).max(3).optional(),
        productName: z.string().trim().max(160).optional(),
        industryLabel: z.string().trim().max(100).optional(),
        forceNew: z.boolean().optional(),
        additionalConstraint: z.string().trim().max(400).optional(),
      })
      .parse(request.body ?? {});
    const launched = await startInvestigationLoop({ repository: ctx.repository, runtime: ctx.runtime }, request.user, companyId, {
      goal: body.goal,
      ...(body.countryCode ? { countryCode: body.countryCode } : {}),
      ...(body.productName ? { productName: body.productName } : {}),
      ...(body.industryLabel ? { industryLabel: body.industryLabel } : {}),
      ...(body.forceNew ? { forceNew: body.forceNew } : {}),
      ...(body.additionalConstraint ? { additionalConstraint: body.additionalConstraint } : {}),
    });
    reply.code(201);
    return launched;
  });

  app.post('/api/v1/threads/:threadId/compact', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { threadId } = z.object({ threadId: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        topicLabel: z.string().trim().min(1).max(60).optional(),
      })
      .parse(request.body ?? {});
    await requireThread(ctx, threadId, request.user.tenantId);
    const result = await ctx.runtime.compactThread(threadId, {
      mode: 'manual',
      keepRecentTurns: 0,
      ...(body.topicLabel ? { topicLabel: body.topicLabel } : {}),
    });
    if (result.compacted) {
      await ctx.repository.appendAudit(request.user, {
        action: 'thread.compacted',
        entityType: 'thread',
        entityId: threadId,
        after: {
          mode: 'manual',
          coveredThroughSeq: result.checkpoint?.coveredThroughSeq ?? 0,
          compactedTurns: result.checkpoint?.compactedTurns ?? 0,
        },
      });
    }
    return {
      ok: true,
      compacted: result.compacted,
      checkpoint: result.checkpoint,
      message: result.compacted ? '已整理前情记忆，可直接开启新话题' : '当前暂无需要整理的对话内容',
    };
  });

  app.post('/api/v1/threads/cleanup-empty', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const body = z.object({ companyId: z.string().uuid().optional() }).parse(request.body ?? {});
    if (!ctx.harnessStore) throw new Error('会话存储未配置');
    const all = await ctx.runtime.listThreads({ tenantId: request.user.tenantId });
    const scoped = all.filter((t) => t.status === 'active' && (!body.companyId || t.companyId === body.companyId));
    // 1) 所有空的历史专题（kind === 'topic' 且 0 条发言）一律归档；
    // 2) 同企业同 pageKey 的重复空页面协助会话，优先保留有消息的（再按最新更新时间），其余空壳归档。
    const pageAssistByKey = new Map<string, Thread[]>();
    const toArchive: Thread[] = [];
    for (const thread of scoped) {
      if (thread.kind === 'page_assist' || thread.title.endsWith('· 页面协助')) {
        const key = `${thread.companyId ?? ''}:${thread.pageKey ?? inferPageKeyFromTitle(thread.title)}`;
        const bucket = pageAssistByKey.get(key) ?? [];
        bucket.push(thread);
        pageAssistByKey.set(key, bucket);
        continue;
      }
      if (thread.kind !== 'main' && (thread.messageCount ?? 0) === 0) {
        toArchive.push(thread);
      }
    }
    for (const bucket of pageAssistByKey.values()) {
      bucket.sort((a, b) => {
        const aHas = (a.messageCount ?? 0) > 0 ? 0 : 1;
        const bHas = (b.messageCount ?? 0) > 0 ? 0 : 1;
        if (aHas !== bHas) return aHas - bHas;
        return a.updatedAt < b.updatedAt ? 1 : -1;
      });
      for (const extra of bucket.slice(1)) {
        if ((extra.messageCount ?? 0) === 0) toArchive.push(extra);
      }
    }
    const now = new Date().toISOString();
    for (const thread of toArchive) {
      await ctx.harnessStore.updateThread(thread.id, { status: 'archived', updatedAt: now });
    }
    if (toArchive.length > 0) {
      await ctx.repository.appendAudit(request.user, {
        action: 'thread.cleanup_empty',
        entityType: 'company',
        entityId: body.companyId ?? null,
        after: { archivedCount: toArchive.length },
      });
    }
    return { ok: true, archivedCount: toArchive.length, message: `已清理 ${toArchive.length} 条空会话` };
  });

  // 游标窗口（2026-12-24 实弹驱动改造）：无参数保持全量回放兼容；
  // limit/beforeSeq 启用分页——主对话数月累计事件全量回放 1MB+/次切换的无界增长收口。
  // hasMore+oldestSeq 供前端「加载更早」续翻；seq 为线程内单调游标。
  app.get('/api/v1/threads/:threadId/events', { preHandler: authenticate }, async (request) => {
    const { threadId } = z.object({ threadId: z.string().uuid() }).parse(request.params);
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).optional(),
        beforeSeq: z.coerce.number().int().positive().optional(),
      })
      .parse(request.query ?? {});
    await requireThread(ctx, threadId, request.user.tenantId);
    if (query.limit == null) {
      return { events: await ctx.runtime.listEvents(threadId) };
    }
    // 多取 1 条判定 hasMore——窗口外是否还有更早事件，不另发 count 查询。
    const rows = await ctx.runtime.listEvents(threadId, {
      limit: query.limit + 1,
      ...(query.beforeSeq != null ? { beforeSeq: query.beforeSeq } : {}),
    });
    const hasMore = rows.length > query.limit;
    const events = hasMore ? rows.slice(rows.length - query.limit) : rows;
    return { events, hasMore, oldestSeq: events[0]?.seq ?? null };
  });

  // AI 成本放大闸（安全终审 Wave 1）：每条消息驱动一个 agent 回合（多次模型调用）——
  // 被盗票根无限制发消息=无限烧费。20 条/分/票根对人类会话极宽限，对脚本放大是硬顶。
  app.post(
    '/api/v1/threads/:threadId/messages',
    {
      preHandler: requireRole(...writeRoles),
      config: {
        rateLimit: {
          max: ctx.env?.RATE_LIMIT_MESSAGES_MAX ?? 20,
          timeWindow: '1 minute',
          keyGenerator: rateLimitIdentityKey,
          errorResponseBuilder: rateLimitErrorBuilder('发送过于频繁，请稍候片刻再继续'),
        },
      },
    },
    async (request, reply) => {
      const { threadId } = z.object({ threadId: z.string().uuid() }).parse(request.params);
      const body = z
        .object({ content: z.string().trim().min(1, '请输入消息内容').max(20_000), page: pageReferenceSchema.optional() })
        .parse(request.body);
      const currentThread = await requireThread(ctx, threadId, request.user.tenantId);
      await assertThreadWriteAuthority(request.user, currentThread);
      await bindDefaultCompany(ctx, request.user, threadId);
      const refreshedThread = (await ctx.runtime.getThread(threadId)) ?? currentThread;
      const reference = body.page ? await pageReference(ctx.repository, request.user, refreshedThread.companyId, body.page) : undefined;
      const result = await ctx.runtime.postMessage(threadId, body.content, reference);
      if (ctx.harnessStore) {
        const category = inferThreadCategory(body.content);
        const patch: Partial<Pick<Thread, 'title' | 'category'>> = {};
        if (refreshedThread.kind !== 'page_assist') {
          if (isGenericTitle(refreshedThread.title)) {
            patch.title = refreshedThread.kind === 'main' ? '外贸主对话' : deriveAutoTitle(body.content);
          }
          if (category !== 'general' || !refreshedThread.category) {
            patch.category = category;
          }
        }
        if (Object.keys(patch).length > 0) {
          await ctx.harnessStore.updateThread(threadId, patch).catch(() => undefined);
        }
      }
      return reply.code(result.steered ? 200 : 202).send(result);
    },
  );

  app.post('/api/v1/threads/:threadId/steer', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { threadId } = z.object({ threadId: z.string().uuid() }).parse(request.params);
    const body = z.object({ content: z.string().trim().min(1).max(20_000) }).parse(request.body);
    const thread = await requireThread(ctx, threadId, request.user.tenantId);
    await assertThreadWriteAuthority(request.user, thread);
    await bindDefaultCompany(ctx, request.user, threadId);
    return ctx.runtime.steer(threadId, body.content);
  });

  app.post('/api/v1/threads/:threadId/cancel', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { threadId } = z.object({ threadId: z.string().uuid() }).parse(request.params);
    const thread = await requireThread(ctx, threadId, request.user.tenantId);
    await assertThreadWriteAuthority(request.user, thread);
    await ctx.runtime.cancel(threadId);
    await ctx.repository.appendAudit(request.user, { action: 'thread.cancelled', entityType: 'thread', entityId: threadId });
    return { ok: true, message: '当前运行已取消' };
  });

  app.post('/api/v1/threads/:threadId/archive', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { threadId } = z.object({ threadId: z.string().uuid() }).parse(request.params);
    const thread = await requireThread(ctx, threadId, request.user.tenantId);
    await assertThreadWriteAuthority(request.user, thread);
    if (!ctx.harnessStore) throw new Error('会话存储未配置');
    // 归档前主动中止正在运行的任务并释放待审批项，防止孤儿 run 在后台继续跑或残留挂起状态
    await ctx.runtime.cancel(thread.id).catch(() => undefined);
    if (thread.companyId) await reconcileQuestions(ctx.repository, request.user, thread.companyId, ctx.workflowRunner, thread.id);
    await ctx.harnessStore.updateThread(thread.id, { status: 'archived', updatedAt: new Date().toISOString() });
    await ctx.repository.appendAudit(request.user, { action: 'thread.archived', entityType: 'thread', entityId: thread.id });
    return { ok: true, message: '会话已归档' };
  });

  app.post('/api/v1/approvals/:approvalId/decision', { preHandler: requireRole(...reviewRoles) }, async (request) => {
    const params = z.object({ approvalId: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        decision: z.enum(['approved', 'rejected']),
        edits: z.record(z.string(), z.unknown()).optional(),
        reason: z.string().max(1000).optional(),
      })
      .parse(request.body);
    const approval = await ctx.runtime.getApproval(params.approvalId);
    if (!approval) throw new AppError(404, 'APPROVAL_NOT_FOUND', '审批不存在');
    const thread = await requireThread(ctx, approval.threadId, request.user.tenantId);
    if (thread.status !== 'active') throw new AppError(409, 'THREAD_ARCHIVED', '会话已归档，无法继续执行');
    if (approval.tool === 'claim_decide') {
      if (!['OWNER', 'ADMIN', 'REVIEWER'].includes(request.user.role)) throw new AppError(403, 'FORBIDDEN', '当前角色无权复核企业事实');
    } else {
      if (!writeRoles.includes(request.user.role)) throw new AppError(403, 'FORBIDDEN', '当前角色无权审批该写操作');
      await assertThreadWriteAuthority(request.user, thread);
    }
    if (
      ['relationship_care_change', 'buyer_plan_change', 'procurement_watch_change', 'procurement_reference_add'].includes(approval.tool) &&
      (thread.userId !== request.user.userId || body.edits)
    )
      throw new AppError(409, 'PLAN_APPROVAL_CHANGED', '请由计划发起人在原对话确认。如需调整，请拒绝后重新设置');
    await ctx.runtime.resolveApproval(params.approvalId, body);
    await ctx.repository.appendAudit(request.user, {
      action: 'thread.approval_decided',
      entityType: 'approval',
      entityId: approval.id,
      after: { tool: approval.tool, decision: body.decision, threadId: thread.id },
    });
    return { ok: true, approvalId: params.approvalId, decision: body.decision };
  });

  // 动作级角色矩阵（对齐旧路由）：
  // - 断言复核：OWNER/ADMIN/REVIEWER（旧 profile.js 明确不含 OPERATOR）；
  // - 复核类动作（草稿/内容/复盘）与客户核验任务：writeRoles + REVIEWER；
  // - 复制、执行登记、跟进完成及其余写动作：writeRoles。
  const claimReviewActions = new Set(['approve-claim', 'reject-claim', 'set-public-search-term']);
  // 动作键必须与 handlers 表对齐：客户核验任务的真实键是 complete-task
  //（旧 customer-workspace.js customer-tasks/:taskId/decision 允许 REVIEWER）。
  const reviewerAllowedActions = new Set(['review-draft', 'complete-task', 'decide-review-action']);
  const adminOnlyActions = new Set(['register-integration']);
  app.post('/api/v1/ui-actions', { preHandler: requireRole(...reviewRoles) }, async (request) => {
    const body = z
      .object({
        inlineReview: z.boolean().optional(),
        blockId: z.string().optional(),
        threadId: z.string().uuid().optional(),
        action: z.string().min(1),
        payload: z.record(z.string(), z.unknown()).default({}),
      })
      .parse(request.body) as UiActionBody;
    const contentTransition = body.action === 'transition-content' ? str(body.payload['action']) : '';
    const reviewerCanExecute =
      reviewerAllowedActions.has(body.action) || (body.action === 'transition-content' && contentTransition !== 'export');
    if (claimReviewActions.has(body.action)) {
      if (!['OWNER', 'ADMIN', 'REVIEWER'].includes(request.user.role)) throw new AppError(403, 'FORBIDDEN', '无权执行此操作');
    } else if (adminOnlyActions.has(body.action)) {
      if (!['OWNER', 'ADMIN'].includes(request.user.role)) throw new AppError(403, 'FORBIDDEN', '无权执行此操作');
    } else if (reviewerCanExecute) {
      if (!reviewRoles.includes(request.user.role)) throw new AppError(403, 'FORBIDDEN', '无权执行此操作');
    } else if (!writeRoles.includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', '无权执行此操作');
    }
    const thread = body.threadId ? await requireThread(ctx, body.threadId, request.user.tenantId) : null;
    const handler = handlers(ctx)[body.action];
    if (!handler) throw new AppError(404, 'UI_ACTION_NOT_FOUND', `未知的界面动作「${body.action}」`);
    const result = await handler({ body, principal: request.user, thread });
    // 块身份稳定化：replaceBlockId 语义即身份连续——替换块必须复用原块 id。
    // 前端以 block.id 派生 React key，若每次原地更新都换随机 id，整卡会被卸载重挂载
    //（details 折叠态灭失、组件内交互态清零、浏览器滚动锚定失效——复核体验抖动之根）。
    const updates = result.updates?.map((update) =>
      update.replaceBlockId ? { ...update, block: { ...update.block, id: update.replaceBlockId } } : update,
    );
    // 内嵌复核卡由父任务重新读取，保留线程归属检查，避免向时间线重复追加整张卡。
    if (!(body.inlineReview && claimReviewActions.has(body.action))) await persistAndEmitUpdates(body.threadId, updates);
    let followUpRun: { runId?: string; steered?: boolean } | undefined;
    let finalMessage = result.message;
    if (result.followUpMessage) {
      if (!thread || thread.status !== 'active') {
        finalMessage = `${finalMessage}（当前未关联活跃对话，未自动触发助手继续执行）`;
      } else {
        try {
          const posted = await ctx.runtime.postMessage(thread.id, result.followUpMessage);
          followUpRun = { runId: posted.run.id, steered: posted.steered };
          if (posted.steered && ['waiting_approval', 'waiting_tool'].includes(posted.run.status)) {
            finalMessage = `${finalMessage}（已记录您的提交，当前有待审批或后台任务，完成后将自动接续处理）`;
          }
        } catch {
          // 线程正在结束或模型暂不可用时不影响回执落盘
        }
      }
    }
    const first = updates?.[0];
    return {
      ok: true,
      message: finalMessage,
      ...(result.data !== undefined ? { data: result.data } : {}),
      ...(updates ? { updates } : {}),
      ...(followUpRun ? { followUpRun } : {}),
      ...(first ? { block: first.block, ...(first.replaceBlockId ? { replaceBlockId: first.replaceBlockId } : {}) } : {}),
    };
  });

  // SSE：v1 推送规范 AgentEvent；以事件 seq 为 Last-Event-ID 游标，先订阅再回放以消除窗口竞态。
  app.get('/api/v1/threads/:threadId/stream', { preHandler: authenticate }, async (request, reply) => {
    const { threadId } = z.object({ threadId: z.string().uuid() }).parse(request.params);
    await requireThread(ctx, threadId, request.user.tenantId);
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown, id?: number | string) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      if (id !== undefined) reply.raw.write(`id: ${id}\n`);
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const rawLastHeader = request.headers['last-event-id'];
    const rawLastQuery = (request.query as Record<string, unknown> | undefined)?.['lastEventId'];
    const parsedLast = Number(rawLastHeader ?? rawLastQuery ?? 0);
    const lastEventId = Number.isFinite(parsedLast) && parsedLast > 0 ? Math.floor(parsedLast) : 0;

    let replaying = true;
    let maxSentSeq = lastEventId;
    const liveBuffer: Array<{ event: string; data: unknown; seq?: number }> = [];
    const emitOrBuffer = (event: string, data: unknown, seq?: number) => {
      if (replaying) {
        liveBuffer.push({ event, data, ...(seq !== undefined ? { seq } : {}) });
        return;
      }
      if (seq !== undefined) {
        if (seq <= maxSentSeq) return;
        maxSentSeq = seq;
      }
      send(event, data, seq);
    };

    const unsubscribe = ctx.runtime.subscribe(threadId, (event, seq) => emitOrBuffer(event.type, event, seq));
    const unsubscribeWorkflow = ctx.workflowUiBinder?.subscribe(threadId, (event) => emitOrBuffer(event.type, event)) ?? (() => undefined);
    let actionSet = actionListeners.get(threadId);
    if (!actionSet) {
      actionSet = new Set();
      actionListeners.set(threadId, actionSet);
    }
    const actionListener = (event: AgentEvent) => emitOrBuffer(event.type, event);
    actionSet.add(actionListener);

    let closed = false;
    const heartbeat = setInterval(() => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
    }, 15_000);
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeWorkflow();
      actionSet.delete(actionListener);
      if (actionSet.size === 0) actionListeners.delete(threadId);
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    request.raw.on('close', cleanup);

    try {
      const existing = await ctx.runtime.listEvents(threadId, { sinceSeq: lastEventId });
      if (!closed) {
        let replayedCount = 0;
        for (const item of existing) {
          if (item.seq <= lastEventId) continue;
          const agentEvent = translateEvent(item);
          if (agentEvent) {
            send(agentEvent.type, agentEvent, item.seq);
            replayedCount += 1;
          }
          if (item.seq > maxSentSeq) maxSentSeq = item.seq;
        }
        replaying = false;
        for (const buffered of liveBuffer.splice(0)) {
          if (buffered.seq !== undefined && buffered.seq <= maxSentSeq) continue;
          if (buffered.seq !== undefined) maxSentSeq = buffered.seq;
          send(buffered.event, buffered.data, buffered.seq);
        }
        send('ready', { threadId, replayed: replayedCount, lastSeq: maxSentSeq });
      }
    } catch {
      cleanup();
    }
    return reply;
  });
}
