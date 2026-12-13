import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { requireRole, writeRoles } from '../auth/index.js';
import { loadOutreachBatchBasis, OUTREACH_BATCH_WORKFLOW, outreachBatchInput, waitForOutreachBatch } from '../workflows/outreach-batch.js';
import type { WorkflowRunner } from '../workflows/runner.js';

type OutreachRoutesContext = { repository: Repository; workflowRunner: WorkflowRunner };

export async function registerOutreachRoutes(app: FastifyInstance, { repository, workflowRunner }: OutreachRoutesContext): Promise<void> {
  const base = '/api/v1/companies/:companyId/outreach-batches';
  const params = z.object({ companyId: z.string().uuid() });
  const write = requireRole(...writeRoles);

  // 兼容现有 REST 客户端，完成后仍返回草稿与跳过原因。
  app.post(base, { preHandler: write }, async (request, reply) => {
    const { companyId } = params.parse(request.params);
    const input = outreachBatchInput.parse(request.body ?? {});
    await loadOutreachBatchBasis(repository, request.user, companyId);
    const run = await workflowRunner.startWorkflow(
      OUTREACH_BATCH_WORKFLOW,
      {
        ...input,
        companyId,
        userId: request.user.userId,
        legacyRoute: true,
      },
      { tenantId: request.user.tenantId },
    );
    return reply.code(201).send(await waitForOutreachBatch(workflowRunner, run.runId));
  });

  app.get(base + '/:runId', { preHandler: write }, async (request) => {
    const { companyId, runId } = params.extend({ runId: z.string().uuid() }).parse(request.params);
    const run = await workflowRunner.queryRun(runId).catch(() => null);
    const input = run?.input as { companyId?: string } | undefined;
    if (!run || run.tenantId !== request.user.tenantId || run.workflow !== OUTREACH_BATCH_WORKFLOW || input?.companyId !== companyId) {
      throw new AppError(404, 'OUTREACH_BATCH_NOT_FOUND', '批量拟稿任务不存在');
    }
    return { runId, status: run.status, result: run.output, error: run.error };
  });
}
