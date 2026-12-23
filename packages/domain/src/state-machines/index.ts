/**
 * 状态机纯逻辑 —— 提取自旧系统 routes 层的内联业务规则（逐语义移植，来源逐项标注）：
 * - 触达/回复草稿流转守卫与不可变性（routes/outreach.js requireDraftTransition L333-343、
 *   routes/conversations.js transition L184-190 及 relocalize 守卫 L144/147）；
 * - 拟稿期间新消息冲突（routes/conversations.js L129 NEW_MESSAGE）；
 * - 跟进排期 deriveSchedule（routes/follow-up.js L89-97）与完成守卫 CUSTOMER_REPLY_UNRESOLVED（L78）；
 * - 商机阶段门槛 validateStage / WON_GATE / LOST_REASON（routes/opportunities.js L84-96、L128-137）；
 * - 商机创建前置资格（routes/opportunities.js L49/58-59 与 L118-127）。
 */
import { AppError, notFound } from '../errors.js';

export type DraftStatus = 'DRAFT' | 'REVIEWED' | 'COPIED' | 'EXECUTED' | 'SUPERSEDED';

/** 草稿状态链：DRAFT → REVIEWED → COPIED → EXECUTED；SUPERSEDED 为被新版本替代。 */
export const DRAFT_TRANSITIONS: ReadonlyArray<readonly [DraftStatus, DraftStatus]> = [
  ['DRAFT', 'REVIEWED'],
  ['REVIEWED', 'COPIED'],
  ['COPIED', 'EXECUTED'],
];

/** 已执行或已被替代的版本不能修改（outreach.js L272、conversations.js L144）。 */
export function assertDraftMutable(status: string, message = '已执行或已被替代的版本不能修改'): void {
  if (['EXECUTED', 'SUPERSEDED'].includes(status)) {
    throw new AppError(409, 'DRAFT_IMMUTABLE', message);
  }
}

/**
 * 回复草稿不可变专用文案（conversations.js L144-145 逐行移植）：
 * 回复草稿重新本地化时的抛错文案是「该版本不能修改」，与触达草稿的
 * 「已执行或已被替代的版本不能修改」不同，旧系统两处文案有意区分。
 */
export function assertReplyDraftMutable(status: string): void {
  assertDraftMutable(status, '该版本不能修改');
}

/** 触达草稿流转守卫（outreach.js L333-343）：状态不符 409 INVALID_OUTREACH_STATE。 */
export function assertOutreachDraftTransition(currentStatus: string, expected: DraftStatus): void {
  if (currentStatus !== expected) {
    throw new AppError(409, 'INVALID_OUTREACH_STATE', `当前状态为 ${currentStatus}，不能执行此操作；要求状态为 ${expected}`);
  }
}

/** 回复草稿流转守卫（conversations.js L184-190）：repository 条件更新失败 409 INVALID_DRAFT_TRANSITION。 */
export function assertReplyDraftTransition<T>(draft: T | null | undefined, expected: DraftStatus): T {
  if (!draft) {
    throw new AppError(409, 'INVALID_DRAFT_TRANSITION', `草稿必须处于 ${expected} 状态`);
  }
  return draft;
}

/** 拟稿期间收到新消息（conversations.js L129）：比较拟稿前后最后一条消息 id。 */
export function assertNoNewMessageDuringDrafting(beforeLastMessageId: string | undefined, afterLastMessageId: string | undefined): void {
  if (afterLastMessageId !== beforeLastMessageId) {
    throw new AppError(409, 'NEW_MESSAGE', '拟稿期间收到新消息，请根据最新往来重新拟稿');
  }
}

/** 重新本地化前草稿依据未变化（conversations.js L147）。 */
export function assertDraftBasisUnchanged(statusBefore: string | undefined, statusAfter: string | undefined): void {
  if (statusAfter !== statusBefore) {
    throw new AppError(409, 'NEW_MESSAGE', '草稿依据已变化，请重新读取');
  }
}

/**
 * 首次触达渠道语言推断 —— 宽映射（outreach.js L345-352 逐行移植，含大小写归一）：
 * 拉美西语国家（MX/AR/CL/CO/PE）推 Spanish，西非/北非法语国家（SN/CI/MA）推 French。
 */
export function inferOutreachLanguage(countryCode: string): string {
  const map: Record<string, string> = {
    ES: 'Spanish',
    MX: 'Spanish',
    AR: 'Spanish',
    CL: 'Spanish',
    CO: 'Spanish',
    PE: 'Spanish',
    BR: 'Portuguese',
    PT: 'Portuguese',
    SA: 'Arabic',
    AE: 'Arabic',
    QA: 'Arabic',
    EG: 'Arabic',
    FR: 'French',
    SN: 'French',
    CI: 'French',
    MA: 'French',
    // 越南/印尼/泰国等本土语言市场：首触用本地语是打开率基本盘——
    // 买家母语阅读成本远低于英语，冷开发信用英语等于自我过滤。
    VN: 'Vietnamese',
  };
  return map[countryCode.toUpperCase()] ?? 'English';
}

/**
 * 会话回复语言推断 —— 窄映射（conversations.js L190-199 逐行移植）：
 * 仅 ES 推 Spanish（MX/AR/CL/CO/PE 不推），仅 FR 推 French（SN/CI/MA 不推），
 * 与触达宽映射是旧系统有意的双轨行为。注意旧实现不做大小写归一，原样保留。
 */
export function inferReplyLanguage(countryCode: string): string {
  if (countryCode === 'ES') return 'Spanish';
  if (['BR', 'PT'].includes(countryCode)) return 'Portuguese';
  if (['SA', 'AE', 'QA', 'EG'].includes(countryCode)) return 'Arabic';
  if (countryCode === 'FR') return 'French';
  if (countryCode === 'VN') return 'Vietnamese';
  return 'English';
}

/**
 * @deprecated 保留旧导出名作为宽映射别名，避免破坏现有调用方；
 * 新代码请按场景区分 inferOutreachLanguage（触达，宽）/ inferReplyLanguage（回复，窄）。
 */
export const inferLanguage = inferOutreachLanguage;

export interface FollowUpSchedule {
  reason: 'REPLY_ACTION' | 'WAITING_TIMEOUT' | 'NURTURE_WAKE';
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  dueAt: string;
}

/** 跟进排期（follow-up.js deriveSchedule L89-97，逐行移植）。 */
export function deriveFollowUpSchedule(conversation: { state: string; followUpAt?: string | null }, now = Date.now()): FollowUpSchedule {
  if (conversation.state === 'NEEDS_REPLY') {
    return { reason: 'REPLY_ACTION', priority: 'HIGH', dueAt: new Date(now).toISOString() };
  }
  if (conversation.state === 'FOLLOW_UP_DUE') {
    return { reason: 'WAITING_TIMEOUT', priority: 'HIGH', dueAt: conversation.followUpAt ?? new Date(now).toISOString() };
  }
  if (conversation.state === 'NURTURING') {
    return { reason: 'NURTURE_WAKE', priority: 'LOW', dueAt: conversation.followUpAt ?? new Date(now + 30 * 86_400_000).toISOString() };
  }
  return { reason: 'WAITING_TIMEOUT', priority: 'MEDIUM', dueAt: conversation.followUpAt ?? new Date(now + 3 * 86_400_000).toISOString() };
}

/** 完成跟进任务守卫（follow-up.js L78-82）：REPLY_ACTION 且客户回复未处理时禁止完成。 */
export function assertFollowUpCompletable(plan: { reason: string }, conversationState: string | undefined): void {
  if (plan.reason === 'REPLY_ACTION' && conversationState === 'NEEDS_REPLY') {
    throw new AppError(409, 'CUSTOMER_REPLY_UNRESOLVED', '客户回复尚未处理，请先进入统一会话完成回复，再完成该任务');
  }
}

export const OPPORTUNITY_STAGES = [
  'NEED_DISCOVERY',
  'NEED_CLARIFICATION',
  'TECHNICAL_VALIDATION',
  'SOLUTION_COORDINATION',
  'MUTUAL_ACTION',
] as const;
export type OpportunityStage = (typeof OPPORTUNITY_STAGES)[number];

export interface OpportunityGateFields {
  stage: string;
  demandConfirmed?: boolean;
  customerWillingNextStep?: boolean;
  quantityOrTimelineConfirmed?: boolean;
  technicalFitVerified?: boolean;
  customerNextStep?: string | null;
  sellerNextStep?: string | null;
  decisionChain?: Array<{ verified?: boolean }>;
}

/** 商机阶段门槛（opportunities.js validateStage L130-137，逐行移植）。 */
export function validateOpportunityStage(before: { stage: string }, target: string, next: OpportunityGateFields): void {
  const order: readonly string[] = OPPORTUNITY_STAGES;
  if (order.indexOf(target) > order.indexOf(before.stage) + 1) {
    throw new AppError(409, 'STAGE_SKIP_NOT_ALLOWED', '商机阶段必须逐步推进');
  }
  if (target === 'TECHNICAL_VALIDATION' && (!next.demandConfirmed || !next.customerWillingNextStep)) {
    throw new AppError(409, 'STAGE_GATE_NOT_MET', '进入技术核验前必须确认真实需求与客户下一步意愿');
  }
  if (target === 'SOLUTION_COORDINATION' && !next.technicalFitVerified) {
    throw new AppError(409, 'STAGE_GATE_NOT_MET', '进入方案协同前必须完成技术适配核验');
  }
  if (target === 'MUTUAL_ACTION' && (!next.quantityOrTimelineConfirmed || !next.customerNextStep || !next.sellerNextStep)) {
    throw new AppError(409, 'STAGE_GATE_NOT_MET', '记录双方下一步前必须确认数量或项目时间，并明确双方动作');
  }
}

/** 商机更新守卫（opportunities.js L84-88）：成交/丢失门槛。 */
export function assertOpportunityUpdateGates(
  body: { stage?: string; status?: string; lostReason?: string | null },
  before: { stage: string },
  next: OpportunityGateFields,
): void {
  if (body.stage && body.stage !== before.stage) {
    validateOpportunityStage(before, body.stage, next);
  }
  if (
    body.status === 'WON' &&
    (!next.demandConfirmed ||
      !next.customerWillingNextStep ||
      !next.quantityOrTimelineConfirmed ||
      !next.technicalFitVerified ||
      !(next.decisionChain ?? []).some((x) => x.verified))
  ) {
    throw new AppError(409, 'WON_GATE_NOT_MET', '成交确认前必须完成需求、双方下一步、数量/时间、技术适配和至少一名已核验决策人');
  }
  if (body.status === 'LOST' && !body.lostReason) {
    throw new AppError(400, 'LOST_REASON_REQUIRED', '关闭丢失商机必须填写原因');
  }
}

/** 商机创建资格门槛（opportunities.js L58-59）：AI 评估 eligible 才可创建。 */
export function assertOpportunityEligible(eligible: boolean, controlledDemo: boolean, assessment: unknown): void {
  if (!eligible && !controlledDemo) {
    throw new AppError(409, 'OPPORTUNITY_GATE_NOT_MET', '真实需求或客户下一步意愿尚未达到商机门槛', assessment);
  }
}

// ---------------------------------------------------------------------------
// 草稿 parent/supersede 链选择（审计补全）
// ---------------------------------------------------------------------------

/**
 * 触达草稿 parent 选择（outreach.js L372-374 逐行移植）：
 * 同渠道最新一份「未执行且未被替代」的草稿作为新版本的 parent（supersede 链）。
 * 注意用否定清单（!EXECUTED && !SUPERSEDED），与回复草稿的正向清单写法不同，原样保留。
 * 调用方需按创建时间倒序传入（旧 repository 即倒序返回），find 取第一份命中。
 */
export function latestReplaceableDraftId(
  drafts: ReadonlyArray<{ channelId: string; status: string; id: string }>,
  channelId: string,
): string | null {
  return drafts.find((draft) => draft.channelId === channelId && !['EXECUTED', 'SUPERSEDED'].includes(draft.status))?.id ?? null;
}

/**
 * 回复草稿 parent 选择（conversations.js L130 逐行移植）：
 * 同渠道处于 DRAFT/COPIED/REVIEWED 的最新草稿作为新版本 parent。
 * 注意用正向清单（DRAFT/COPIED/REVIEWED），与触达草稿的否定清单写法不同，原样保留。
 */
export function latestReplaceableReplyDraftId(
  drafts: ReadonlyArray<{ channelId: string; status: string; id: string }>,
  channelId: string,
): string | null {
  return drafts.find((item) => item.channelId === channelId && ['DRAFT', 'COPIED', 'REVIEWED'].includes(item.status))?.id ?? null;
}

// ---------------------------------------------------------------------------
// OUTREACH_STATE_CONFLICT 竞态守卫（审计补全，outreach.js L333-344）
// ---------------------------------------------------------------------------

/**
 * 竞态守卫（outreach.js L340-342 逐行移植）：repository 的条件更新
 * `transitionOutreachDraft(principal, draftId, expected, next, patch)` 在状态已被并发修改时
 * 返回 null —— 此时抛 409 OUTREACH_STATE_CONFLICT。
 */
export function assertOutreachTransitionApplied<T>(draft: T | null | undefined): T {
  if (!draft) {
    throw new AppError(409, 'OUTREACH_STATE_CONFLICT', '草稿状态已变化，请刷新后重试');
  }
  return draft;
}

/** requireOutreachDraftTransition 依赖的最小存储契约（与旧 repository 同名方法对齐）。 */
export interface OutreachDraftTransitionStore {
  getOutreachDraft(principal: unknown, draftId: string): Promise<{ status: string } | null>;
  transitionOutreachDraft(
    principal: unknown,
    draftId: string,
    expected: string,
    next: string,
    patch?: Record<string, unknown>,
  ): Promise<unknown>;
}

/**
 * 触达草稿流转完整守卫（outreach.js requireDraftTransition L333-344 逐行移植）：
 * 读取 → 状态不符抛 409 INVALID_OUTREACH_STATE → 条件更新 → 更新落空抛 409 OUTREACH_STATE_CONFLICT。
 */
export async function requireOutreachDraftTransition<T = unknown>(
  store: OutreachDraftTransitionStore,
  principal: unknown,
  draftId: string,
  expected: DraftStatus,
  next: DraftStatus,
  patch?: Record<string, unknown>,
): Promise<T> {
  const before = await store.getOutreachDraft(principal, draftId);
  if (!before) throw notFound('触达草稿');
  assertOutreachDraftTransition(before.status, expected);
  const draft = await store.transitionOutreachDraft(principal, draftId, expected, next, patch);
  return assertOutreachTransitionApplied(draft) as T;
}

// ---------------------------------------------------------------------------
// 商机创建前置资格完整版（审计补全，opportunities.js L47-59 与 assess L111-127）
// ---------------------------------------------------------------------------

/**
 * 商机创建前置资格（逐行移植，抛错顺序与旧路由一致）：
 * 1. 该客户已有活跃商机 → 409 ACTIVE_OPPORTUNITY_EXISTS（opportunities.js L47-49）；
 * 2. 企业画像缺失（旧：`!company || !profile`）→ 409 PROFILE_REQUIRED（assess L114-116）；
 * 3. 无真实客户会话 → 409 CONVERSATION_REQUIRED（assess L118-119）；
 * 4. 会话无客户真实回复（INBOUND）→ 409 INBOUND_EVIDENCE_REQUIRED（assess L121-122）；
 * 5. 无已批准企业事实 → 409 APPROVED_CLAIM_REQUIRED（assess L124-125）；
 * 6. 客户不属于 URL 指定企业 → 404 NOT_FOUND（opportunities.js L50-51，
 *    旧代码在 assess 各门槛之后才核对归属，顺序原样保留）。
 * 客户本身不存在（404 客户档案）由路由层在取数时抛出，不在本函数范围。
 */
export function assertOpportunityCreateEligible(checks: {
  activeOpportunityExists: boolean;
  hasCompanyAndProfile: boolean;
  hasConversation: boolean;
  hasInboundMessage: boolean;
  approvedClaimCount: number;
  customerCompanyId: string | null | undefined;
  companyId: string;
}): void {
  if (checks.activeOpportunityExists) {
    throw new AppError(409, 'ACTIVE_OPPORTUNITY_EXISTS', '该客户已有活跃商机，请进入现有项目推进');
  }
  if (!checks.hasCompanyAndProfile) {
    throw new AppError(409, 'PROFILE_REQUIRED', '请先完成企业画像');
  }
  if (!checks.hasConversation) {
    throw new AppError(409, 'CONVERSATION_REQUIRED', '商机必须来自真实客户会话');
  }
  if (!checks.hasInboundMessage) {
    throw new AppError(409, 'INBOUND_EVIDENCE_REQUIRED', '至少需要一条客户真实回复才能评估商机');
  }
  if (!checks.approvedClaimCount) {
    throw new AppError(409, 'APPROVED_CLAIM_REQUIRED', '至少需要一条已批准企业事实');
  }
  if (checks.customerCompanyId !== checks.companyId) {
    throw notFound('客户档案');
  }
}

export { detectLetterLanguage, type LetterLanguage } from './letter-language.js';
