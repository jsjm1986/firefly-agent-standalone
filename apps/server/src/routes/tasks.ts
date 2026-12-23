/**
 * 中央任务清单（BE-09）：durable 后台任务的租户级投影视图。
 * 此前 Monitor「后台运行任务」面板无语义任务实体可查——三条固定卡片不反映
 * 真实运行。本端点不做新执行引擎，只是把 durable_runs 投影为统一任务视图；
 * 运行详情仍走 queryRun/进度卡锚点，重试与取消复用既有端点。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { workflowLabel } from '../workflows/workflow-labels.js';
import type { WorkflowRunner, WorkflowRunStatus } from '../workflows/runner.js';
import type { Repository } from '../db/types.js';
import { authenticate, requireRole, writeRoles, adminRoles } from '../auth/index.js';

export type TaskRoutesContext = {
  workflowRunner?: WorkflowRunner;
  repository?: Repository;
};

const querySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

const ACTIVE: WorkflowRunStatus[] = ['queued', 'running', 'sleeping', 'waiting'];
const stepSeqOf = (seq: number) => (seq > 0 ? seq : 0);

/**
 * 业务护栏失败签名（修复 #3）——与各 throw 现场一一对应：
 * definitions.ts outreach_generate load-context 的 409 族（EXISTING_CONVERSATION/CUSTOMER_DISQUALIFIED/
 * CUSTOMER_NOT_READY/CHANNEL_NOT_READY/APPROVED_CLAIM_REQUIRED/PROFILE_REQUIRED）。
 * 这些是业务门槛的正确拦截（反骚扰/就绪闸），不是系统故障；签名漂移风险已记录——
 * 护栏文案变更时须同步本表（测试 task-guardrail-classification 锁死族系）。
 */
const GUARDRAIL_ERROR_SIGNATURES = [
  '客户已有沟通记录',
  '该客户已有最新往来',
  '已有活跃商机',
  '已有同渠道草稿',
  '拟稿期间收到新消息',
  '已被排除，不能生成',
  '尚未通过工作库核验',
  '渠道尚未确认',
  '至少需要一条已批准企业事实',
  '请先生成企业画像',
  // conversation_reply / assertContact 族（customer-verification.ts + definitions.ts 回复链）——
  // 列上线前存量行的回落判别；新行由 error_kind 列直接分类，不再依赖本表。
  '请使用本次来信的原渠道回复',
  '客户仍在培育期',
  '已暂停联系至',
  '已停止联系',
  '客户已排除',
  '请先完成客户核验',
  '项核验任务未完成',
  '请先核对客户身份',
  '请重新核对该客户的联系渠道',
];

export function failureKindOf(error: string | null, errorKind?: 'business' | 'system' | null): 'guardrail' | 'system' | null {
  if (!error) return null;
  // error_kind 列是失败一刻引擎判定的权威分类（isPermanentBusinessError 同源）——优先于文案签名。
  if (errorKind === 'business') return 'guardrail';
  if (errorKind === 'system') return 'system';
  // 存量行（列上线前）回落签名表；漂移风险同上，随时间自然消亡。
  return GUARDRAIL_ERROR_SIGNATURES.some((sig) => error.includes(sig)) ? 'guardrail' : 'system';
}

/** 单行投影（导出供测试直测）：死信标注=自动重试机制已放弃，区别于可重试的普通失败。 */
export function projectRunSummary(run: {
  runId: string;
  workflow: string;
  status: WorkflowRunStatus;
  error: string | null;
  errorKind?: 'business' | 'system' | null;
  stepSeq: number;
  wakeAt: string | null;
  createdAt: string;
  updatedAt: string;
}) {
  return {
    runId: run.runId,
    workflow: run.workflow,
    label: workflowLabel(run.workflow),
    status: run.status,
    active: ACTIVE.includes(run.status),
    error: run.error,
    stepSeq: stepSeqOf(run.stepSeq),
    wakeAt: run.wakeAt,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    cancellable: ACTIVE.includes(run.status),
    retryable: run.status === 'failed',
    deadLetter: run.status === 'failed' && typeof run.error === 'string' && run.error.includes('重试次数耗尽'),
    // 失败性质重分类：护栏拦截（业务正确行为）与系统故障分野——前端据此中性化呈现
    failureKind: run.status === 'failed' ? failureKindOf(run.error, run.errorKind) : null,
  };
}

export function registerTaskRoutes(app: FastifyInstance, context: TaskRoutesContext): void {
  app.get('/api/v1/tasks', { preHandler: authenticate }, async (request) => {
    const principal = request.user;
    const { limit } = querySchema.parse(request.query ?? {});
    const runs = (await context.workflowRunner?.listRuns?.(principal.tenantId, { limit })) ?? [];
    const tasks = runs.map(projectRunSummary);
    return {
      tasks,
      counts: {
        active: tasks.filter((t) => t.active).length,
        failed: tasks.filter((t) => t.status === 'failed').length,
        deadLetter: tasks.filter((t) => t.deadLetter).length,
        total: tasks.length,
      },
    };
  });

  // 任务分解详情（BE-09 深化）：步骤序列/状态/尝试次数/错误——中央视角此前只有 stepSeq 数字。
  app.get('/api/v1/tasks/:runId', { preHandler: authenticate }, async (request) => {
    const principal = request.user;
    const { runId } = z.object({ runId: z.string().min(1) }).parse(request.params);
    const runner = context.workflowRunner;
    if (!runner) throw new AppError(503, 'WORKFLOW_UNAVAILABLE', '任务引擎不可用');
    const snapshot = await runner.queryRun(runId).catch(() => null);
    if (!snapshot || snapshot.tenantId !== principal.tenantId) throw new AppError(404, 'TASK_NOT_FOUND', '任务不存在');
    return {
      ...projectRunSummary({
        runId: snapshot.runId,
        workflow: snapshot.workflow,
        status: snapshot.status,
        error: snapshot.error,
        errorKind: snapshot.errorKind ?? null,
        stepSeq: snapshot.steps?.length ?? snapshot.completedSteps.length,
        wakeAt: null,
        createdAt: snapshot.createdAt,
        updatedAt: snapshot.updatedAt,
      }),
      currentStep: snapshot.currentStep,
      steps: (snapshot.steps ?? [])
        .filter((st) => !st.internal)
        .map((st) => ({ seq: st.seq, name: st.name, status: st.status, attempts: st.attempts, error: st.error })),
    };
  });

  // 取消无需线程上下文（完成/中止汇报仍回到源线程），但必须先验租户归属——
  // runner.cancelRun 本身不校验租户。
  app.post('/api/v1/tasks/:runId/cancel', { preHandler: authenticate }, async (request) => {
    const principal = request.user;
    const { runId } = z.object({ runId: z.string().min(1) }).parse(request.params);
    const runner = context.workflowRunner;
    if (!runner) throw new AppError(503, 'WORKFLOW_UNAVAILABLE', '任务引擎不可用');
    const snapshot = await runner.queryRun(runId).catch(() => null);
    if (!snapshot || snapshot.tenantId !== principal.tenantId) throw new AppError(404, 'TASK_NOT_FOUND', '任务不存在');
    if (!ACTIVE.includes(snapshot.status)) {
      return { runId, status: snapshot.status, alreadyTerminal: true, message: '任务已结束，无需取消' };
    }
    await runner.cancelRun(runId);
    return { runId, status: 'cancelled', alreadyTerminal: false, message: '已取消；若有在途步骤，完成时会在原对话如实汇报' };
  });

  // ---- 全租户急停（BE-06 两级急停的租户级；单任务级即上方 cancel 端点）----
  // engaged 期间：托管巡检入口止步、dispatchApprovalDraft 硬阻断一切外发（含人工批示执行），
  // 在途活跃任务全部取消并出具回执。engage/lift 均留审计。

  app.get('/api/v1/emergency-stop', { preHandler: authenticate }, async (request) => {
    const repo = context.repository;
    if (!repo) throw new AppError(503, 'REPOSITORY_UNAVAILABLE', '存储不可用');
    const stop = await repo.getTenantEmergencyStop(request.user);
    return { engaged: Boolean(stop), stop };
  });

  app.post('/api/v1/emergency-stop', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const principal = request.user;
    const repo = context.repository;
    if (!repo) throw new AppError(503, 'REPOSITORY_UNAVAILABLE', '存储不可用');
    const body = z.object({ reason: z.string().trim().min(1).max(300).optional() }).parse(request.body ?? {});
    const stop = await repo.engageTenantEmergencyStop(principal, { reason: body.reason });
    // 在途任务全部停止：逐条取消活跃 run，回执如实列出——文档验收标准「在途任务全部停止且有回执」。
    const runner = context.workflowRunner;
    const active = (await runner?.listRuns?.(principal.tenantId, { activeOnly: true })) ?? [];
    const targets = active.filter((r) => ACTIVE.includes(r.status));
    const cancelled: Array<{ runId: string; workflow: string; label: string }> = [];
    const failedToCancel: Array<{ runId: string; workflow: string; label: string; error: string }> = [];
    for (const run of targets) {
      try {
        await runner?.cancelRun?.(run.runId);
        cancelled.push({ runId: run.runId, workflow: run.workflow, label: workflowLabel(run.workflow) });
      } catch (err) {
        failedToCancel.push({
          runId: run.runId,
          workflow: run.workflow,
          label: workflowLabel(run.workflow),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    await repo.appendAudit(principal, {
      action: 'TENANT_EMERGENCY_STOP_ENGAGED',
      entityType: 'tenant',
      entityId: principal.tenantId,
      after: { reason: body.reason ?? null, cancelledRuns: cancelled.length, failedToCancel: failedToCancel.length },
    });
    return {
      engaged: true,
      stop,
      receipt: {
        cancelledRuns: cancelled,
        failedToCancel,
        note:
          failedToCancel.length === 0
            ? `急停已生效：${cancelled.length} 个在途任务已全部取消；巡检与外发即刻阻断。`
            : `急停已生效，但 ${failedToCancel.length} 个任务取消失败——请人工核查（详见 failedToCancel）。`,
      },
    };
  });

  app.delete('/api/v1/emergency-stop', { preHandler: requireRole(...adminRoles) }, async (request) => {
    const principal = request.user;
    const repo = context.repository;
    if (!repo) throw new AppError(503, 'REPOSITORY_UNAVAILABLE', '存储不可用');
    const before = await repo.getTenantEmergencyStop(principal);
    await repo.liftTenantEmergencyStop(principal);
    if (before) {
      await repo.appendAudit(principal, {
        action: 'TENANT_EMERGENCY_STOP_LIFTED',
        entityType: 'tenant',
        entityId: principal.tenantId,
        after: { engagedAt: before.engagedAt, reason: before.reason },
      });
    }
    return { engaged: false, wasEngaged: Boolean(before), message: before ? '急停已解除：巡检与外发恢复。' : '急停本就未生效，无需解除。' };
  });
}
