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
import { authenticate } from '../auth/index.js';

export type TaskRoutesContext = {
  workflowRunner?: WorkflowRunner;
};

const querySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

const ACTIVE: WorkflowRunStatus[] = ['queued', 'running', 'sleeping', 'waiting'];
const stepSeqOf = (seq: number) => (seq > 0 ? seq : 0);

/** 单行投影（导出供测试直测）：死信标注=自动重试机制已放弃，区别于可重试的普通失败。 */
export function projectRunSummary(run: {
  runId: string;
  workflow: string;
  status: WorkflowRunStatus;
  error: string | null;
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
}
