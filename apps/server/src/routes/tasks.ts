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

export function registerTaskRoutes(app: FastifyInstance, context: TaskRoutesContext): void {
  app.get('/api/v1/tasks', { preHandler: authenticate }, async (request) => {
    const principal = request.user;
    const { limit } = querySchema.parse(request.query ?? {});
    const runs = (await context.workflowRunner?.listRuns?.(principal.tenantId, { limit })) ?? [];
    const tasks = runs.map((run) => ({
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
    }));
    return {
      tasks,
      counts: {
        active: tasks.filter((t) => t.active).length,
        failed: tasks.filter((t) => t.status === 'failed').length,
        total: tasks.length,
      },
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
