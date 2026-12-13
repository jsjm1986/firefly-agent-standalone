import {
  CLARIFICATION_WORKFLOW,
  QUESTION_STEP,
  clarificationInput,
  clarificationResponse,
  clarificationSignal,
  type ProfileQuestion,
} from '../workflows/profile-clarification.js';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, notFound, type Principal } from '@firefly/shared';
import type { AgentRuntime, Thread } from '@firefly/harness';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import type { Repository } from '../db/types.js';
import { claimReviewListBlock, companyProfileSummaryBlock } from '../tools/ui-blocks.js';
import type { WorkflowRunner } from '../workflows/runner.js';
import {
  MATERIALS_REVIEW_STEP,
  MATERIALS_WORKFLOW,
  MAX_MATERIAL_FILE_BYTES,
  materialMimeType,
  isMaterialsArchive,
  materialsInput,
  materialsSelection,
  materialsSignalName,
  materialsTarget,
  materialsUrl,
  startCompanyMaterials,
  websiteMaterialsInput,
  type MaterialsInput,
  type MaterialsOutput,
  type MaterialsReview,
} from '../workflows/source-intake.js';
import type { UploadStorage } from './sources.js';

type Context = {
  repository: Repository;
  runtime: Pick<AgentRuntime<never>, 'getThread' | 'listEvents' | 'publishUiBlock'>;
  runner: WorkflowRunner;
  storage: UploadStorage;
  maxUploadBytes: number;
};

const threadParams = z.object({ threadId: z.string().uuid() });
const runParams = threadParams.extend({ runId: z.string().uuid() });
const revisionSchema = z.coerce.number().int().nonnegative();
const reviewBody = z.object({ revision: revisionSchema, target: materialsTarget, entryIds: materialsSelection });
const replacementParams = runParams.extend({ revision: revisionSchema, entryId: z.coerce.number().int().nonnegative() });
const write = requireRole(...writeRoles);

async function readUpload(request: FastifyRequest, limit: number, allowArchive: boolean) {
  try {
    const file = await request.file({ limits: { files: 1, fileSize: Math.min(limit, MAX_MATERIAL_FILE_BYTES) } });
    if (!file) throw new AppError(400, 'MATERIALS_FILE_REQUIRED', '请选择要上传的资料');
    const filename = basename(file.filename.replaceAll('\\', '/')).normalize('NFC');
    if (!filename || filename.length > 240 || /[\u0000-\u001f\u007f]/.test(filename)) {
      throw new AppError(400, 'MATERIALS_INVALID_NAME', '文件名称无效，请重命名后再上传');
    }
    if (!materialMimeType(filename) && !(allowArchive && isMaterialsArchive(filename))) {
      throw new AppError(415, 'MATERIALS_FILE_TYPE', '请上传 PDF、Word、Excel、文本或支持的图片，也可以将多份资料打包成 ZIP');
    }
    const data = await file.toBuffer();
    if (!data.length) throw new AppError(422, 'MATERIALS_FILE_EMPTY', '文件内容为空，请选择原件');
    return { filename, data };
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as { code?: string } | null)?.code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new AppError(413, 'SOURCE_FILE_TOO_LARGE', '文件超过上传上限，请拆分后再上传');
    }
    throw new AppError(400, 'MATERIALS_UPLOAD_INVALID', '无法读取上传文件，请重新选择');
  }
}

async function threadOf(ctx: Context, principal: Principal, threadId: string, active = false): Promise<Thread> {
  const thread = await ctx.runtime.getThread(threadId);
  if (!thread || thread.tenantId !== principal.tenantId) throw notFound('会话');
  if (active && thread.status === 'archived') throw new AppError(409, 'THREAD_ARCHIVED', '此会话已归档，请在活动会话中操作');
  return thread;
}

async function taskOf(ctx: Context, principal: Principal, threadId: string, runId: string, active = false) {
  const thread = await threadOf(ctx, principal, threadId, active);
  const run = await ctx.runner.queryRun(runId).catch(() => null);
  const input = materialsInput.safeParse(run?.input);
  if (
    !run ||
    run.tenantId !== principal.tenantId ||
    run.workflow !== MATERIALS_WORKFLOW ||
    !input.success ||
    input.data.threadId !== thread.id
  )
    throw notFound('企业资料任务');
  const review = (await ctx.runner.readCheckpoint?.(runId, MATERIALS_REVIEW_STEP)) as MaterialsReview | undefined;
  return { run, thread, review, filename: input.data.filename };
}

function requireReview(task: Awaited<ReturnType<typeof taskOf>>, revision: number): MaterialsReview {
  if (task.run.status !== 'waiting' || !task.review || task.review.revision !== revision) {
    throw new AppError(409, 'MATERIALS_REVIEW_CHANGED', '资料任务已有更新，请刷新后再确认');
  }
  return task.review;
}

export async function registerSourceIntakeRoutes(app: FastifyInstance, ctx: Context): Promise<void> {
  const base = '/api/v1/threads/:threadId/materials';

  async function publishStart(input: MaterialsInput, run: Awaited<ReturnType<typeof startCompanyMaterials>>) {
    const { threadId, filename } = input;
    if (
      !(await ctx.runtime.listEvents(threadId)).some(
        (event) => event.type === 'ui_block' && (event.payload.block as { id?: string } | undefined)?.id === run.runId,
      )
    ) {
      await ctx.runtime.publishUiBlock(threadId, { id: run.runId, component: 'SourceIntake', props: { runId: run.runId, filename } });
    }
  }

  app.post(base, { preHandler: write }, async (request, reply) => {
    const { threadId } = threadParams.parse(request.params);
    await threadOf(ctx, request.user, threadId, true);
    const { filename, data } = await readUpload(request, ctx.maxUploadBytes, true);
    const sha = createHash('sha256').update(data).digest('hex');
    const storageKey = await ctx.storage.put(filename, data);
    const input = { threadId, userId: request.user.userId, filename, storageKey };
    const run = await startCompanyMaterials(ctx.runner, ctx.repository, request.user, input, sha);
    if (run.alreadyExisted) await ctx.storage.discard?.(storageKey).catch(() => undefined);
    await publishStart(input, run);
    return reply.code(202).send({ runId: run.runId });
  });

  app.post(base + '/url', { preHandler: write }, async (request, reply) => {
    const { threadId } = threadParams.parse(request.params);
    await threadOf(ctx, request.user, threadId, true);
    const { url } = z.object({ url: materialsUrl }).parse(request.body);
    const input = websiteMaterialsInput(request.user, threadId, url);
    const run = await startCompanyMaterials(ctx.runner, ctx.repository, request.user, input, new URL(url).href);
    await publishStart(input, run);
    return reply.code(202).send({ runId: run.runId });
  });

  app.get(base + '/:runId', { preHandler: authenticate }, async (request) => {
    const { threadId, runId } = runParams.parse(request.params);
    const { run, thread, review, filename } = await taskOf(ctx, request.user, threadId, runId);
    const status = run.status;
    const editable = writeRoles.includes(request.user.role) && thread.status === 'active';
    const step = run.currentStep ?? '';
    const phase =
      step === 'unpack-archive'
        ? '展开压缩包'
        : step === 'read-company-website'
          ? '读取官网资料'
          : step.startsWith('parse-file-') || step.startsWith('replace-file-')
            ? '读取企业资料'
            : run.completedSteps.includes('reserve-materials-profile')
              ? '生成企业画像草稿'
              : review
                ? '整理入库资料'
                : '准备资料';
    const response = {
      status,
      filename,
      phase,
      editable,
      ...(review ? { review } : {}),
      ...(run.error ? { error: run.error } : {}),
    };
    if (status === 'waiting') {
      const companies = (await ctx.repository.listCompanies(request.user))
        .filter((company) => !thread.companyId || thread.companyId === company.id)
        .map((company) => ({ id: company.id, name: company.displayName, legalName: company.legalName }));
      return { ...response, companies, boundCompanyId: thread.companyId };
    }
    if (status === 'completed') {
      const result = run.output as MaterialsOutput;
      const [company, claims, sources] = await Promise.all([
        ctx.repository.getCompany(request.user, result.companyId),
        ctx.repository.listClaims(request.user, result.profile.id),
        ctx.repository.listSources(request.user, result.companyId),
      ]);
      return {
        ...response,
        companyId: result.companyId,
        sources: result.sources,
        warnings: result.warnings,
        clarificationRunId: result.clarificationRunId,
        summary: companyProfileSummaryBlock(result.profile, company),
        claims: await claimReviewListBlock(ctx.repository, request.user, result.companyId, claims, sources),
        canReview: ['OWNER', 'ADMIN', 'REVIEWER'].includes(request.user.role),
      };
    }
    return response;
  });

  app.post(base + '/:runId/confirm', { preHandler: write }, async (request, reply) => {
    const { threadId, runId } = runParams.parse(request.params);
    const { revision, target, entryIds } = reviewBody.parse(request.body);
    const task = await taskOf(ctx, request.user, threadId, runId, true);
    const review = requireReview(task, revision);
    const ready = new Set(review.entries.filter((entry) => entry.state === 'ready').map((entry) => entry.id));
    if (!ready.size) {
      throw new AppError(422, 'MATERIALS_NO_READABLE_FILES', '请补交至少一份可读资料');
    }
    if ((!entryIds && review.suggestedNames.length > 1) || entryIds?.some((id) => !ready.has(id))) {
      throw new AppError(422, 'MATERIALS_SELECTION_REQUIRED', '请勾选属于本企业、已经读出的资料');
    }
    if (task.thread.companyId && (target.type !== 'existing' || target.companyId !== task.thread.companyId)) {
      throw new AppError(409, 'MATERIALS_COMPANY_CHANGED', '当前会话已绑定企业，请选择该企业');
    }
    if (target.type === 'existing' && !(await ctx.repository.getCompany(request.user, target.companyId))) throw notFound('企业档案');
    await ctx.runner.signalRun(runId, materialsSignalName(revision), { type: 'confirm', userId: request.user.userId, target, entryIds });
    return reply.code(202).send({ runId });
  });

  app.post(base + '/:runId/review/:revision/files/:entryId', { preHandler: write }, async (request, reply) => {
    const { threadId, runId, revision, entryId } = replacementParams.parse(request.params);
    const task = await taskOf(ctx, request.user, threadId, runId, true);
    const review = requireReview(task, revision);
    if (!review.entries.some((entry) => entry.id === entryId && (entry.state === 'failed' || entry.state === 'skipped'))) {
      throw notFound('待补交的文件');
    }
    const { filename, data } = await readUpload(request, ctx.maxUploadBytes, false);
    const storageKey = await ctx.storage.put(filename, data);
    await ctx.runner.signalRun(runId, materialsSignalName(revision), { type: 'replace', entryId, filename, storageKey });
    return reply.code(202).send({ runId });
  });

  const continuationBlockId = (runId: string) => 'profile-clarification-continued-' + runId;
  const continuationOf = async (threadId: string, runId: string) => {
    const id = continuationBlockId(runId);
    for (const event of await ctx.runtime.listEvents(threadId)) {
      if (event.type !== 'ui_block') continue;
      const block = event.payload['block'] as { id?: string; props?: { runId?: string } } | undefined;
      if (block?.id === id) return block.props?.runId;
    }
    return undefined;
  };

  const clarification = '/api/v1/threads/:threadId/profile-clarifications/:runId';
  const clarificationTask = async (principal: Principal, threadId: string, runId: string, active = false) => {
    const thread = await threadOf(ctx, principal, threadId, active);
    const run = await ctx.runner.queryRun(runId).catch(() => null);
    const input = clarificationInput.safeParse(run?.input);
    if (
      !run ||
      run.workflow !== CLARIFICATION_WORKFLOW ||
      run.tenantId !== principal.tenantId ||
      !input.success ||
      input.data.threadId !== thread.id ||
      input.data.companyId !== thread.companyId
    )
      throw notFound('画像澄清任务');
    const question = (await ctx.runner.readCheckpoint?.(runId, QUESTION_STEP)) as ProfileQuestion | undefined;
    return { run, thread, input: input.data, question };
  };
  const requireQuestion = (task: Awaited<ReturnType<typeof clarificationTask>>, revision: number) => {
    if (task.run.status !== 'waiting' || task.question?.revision !== revision) {
      throw new AppError(409, 'PROFILE_QUESTION_CHANGED', '问题已有新回复，请刷新');
    }
  };
  app.post('/api/v1/threads/:threadId/profile-clarifications', { preHandler: write }, async (request, reply) => {
    const { threadId } = threadParams.parse(request.params);
    const { previousRunId, resume } = z
      .object({ previousRunId: z.string().uuid(), resume: z.boolean().default(false) })
      .parse(request.body);
    const { input, run, question } = await clarificationTask(request.user, threadId, previousRunId, true);
    if (!['completed', 'failed', 'cancelled'].includes(run.status)) return reply.code(202).send({ runId: previousRunId });
    const continued = await continuationOf(threadId, previousRunId);
    if (continued) return reply.code(202).send({ runId: continued });
    const profile = await ctx.repository.getLatestProfile(request.user, input.companyId);
    if (!profile) throw notFound('企业画像');
    const next = await ctx.runner.startWorkflow(
      CLARIFICATION_WORKFLOW,
      {
        companyId: input.companyId,
        threadId,
        profileId: profile.id,
        userId: request.user.userId,
        previousRunId,
        ...(input.preferredProduct ? { preferredProduct: input.preferredProduct } : {}),
        ...(resume && question ? { resumeKey: question.key } : {}),
      },
      { tenantId: request.user.tenantId, idempotencyKey: [threadId, previousRunId, 'continue'].join(':') },
    );
    if (!(await continuationOf(threadId, previousRunId))) {
      await ctx.runtime.publishUiBlock(threadId, {
        id: continuationBlockId(previousRunId),
        component: 'ProfileClarification',
        props: { runId: next.runId },
      });
    }
    return reply.code(202).send({ runId: next.runId });
  });
  app.get(clarification, { preHandler: authenticate }, async (request) => {
    const { threadId, runId } = runParams.parse(request.params);
    const { run, thread, question, input } = await clarificationTask(request.user, threadId, runId);
    if (question && run.status === 'cancelled') {
      const record = (await ctx.repository.listWorkspaceRecords(request.user, input.companyId, 'PROFILE_GAP', question.key))[0];
      if (record?.data['status'] === 'RESOLVED') return { status: 'completed', outcome: 'no_question', editable: false };
    }
    const output = run.output as { profileId?: string; status?: string } | null;
    const profile = output?.profileId ? await ctx.repository.getProfileVersion(request.user, input.companyId, output.profileId) : null;
    const claims = profile
      ? await claimReviewListBlock(
          ctx.repository,
          request.user,
          input.companyId,
          await ctx.repository.listClaims(request.user, profile.id),
          await ctx.repository.listSources(request.user, input.companyId),
        )
      : null;
    const continued = ['completed', 'failed', 'cancelled'].includes(run.status) ? await continuationOf(threadId, runId) : undefined;
    return {
      status: run.status,
      question,
      outcome: output?.status,
      error: run.error,
      ...(input.previousRunId ? { continuation: true } : {}),
      ...(continued ? { continued: true } : {}),
      editable: writeRoles.includes(request.user.role) && thread.status === 'active',
      claims,
      canReview: ['OWNER', 'ADMIN', 'REVIEWER'].includes(request.user.role),
    };
  });
  app.post(clarification + '/reply', { preHandler: write }, async (request, reply) => {
    const { threadId, runId } = runParams.parse(request.params);
    const response = clarificationResponse.parse(request.body);
    requireQuestion(await clarificationTask(request.user, threadId, runId, true), response.revision);
    await ctx.runner.signalRun(runId, clarificationSignal(response.revision), { userId: request.user.userId, response });
    return reply.code(202).send({ runId });
  });
  app.post(clarification + '/files/:revision', { preHandler: write }, async (request, reply) => {
    const { threadId, runId, revision } = runParams.extend({ revision: revisionSchema }).parse(request.params);
    requireQuestion(await clarificationTask(request.user, threadId, runId, true), revision);
    const { filename, data } = await readUpload(request, ctx.maxUploadBytes, false);
    const storageKey = await ctx.storage.put(filename, data);
    try {
      await ctx.runner.signalRun(runId, clarificationSignal(revision), {
        userId: request.user.userId,
        response: { type: 'file', revision, filename, storageKey, sha256: createHash('sha256').update(data).digest('hex') },
      });
    } catch (error) {
      await ctx.storage.discard?.(storageKey).catch(() => undefined);
      throw error;
    }
    return reply.code(202).send({ runId });
  });

  app.post(base + '/:runId/cancel', { preHandler: write }, async (request) => {
    const { threadId, runId } = runParams.parse(request.params);
    const task = await taskOf(ctx, request.user, threadId, runId, true);
    requireReview(task, reviewBody.pick({ revision: true }).parse(request.body).revision);
    await ctx.runner.cancelRun(runId);
    await ctx.repository.appendAudit(request.user, { action: 'COMPANY_MATERIALS_CANCELLED', entityType: 'workflow_run', entityId: runId });
    return { ok: true };
  });
}
