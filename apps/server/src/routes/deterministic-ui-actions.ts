import { assertCurrentClaimBasis } from '../db/profile-facts.js';
import { assertOutreachReady } from '../db/customer-verification.js';
import { buyerOutcome, saveBuyerFeedback } from '../workflows/buyer-feedback.js';
/**
 * 确定性页面 ui-actions 处理器。
 *
 * 这些动作与 agent 写工具共享同一 Repository/domain 状态机，但不经过 LLM 与审批队列；
 * 入参契约面向确定性 UI，审计与 UI 块持久化由 threads.ts 的统一 ui-actions 通道完成。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, type UiBlock } from '@firefly/shared';
import { assertOpportunityUpdateGates, providerDefinition } from '@firefly/domain';
import type { Customer, WorkspaceRecord } from '../db/types.js';
import { resolveCompanyScope } from '../tools/company-scope.js';
import { registrationData, registrationSchema } from './integrations.js';
import {
  contentProjectCardBlocks,
  conversationTimelineBlock,
  customerDetailWithQueue,
  integrationStatusBlock,
  leadTableBlock,
  opportunityChecklistBlock,
  successNotice,
} from '../tools/ui-blocks.js';
import type { BlockUpdate, HandlerInput, HandlerResult, ThreadRoutesContext, UiHandler } from './threads.js';
import { assessConversationInquiryBestEffort } from '../conversations/inquiry-assessment.js';

// 实体主键 id 一律 uuid（PG uuid 列）：非 UUID 输入在 zod 层 400，不再穿透为 22P02→500。
// 例外：targetMarketId / memory 的 key 与 replaces 保持宽松字符串（recordKey/记忆键本就不是 uuid）。
const id = z.string().uuid();
const channelTypes = ['EMAIL', 'LINKEDIN', 'FACEBOOK', 'WHATSAPP', 'WEBSITE'] as const;
const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);
const compactUpdate = (input: HandlerInput, block: BlockUpdate['block']): BlockUpdate[] => [
  { block, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) },
];
const noticeResult = (input: HandlerInput, message: string, detail: string, data: unknown): HandlerResult => ({
  message,
  updates: compactUpdate(input, successNotice(message, detail)),
  data,
});

async function buyerReviewResult(
  ctx: ThreadRoutesContext,
  input: HandlerInput,
  jobId: string,
  message: string,
  data: unknown,
): Promise<HandlerResult> {
  const { blockId } = input.body;
  if (!input.thread || !blockId) return { message, data };
  const original = (await ctx.runtime.listEvents(input.thread.id)).reverse().flatMap((event) => {
    const block = event.type === 'ui_block' ? (event.payload['block'] as UiBlock | undefined) : undefined;
    return block?.id === blockId && block.component === 'LeadTable' ? [block] : [];
  })[0];
  const rows = original?.props.leads;
  if (!original || !Array.isArray(rows) || !rows.some((row) => row?.jobId === jobId)) return { message, data };
  const job = await ctx.repository.getDiscoveryJob(input.principal, jobId);
  if (!job) return { message, data };
  const [leads, reviews] = await Promise.all([
    ctx.repository.listDiscoveryLeads(input.principal, jobId),
    ctx.repository.listWorkspaceRecords(input.principal, job.companyId, 'BUYER_REVIEW', `${jobId}:`),
  ]);
  const updated = leadTableBlock(leads, reviews)?.props.leads;
  if (!Array.isArray(updated)) return { message, data };
  const byId = new Map(updated.map((row) => [row.leadId, row]));
  return {
    message,
    data,
    updates: [
      {
        block: {
          ...original,
          props: { ...original.props, leads: rows.map((row) => (row?.jobId === jobId ? (byId.get(row.leadId) ?? row) : row)) },
        },
        replaceBlockId: original.id,
      },
    ],
  };
}

async function requireCustomer(ctx: ThreadRoutesContext, input: HandlerInput, customerId: string): Promise<Customer> {
  const customer = await ctx.repository.getCustomer(input.principal, customerId);
  if (!customer || (input.thread?.companyId && customer.companyId !== input.thread.companyId)) throw notFound('客户档案');
  return customer;
}

function companyIdFor(ctx: ThreadRoutesContext, input: HandlerInput): Promise<string> {
  return resolveCompanyScope(ctx.repository, input.principal, { companyId: input.body.payload['companyId'] }, input.thread?.companyId);
}

/**
 * 客户详情卡是同一客户在同一对话里的状态投影，不是流水账：
 * 链式替换该客户的前一张详情卡，避免对同一客户连续操作（批量完结跟进、登记渠道、
 * 更新记忆）时每步都追加一张内容近乎相同的卡，把对话流刷屏。
 * 首次查看没有前卡可替换，仍按原样追加在流尾。
 */
async function customerDetailResult(
  ctx: ThreadRoutesContext,
  input: HandlerInput,
  customer: Customer,
  message: string,
  detail: string,
  data: unknown,
): Promise<HandlerResult> {
  const block = await customerDetailWithQueue(ctx.repository, input.principal, customer);
  const priorPanelId = input.thread
    ? (await ctx.runtime.listEvents(input.thread.id)).reverse().flatMap((event) => {
        const prior = event.type === 'ui_block' ? (event.payload['block'] as UiBlock | undefined) : undefined;
        return prior?.component === 'CustomerDetailPanel' && prior.props['customerId'] === customer.id ? [prior.id] : [];
      })[0]
    : undefined;
  return {
    message,
    updates: [
      { block: successNotice(message, detail), ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) },
      { block, ...(priorPanelId ? { replaceBlockId: priorPanelId } : {}) },
    ],
    data,
  };
}

// ---------------------------------------------------------------------------
// 1. import-messages：批量手工导入统一会话
// ---------------------------------------------------------------------------

const importMessagesSchema = z.object({
  customerId: id,
  messages: z
    .array(
      z.object({
        direction: z.enum(['INBOUND', 'OUTBOUND']),
        channelType: z.enum(channelTypes),
        channelId: id.optional(),
        sentAt: z.string().datetime(),
        originalText: z.string().trim().min(1).max(10_000),
        chineseText: z.string().trim().min(1).max(10_000).optional(),
        externalReference: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .min(1, '至少需要一条消息')
    .max(100, '单次最多导入 100 条消息'),
});

type ImportMessageInput = z.infer<typeof importMessagesSchema>['messages'][number];
const sameImportedMessage = (
  left: { direction: string; channelId: string; occurredAt: string; originalText: string },
  right: ImportMessageInput & { channelId: string },
): boolean =>
  left.direction === right.direction &&
  left.channelId === right.channelId &&
  Date.parse(left.occurredAt) === Date.parse(right.sentAt) &&
  left.originalText === right.originalText;

async function importMessages(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = importMessagesSchema.parse(input.body.payload);
  const customer = await requireCustomer(ctx, input, body.customerId);
  const channels = await ctx.repository.listCustomerChannels(input.principal, customer.id);
  const conversation = await ctx.repository.ensureConversation(input.principal, customer.companyId, customer.id);
  const timeline = await ctx.repository.listConversationMessages(input.principal, conversation.id);
  const ordered = [...body.messages].sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt));
  // 先解析整批渠道，避免批内后半段失败时产生半导入状态。
  const channelByMessage = new Map<ImportMessageInput, (typeof channels)[number]>();
  for (const item of ordered) {
    const matches = channels.filter(
      (row) =>
        row.type === item.channelType &&
        ['OPERATOR_CONFIRMED', 'VERIFIED'].includes(row.verificationStatus) &&
        (!item.channelId || row.id === item.channelId),
    );
    if (matches.length > 1) throw new AppError(409, 'CHANNEL_AMBIGUOUS', '该客户有多个同类渠道，请选择本条往来的具体邮箱或账号');
    const channel = matches[0];
    if (!channel) throw new AppError(404, 'CHANNEL_NOT_FOUND', `客户尚未登记 ${item.channelType} 渠道，请先登记并确认渠道归属`);
    channelByMessage.set(item, channel);
  }
  const imported = [];
  const duplicated = [];
  const batchTouched = new Set<string>();

  for (const item of ordered) {
    const channel = channelByMessage.get(item)!;
    const normalized = { ...item, channelId: channel.id };
    const duplicate = timeline.find(
      (row) => (item.externalReference && row.externalReference === item.externalReference) || sameImportedMessage(row, normalized),
    );
    if (duplicate) {
      duplicated.push(duplicate);
      batchTouched.add(duplicate.id);
      continue;
    }
    const message = await ctx.repository.createConversationMessage(input.principal, {
      companyId: customer.companyId,
      conversationId: conversation.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: channel.type,
      direction: item.direction,
      origin: 'MANUAL_IMPORT',
      originalText: item.originalText,
      chineseText: item.chineseText ?? item.originalText,
      externalReference: item.externalReference ?? null,
      occurredAt: item.sentAt,
    });
    timeline.push(message);
    imported.push(message);
    batchTouched.add(message.id);
  }

  const finalMessages = await ctx.repository.listConversationMessages(input.principal, conversation.id);
  const latest = finalMessages.at(-1);
  if (customer.status !== 'DISQUALIFIED' && latest && batchTouched.has(latest.id) && imported.length) {
    const isAutoNextAction =
      !customer.nextAction?.trim() ||
      /^(?:处理客户最新回复并形成下一步|等待客户回复|核对客户回复并准备下一步动作|待首次触达|待跟进)$/.test(customer.nextAction.trim());
    await ctx.repository.updateCustomer(input.principal, customer.id, {
      ...(customer.status === 'READY_FOR_OUTREACH' ? { status: 'ACTIVE' } : {}),
      ...(isAutoNextAction
        ? {
            nextAction: latest.direction === 'INBOUND' ? '处理客户最新回复并形成下一步' : '等待客户回复',
            nextActionAt: null,
          }
        : {}),
    });
  }
  await ctx.repository.appendAudit(input.principal, {
    action: 'CONVERSATION_MESSAGES_IMPORTED',
    entityType: 'conversation',
    entityId: conversation.id,
    after: { customerId: customer.id, importedCount: imported.length, duplicateCount: duplicated.length },
  });
  /* 询盘意向钩子：手工/截图导入是生产主导来信路径。仅在确有新进 INBOUND 时触发；
   * staleness 闸门在服务内（已评估过最新来信的会话不会重复花钱）；失败不拖累导入主链。 */
  if (ctx.modelGateway && imported.some((m) => m.direction === 'INBOUND')) {
    assessConversationInquiryBestEffort(ctx.repository, ctx.modelGateway, input.principal, customer.id);
  }
  const refreshedCustomer = await ctx.repository.getCustomer(input.principal, customer.id);
  const timelineBlock = conversationTimelineBlock(finalMessages, customer.legalName);
  const notice = successNotice('会话消息已导入', `新增 ${imported.length} 条，跳过重复 ${duplicated.length} 条。`);
  return {
    message: `已导入 ${imported.length} 条会话消息`,
    updates: [
      { block: notice, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) },
      ...(timelineBlock ? [{ block: timelineBlock }] : []),
    ],
    data: {
      conversationId: conversation.id,
      importedCount: imported.length,
      duplicateCount: duplicated.length,
      messages: imported,
      duplicates: duplicated,
      customer: refreshedCustomer,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. register-channel：登记并确认客户渠道
// ---------------------------------------------------------------------------

const registerChannelSchema = z
  .object({
    customerId: id,
    type: z.enum(channelTypes),
    value: z.string().trim().min(3).max(1_000),
    confirmOwnership: z.literal(true),
    contactId: id.optional(),
  })
  .superRefine((value, issueCtx) => {
    const fail = (path: string, message: string): void => {
      issueCtx.addIssue({ code: 'custom', path: [path], message });
    };
    if (value.type === 'EMAIL' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.value)) fail('value', '邮箱格式不正确');
    if (['LINKEDIN', 'FACEBOOK', 'WEBSITE'].includes(value.type) && !/^https?:\/\/.+/i.test(value.value))
      fail('value', '该渠道必须填写完整网址');
    if (value.type === 'WHATSAPP' && !/^\+[1-9]\d{6,14}$/.test(value.value.replace(/[\s()-]/g, '')))
      fail('value', 'WhatsApp 请使用带国家码的号码，例如 +5511999999999');
  });

async function registerChannel(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = registerChannelSchema.parse(input.body.payload);
  const customer = await requireCustomer(ctx, input, body.customerId);
  const contact = body.contactId ? customer.contacts.find((row) => row.id === body.contactId) : undefined;
  if (body.contactId && !contact) throw new AppError(422, 'CONTACT_NOT_IN_CUSTOMER', '联系人不属于该客户');
  const address = body.type === 'WHATSAPP' ? body.value.replace(/[\s()-]/g, '') : body.value;
  const channel = await ctx.repository.createCustomerChannel(input.principal, {
    companyId: customer.companyId,
    customerId: customer.id,
    contactId: contact?.id ?? null,
    type: body.type,
    scope: contact ? 'CONTACT' : 'COMPANY',
    address,
    displayName: contact ? `${contact.fullName} · ${body.type}` : `${customer.legalName} · ${body.type}`,
    verificationStatus: 'OPERATOR_CONFIRMED',
    sourceUrl: null,
  });
  await ctx.repository.appendAudit(input.principal, {
    action: 'CUSTOMER_CHANNEL_REGISTERED',
    entityType: 'customer_channel',
    entityId: channel.id,
    after: { customerId: customer.id, type: channel.type, scope: channel.scope, verificationStatus: channel.verificationStatus },
  });
  const refreshed = await ctx.repository.getCustomer(input.principal, customer.id);
  return customerDetailResult(ctx, input, refreshed ?? customer, '渠道已登记', '该渠道已由运营确认归属，可用于触达与回复。', { channel });
}

// ---------------------------------------------------------------------------
// 3. update-customer：客户状态/负责人/下一步/标签
// ---------------------------------------------------------------------------

const updateCustomerSchema = z.object({
  customerId: id,
  patch: z
    .object({
      status: z.enum(['VERIFYING', 'READY_FOR_OUTREACH', 'ACTIVE', 'NURTURING', 'DISQUALIFIED']).optional(),
      ownerUserId: id.optional(),
      nextAction: z.string().trim().min(1).max(500).optional(),
      plannedAt: z.string().datetime().nullable().optional(),
      tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    })
    .refine((value) => Object.keys(value).length > 0, '至少提供一个需要修改的字段'),
});

async function updateCustomer(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = updateCustomerSchema.parse(input.body.payload);
  const before = await requireCustomer(ctx, input, body.customerId);
  const patchInput = body.patch;
  if (patchInput.status === 'READY_FOR_OUTREACH' || (patchInput.status === 'ACTIVE' && before.status !== 'ACTIVE'))
    await assertOutreachReady(ctx.repository, input.principal, before.id);
  if (patchInput.ownerUserId) {
    const members = await ctx.repository.listTenantMembers(input.principal);
    if (!members.some((member) => member.id === patchInput.ownerUserId && member.status === 'ACTIVE')) {
      throw new AppError(422, 'OWNER_UNKNOWN', '负责人不在企业团队');
    }
  }
  const patch: Record<string, unknown> = {};
  if (patchInput.status !== undefined) patch['status'] = patchInput.status;
  if (patchInput.ownerUserId !== undefined) patch['ownerUserId'] = patchInput.ownerUserId;
  if (patchInput.nextAction !== undefined) patch['nextAction'] = patchInput.nextAction;
  if (patchInput.plannedAt !== undefined) patch['nextActionAt'] = patchInput.plannedAt;
  if (patchInput.tags !== undefined) patch['tags'] = patchInput.tags;
  const customer = await ctx.repository.updateCustomer(input.principal, before.id, patch as never);
  if (!customer) throw notFound('客户档案');
  await ctx.repository.appendAudit(input.principal, {
    action: 'CUSTOMER_UPDATED',
    entityType: 'customer',
    entityId: before.id,
    before: {
      status: before.status,
      ownerUserId: before.ownerUserId,
      nextAction: before.nextAction,
      nextActionAt: before.nextActionAt,
      tags: before.tags,
    },
    after: patch,
  });
  return customerDetailResult(
    ctx,
    input,
    customer,
    '客户信息已更新',
    patchInput.status === 'READY_FOR_OUTREACH' ? '客户和联系方式已核对，可以准备联系草稿。' : '客户档案已更新。',
    { customer },
  );
}

// ---------------------------------------------------------------------------
// 4. decide-review-action：复盘行动项决策
// ---------------------------------------------------------------------------

async function decideReviewAction(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = z
    .object({
      actionId: id,
      decision: z.enum(['APPLIED', 'REJECTED']),
      comment: z.string().trim().max(1_000).optional(),
    })
    .parse(input.body.payload);
  const action = await ctx.repository.decideReviewAction(
    input.principal,
    body.actionId,
    body.decision,
    input.thread?.companyId ?? undefined,
  );
  if (!action) throw new AppError(409, 'REVIEW_ACTION_NOT_OPEN', '改进动作不存在或已处理');
  await ctx.repository.appendAudit(input.principal, {
    action: 'REVIEW_ACTION_DECIDED',
    entityType: 'review_action',
    entityId: action.id,
    after: { status: action.status, area: action.area, comment: body.comment ?? null },
  });
  return noticeResult(input, body.decision === 'APPLIED' ? '改进动作已应用' : '改进动作已驳回', body.comment ?? '复盘行动项状态已更新。', {
    action,
  });
}

// ---------------------------------------------------------------------------
// 5. upsert-buyer-review：候选企业暂缓/恢复
// ---------------------------------------------------------------------------

async function upsertBuyerReview(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = z
    .object({
      jobId: id,
      leadId: id,
      // 锁定契约使用 ACTIVE；现行确定性 UI 与 tools 使用 OPEN。两者都映射到底层 canonical OPEN。
      status: z.enum(['DEFERRED', 'ACTIVE', 'OPEN']),
      reason: z.enum(['产品不匹配', '主体待核实', '已有合作方', '时机未到']).optional(),
    })
    .parse(input.body.payload);
  const job = await ctx.repository.getDiscoveryJob(input.principal, body.jobId);
  if (!job || (input.thread?.companyId && input.thread.companyId !== job.companyId)) throw notFound('获客批次');
  const lead = (await ctx.repository.listDiscoveryLeads(input.principal, job.id)).find((row) => row.id === body.leadId);
  if (!lead) throw notFound('本批候选企业');
  if (body.status === 'DEFERRED' && !body.reason) throw new AppError(422, 'REASON_REQUIRED', '请选择暂缓原因');
  const deferred = body.status === 'DEFERRED';
  const outcome = deferred && body.reason === '产品不匹配' ? 'NO_FIT' : deferred && body.reason === '时机未到' ? 'NOT_NOW' : null;
  const record = await saveBuyerFeedback(ctx.repository, input.principal, job, lead, {
    state: deferred ? 'DEFERRED' : 'OPEN',
    status: body.status,
    reason: deferred ? (body.reason ?? null) : null,
    outcome,
    revisitOn: outcome === 'NOT_NOW' ? new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10) : null,
  });
  return buyerReviewResult(ctx, input, job.id, body.status === 'DEFERRED' ? '候选企业已暂缓' : '候选企业已恢复', {
    record,
    item: { id: record.id, ...record.data, updatedAt: record.updatedAt },
  });
}

async function recordBuyerOutcome(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = z
    .object({
      jobId: z.string().uuid(),
      leadId: z.string().uuid(),
      outcome: buyerOutcome,
      note: z.string().trim().min(1).max(600).optional(),
      revisitOn: z.iso.date().optional(),
    })
    .parse(input.body.payload);
  const job = await ctx.repository.getDiscoveryJob(input.principal, body.jobId);
  const companyId = input.thread?.companyId;
  if (!job || (companyId && companyId !== job.companyId)) throw notFound('获客批次');
  const lead = (await ctx.repository.listDiscoveryLeads(input.principal, job.id)).find((row) => row.id === body.leadId);
  if (!lead) throw notFound('本批候选企业');
  const parked = body.outcome === 'NO_FIT' || body.outcome === 'NOT_NOW';
  const record = await saveBuyerFeedback(ctx.repository, input.principal, job, lead, {
    state: parked ? 'DEFERRED' : 'OPEN',
    outcome: body.outcome,
    note: body.note ?? null,
    reason: body.outcome === 'NO_FIT' ? '产品不匹配' : body.outcome === 'NOT_NOW' ? '时机未到' : null,
    revisitOn: body.outcome === 'NOT_NOW' ? (body.revisitOn ?? new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)) : null,
  });
  return buyerReviewResult(ctx, input, job.id, '已记录客户反馈', { record });
}

// ---------------------------------------------------------------------------
// 6. set-target-market-status：目标市场 ACTIVE/PAUSED
// ---------------------------------------------------------------------------

async function findWorkspaceRecord(
  ctx: ThreadRoutesContext,
  input: HandlerInput,
  kind: string,
  recordId: string,
): Promise<{ companyId: string; record: WorkspaceRecord } | null> {
  for (const company of await ctx.repository.listCompanies(input.principal)) {
    if (input.thread?.companyId && company.id !== input.thread.companyId) continue;
    const records = await ctx.repository.listWorkspaceRecords(input.principal, company.id, kind);
    const record = records.find((row) => row.id === recordId || row.recordKey === recordId);
    if (record) return { companyId: company.id, record };
  }
  return null;
}

async function setTargetMarketStatus(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  // targetMarketId 保持宽松：TARGET_MARKET 工作区记录既可按主键 id 也可按 recordKey
  //（select-markets 写入的是 sha256 hex，前端测试态另有 'tm-1' 之类标识）寻址，不能收紧为 uuid。
  const body = z.object({ targetMarketId: z.string().min(1), status: z.enum(['ACTIVE', 'PAUSED']) }).parse(input.body.payload);
  const found = await findWorkspaceRecord(ctx, input, 'TARGET_MARKET', body.targetMarketId);
  if (!found) throw notFound('目标市场');
  const record = await ctx.repository.updateWorkspaceRecord(input.principal, found.companyId, 'TARGET_MARKET', found.record.recordKey, {
    state: body.status,
    status: body.status,
    updatedBy: input.principal.userId,
  });
  await ctx.repository.appendAudit(input.principal, {
    action: 'TARGET_MARKET_STATUS_UPDATED',
    entityType: 'workspace_record',
    entityId: record.id,
    after: { companyId: found.companyId, state: body.status, status: body.status },
  });
  return noticeResult(input, '目标市场状态已更新', `目标市场已${body.status === 'ACTIVE' ? '恢复跟进' : '暂停'}。`, {
    target: { id: record.id, ...record.data, updatedAt: record.updatedAt },
    record,
  });
}

// ---------------------------------------------------------------------------
// 7. update-opportunity：商机阶段/状态与下一步
// ---------------------------------------------------------------------------

const updateOpportunitySchema = z
  .object({
    opportunityId: id,
    stage: z.enum(['NEED_DISCOVERY', 'NEED_CLARIFICATION', 'TECHNICAL_VALIDATION', 'SOLUTION_COORDINATION', 'MUTUAL_ACTION']).optional(),
    status: z.enum(['ACTIVE', 'ON_HOLD', 'WON', 'LOST']).optional(),
    lostReason: z.string().trim().max(500).nullable().optional(),
    demandSummary: z.string().max(2_000).optional(),
    customerNextStep: z.string().max(800).optional(),
    sellerNextStep: z.string().max(800).optional(),
    nextStepAt: z.string().datetime().optional(),
    demandConfirmed: z.boolean().optional(),
    customerWillingNextStep: z.boolean().optional(),
    quantityOrTimelineConfirmed: z.boolean().optional(),
    technicalFitVerified: z.boolean().optional(),
    decisionChain: z.array(z.record(z.string(), z.unknown())).optional(),
    ownerUserId: id.optional(),
  })
  .refine(
    (value) =>
      [
        'stage',
        'status',
        'lostReason',
        'demandSummary',
        'customerNextStep',
        'sellerNextStep',
        'nextStepAt',
        'demandConfirmed',
        'customerWillingNextStep',
        'quantityOrTimelineConfirmed',
        'technicalFitVerified',
        'decisionChain',
        'ownerUserId',
      ].some((key) => value[key as keyof typeof value] !== undefined),
    '至少提供一个需要修改的字段',
  );

async function updateOpportunity(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = updateOpportunitySchema.parse(input.body.payload);
  const before = await ctx.repository.getOpportunity(input.principal, body.opportunityId);
  if (!before || (input.thread?.companyId && before.companyId !== input.thread.companyId)) throw notFound('商机');
  const next = {
    stage: body.stage ?? before.stage,
    demandConfirmed: body.demandConfirmed ?? before.demandConfirmed,
    customerWillingNextStep: body.customerWillingNextStep ?? before.customerWillingNextStep,
    quantityOrTimelineConfirmed: body.quantityOrTimelineConfirmed ?? before.quantityOrTimelineConfirmed,
    technicalFitVerified: body.technicalFitVerified ?? before.technicalFitVerified,
    customerNextStep: body.customerNextStep ?? before.customerNextStep,
    sellerNextStep: body.sellerNextStep ?? before.sellerNextStep,
    decisionChain: (body.decisionChain ?? before.decisionChain) as Array<{ verified?: boolean }>,
  };
  assertOpportunityUpdateGates(
    {
      ...(body.stage ? { stage: body.stage } : {}),
      ...(body.status ? { status: body.status } : {}),
      lostReason: body.lostReason ?? null,
    },
    { stage: before.stage },
    next,
  );
  const patch: Record<string, unknown> = {};
  for (const key of [
    'stage',
    'status',
    'lostReason',
    'demandSummary',
    'customerNextStep',
    'sellerNextStep',
    'nextStepAt',
    'demandConfirmed',
    'customerWillingNextStep',
    'quantityOrTimelineConfirmed',
    'technicalFitVerified',
    'decisionChain',
    'ownerUserId',
  ] as const) {
    if (body[key] !== undefined) patch[key] = body[key];
  }
  const opportunity = await ctx.repository.updateOpportunity(input.principal, before.id, patch as never);
  if (!opportunity) throw notFound('商机');
  await ctx.repository.appendAudit(input.principal, {
    action: 'OPPORTUNITY_UPDATED',
    entityType: 'opportunity',
    entityId: opportunity.id,
    before: { stage: before.stage, status: before.status },
    after: patch,
  });
  const customer = await ctx.repository.getCustomer(input.principal, opportunity.customerId);
  const notice = successNotice('商机已更新', body.status === 'WON' ? '商机已确认成交。' : '商机信息已更新。');
  return {
    message: '商机已更新',
    updates: [
      { block: notice, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) },
      { block: opportunityChecklistBlock(opportunity, customer?.legalName) },
    ],
    data: { opportunity },
  };
}

// ---------------------------------------------------------------------------
// 8. decide-opportunity-task：商机协同任务
// ---------------------------------------------------------------------------

async function decideOpportunityTask(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = z
    .object({
      taskId: id,
      decision: z.enum(['DONE', 'CANCELLED']),
      result: z.string().trim().max(1_000).optional(),
    })
    .parse(input.body.payload);
  const task = await ctx.repository.decideOpportunityTask(
    input.principal,
    body.taskId,
    body.decision,
    body.result ?? null,
    input.thread?.companyId ?? undefined,
  );
  if (!task) throw new AppError(409, 'TASK_NOT_OPEN', '协同任务不存在或已处理');
  await ctx.repository.appendAudit(input.principal, {
    action: 'OPPORTUNITY_TASK_DECIDED',
    entityType: 'opportunity_task',
    entityId: task.id,
    after: { decision: body.decision, result: body.result ?? null },
  });
  return noticeResult(input, body.decision === 'DONE' ? '协同任务已完成' : '协同任务已取消', `「${task.title}」已处理。`, { task });
}

// ---------------------------------------------------------------------------
// 9. transition-content：内容复核/导出
// ---------------------------------------------------------------------------

async function transitionContent(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = z.object({ projectId: id, action: z.enum(['review', 'export']) }).parse(input.body.payload);
  return ctx.repository.atomic(input.principal, 'content:' + body.projectId, async () => {
    const existing = await ctx.repository.getContentProject(input.principal, body.projectId);
    const target = body.action === 'review' ? 'REVIEWED' : 'EXPORTED';
    if (
      !existing ||
      (body.action === 'review' && existing.status !== 'DRAFT') ||
      (body.action === 'export' && existing.status !== 'REVIEWED')
    ) {
      throw new AppError(
        409,
        body.action === 'review' ? 'CONTENT_REVIEW_CONFLICT' : 'CONTENT_EXPORT_CONFLICT',
        body.action === 'review' ? '内容不存在、已处理或不是待复核状态' : '内容必须先完成复核，且不能重复标记导出',
      );
    }
    if (input.thread?.companyId && input.thread.companyId !== existing.companyId) throw notFound('内容项目');
    try {
      await assertCurrentClaimBasis(ctx.repository, input.principal, existing.companyId, existing.evidenceClaimIds, true);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'DRAFT_EVIDENCE_CHANGED') throw error;
      const claims = await ctx.repository.listCompanyClaims(input.principal, existing.companyId);
      const affected = [];
      for (const claim of claims.filter((c) => existing.evidenceClaimIds.includes(c.id))) {
        try {
          await assertCurrentClaimBasis(ctx.repository, input.principal, existing.companyId, [claim.id], true);
        } catch (reason) {
          if (!(reason instanceof AppError) || reason.code !== 'DRAFT_EVIDENCE_CHANGED') throw reason;
          const lines = existing.chineseBody
            .split(/\n+/)
            .flatMap((line, index) =>
              line.includes(claim.claimText) || (claim.product && line.includes(claim.product)) ? [index + 1] : [],
            );
          affected.push(
            (claim.product || '企业事实') + (lines.length ? '，请核对中文稿第 ' + lines.join('、') + ' 段' : '，请复核中外文正文'),
          );
        }
      }
      throw new AppError(409, error.code, '内容引用的依据已失效。原稿已保留。' + affected.join('。'));
    }
    for (const id of existing.assetIds) {
      const asset = await ctx.repository.getContentAsset(input.principal, id);
      if (!asset?.rightsConfirmed || !asset.publicApproved || asset.companyId !== existing.companyId)
        throw new AppError(409, 'CONTENT_ASSET_NOT_APPROVED', '引用素材已失效或未授权公开，请更换后重新复核');
    }
    const project = await ctx.repository.transitionContentProject(input.principal, body.projectId, target);
    if (!project) {
      throw new AppError(
        409,
        body.action === 'review' ? 'CONTENT_REVIEW_CONFLICT' : 'CONTENT_EXPORT_CONFLICT',
        body.action === 'review' ? '内容不存在、已处理或不是待复核状态' : '内容必须先完成复核，且不能重复标记导出',
      );
    }
    await ctx.repository.appendAudit(input.principal, {
      action: body.action === 'review' ? 'CONTENT_REVIEWED' : 'CONTENT_EXPORTED',
      entityType: 'content_project',
      entityId: project.id,
      after: { status: project.status, version: project.version, format: project.format },
    });
    const card = contentProjectCardBlocks([project])[0];
    const notice = successNotice(
      body.action === 'review' ? '内容已复核通过' : '内容已标记导出',
      body.action === 'review' ? '内容已复核通过，可以导出发布。' : '内容已标记为已导出，请勿重复发布。',
    );
    return {
      message: body.action === 'review' ? '内容已复核通过' : '内容已标记导出',
      updates: [
        { block: notice, ...(input.body.blockId ? { replaceBlockId: input.body.blockId } : {}) },
        ...(card ? [{ block: card }] : []),
      ],
      data: { project },
    };
  });
}

// ---------------------------------------------------------------------------
// 10. memory-add：客户记忆追加（幂等 key + 乐观版本）
// ---------------------------------------------------------------------------

const memoryKinds = ['需求', '异议', '采购周期', '决策链', '我方承诺', '客户承诺', '待确认'] as const;
const memoryAddSchema = z.object({
  customerId: id,
  kind: z.enum(memoryKinds),
  key: z.string().trim().min(1).max(160).optional(),
  content: z.string().trim().min(1).max(2_000),
  sourceMessageId: id.optional(),
  expectedVersion: z.number().int().nonnegative().optional(),
  dueAt: z.string().datetime().nullable().optional(),
  replaces: id.optional(),
});

async function memoryAdd(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = memoryAddSchema.parse(input.body.payload);
  const customer = await requireCustomer(ctx, input, body.customerId);
  const conversation = await ctx.repository.getCustomerConversation(input.principal, customer.id);
  const messages = conversation ? await ctx.repository.listConversationMessages(input.principal, conversation.id) : [];
  if (body.sourceMessageId && !messages.some((message) => message.id === body.sourceMessageId)) throw notFound('来源消息');
  const existingMemory = Array.isArray(customer.profile['communicationMemory'])
    ? (customer.profile['communicationMemory'] as unknown[])
    : [];
  const expected = body.expectedVersion ?? existingMemory.length;
  const entries = await ctx.repository.createCustomerMemory(
    input.principal,
    customer.id,
    {
      key: body.key ?? randomUUID(),
      sourceMessageId: body.sourceMessageId ?? 'manual-entry',
      kind: body.kind,
      text: body.content,
      author: input.principal.userId,
      ...(body.dueAt !== undefined ? { dueAt: body.dueAt } : {}),
      ...(body.replaces ? { replaces: body.replaces } : {}),
    },
    expected,
  );
  if (!entries) throw notFound('客户档案');
  await ctx.repository.appendAudit(input.principal, {
    action: 'CUSTOMER_MEMORY_ADDED',
    entityType: 'customer',
    entityId: customer.id,
    after: {
      kind: body.kind,
      key: body.key ?? null,
      sourceMessageId: body.sourceMessageId ?? null,
      expectedVersion: expected,
      entryCount: entries.length,
    },
  });
  const refreshed = await ctx.repository.getCustomer(input.principal, customer.id);
  return customerDetailResult(ctx, input, refreshed ?? customer, '客户记忆已更新', `${body.kind}记忆已追加，后续回复与复盘将引用该事实。`, {
    entries,
    memory: entries,
  });
}

// ---------------------------------------------------------------------------
// 11. register-integration：非托管集成资产登记
// ---------------------------------------------------------------------------

// 校验逻辑与 REST 端点 `PUT /api/v1/companies/:id/integrations/:provider` 共享
// （registrationSchema/publicPage/registrationData 均逐行对齐旧 sales-workspace.js）。
async function registerIntegration(ctx: ThreadRoutesContext, input: HandlerInput): Promise<HandlerResult> {
  const body = z
    .object({ provider: z.string().trim().min(1).max(32), fields: z.record(z.string(), z.unknown()) })
    .parse(input.body.payload);
  const definition = providerDefinition(body.provider);
  if (!definition || definition.managed) throw notFound('可登记的接口');
  const fields = registrationSchema.parse(body.fields);
  const data = registrationData(definition, fields);
  const companyId = await companyIdFor(ctx, input);
  const record = await ctx.repository.updateWorkspaceRecord(input.principal, companyId, 'INTEGRATION', definition.id, data);
  await ctx.repository.appendAudit(input.principal, {
    action: 'INTEGRATION_REGISTERED',
    entityType: 'workspace_record',
    entityId: record.id,
    after: { companyId, provider: definition.id, prepared: data['prepared'] },
  });
  const records = await ctx.repository.listWorkspaceRecords(input.principal, companyId, 'INTEGRATION');
  const block = ctx.env
    ? await integrationStatusBlock(ctx.repository, input.principal, companyId, ctx.env, records)
    : successNotice('集成已登记', `${definition.name} 集成信息已保存。`);
  return {
    message: '集成资产已登记',
    updates: compactUpdate(input, block),
    data: { configuration: record.data, updatedAt: record.updatedAt, record },
  };
}

/** 11 个确定性动作表（键名即前端契约）。 */
export function deterministicUiActionHandlers(ctx: ThreadRoutesContext): Record<string, UiHandler> {
  return {
    'import-messages': (input) => importMessages(ctx, input),
    'register-channel': (input) => registerChannel(ctx, input),
    'update-customer': (input) => updateCustomer(ctx, input),
    'decide-review-action': (input) => decideReviewAction(ctx, input),
    'upsert-buyer-review': (input) => upsertBuyerReview(ctx, input),
    'record-buyer-outcome': (input) => recordBuyerOutcome(ctx, input),
    'set-target-market-status': (input) => setTargetMarketStatus(ctx, input),
    'update-opportunity': (input) => updateOpportunity(ctx, input),
    'decide-opportunity-task': (input) => decideOpportunityTask(ctx, input),
    'transition-content': (input) => transitionContent(ctx, input),
    'memory-add': (input) => memoryAdd(ctx, input),
    'register-integration': (input) => registerIntegration(ctx, input),
  };
}
