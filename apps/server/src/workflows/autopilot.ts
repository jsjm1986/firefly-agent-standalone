import type { Customer } from '../db/types.js';
import { attachmentManifest, loadLibraryAttachments } from '../mail/attachments.js';
import { catalogMatches, quoteGap, promisesAttachment } from '@firefly/domain';
import { orderCycles } from './purchase-history.js';
import { purchasePriority } from './relationship-care.js';
import { paidLookup, enrichmentUsage } from './enrichment-budget.js';
import { assertOutboundAllowed } from '../mail/outbound-guard.js';
/**
 * B2B 外贸全自动托管总控引擎（Autopilot）。
 *
 * 把原本割裂的「找买家 → 补联系人 → 核验入池 → 多步触达序列 → 收信分诊 → RFQ 报价预填 → 离屏战报」
 * 收束为一条受分级自治护栏（L1 全自动 / L2 批示包一键放行 / L3 红线人工拍板）约束的持久化闭环。
 */
import {
  productMention,
  salesBasis,
  assertSalesRecipient,
  decideSales,
  chooseSalesChannel,
  salesContext,
  salesDraftHint,
} from './sales-decision.js';
import { isExerciseCustomer } from '../db/customer-counting.js';
import { strategyForText } from './response-strategy.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineWorkflow, type WorkflowDefinition } from '@firefly/durable';
import {
  AppError,
  autopilotPolicySchema,
  AUTO_RELEASE_MATCH_SCORE,
  autonomyAllowsAutoSend,
  legacyModeToLevel,
  priceCatalogItemSchema,
  resolveAutonomyLevel,
  type AutopilotApprovalItem,
  type AutopilotApprovalKind,
  type AutopilotCycleSummary,
  type AutopilotDashboard,
  type AutopilotPolicy,
  type AutopilotRiskTier,
  type OutreachSequenceRecord,
  type PriceCatalogItem,
  type Principal,
} from '@firefly/shared';
import {
  appendComplianceFooter,
  classifyInboundIntent,
  effectiveDailySendCap,
  inferOutreachLanguage,
  detectLetterLanguage,
  inferReplyLanguage,
  isBuyerWorkHours,
  latestReplaceableDraftId,
  latestReplaceableReplyDraftId,
  nextBuyerWorkSlot,
  prefillQuoteFromRfq,
  probeBuyerAuthoritativeSources,
  type BuyerDnsResolver,
  type BuyerWebsiteReader,
  type BuyerContactExtractor,
  type DeepSeekWebTools,
  type ModelGateway,
  randomSendIntervalSec,
} from '@firefly/domain';
import type { Pool } from 'pg';
import type { ChatProvider, HarnessStore } from '@firefly/harness';
import type { ConversationMessage, Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { announceToMainThread, type AnnounceDeps } from './announce.js';
import { consolidateCompanyMemoryDream } from './company-memory.js';
import { listMarketAiPlaybooks, marketPlaybookKey } from './market-ai-playbook.js';
import { getAssessmentAiDirectives } from './assessment-ai-directives.js';
import { evaluateFullAutoReadiness } from './autonomy-readiness.js';
import { learnFromApprovalRejection, scheduleBuyerBriefsAutoCompile } from './dossier-automation.js';
import {
  getBuyerIntelligence,
  refreshBuyerIntelligence,
  refreshStaleCustomersBatch,
  scheduleBuyerIntelligenceRefresh,
} from './buyer-intelligence.js';
import {
  DISCOVERY_FRONTIER_KIND,
  PROSPECT_POOL_KIND,
  enrichFrontierPoolProspect,
  listCompanyDiscoveryFrontiers,
  promoteFrontierPoolProspect,
  runMarketFrontierExploreRound,
} from './discovery-frontier.js';
import { assessIntakeQuality } from './intake-quality.js';
import { detectAutoImportConstraint, getCompanyMemory } from './company-memory.js';
import { AI_MARKET_OPPORTUNITIES_KIND } from './ai-demand-discovery.js';
import { getGlobalMarketPortfolio, pickNextCountryForAutopilotExplore } from './global-market-portfolio.js';
import { attachAiDirectivesToProfile, buildOutreachReplyAiContext } from './ai-execution-context.js';
import { assertContact } from '../db/customer-verification.js';
import {
  linkedProducts,
  draftEvidenceIds,
  assertCurrentClaimBasis,
  businessProfile,
  claimsForCustomer,
  loadBusinessClaims,
} from '../db/profile-facts.js';
import { contactPolicies, preparePreference, savePreference } from '../db/contact-policy.js';
import { researchState } from './business-state.js';
import { assertReplyCurrent, reusableReply } from './reply-basis.js';
import { scheduleOutboundFollowUp } from './outbound-follow-up.js';
import { createEnrichmentClient, type EnrichmentClient } from './enrichment-pipeline.js';
import {
  defaultImapTransport,
  defaultSmtpTransport,
  extractMailThreadHeaders,
  listSmtpSenderPool,
  loadStoredSmtpMailbox,
  loadUnifiedMailStats,
  recordUnifiedMailBounce,
  sendViaSmtpMailbox,
  syncImapMailbox,
  toPublicSmtpMailbox,
  type DnsHealthResolver,
  type ImapTransport,
  type MailAttachment,
  type SmtpTransport,
} from '../mail/smtp-imap.js';
import type { WorkflowRunner } from './runner.js';
import { getNotificationConfig, notifyCircuitBreakAlert, notifyRfqAlert, sendDailyAutopilotDigest } from './notifier.js';
import { syncOrderActions, listTradeOrders, assertQuoteSendable, businessDate, businessZone } from '../routes/trade-orders.js';
import type { sendReviewedCompanyEmail, syncCompanyInbox } from '../routes/email-connections.js';
import type { UploadStorage } from '../routes/sources.js';

export const AUTOPILOT_WORKFLOW = 'autopilot_cycle';
/** 手动触发的单轮巡检工作流（UI「立即巡检」与会话工具共用，durable 可取消、进度可见、完成如实汇报）。 */
export const AUTOPILOT_ONCE_WORKFLOW = 'autopilot_cycle_once';

const POLICY_KIND = 'AUTOPILOT_POLICY';
const POLICY_KEY = 'primary';
const LAST_CYCLE_KEY = 'last-cycle';
const BATCH_KIND = 'AUTOPILOT_BATCH';
const SEQUENCE_KIND = 'OUTREACH_SEQUENCE';
const CATALOG_KIND = 'PRICE_CATALOG';
const CATALOG_KEY = 'items';
const TRIAGE_PREFIX = 'triage:';
const DAILY_PREFIX = 'daily:';
const AUTO_DISCOVERY_PREFIX = 'autodisc:';

export type AutopilotDeps = {
  env: ServerEnv;
  repository: Repository;
  modelGateway: ModelGateway;
  uploadStorage?: UploadStorage;
  /** 可选注入：Postgres 连接池。存在时单轮巡检经咨询锁互斥，杜绝手动/守护平面并发执行同一企业的轮次。 */
  pool?: Pool;
  smtpTransport?: SmtpTransport;
  imapTransport?: ImapTransport;
  enrichmentClient?: EnrichmentClient;
  emailDns?: DnsHealthResolver;
  fetchFn?: typeof fetch;
  /** 可选注入：批量发信间隔函数（生产默认带随机抖动防风控，测试默认不等待）。 */
  pauseBetweenSends?: (ms: number) => Promise<void>;
  /** 满 24 轮后自动续签下一批持久化工作流（continue-as-new），避免定时托管静默停摆。 */
  scheduleNextAutopilotChunk?: (
    principal: Principal,
    input: { companyId: string; userId: string; activation: string; round: number },
  ) => Promise<void>;
  /** 当已选目标市场尚无未处理获客批次时，自动发起一轮买家发现任务。 */
  startBuyerDiscovery?: (principal: Principal, input: { companyId: string; targetId: string }) => Promise<boolean>;
  /** 批次 D：低水位补池启动新调查循环（policy.investigationLoopEnabled 按企业开启时替代旧勘探轮）。 */
  startInvestigation?: (
    principal: Principal,
    input: { companyId: string; goal: string; countryCode?: string; productName?: string },
  ) => Promise<{ threadId: string; reused?: boolean }>;
  syncZohoInbox?: (principal: Principal, companyId: string, requestId: string) => ReturnType<typeof syncCompanyInbox>;
  sendZohoEmail?: (
    principal: Principal,
    draftId: string,
    kind: 'outreach' | 'reply',
    companyId: string,
    expected: { from: string; to: string; subject: string; body: string },
  ) => ReturnType<typeof sendReviewedCompanyEmail>;
  /** 主动回传主对话（OpenClaw Announce）：高优询盘/待批示/熔断/日报回推至唯一 main 对话。 */
  announce?: AnnounceDeps;
  /** 可选注入：用于夜间/日报周期执行跨线程记忆沉淀（Dreaming）。 */
  harnessStore?: HarnessStore;
  compactionProvider?: ChatProvider;
  /** 可选注入：供潜在客户多源权威情报定时/即时保鲜使用。 */
  websiteReader?: BuyerWebsiteReader;
  deepseekWebTools?: DeepSeekWebTools;
  contactExtractor?: BuyerContactExtractor;
  dnsResolver?: BuyerDnsResolver;
};

async function latestMessageOf(repo: Repository, p: Principal, conversationId: string): Promise<ConversationMessage | undefined> {
  return (await repo.listRecentConversationMessages(p, [conversationId], 1)).get(conversationId)?.messages.at(-1);
}

/* ---------- Policy & Price Catalog 读写 ---------- */

export async function getAutopilotPolicy(
  repo: Repository,
  p: Principal,
  companyId: string,
): Promise<AutopilotPolicy & { activation?: string }> {
  const rows = await repo.listWorkspaceRecords(p, companyId, POLICY_KIND, POLICY_KEY);
  const row = rows.find((r) => r.recordKey === POLICY_KEY);
  const parsed = autopilotPolicySchema.parse(row?.data ?? {});
  const activation = typeof row?.data?.['activation'] === 'string' ? (row.data['activation'] as string) : undefined;
  return { ...parsed, ...(activation ? { activation } : {}) };
}

/** BE-06 放行判定上下文：国家 + 主营产品（SKU 白名单边界）+ 勘探匹配分（首发 84 门槛）。 */
function autonomyGateCtx(customer: { countryCode?: string | null; profile?: Record<string, unknown> }): {
  countryCode: string | null;
  linkedProducts: string[];
  matchScore: number | null;
  aiReviewed: boolean;
} {
  const prof = (customer.profile ?? {}) as Record<string, unknown>;
  const products = linkedProducts({ profile: prof });
  const score = typeof prof['matchScore'] === 'number' ? (prof['matchScore'] as number) : null;
  // 0.4 评分诚实化：只有 AI 研判过的分数才可作自动放行依据。stage 直证；存量客户无 stage 时
  // 以 aiDemandReason 旁证（该字段仅在 AI 研判逐字锚定通过后写入），两者皆无视为未研判。
  const stage = typeof prof['aiQualificationStage'] === 'string' ? (prof['aiQualificationStage'] as string) : '';
  const aiReviewed =
    stage === 'SNIPPET_AI' ||
    stage === 'WEBSITE_DEEP_AI' ||
    (!stage && typeof prof['aiDemandReason'] === 'string' && Boolean(prof['aiDemandReason']));
  return { countryCode: customer.countryCode ?? null, linkedProducts: products, matchScore: score, aiReviewed };
}

export async function saveAutopilotPolicy(
  repo: Repository,
  p: Principal,
  companyId: string,
  raw: unknown,
): Promise<AutopilotPolicy & { activation: string }> {
  const existing = await getAutopilotPolicy(repo, p, companyId);
  const input = typeof raw === 'object' && raw !== null ? { ...(raw as Record<string, unknown>) } : {};
  // BE-06 词汇统一：旧 mode 输入映射为 autonomyLevel；新存储只写 autonomyLevel，不再落 mode。
  if (typeof input['mode'] === 'string' && input['autonomyLevel'] === undefined) {
    input['autonomyLevel'] = legacyModeToLevel(input['mode'] as never);
  }
  delete input['mode'];
  const authorizeFullAuto = input['authorizeFullAuto'] === true;
  delete input['authorizeFullAuto'];
  delete input['fullAutoAuthorizedAt']; // server-owned, never trust a form echo
  // L3 全自动须租户管理员单独授权（文档纪律：默认禁用，启用须显式授权并留时间戳审计）。
  if (authorizeFullAuto && input['autonomyLevel'] === 'L3_FULL_AUTO' && !existing.fullAutoAuthorizedAt) {
    input['fullAutoAuthorizedAt'] = new Date().toISOString();
  }
  const merged = { ...existing, ...input };
  const parsed = autopilotPolicySchema.parse(merged);
  const targetLevel = resolveAutonomyLevel(parsed);
  if (targetLevel === 'L3_FULL_AUTO' && !parsed.fullAutoAuthorizedAt && resolveAutonomyLevel(existing) !== 'L3_FULL_AUTO') {
    throw new AppError(
      409,
      'FULL_AUTO_REQUIRES_AUTHORIZATION',
      '启用 L3 全自动须单独授权：请明确确认「授权全自动」后再切换。全自动下常规开发信与跟进将不经批示自动发出（红线仍拦截）。',
    );
  }
  const previousLevel = resolveAutonomyLevel(existing);
  const downgrade = targetLevel < previousLevel || (existing.enabled && !parsed.enabled);
  if (targetLevel === 'L3_FULL_AUTO' && !downgrade && !existing.fullAutoAuthorizedAt && !authorizeFullAuto)
    throw new AppError(409, 'FULL_AUTO_REQUIRES_AUTHORIZATION', '请重新授权全自动。');
  if (targetLevel === 'L3_FULL_AUTO' && !downgrade) {
    const readiness = await evaluateFullAutoReadiness(repo, p, companyId);
    if (!readiness.eligibleForFullAuto)
      throw new AppError(409, 'FULL_AUTO_NOT_READY', readiness.headline, { autonomyReadiness: readiness });
  }
  if (targetLevel !== 'L3_FULL_AUTO') delete parsed.fullAutoAuthorizedAt;
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  const activation = parsed.enabled && !existing.enabled ? randomUUID() : (existing.activation ?? randomUUID());
  const next: AutopilotPolicy & { activation: string } = {
    ...parsed,
    autonomyLevel: targetLevel,
    warmupStartDate: parsed.warmupStartDate ?? today,
    circuitOpen: existing.circuitOpen,
    circuitReason: existing.circuitReason,
    circuitOpenedAt: existing.circuitOpenedAt,
    activation,
  };
  delete (next as Record<string, unknown>)['mode'];
  await repo.updateWorkspaceRecord(p, companyId, POLICY_KIND, POLICY_KEY, next as unknown as Record<string, unknown>);
  if (downgrade || targetLevel === 'L0_ADVISORY') {
    for (const a of await listApprovalItems(repo, p, companyId)) {
      if (a.status === 'APPROVED')
        await saveApprovalItem(repo, p, companyId, {
          ...a,
          status: 'PENDING',
          riskTier: 'L3_REDLINE',
          revision: a.revision + 1,
          executionError: '外发已冻结。托管设置已变更，请逐封确认后再发。',
        });
    }
  }
  await repo.appendAudit(p, {
    action: 'AUTOPILOT_POLICY_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { enabled: next.enabled, autonomyLevel: targetLevel, dailySendCap: next.dailySendCap },
  });
  return next;
}

export async function getPriceCatalog(repo: Repository, p: Principal, companyId: string): Promise<PriceCatalogItem[]> {
  const rows = await repo.listWorkspaceRecords(p, companyId, CATALOG_KIND, CATALOG_KEY);
  const row = rows.find((r) => r.recordKey === CATALOG_KEY);
  const items = Array.isArray(row?.data?.['items']) ? row!.data['items'] : [];
  return items
    .map((item) => priceCatalogItemSchema.safeParse(item))
    .filter((r): r is { success: true; data: PriceCatalogItem } => r.success)
    .map((r) => r.data);
}

export async function savePriceCatalog(repo: Repository, p: Principal, companyId: string, rawItems: unknown): Promise<PriceCatalogItem[]> {
  const items = z.array(priceCatalogItemSchema).max(100).parse(rawItems);
  await repo.updateWorkspaceRecord(p, companyId, CATALOG_KIND, CATALOG_KEY, { items });
  await repo.appendAudit(p, {
    action: 'PRICE_CATALOG_SAVED',
    entityType: 'company',
    entityId: companyId,
    after: { count: items.length },
  });
  return items;
}

/* ---------- 批示包（AUTOPILOT_BATCH）与开发序列（OUTREACH_SEQUENCE）读写 ---------- */

function parseApprovalItem(data: Record<string, unknown>): AutopilotApprovalItem | null {
  if (typeof data['id'] !== 'string' || typeof data['draftId'] !== 'string') return null;
  return data as unknown as AutopilotApprovalItem;
}

export async function listApprovalItems(repo: Repository, p: Principal, companyId: string): Promise<AutopilotApprovalItem[]> {
  const rows = await repo.listWorkspaceRecords(p, companyId, BATCH_KIND);
  return rows
    .map((r) => parseApprovalItem(r.data))
    .filter((item): item is AutopilotApprovalItem => item !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function saveApprovalItem(repo: Repository, p: Principal, companyId: string, item: AutopilotApprovalItem): Promise<void> {
  await repo.updateWorkspaceRecord(p, companyId, BATCH_KIND, item.id, item as unknown as Record<string, unknown>);
}

function parseSequence(data: Record<string, unknown>): OutreachSequenceRecord | null {
  if (typeof data['customerId'] !== 'string' || typeof data['status'] !== 'string') return null;
  return data as unknown as OutreachSequenceRecord;
}

export async function listSequences(repo: Repository, p: Principal, companyId: string): Promise<OutreachSequenceRecord[]> {
  const rows = await repo.listWorkspaceRecords(p, companyId, SEQUENCE_KIND);
  return rows
    .map((r) => parseSequence({ ...r.data, sequenceKey: r.recordKey }))
    .filter((item): item is OutreachSequenceRecord => item !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// Preserve the aggregate company record, narrow only this quote's sales decision.
function sequenceDecision(ctx: Awaited<ReturnType<typeof salesContext>>, customer: Customer, seq?: OutreachSequenceRecord) {
  if (!seq?.quoteVersionId) return decideSales(ctx, customer);
  const scoped = seq.opportunityId ? { ...ctx, outcomes: ctx.outcomes?.filter((o) => o.id === seq.opportunityId) } : ctx;
  const projects = linkedProducts(customer).filter((product) => productMention(seq.projectLabel ?? '', product));
  const scopedCustomer =
    projects.length === 1
      ? { ...customer, profile: { ...customer.profile, linkedProducts: projects, researchOrigins: [], aiLinkedProducts: [] } }
      : customer;
  return decideSales(scoped, scopedCustomer);
}
async function checkPostQuote(repo: Repository, p: Principal, companyId: string, seq: OutreachSequenceRecord) {
  if (seq.stage !== 'POST_QUOTE') return;
  const quote = (await repo.listQuoteVersions(p.tenantId, companyId)).find((q) => q.id === seq.quoteVersionId);
  const input = quote?.input as Record<string, unknown> | undefined;
  if (!input || input['customerId'] !== seq.customerId) throw new AppError(409, 'QUOTE_CHANGED', '请重新核对客户和正式报价版本');
  if (
    (await listTradeOrders(repo, p, companyId)).some(
      (o) =>
        o.customerId === seq.customerId && (o.quoteId === seq.quoteVersionId || (o.opportunityId && o.opportunityId === seq.opportunityId)),
    )
  )
    throw new AppError(409, 'ORDER_CONFIRMED', '该采购项目已经成交，停止追单。');
  await assertQuoteSendable(repo, p, companyId, input);
}

// Manual commitments and due fulfilment take precedence over a generic cadence.
export async function followUpPriorities(
  repo: Repository,
  p: Principal,
  companyId: string,
  today: string,
  context?: { customers: Customer[]; sales: Awaited<ReturnType<typeof salesContext>>; sequences: OutreachSequenceRecord[] },
) {
  const holds = new Map<string, string>();
  const pending = (await repo.listWorkspaceRecords(p, companyId, 'ORDER_ACTION_SYNC')).filter((r) => r.data.status === 'PENDING');
  const plans = await repo.listFollowUpPlans(p, companyId);
  const orders = await listTradeOrders(repo, p, companyId, today);
  const urgent = new Map<string, string>();
  if (context) {
    const cycles = orderCycles(orders);
    const last = new Map<string, number>(),
      done = new Map<string, number>();
    for (const s of context.sequences)
      if (s.lastSentAt) last.set(s.customerId, Math.max(last.get(s.customerId) ?? 0, Date.parse(s.lastSentAt)));
    for (const plan of plans)
      if (plan.status === 'COMPLETED')
        done.set(plan.customerId, Math.max(done.get(plan.customerId) ?? 0, Date.parse(plan.completedAt ?? plan.updatedAt)));
    for (const customer of context.customers) {
      if (!last.has(customer.id)) continue;
      const next = purchasePriority(customer, Date.now(), context.sales.traces, cycles, last.get(customer.id)!, done.get(customer.id) ?? 0);
      if (next) (next.why.includes('询价') ? urgent : holds).set(customer.id, next.why + '。' + next.next);
    }
  }
  for (const plan of plans
    .filter((x) => x.status === 'OPEN' && (x.modelName !== 'follow-up-schedule' || x.rationale.includes('客户来信指定了复查时间')))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))) {
    if (!urgent.has(plan.customerId)) urgent.set(plan.customerId, '已有跟进计划 ' + plan.dueAt.slice(0, 10) + '，先处理约定事项。');
  }
  for (const order of orders
    .filter((o) => o.dueDetails.length)
    .sort((a, b) => b.dueDetails[0]!.dueAt.localeCompare(a.dueDetails[0]!.dueAt))) {
    const due = order.dueDetails[0]!;
    holds.set(order.customerId, '订单 ' + order.orderRef + ' 的' + due.label + '已到期，请优先核实。');
  }
  for (const [id, note] of urgent) holds.set(id, note);
  for (const r of pending) holds.set(r.recordKey, '订单联动待核实，暂停自动跟进。');
  return holds;
}
export function sequenceDue(seq: OutreachSequenceRecord, now: Date) {
  const away =
    seq.status === 'PAUSED' &&
    (seq.pauseKind === 'ABSENCE' ||
      (!seq.pauseKind && seq.lastIntent === 'OOO_AUTO_REPLY' && !!seq.pausedReason && !seq.pausedReason.includes('手动')));
  return (
    (seq.status === 'ACTIVE' || away) && seq.currentStep < seq.maxSteps && !!seq.nextStepAt && Date.parse(seq.nextStepAt) <= now.getTime()
  );
}

export async function retireFollowups(repo: Repository, p: Principal, companyId: string, customerId: string, sequenceKey?: string) {
  for (const item of await listApprovalItems(repo, p, companyId)) {
    if (sequenceKey && (item.sequenceKey ?? customerId) !== sequenceKey) continue;
    if (item.customerId !== customerId || item.kind !== 'SEQUENCE_FOLLOWUP' || !['APPROVED', 'PENDING'].includes(item.status)) continue;
    const draft = item.draftKind === 'reply' ? await repo.getReplyDraft(p, item.draftId) : await repo.getOutreachDraft(p, item.draftId);
    if (draft?.status === 'SENDING') throw new AppError(409, 'SEND_IN_PROGRESS', '邮件已进入发送，请核对结果后再操作');
    if (draft && (draft.status === 'DRAFT' || draft.status === 'REVIEWED')) {
      if (item.draftKind === 'reply') await repo.transitionReplyDraft(p, draft.id, draft.status, 'SUPERSEDED');
      else await repo.transitionOutreachDraft(p, draft.id, draft.status, 'SUPERSEDED');
    }
    await saveApprovalItem(repo, p, companyId, {
      ...item,
      status: 'REJECTED',
      executionError: '序列已调整，旧跟进作废',
      decidedAt: new Date().toISOString(),
      revision: item.revision + 1,
    });
  }
}

async function saveSequence(repo: Repository, p: Principal, companyId: string, seq: OutreachSequenceRecord): Promise<void> {
  await repo.updateWorkspaceRecord(
    p,
    companyId,
    SEQUENCE_KIND,
    seq.sequenceKey ?? seq.customerId,
    seq as unknown as Record<string, unknown>,
  );
}

async function paceBeforeNextSend(deps: AutopilotDeps, policy: AutopilotPolicy, sentInBatch: number): Promise<void> {
  if (sentInBatch <= 0 || policy.minSendIntervalSec <= 0) return;
  if (!deps.pauseBetweenSends && deps.env.NODE_ENV === 'test') return;
  // 文档 4.3 定版：发送间隔 45–210 秒均匀随机（防邮局判定群发封号）。
  // minSendIntervalSec 仅保留「0=禁用 pacing」的开关语义，不再作为基数参与计算。
  const delayMs = randomSendIntervalSec() * 1000;
  if (deps.pauseBetweenSends) {
    await deps.pauseBetweenSends(delayMs);
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, 210_000)));
}

/** 发出正式报价单后，自动结案该买家遗留的待批示询盘草稿并解冻 openDrafts，避免阻塞后续报价跟进序列。 */
export async function markCustomerRfqHandledByQuotation(
  repo: Repository,
  p: Principal,
  companyId: string,
  customerId: string,
  channelId?: string,
): Promise<number> {
  const nowIso = new Date().toISOString();
  const approvals = await listApprovalItems(repo, p, companyId);
  let resolved = 0;
  for (const item of approvals) {
    if (channelId && item.channelId !== channelId) continue;
    if (item.customerId !== customerId || item.status !== 'PENDING' || !['RFQ_RESPONSE', 'ROUTINE_REPLY'].includes(item.kind)) {
      continue;
    }
    await saveApprovalItem(repo, p, companyId, {
      ...item,
      status: 'EXECUTED',
      decidedAt: nowIso,
      decidedBy: p.userId,
      chineseSummary: `${item.chineseSummary}（已发正式报价单自动结案）`,
      revision: item.revision + 1,
    });
    if (item.draftKind === 'reply') {
      const d = await repo.getReplyDraft(p, item.draftId).catch(() => null);
      if (d && (d.status === 'DRAFT' || d.status === 'REVIEWED')) {
        await repo.transitionReplyDraft(p, d.id, d.status, 'SUPERSEDED').catch(() => undefined);
      }
    }
    resolved++;
  }
  return resolved;
}

/** 正式报价单发送后自动开启报价跟进序列（D+3 / D+7 / D+14 温和确认反馈、样品与贸易条款）。 */
export async function startPostQuoteFollowUpSequence(
  repo: Repository,
  p: Principal,
  companyId: string,
  args: { customerId: string; customerName: string; countryCode: string; channelId: string; quoteVersionId: string },
): Promise<OutreachSequenceRecord> {
  const quote = (await repo.listQuoteVersions(p.tenantId, companyId)).find((q) => q.id === args.quoteVersionId);
  const input = quote?.input as Record<string, unknown> | undefined;
  if (!input || input.customerId !== args.customerId) throw new AppError(409, 'QUOTE_CHANGED', '请核对报价对应的客户。');
  const opportunityId = typeof quote?.opportunityId === 'string' ? quote.opportunityId : undefined;
  const sequenceKey = args.customerId + ':' + (opportunityId ? 'project:' + opportunityId : 'quote:' + args.quoteVersionId);
  const projectLabel = Array.isArray(input.goods)
    ? input.goods
        .map((row) => String(row.description ?? ''))
        .join('、')
        .slice(0, 120)
    : '';
  const sequences = (await listSequences(repo, p, companyId)).filter((s) => s.customerId === args.customerId);
  const existing = sequences.find((s) => s.sequenceKey === sequenceKey);
  if (existing) await retireFollowups(repo, p, companyId, args.customerId, sequenceKey);
  // End the initial introduction only. Parallel projects have their own clocks.
  for (const s of sequences.filter(
    (s) =>
      s.sequenceKey === args.customerId &&
      (!s.quoteVersionId || s.quoteVersionId === args.quoteVersionId) &&
      ['ACTIVE', 'PAUSED'].includes(s.status),
  )) {
    await retireFollowups(repo, p, companyId, args.customerId, s.sequenceKey);
    await saveSequence(repo, p, companyId, { ...s, status: 'COMPLETED', revision: s.revision + 1, updatedAt: new Date().toISOString() });
  }
  const now = new Date();
  const nowIso = now.toISOString();
  const conv = await repo.getCustomerConversation(p, args.customerId);
  const recent = conv && (await repo.listRecentConversationMessages(p, [conv.id], 8)).get(conv.id)?.messages;
  const incoming = recent?.findLast((m) => m.direction === 'INBOUND');
  const promised = incoming && strategyForText(incoming.originalText, incoming.occurredAt)?.dueAt;
  const internalOnly = !!promised && Date.parse(promised) > now.getTime();
  const nextStepAt = internalOnly ? promised : new Date(now.getTime() + 3 * 86_400_000).toISOString();
  const next: OutreachSequenceRecord = {
    customerId: args.customerId,
    customerName: args.customerName,
    countryCode: args.countryCode,
    channelId: args.channelId,
    status: internalOnly || existing?.status === 'PAUSED' ? 'PAUSED' : 'ACTIVE',
    ...(existing?.status === 'PAUSED' ? { pauseKind: existing.pauseKind ?? 'MANUAL', pausedReason: existing.pausedReason } : {}),
    ...(internalOnly ? { pauseKind: 'CUSTOMER' as const, pausedReason: '按客户指定的时间内部复查，暂停自动追单' } : {}),
    stage: 'POST_QUOTE',
    quoteVersionId: args.quoteVersionId,
    sequenceKey,
    opportunityId,
    projectLabel,
    currentStep: 0,
    maxSteps: 3,
    lastSentAt: nowIso,
    nextStepAt,
    updatedAt: nowIso,
    revision: (existing?.revision ?? 0) + 1,
  };
  await saveSequence(repo, p, companyId, next);
  return next;
}

async function loadLastCycle(repo: Repository, p: Principal, companyId: string): Promise<AutopilotCycleSummary | null> {
  const rows = await repo.listWorkspaceRecords(p, companyId, POLICY_KIND, LAST_CYCLE_KEY);
  const row = rows.find((r) => r.recordKey === LAST_CYCLE_KEY);
  if (!row || typeof row.data['runId'] !== 'string') return null;
  return row.data as unknown as AutopilotCycleSummary;
}

type DailyAutopilotStats = {
  date: string;
  syncedInbound: number;
  autoEnriched: number;
  autoImported: number;
  sequencesAdvanced: number;
  autoSent: number;
  queuedForApproval: number;
  redlineAlerts: number;
  digestSentAt?: string;
};

async function loadDailyStats(repo: Repository, p: Principal, companyId: string, today: string): Promise<DailyAutopilotStats> {
  const key = `${DAILY_PREFIX}${today}`;
  const rows = await repo.listWorkspaceRecords(p, companyId, POLICY_KIND, key);
  const row = rows.find((r) => r.recordKey === key)?.data;
  return {
    date: today,
    syncedInbound: Number(row?.['syncedInbound'] ?? 0),
    autoEnriched: Number(row?.['autoEnriched'] ?? 0),
    autoImported: Number(row?.['autoImported'] ?? 0),
    sequencesAdvanced: Number(row?.['sequencesAdvanced'] ?? 0),
    autoSent: Number(row?.['autoSent'] ?? 0),
    queuedForApproval: Number(row?.['queuedForApproval'] ?? 0),
    redlineAlerts: Number(row?.['redlineAlerts'] ?? 0),
    ...(typeof row?.['digestSentAt'] === 'string' ? { digestSentAt: row['digestSentAt'] as string } : {}),
  };
}

async function mergeDailyStats(
  repo: Repository,
  p: Principal,
  companyId: string,
  today: string,
  delta: AutopilotCycleSummary,
): Promise<DailyAutopilotStats> {
  const prev = await loadDailyStats(repo, p, companyId, today);
  const next: DailyAutopilotStats = {
    date: today,
    syncedInbound: prev.syncedInbound + delta.syncedInbound,
    autoEnriched: prev.autoEnriched + delta.autoEnriched,
    autoImported: prev.autoImported + delta.autoImported,
    sequencesAdvanced: prev.sequencesAdvanced + delta.sequencesAdvanced,
    autoSent: prev.autoSent + delta.autoSent,
    queuedForApproval: prev.queuedForApproval + delta.queuedForApproval,
    redlineAlerts: prev.redlineAlerts + delta.redlineAlerts,
    ...(prev.digestSentAt ? { digestSentAt: prev.digestSentAt } : {}),
  };
  await repo.updateWorkspaceRecord(p, companyId, POLICY_KIND, `${DAILY_PREFIX}${today}`, next as unknown as Record<string, unknown>);
  return next;
}

/** 查询当前企业开启自动托管的前置就绪状态（供对话工具与控制面明确反馈缺口）。 */
export async function checkAutopilotReadiness(
  repo: Repository,
  p: Principal,
  companyId: string,
): Promise<{
  profileReady: boolean;
  hasSelectedMarkets: boolean;
  mailboxReady: boolean;
  mailTransport: 'ZOHO' | 'SMTP' | 'NONE';
  enrichmentReady: boolean;
  readyCustomersCount: number;
  missingSteps: string[];
}> {
  const [state, transport, customers, frontierRecs, oppRecs, marketPortfolio] = await Promise.all([
    researchState(repo, p, companyId),
    resolveMailTransport(repo, p, companyId),
    repo.listCustomers(p, companyId),
    repo.listWorkspaceRecords(p, companyId, DISCOVERY_FRONTIER_KIND).catch(() => []),
    repo.listWorkspaceRecords(p, companyId, AI_MARKET_OPPORTUNITIES_KIND).catch(() => []),
    getGlobalMarketPortfolio(repo, p, companyId).catch(() => null),
  ]);
  const realReachable = customers.filter((c) => !isExerciseCustomer(c) && ['READY_FOR_OUTREACH', 'ACTIVE'].includes(c.status)).length;
  const hasPortfolioMarkets = Boolean(
    marketPortfolio && (marketPortfolio.rolloutMode === 'GLOBAL_AUTO' || marketPortfolio.entries.some((e) => e.status === 'ACTIVE')),
  );
  const hasAiMarket =
    frontierRecs.some((r) => Boolean(r.data['countryCode'])) ||
    oppRecs.some((r) => Array.isArray(r.data['recommendedMarkets']) && (r.data['recommendedMarkets'] as unknown[]).length > 0);
  const hasSelectedMarkets = state.progress.marketReady;
  const missingSteps: string[] = [];
  if (!state.progress.profileReady) missingSteps.push('请先确认企业主营产品与应用场景（说「一键确认企业资料」）');
  if (!hasSelectedMarkets) missingSteps.push('请确认目标市场，AI 推荐尚未授权。');
  if (transport === 'NONE') missingSteps.push('尚未绑定发信企业邮箱（可在「设置 → 发信邮箱」一键配置，绑定前草稿会先暂存待发）');
  return {
    profileReady: state.progress.profileReady,
    hasSelectedMarkets,
    mailboxReady: transport !== 'NONE',
    mailTransport: transport,
    enrichmentReady: Boolean(process.env.APOLLO_API_KEY || process.env.HUNTER_API_KEY || process.env.DEEPSEEK_API_KEY),
    readyCustomersCount: realReachable,
    missingSteps,
  };
}

/* ---------- 邮件发送统一门面（Zoho / 通用 SMTP + 附件 + 限流 + 互斥锁） ---------- */

async function resolveMailTransport(repo: Repository, p: Principal, companyId: string): Promise<'ZOHO' | 'SMTP' | 'NONE'> {
  const zoho = await repo.getEmailConnection(p, companyId).catch(() => null);
  if (zoho?.status === 'CONNECTED') return 'ZOHO';
  const smtp = await loadStoredSmtpMailbox(repo, p, companyId);
  if (smtp?.enabled && smtp.status === 'READY' && !smtp.circuitOpen) return 'SMTP';
  return 'NONE';
}

/**
 * 托管发信统一安全通道：自动在 Zoho 或通用 SMTP 之间选择已连通渠道，
 * 并在 `delivery:<customerId>` 锁下复检 `assertContact`、`assertCurrentClaimBasis`、每日上限与熔断状态。
 */
export async function dispatchApprovalDraft(
  deps: AutopilotDeps,
  p: Principal,
  companyId: string,
  item: AutopilotApprovalItem,
  policy: AutopilotPolicy,
  automatic = false,
): Promise<{ sent: boolean; messageId?: string; transport: 'ZOHO' | 'SMTP' | 'NONE'; note: string }> {
  const { repository: repo } = deps;
  // BE-06 全租户急停硬阻断：engaged 期间一切外发（含人工批示执行）一律拒绝——
  // 急停语义是「立即停下这台机器」，不留人工旁路；解除须显式 lift 并留审计。
  await assertOutboundAllowed(repo, p);
  const recheck = async () => {
    await assertOutboundAllowed(repo, p);
    const currentPolicy = await getAutopilotPolicy(repo, p, companyId);
    if (automatic) {
      const subject = await repo.getCustomer(p, item.customerId);
      if (!subject || !autonomyAllowsAutoSend(currentPolicy, autonomyGateCtx(subject)) || currentPolicy.circuitOpen)
        throw new AppError(409, 'AUTOMATION_PAUSED', '当前客户或产品已不在自动发送范围，请重新确认。');
      if (
        resolveAutonomyLevel(currentPolicy) === 'L3_FULL_AUTO' &&
        (!currentPolicy.fullAutoAuthorizedAt || !(await evaluateFullAutoReadiness(repo, p, companyId)).eligibleForFullAuto)
      )
        throw new AppError(409, 'FULL_AUTO_NOT_READY', '全自动条件已变化，请复核。');
    }
    if (
      resolveAutonomyLevel(currentPolicy) === 'L0_ADVISORY' ||
      ((automatic || item.status === 'APPROVED') &&
        (!currentPolicy.enabled || resolveAutonomyLevel(currentPolicy) !== resolveAutonomyLevel(policy)))
    )
      throw new AppError(409, 'AUTOMATION_PAUSED', '当前策略已暂停此项发送，请重新核对。');
    const channel = await assertContact(repo, p, { companyId, customerId: item.customerId, channelId: item.channelId }, item.draftKind);
    if (channel.type !== 'EMAIL' || channel.address.trim().toLowerCase() !== item.toEmail.trim().toLowerCase())
      throw new AppError(409, 'RECIPIENT_CHANGED', '收件人已变化，请重新核对草稿');
    if (item.inboundMessageId) {
      const conv = await repo.getCustomerConversation(p, item.customerId);
      const last = conv && (await latestMessageOf(repo, p, conv.id));
      if (!last || last.id !== item.inboundMessageId || last.direction !== 'INBOUND' || last.channelId !== channel.id)
        throw new AppError(409, 'REPLY_CHANGED', '往来已更新，请按客户最新来信重新拟稿');
    }
    if (item.kind === 'OUTREACH_FIRST' || item.kind === 'SEQUENCE_FOLLOWUP') {
      const current = (await listSequences(repo, p, companyId)).find(
        (s) => s.customerId === item.customerId && s.sequenceKey === (item.sequenceKey ?? item.customerId),
      );
      if (
        item.kind === 'SEQUENCE_FOLLOWUP'
          ? !current ||
            !sequenceDue(current, new Date()) ||
            current.channelId !== item.channelId ||
            current.currentStep + 1 !== item.sequenceStep ||
            (item.sequenceRevision !== undefined && current.revision !== item.sequenceRevision)
          : !!current
      )
        throw new AppError(409, 'SEQUENCE_CHANGED', '跟进已暂停、未到期或步骤已变化，请刷新');
      if (current) await checkPostQuote(repo, p, companyId, current);
      const customer = await repo.getCustomer(p, item.customerId);
      if (!customer) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
      const latest = await salesContext(repo, p, companyId);
      const decision = sequenceDecision(latest, customer, current);
      assertSalesRecipient(decision, channel.address);
      if (item.salesBasis && item.salesBasis !== salesBasis(latest, customer, decision, channel))
        throw new AppError(409, 'SALES_BASIS_CHANGED', '采购需求、资料或收件人已变化，请按最新依据重拟');
      if (
        (automatic || item.riskTier === 'L2_BATCH') &&
        (decision.route !== 'PROSPECT' || channel.verificationStatus !== 'VERIFIED' || ROLE_EMAIL_RE.test(channel.address))
      )
        throw new AppError(409, 'SALES_REVIEW_REQUIRED', decision.reason);
      if (item.kind === 'SEQUENCE_FOLLOWUP') {
        const zone = await businessZone(repo, p, companyId);
        const day = businessDate(new Date(), zone);
        const hold = (
          await followUpPriorities(repo, p, companyId, day, {
            customers: [customer],
            sales: latest,
            sequences: await listSequences(repo, p, companyId),
          })
        ).get(item.customerId);
        if (hold) throw new AppError(409, 'FOLLOWUP_CHANGED', hold);
        if (
          (await listApprovalItems(repo, p, companyId)).some(
            (a) =>
              a.id !== item.id &&
              a.customerId === item.customerId &&
              a.status === 'EXECUTED' &&
              a.decidedAt &&
              businessDate(new Date(a.decidedAt), zone) === day,
          )
        )
          throw new AppError(409, 'FOLLOWUP_CHANGED', '今天已联系该客户，请合并事项或稍后跟进。');
        const conv = await repo.getCustomerConversation(p, item.customerId);
        const last = conv && (await latestMessageOf(repo, p, conv.id));
        if (
          (conv?.followUpAt && Date.parse(conv.followUpAt) > Date.now()) ||
          (last?.direction === 'INBOUND' && classifyInboundIntent(last.originalText, new Date()).intent !== 'OOO_AUTO_REPLY') ||
          (last && last.channelId !== item.channelId)
        )
          throw new AppError(409, 'FOLLOWUP_CHANGED', '客户已有新回复或原渠道已变化，先回到会话');
      }
    }
    return channel;
  };
  const channel = await recheck();
  if (channel.type !== 'EMAIL' || channel.address.trim().toLowerCase() !== item.toEmail.trim().toLowerCase())
    throw new AppError(409, 'RECIPIENT_CHANGED', '收件人已变化，请重新核对草稿。');
  const transport = await resolveMailTransport(repo, p, companyId);
  if (transport === 'NONE') {
    if (item.draftKind === 'outreach') {
      const d = await repo.getOutreachDraft(p, item.draftId);
      if (d?.status === 'DRAFT') await repo.transitionOutreachDraft(p, item.draftId, 'DRAFT', 'REVIEWED');
    } else {
      const d = await repo.getReplyDraft(p, item.draftId);
      if (d?.status === 'DRAFT') await repo.transitionReplyDraft(p, item.draftId, 'DRAFT', 'REVIEWED');
    }
    return { sent: false, transport: 'NONE', note: '草稿已批示复核通过；尚未连接企业邮箱，连接 Zoho 或通用 SMTP 后将自动外发。' };
  }

  // 确保草稿进入 REVIEWED 状态
  if (item.draftKind === 'outreach') {
    const draft = await repo.getOutreachDraft(p, item.draftId);
    if (!draft) throw new AppError(404, 'DRAFT_NOT_FOUND', '触达草稿不存在');
    await assertCurrentClaimBasis(repo, p, companyId, draft.evidenceClaimIds, true);
    if (draft.status === 'DRAFT') {
      await repo.transitionOutreachDraft(p, draft.id, 'DRAFT', 'REVIEWED');
    }
  } else {
    const draft = await repo.getReplyDraft(p, item.draftId);
    if (!draft) throw new AppError(404, 'DRAFT_NOT_FOUND', '回复草稿不存在');
    await assertReplyCurrent(repo, p, draft);
    await assertCurrentClaimBasis(repo, p, companyId, draft.evidenceClaimIds ?? [], true);
    if (draft.status === 'DRAFT') {
      await repo.transitionReplyDraft(p, draft.id, 'DRAFT', 'REVIEWED');
    }
  }

  if (item.attachmentSourceIds?.length) {
    const current = await attachmentManifest(repo, p, companyId, item.attachmentSourceIds);
    if (
      !item.attachmentManifest ||
      current.some((f, i) => {
        const a = item.attachmentManifest?.[i];
        return !a || !f.sha256 || f.id !== a.id || f.version !== a.version || f.title !== a.title || f.sha256 !== a.sha256;
      })
    )
      throw new AppError(409, 'ATTACHMENTS_CHANGED', '附件版本有变化，请重新复核。');
    if (transport === 'ZOHO') throw new AppError(409, 'ATTACHMENTS_UNSUPPORTED', 'Zoho 纯文本通道无法附带文件，请使用 SMTP。');
    const conv = await repo.getCustomerConversation(p, item.customerId);
    const last = conv && (await latestMessageOf(repo, p, conv.id));
    const matches = catalogMatches(await getPriceCatalog(repo, p, companyId), last?.originalText ?? '');
    if (
      !last ||
      last.id !== item.inboundMessageId ||
      matches.length !== 1 ||
      JSON.stringify([...new Set(matches[0]!.attachmentSourceIds)]) !== JSON.stringify(item.attachmentSourceIds)
    )
      throw new AppError(409, 'ATTACHMENTS_CHANGED', '产品或附件已变更，请重新复核。');
  } else if (promisesAttachment(item.previewText)) throw new AppError(409, 'MISSING_ATTACHMENT', '正文提及附件，需补齐或修改正文。');
  if (transport === 'ZOHO' && deps.sendZohoEmail) {
    const zoho = await repo.getEmailConnection(p, companyId);
    if (!zoho) throw new AppError(409, 'ZOHO_NOT_CONNECTED', 'Zoho 邮箱连接已失效');
    // Zoho 通道同样受日发信上限、外贸评估节流、渐进预热与退信熔断保护
    const today = businessDate(new Date(), await businessZone(repo, p, companyId));
    const [stats, zohoAssessmentDir] = await Promise.all([
      loadUnifiedMailStats(repo, p, companyId, today),
      getAssessmentAiDirectives(repo, p, companyId).catch(() => null),
    ]);
    if (stats.circuitOpen) {
      throw new AppError(409, 'MAIL_CIRCUIT_OPEN', stats.circuitReason || '发信健康熔断已触发，请先核查退信并重置熔断后再发信');
    }
    const zohoAssessmentCap =
      zohoAssessmentDir && (zohoAssessmentDir.assessmentVersion !== null || zohoAssessmentDir.userEditedFields.includes('capacityThrottle'))
        ? zohoAssessmentDir.capacityThrottle.recommendedDailySendCap
        : null;
    const zohoPolicyCap = zohoAssessmentCap ? Math.min(policy.dailySendCap, zohoAssessmentCap) : policy.dailySendCap;
    const effectiveCap = effectiveDailySendCap({ ...policy, dailySendCap: zohoPolicyCap }, today);
    if (stats.sentToday >= effectiveCap) {
      throw new AppError(
        429,
        'DAILY_SEND_CAP_REACHED',
        `今日发信已达上限（${stats.sentToday}/${effectiveCap} 封），系统已自动暂缓以保护发件域名信誉`,
      );
    }
    const draft = item.draftKind === 'outreach' ? await repo.getOutreachDraft(p, item.draftId) : await repo.getReplyDraft(p, item.draftId);
    if (!draft) throw new AppError(404, 'DRAFT_NOT_FOUND', '草稿不存在');
    const zohoBody =
      item.kind === 'OUTREACH_FIRST' || item.kind === 'SEQUENCE_FOLLOWUP'
        ? appendComplianceFooter(draft.localizedText, draft.targetLanguage)
        : draft.localizedText;
    await recheck();
    const res = await deps.sendZohoEmail(p, item.draftId, item.draftKind, companyId, {
      from: zoho.primarySender,
      to: item.toEmail,
      subject: draft.subject || item.subject,
      body: zohoBody,
    });
    const extRef = String(res.draft.externalReference ?? 'zoho');
    return { sent: true, messageId: extRef, transport: 'ZOHO', note: `已通过 Zoho 企业邮箱发出（${extRef}）` };
  }

  // 走通用 SMTP 发信（支持附件 + 线程头 In-Reply-To/References + List-Unsubscribe + 预热限流 + 熔断保护）
  const attachments = await loadLibraryAttachments(repo, p, companyId, deps.uploadStorage, item.attachmentSourceIds);
  const draft = item.draftKind === 'outreach' ? await repo.getOutreachDraft(p, item.draftId) : await repo.getReplyDraft(p, item.draftId);
  if (!draft) throw new AppError(404, 'DRAFT_NOT_FOUND', '草稿不存在');
  const existingConv = await repo.getCustomerConversation(p, item.customerId);
  const priorMsgs = existingConv ? await repo.listConversationMessages(p, existingConv.id) : [];
  const threadHeaders = extractMailThreadHeaders(priorMsgs);

  // 阶段一：在 delivery:<customerId> 互斥锁内预占 SENDING
  await repo.atomic(p, 'delivery:' + item.customerId, async () => {
    const currentChannel = await recheck();
    if (currentChannel.address.toLowerCase() !== item.toEmail.toLowerCase()) throw new AppError(409, 'RECIPIENT_CHANGED', '收件人已变化');
    const reserved =
      item.draftKind === 'outreach'
        ? await repo.transitionOutreachDraft(p, draft.id, 'REVIEWED', 'SENDING')
        : await repo.transitionReplyDraft(p, draft.id, 'REVIEWED', 'SENDING');
    if (!reserved) throw new AppError(409, 'DRAFT_STATE_CONFLICT', '草稿状态已变化，无法重复发送');
  });

  const sendBody =
    item.kind === 'OUTREACH_FIRST' || item.kind === 'SEQUENCE_FOLLOWUP'
      ? appendComplianceFooter(draft.localizedText, draft.targetLanguage)
      : draft.localizedText;

  // 阶段二：真实发信（锁外网络 I/O）
  const assessmentDir = await getAssessmentAiDirectives(repo, p, companyId).catch(() => null);
  const assessmentCap =
    assessmentDir && (assessmentDir.assessmentVersion !== null || assessmentDir.userEditedFields.includes('capacityThrottle'))
      ? assessmentDir.capacityThrottle.recommendedDailySendCap
      : null;
  const effectivePolicyCap = assessmentCap ? Math.min(policy.dailySendCap, assessmentCap) : policy.dailySendCap;
  let sendResult: { messageId: string; from: string; sentToday: number; effectiveCap: number };
  try {
    sendResult = await sendViaSmtpMailbox({
      repo,
      env: deps.env,
      principal: p,
      companyId,
      to: item.toEmail,
      subject: draft.subject || item.subject,
      body: sendBody,
      ...threadHeaders,
      attachments,
      dailySendCap: effectivePolicyCap,
      warmupEnabled: policy.warmupEnabled,
      warmupStartDate: policy.warmupStartDate,
      bounceThresholdPct: policy.bounceCircuitThresholdPct,
      transport: deps.smtpTransport ?? defaultSmtpTransport,
    });
  } catch (err) {
    // UNCERTAIN 纪律（安全终审 Wave 1 整改）：DATA 结束符离开发送缓冲后的超时/断连，
    // 邮件可能已被服务器签收排队——结局不确定时回退 REVIEWED=授权系统无感知重发=
    // 同一客户收到重复冷邮件，发件域信誉熔断。此时宁可卡死 SENDING 等待人工核对
    // （对照邮箱已发送文件夹/客户确认），系统绝不替人做「重发」决断——
    // 与报价链 dispatchOnce 及 email-connections 托管路径同一哲学。
    const uncertain = (err as { smtpOutcomeUncertain?: boolean })?.smtpOutcomeUncertain === true;
    if (uncertain) {
      await repo
        .appendAudit(p, {
          action: 'email.send_outcome_uncertain',
          entityType: item.draftKind === 'outreach' ? 'outreach_draft' : 'reply_draft',
          entityId: draft.id,
          after: { customerId: item.customerId, toEmail: item.toEmail, stuckStatus: 'SENDING' },
        })
        .catch(() => undefined);
      throw err;
    }
    // 4xx 校验/限流错误，以及在邮件投递完成前（DATA 354 应答前）发生的连接/鉴权/命令错误
    // 安全回退 SENDING -> REVIEWED——正文从未离开发送缓冲，邮件物理上不可能被投递。
    const canRevert =
      (err instanceof AppError &&
        ((err.statusCode >= 400 && err.statusCode < 500) ||
          err.code === 'SMTP_COMMAND_FAILED' ||
          err.code === 'SMTP_AUTH_FAILED' ||
          err.code === 'SMTP_CONNECT_FAILED')) ||
      (err instanceof Error && /超时|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT/i.test(err.message));
    if (canRevert) {
      if (item.draftKind === 'outreach') await repo.transitionOutreachDraft(p, draft.id, 'SENDING', 'REVIEWED').catch(() => undefined);
      else await repo.transitionReplyDraft(p, draft.id, 'SENDING', 'REVIEWED').catch(() => undefined);
    }
    throw err;
  }

  // 阶段三：回执落库 + 写入统一会话 + 自动排期 3 天跟进
  await repo.atomic(p, 'delivery:' + item.customerId, async () => {
    const extRef = `smtp:${sendResult.messageId}`;
    const note = attachments.length ? `经通用企业邮箱发送（含 ${attachments.length} 份附件）` : '经通用企业邮箱发送';
    if (item.draftKind === 'outreach') {
      await repo.transitionOutreachDraft(p, draft.id, 'SENDING', 'EXECUTED', {
        executionMode: 'SMTP_API',
        externalReference: extRef,
        executionNote: note,
      });
    } else {
      await repo.transitionReplyDraft(p, draft.id, 'SENDING', 'EXECUTED', {
        externalReference: extRef,
        executionNote: note,
      });
    }
    const conversation = await repo.ensureConversation(p, companyId, item.customerId);
    const msg = await repo.createConversationMessage(p, {
      companyId,
      conversationId: conversation.id,
      customerId: item.customerId,
      channelId: item.channelId,
      channelType: 'EMAIL',
      direction: 'OUTBOUND',
      origin: 'SMTP_API',
      originalText: draft.subject ? `Subject: ${draft.subject}\n\n${draft.localizedText}` : draft.localizedText,
      chineseText: draft.chineseText,
      externalReference: extRef,
      occurredAt: new Date().toISOString(),
    });
    await scheduleOutboundFollowUp(repo, p, conversation, msg, draft.id);
  });

  return {
    sent: true,
    messageId: sendResult.messageId,
    transport: 'SMTP',
    note: `已通过通用企业邮箱发出（今日 ${sendResult.sentToday}/${sendResult.effectiveCap}${attachments.length ? `，附 ${attachments.length} 份资料` : ''}）`,
  };
}

/* ---------- 单轮托管核心编排（runAutopilotCycle） ---------- */

const SEQUENCE_STEP_HINTS = [
  '仅引用已核对且可公开的能力，围绕买家的采购或应用场景提出一个简短问题。',
  '第 2 步价值跟进：简短补充一个典型应用场景或行业交付亮点，询问对方近期是否有评估计划。',
  '第 3 步询问买家需要何种评估资料。货物可核对规格与试样要求，服务可核对范围、试用或验收要求。不得承诺免费、寄样、证书或附件。',
  '第 4 步礼貌收口：确认当前是否不是采购窗口期，留下联络方式并说明后续不再打扰。',
];

const POST_QUOTE_STEP_HINTS = [
  '首次跟进先确认是否收到本次报价，询问交付范围或时间要求有无变化。',
  '第二次跟进询问评审进度及尚缺资料。服务关注验收和里程碑，货物关注选型及交付。不得自行提出免费方案、折扣、贸易条件或样品承诺。',
  '第三次跟进核实采购窗口和下次联系意愿。不得假设报价将到期或制造紧迫感。',
];
const POST_QUOTE_OFFSETS_DAYS = [4, 7];

const ROLE_EMAIL_RE =
  /^(?:purchasing|procurement|import|buying|sourcing|supply|rfq|tender|export|sales|inquiry|enquiries|info|contact|trade|order|commercial|office)@/i;

/**
 * 单轮托管巡检入口（全平面唯一）。注入 pool 时经 Postgres 会话级咨询锁互斥：
 * 同一企业同一时刻只允许一轮巡检执行——手动巡检（UI/会话工具）与守护轮次不再可能并发
 * 重复推进序列或重复发信。锁随连接持有，进程崩溃时连接断开自动释放；抢锁失败如实跳过
 * 并在 notes 中说明，绝不静默叠加第二轮。
 */
export async function runAutopilotCycle(
  deps: AutopilotDeps,
  p: Principal,
  companyId: string,
  runId: string = randomUUID(),
  control?: { shouldAbort?: () => boolean },
): Promise<AutopilotCycleSummary> {
  if (!deps.pool) return runAutopilotCycleInner(deps, p, companyId, runId, control);
  const client = await deps.pool.connect();
  try {
    const lockKey = `autopilot-cycle:${companyId}`;
    const acquired = await client.query<{ pg_try_advisory_lock: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0))', [
      lockKey,
    ]);
    if (!acquired.rows[0]?.pg_try_advisory_lock) {
      return {
        runId,
        ranAt: new Date().toISOString(),
        syncedInbound: 0,
        classifiedIntents: {},
        autoEnriched: 0,
        autoImported: 0,
        sequencesAdvanced: 0,
        autoSent: 0,
        queuedForApproval: 0,
        redlineAlerts: 0,
        notes: ['另一轮巡检正在执行中，本轮已跳过（同一企业的托管巡检同一时刻只执行一轮）。'],
      };
    }
    try {
      return await runAutopilotCycleInner(deps, p, companyId, runId, control);
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

async function runAutopilotCycleInner(
  deps: AutopilotDeps,
  p: Principal,
  companyId: string,
  runId: string = randomUUID(),
  control?: { shouldAbort?: () => boolean },
): Promise<AutopilotCycleSummary> {
  const { repository: repo, modelGateway } = deps;
  const company = await repo.getCompany(p, companyId);
  if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '未找到可访问的企业');

  const policy = await getAutopilotPolicy(repo, p, companyId);
  // BE-06 全租户急停：巡检在入口即止步——不产出新动作、不外发、不消耗配额，如实记入战报。
  const estopAtEntry = await repo.getTenantEmergencyStop(p);
  if (estopAtEntry) {
    return {
      runId,
      ranAt: new Date().toISOString(),
      syncedInbound: 0,
      classifiedIntents: {},
      autoEnriched: 0,
      autoImported: 0,
      sequencesAdvanced: 0,
      autoSent: 0,
      queuedForApproval: 0,
      redlineAlerts: 0,
      notes: [
        `全租户急停生效中（${estopAtEntry.engagedAt.slice(0, 16).replace('T', ' ')}${estopAtEntry.reason ? `：${estopAtEntry.reason}` : ''}）：本轮巡检未执行任何动作。解除急停后恢复。`,
      ],
    };
  }
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  const now = new Date();
  const nowIso = now.toISOString();

  // run-once enabled 闸（BE-00 事故直接根因修复）：从未启用或已停用托管的企业，
  // 手动巡检不得按 schema 默认值执行自动入池——12-18 事故链正是「无闸手动巡检 +
  // autoEnrichAndImport 默认 true = 16 家静默入池」。守护轮次不受影响（enabled=true 才会被拉起）。
  // 闸门只约束本地副本，不改写持久化策略；summary 如实注明约束原因。
  const advisory = resolveAutonomyLevel(policy) === 'L0_ADVISORY';
  const importGated = (!policy.enabled || advisory) && policy.autoEnrichAndImport;
  if (advisory) {
    policy.autoCaptureColdRfq = false;
    policy.autoRefreshCustomerIntel = false;
  }
  if (!policy.enabled && !advisory) policy.autonomyLevel = 'L1_DRAFT_REVIEW';
  if (
    policy.autonomyLevel === 'L3_FULL_AUTO' &&
    (!policy.fullAutoAuthorizedAt || !(await evaluateFullAutoReadiness(repo, p, companyId)).eligibleForFullAuto)
  ) {
    policy.autonomyLevel = 'L1_DRAFT_REVIEW';
  }
  // BE-06 L0 仅建议：分析巡检照跑，待批产出落库被抑制——建议改在战报呈现，永不产生可执行物。
  // 仅拦截 PENDING 新建写入；EXECUTED 等执行结果状态更新不受闸（已批任务的执行回执必须落库）。
  const autonomyLevel = resolveAutonomyLevel(policy);
  let l0Suppressed = 0;
  const saveItem = async (item: AutopilotApprovalItem): Promise<void> => {
    if (autonomyLevel === 'L0_ADVISORY' && item.status === 'PENDING') {
      l0Suppressed += 1;
      return;
    }
    await saveApprovalItem(repo, p, companyId, item);
  };
  if (importGated) policy.autoEnrichAndImport = false;
  const gatedImportNote = importGated
    ? advisory
      ? '仅建议，本轮不自动入池、不生成草稿、不补发。'
      : '托管未启用：本轮巡检依闸门约束未执行自动入池与低水位自动补池。如需完整自治能力，请先配置并启用托管。'
    : null;

  // 范围约束强制执行（BE-00 事故闭环）：用户在对话中明示的「不要入池」类约束经记忆抽取
  // 沉淀为企业记忆——执行层必须同口径尊重，而非仅作 prompt 软影响。命中即在当轮强制关闭
  // 自动入池并引用规则原文如实告知；用户改口许可时较新记忆自动覆盖。
  let memoryConstraintNote: string | null = null;
  if (policy.autoEnrichAndImport) {
    const memory = await getCompanyMemory(repo, p, companyId).catch(() => null);
    const constraint = memory ? detectAutoImportConstraint(memory.items) : null;
    if (constraint?.prohibited) {
      policy.autoEnrichAndImport = false;
      memoryConstraintNote = `依你的明示约束「${constraint.rule}」，本轮巡检未执行自动入池与低水位自动补池。如需恢复，直接对我说即可。`;
    }
  }

  const summary: AutopilotCycleSummary = {
    runId,
    ranAt: nowIso,
    syncedInbound: 0,
    classifiedIntents: {},
    autoEnriched: 0,
    autoImported: 0,
    sequencesAdvanced: 0,
    autoSent: 0,
    queuedForApproval: 0,
    redlineAlerts: 0,
    notes: [gatedImportNote, memoryConstraintNote].filter((n): n is string => Boolean(n)),
  };

  // 入池质量闸拦截计数（BE-04）：跨阶段共享，收尾统一如实汇报。
  const qualitySkipped: string[] = [];

  // 取消探针：巡检是分钟级长任务且整体作为 durable 单步执行，步骤边界取消粒度过粗。
  // 各阶段开头主动探测——命中即带着已完成部分的如实汇总提前返回，后续阶段（含发信/入池写操作）不再执行。
  const abortIfCancelled = (): AutopilotCycleSummary | null => {
    if (!control?.shouldAbort?.()) return null;
    summary.notes.push('巡检已按要求中止：后续阶段未执行，以上仅为中止前已完成部分的如实汇总。');
    return summary;
  };

  // ========== 阶段 1：同步收件箱（Zoho + IMAP）与智能意图路由 ==========
  {
    const early = abortIfCancelled();
    if (early) return early;
  }
  for (const row of await repo.listWorkspaceRecords(p, companyId, 'ORDER_ACTION_SYNC')) {
    if (row.data.status === 'PENDING' && !advisory) await syncOrderActions(repo, p, companyId, row.recordKey);
  }
  const inboundBatch: Array<{ customerId: string; conversationId: string; channelId: string; text: string; messageId?: string }> = [];

  const zohoConn = await repo.getEmailConnection(p, companyId).catch(() => null);
  if (zohoConn?.status === 'CONNECTED' && deps.syncZohoInbox) {
    try {
      const synced = await deps.syncZohoInbox(p, companyId, `autopilot:${runId}`);
      summary.syncedInbound += synced.imported;
    } catch (err) {
      summary.notes.push(`Zoho 收信同步异常：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const smtpMailbox = await loadStoredSmtpMailbox(repo, p, companyId);
  if (smtpMailbox?.enabled && smtpMailbox.imapHost) {
    try {
      const synced = await syncImapMailbox(repo, deps.env, p, companyId, deps.imapTransport ?? defaultImapTransport, {
        autoCaptureColdRfq: policy.autoCaptureColdRfq,
      });
      summary.syncedInbound += synced.imported;
      if (synced.coldCaptured > 0) {
        summary.notes.push(`已从收件箱自动捕获 ${synced.coldCaptured} 位陌生买家主动冷询盘并建档，已自动起草回复并预警。`);
        const capturedIds = synced.importedMessages.map((m) => m.customerId);
        scheduleBuyerBriefsAutoCompile(
          { repository: repo, ...(deps.compactionProvider ? { chatProvider: deps.compactionProvider } : {}) },
          p,
          companyId,
          capturedIds,
        );
        scheduleBuyerIntelligenceRefresh(
          {
            repository: repo,
            env: deps.env,
            ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
            ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
            ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
            ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
            ...(deps.enrichmentClient ? { enrichmentClient: deps.enrichmentClient } : {}),
            ...(deps.announce ? { announce: deps.announce } : {}),
          },
          p,
          companyId,
          capturedIds,
        );
      }
      for (const m of synced.importedMessages) inboundBatch.push(m);
    } catch (err) {
      summary.notes.push(`IMAP 收信同步异常：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 同时纳管所有处于 NEEDS_REPLY 且尚未进入待批示队列的真实客户来信
  const [customers0, conversations0, existingApprovals0, sequences0, catalog, profile, allClaims, triageRows] = await Promise.all([
    repo.listCustomers(p, companyId),
    repo.listConversations(p, companyId),
    listApprovalItems(repo, p, companyId),
    listSequences(repo, p, companyId),
    getPriceCatalog(repo, p, companyId),
    repo.getLatestProfile(p, companyId),
    loadBusinessClaims(repo, p, companyId),
    repo.listWorkspaceRecords(p, companyId, POLICY_KIND, TRIAGE_PREFIX),
  ]);

  const triageMap = new Map(
    triageRows.map((r) => [r.recordKey.slice(TRIAGE_PREFIX.length), r.data as { lastMessageId?: string; intent?: string }]),
  );
  const markTriaged = async (conversationId: string, messageId: string | undefined, intentName: string) => {
    if (!messageId) return;
    triageMap.set(conversationId, { lastMessageId: messageId, intent: intentName });
    await repo.updateWorkspaceRecord(p, companyId, POLICY_KIND, `${TRIAGE_PREFIX}${conversationId}`, {
      lastMessageId: messageId,
      intent: intentName,
      handledAt: nowIso,
    });
  };

  const seqMap = new Map(sequences0.map((s) => [s.sequenceKey ?? s.customerId, s]));
  const pendingApprovalByCustomer = new Set(existingApprovals0.filter((a) => a.status === 'PENDING').map((a) => a.customerId));
  const handledConvIds = new Set(inboundBatch.map((b) => b.conversationId));

  for (const conv of conversations0) {
    if (conv.state !== 'NEEDS_REPLY' || handledConvIds.has(conv.id)) continue;
    const latest = await latestMessageOf(repo, p, conv.id);
    if (!latest || latest.direction !== 'INBOUND') continue;
    inboundBatch.push({
      customerId: conv.customerId,
      conversationId: conv.id,
      channelId: latest.channelId,
      text: latest.originalText,
      messageId: latest.id,
    });
  }

  const publicClaimsAll = allClaims.filter((c) => !c.sensitive);
  const { blocked } = await contactPolicies(repo, p, companyId);
  const customerMap = new Map(customers0.map((c) => [c.id, c]));

  for (const inbound of inboundBatch) {
    const customer = customerMap.get(inbound.customerId);
    if (!customer || isExerciseCustomer(customer) || customer.status === 'DISQUALIFIED') continue;
    const resolvedMsgId = inbound.messageId ?? (await latestMessageOf(repo, p, inbound.conversationId))?.id;
    // 幂等去重：已分诊处理过的退信/退订/休假/转介消息绝不重复计数或死循环推迟
    if (resolvedMsgId && triageMap.get(inbound.conversationId)?.lastMessageId === resolvedMsgId) continue;

    const intent = classifyInboundIntent(inbound.text, now);
    summary.classifiedIntents[intent.intent] = (summary.classifiedIntents[intent.intent] ?? 0) + 1;
    const active = [...seqMap.values()].filter((s) => s.customerId === customer.id && ['ACTIVE', 'PAUSED'].includes(s.status));
    const stopAll = intent.intent === 'OPT_OUT' || blocked.has(customer.id);
    const matching = active.filter((s) => s.channelId === inbound.channelId);
    const mentioned = matching.filter((s) => s.projectLabel && productMention(inbound.text, s.projectLabel));
    const ambiguous =
      matching.length > 1 && mentioned.length !== 1 && !stopAll && intent.intent !== 'HARD_BOUNCE' && intent.intent !== 'OOO_AUTO_REPLY';
    const affected = stopAll ? active : mentioned.length === 1 && !ambiguous && intent.intent !== 'HARD_BOUNCE' ? mentioned : matching;
    if (ambiguous) summary.notes.push(customer.legalName + ' · 来信可能涉及多个项目，请确认归属，已暂停该地址相关跟进。');

    if (intent.intent === 'HARD_BOUNCE') {
      // 退信回标收件人：DSN 进入我方信箱，被退信的原始收件人即该客户的邮件渠道地址——
      // 逐封明细回标依赖此关联， rolling 窗口才能反映真实退信分布。
      const customerChannels = await repo.listCustomerChannels(p, customer.id).catch(() => []);
      const bounceChannel = customerChannels.find((c) => c.type === 'EMAIL' && c.id === inbound.channelId);
      if (!bounceChannel) summary.notes.push(customer.legalName + ' · 退信未能唯一关联原收件地址，请核实。');
      const bounceRes = await recordUnifiedMailBounce(
        repo,
        p,
        companyId,
        policy.bounceCircuitThresholdPct,
        today,
        undefined,
        bounceChannel?.address,
        intent.reason,
      );
      for (const existingSeq of affected) {
        await retireFollowups(repo, p, companyId, customer.id, existingSeq.sequenceKey);
        const stoppedSeq: OutreachSequenceRecord = {
          ...existingSeq,
          status: 'STOPPED_BOUNCE',
          pausedReason: intent.reason,
          lastIntent: intent.intent,
          updatedAt: nowIso,
          revision: existingSeq.revision + 1,
        };
        await saveSequence(repo, p, companyId, stoppedSeq);
        seqMap.set(existingSeq.sequenceKey ?? customer.id, stoppedSeq);
      }
      await repo.updateConversation(p, inbound.conversationId, { state: 'NURTURING', followUpAt: null }).catch(() => undefined);
      await markTriaged(inbound.conversationId, resolvedMsgId, 'HARD_BOUNCE');
      if (bounceRes.tripped && bounceRes.reason) {
        summary.redlineAlerts++;
        summary.notes.push(bounceRes.reason);
        if (!advisory)
          await notifyCircuitBreakAlert({
            repo,
            env: deps.env,
            principal: p,
            companyId,
            reason: bounceRes.reason,
            fetchFn: deps.fetchFn,
            smtpTransport: deps.smtpTransport,
          });
      }
      continue;
    }

    if (intent.intent === 'OPT_OUT' || blocked.has(customer.id)) {
      for (const existingSeq of affected) {
        await retireFollowups(repo, p, companyId, customer.id, existingSeq.sequenceKey);
        const stoppedSeq: OutreachSequenceRecord = {
          ...existingSeq,
          status: 'STOPPED_OPTOUT',
          pausedReason: '客户退订或已停止联系',
          lastIntent: 'OPT_OUT',
          updatedAt: nowIso,
          revision: existingSeq.revision + 1,
        };
        await saveSequence(repo, p, companyId, stoppedSeq);
        seqMap.set(existingSeq.sequenceKey ?? customer.id, stoppedSeq);
      }
      if (intent.intent === 'OPT_OUT' && !blocked.has(customer.id)) {
        try {
          const prepared = await preparePreference(repo, p, companyId, {
            customerId: customer.id,
            action: 'stop',
            reason: '托管引擎识别客户邮件明确退订或要求停止联系',
          });
          await savePreference(repo, p, companyId, prepared.args);
        } catch {
          /* 并发已落库停联时静默忽略 */
        }
        blocked.set(customer.id, { action: 'stop', reason: '客户邮件明确要求退订或停止联系', until: null });
      }
      await repo.updateConversation(p, inbound.conversationId, { state: 'NURTURING', followUpAt: null }).catch(() => undefined);
      await markTriaged(inbound.conversationId, resolvedMsgId, 'OPT_OUT');
      continue;
    }

    if (intent.intent === 'OOO_AUTO_REPLY' && policy.autoHandleOooAndReferral) {
      const resumeAt = intent.returnDate
        ? new Date(Date.parse(intent.returnDate + 'T09:00:00Z') + 86_400_000).toISOString()
        : new Date(now.getTime() + 7 * 86_400_000).toISOString();
      for (const existingSeq of affected.filter((s) => s.status === 'ACTIVE' || s.pauseKind === 'ABSENCE')) {
        await retireFollowups(repo, p, companyId, customer.id, existingSeq.sequenceKey);
        const pausedSeq: OutreachSequenceRecord = {
          ...existingSeq,
          status: 'PAUSED',
          pauseKind: 'ABSENCE',
          nextStepAt: resumeAt,
          pausedReason: intent.reason,
          lastIntent: intent.intent,
          updatedAt: nowIso,
          revision: existingSeq.revision + 1,
        };
        await saveSequence(repo, p, companyId, pausedSeq);
        seqMap.set(existingSeq.sequenceKey ?? customer.id, pausedSeq);
      }
      // 离开 NEEDS_REPLY 转为 NURTURING，避免休假回复阻断到期后的自动恢复跟进
      await repo.updateConversation(p, inbound.conversationId, { state: 'NURTURING', followUpAt: resumeAt }).catch(() => undefined);
      await markTriaged(inbound.conversationId, resolvedMsgId, 'OOO_AUTO_REPLY');
      summary.notes.push(`${customer.legalName}：${intent.reason}，已自动推迟跟进至 ${resumeAt.slice(0, 10)}`);
      continue;
    }

    if (intent.intent === 'REFERRAL' && policy.autoHandleOooAndReferral && intent.referralEmail) {
      if (resolvedMsgId) {
        const currentMemLen = Array.isArray(customer.profile['communicationMemory'])
          ? (customer.profile['communicationMemory'] as unknown[]).length
          : 0;
        await repo
          .createCustomerMemory(
            p,
            customer.id,
            {
              key: `referral:${intent.referralEmail}`,
              sourceMessageId: resolvedMsgId,
              kind: '决策链',
              text: `客户邮件转介新对接人：${intent.referralName ?? '采购对接人'} <${intent.referralEmail}>`,
              author: '托管引擎',
            },
            currentMemLen,
          )
          .catch(() => undefined);
      }
      await repo
        .createCustomerChannel(p, {
          companyId,
          customerId: customer.id,
          contactId: null,
          type: 'EMAIL',
          scope: 'CONTACT',
          address: intent.referralEmail,
          displayName: intent.referralName || '转介采购对接人',
          verificationStatus: 'UNVERIFIED',
          sourceUrl: null,
        })
        .catch(() => undefined);
      summary.notes.push(`${customer.legalName}：已从回信自动记录转介联系人 ${intent.referralEmail}（待确认后可外联）`);
    }

    // 对真实有效回复中止外联序列
    for (const existingSeq of affected) {
      await retireFollowups(repo, p, companyId, customer.id, existingSeq.sequenceKey);
      if (!existingApprovals0.some((a) => a.customerId === customer.id && a.status === 'PENDING' && a.kind !== 'SEQUENCE_FOLLOWUP'))
        pendingApprovalByCustomer.delete(customer.id);
      const repliedSeq: OutreachSequenceRecord = {
        ...existingSeq,
        status: ambiguous ? 'PAUSED' : 'STOPPED_REPLY',
        ...(ambiguous ? { pauseKind: 'MANUAL' as const, pausedReason: '请确认来信对应的采购项目' } : {}),
        lastIntent: intent.intent,
        updatedAt: nowIso,
        revision: existingSeq.revision + 1,
      };
      await saveSequence(repo, p, companyId, repliedSeq);
      seqMap.set(existingSeq.sequenceKey ?? customer.id, repliedSeq);
    }

    const currentInbound = await latestMessageOf(repo, p, inbound.conversationId);
    if (!currentInbound || currentInbound.direction !== 'INBOUND' || (resolvedMsgId && resolvedMsgId !== currentInbound.id)) continue;
    // 同一会话来了新消息时，旧回复的草稿已被仓储作废，批示包也要同步解冻。
    const staleReplies = existingApprovals0.filter(
      (a) =>
        a.customerId === customer.id &&
        a.inboundMessageId &&
        a.inboundMessageId !== currentInbound.id &&
        ['PENDING', 'APPROVED'].includes(a.status),
    );
    if (staleReplies.length) {
      for (const old of staleReplies) {
        const draft = await repo.getReplyDraft(p, old.draftId);
        if (draft?.status === 'SENDING' || draft?.status === 'COPIED') continue;
        if (draft?.status === 'DRAFT' || draft?.status === 'REVIEWED')
          await repo.transitionReplyDraft(p, draft.id, draft.status, 'SUPERSEDED');
        await saveItem({
          ...old,
          status: 'REJECTED',
          executionError: '客户已更新来信，旧回复作废',
          decidedAt: nowIso,
          revision: old.revision + 1,
        });
      }
      if (
        !(await listApprovalItems(repo, p, companyId)).some(
          (a) => a.customerId === customer.id && ['PENDING', 'APPROVED'].includes(a.status),
        )
      )
        pendingApprovalByCustomer.delete(customer.id);
    }
    const feedback = strategyForText(currentInbound.originalText, currentInbound.occurredAt);
    if (feedback && feedback.action !== 'reply') {
      const due = feedback.dueAt;
      if (due && (!customer.nextActionAt || Date.parse(customer.nextActionAt) < Date.parse(due))) {
        await repo.updateCustomer(p, customer.id, {
          status: customer.status === 'VERIFYING' ? 'VERIFYING' : 'NURTURING',
          nextAction: feedback.next,
          nextActionAt: due,
        });
      }
      summary.notes.push(customer.legalName + ' · ' + feedback.why + '。' + feedback.next);
      await markTriaged(inbound.conversationId, resolvedMsgId, 'CUSTOMER_REVIEW');
      continue;
    }
    if (feedback?.dueAt && feedback.action === 'reply') {
      await repo.updateConversation(p, inbound.conversationId, { followUpAt: feedback.dueAt });
      summary.notes.push(customer.legalName + ' · ' + feedback.next);
    }
    if (advisory) {
      l0Suppressed++;
      summary.notes.push(customer.legalName + ' · ' + intent.reason + '，可切换到草稿待审后处理。');
      continue;
    }
    const isRfq = feedback?.quote === true || intent.intent === 'RFQ_INQUIRY';
    const inboundAiCtx = await buildOutreachReplyAiContext(repo, p, companyId, customer.id).catch(() => null);
    const prefill = isRfq
      ? prefillQuoteFromRfq(catalog, currentInbound.originalText, customer.id, today, intent.rfq, inboundAiCtx?.quoteOverrides)
      : null;

    if (pendingApprovalByCustomer.has(customer.id) || !profile || !publicClaimsAll.length) continue;
    const channels = await repo.listCustomerChannels(p, customer.id);
    const channel = channels.find((c) => c.id === inbound.channelId && c.type === 'EMAIL');
    if (!channel) continue;
    const needsVerification = customer.status === 'VERIFYING' || !['VERIFIED', 'OPERATOR_CONFIRMED'].includes(channel.verificationStatus);
    // 全自动模式下常规要资料回复若恰逢买家非工作时段，暂缓至当地工作时段再自动外发，绝不降级成人工审批
    const isFullAutoRoutine =
      !ambiguous &&
      !ROLE_EMAIL_RE.test(channel.address) &&
      channel.verificationStatus === 'VERIFIED' &&
      !needsVerification &&
      !feedback &&
      !!inboundAiCtx &&
      !isRfq &&
      intent.intent === 'CATALOG_INQUIRY' &&
      autonomyAllowsAutoSend(policy, autonomyGateCtx(customer)) &&
      policy.autoReplyRoutineInquiry &&
      !inboundAiCtx?.forceApprovalMode &&
      !inboundAiCtx?.blockAutoOutreach;
    if (isFullAutoRoutine && policy.respectBuyerWorkHours && !isBuyerWorkHours(customer.countryCode, now)) {
      const slot = nextBuyerWorkSlot(customer.countryCode, now);
      summary.notes.push(
        `${customer.legalName}：常规资料回复已顺延至买家当地工作时段（${slot.slice(0, 16).replace('T', ' ')} UTC）自动发出`,
      );
      continue;
    }

    const scopedClaims = claimsForCustomer(allClaims, customer).filter((c) => !c.sensitive);
    if (!scopedClaims.length) continue;

    const conversation = await repo.getCustomerConversation(p, customer.id);
    if (!conversation) continue;
    const latestMsg = await latestMessageOf(repo, p, conversation.id);
    if (
      !latestMsg ||
      latestMsg.direction !== 'INBOUND' ||
      latestMsg.channelId !== channel.id ||
      (inbound.messageId && latestMsg.id !== inbound.messageId)
    )
      continue;

    // 语言链三级裁决（安全终审 Wave 2）：人工明确设置 > 买家实际来信检测 > 国码窄映射。
    // 国码是注册地猜测，来信语言才是沟通事实——墨西哥买家西语来信不再收到英语回复。
    const detectedLanguage = detectLetterLanguage(latestMsg.originalText ?? '');
    const targetLanguage = inboundAiCtx?.overrideLanguage ?? detectedLanguage ?? inferReplyLanguage(customer.countryCode);
    const existingReplies = await repo.listReplyDrafts(p, conversation.id);
    let replyDraft = await reusableReply(repo, p, existingReplies, latestMsg, channel.id, targetLanguage);

    if (!replyDraft) {
      const messages = await repo.listConversationMessages(p, conversation.id);
      const baseProfile = inboundAiCtx
        ? attachAiDirectivesToProfile(businessProfile(profile, scopedClaims), inboundAiCtx.directivesPayload)
        : businessProfile(profile, scopedClaims);
      // 试算仅供内部复核，回复模型不接收整张底价表或未经批准的试算价格。
      const enrichedProfile = {
        ...baseProfile,
        customerResponseGuidance: feedback?.next,
        commercialBoundary: '只确认采购需求和缺项，不承诺未核准价格、交期、认证或折扣',
      };
      const generated = await modelGateway.generateConversationReply({
        company: { id: company.id, legalName: company.legalName, displayName: company.displayName, industry: company.industry },
        profile: enrichedProfile,
        approvedClaims: scopedClaims.map((c) => ({ id: c.id, category: c.category, claimText: c.claimText, product: c.product })),
        customer: {
          id: customer.id,
          legalName: customer.legalName,
          countryCode: customer.countryCode,
          domain: customer.domain,
          buyerType: customer.buyerType,
          tags: customer.tags,
          contacts: customer.contacts.slice(0, 4),
          ...(typeof customer.profile['businessSummary'] === 'string' && customer.profile['businessSummary']
            ? { businessSummary: String(customer.profile['businessSummary']).slice(0, 320) }
            : {}),
          ...(typeof customer.profile['aiDemandReason'] === 'string' && customer.profile['aiDemandReason']
            ? { aiDemandReason: String(customer.profile['aiDemandReason']).slice(0, 240) }
            : {}),
          ...(typeof customer.profile['aiOutreachAngle'] === 'string' && customer.profile['aiOutreachAngle']
            ? { aiOutreachAngle: String(customer.profile['aiOutreachAngle']).slice(0, 220) }
            : {}),
          communicationMemory: Array.isArray(customer.profile['communicationMemory'])
            ? (customer.profile['communicationMemory'] as unknown[]).slice(-8)
            : [],
        },
        channel: { id: channel.id, type: channel.type, address: channel.address },
        targetLanguage,
        messages: messages.slice(-12).map((m) => ({
          id: m.id,
          direction: m.direction,
          channelType: m.channelType,
          originalText: m.originalText,
          chineseText: m.chineseText,
          occurredAt: m.occurredAt,
        })),
      });
      const evidenceIds = draftEvidenceIds(generated.evidenceClaimIds, scopedClaims);
      replyDraft = await repo.createReplyDraft(p, {
        origin: 'AUTO',
        companyId,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        targetLanguage,
        subject: generated.subject ?? `Re: ${company.displayName}`,
        chineseText: generated.chineseText,
        localizedText: generated.localizedText,
        rationale: generated.rationale ?? [],
        communicationSummary: generated.communicationSummary || intent.reason,
        missingInformation: generated.missingInformation ?? [],
        recommendedNextAction: generated.recommendedNextAction || '复核后发送回复',
        warnings: generated.warnings ?? [],
        // 诚实纪律：模型未引用即无依据——绝不补挂第一条无关 claim 冒充「依据」糊弄复核人
        evidenceClaimIds: evidenceIds,
        basisMessageId: latestMsg.id,
        modelProvider: generated.provider,
        modelName: generated.model,
        modelMode: generated.mode,
        parentDraftId: latestReplaceableReplyDraftId(existingReplies, channel.id),
      });
    }

    const requested = intent.intent === 'CATALOG_INQUIRY' || isRfq;
    const matches = requested ? catalogMatches(catalog, currentInbound.originalText) : [];
    const selected = matches.length === 1 ? matches[0] : undefined;
    const attachmentIds = [...new Set(selected?.attachmentSourceIds ?? [])];
    const gap = isRfq && !prefill ? quoteGap(catalog, currentInbound.originalText, intent.rfq) : '';
    const missingFile = !attachmentIds.length && promisesAttachment(replyDraft.localizedText);
    const manifest = await attachmentManifest(repo, p, companyId, attachmentIds);
    const attachmentNotice = attachmentIds.length
      ? manifest.map((file) => file.title + ' v' + file.version).join('、') + '，请逐份确认对外授权、版本及语言。'
      : requested && !selected
        ? '请先确认具体产品，未附文件。'
        : '';
    const reviewFiles = !!attachmentNotice || missingFile;
    const approvalKind: AutopilotApprovalKind = isRfq ? 'RFQ_RESPONSE' : 'ROUTINE_REPLY';
    const riskTier: AutopilotRiskTier = reviewFiles || ambiguous || isRfq || needsVerification || feedback ? 'L3_REDLINE' : 'L2_BATCH';
    const itemId = createHash('sha256').update(`reply:${replyDraft.id}`).digest('hex').slice(0, 32);

    const approvalItem: AutopilotApprovalItem = {
      id: itemId,
      companyId,
      kind: approvalKind,
      inboundMessageId: currentInbound.id,
      riskTier,
      status: 'PENDING',
      customerId: customer.id,
      customerName: customer.legalName,
      countryCode: customer.countryCode,
      channelId: channel.id,
      toEmail: channel.address,
      draftId: replyDraft.id,
      draftKind: 'reply',
      subject: replyDraft.subject || `Re: ${company.displayName}`,
      previewText: replyDraft.localizedText,
      chineseSummary:
        gap +
        attachmentNotice +
        (missingFile ? '正文提及附件，需补齐或修改正文。' : '') +
        (feedback ? feedback.next + '。' : '') +
        (needsVerification ? '请先核实客户及来信地址，禁止直接外发。' : '') +
        `${intent.reason}｜${replyDraft.chineseText.slice(0, 140)}`,
      ...(attachmentIds.length ? { attachmentSourceIds: attachmentIds, attachmentManifest: manifest } : {}),
      ...(prefill ? { prefillQuote: prefill as unknown as AutopilotApprovalItem['prefillQuote'] } : {}),
      createdAt: nowIso,
      revision: 1,
    };

    const canAutoReply =
      !reviewFiles && isFullAutoRoutine && (!policy.respectBuyerWorkHours || isBuyerWorkHours(customer.countryCode, now));

    if (canAutoReply) {
      try {
        const res = await dispatchApprovalDraft(deps, p, companyId, approvalItem, policy, true);
        if (res.sent) {
          approvalItem.status = 'EXECUTED';
          approvalItem.decidedAt = nowIso;
          approvalItem.decidedBy = 'AUTOPILOT_L1';
          await saveItem(approvalItem);
          summary.autoSent++;
          continue;
        }
      } catch (err) {
        approvalItem.executionError = err instanceof Error ? err.message : String(err);
      }
    }

    await saveItem(approvalItem);
    pendingApprovalByCustomer.add(customer.id);
    summary.queuedForApproval++;

    if (isRfq) {
      summary.redlineAlerts++;
      await notifyRfqAlert({
        repo,
        env: deps.env,
        principal: p,
        companyId,
        customerName: customer.legalName,
        countryCode: customer.countryCode,
        summary: intent.reason,
        estimatedTotal: prefill?.estimatedTotal ?? null,
        currency: prefill?.currency,
        fetchFn: deps.fetchFn,
        smtpTransport: deps.smtpTransport,
      });
      await announceToMainThread(deps.announce, p, companyId, {
        dedupeKey: `rfq:${itemId}`,
        category: 'rfq',
        title: `收到真实客户询盘 · ${customer.legalName}`,
        summary: [
          intent.reason,
          prefill?.estimatedTotal
            ? `自动试算参考：${prefill.currency ?? 'USD'} ${prefill.estimatedTotal}`
            : '已拟好待复核回复草稿，等你确认后发出。',
        ]
          .filter(Boolean)
          .join('。'),
        actionPrompt: `帮我查看并处理客户「${customer.legalName}」刚发来的询盘`,
        link: `/inbox?company=${companyId}`,
      });
    }
  }

  // ========== 阶段 2：商业补全 + 自动入池核验 + 无候选时自动按已选市场找买家（L1） ==========
  {
    const early = abortIfCancelled();
    if (early) return early;
  }
  if (policy.autoEnrichAndImport) {
    const hasCommercialEnricher = Boolean(deps.enrichmentClient || deps.env.APOLLO_API_KEY || deps.env.HUNTER_API_KEY);
    const enricher = hasCommercialEnricher ? (deps.enrichmentClient ?? createEnrichmentClient(deps.env, deps.fetchFn)) : null;
    const allCompletedJobs = (await repo.listCompanyDiscoveryJobs(p, companyId)).filter(
      (j) => j.status === 'COMPLETED' && !['simulated', 'curated-demo'].includes(j.modelMode),
    );
    const jobs = allCompletedJobs.slice(0, 12);
    const existingLeadIds = new Set(customers0.map((c) => c.sourceLeadId).filter(Boolean));
    const researchLimit = Math.max(20, policy.dailyEnrichCap);
    let enrichUsed = 0;
    const coverage = await researchState(repo, p, companyId);
    let remainingUncollectedLeads = 0;
    let missingEnricherHit = false;
    const allowFreeWebProbe = deps.env.NODE_ENV !== 'test' || Boolean(deps.dnsResolver || deps.deepseekWebTools);

    for (const job of jobs) {
      if (enrichUsed >= researchLimit) break;
      const leads = await repo.listDiscoveryLeads(p, job.id);
      for (const lead of leads) {
        if (enrichUsed >= researchLimit) break;
        if (coverage.blockedCountries.includes(lead.countryCode)) continue;
        if (existingLeadIds.has(lead.id) || lead.status === 'REJECTED') continue;
        const identityStatus = String((lead.profile['sourceQuality'] as Record<string, unknown> | undefined)?.['identity'] ?? '');
        if (identityStatus === 'TO_CONFIRM') continue;
        // 入池质量闸：域名串/品类短语等 AI 提取噪声永远不具备入池资格，且不再计入待入池水位
        // （否则噪声会持续压制低水位补池触发线，又永远不会被成功入池）。
        if (!assessIntakeQuality({ legalName: lead.legalName, domain: lead.domain }).ok) {
          qualitySkipped.push(lead.legalName);
          continue;
        }
        remainingUncollectedLeads++;

        const contacts = lead.contacts ?? [];
        const verifiedPersonal = contacts.find(
          (c) => c.email && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus) && !ROLE_EMAIL_RE.test(c.email),
        );
        const verifiedRoleFallback = policy.allowRoleEmailFallback
          ? contacts.find(
              (c) => c.email && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus) && ROLE_EMAIL_RE.test(c.email),
            )
          : undefined;
        const verifiedLeadContact = verifiedPersonal ?? verifiedRoleFallback;
        let bestEmail = verifiedLeadContact?.email ?? null;
        let bestName = verifiedLeadContact?.fullName || '企业联系人';
        let bestRole = verifiedLeadContact?.jobTitle ?? (verifiedLeadContact && !verifiedPersonal ? '企业公共邮箱' : '职位待核实');
        let bestSource = '公开采购线索';
        let bestSourceUrl: string | null = null;
        let verifiedEmail = verifiedLeadContact?.verificationStatus === 'VERIFIED';
        let isRoleEmail = Boolean(bestEmail && ROLE_EMAIL_RE.test(bestEmail));

        if (!bestEmail && lead.domain && !lead.domain.endsWith('.invalid')) {
          if (enricher && policy.dailyEnrichCap > 0) {
            const { items: enriched, note } = await paidLookup(repo, p, companyId, enricher, lead.domain, lead.legalName);
            if (!summary.notes.includes(note)) summary.notes.push(note);
            const chosen = enriched.find((item) => item.verified && (!item.isRoleEmail || policy.allowRoleEmailFallback)) ?? enriched[0];
            if (chosen && (!chosen.isRoleEmail || policy.allowRoleEmailFallback)) {
              summary.autoEnriched++;
              bestEmail = chosen.email;
              bestName = chosen.fullName;
              bestRole = chosen.jobTitle || (chosen.isRoleEmail ? '企业公共邮箱' : '职位待核实');
              bestSource = chosen.source;
              bestSourceUrl = chosen.sourceUrl ?? null;
              verifiedEmail = chosen.verified && chosen.source !== 'PUBLIC';
              isRoleEmail = Boolean(chosen.isRoleEmail || ROLE_EMAIL_RE.test(chosen.email));
            }
          }
          if (!bestEmail && allowFreeWebProbe) {
            // 无 Apollo/Hunter 密钥时自动走免费一手官网公开邮箱探测，不再空跳过！
            enrichUsed++;
            try {
              const probe = await probeBuyerAuthoritativeSources({
                legalName: lead.legalName,
                countryCode: lead.countryCode,
                domain: lead.domain,
                fetchFn: deps.fetchFn,
                dnsResolver: deps.dnsResolver,
                websiteReader: deps.websiteReader,
                ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
              });
              const webContact =
                probe.discoveredContacts.find((c) => c.email && (!c.isRoleAddress || policy.allowRoleEmailFallback)) ??
                probe.discoveredContacts.find((c) => c.email);
              if (webContact?.email && (!webContact.isRoleAddress || policy.allowRoleEmailFallback)) {
                summary.autoEnriched++;
                bestEmail = webContact.email;
                bestName = webContact.name || '官网公开联系人';
                bestRole = webContact.role || (webContact.isRoleAddress ? '企业公共邮箱' : '职位待核实');
                bestSource = webContact.sourceName || '企业官网公开联络';
                bestSourceUrl = webContact.sourceUrl || null;
                // 官网与 MX 只能证明地址已公开、域名可能收信。
                verifiedEmail = false;
                isRoleEmail = Boolean(webContact.isRoleAddress || ROLE_EMAIL_RE.test(webContact.email));
              }
            } catch {
              /* 官网探测失败不阻断 */
            }
          } else {
            missingEnricherHit = true;
          }
        }

        if (bestEmail) {
          const origin = {
            reportId: job.marketAnalysisId,
            version: 1,
            jobId: job.id,
            product: String((job.criteria as Record<string, unknown>)?.['product'] ?? ''),
            collectedAt: nowIso,
            batchId: `autopilot-cycle:${runId}`,
            batchLabel: `托管巡检自动入池（${today}）`,
          };
          const { customers: collected } = await repo.collectLeads(p, companyId, [lead.id], origin);
          const importedCustomer = collected[0];
          if (importedCustomer) {
            existingLeadIds.add(lead.id);
            summary.autoImported++;
            // 将补全到的采购决策人落库到客户联系人表，并关联到邮件渠道
            let contactId: string | null =
              importedCustomer.contacts.find((c) => c.email?.toLowerCase() === bestEmail!.toLowerCase())?.id ?? null;
            if (!contactId) {
              await repo
                .createCustomerIntake(
                  p,
                  companyId,
                  [
                    {
                      legalName: importedCustomer.legalName,
                      countryCode: importedCustomer.countryCode,
                      ...(importedCustomer.domain ? { domain: importedCustomer.domain } : {}),
                      contact: bestName,
                      role: bestRole,
                      email: bestEmail,
                      source: bestSource,
                    },
                  ],
                  false,
                )
                .catch(() => undefined);
              const reloaded = await repo.getCustomer(p, importedCustomer.id);
              contactId = reloaded?.contacts.find((c) => c.email?.toLowerCase() === bestEmail!.toLowerCase())?.id ?? null;
            }
            await repo.createCustomerChannel(p, {
              companyId,
              customerId: importedCustomer.id,
              contactId,
              type: 'EMAIL',
              scope: contactId && !isRoleEmail ? 'CONTACT' : 'COMPANY',
              address: bestEmail,
              displayName: bestRole ? `${bestName}（${bestRole}）` : bestName,
              verificationStatus: verifiedEmail
                ? 'VERIFIED'
                : verifiedLeadContact?.verificationStatus === 'OPERATOR_CONFIRMED'
                  ? 'OPERATOR_CONFIRMED'
                  : 'UNVERIFIED',
              sourceUrl: bestSourceUrl,
            });
            const tasks = await repo.listCustomerTasks(p, importedCustomer.id);
            // 仅按每项任务的独立证据推进。允许角色邮箱不等于找到了具名决策人。
            const completed = new Set<string>();
            if (verifiedEmail && identityStatus === 'SOURCE_CHECKED') {
              for (const task of tasks) {
                if (task.status !== 'TODO') continue;
                if (
                  task.type === 'CHANNEL_VERIFY' ||
                  task.type === 'COMPANY_REVIEW' ||
                  (task.type === 'CONTACT_ENRICH' && (contactId || (isRoleEmail && policy.allowRoleEmailFallback)))
                ) {
                  if (await repo.decideCustomerTask(p, task.id, 'DONE')) completed.add(task.id);
                }
              }
            }
            const nextTags = isRoleEmail ? [...new Set([...(importedCustomer.tags ?? []), '角色邮箱'])] : importedCustomer.tags;
            await repo.updateCustomer(p, importedCustomer.id, {
              ...(verifiedEmail && identityStatus === 'SOURCE_CHECKED' && !tasks.some((t) => t.status === 'TODO' && !completed.has(t.id))
                ? { status: 'READY_FOR_OUTREACH' }
                : {}),
              tags: nextTags,
            });
            scheduleBuyerBriefsAutoCompile(
              { repository: repo, ...(deps.compactionProvider ? { chatProvider: deps.compactionProvider } : {}) },
              p,
              companyId,
              [importedCustomer.id],
            );
            scheduleBuyerIntelligenceRefresh(
              {
                repository: repo,
                env: deps.env,
                ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
                ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
                ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
                ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
                ...(deps.enrichmentClient ? { enrichmentClient: deps.enrichmentClient } : {}),
                ...(deps.announce ? { announce: deps.announce } : {}),
              },
              p,
              companyId,
              [importedCustomer.id],
            );
            await repo.appendAudit(p, {
              action: 'AUTOPILOT_AUTO_IMPORTED_CUSTOMER',
              entityType: 'customer',
              entityId: importedCustomer.id,
              after: { leadId: lead.id, email: bestEmail, contactName: bestName, contactRole: bestRole, isRoleEmail, verifiedEmail },
            });
          }
        }
      }
    }

    if (missingEnricherHit) {
      summary.notes.push('未配置商业找人密钥（Apollo/Hunter），本轮仅自动入池已有核验邮箱的买家；可在客户档案手动补录联系人邮箱。');
    }

    // ========== 阶段 2.1：打通全新 AI 需求勘探池（PROSPECT_POOL / DISCOVERY_FRONTIER）与全球目标市场组合 ==========
    if (enrichUsed < researchLimit) {
      const [frontiers, marketPortfolio] = await Promise.all([
        listCompanyDiscoveryFrontiers(repo, p, companyId).catch(() => []),
        getGlobalMarketPortfolio(repo, p, companyId).catch(() => null),
      ]);
      const blockedCountries = new Set(
        (marketPortfolio?.entries ?? [])
          .filter((e) => e.status === 'EXCLUDED' || e.status === 'PAUSED')
          .map((e) => e.countryCode.toUpperCase()),
      );
      const priorityRankByCode = new Map<string, number>();
      for (const e of marketPortfolio?.entries ?? []) {
        if (e.status === 'ACTIVE') {
          priorityRankByCode.set(e.countryCode.toUpperCase(), e.priority === 'HIGH' ? 3 : e.priority === 'MEDIUM' ? 2 : 1);
        }
      }
      const eligibleFrontiers = frontiers
        .filter((f) => !blockedCountries.has(f.countryCode.toUpperCase()) && priorityRankByCode.has(f.countryCode.toUpperCase()))
        .sort(
          (a, b) => (priorityRankByCode.get(b.countryCode.toUpperCase()) ?? 0) - (priorityRankByCode.get(a.countryCode.toUpperCase()) ?? 0),
        );
      const frontierDepsForAuto = {
        repository: repo,
        env: deps.env,
        ...(deps.compactionProvider ? { chatProvider: deps.compactionProvider } : {}),
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
        ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
        ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
        ...(deps.deepseekWebTools ? { deepseekWebTools: deps.deepseekWebTools } : {}),
        ...(deps.enrichmentClient ? { enrichmentClient: deps.enrichmentClient } : {}),
        ...(deps.announce ? { announce: deps.announce } : {}),
      };
      let frontierPendingCount = 0;
      const parallelLimit = Math.max(4, Math.min(12, marketPortfolio?.maxParallelCountries ?? 6));
      for (const fr of eligibleFrontiers.slice(0, parallelLimit)) {
        const poolRows = await repo.listWorkspaceRecords(p, companyId, PROSPECT_POOL_KIND, fr.frontierKey).catch(() => []);
        const poolItems =
          (poolRows.find((r) => r.recordKey === fr.frontierKey)?.data?.['items'] as Array<{
            id: string;
            legalName?: string;
            status: string;
            matchScore: number;
            aiVerdict?: string;
            aiQualificationStage?: string;
            domain?: string;
            discoveredEmails?: string[];
          }>) ?? [];
        const candidates = poolItems
          .filter(
            (item) =>
              (item.status === 'NEW' || (item.status === 'ENRICHED' && Boolean(item.discoveredEmails?.length))) &&
              item.matchScore >= 65 &&
              (item.aiQualificationStage === 'SNIPPET_AI' || item.aiQualificationStage === 'WEBSITE_DEEP_AI') &&
              item.aiVerdict !== 'COMPETITOR' &&
              item.aiVerdict !== 'UPSTREAM_SUPPLIER' &&
              item.aiVerdict !== 'IRRELEVANT' &&
              Boolean(item.domain || item.discoveredEmails?.length),
          )
          .filter((item) => {
            const q = assessIntakeQuality({ legalName: item.legalName ?? '', domain: item.domain });
            if (!q.ok) qualitySkipped.push(item.legalName ?? item.id);
            return q.ok;
          })
          .sort((a, b) => b.matchScore - a.matchScore);
        if (enrichUsed >= researchLimit) {
          frontierPendingCount += candidates.length;
          continue;
        }
        for (let idx = 0; idx < candidates.length; idx++) {
          if (enrichUsed >= researchLimit) {
            frontierPendingCount += candidates.length - idx;
            break;
          }
          let current = candidates[idx]!;
          if (!current.discoveredEmails?.length) {
            if (!allowFreeWebProbe) {
              frontierPendingCount++;
              continue;
            }
            enrichUsed++;
            try {
              const enr = await enrichFrontierPoolProspect(frontierDepsForAuto, p, companyId, fr.frontierKey, current.id);
              current = enr.prospect;
              if (current.discoveredEmails?.length) summary.autoEnriched++;
            } catch {
              continue;
            }
          }
          if (current.discoveredEmails?.length) {
            const firstEmail = current.discoveredEmails[0]!;
            if (!policy.allowRoleEmailFallback && ROLE_EMAIL_RE.test(firstEmail)) continue;
            try {
              const promoted = await promoteFrontierPoolProspect(frontierDepsForAuto, p, companyId, fr.frontierKey, current.id, {
                batchId: `autopilot-cycle:${runId}`,
                batchLabel: `托管巡检自动入池（${today}）`,
              });
              if (promoted.action === 'CREATE') summary.autoImported++;
            } catch {
              frontierPendingCount++;
              /* 单条导入失败不阻断其他高潜买家 */
            }
          }
        }
      }
      remainingUncollectedLeads += frontierPendingCount;

      // 低水位自动补池：当待核验高潜候选 <= 2 家时，按「全球目标市场组合（优先级 + 排除名单 + 全球自动滚动拓展开关）」自动推进非重复 3D 勘探（每天最多 2 轮），并即时核验入池
      // 低水位补池本质是「自动补全+自动入池」的连续动作，必须与主入池闸同开同关——
      // 否则 enabled 闸/autoEnrichAndImport 关闭时仍能经此路径静默入池（BE-00 旁路）。
      // 批次 D（方案 6.1 按企业切换）：investigationLoopEnabled 开启且注入在位时——
      // 低水位补池改由新调查循环承担（调查员自主计划-取证-研判的完整循环），
      // 复用语义保证同目标不重复开启；旧勘探轮不再并行（无双倍成本，该企业的补池路径整体切换）。
      const useInvestigationLoop = Boolean(policy.investigationLoopEnabled && deps.startInvestigation);
      if (useInvestigationLoop && remainingUncollectedLeads <= 2 && policy.autoEnrichAndImport) {
        const autoInvKey = `${AUTO_DISCOVERY_PREFIX}investigation`;
        const prevInv = await repo.listWorkspaceRecords(p, companyId, POLICY_KIND, autoInvKey).catch(() => []);
        const prevInvData = prevInv[0]?.data ?? {};
        const invToday = String(prevInvData['date'] ?? '') === today ? Number(prevInvData['rounds'] ?? 0) : 0;
        if (invToday < 1) {
          const picked = await pickNextCountryForAutopilotExplore(repo, p, companyId, {
            ...(deps.compactionProvider ? { chatProvider: deps.compactionProvider } : {}),
          }).catch(() => null);
          if (picked) {
            const matchedFr = eligibleFrontiers.find((f) => f.countryCode.toUpperCase() === picked.countryCode.toUpperCase());
            const launched = await deps.startInvestigation!(p, {
              companyId,
              goal: `${picked.countryCode}市场自主调查：寻找${matchedFr?.productName ?? '主营产品'}的真实买方与渠道`,
              countryCode: picked.countryCode,
              ...(matchedFr?.productName ? { productName: matchedFr.productName } : {}),
            }).catch(() => null);
            if (launched) {
              await repo
                .updateWorkspaceRecord(p, companyId, POLICY_KIND, autoInvKey, { date: today, rounds: invToday + 1 })
                .catch(() => undefined);
              summary.notes.push(
                launched.reused
                  ? `低水位补池：接入进行中的${picked.countryCode}调查循环（线程 ${launched.threadId.slice(0, 8)}）`
                  : `低水位补池：已启动${picked.countryCode}新调查循环（线程 ${launched.threadId.slice(0, 8)}，进度见对话）`,
              );
            }
          }
        }
      }
      if (
        !useInvestigationLoop &&
        remainingUncollectedLeads <= 2 &&
        policy.autoEnrichAndImport &&
        allowFreeWebProbe &&
        (deps.deepseekWebTools || deps.fetchFn)
      ) {
        const autoFrontierKey = `${AUTO_DISCOVERY_PREFIX}frontier`;
        const prevAuto = await repo.listWorkspaceRecords(p, companyId, POLICY_KIND, autoFrontierKey).catch(() => []);
        const prevData = prevAuto[0]?.data ?? {};
        const roundsToday = String(prevData['date'] ?? '') === today ? Number(prevData['rounds'] ?? 1) : 0;
        if (roundsToday < 2) {
          const picked = await pickNextCountryForAutopilotExplore(repo, p, companyId, {
            ...(deps.compactionProvider ? { chatProvider: deps.compactionProvider } : {}),
          }).catch(() => null);
          const matchedFr = picked
            ? eligibleFrontiers.find((f) => f.countryCode.toUpperCase() === picked.countryCode.toUpperCase())
            : undefined;
          if (picked) {
            try {
              const exp = await runMarketFrontierExploreRound(
                frontierDepsForAuto,
                p,
                companyId,
                {
                  countryCode: picked.countryCode,
                  ...(matchedFr?.productName ? { productName: matchedFr.productName } : {}),
                  sliceCount: 1,
                },
                { ...(control?.shouldAbort ? { shouldAbort: control.shouldAbort } : {}) },
              );
              // 当轮新发现的高潜候选立即做最多 2 家邮箱补齐与入池，避免拖到下一轮巡检才可写信
              let immediateImported = 0;
              const freshCandidates = exp.newProspects
                .filter(
                  (item) =>
                    item.matchScore >= 65 &&
                    (item.aiQualificationStage === 'SNIPPET_AI' || item.aiQualificationStage === 'WEBSITE_DEEP_AI') &&
                    item.aiVerdict !== 'COMPETITOR' &&
                    item.aiVerdict !== 'UPSTREAM_SUPPLIER' &&
                    item.aiVerdict !== 'IRRELEVANT' &&
                    Boolean(item.domain || item.discoveredEmails?.length),
                )
                .filter((item) => {
                  const q = assessIntakeQuality({ legalName: item.legalName, domain: item.domain });
                  if (!q.ok) qualitySkipped.push(item.legalName);
                  return q.ok;
                })
                .sort((a, b) => b.matchScore - a.matchScore)
                .slice(0, 2);
              for (const fresh of freshCandidates) {
                if (enrichUsed >= researchLimit) break;
                let current = fresh;
                if (!current.discoveredEmails?.length) {
                  enrichUsed++;
                  try {
                    const enr = await enrichFrontierPoolProspect(frontierDepsForAuto, p, companyId, exp.frontier.frontierKey, current.id);
                    current = enr.prospect;
                    if (current.discoveredEmails?.length) summary.autoEnriched++;
                  } catch {
                    continue;
                  }
                }
                if (current.discoveredEmails?.length) {
                  const firstEmail = current.discoveredEmails[0]!;
                  if (!policy.allowRoleEmailFallback && ROLE_EMAIL_RE.test(firstEmail)) continue;
                  try {
                    const promoted = await promoteFrontierPoolProspect(
                      frontierDepsForAuto,
                      p,
                      companyId,
                      exp.frontier.frontierKey,
                      current.id,
                      { batchId: `autopilot-cycle:${runId}`, batchLabel: `托管巡检自动入池（${today}）` },
                    );
                    if (promoted.action === 'CREATE') {
                      summary.autoImported++;
                      immediateImported++;
                    }
                  } catch {
                    /* 单条导入失败不阻断其他高潜买家 */
                  }
                }
              }
              await repo.updateWorkspaceRecord(p, companyId, POLICY_KIND, autoFrontierKey, {
                date: today,
                rounds: roundsToday + 1,
                countryCode: picked.countryCode,
                autoExpanded: picked.autoExpanded,
                newCount: exp.newProspects.length,
                immediateImported,
              });
              if (exp.newProspects.length > 0 || picked.autoExpanded) {
                const importSuffix = immediateImported > 0 ? `，并已即时验真入池 ${immediateImported} 家` : '';
                summary.notes.push(
                  picked.autoExpanded
                    ? `低水位自动补池：全球滚动拓展切入新市场 ${exp.frontier.countryNameZh} 并完成首轮勘探，新增 ${exp.newProspects.length} 家高潜候选${importSuffix}。`
                    : `低水位自动补池：已按目标市场清单自动推进 ${exp.frontier.countryNameZh} 非重复勘探（今日第 ${roundsToday + 1}/2 轮），新增 ${exp.newProspects.length} 家高潜候选${importSuffix}。`,
                );
              }
            } catch {
              /* 探索异常不阻断后续发信 */
            }
          }
        }
      }
    }

    // 已选定目标国家但尚无待挑候选时，自动触发一轮新买家发现任务（每个目标市场每日最多自动触发一次）
    if (deps.startBuyerDiscovery) {
      const state = coverage;
      const activeTargets = state.targets.filter(
        (t) =>
          t.data['state'] === 'ACTIVE' &&
          state.progress.markets.some((m) => m.reportId === t.data['reportId'] && m.active.includes(String(t.data['countryCode'] ?? ''))),
      );
      // 按全球市场 AI 作业打法（MARKET_AI_PLAYBOOK）的 priorityWeight 降序安排自动找买家优先级
      const pbRes = await listMarketAiPlaybooks(repo, p, companyId).catch(() => ({ playbooks: [], activeTargets: [] }));
      const weightByKey = new Map(pbRes.playbooks.map((pb) => [pb.playbookKey, pb.priorityWeight]));
      activeTargets.sort((a, b) => {
        const wa = weightByKey.get(marketPlaybookKey(String(a.data['product'] ?? ''), String(a.data['countryCode'] ?? ''))) ?? 50;
        const wb = weightByKey.get(marketPlaybookKey(String(b.data['product'] ?? ''), String(b.data['countryCode'] ?? ''))) ?? 50;
        return wb - wa;
      });
      const autoDiscRows = await repo.listWorkspaceRecords(p, companyId, POLICY_KIND, AUTO_DISCOVERY_PREFIX);
      const triggeredToday = new Map(
        autoDiscRows.map((r) => [r.recordKey.slice(AUTO_DISCOVERY_PREFIX.length), String(r.data['date'] ?? '')]),
      );
      let startedTargets = 0;
      for (const target of activeTargets) {
        if (startedTargets >= 2) break;
        if (triggeredToday.get(target.id) === today) continue;
        const recentJob = allCompletedJobs.find(
          (j) =>
            j.marketAnalysisId === target.data['reportId'] &&
            (!Array.isArray(j.criteria['countries']) ||
              !j.criteria['countries'].length ||
              j.criteria['countries'].includes(target.data['countryCode'])) &&
            Date.now() - Date.parse(j.createdAt) < 86_400_000,
        );
        if (recentJob) continue;
        try {
          const started = await deps.startBuyerDiscovery(p, { companyId, targetId: target.id });
          if (started) {
            startedTargets++;
            await repo.updateWorkspaceRecord(p, companyId, POLICY_KIND, `${AUTO_DISCOVERY_PREFIX}${target.id}`, {
              date: today,
              triggeredAt: nowIso,
              countryCode: target.data['countryCode'],
            });
          }
        } catch {
          /* 自动找买家启动失败不阻断本轮收发循环 */
        }
      }
      if (startedTargets > 0) {
        summary.notes.push(`已按已选目标市场自动发起 ${startedTargets} 项新买家发现任务，完成后下一轮自动核验入池。`);
      }
    }
  }

  // ========== 阶段 2.4：潜在客户权威情报分层定时保鲜（VIP 7天 / 待开发 14天 / 休眠 30天） ==========
  // 测试环境仅当显式注入 dnsResolver 时运行自动外网探针，避免污染仅用于拦截推送 Webhook 的 mock fetchFn
  const allowExternalIntelProbe = deps.env.NODE_ENV !== 'test' || Boolean(deps.dnsResolver);
  if (policy.autoRefreshCustomerIntel && policy.dailyIntelRefreshCap > 0 && allowExternalIntelProbe) {
    const intelBatch = await refreshStaleCustomersBatch(
      {
        repository: repo,
        env: deps.env,
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
        ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
        ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
        ...(deps.enrichmentClient ? { enrichmentClient: deps.enrichmentClient } : {}),
        ...(deps.announce ? { announce: deps.announce } : {}),
      },
      p,
      companyId,
      {
        onlyStale: true,
        limit: Math.min(3, policy.dailyIntelRefreshCap),
        dailyCap: policy.dailyIntelRefreshCap,
        trigger: 'scheduled',
      },
    ).catch(() => ({ refreshed: 0, skipped: 0, highAlertCustomers: [], results: [] }));
    if (intelBatch.refreshed > 0) {
      summary.notes.push(
        `已自动刷新 ${intelBatch.refreshed} 家过期/未核验潜在客户的权威档案${intelBatch.highAlertCustomers.length ? `（重要变更/预警：${intelBatch.highAlertCustomers.slice(0, 3).join('、')}）` : ''}。`,
      );
    }
  }

  // ========== 阶段 2.5：自动补发“先前已批示通过（APPROVED）、等待绑定邮箱”的邮件队列 ==========
  let batchSentCount = 0;
  const activeTransport = await resolveMailTransport(repo, p, companyId);
  if (policy.enabled && !advisory && activeTransport !== 'NONE') {
    const maxStepsForBacklog = 1 + policy.sequenceOffsetsDays.length;
    const approvedBacklog = (await listApprovalItems(repo, p, companyId)).filter((a) => a.status === 'APPROVED');
    for (const approvedItem of approvedBacklog) {
      try {
        await paceBeforeNextSend(deps, policy, batchSentCount);
        const dispatch = await dispatchApprovalDraft(deps, p, companyId, approvedItem, policy);
        if (dispatch.sent) {
          batchSentCount++;
          const { executionError: _clearedError, ...baseApproved } = approvedItem;
          await saveItem({
            ...baseApproved,
            status: 'EXECUTED',
            decidedAt: nowIso,
            revision: approvedItem.revision + 1,
          });
          summary.autoSent++;
          if (approvedItem.sequenceStep) {
            const prevSeq = seqMap.get(approvedItem.sequenceKey ?? approvedItem.customerId);
            const isPostQuote = prevSeq?.stage === 'POST_QUOTE';
            const offsets = isPostQuote ? POST_QUOTE_OFFSETS_DAYS : policy.sequenceOffsetsDays;
            const totalSteps = isPostQuote ? 3 : maxStepsForBacklog;
            const offsetDays = offsets[approvedItem.sequenceStep - 1] ?? null;
            const nextAt = offsetDays ? new Date(now.getTime() + offsetDays * 86_400_000).toISOString() : undefined;
            const nextSeq: OutreachSequenceRecord = {
              customerId: approvedItem.customerId,
              customerName: approvedItem.customerName,
              countryCode: approvedItem.countryCode,
              channelId: approvedItem.channelId,
              status: approvedItem.sequenceStep >= totalSteps ? 'COMPLETED' : 'ACTIVE',
              ...(isPostQuote
                ? {
                    sequenceKey: prevSeq?.sequenceKey,
                    opportunityId: prevSeq?.opportunityId,
                    projectLabel: prevSeq?.projectLabel,
                    stage: 'POST_QUOTE' as const,
                    ...(prevSeq?.quoteVersionId ? { quoteVersionId: prevSeq.quoteVersionId } : {}),
                  }
                : {}),
              currentStep: approvedItem.sequenceStep,
              maxSteps: totalSteps,
              lastSentAt: nowIso,
              ...(nextAt && approvedItem.sequenceStep < totalSteps ? { nextStepAt: nextAt } : {}),
              updatedAt: nowIso,
              revision: (prevSeq?.revision ?? 0) + 1,
            };
            await saveSequence(repo, p, companyId, nextSeq);
            seqMap.set(approvedItem.sequenceKey ?? approvedItem.customerId, nextSeq);
            summary.sequencesAdvanced++;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const transient =
          err instanceof AppError && (err.statusCode === 429 || err.code === 'DAILY_SEND_CAP_REACHED' || err.statusCode >= 500);
        await saveItem({
          ...approvedItem,
          status: transient ? 'APPROVED' : 'FAILED',
          executionError: msg,
          revision: approvedItem.revision + 1,
        });
        if (err instanceof AppError && (err.code === 'DAILY_SEND_CAP_REACHED' || err.code === 'MAIL_CIRCUIT_OPEN')) {
          summary.notes.push(msg);
          break;
        }
      }
    }
  }

  // ========== 阶段 3：多步自动开发序列推进（OUTREACH_SEQUENCE） ==========
  {
    const early = abortIfCancelled();
    if (early) return early;
  }
  if (policy.autoFollowUpSequence && profile && publicClaimsAll.length > 0) {
    const sales = await salesContext(repo, p, companyId);
    const freshCustomers = await repo.listCustomers(p, companyId);
    const zone = await businessZone(repo, p, companyId);
    const holds = await followUpPriorities(repo, p, companyId, today, {
      customers: freshCustomers,
      sales,
      sequences: await listSequences(repo, p, companyId),
    });
    const sentToday = new Set(
      existingApprovals0
        .filter((a) => a.status === 'EXECUTED' && a.decidedAt && businessDate(new Date(a.decidedAt), zone) === today)
        .map((a) => a.customerId),
    );

    const freshConvs = await repo.listConversations(p, companyId);
    const convByCustomer = new Map(freshConvs.map((c) => [c.customerId, c]));
    const openDrafts = await repo.openDrafts(p, companyId);
    const openDraftCustomers = new Set<string>();
    const owned = new Set((await listApprovalItems(repo, p, companyId)).map((a) => a.draftId));
    for (const d of openDrafts) {
      if (!advisory && d.status === 'DRAFT' && !owned.has(d.id)) {
        const original = d.kind === 'outreach' ? await repo.getOutreachDraft(p, d.id) : await repo.getReplyDraft(p, d.id);
        if (original?.origin === 'AUTO') {
          // Retain the prior text as a superseded version. Never release an orphan.
          if (d.kind === 'outreach') await repo.transitionOutreachDraft(p, d.id, 'DRAFT', 'SUPERSEDED');
          else await repo.transitionReplyDraft(p, d.id, 'DRAFT', 'SUPERSEDED');
          summary.notes.push('已归档未关联批示的历史自动草稿，按最新资料重新评估。');
          continue;
        }
      }
      openDraftCustomers.add(d.customerId);
    }
    const maxSteps = 1 + policy.sequenceOffsetsDays.length;

    let stepBudget = 10;
    for (const customer of freshCustomers) {
      if (stepBudget <= 0) break;
      if (
        isExerciseCustomer(customer) ||
        blocked.has(customer.id) ||
        customer.status === 'DISQUALIFIED' ||
        customer.status === 'VERIFYING'
      ) {
        continue;
      }
      if (pendingApprovalByCustomer.has(customer.id) || openDraftCustomers.has(customer.id)) continue;

      const conv = convByCustomer.get(customer.id);
      if (conv?.state === 'NEEDS_REPLY' || (conv?.followUpAt && Date.parse(conv.followUpAt) > now.getTime())) continue;
      if (customer.status === 'NURTURING' && customer.nextActionAt && Date.parse(customer.nextActionAt) > now.getTime()) continue;

      if (advisory) {
        if (['ACTIVE', 'READY_FOR_OUTREACH'].includes(customer.status)) l0Suppressed++;
        continue;
      }
      const channels = await repo.listCustomerChannels(p, customer.id);
      const customerSequences = [...seqMap.values()].filter((s) => s.customerId === customer.id);
      const due = customerSequences.filter((s) => sequenceDue(s, now)).sort((a, b) => a.nextStepAt!.localeCompare(b.nextStepAt!));
      const existingSeq =
        due.find((seq) => !['HOLD', 'NURTURE'].includes(sequenceDecision(sales, customer, seq).route)) ?? due[0] ?? customerSequences[0];
      if (existingSeq && holds.has(customer.id)) {
        summary.notes.push(customer.legalName + ' · ' + holds.get(customer.id));
        continue;
      }
      const contactedToday = sentToday.has(customer.id);

      const decision = sequenceDecision(sales, customer, existingSeq);
      if (decision.route === 'HOLD' || decision.route === 'NURTURE') {
        if (summary.notes.length < 40) summary.notes.push(customer.legalName + ' · ' + decision.reason);
        continue;
      }
      const emailChannel = chooseSalesChannel(decision, channels, existingSeq?.channelId);
      if (!emailChannel) {
        if (summary.notes.length < 40 && channels.length) summary.notes.push(customer.legalName + ' · 请核对本次唯一收件人及渠道归属');
        continue;
      }
      const requiresReview =
        decision.route !== 'PROSPECT' || emailChannel.verificationStatus !== 'VERIFIED' || ROLE_EMAIL_RE.test(emailChannel.address);

      let nextStep = 0;
      let kind: AutopilotApprovalKind = 'OUTREACH_FIRST';

      if (!conv?.lastMessageAt && !existingSeq && ['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status)) {
        nextStep = 1;
        kind = 'OUTREACH_FIRST';
      } else if (existingSeq && sequenceDue(existingSeq, now)) {
        try {
          await checkPostQuote(repo, p, companyId, existingSeq);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          summary.notes.push(customer.legalName + ' · ' + error.message);
          continue;
        }
        nextStep = existingSeq.currentStep + 1;
        kind = 'SEQUENCE_FOLLOWUP';
      } else {
        continue;
      }

      // 全自动模式下若当前非买家当地工作日 9-17 点，顺延至下一个工作时段自动外发，不降级成人工批示
      if (
        !requiresReview &&
        autonomyAllowsAutoSend(policy, autonomyGateCtx(customer)) &&
        policy.respectBuyerWorkHours &&
        !isBuyerWorkHours(customer.countryCode, now)
      ) {
        const slot = nextBuyerWorkSlot(customer.countryCode, now);
        if (existingSeq) {
          const deferredSeq: OutreachSequenceRecord = {
            ...existingSeq,
            nextStepAt: slot,
            updatedAt: nowIso,
            revision: existingSeq.revision + 1,
          };
          await saveSequence(repo, p, companyId, deferredSeq);
          seqMap.set(existingSeq.sequenceKey ?? customer.id, deferredSeq);
        }
        summary.notes.push(`${customer.legalName}：当前非买家当地工作时段，已顺延至 ${slot.slice(0, 16).replace('T', ' ')} UTC 自动发出`);
        continue;
      }

      const scopedClaims = claimsForCustomer(allClaims, customer, decision.product).filter((c) => !c.sensitive);
      if (!scopedClaims.length) continue;

      // 发信前及时保鲜：若客户权威情报从未核验或已超期，在起草前先快检一次，避免用旧信息或发给注销/无 MX 客户
      if (policy.autoRefreshCustomerIntel && allowExternalIntelProbe) {
        const curIntel = await getBuyerIntelligence(repo, p, companyId, customer.id).catch(() => null);
        if (!curIntel || curIntel.freshnessStatus === 'NEVER_CHECKED' || curIntel.freshnessStatus === 'STALE') {
          await refreshBuyerIntelligence(
            {
              repository: repo,
              env: deps.env,
              ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
              ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
              ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
              ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
              ...(deps.enrichmentClient ? { enrichmentClient: deps.enrichmentClient } : {}),
              ...(deps.announce ? { announce: deps.announce } : {}),
            },
            p,
            companyId,
            customer.id,
            { trigger: 'pre_send', announceChanges: true },
          ).catch(() => undefined);
        }
      }

      const seqAiCtx = await buildOutreachReplyAiContext(repo, p, companyId, customer.id, decision.product).catch(() => null);
      if (seqAiCtx?.blockAutoOutreach) {
        continue;
      }

      stepBudget--;
      const isPostQuote = existingSeq?.stage === 'POST_QUOTE';
      const seqMaxSteps = isPostQuote ? 3 : maxSteps;
      const targetLanguage = seqAiCtx?.overrideLanguage ?? inferOutreachLanguage(customer.countryCode);
      const isRoleAddress = ROLE_EMAIL_RE.test(emailChannel.address) || (customer.tags ?? []).includes('角色邮箱');
      const baseHint = isPostQuote
        ? (existingSeq?.projectLabel ? '本次仅跟进「' + existingSeq.projectLabel + '」。' : '') +
          POST_QUOTE_STEP_HINTS[Math.min(nextStep - 1, POST_QUOTE_STEP_HINTS.length - 1)]!
        : SEQUENCE_STEP_HINTS[Math.min(nextStep - 1, SEQUENCE_STEP_HINTS.length - 1)]!;
      const salesHint = salesDraftHint(decision);
      const stepHint =
        (!isPostQuote && nextStep === 1 && isRoleAddress
          ? `${baseHint}（注：收件地址为企业采购/业务通用邮箱，请礼貌请对方协助转给负责该品类采购或技术评估的同事。）`
          : baseHint) + (isPostQuote ? '' : ' ' + salesHint);

      let draftId = '';
      let draftKind: 'outreach' | 'reply' = !isPostQuote && nextStep === 1 ? 'outreach' : 'reply';
      let subject = '';
      let previewText = '';
      let chineseSummary = '';

      const richCustomerPayload = {
        id: customer.id,
        legalName: customer.legalName,
        countryCode: customer.countryCode,
        domain: customer.domain,
        buyerType: customer.buyerType,
        tags: customer.tags,
        contacts: customer.contacts.slice(0, 4),
        ...(typeof customer.profile['businessSummary'] === 'string' && customer.profile['businessSummary']
          ? { businessSummary: String(customer.profile['businessSummary']).slice(0, 320) }
          : {}),
        ...(typeof customer.profile['aiDemandReason'] === 'string' && customer.profile['aiDemandReason']
          ? { aiDemandReason: String(customer.profile['aiDemandReason']).slice(0, 240) }
          : {}),
        ...(typeof customer.profile['aiOutreachAngle'] === 'string' && customer.profile['aiOutreachAngle']
          ? { aiOutreachAngle: String(customer.profile['aiOutreachAngle']).slice(0, 220) }
          : {}),
        communicationMemory: Array.isArray(customer.profile['communicationMemory'])
          ? (customer.profile['communicationMemory'] as unknown[]).slice(-8)
          : [],
      };
      const baseSeqProfile = seqAiCtx
        ? attachAiDirectivesToProfile(businessProfile(profile, scopedClaims), seqAiCtx.directivesPayload)
        : businessProfile(profile, scopedClaims);

      if (!isPostQuote && nextStep === 1) {
        const priorDrafts = await repo.listOutreachDrafts(p, customer.id);
        const generated = await modelGateway.generateOutreachDraft({
          company: { id: company.id, legalName: company.legalName, displayName: company.displayName, industry: company.industry },
          profile: { ...baseSeqProfile, profile: { ...baseSeqProfile.profile, outreachContext: stepHint } },
          approvedClaims: scopedClaims.map((c) => ({ id: c.id, category: c.category, claimText: c.claimText, product: c.product })),
          customer: richCustomerPayload,
          channel: { id: emailChannel.id, type: 'EMAIL', address: emailChannel.address },
          targetLanguage,
        });
        const created = await repo.createOutreachDraft(p, {
          origin: 'AUTO',
          companyId,
          customerId: customer.id,
          channelId: emailChannel.id,
          channelType: 'EMAIL',
          targetLanguage,
          subject: generated.subject ?? `${company.displayName} · Cooperation Inquiry`,
          chineseText: generated.chineseText,
          localizedText: generated.localizedText,
          rationale: generated.rationale ?? [stepHint],
          warnings: generated.warnings ?? [],
          evidenceClaimIds: draftEvidenceIds(generated.evidenceClaimIds, scopedClaims),
          modelProvider: generated.provider,
          modelName: generated.model,
          modelMode: generated.mode,
          parentDraftId: latestReplaceableDraftId(priorDrafts, emailChannel.id),
        });
        draftId = created.id;
        subject = created.subject || `${company.displayName} · Introduction`;
        previewText = created.localizedText;
        chineseSummary = `序列第 1/${seqMaxSteps} 步（${isRoleAddress ? '角色邮箱破冰转介' : '首封破冰'}）｜${created.chineseText.slice(0, 120)}`;
      } else {
        const conversation = conv ?? (await repo.ensureConversation(p, companyId, customer.id));
        const messages = await repo.listConversationMessages(p, conversation.id);
        const latestMsg = messages.at(-1) ?? null;
        const existingReplies = await repo.listReplyDrafts(p, conversation.id);
        const generated = await modelGateway.generateConversationReply({
          company: { id: company.id, legalName: company.legalName, displayName: company.displayName, industry: company.industry },
          profile: baseSeqProfile,
          approvedClaims: scopedClaims.map((c) => ({ id: c.id, category: c.category, claimText: c.claimText, product: c.product })),
          customer: richCustomerPayload,
          channel: { id: emailChannel.id, type: 'EMAIL', address: emailChannel.address },
          targetLanguage,
          messages: [
            ...messages
              .filter(
                (m) =>
                  m.channelId === emailChannel.id &&
                  (!isPostQuote ||
                    customerSequences.filter((s) => s.stage === 'POST_QUOTE').length < 2 ||
                    (existingSeq?.projectLabel && productMention(m.originalText, existingSeq.projectLabel))),
              )
              .slice(-6)
              .map((m) => ({
                id: m.id,
                direction: m.direction,
                channelType: m.channelType,
                originalText: m.originalText,
                chineseText: m.chineseText,
                occurredAt: m.occurredAt,
              })),
            {
              direction: 'OUTBOUND',
              originalText: `[${isPostQuote ? 'Post-Quote Follow-up' : 'Follow-up Stage'} ${nextStep}/${seqMaxSteps}] ${stepHint}`,
              chineseText: stepHint,
              occurredAt: nowIso,
            },
          ],
        });
        const evidenceIds = draftEvidenceIds(generated.evidenceClaimIds, scopedClaims);
        const created = await repo.createReplyDraft(p, {
          origin: 'AUTO',
          companyId,
          conversationId: conversation.id,
          customerId: customer.id,
          channelId: emailChannel.id,
          channelType: 'EMAIL',
          targetLanguage,
          subject:
            generated.subject ?? (isPostQuote ? `Re: Quotation Follow-up · ${company.displayName}` : `Follow up · ${company.displayName}`),
          chineseText: generated.chineseText,
          localizedText: generated.localizedText,
          rationale: [stepHint, ...(generated.rationale ?? [])],
          communicationSummary: isPostQuote
            ? `正式报价后第 ${nextStep}/${seqMaxSteps} 次温和跟进`
            : `多步开发序列第 ${nextStep}/${seqMaxSteps} 步自动跟进`,
          missingInformation: [],
          recommendedNextAction: stepHint,
          warnings: generated.warnings ?? [],
          // 诚实纪律：模型未引用即无依据——绝不补挂第一条无关 claim 冒充「依据」糊弄复核人
          evidenceClaimIds: evidenceIds,
          basisMessageId: latestMsg?.id ?? null,
          modelProvider: generated.provider,
          modelName: generated.model,
          modelMode: generated.mode,
          parentDraftId: latestReplaceableReplyDraftId(existingReplies, emailChannel.id),
        });
        draftId = created.id;
        draftKind = 'reply';
        subject = created.subject || `Follow up · ${company.displayName}`;
        previewText = created.localizedText;
        chineseSummary = `${isPostQuote ? `报价跟进第 ${nextStep}/${seqMaxSteps} 步` : `序列第 ${nextStep}/${seqMaxSteps} 步`}｜${created.chineseText.slice(0, 120)}`;
      }

      const itemId = createHash('sha256').update(`seq:${draftId}`).digest('hex').slice(0, 32);
      const approvalItem: AutopilotApprovalItem = {
        id: itemId,
        companyId,
        kind,
        salesBasis: salesBasis(sales, customer, decision, emailChannel),
        ...(existingSeq ? { sequenceRevision: existingSeq.revision, sequenceKey: existingSeq.sequenceKey } : {}),
        riskTier: requiresReview || seqAiCtx?.forceApprovalMode ? 'L3_REDLINE' : 'L2_BATCH',
        status: 'PENDING',
        customerId: customer.id,
        customerName: customer.legalName,
        countryCode: customer.countryCode,
        channelId: emailChannel.id,
        toEmail: emailChannel.address,
        draftId,
        draftKind,
        subject,
        previewText,
        chineseSummary,
        sequenceStep: nextStep,
        createdAt: nowIso,
        revision: 1,
      };

      const offsets = isPostQuote ? POST_QUOTE_OFFSETS_DAYS : policy.sequenceOffsetsDays;
      const offsetDays = offsets[nextStep - 1] ?? null;
      const nextAt = offsetDays ? new Date(now.getTime() + offsetDays * 86_400_000).toISOString() : undefined;

      if (requiresReview) approvalItem.chineseSummary = '[' + decision.reason + ' · 请复核收件人和资料] ' + approvalItem.chineseSummary;
      // BE-06 放行门槛：首发冷 outreach 自动放行须勘探匹配分 ≥ 84（文档定值）；
      // 跟进序列与询盘回复不在此闸——客户关系已建立，重复套用勘探期评分反而会误拦在途跟进。
      const gateCtx = autonomyGateCtx(customer);
      const firstTouchScoreBlocked =
        kind === 'OUTREACH_FIRST' && (!gateCtx.aiReviewed || gateCtx.matchScore === null || gateCtx.matchScore < AUTO_RELEASE_MATCH_SCORE);
      const canAutoSend =
        !contactedToday &&
        !requiresReview &&
        !!seqAiCtx &&
        !firstTouchScoreBlocked &&
        autonomyAllowsAutoSend(policy, gateCtx) &&
        !seqAiCtx?.forceApprovalMode &&
        (!policy.respectBuyerWorkHours || isBuyerWorkHours(customer.countryCode, now));
      if (seqAiCtx?.forceApprovalMode && seqAiCtx.forceApprovalReason) {
        approvalItem.riskTier = 'L3_REDLINE';
        approvalItem.chineseSummary = `[合规/VIP 护栏拦截：${seqAiCtx.forceApprovalReason}] ${approvalItem.chineseSummary}`;
      }

      if (canAutoSend) {
        try {
          await paceBeforeNextSend(deps, policy, batchSentCount);
          const res = await dispatchApprovalDraft(deps, p, companyId, approvalItem, policy, true);
          if (res.sent) {
            batchSentCount++;
            approvalItem.status = 'EXECUTED';
            approvalItem.decidedAt = nowIso;
            approvalItem.decidedBy = 'AUTOPILOT_L1';
            await saveItem(approvalItem);
            await saveSequence(repo, p, companyId, {
              customerId: customer.id,
              customerName: customer.legalName,
              countryCode: customer.countryCode,
              channelId: emailChannel.id,
              status: nextStep >= seqMaxSteps ? 'COMPLETED' : 'ACTIVE',
              ...(isPostQuote
                ? {
                    sequenceKey: existingSeq?.sequenceKey,
                    opportunityId: existingSeq?.opportunityId,
                    projectLabel: existingSeq?.projectLabel,
                    stage: 'POST_QUOTE' as const,
                    ...(existingSeq?.quoteVersionId ? { quoteVersionId: existingSeq.quoteVersionId } : {}),
                  }
                : {}),
              currentStep: nextStep,
              maxSteps: seqMaxSteps,
              lastSentAt: nowIso,
              ...(nextAt && nextStep < seqMaxSteps ? { nextStepAt: nextAt } : {}),
              updatedAt: nowIso,
              revision: (existingSeq?.revision ?? 0) + 1,
            });
            summary.autoSent++;
            summary.sequencesAdvanced++;
            continue;
          }
        } catch (err) {
          approvalItem.executionError = err instanceof Error ? err.message : String(err);
        }
      }

      await saveItem(approvalItem);
      pendingApprovalByCustomer.add(customer.id);
      summary.queuedForApproval++;
      summary.sequencesAdvanced++;
    }
  }

  if (qualitySkipped.length > 0) {
    summary.notes.push(
      `入池质量闸拦截 ${qualitySkipped.length} 家 AI 提取噪声（域名字符串/品类描述短语），未予入池：${qualitySkipped.slice(0, 5).join('、')}${qualitySkipped.length > 5 ? ' 等' : ''}。`,
    );
  }
  if (l0Suppressed > 0) {
    summary.notes.push(
      `只提建议（L0）模式：本轮巡检分析中识别出 ${l0Suppressed} 项可执行建议，已按级别约束不落草稿与审批项。如需 AI 产出草稿供批示，请将自治程度调整为「我批了才发（L1）」。`,
    );
  }

  await mergeDailyStats(repo, p, companyId, today, summary);
  await repo.updateWorkspaceRecord(p, companyId, POLICY_KIND, LAST_CYCLE_KEY, summary as unknown as Record<string, unknown>);
  await repo.appendAudit(p, {
    action: 'AUTOPILOT_CYCLE_COMPLETED',
    entityType: 'company',
    entityId: companyId,
    after: {
      syncedInbound: summary.syncedInbound,
      autoImported: summary.autoImported,
      sequencesAdvanced: summary.sequencesAdvanced,
      autoSent: summary.autoSent,
      queuedForApproval: summary.queuedForApproval,
    },
  });

  // 静默优先的主动回传主对话（OpenClaw Announce）：无事不打扰，有新待批示包或熔断异常才汇报。
  if (deps.announce) {
    const allPending = (await listApprovalItems(repo, p, companyId)).filter((a) => a.status === 'PENDING');
    const pendingBatch = allPending.filter((a) => a.riskTier === 'L2_BATCH');
    if (summary.queuedForApproval > 0 && pendingBatch.length > 0) {
      await announceToMainThread(deps.announce, p, companyId, {
        dedupeKey: `batch:${today}:${pendingBatch.length}`,
        category: 'approval_batch',
        title: `今日托管已备好 ${pendingBatch.length} 封待拍板邮件`,
        summary: `本轮自动同步来信 ${summary.syncedInbound} 封、推进跟进 ${summary.sequencesAdvanced} 条，当前共 ${pendingBatch.length} 封常规开发信/跟进待你一键放行。`,
        actionPrompt: '帮我查看并一键放行今日批示包里的常规邮件',
        link: `/inbox?company=${companyId}`,
      });
    }
    const circuitNote = summary.notes.find((n) => n.includes('熔断'));
    if (circuitNote || policy.circuitOpen) {
      await announceToMainThread(deps.announce, p, companyId, {
        dedupeKey: `circuit:${today}`,
        category: 'circuit_breaker',
        title: '自动托管已触发发信熔断保护',
        summary: circuitNote || policy.circuitReason || '检测到发信退信率超过安全阈值，已自动暂停外发，请检查邮箱健康与退信原因后再恢复。',
        actionPrompt: '帮我检查当前自动托管状态和邮箱熔断原因',
        link: `/settings?company=${companyId}&tab=mail`,
      });
    }
  }

  return summary;
}

/* ---------- 批示包单条或批量一键放行（decideAutopilotApprovals） ---------- */

export async function decideAutopilotApprovals(
  deps: AutopilotDeps,
  p: Principal,
  companyId: string,
  input: { ids: string[]; decision: 'APPROVE' | 'REJECT'; reason?: string },
): Promise<{
  processed: number;
  executed: number;
  approved: number;
  rejected: number;
  learnedCount: number;
  manualCopyCount: number;
  failed: Array<{ id: string; customerName: string; error: string }>;
}> {
  const { repository: repo } = deps;
  const policy = await getAutopilotPolicy(repo, p, companyId);
  const all = await listApprovalItems(repo, p, companyId);
  const seqs = await listSequences(repo, p, companyId);
  const seqMap = new Map(seqs.map((s) => [s.sequenceKey ?? s.customerId, s]));
  const byId = new Map(all.map((item) => [item.id, item]));
  if (input.decision === 'APPROVE' && new Set(input.ids).size > 1 && input.ids.some((id) => byId.get(id)?.riskTier === 'L3_REDLINE'))
    throw new AppError(409, 'INDIVIDUAL_APPROVAL_REQUIRED', '询价或待核实邮件需要逐封审核，不能批量放行');
  const nowIso = new Date().toISOString();
  const maxSteps = 1 + policy.sequenceOffsetsDays.length;

  let processed = 0;
  let executed = 0;
  let approved = 0;
  let rejected = 0;
  let learnedCount = 0;
  let manualCopyCount = 0;
  const failed: Array<{ id: string; customerName: string; error: string }> = [];

  for (const id of [...new Set(input.ids)]) {
    // 对话/批量路径裸草稿（批示包 conv-draft-* 合成项）：执行模式为人工复制外发，
    // 故批准语义=内容批复核可（DRAFT→REVIEWED，草稿脱离待审面、在沟通中心待复制执行），
    // 驳回语义=作废（→SUPERSEDED）。刻意不持久化为 APPROVED 审批项——APPROVED 会被托管巡检
    // 自动补发，与人工复制路径构成双重发送；无人值守发送的机器闸（销售路由/渠道核验）留给
    // 正规审批队列，人工发起草稿的约束与沟通中心编辑器同口径（停联/排除即拒绝）。
    if (id.startsWith('conv-draft-')) {
      const draftId = id.slice('conv-draft-'.length);
      const outreachDraft = await repo.getOutreachDraft(p, draftId).catch(() => null);
      const replyDraft = outreachDraft ? null : await repo.getReplyDraft(p, draftId).catch(() => null);
      const naked = outreachDraft ?? replyDraft;
      if (!naked || naked.companyId !== companyId || naked.status !== 'DRAFT') continue;
      const draftKind = outreachDraft ? 'outreach' : 'reply';
      const customer = await repo.getCustomer(p, naked.customerId).catch(() => null);
      if (!customer) continue;
      processed++;
      // 单项错误边界：库抖动等意外按该项失败如实呈报，不得炸沉整批决策
      try {
        const transition = (target: 'REVIEWED' | 'SUPERSEDED', note: string) =>
          draftKind === 'outreach'
            ? repo.transitionOutreachDraft(p, draftId, 'DRAFT', target, { executionNote: note })
            : repo.transitionReplyDraft(p, draftId, 'DRAFT', target, { executionNote: note });

        if (input.decision === 'REJECT') {
          const note = input.reason ? `批示驳回：${input.reason}` : '批示驳回';
          const moved = await transition('SUPERSEDED', note)
            .then(() => true)
            .catch(() => false);
          if (!moved) {
            processed--;
            continue;
          }
          if (input.reason?.trim()) {
            const synthesized: AutopilotApprovalItem = {
              id,
              companyId,
              kind: draftKind === 'outreach' ? 'OUTREACH_FIRST' : 'ROUTINE_REPLY',
              riskTier: 'L2_BATCH',
              status: 'REJECTED',
              customerId: naked.customerId,
              customerName: customer.legalName,
              countryCode: customer.countryCode ?? '',
              channelId: naked.channelId,
              toEmail: '',
              draftId,
              draftKind,
              subject: naked.subject ?? '会话草稿',
              previewText: naked.chineseText.slice(0, 120),
              chineseSummary: naked.chineseText.slice(0, 120),
              createdAt: naked.createdAt ?? nowIso,
              revision: 0,
            };
            const learned = await learnFromApprovalRejection(repo, p, companyId, synthesized, input.reason).catch(() => ({
              learnedBuyerRedline: false,
              learnedCompanyMemory: false,
            }));
            if (learned.learnedBuyerRedline || learned.learnedCompanyMemory) learnedCount++;
          }
          rejected++;
          continue;
        }

        if (customer.status === 'DISQUALIFIED') {
          failed.push({ id, customerName: customer.legalName, error: '客户已排除，请先确认是否恢复联系' });
          continue;
        }
        const blockedRule = (await contactPolicies(repo, p, companyId, naked.customerId)).blocked.get(naked.customerId);
        if (blockedRule) {
          failed.push({
            id,
            customerName: customer.legalName,
            error: (blockedRule.until ? '已暂停联系至 ' + blockedRule.until : '已停止联系') + '。' + blockedRule.reason,
          });
          continue;
        }
        const moved = await transition('REVIEWED', '批示包批复准发，请在全渠道沟通中心复制发送后一键登记')
          .then(() => true)
          .catch(() => false);
        if (!moved) {
          processed--;
          continue;
        }
        approved++;
        manualCopyCount++;
      } catch (err) {
        failed.push({ id, customerName: customer.legalName, error: err instanceof Error ? err.message : '处理失败' });
      }
      continue;
    }
    const item = byId.get(id);
    if (!item || item.status !== 'PENDING') continue;
    processed++;

    if (input.decision === 'REJECT') {
      // 同步作废底层触达/回复草稿（DRAFT/REVIEWED -> SUPERSEDED），避免残留开放草稿冻结客户后续流程
      const note = input.reason ? `批示驳回：${input.reason}` : '批示驳回';
      if (item.draftKind === 'outreach') {
        await repo.transitionOutreachDraft(p, item.draftId, 'DRAFT', 'SUPERSEDED', { executionNote: note }).catch(() => null);
        await repo.transitionOutreachDraft(p, item.draftId, 'REVIEWED', 'SUPERSEDED', { executionNote: note }).catch(() => null);
      } else {
        await repo.transitionReplyDraft(p, item.draftId, 'DRAFT', 'SUPERSEDED', { executionNote: note }).catch(() => null);
        await repo.transitionReplyDraft(p, item.draftId, 'REVIEWED', 'SUPERSEDED', { executionNote: note }).catch(() => null);
      }
      const next: AutopilotApprovalItem = {
        ...item,
        status: 'REJECTED',
        decidedAt: nowIso,
        decidedBy: p.userId,
        ...(input.reason ? { executionError: input.reason } : {}),
        revision: item.revision + 1,
      };
      await saveApprovalItem(repo, p, companyId, next);
      if (input.reason?.trim()) {
        const learned = await learnFromApprovalRejection(repo, p, companyId, item, input.reason).catch(() => ({
          learnedBuyerRedline: false,
          learnedCompanyMemory: false,
        }));
        if (learned.learnedBuyerRedline || learned.learnedCompanyMemory) learnedCount++;
      }
      rejected++;
      continue;
    }

    try {
      // 分次逐封确认同样遵守企业发送间隔。
      const recentSend = all.some(
        (a) => a.status === 'EXECUTED' && a.decidedAt && Date.parse(a.decidedAt) > Date.now() - policy.minSendIntervalSec * 1000,
      );
      await paceBeforeNextSend(deps, policy, executed || Number(recentSend));
      const dispatch = await dispatchApprovalDraft(deps, p, companyId, item, policy);
      const next: AutopilotApprovalItem = {
        ...item,
        status: dispatch.sent ? 'EXECUTED' : 'APPROVED',
        decidedAt: new Date().toISOString(),
        decidedBy: p.userId,
        ...(dispatch.sent ? {} : { executionError: dispatch.note }),
        revision: item.revision + 1,
      };
      await saveApprovalItem(repo, p, companyId, next);
      if (dispatch.sent) {
        executed++;
        if (item.sequenceStep) {
          const prevSeq = seqMap.get(item.sequenceKey ?? item.customerId);
          const isPostQuote = prevSeq?.stage === 'POST_QUOTE';
          const offsets = isPostQuote ? POST_QUOTE_OFFSETS_DAYS : policy.sequenceOffsetsDays;
          const totalSteps = isPostQuote ? 3 : maxSteps;
          const offsetDays = offsets[item.sequenceStep - 1] ?? null;
          const nextAt = offsetDays ? new Date(Date.now() + offsetDays * 86_400_000).toISOString() : undefined;
          await saveSequence(repo, p, companyId, {
            customerId: item.customerId,
            customerName: item.customerName,
            countryCode: item.countryCode,
            channelId: item.channelId,
            status: item.sequenceStep >= totalSteps ? 'COMPLETED' : 'ACTIVE',
            ...(isPostQuote
              ? {
                  sequenceKey: prevSeq?.sequenceKey,
                  opportunityId: prevSeq?.opportunityId,
                  projectLabel: prevSeq?.projectLabel,
                  stage: 'POST_QUOTE' as const,
                  ...(prevSeq?.quoteVersionId ? { quoteVersionId: prevSeq.quoteVersionId } : {}),
                }
              : {}),
            currentStep: item.sequenceStep,
            maxSteps: totalSteps,
            lastSentAt: nowIso,
            ...(nextAt && item.sequenceStep < totalSteps ? { nextStepAt: nextAt } : {}),
            updatedAt: nowIso,
            revision: (prevSeq?.revision ?? 0) + 1,
          });
        }
      } else {
        approved++;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isDailyCap = err instanceof AppError && (err.statusCode === 429 || err.code === 'DAILY_SEND_CAP_REACHED');
      if (isDailyCap) {
        // 触发每日发信上限时保持 APPROVED 排队状态，留待次日额度恢复后自动发送，绝不错误标记为永久 FAILED
        const queued: AutopilotApprovalItem = {
          ...item,
          status: 'APPROVED',
          decidedAt: nowIso,
          decidedBy: p.userId,
          executionError: `${msg}（已排队等待次日额度恢复后自动发出）`,
          revision: item.revision + 1,
        };
        await saveApprovalItem(repo, p, companyId, queued);
        approved++;
        continue;
      }
      const next: AutopilotApprovalItem = {
        ...item,
        status: 'FAILED',
        decidedAt: nowIso,
        decidedBy: p.userId,
        executionError: msg,
        revision: item.revision + 1,
      };
      await saveApprovalItem(repo, p, companyId, next);
      failed.push({ id: item.id, customerName: item.customerName, error: msg });
    }
  }

  await repo.appendAudit(p, {
    action: input.decision === 'APPROVE' ? 'AUTOPILOT_BATCH_APPROVED' : 'AUTOPILOT_BATCH_REJECTED',
    entityType: 'company',
    entityId: companyId,
    after: { processed, executed, approved, rejected, learnedCount, failedCount: failed.length },
  });

  return { processed, executed, approved, rejected, learnedCount, manualCopyCount, failed };
}

/* ---------- 驾驶舱聚合快照 ---------- */

export async function getAutopilotDashboard(repo: Repository, p: Principal, companyId: string): Promise<AutopilotDashboard> {
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  const [
    policy,
    smtpStored,
    senderPool,
    zoho,
    unifiedStats,
    approvals,
    sequences,
    lastCycle,
    notif,
    catalog,
    assessmentDirectives,
    autonomyReadiness,
  ] = await Promise.all([
    getAutopilotPolicy(repo, p, companyId),
    loadStoredSmtpMailbox(repo, p, companyId),
    listSmtpSenderPool(repo, p, companyId),
    repo.getEmailConnection(p, companyId).catch(() => null),
    loadUnifiedMailStats(repo, p, companyId, today),
    listApprovalItems(repo, p, companyId),
    listSequences(repo, p, companyId),
    loadLastCycle(repo, p, companyId),
    getNotificationConfig(repo, p, companyId),
    getPriceCatalog(repo, p, companyId),
    getAssessmentAiDirectives(repo, p, companyId).catch(() => null),
    evaluateFullAutoReadiness(repo, p, companyId).catch(() => undefined),
  ]);

  // FE-02④：通道在线数如实统计——仅计有真实连通状态的通道（邮箱 + 社媒账号）。
  // WhatsApp 业务号当前仅为资产登记（无真实连通状态，BE-07 路线未定），不计入以免伪造在线假象。
  const socialAccounts = await repo.listSocialAccounts(p, companyId).catch(() => []);
  const socialTotal = socialAccounts.length;
  const socialOnline = socialAccounts.filter((a) => a.status === 'ACTIVE').length;

  const smtp = toPublicSmtpMailbox(smtpStored, today);
  const enabledPool = senderPool.filter((s) => s.enabled);
  const healthyPool = enabledPool.filter((s) => !s.circuitOpen);
  const mailTransport: 'ZOHO' | 'SMTP' | 'NONE' = zoho?.status === 'CONNECTED' ? 'ZOHO' : smtp.configured && smtp.enabled ? 'SMTP' : 'NONE';
  const perMailboxCap = effectiveDailySendCap(policy, today);
  const rawEffectiveCap =
    mailTransport === 'SMTP'
      ? Math.min(
          policy.dailySendCap * Math.max(1, (smtp.circuitOpen ? 0 : 1) + healthyPool.length),
          (smtp.circuitOpen ? 0 : perMailboxCap) + healthyPool.reduce((sum, s) => sum + Math.min(s.dailyLimit, perMailboxCap), 0),
        ) || perMailboxCap
      : perMailboxCap;
  const assessmentDailyCap =
    assessmentDirectives &&
    (assessmentDirectives.assessmentVersion !== null || assessmentDirectives.userEditedFields.includes('capacityThrottle'))
      ? assessmentDirectives.capacityThrottle.recommendedDailySendCap
      : null;
  const effectiveCap = assessmentDailyCap ? Math.min(rawEffectiveCap, assessmentDailyCap) : rawEffectiveCap;
  // 统一口径：Zoho 与 SMTP（含多邮箱轮询池）均汇总今日发信量、退信率与熔断态
  const poolSentToday = enabledPool.reduce((sum, s) => sum + s.sentToday, 0);
  const poolRecentSent = enabledPool.reduce((sum, s) => sum + s.recentSentCount, 0);
  const poolRecentBounce = enabledPool.reduce((sum, s) => sum + s.recentBounceCount, 0);
  const sentToday = mailTransport === 'ZOHO' ? unifiedStats.sentToday : smtp.sentToday + poolSentToday;
  const recentSent = mailTransport === 'ZOHO' ? unifiedStats.recentSentCount : smtp.recentSentCount + poolRecentSent;
  const recentBounce = mailTransport === 'ZOHO' ? unifiedStats.recentBounceCount : smtp.recentBounceCount + poolRecentBounce;
  const bounceRatePct = recentSent > 0 ? Math.round((recentBounce / recentSent) * 1000) / 10 : 0;
  const smtpAllCircuit = smtp.circuitOpen && healthyPool.length === 0;
  const circuitOpen = Boolean((mailTransport === 'ZOHO' ? unifiedStats.circuitOpen : smtpAllCircuit) || policy.circuitOpen);
  const circuitReason = (mailTransport === 'ZOHO' ? unifiedStats.circuitReason : smtp.circuitReason) ?? policy.circuitReason ?? null;

  // 批示包中文全文富化（读取时拼接，覆盖存量条目）：老板批复前必须能读到
  // 完整中文稿，而非 120 字机械截断摘要+看不懂的外语全文——盲批等于没批。
  const mailReady =
    !circuitOpen && (mailTransport === 'ZOHO' || (mailTransport === 'SMTP' && smtp.status === 'READY' && !!smtp.lastTestedAt));
  const pendingRaw = approvals.filter((a) => a.status === 'PENDING');
  const factsById = new Map((pendingRaw.length ? await repo.listCompanyClaims(p, companyId) : []).map((f) => [f.id, f]));
  const enrichedPending = await Promise.all(
    pendingRaw.map(async (item) => {
      const draft =
        item.draftKind === 'reply'
          ? await repo.getReplyDraft(p, item.draftId).catch(() => null)
          : await repo.getOutreachDraft(p, item.draftId).catch(() => null);
      const basis = (draft?.evidenceClaimIds ?? []).map((id) => {
        const f = factsById.get(id);
        return !f || f.sensitive || f.status !== 'APPROVED' || (f.expiresOn && f.expiresOn < today)
          ? '依据失效或限内部使用，请重新拟稿'
          : (f.product ? f.product + ' · ' : '') + (f.evidenceExcerpt ?? f.claimText);
      });
      return draft?.chineseText ? { ...item, chineseFullText: draft.chineseText, basis } : item;
    }),
  );

  // 对话/批量路径裸草稿并入审批面（拍板计数漏报修复）：未经托管审批队列的 DRAFT 草稿
  // 此前在计数与列表双端泄漏——审批面是「等待你决定的事」的统一口径，凡待复核皆应可见。
  // 合成为同形 pseudo 审批项而非独立数组：前端渲染与深链（inbox 草稿上下文）天然适配零改动。
  // 覆盖判定须含全部审批行（含已拒/已执行）——已被否决的草稿不得借道合成项复活。
  const coveredDraftIds = new Set(approvals.map((item) => item.draftId));
  const naked = await repo.listCompanyPendingReviewDrafts(p, companyId).catch(() => null);
  const nakedItems: AutopilotApprovalItem[] = [];
  if (naked) {
    const customerCache = new Map<string, { legalName: string; countryCode: string }>();
    const customerOf = async (customerId: string) => {
      const cached = customerCache.get(customerId);
      if (cached) return cached;
      const customer = await repo.getCustomer(p, customerId).catch(() => null);
      const shaped = { legalName: customer?.legalName ?? '未知客户', countryCode: customer?.countryCode ?? '' };
      customerCache.set(customerId, shaped);
      return shaped;
    };
    for (const d of naked.outreach) {
      if (coveredDraftIds.has(d.id)) continue;
      const customer = await customerOf(d.customerId);
      nakedItems.push({
        id: `conv-draft-${d.id}`,
        companyId,
        kind: 'OUTREACH_FIRST',
        riskTier: 'L2_BATCH',
        status: 'PENDING',
        customerId: d.customerId,
        customerName: customer.legalName,
        countryCode: customer.countryCode,
        channelId: d.channelId,
        toEmail: '',
        draftId: d.id,
        draftKind: 'outreach',
        subject: d.subject ?? '首次触达草稿',
        previewText: d.chineseText.slice(0, 120),
        chineseSummary: d.chineseText.slice(0, 120),
        createdAt: d.createdAt,
        revision: d.version ?? 0,
      });
    }
    for (const d of naked.reply) {
      if (coveredDraftIds.has(d.id)) continue;
      const customer = await customerOf(d.customerId);
      nakedItems.push({
        id: `conv-draft-${d.id}`,
        companyId,
        kind: 'ROUTINE_REPLY',
        riskTier: 'L2_BATCH',
        status: 'PENDING',
        customerId: d.customerId,
        customerName: customer.legalName,
        countryCode: customer.countryCode,
        channelId: d.channelId,
        toEmail: '',
        draftId: d.id,
        draftKind: 'reply',
        subject: d.subject ?? '会话回复草稿',
        previewText: d.chineseText.slice(0, 120),
        chineseSummary: d.chineseText.slice(0, 120),
        createdAt: d.createdAt ?? new Date().toISOString(),
        revision: d.version ?? 0,
      });
    }
  }
  const mergedPending = [...enrichedPending, ...nakedItems];

  return {
    companyId,
    policy,
    enrichmentUsage: await enrichmentUsage(repo, p, companyId, today, policy.dailyEnrichCap),
    mailReady,
    mailTransport,
    channelsOnline: (mailReady ? 1 : 0) + socialOnline,
    channelsTotal: 1 + socialTotal,
    effectiveDailyCap: effectiveCap,
    assessmentDailyCap,
    ...(autonomyReadiness ? { autonomyReadiness } : {}),
    sentToday,
    bounceRatePct,
    circuitOpen,
    circuitReason,
    pendingApprovals: mergedPending,
    recentHandled: approvals.filter((a) => a.status !== 'PENDING').slice(0, 20),
    sequences: {
      active: sequences.filter((s) => s.status === 'ACTIVE').length,
      completed: sequences.filter((s) => s.status === 'COMPLETED').length,
      replied: sequences.filter((s) => s.status === 'STOPPED_REPLY').length,
      paused: sequences.filter((s) => s.status === 'PAUSED').length,
      items: sequences.slice(0, 40),
    },
    lastCycle,
    notificationConfigured: Boolean(notif.enabled && (notif.webhookUrl || notif.emailRecipient)),
    priceCatalogCount: catalog.length,
  };
}

/* ---------- 持久化循环工作流定义（autopilot_cycle） ---------- */

const autopilotWorkflowInput = z.object({
  companyId: z.string().uuid(),
  userId: z.string().uuid(),
  activation: z.string().min(1),
  round: z.number().int().nonnegative().default(0),
});

const autopilotOnceWorkflowInput = z.object({
  companyId: z.string().uuid(),
  userId: z.string().uuid(),
  threadId: z.string().uuid().optional(),
});

/**
 * 手动单轮巡检工作流：UI「立即巡检」与会话工具的统一执行平面（替代原同步内联执行）。
 * durable 化带来任务身份、进度可见、协作式取消；巡检结果在同一 durable 步骤内即向主对话汇报，
 * 取消只能停在步骤边界——副作用既已发生，汇报绝不被抑制（BE-00 诚实性纪律）。
 */
export function defineAutopilotOnceWorkflow(deps: AutopilotDeps): WorkflowDefinition<unknown, unknown> {
  return defineWorkflow({
    name: AUTOPILOT_ONCE_WORKFLOW,
    inputSchema: autopilotOnceWorkflowInput,
    run: async (ctx, input) => {
      const principal: Principal = { tenantId: ctx.tenantId, userId: input.userId, email: 'autopilot@firefly.local', role: 'OWNER' };
      const summary = await ctx.step('run-cycle', async () => {
        const result = await runAutopilotCycle(deps, principal, input.companyId, `${ctx.runId}:once`, {
          shouldAbort: () => ctx.isCancelled(),
        });
        if (deps.announce) {
          const skipped = result.notes.some((note) => note.includes('另一轮巡检正在执行'));
          await announceToMainThread(deps.announce, principal, input.companyId, {
            dedupeKey: `autopilot-once:${ctx.runId}`,
            category: 'workflow',
            title: skipped ? '本轮巡检未执行' : '手动巡检已完成',
            summary: skipped
              ? (result.notes.find((note) => note.includes('另一轮巡检正在执行')) ?? '另一轮巡检正在执行中。')
              : `本轮同步来信 ${result.syncedInbound} 封、自动入池买家 ${result.autoImported} 家、推进跟进 ${result.sequencesAdvanced} 条、自动发出 ${result.autoSent} 封、新增待拍板 ${result.queuedForApproval} 项${result.notes.length > 0 ? `。运行说明：${result.notes.slice(0, 2).join('；')}` : '。'}`,
          }).catch(() => undefined);
        }
        return result;
      });
      return { summary };
    },
  }) as unknown as WorkflowDefinition<unknown, unknown>;
}

export function defineAutopilotWorkflow(deps: AutopilotDeps): WorkflowDefinition<unknown, unknown> {
  return defineWorkflow({
    name: AUTOPILOT_WORKFLOW,
    inputSchema: autopilotWorkflowInput,
    run: async (ctx, input) => {
      const principal: Principal = { tenantId: ctx.tenantId, userId: input.userId, email: 'autopilot@firefly.local', role: 'OWNER' };
      let round = input.round;
      for (let i = 0; i < 24; i++) {
        const policy = await ctx.step(`check-policy-${round}`, async () => {
          const members = await deps.repository.listTenantMembers(principal);
          const owner = members.find(
            (m) => m.id === input.userId && m.status === 'ACTIVE' && ['OWNER', 'ADMIN', 'OPERATOR'].includes(m.role),
          );
          if (!owner) return null;
          const current = await getAutopilotPolicy(deps.repository, principal, input.companyId);
          if (!current.enabled || current.activation !== input.activation) return null;
          return current;
        });
        if (!policy) return { stopped: true, rounds: i };

        await ctx.step(`run-cycle-${round}`, () =>
          runAutopilotCycle(deps, principal, input.companyId, `${ctx.runId}:r${round}`, {
            shouldAbort: () => ctx.isCancelled(),
          }),
        );

        await ctx.step(`maybe-digest-${round}`, async () => {
          const zone = await businessZone(deps.repository, principal, input.companyId);
          const nowDate = new Date();
          const today = businessDate(nowDate, zone);
          const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hour12: false }).format(nowDate));
          if (hour < policy.digestHour || resolveAutonomyLevel(policy) === 'L0_ADVISORY') return;
          const daily = await loadDailyStats(deps.repository, principal, input.companyId, today);
          if (daily.digestSentAt) return;
          const company = await deps.repository.getCompany(principal, input.companyId);
          if (!company) return;
          const pending = (await listApprovalItems(deps.repository, principal, input.companyId)).filter((a) => a.status === 'PENDING');
          const dailySummary: AutopilotCycleSummary = {
            runId: `${ctx.runId}:daily:${today}`,
            ranAt: nowDate.toISOString(),
            syncedInbound: daily.syncedInbound,
            classifiedIntents: {},
            autoEnriched: daily.autoEnriched,
            autoImported: daily.autoImported,
            sequencesAdvanced: daily.sequencesAdvanced,
            autoSent: daily.autoSent,
            queuedForApproval: daily.queuedForApproval,
            redlineAlerts: daily.redlineAlerts,
            notes: [],
          };
          const sent = await sendDailyAutopilotDigest({
            repo: deps.repository,
            env: deps.env,
            principal,
            companyId: input.companyId,
            companyName: company.displayName,
            summary: dailySummary,
            pendingApprovalCount: pending.length,
            fetchFn: deps.fetchFn,
            smtpTransport: deps.smtpTransport,
          });
          // 结合每日空闲战报窗口顺手执行一次轻量记忆整理（OpenClaw Dreaming），零白天对话延迟。
          let dreamNote = '';
          if (deps.harnessStore) {
            const dreamed = await consolidateCompanyMemoryDream(
              deps.repository,
              principal,
              input.companyId,
              deps.harnessStore,
              deps.compactionProvider,
            ).catch(() => null);
            if (dreamed && dreamed.added > 0) {
              dreamNote = `；已自动沉淀 ${dreamed.added} 条长期经营偏好`;
            }
          }
          // 静默优先：当天有实质业务进展或待批示项时，才向主对话汇报一份精简日报。
          const hadActivity = daily.syncedInbound + daily.autoImported + daily.sequencesAdvanced + daily.autoSent + pending.length > 0;
          if (hadActivity) {
            await announceToMainThread(deps.announce, principal, input.companyId, {
              dedupeKey: `digest:${today}`,
              category: 'digest',
              title: `${today} 外贸托管日报`,
              summary: `今日同步来信 ${daily.syncedInbound} 封、新入池买家 ${daily.autoImported} 家、发出邮件 ${daily.autoSent} 封，当前待拍板 ${pending.length} 项${dreamNote}。`,
              ...(pending.length > 0 ? { actionPrompt: '帮我查看今日托管进展和待拍板事项' } : {}),
            });
          }
          if (sent.delivered || hadActivity) {
            await deps.repository.updateWorkspaceRecord(principal, input.companyId, POLICY_KIND, `${DAILY_PREFIX}${today}`, {
              ...daily,
              digestSentAt: nowDate.toISOString(),
            });
          }
        });

        round++;
        await ctx.sleep(Math.max(15, policy.cycleIntervalMinutes) * 60_000);
      }
      // 满 24 轮后自动续签下一批持久化循环（continue-as-new），确保托管永不静默停摆
      let chained = false;
      if (deps.scheduleNextAutopilotChunk) {
        chained = await ctx.step(`chain-next-chunk-${round}`, async () => {
          const current = await getAutopilotPolicy(deps.repository, principal, input.companyId);
          if (!current.enabled || current.activation !== input.activation) return false;
          await deps.scheduleNextAutopilotChunk!(principal, {
            companyId: input.companyId,
            userId: input.userId,
            activation: input.activation,
            round,
          });
          return true;
        });
      }
      return { stopped: false, rounds: 24, chained, nextRound: round };
    },
  }) as unknown as WorkflowDefinition<unknown, unknown>;
}

/* ---------- 托管看门狗自愈（启动兜底 + 周期巡检恢复异常中断的托管任务） ---------- */

/**
 * 扫描所有开启自动托管（enabled=true）的企业：若对应持久化工作流因宿主机断电或外部 API 异常耗尽重试而退出，
 * 自动拉起新批次工作流，确保长期无人值守托管不断流。
 */
export async function recoverEnabledAutopilotWorkflows(args: {
  pool: Pool;
  repository: Repository;
  workflowRunner: WorkflowRunner;
  now?: Date;
}): Promise<{ checked: number; recovered: number }> {
  if (!args.workflowRunner.persistent) return { checked: 0, recovered: 0 };
  const now = args.now ?? new Date();
  const hourBucket = now.toISOString().slice(0, 13);

  // 平台吊销语义：停用租户不再发起托管恢复轮（在飞轮次自然完结，新动作由认证链全拒）。
  const tenantRows = await args.pool.query<{ id: string }>(`SELECT id FROM tenants WHERE COALESCE(status,'ACTIVE')='ACTIVE'`);
  let checked = 0;
  let recovered = 0;

  // Keep RLS scoped to a single tenant and transaction. A bounded worker pool
  // avoids serial network latency without reserving one connection per tenant.
  const scan = async (tenant: { id: string }) => {
    const client = await args.pool.connect();
    let enabledCompanies: Array<{ companyId: string; activation: string }> = [];
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.id]);
      const enabledRows = await client.query<{ company_id: string; activation: string | null }>(
        `SELECT company_id, record_data->>'activation' AS activation
         FROM workspace_business_records
         WHERE tenant_id = $1
           AND kind = 'AUTOPILOT_POLICY'
           AND record_key = 'primary'
           AND COALESCE((record_data->>'enabled')::boolean, false) = true`,
        [tenant.id],
      );
      checked += enabledRows.rows.length;
      for (const row of enabledRows.rows) {
        const activation = row.activation || randomUUID();
        const activeRun = await client.query<{ id: string }>(
          `SELECT id FROM durable_runs
           WHERE tenant_id = $1
             AND workflow = $2
             AND input->>'companyId' = $3
             AND input->>'activation' = $4
             AND status IN ('queued', 'running', 'sleeping', 'waiting')
           LIMIT 1`,
          [tenant.id, AUTOPILOT_WORKFLOW, row.company_id, activation],
        );
        if (activeRun.rows.length === 0) {
          enabledCompanies.push({ companyId: row.company_id, activation });
        }
      }
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      enabledCompanies = [];
    } finally {
      client.release();
    }

    if (enabledCompanies.length === 0) return;

    // 定位租户内有效负责人/管理员/运营成员作为执行主体
    const systemPrincipal: Principal = {
      tenantId: tenant.id,
      userId: '00000000-0000-4000-8000-000000000000',
      email: 'watchdog@firefly.local',
      role: 'OWNER',
    };
    if (await args.repository.getTenantEmergencyStop(systemPrincipal).then(Boolean, () => true)) return;
    const members = await args.repository.listTenantMembers(systemPrincipal).catch(() => []);
    const owner =
      members.find((m) => m.status === 'ACTIVE' && m.role === 'OWNER') ??
      members.find((m) => m.status === 'ACTIVE' && ['ADMIN', 'OPERATOR'].includes(m.role));
    if (!owner) return;

    for (const item of enabledCompanies) {
      const latest = await getAutopilotPolicy(args.repository, systemPrincipal, item.companyId).catch(() => null);
      if (!latest?.enabled || (latest.activation && latest.activation !== item.activation)) continue;
      const started = await args.workflowRunner
        .startWorkflow(
          AUTOPILOT_WORKFLOW,
          { companyId: item.companyId, userId: owner.id, activation: item.activation, round: 0 },
          { tenantId: tenant.id, idempotencyKey: `autopilot-watchdog:${item.companyId}:${item.activation}:${hourBucket}` },
        )
        .catch(() => null);
      if (started && !started.alreadyExisted) {
        recovered++;
        await args.repository
          .appendAudit(
            { tenantId: tenant.id, userId: owner.id, email: owner.email, role: owner.role },
            {
              action: 'AUTOPILOT_WATCHDOG_RECOVERED',
              entityType: 'company',
              entityId: item.companyId,
              after: { activation: item.activation, runId: started.runId },
            },
          )
          .catch(() => undefined);
      }
    }
  };
  const queue = tenantRows.rows.values();
  await Promise.all(
    Array.from({ length: Math.min(4, tenantRows.rows.length) }, async () => {
      for (const tenant of queue) await scan(tenant);
    }),
  );
  return { checked, recovered };
}

export function startAutopilotWatchdog(args: {
  pool: Pool;
  repository: Repository;
  workflowRunner: WorkflowRunner;
  onLog?: (msg: string) => void;
}): () => void {
  let stopped = false;
  const run = async () => {
    if (stopped) return;
    try {
      const res = await recoverEnabledAutopilotWorkflows(args);
      if (res.recovered > 0) {
        args.onLog?.(`托管看门狗自愈：检查 ${res.checked} 家托管企业，自动恢复 ${res.recovered} 项中断任务`);
      }
    } catch {
      /* 单次看门狗异常不影响主服务 */
    }
  };
  const bootTimer = setTimeout(() => void run(), 5_000);
  bootTimer.unref?.();
  const interval = setInterval(() => void run(), 30 * 60_000);
  interval.unref?.();
  return () => {
    stopped = true;
    clearTimeout(bootTimer);
    clearInterval(interval);
  };
}
