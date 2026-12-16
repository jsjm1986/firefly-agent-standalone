import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineWorkflow, type WorkflowDefinition } from '@firefly/durable';
import { AppError, notFound, type Principal } from '@firefly/shared';
import type { SourceContentExtractor } from '@firefly/domain';
import { loadBusinessClaims, normalizedFactText } from '../db/profile-facts.js';
import type { Claim, ProfileVersion, Repository } from '../db/types.js';
import { chunkText, type UploadStorage } from '../routes/sources.js';
import { activeWriter, parseMaterialFile } from './source-intake.js';
import {
  productCapability,
  deliveryFact,
  publicValueFact,
  factsForProduct,
  hasFactSource,
  isCertificateFact,
  isProductFact,
  isUseFact,
  profileProducts,
  profileReadiness,
} from './profile-readiness.js';

export const CLARIFICATION_WORKFLOW = 'profile_clarification';
export const QUESTION_STEP = 'current-profile-question';
const uuid = z.string().uuid();
export const clarificationInput = z.object({
  companyId: uuid,
  threadId: uuid,
  userId: uuid,
  profileId: uuid,
  previousRunId: uuid.optional(),
  resumeKey: z.string().optional(),
  preferredProduct: z.string().trim().max(200).optional(),
});
const version = z.number().int().nonnegative();
export const clarificationResponse = z.discriminatedUnion('type', [
  z.object({ type: z.literal('answer'), revision: version, text: z.string().trim().min(2).max(1800) }),
  z.object({ type: z.literal('defer'), revision: version, revisitDays: z.union([z.literal(1), z.literal(7), z.literal(30)]).optional() }),
  z.object({ type: z.literal('not_applicable'), revision: version }),
]);
const response = z.union([
  clarificationResponse,
  z.object({
    type: z.literal('file'),
    revision: version,
    filename: z.string().max(240),
    storageKey: z.string().min(1),
    sha256: z.string().length(64),
  }),
]);
const decisionInput = z.object({ userId: uuid, response });
export const clarificationSignal = (revision: number) => 'profile-answer-' + revision;
const GAP = 'PROFILE_GAP';
export const PROFILE_REMINDER_WORKFLOW = 'profile_gap_reminder';
export const profileReminderInput = z.object({
  companyId: uuid,
  threadId: uuid,
  userId: uuid,
  previousRunId: uuid,
  gapKey: z.string().min(1),
  dueAt: z.iso.datetime(),
});

type Question = {
  key: string;
  field: 'product' | 'application' | 'certificate' | 'delivery' | 'value';
  product: string;
  question: string;
  impact: string;
};
export type ProfileQuestion = Question & { revision: number; error?: string };

type QuestionOptions = {
  preferredProduct?: string;
  previousRunId?: string | undefined;
  resumeKey?: string | undefined;
  currentRunId?: string;
};

export async function pendingProfileQuestion(
  repository: Repository,
  principal: Principal,
  companyId: string,
  options: QuestionOptions = {},
): Promise<Question | null> {
  const [profile, facts, records] = await Promise.all([
    repository.getLatestProfile(principal, companyId),
    loadBusinessClaims(repository, principal, companyId),
    repository.listWorkspaceRecords(principal, companyId, GAP),
  ]);
  if (!profile) return null;
  const waiting = (await repository.listClaims(principal, profile.id)).filter(
    (c) => ['DRAFT', 'PENDING'].includes(c.status) && hasFactSource(c),
  );
  // 资料中已有完整产品和用途时，先复核原文，避免因未确认的附带服务追问无关用途。
  const productNames = profileProducts([...facts, ...waiting.filter(isProductFact)], profile);
  const complete = productNames.some((name) => {
    const ready = profileReadiness([...facts, ...waiting], name);
    return ready.hasProduct && ready.hasUse;
  });
  const products = complete ? productNames.filter((name) => profileReadiness(facts, name).hasProduct) : productNames;
  const keyFor = (field: Question['field'], product: string) =>
    field + ':' + createHash('sha256').update(normalizedFactText(product)).digest('hex');
  const questions: Question[] = [];
  const scoped = options.preferredProduct ? [options.preferredProduct] : products;
  if (!scoped.length && !productNames.length) {
    questions.push({
      key: keyFor('product', ''),
      field: 'product',
      product: '',
      question: '本次优先开发哪项产品或服务，主要用在哪个场景？可以提供目录或服务介绍。',
      impact: '确认产品和用途后可生成用于选择目标市场的报告。',
    });
  }
  for (const product of scoped) {
    const status = profileReadiness(facts, product);
    const pending = factsForProduct(waiting, product);
    if (!status.hasProduct && !pending.some(isProductFact))
      questions.push({
        key: keyFor('product', product),
        field: 'product',
        product,
        question: `「${product}」是否为本企业当前提供的产品或服务？可以用一句话说明应用场景，或补交资料。`,
        impact: '将本企业能供应的产品与待核实的产品线区分开。',
      });
    if (!status.hasUse && !pending.some(isUseFact))
      questions.push({
        key: keyFor('application', product),
        field: 'application',
        product,
        question: `「${product}」主要用于什么场景？请补充典型用途或对应规格书。`,
        impact: '用于匹配市场需求和识别买家的采购角色。',
      });
    // 用户已有原文可供复核时，先让其复核，不重复询问，更不因通用模板要求工厂证书。
    if (status.hasProduct && status.hasUse && !status.hasScopedCertificate && !pending.some(isCertificateFact))
      questions.push({
        key: keyFor('certificate', product),
        field: 'certificate',
        product,
        question: `「${product}」是否需要特定资质、授权或检测报告？如适用，请提供范围、有效期或原件。无需资质可选不适用。`,
        impact: '依赖该资质的采购场景仍待核实，其他市场研究可以继续。',
      });
    if (status.hasProduct && status.hasUse) {
      for (const field of ['delivery', 'value'] as const) {
        if (productCapability([...facts, ...waiting], product, field === 'delivery' ? deliveryFact : publicValueFact)) continue;
        questions.push({
          field,
          product,
          key: keyFor(field, product),
          question:
            field === 'delivery'
              ? '「' + product + '」通常如何交付、需要多久？可提供交期、服务范围或实施周期。暂时不确定可下次补充。'
              : '「' + product + '」除交期外，有哪项优势可以公开？例如检测指标、兼容范围、实施案例或验收记录，请附可核对的说明。',
          impact:
            field === 'delivery'
              ? '先核实交付能力，避免在开发信中承诺未知条件。'
              : '核准后用于个性化介绍。涉及客户隐私或保密的内容请勿提供。',
        });
      }
    }
  }
  const byKey = new Map(records.map((item) => [item.recordKey, item.data]));
  const candidates = options.resumeKey ? questions.filter((question) => question.key === options.resumeKey) : questions;
  const reviewed = new Map<string, Claim[]>();
  for (const question of candidates) {
    const saved = byKey.get(question.key);
    if (!saved) return question;
    if (saved['status'] === 'NOT_APPLICABLE') continue;
    if (saved['status'] === 'OPEN') {
      if (saved['runId'] === options.currentRunId || saved['runId'] === options.previousRunId) return question;
      continue;
    }
    if (saved['status'] === 'DEFERRED') {
      if (options.resumeKey || Date.parse(String(saved['revisitAt'])) <= Date.now()) return question;
      continue;
    }
    if (saved['status'] !== 'REVIEW_REQUIRED' || options.resumeKey) return question;
    const profileId = saved['profileId'];
    if (typeof profileId !== 'string') return question;
    if (!reviewed.has(profileId)) reviewed.set(profileId, await repository.listClaims(principal, profileId));
    const submitted = reviewed.get(profileId) ?? [];
    const scoped = question.product ? factsForProduct(submitted, question.product) : submitted;
    const predicate =
      question.field === 'delivery'
        ? deliveryFact
        : question.field === 'value'
          ? publicValueFact
          : question.field === 'certificate'
            ? isCertificateFact
            : question.field === 'application'
              ? isUseFact
              : isProductFact;
    const pending = scoped.some((claim) => ['PENDING', 'DRAFT'].includes(claim.status) && predicate(claim) && hasFactSource(claim));
    if (!pending) return question;
  }
  return null;
}

type Deps = {
  repository: Repository;
  storage: UploadStorage;
  extractor: SourceContentExtractor;
  scheduleProfileReminder?: (principal: Principal, input: Omit<z.infer<typeof profileReminderInput>, 'userId'>) => Promise<void>;
};
type ProfileAnalysis = WorkflowDefinition<
  { companyId: string; userId: string; profileId?: string },
  { profile: ProfileVersion; claims: Claim[] }
>;

export function defineProfileClarification(deps: Deps, profileAnalysis: ProfileAnalysis) {
  return defineWorkflow({
    name: CLARIFICATION_WORKFLOW,
    inputSchema: clarificationInput,
    async run(ctx, input) {
      const principal = await ctx.step('check-profile-writer', () => activeWriter(deps.repository, ctx.tenantId, input.userId));
      const question = await ctx.step('reserve-profile-question', async () => {
        const next = await pendingProfileQuestion(deps.repository, principal, input.companyId, {
          currentRunId: ctx.runId,
          previousRunId: input.previousRunId,
          resumeKey: input.resumeKey,
          ...(input.preferredProduct ? { preferredProduct: input.preferredProduct } : {}),
        });
        if (!next) return null;
        const allCompanyGaps = await deps.repository.listWorkspaceRecords(principal, input.companyId, GAP);
        const current = allCompanyGaps.find((g) => g.recordKey === next.key);
        if (current?.data['status'] === 'OPEN' && current.data['runId'] === ctx.runId) {
          return { ...next, recordId: current.id, recordRevision: Number(current.data['revision']) };
        }
        if (current?.data['status'] === 'OPEN' && current.data['runId'] !== input.previousRunId) return null;
        // 释放同企业其他已过期的旧 OPEN 澄清记录，确保同一企业同时仅有一条活跃待补问题
        for (const stale of allCompanyGaps) {
          if (stale.recordKey === next.key || stale.data['status'] !== 'OPEN') continue;
          const staleRunId = typeof stale.data['runId'] === 'string' ? stale.data['runId'] : '';
          if (staleRunId && staleRunId === ctx.runId) continue;
          await deps.repository
            .writeWorkspaceRevision(principal, input.companyId, GAP, stale.recordKey, Number(stale.data['revision']), {
              ...stale.data,
              status: 'RELEASED',
            })
            .catch(() => undefined);
        }
        const record = await deps.repository.writeWorkspaceRevision(
          principal,
          input.companyId,
          GAP,
          next.key,
          Number(current?.data['revision'] ?? 0),
          {
            ...next,
            status: 'OPEN',
            profileId: input.profileId,
            runId: ctx.runId,
            threadId: input.threadId,
          },
        );
        if (!record) return null;
        await deps.repository.appendAudit(principal, {
          action: 'PROFILE_GAP_OPENED',
          entityType: 'workspace_record',
          entityId: record.id,
          requestId: ctx.stepIdempotencyKey('reserve-profile-question'),
          after: { field: next.field, product: next.product, runId: ctx.runId },
        });
        return { ...next, recordId: record.id, recordRevision: Number(record.data['revision']) };
      });
      if (!question) return { status: 'no_question' };
      let error: string | undefined;
      for (let revision = 0; ; revision += 1) {
        await ctx.step(
          QUESTION_STEP,
          (): ProfileQuestion => ({
            key: question.key,
            field: question.field,
            product: question.product,
            question: question.question,
            impact: question.impact,
            revision,
            ...(error ? { error } : {}),
          }),
        );
        const decision = decisionInput.parse(await ctx.waitSignal(clarificationSignal(revision)));
        if (decision.response.revision !== revision) continue;
        const p = await ctx.step('check-answer-writer-' + revision, () => activeWriter(deps.repository, ctx.tenantId, decision.userId));
        const answer = decision.response;
        let sourceId: string | undefined;
        let profileId: string | undefined;
        if (answer.type === 'file' || answer.type === 'answer') {
          const processed = await ctx.step('save-clarification-source-' + revision, async () => {
            const company = await deps.repository.getCompany(p, input.companyId);
            if (!company) throw notFound('企业');
            const file = answer.type === 'file' ? await parseMaterialFile(deps, revision, answer.filename, answer) : undefined;
            if (file && file.state !== 'ready') return { error: file.reason };
            const extracted = file?.state === 'ready' ? file.text : answer.type === 'answer' ? answer.text : '';
            const title =
              file?.state === 'ready'
                ? file.name
                : '企业画像对话补充 · ' +
                  (question.product || '主营产品') +
                  ' · ' +
                  { product: '产品名称', application: '应用场景', certificate: '证书范围', delivery: '交付能力', value: '可公开的优势' }[
                    question.field
                  ];
            const document = await deps.repository.createSource(
              p,
              {
                companyId: input.companyId,
                title,
                kind: 'other',
                mimeType: file?.state === 'ready' ? file.mimeType : 'text/plain',
                sha256: answer.type === 'file' ? answer.sha256 : createHash('sha256').update(extracted).digest('hex'),
                ...(answer.type === 'file' ? { storageKey: answer.storageKey } : {}),
                extractedText: extracted,
              },
              chunkText(extracted),
            );
            await deps.repository.appendAudit(p, {
              action: 'PROFILE_GAP_SOURCE_ADDED',
              entityType: 'source',
              entityId: document.id,
              requestId: ctx.stepIdempotencyKey('save-clarification-source-' + revision),
              after: { field: question.field, product: question.product, runId: ctx.runId },
            });
            return { sourceId: document.id };
          });
          if (!processed.sourceId) {
            error = processed.error ?? '补件暂未读出，请补一份可读文件';
            continue;
          }
          sourceId = processed.sourceId;
          profileId = await ctx.step('reserve-clarification-profile', () => randomUUID());
          await profileAnalysis.run(ctx, { companyId: input.companyId, userId: p.userId, profileId });
        }
        const status = answer.type === 'defer' ? 'DEFERRED' : answer.type === 'not_applicable' ? 'NOT_APPLICABLE' : 'REVIEW_REQUIRED';
        const recorded = await ctx.step('record-profile-response', async () => {
          const record = await deps.repository.writeWorkspaceRevision(p, input.companyId, GAP, question.key, question.recordRevision, {
            key: question.key,
            field: question.field,
            product: question.product,
            question: question.question,
            impact: question.impact,
            status,
            runId: ctx.runId,
            threadId: input.threadId,
            profileId: profileId ?? input.profileId,
            ...(sourceId ? { sourceId } : {}),
            ...(answer.type === 'defer' ? { revisitAt: new Date(Date.now() + (answer.revisitDays ?? 7) * 86_400_000).toISOString() } : {}),
          });
          if (!record) {
            const saved = (await deps.repository.listWorkspaceRecords(p, input.companyId, GAP, question.key))[0];
            if (saved?.data['runId'] === ctx.runId && saved.data['status'] === status) return saved.data;
            throw new AppError(409, 'PROFILE_QUESTION_CHANGED', '问题已有新回复，请刷新');
          }
          await deps.repository.appendAudit(p, {
            action: 'PROFILE_GAP_ANSWERED',
            entityType: 'workspace_record',
            entityId: record.id,
            requestId: ctx.stepIdempotencyKey('record-profile-response'),
            after: { status, sourceId: sourceId ?? null },
          });
          return record.data;
        });
        if (status === 'DEFERRED' && typeof recorded?.['revisitAt'] === 'string' && deps.scheduleProfileReminder) {
          const dueAt = recorded['revisitAt'];
          await ctx.step('schedule-profile-reminder', () =>
            deps.scheduleProfileReminder!(p, {
              companyId: input.companyId,
              threadId: input.threadId,
              previousRunId: ctx.runId,
              gapKey: question.key,
              dueAt,
            }),
          );
        }
        return { status, profileId, sourceId };
      }
    },
  });
}

export function defineProfileGapReminder(repository: Repository) {
  return defineWorkflow({
    name: PROFILE_REMINDER_WORKFLOW,
    inputSchema: profileReminderInput,
    async run(ctx, input) {
      await ctx.sleep(Math.max(1, Date.parse(input.dueAt) - Date.now()));
      if (Date.parse(input.dueAt) > Date.now()) return { remind: false };
      const principal: Principal = { tenantId: ctx.tenantId, userId: input.userId, email: 'workflow@firefly.local', role: 'OWNER' };
      const saved = (await repository.listWorkspaceRecords(principal, input.companyId, GAP, input.gapKey))[0];
      if (
        !saved ||
        saved.data['status'] !== 'DEFERRED' ||
        saved.data['runId'] !== input.previousRunId ||
        saved.data['revisitAt'] !== input.dueAt
      ) {
        return { remind: false };
      }
      const question = await pendingProfileQuestion(repository, principal, input.companyId, { resumeKey: input.gapKey });
      return question ? { remind: true, runId: input.previousRunId, question: question.question } : { remind: false };
    },
  });
}
