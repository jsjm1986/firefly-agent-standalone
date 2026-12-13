import { readProcurementFindings, type DeferredToolOutcome } from '@firefly/shared';
import type { Thread } from '@firefly/harness';
import type { WorkflowRunner, WorkflowRunSnapshot } from '../workflows/runner.js';

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function project(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.slice(0, 450);
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 5) return undefined;
  if (Array.isArray(value)) return value.slice(0, depth < 2 ? 12 : 5).map((item) => project(item, depth + 1));
  return Object.fromEntries(
    Object.entries(record(value))
      .filter(([key]) => !/token|password|storageKey|sourceText|extractedText|tenantId|originalText/i.test(key))
      .slice(0, 24)
      .map(([key, entry]) => [key, project(entry, depth + 1)]),
  );
}

/** Retain business identifiers and summaries required by the next tool decision. */
export function workflowResultForAgent(run: WorkflowRunSnapshot): Record<string, unknown> {
  const result = record(run.output);
  const analysis = record(result.analysis);
  const job = record(result.job);
  const base = { workflow: run.workflow, runId: run.runId, status: run.status };
  if (run.workflow === 'profile_analysis') {
    const claims = Array.isArray(result.claims) ? result.claims.map(record) : [];
    return {
      ...base,
      result: project(result),
      clarificationRunId: result.clarificationRunId,
      evidenceCount: claims.filter((c) => c.evidenceSourceId && c.evidenceExcerpt).length,
      totalClaims: claims.length,
      ...(result.clarificationRunId ? { next: '问题卡已安排，先看本次待复核信息和原文，不需重复发起澄清。' } : {}),
    };
  }
  if (run.workflow === 'market_research') {
    const sources = Array.isArray(result.evidence) ? result.evidence.map(record) : [];
    return {
      ...base,
      sources: sources.length,
      checked: sources.filter((e) => e.verifiedAt && e.sourceExcerpt).length,
      analysis: {
        provider: analysis.modelProvider,
        summary: project(record(analysis.analysis).executiveSummary),
        procurementResearch: project(readProcurementFindings(record(analysis.analysis).procurementResearch)),
        procurementCoverage: project(record(analysis.analysis).procurementCoverage),
        sourceStatus: record(analysis.analysis).sourceStatus,
        limitations: project(record(analysis.analysis).limitations),
        id: analysis.id,
        version: analysis.version,
        scope: project(analysis.scope),
        priorityCountries: project(record(analysis.analysis).priorityCountries),
      },
    };
  }
  if (run.workflow === 'buyer_discovery' || run.workflow === 'buyer_development' || run.workflow === 'buyer_enrichment') {
    if (result.status === 'needs_input') return { ...base, ...result };
    const reused = Array.isArray(result.reusedBatches)
      ? result.reusedBatches.flatMap((batch) => {
          const leads = record(batch).leads;
          return Array.isArray(leads) ? leads : [];
        })
      : [];
    const leads = [...reused, ...(Array.isArray(result.leads) ? result.leads : [])];
    return {
      ...base,
      job: { id: job.id, marketAnalysisId: job.marketAnalysisId },
      count: leads.length,
      reusedReport: result.reusedReport,
      reusedCount: reused.length,
      warning: result.warning ?? result.sourceWarning,
      leads: leads.slice(0, 20).map((value) => {
        const lead = record(value);
        return {
          id: lead.id,
          jobId: lead.discoveryJobId,
          legalName: lead.legalName,
          countryCode: lead.countryCode,
          buyerType: lead.buyerType,
          sourceQuality: project(record(lead.profile).sourceQuality),
          procurementResearch: project(readProcurementFindings(record(lead.profile).procurementResearch).slice(0, 5)),
          verifiedContacts: Array.isArray(lead.contacts)
            ? lead.contacts.filter((c) => record(c).verificationStatus === 'VERIFIED').length
            : 0,
          publicContactsPendingVerification: Array.isArray(lead.contacts)
            ? lead.contacts.filter((contact) => record(contact).verificationStatus === 'PUBLIC_SOURCE').length
            : 0,
          fitScore: lead.fitScore,
          intentScore: lead.intentScore,
          rationale: project(record(lead.profile).fitAnalysis),
        };
      }),
    };
  }
  if (result.draft) {
    const draft = record(result.draft);
    return {
      ...base,
      ...(result.assessment ? { assessment: project(result.assessment) } : {}),
      ...(result.inquiry ? { inquiry: project(result.inquiry) } : {}),
      ...(result.reused ? { reused: true } : {}),
      draft: {
        id: draft.id,
        customerId: draft.customerId,
        conversationId: draft.conversationId,
        status: draft.status,
        subject: project(draft.subject),
        channelId: draft.channelId,
        basisMessageId: draft.basisMessageId,
      },
    };
  }
  if (run.workflow === 'outreach_batch') {
    const items = Array.isArray(result.items) ? result.items.map(record) : [];
    return {
      ...base,
      batchId: result.batchId,
      summary: result.summary,
      drafts: items.map((item) => {
        const draft = record(item.draft);
        return { id: draft.id, customerId: draft.customerId, status: draft.status };
      }),
      skipped: project(result.skipped),
    };
  }
  if (run.workflow === 'mailbox_triage') {
    const drafts = Array.isArray(result.drafts) ? result.drafts.map(record) : [];
    const reused = Array.isArray(result.reusedDrafts) ? result.reusedDrafts.map(record) : [];
    return {
      ...base,
      imported: result.imported,
      unmatched: result.unmatched,
      failed: result.failed,
      dueFollowUps: result.dueFollowUps,
      drafts: [...drafts, ...reused].map((draft) => ({
        id: draft.id,
        customerId: draft.customerId,
        status: draft.status,
        subject: project(draft.subject),
      })),
      reused: reused.length,
      skipped: project(result.skipped),
    };
  }
  if (run.workflow === 'prepare_rfq')
    return { ...base, inquiry: project(result.inquiry), assessment: project(result.assessment), opportunity: project(result.opportunity) };
  return { ...base, result: project(result) };
}

async function scopedRun(runner: WorkflowRunner, thread: Thread, runId: string): Promise<WorkflowRunSnapshot | null> {
  try {
    const run = await runner.queryRun(runId);
    const input = record(run.input);
    if (run.tenantId !== thread.tenantId || input.threadId !== thread.id || input.userId !== thread.userId) return null;
    return run;
  } catch (error) {
    if ((error as { code?: string })?.code === 'RUN_NOT_FOUND' || (error instanceof Error && error.message === '工作流运行不存在'))
      return null;
    throw error;
  }
}

export async function resolveDeferredWorkflow(
  runner: WorkflowRunner,
  thread: Thread,
  runId: string,
  projectCompletion?: (run: WorkflowRunSnapshot) => Promise<void>,
): Promise<DeferredToolOutcome> {
  const run = await scopedRun(runner, thread, runId);
  if (!run) return { status: 'failed', message: '找不到当前会话的后台任务' };
  if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') await projectCompletion?.(run);
  if (run.status === 'completed')
    return {
      status: 'completed',
      summary: record(run.output).status === 'needs_input' ? '进度已保存，等待补充资料或确认' : '后台任务已完成',
      output: workflowResultForAgent(run),
    };
  if (run.status === 'failed' || run.status === 'cancelled') {
    return { status: 'failed', message: run.error ?? (run.status === 'cancelled' ? '后台任务已取消' : '后台任务失败') };
  }
  return { status: 'pending' };
}

export async function cancelDeferredWorkflow(runner: WorkflowRunner, thread: Thread, runId: string): Promise<void> {
  if (await scopedRun(runner, thread, runId)) await runner.cancelRun(runId);
}
