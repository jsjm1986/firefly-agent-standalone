import { HYPOTHESIZED_USE_KIND, parseHypotheses } from './use-hypotheses.js';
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
  seriesFamilyOf,
  productCapability,
  deliveryFact,
  publicValueFact,
  publicUseProposal,
  useFactsForProduct,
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
  proposedUse?: string;
  field: 'product' | 'application' | 'certificate' | 'delivery' | 'value' | 'direction';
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
    loadBusinessClaims(repository, principal, companyId, undefined, 'working'),
    repository.listWorkspaceRecords(principal, companyId, GAP),
  ]);
  if (!profile) return null;
  const waiting = (await repository.listClaims(principal, profile.id)).filter(
    (c) => ['DRAFT', 'PENDING'].includes(c.status) && hasFactSource(c),
  );
  // 资料中已有完整产品和用途时，先复核原文，避免因未确认的附带服务追问无关用途。
  const productNames = profileProducts([...facts, ...waiting.filter(isProductFact)], profile);
  const complete = productNames.some((name) => {
    const ready = profileReadiness([...facts, ...waiting], name, seriesFamilyOf(profile, name));
    return ready.hasProduct && ready.hasUse;
  });
  const products = complete
    ? productNames.filter((name) => profileReadiness(facts, name, seriesFamilyOf(profile, name)).hasProduct)
    : productNames;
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
  // 批次 C 增强层（方案 5.1/5.3）：加载推测用途——推测在案时用途问题从开放式转确认式。
  // 推测只是提问弹药：显示「推测用途」标注供用户低成本确认，绝不写入 facts（独立隔离层）。
  const hypothesizedRows = await repository.listWorkspaceRecords(principal, companyId, HYPOTHESIZED_USE_KIND).catch(() => []);
  const useHypotheses = new Map<string, { hypothesizedUse: string; basis: string }>();
  for (const row of hypothesizedRows) {
    for (const h of parseHypotheses(row.data)) {
      if (!useHypotheses.has(h.product)) useHypotheses.set(h.product, { hypothesizedUse: h.hypothesizedUse, basis: h.basis });
    }
  }
  for (const product of scoped) {
    const status = profileReadiness(facts, product, seriesFamilyOf(profile, product));
    const pending = factsForProduct(waiting, product);
    if (!status.hasProduct && !pending.some(isProductFact))
      questions.push({
        key: keyFor('product', product),
        field: 'product',
        product,
        question: `「${product}」是否为本企业当前提供的产品或服务？可以用一句话说明应用场景，或补交资料。`,
        impact: '将本企业能供应的产品与待核实的产品线区分开。',
      });
    if (!status.hasUse && !pending.some(isUseFact)) {
      // 推测在案→确认式问法（方案 5.3 示例形态：负担从「组织描述」降为「确认/修改/稍后」）；
      // 无推测→保持开放式（诚实不编造推测）。
      const hypothesis = useHypotheses.get(product);
      questions.push({
        key: keyFor('application', product),
        field: 'application',
        product,
        question: hypothesis
          ? `我从资料里看到了「${product}」。推测用途：${hypothesis.hypothesizedUse}（推测用途，依据：${hypothesis.basis}）。这个方向对吗？可以回复"正确"确认、直接告诉我修改，或稍后补充。`
          : `「${product}」主要用于什么场景？请补充典型用途或对应规格书。`,
        impact: '用于匹配市场需求和识别买家的采购角色。',
      });
    }
    const proposedUse = publicUseProposal(facts, product);
    if (
      proposedUse &&
      !useFactsForProduct(
        waiting.filter((c) => !c.sensitive),
        product,
        seriesFamilyOf(profile, product),
      ).length
    ) {
      questions.push({
        key: 'public-' + keyFor('application', product),
        field: 'application',
        product,
        proposedUse,
        question: '已有内部用途说明。是否同意将这句提交公开用途复核？「' + proposedUse + '」可回复“同意”，直接修改，或下次再补。',
        impact: '仅提交这一句供复核，原有内部参数不会公开。',
      });
    }
  }
  // 同族合并提问：≥2 个同族型号齐缺用途时，一次族级提问取代逐型号提问——
  // 「用途一次挂载全部继承」的提问侧。业主答一次挂到族，全部型号经族谱继承就绪。
  const appQuestions = questions.filter((q) => q.field === 'application' && !q.proposedUse && q.product);
  const byFamily = new Map<string, Question[]>();
  for (const q of appQuestions) {
    const fam = seriesFamilyOf(profile, q.product);
    if (fam) byFamily.set(fam, [...(byFamily.get(fam) ?? []), q]);
  }
  for (const [fam, members] of byFamily) {
    if (members.length < 2) continue;
    for (const q of members) questions.splice(questions.indexOf(q), 1);
    const names = members.map((q) => q.product);
    questions.push({
      key: keyFor('application', fam),
      field: 'application',
      product: fam,
      question: `「${names.join('」「')}」同族产品主要用于什么场景？一次回答即可覆盖全部，或补交资料。`,
      impact: '族级用途一次挂载全部继承，用于匹配市场需求和识别买家的采购角色。',
    });
  }
  // 方向级问题（1.3① 价值排序）：合作模式倾向——答案改变买方发现方向（整车直采/代理/OEM 代工
  // 的靶标企业类型完全不同），属最高价值问题。触发：至少一款产品就绪可研究（enabling 缺口优先——
  // 不可研究时问方向为空谈）；抑制：已答/不适用永不重问（方向级答案非 claim 可验证，
  // 不得套用字段级 REVIEW_REQUIRED 重问循环）。
  const DIRECTION_KEY = 'direction:cooperation-mode';
  const directionRecord = records.find((item) => item.recordKey === DIRECTION_KEY);
  const directionSettled = directionRecord && ['REVIEW_REQUIRED', 'NOT_APPLICABLE'].includes(String(directionRecord.data['status']));
  const researchViable = productNames.some((name) => {
    const ready = profileReadiness(facts, name, seriesFamilyOf(profile, name));
    return ready.hasProduct && ready.hasUse;
  });
  if (researchViable && !directionSettled && !options.preferredProduct) {
    // 方向级居首：一旦可研究，定向比补全次级产品细节更改变行为。
    questions.unshift({
      key: DIRECTION_KEY,
      field: 'direction',
      product: '',
      question:
        '贵司更希望以哪种方式与海外客户合作？可选：①整车/成品直接出口给进口商或经销商 ②发展海外代理或品牌分销 ③承接 OEM/ODM 代工订单 ④SKD/CKD 散件出口组装。可多选或补充说明。',
      impact:
        '合作模式决定买方发现的靶标企业类型——整车直采瞄准进口经销商，OEM 瞄准品牌方与组装厂，代理分销瞄准渠道商。答案直接改变调查方向。',
    });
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
            let extracted = file?.state === 'ready' ? file.text : answer.type === 'answer' ? answer.text : '';
            if (question.proposedUse && answer.type === 'answer') {
              if (/^(同意|确认|可以|同意公开|确认公开|yes|approve)[。.!！]?$/iu.test(answer.text.trim())) {
                const facts = await loadBusinessClaims(deps.repository, p, input.companyId, undefined, 'working');
                if (publicUseProposal(facts, question.product) !== question.proposedUse)
                  return { error: '原有资料或授权已变化，请直接写下现在可公开的用途，或稍后处理。' };
                extracted = question.proposedUse;
              } else if (
                !isUseFact({ category: 'APPLICATION', claimText: answer.text, evidenceExcerpt: answer.text } as Claim) ||
                /^(不同意|不可以|否|不要|拒绝|no|取消|以后再说)/i.test(answer.text.trim()) ||
                answer.text.trim().length < 6
              ) {
                return { error: '未保存。请写出希望公开的用途，或选择下次补充。' };
              }
            }
            const title =
              file?.state === 'ready'
                ? file.name
                : '企业画像对话补充 · ' +
                  (question.product || '主营产品') +
                  ' · ' +
                  {
                    product: '产品名称',
                    application: '应用场景',
                    certificate: '证书范围',
                    delivery: '交付能力',
                    value: '可公开的优势',
                    direction: '合作模式倾向',
                  }[question.field];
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
              after: {
                field: question.field,
                product: question.product,
                runId: ctx.runId,
                ...(question.proposedUse ? { confirmedProposal: extracted === question.proposedUse } : {}),
              },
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
            ...(answer.type === 'answer' ? { answerText: answer.text.slice(0, 600) } : {}),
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
