import { assertContact } from '../db/customer-verification.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { defineWorkflow } from '@firefly/durable';
import { focusSchema, focusPrompt, AppError, type Principal } from '@firefly/shared';
import { consumeQuota, inferOutreachLanguage, latestReplaceableDraftId, ModelProviderError, type ModelGateway } from '@firefly/domain';
import type { Customer, CustomerChannel, OutreachDraft, Repository } from '../db/types.js';
import { draftEvidenceIds, assertCurrentClaimBasis, businessProfile, claimsForCustomer, loadBusinessClaims } from '../db/profile-facts.js';
import { activeWriter } from './source-intake.js';
import type { WorkflowRunner } from './runner.js';
import { attachAiDirectivesToProfile, buildOutreachReplyAiContext } from './ai-execution-context.js';

export const OUTREACH_BATCH_WORKFLOW = 'outreach_batch';
export const outreachBatchInput = z.object({
  focus: focusSchema,
  purpose: z.literal('FIRST_TOUCH').default('FIRST_TOUCH').describe('已有真实往来时跳过，交由会话续接。'),
  customerIds: z.array(z.string().uuid()).min(1).max(10),
  channels: z.record(z.string().uuid(), z.string().uuid()).optional(),
  channelStrategy: z.enum(['AUTO', 'EMAIL', 'LINKEDIN', 'FACEBOOK', 'WHATSAPP']).default('AUTO'),
});

type SkippedCustomer = { customerId: string; legalName: string; code: string; reason: string };
type DraftItem = { customer: Customer; channel: CustomerChannel; draft: OutreachDraft };
export type OutreachBatchResult = {
  batchId: string;
  summary: { requested: number; generated: number; skipped: number };
  items: DraftItem[];
  skipped: SkippedCustomer[];
  reviewRequired: true;
  manualExecutionOnly: true;
};

const outboundTypes = new Set(['EMAIL', 'LINKEDIN', 'FACEBOOK', 'WHATSAPP']);
const DEMO_TENANT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const rec = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** 旧 auth/case-workspaces.js curatedDemoCustomer：公开演练租户 + .invalid 域客户。 */
const curatedDemoCustomer = (principal: { tenantId: string }, customer: Customer): boolean =>
  principal.tenantId === DEMO_TENANT_ID && Boolean(customer.domain?.endsWith('.invalid'));

type DemoCopy = {
  provider: string;
  model: string;
  mode: string;
  subject: string | null;
  chineseText: string;
  localizedText: string;
  rationale: string[];
  warnings: string[];
};

/** 旧 outreach.js demoOutreach 逐行移植：安玻演练客户的多渠道确定性触达文案。 */
function demoOutreach(customer: Customer, channel: CustomerChannel, targetLanguage: string): DemoCopy {
  const contact = customer.contacts?.[0]?.fullName ?? customer.legalName;
  const fit = rec(rec(customer.profile)['fitAnalysis']);
  const scenario =
    (arr(fit['applicationScenarios'])[0] as string | undefined) ??
    (rec(customer.profile)['currentSignal'] as string | undefined) ??
    '输电线路项目技术预审';
  const matchedProduct = (arr(fit['matchedProducts'])[0] as string | undefined) ?? '钢化玻璃绝缘子';
  const channelCopy =
    {
      EMAIL: {
        subject: `${customer.legalName} | ${matchedProduct} technical document index`,
        zh: `${contact}，您好。我们注意到贵司在“${scenario}”中的业务角色。为避免发送无关目录，我们建议先确认项目电压等级、机械强度、污染等级与预计时间，再由安玻整理对应型号、型式试验报告及批次质量文件索引。若您负责技术预审或供应商准入，我可以先发送一页式资料清单供内部转交。`,
        en: `Hello ${contact}, we noted your role in ${scenario}. Rather than sending a generic catalog, we suggest first confirming voltage level, mechanical rating, pollution class and project timing. ANBO can then prepare a model-specific index covering drawings, type-test reports and batch quality documents. If you coordinate technical review or supplier qualification, I can share a one-page document checklist for internal circulation.`,
      },
      LINKEDIN: {
        subject: null,
        zh: `${contact}，您好。我在研究贵司的${scenario}。安玻专注钢化玻璃绝缘子，我们不想直接发送完整目录；更希望先确认电压等级、机械强度和环境条件，再提供精简的型号及试验资料索引。您是否负责技术预审，或可以指引合适的线路技术/采购同事？`,
        en: `Hello ${contact}, I am researching your work around ${scenario}. ANBO focuses on toughened glass insulators. Instead of sending a full catalog, we would first confirm voltage level, mechanical rating and service environment, then share a concise model and test-document index. Are you involved in technical prequalification, or could you point me to the relevant line engineering/procurement colleague?`,
      },
      WHATSAPP: {
        subject: null,
        zh: `${contact}，您好，我是安玻电力海外项目团队。关于${scenario}，想先确认三个选型条件：电压等级、机械强度、污染等级。确认后我们只发送对应型号和试验资料索引，不发送大而全的目录。这里方便做简短协调吗？`,
        en: `Hello ${contact}, this is ANBO Electric's international project team. For ${scenario}, may we first confirm three selection inputs: voltage level, mechanical rating and pollution class? We will then send only the relevant model and test-document index, not a full catalog. Is WhatsApp suitable for brief coordination?`,
      },
      FACEBOOK: {
        subject: null,
        zh: `${contact}，您好。我们通过贵司企业页面了解到${scenario}相关业务。安玻可按具体型号提供钢化玻璃绝缘子技术资料与试验文件索引。请问此企业收件箱由项目采购、线路技术还是市场团队维护？我们希望先找到正确负责人，再发送与项目条件匹配的资料。`,
        en: `Hello ${contact}, we found your business page while researching ${scenario}. ANBO can provide model-specific technical and test-document indexes for toughened glass insulators. Is this inbox managed by project procurement, line engineering or the commercial team? We would prefer to reach the correct owner before sharing project-matched material.`,
      },
    }[channel.type as 'EMAIL' | 'LINKEDIN' | 'WHATSAPP' | 'FACEBOOK'] ?? null;
  const localized =
    targetLanguage === 'Portuguese'
      ? `Olá ${contact}. Em vez de enviar um catálogo genérico, gostaríamos primeiro de confirmar tensão, carga mecânica, nível de poluição e cronograma do projeto. Depois enviaremos apenas o índice de modelos e relatórios de ensaio correspondentes.`
      : targetLanguage === 'French'
        ? `Bonjour ${contact}. Plutôt qu'un catalogue général, nous souhaitons d'abord confirmer la tension, la charge mécanique, le niveau de pollution et le calendrier du projet, puis partager uniquement l'index des modèles et rapports d'essais correspondants.`
        : targetLanguage === 'Arabic'
          ? `مرحباً ${contact}، بدلاً من إرسال كتالوج عام، نود أولاً تأكيد مستوى الجهد والقوة الميكانيكية ودرجة التلوث والجدول الزمني، ثم إرسال فهرس النماذج وتقارير الاختبار المناسبة فقط.`
          : targetLanguage === 'Vietnamese'
            ? `Xin chào ${contact}. Thay vì gửi danh mục chung, chúng tôi muốn xác nhận trước cấp điện áp, tải cơ, mức ô nhiễm và tiến độ dự án, sau đó chỉ gửi chỉ mục model và báo cáo thử nghiệm phù hợp.`
            : channelCopy?.en;
  return {
    provider: 'ANBO_DEMO',
    model: 'multichannel-playbook-v2',
    mode: 'curated-demo',
    subject: channelCopy?.subject ?? null,
    chineseText: channelCopy?.zh ?? '',
    localizedText: localized ?? channelCopy?.en ?? '',
    rationale: [
      `按${channel.type}阅读习惯控制长度与行动请求`,
      `引用客户画像中的“${scenario}”而非泛化企业介绍`,
      '先确认选型条件和决策角色，再提供型号级资料',
    ],
    warnings: ['演示渠道为安全占位地址；复制后仅用于产品演示，不会自动外发'],
  };
}

/** 旧 chooseBatchChannel：AUTO 按 EMAIL→LINKEDIN→WHATSAPP→FACEBOOK 优先级。 */
function chooseBatchChannel(channels: CustomerChannel[], strategy: string, preferredOrder?: string[]): CustomerChannel | undefined {
  if (strategy !== 'AUTO') return channels.find((channel) => channel.type === strategy);
  const priority = preferredOrder?.length ? preferredOrder : ['EMAIL', 'LINKEDIN', 'WHATSAPP', 'FACEBOOK'];
  return priority.map((type) => channels.find((channel) => channel.type === type)).find(Boolean) ?? channels[0];
}

export async function loadOutreachBatchBasis(repository: Repository, principal: Principal, companyId: string) {
  const [company, profile, claims] = await Promise.all([
    repository.getCompany(principal, companyId),
    repository.getLatestProfile(principal, companyId),
    loadBusinessClaims(repository, principal, companyId),
  ]);
  if (!company) throw new AppError(404, 'NOT_FOUND', '企业不存在');
  if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先完成企业画像');
  if (!claims.length) throw new AppError(409, 'APPROVED_CLAIM_REQUIRED', '至少需要一条已批准企业事实才能批量生成触达内容');
  return { company, profile, claims };
}

const verified = (channel: CustomerChannel) =>
  outboundTypes.has(channel.type) && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(channel.verificationStatus);

export function defineOutreachBatch(repository: Repository, gateway: ModelGateway, billingEnforcementEnabled: boolean) {
  return defineWorkflow({
    name: OUTREACH_BATCH_WORKFLOW,
    inputSchema: outreachBatchInput.extend({
      companyId: z.string().uuid(),
      userId: z.string().uuid(),
      threadId: z.string().uuid().optional(),
      legacyRoute: z.boolean().optional(),
    }),
    async run(ctx, input): Promise<OutreachBatchResult> {
      const principal: Principal = input.threadId
        ? await ctx.step('check-outreach-writer', () => activeWriter(repository, ctx.tenantId, input.userId))
        : { tenantId: ctx.tenantId, userId: input.userId, email: 'workflow@firefly.local', role: 'OWNER' };
      const { companyId } = input;
      const { company, profile, claims } = await ctx.step('load-company-facts', () =>
        loadOutreachBatchBasis(repository, principal, companyId),
      );
      await ctx.step('consume-batch-quota', () =>
        consumeQuota(repository, {
          principal,
          metric: 'AI_ACTION',
          units: 1,
          enforcementEnabled: billingEnforcementEnabled,
        }),
      );

      const items: DraftItem[] = [];
      const skipped: SkippedCustomer[] = [];
      const customerIds = [...new Set(input.customerIds)];
      for (const customerId of customerIds) {
        const selection = await ctx.step('select-channel-' + customerId, async () => {
          const customer = await repository.getCustomer(principal, customerId);
          if (!customer || customer.companyId !== companyId) {
            return { code: 'CUSTOMER_NOT_IN_COMPANY', legalName: '未知客户', reason: '客户不属于当前企业工作区' };
          }
          const legalName = customer.legalName;
          if (!['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status)) {
            return { legalName, code: 'CUSTOMER_NOT_READY', reason: '客户尚未完成触达前核验' };
          }
          if (input.purpose === 'FIRST_TOUCH' && (await repository.getCustomerConversation(principal, customer.id))?.lastMessageAt) {
            return { legalName, code: 'EXISTING_CONVERSATION', reason: '客户已有沟通记录，请在统一会话继续联系' };
          }
          const channels = (await repository.listCustomerChannels(principal, customerId)).filter(verified);
          const selected = input.channels?.[customerId];
          const { salesContext, decideSales } = await import('./sales-decision.js');
          const plan = decideSales(await salesContext(repository, principal, companyId), customer);
          const scoped = plan.address
            ? channels.filter((c) => c.type === 'EMAIL' && c.address.trim().toLowerCase() === plan.address)
            : channels;
          if (plan.route === 'HOLD' || plan.route === 'NURTURE' || (plan.address && !scoped.length))
            return {
              legalName,
              code: 'SALES_REVIEW_REQUIRED',
              reason: plan.address ? '请先在客户档案核准对应采购负责人邮箱' : plan.reason,
            };
          const batchAiCtx = await buildOutreachReplyAiContext(repository, principal, companyId, customerId).catch(() => null);
          const channel = selected
            ? scoped.find(
                (candidate) => candidate.id === selected && (input.channelStrategy === 'AUTO' || candidate.type === input.channelStrategy),
              )
            : chooseBatchChannel(scoped, input.channelStrategy, batchAiCtx?.overrideChannelOrder);
          if (channel && !selected && scoped.filter((c) => c.type === channel.type).length > 1)
            return { legalName, code: 'RECIPIENT_REQUIRED', reason: '此渠道有多个已核验地址，请在客户详情中选择收件人' };
          const context = [
            plan.route === 'RFQ' ? '复核在期项目范围，不承诺投标或报价。' : '只探询需求，不得声称买方正在采购。',
            focusPrompt(input.focus),
          ]
            .filter(Boolean)
            .join(' ');
          if (channel) {
            try {
              await assertContact(repository, principal, { companyId, customerId, channelId: channel.id }, 'outreach');
            } catch (error) {
              if (error instanceof AppError && error.statusCode < 500) return { code: error.code, legalName, reason: error.message };
              throw error;
            }
          }
          if (
            !input.legacyRoute &&
            channel &&
            (await repository.listOutreachDrafts(principal, customerId)).some(
              (d) => d.channelId === channel.id && ['DRAFT', 'REVIEWED', 'COPIED'].includes(d.status),
            )
          )
            return { legalName, code: 'EXISTING_DRAFT', reason: '此渠道已有草稿，请在客户会话中核对。' };
          return channel
            ? { customer, channel, draftId: randomUUID(), context }
            : {
                legalName,
                code: 'CHANNEL_NOT_READY',
                reason: input.channelStrategy === 'AUTO' ? '没有已确认的可用触达渠道' : '没有已确认的 ' + input.channelStrategy + ' 渠道',
              };
        });
        if (!selection.customer) {
          skipped.push({ customerId, legalName: selection.legalName, code: selection.code, reason: selection.reason });
          continue;
        }
        const { customer, channel, draftId } = selection;
        const batchAiCtx = await buildOutreachReplyAiContext(repository, principal, companyId, customer.id).catch(() => null);
        const targetLanguage = batchAiCtx?.overrideLanguage ?? inferOutreachLanguage(customer.countryCode);
        const customerClaims = claimsForCustomer(claims, customer).filter((claim) => !claim.sensitive);
        if (!customerClaims.length) {
          skipped.push({
            customerId,
            legalName: customer.legalName,
            code: 'NO_PUBLIC_CLAIMS',
            reason: '该产品还没有可对外使用的已确认事实',
          });
          continue;
        }
        const generate = async () => {
          try {
            const content = curatedDemoCustomer(principal, customer)
              ? demoOutreach(customer, channel, targetLanguage)
              : await gateway.generateOutreachDraft({
                  company,
                  profile: attachAiDirectivesToProfile(businessProfile(profile, customerClaims), batchAiCtx?.directivesPayload ?? {}, {
                    outreachContext: selection.context,
                  }),
                  approvedClaims: customerClaims,
                  customer,
                  channel,
                  targetLanguage,
                } as never);
            return { content };
          } catch (error) {
            if (!(error instanceof ModelProviderError)) throw error;
            return { reason: error.message, retryable: error.retryable };
          }
        };
        const first = await ctx.step('generate-draft-' + customerId, generate);
        const generated = first.retryable ? await ctx.step('retry-generation-' + customerId, generate) : first;
        if (!generated.content) {
          skipped.push({ customerId, legalName: customer.legalName, code: 'DRAFT_GENERATION_FAILED', reason: generated.reason });
          continue;
        }
        const content = generated.content;
        const result = await ctx.step('save-draft-' + customerId, async () => {
          const saved = await repository.getOutreachDraft(principal, draftId);
          if (saved) return { draft: saved };
          let evidenceClaimIds: string[];
          try {
            evidenceClaimIds = draftEvidenceIds('evidenceClaimIds' in content ? content.evidenceClaimIds : undefined, customerClaims);
            await assertCurrentClaimBasis(repository, principal, companyId, evidenceClaimIds, true);
            await assertContact(repository, principal, { companyId, customerId, channelId: channel.id }, 'outreach');
          } catch (error) {
            if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
            return { code: error.code, reason: error.message };
          }
          const current = await repository.getCustomer(principal, customer.id);
          const currentChannels = await repository.listCustomerChannels(principal, customer.id);
          if (
            !current ||
            !['READY_FOR_OUTREACH', 'ACTIVE'].includes(current.status) ||
            !currentChannels.some((item) => item.id === channel.id && verified(item))
          ) {
            return { code: 'CHANNEL_NOT_READY', reason: '客户或渠道需要重新核验' };
          }
          if (input.purpose === 'FIRST_TOUCH' && (await repository.getCustomerConversation(principal, customer.id))?.lastMessageAt) {
            return { code: 'EXISTING_CONVERSATION', reason: '客户已有沟通记录，请在统一会话继续联系' };
          }
          const parentDraftId = latestReplaceableDraftId(await repository.listOutreachDrafts(principal, customer.id), channel.id);
          const draft = await repository.createOutreachDraft(principal, {
            id: draftId,
            companyId,
            customerId: customer.id,
            channelId: channel.id,
            channelType: channel.type,
            targetLanguage,
            subject: content.subject,
            chineseText: content.chineseText,
            localizedText: content.localizedText,
            rationale: [...(input.focus?.length ? ['拟稿方向 · ' + input.focus.join(' / ')] : []), ...content.rationale],
            warnings: [...content.warnings, ...(!customerClaims.length ? ['缺少适用于本客户且可对外引用的产品主张，仅询问需求'] : [])],
            evidenceClaimIds,
            modelProvider: content.provider,
            modelName: content.model,
            modelMode: content.mode,
            parentDraftId,
          });
          return { draft };
        });
        if (result.draft) items.push({ customer, channel, draft: result.draft });
        else skipped.push({ customerId, legalName: customer.legalName, code: result.code, reason: result.reason });
      }
      const batchId = ctx.runId;
      const summary = { requested: customerIds.length, generated: items.length, skipped: skipped.length };
      await ctx.step('audit-outreach-batch', () =>
        repository.appendAudit(principal, {
          action: input.legacyRoute ? 'outreach_batch.generated' : 'OUTREACH_BATCH_GENERATED',
          entityType: 'outreach_batch',
          entityId: batchId,
          requestId: ctx.stepIdempotencyKey('audit-outreach-batch'),
          after: {
            companyId,
            channelStrategy: input.channelStrategy,
            requestedCount: summary.requested,
            generatedCount: summary.generated,
            skippedCount: summary.skipped,
            draftIds: items.map(({ draft }) => draft.id),
          },
        }),
      );
      return { batchId, summary, items, skipped, reviewRequired: true, manualExecutionOnly: true };
    },
  });
}

export async function waitForOutreachBatch(runner: WorkflowRunner, runId: string): Promise<OutreachBatchResult> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const run = await runner.queryRun(runId);
    if (run.status === 'completed') return run.output as OutreachBatchResult;
    if (run.status === 'failed' || run.status === 'cancelled')
      throw new AppError(409, 'OUTREACH_BATCH_FAILED', run.error ?? '批量拟稿已取消', { runId });
    await delay(100);
  }
  throw new AppError(504, 'OUTREACH_BATCH_PROCESSING', '批量拟稿仍在处理，可按任务编号查询', { runId });
}
