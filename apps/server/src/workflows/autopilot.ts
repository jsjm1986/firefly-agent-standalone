/**
 * B2B 外贸全自动托管总控引擎（Autopilot）。
 *
 * 把原本割裂的「找买家 → 补联系人 → 核验入池 → 多步触达序列 → 收信分诊 → RFQ 报价预填 → 离屏战报」
 * 收束为一条受分级自治护栏（L1 全自动 / L2 批示包一键放行 / L3 红线人工拍板）约束的持久化闭环。
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineWorkflow, type WorkflowDefinition } from '@firefly/durable';
import {
  AppError,
  autopilotPolicySchema,
  priceCatalogItemSchema,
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
  inferReplyLanguage,
  isBuyerWorkHours,
  latestReplaceableDraftId,
  latestReplaceableReplyDraftId,
  nextBuyerWorkSlot,
  prefillQuoteFromRfq,
  probeBuyerAuthoritativeSources,
  type BuyerDnsResolver,
  type BuyerWebsiteReader,
  type DeepSeekWebTools,
  type ModelGateway,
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
import { AI_MARKET_OPPORTUNITIES_KIND } from './ai-demand-discovery.js';
import { getGlobalMarketPortfolio, pickNextCountryForAutopilotExplore } from './global-market-portfolio.js';
import { attachAiDirectivesToProfile, buildOutreachReplyAiContext } from './ai-execution-context.js';
import { assertContact } from '../db/customer-verification.js';
import { assertCurrentClaimBasis, businessProfile, claimsForCustomer, loadBusinessClaims } from '../db/profile-facts.js';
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
import { businessDate, businessZone } from '../routes/trade-orders.js';
import type { sendReviewedCompanyEmail, syncCompanyInbox } from '../routes/email-connections.js';
import type { UploadStorage } from '../routes/sources.js';

export const AUTOPILOT_WORKFLOW = 'autopilot_cycle';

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
  dnsResolver?: BuyerDnsResolver;
};

const isExerciseCustomer = (c: { domain?: string | null; profile: Record<string, unknown> }): boolean =>
  c.profile['dataStatus'] === 'CURATED_DEMO' ||
  c.profile['sourceType'] === 'EXERCISE' ||
  Boolean(c.domain?.toLowerCase().endsWith('.invalid'));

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

export async function saveAutopilotPolicy(
  repo: Repository,
  p: Principal,
  companyId: string,
  raw: unknown,
): Promise<AutopilotPolicy & { activation: string }> {
  const existing = await getAutopilotPolicy(repo, p, companyId);
  const parsed = autopilotPolicySchema.parse({ ...existing, ...(typeof raw === 'object' && raw !== null ? raw : {}) });
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  const activation = parsed.enabled && !existing.enabled ? randomUUID() : (existing.activation ?? randomUUID());
  const next: AutopilotPolicy & { activation: string } = {
    ...parsed,
    warmupStartDate: parsed.warmupStartDate ?? today,
    circuitOpen: existing.circuitOpen,
    circuitReason: existing.circuitReason,
    circuitOpenedAt: existing.circuitOpenedAt,
    activation,
  };
  await repo.updateWorkspaceRecord(p, companyId, POLICY_KIND, POLICY_KEY, next as unknown as Record<string, unknown>);
  await repo.appendAudit(p, {
    action: 'AUTOPILOT_POLICY_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { enabled: next.enabled, mode: next.mode, dailySendCap: next.dailySendCap },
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
    .map((r) => parseSequence(r.data))
    .filter((item): item is OutreachSequenceRecord => item !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function saveSequence(repo: Repository, p: Principal, companyId: string, seq: OutreachSequenceRecord): Promise<void> {
  await repo.updateWorkspaceRecord(p, companyId, SEQUENCE_KIND, seq.customerId, seq as unknown as Record<string, unknown>);
}

async function paceBeforeNextSend(deps: AutopilotDeps, policy: AutopilotPolicy, sentInBatch: number): Promise<void> {
  if (sentInBatch <= 0 || policy.minSendIntervalSec <= 0) return;
  if (!deps.pauseBetweenSends && deps.env.NODE_ENV === 'test') return;
  const jitterFactor = 1 + Math.random() * 0.5;
  const delayMs = Math.round(policy.minSendIntervalSec * jitterFactor * 1000);
  if (deps.pauseBetweenSends) {
    await deps.pauseBetweenSends(delayMs);
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, 180_000)));
}

/** 发出正式报价单后，自动结案该买家遗留的待批示询盘草稿并解冻 openDrafts，避免阻塞后续报价跟进序列。 */
export async function markCustomerRfqHandledByQuotation(
  repo: Repository,
  p: Principal,
  companyId: string,
  customerId: string,
): Promise<number> {
  const nowIso = new Date().toISOString();
  const approvals = await listApprovalItems(repo, p, companyId);
  let resolved = 0;
  for (const item of approvals) {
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
  const conv = await repo.getCustomerConversation(p, customerId).catch(() => null);
  if (conv) {
    const replies = await repo.listReplyDrafts(p, conv.id).catch(() => []);
    for (const r of replies) {
      if (r.status === 'DRAFT' || r.status === 'REVIEWED') {
        await repo.transitionReplyDraft(p, r.id, r.status, 'SUPERSEDED').catch(() => undefined);
      }
    }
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
  const existing = (await listSequences(repo, p, companyId)).find((s) => s.customerId === args.customerId);
  const now = new Date();
  const nowIso = now.toISOString();
  const nextStepAt = new Date(now.getTime() + 3 * 86_400_000).toISOString();
  const next: OutreachSequenceRecord = {
    customerId: args.customerId,
    customerName: args.customerName,
    countryCode: args.countryCode,
    channelId: args.channelId,
    status: 'ACTIVE',
    stage: 'POST_QUOTE',
    quoteVersionId: args.quoteVersionId,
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
  const hasSelectedMarkets = state.progress.marketReady || hasPortfolioMarkets || hasAiMarket;
  const missingSteps: string[] = [];
  if (!state.progress.profileReady) missingSteps.push('请先确认企业主营产品与应用场景（说「一键确认企业资料」）');
  if (!hasSelectedMarkets) missingSteps.push('请先选定至少一个目标出口国家或让 AI 推演推荐市场（说「帮我分析最适合卖到哪些国家」）');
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

async function loadAttachments(
  repo: Repository,
  p: Principal,
  companyId: string,
  storage: UploadStorage | undefined,
  sourceIds?: string[],
): Promise<MailAttachment[]> {
  if (!storage || !sourceIds?.length) return [];
  const sources = await repo.listSources(p, companyId);
  const out: MailAttachment[] = [];
  for (const sid of sourceIds.slice(0, 3)) {
    const src = sources.find((s) => s.id === sid && s.storageKey && s.status === 'READY');
    if (!src?.storageKey) continue;
    try {
      const content = await storage.get(src.storageKey);
      if (content.byteLength > 10 * 1024 * 1024) continue;
      out.push({
        filename: src.title.includes('.') ? src.title : `${src.title}.pdf`,
        contentType: src.mimeType || 'application/octet-stream',
        content,
      });
    } catch {
      /* 附件读取失败不阻断正文 */
    }
  }
  return out;
}

async function resolveMailTransport(repo: Repository, p: Principal, companyId: string): Promise<'ZOHO' | 'SMTP' | 'NONE'> {
  const zoho = await repo.getEmailConnection(p, companyId).catch(() => null);
  if (zoho?.status === 'CONNECTED') return 'ZOHO';
  const smtp = await loadStoredSmtpMailbox(repo, p, companyId);
  if (smtp?.enabled && smtp.status !== 'DISABLED') return 'SMTP';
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
): Promise<{ sent: boolean; messageId?: string; transport: 'ZOHO' | 'SMTP' | 'NONE'; note: string }> {
  const { repository: repo } = deps;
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

  // 预检最新客户状态与联系政策
  await assertContact(repo, p, { companyId, customerId: item.customerId, channelId: item.channelId }, item.draftKind);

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
  const attachments = await loadAttachments(repo, p, companyId, deps.uploadStorage, item.attachmentSourceIds);
  const draft = item.draftKind === 'outreach' ? await repo.getOutreachDraft(p, item.draftId) : await repo.getReplyDraft(p, item.draftId);
  if (!draft) throw new AppError(404, 'DRAFT_NOT_FOUND', '草稿不存在');
  const existingConv = await repo.getCustomerConversation(p, item.customerId);
  const priorMsgs = existingConv ? await repo.listConversationMessages(p, existingConv.id) : [];
  const threadHeaders = extractMailThreadHeaders(priorMsgs);

  // 阶段一：在 delivery:<customerId> 互斥锁内预占 SENDING
  await repo.atomic(p, 'delivery:' + item.customerId, async () => {
    await assertContact(repo, p, { companyId, customerId: item.customerId, channelId: item.channelId }, item.draftKind);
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
    // 4xx 校验/限流错误，以及在邮件投递完成前发生的连接/鉴权/命令错误（502/超时）安全回退 SENDING -> REVIEWED，避免永久锁死客户！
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
  '首封破冰介绍我方核心产品与资质，提出一个低门槛技术或选型问题。',
  '第 2 步价值跟进：简短补充一个典型应用场景或行业交付亮点，询问对方近期是否有评估计划。',
  '第 3 步规格与样品提议：主动提供产品规格书、证书或寄样测试选项，方便对方内部评估。',
  '第 4 步礼貌收口：确认当前是否不是采购窗口期，留下联络方式并说明后续不再打扰。',
];

const POST_QUOTE_STEP_HINTS = [
  '报价后第 1 次温和跟进（D+3）：确认是否顺利收到我方正式报价单，询问规格参数、数量或交期是否有需补充确认之处。',
  '报价后第 2 次推进（D+7）：主动提供免费/有偿寄样测试或 FOB/CIF 多种贸易条款备选方案，协助对方内部审批。',
  '报价后第 3 次礼貌确认（D+14）：核对项目采购时间表，说明报价有效期临近，如暂缓下单可留存资料供下次项目参考。',
];
const POST_QUOTE_OFFSETS_DAYS = [4, 7];

const ROLE_EMAIL_RE =
  /^(?:purchasing|procurement|import|buying|sourcing|supply|rfq|tender|export|sales|inquiry|enquiries|info|contact|trade|order|commercial|office)@/i;

export async function runAutopilotCycle(
  deps: AutopilotDeps,
  p: Principal,
  companyId: string,
  runId: string = randomUUID(),
): Promise<AutopilotCycleSummary> {
  const { repository: repo, modelGateway } = deps;
  const company = await repo.getCompany(p, companyId);
  if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '未找到可访问的企业');

  const policy = await getAutopilotPolicy(repo, p, companyId);
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  const now = new Date();
  const nowIso = now.toISOString();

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
    notes: [],
  };

  // ========== 阶段 1：同步收件箱（Zoho + IMAP）与智能意图路由 ==========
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

  const seqMap = new Map(sequences0.map((s) => [s.customerId, s]));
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
    const existingSeq = seqMap.get(customer.id);

    if (intent.intent === 'HARD_BOUNCE') {
      const bounceRes = await recordUnifiedMailBounce(repo, p, companyId, policy.bounceCircuitThresholdPct, today);
      if (existingSeq && existingSeq.status === 'ACTIVE') {
        const stoppedSeq: OutreachSequenceRecord = {
          ...existingSeq,
          status: 'STOPPED_BOUNCE',
          pausedReason: intent.reason,
          lastIntent: intent.intent,
          updatedAt: nowIso,
          revision: existingSeq.revision + 1,
        };
        await saveSequence(repo, p, companyId, stoppedSeq);
        seqMap.set(customer.id, stoppedSeq);
      }
      await repo.updateConversation(p, inbound.conversationId, { state: 'NURTURING', followUpAt: null }).catch(() => undefined);
      await markTriaged(inbound.conversationId, resolvedMsgId, 'HARD_BOUNCE');
      if (bounceRes.tripped && bounceRes.reason) {
        summary.redlineAlerts++;
        summary.notes.push(bounceRes.reason);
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
      if (existingSeq && existingSeq.status === 'ACTIVE') {
        const stoppedSeq: OutreachSequenceRecord = {
          ...existingSeq,
          status: 'STOPPED_OPTOUT',
          pausedReason: '客户退订或已停止联系',
          lastIntent: 'OPT_OUT',
          updatedAt: nowIso,
          revision: existingSeq.revision + 1,
        };
        await saveSequence(repo, p, companyId, stoppedSeq);
        seqMap.set(customer.id, stoppedSeq);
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
      if (existingSeq) {
        const pausedSeq: OutreachSequenceRecord = {
          ...existingSeq,
          status: 'PAUSED',
          nextStepAt: resumeAt,
          pausedReason: intent.reason,
          lastIntent: intent.intent,
          updatedAt: nowIso,
          revision: existingSeq.revision + 1,
        };
        await saveSequence(repo, p, companyId, pausedSeq);
        seqMap.set(customer.id, pausedSeq);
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
          scope: 'DIRECT',
          address: intent.referralEmail,
          displayName: intent.referralName || '转介采购对接人',
          verificationStatus: 'PUBLIC_SOURCE',
          sourceUrl: null,
        })
        .catch(() => undefined);
      summary.notes.push(`${customer.legalName}：已从回信自动记录转介联系人 ${intent.referralEmail}（待确认后可外联）`);
    }

    // 对真实有效回复中止外联序列
    if (existingSeq && existingSeq.status === 'ACTIVE') {
      const repliedSeq: OutreachSequenceRecord = {
        ...existingSeq,
        status: 'STOPPED_REPLY',
        lastIntent: intent.intent,
        updatedAt: nowIso,
        revision: existingSeq.revision + 1,
      };
      await saveSequence(repo, p, companyId, repliedSeq);
      seqMap.set(customer.id, repliedSeq);
    }

    const isRfq = intent.intent === 'RFQ_INQUIRY';
    const inboundAiCtx = await buildOutreachReplyAiContext(repo, p, companyId, customer.id).catch(() => null);
    const prefill = isRfq ? prefillQuoteFromRfq(catalog, inbound.text, customer.id, today, intent.rfq, inboundAiCtx?.quoteOverrides) : null;

    // 全自动模式下常规要资料回复若恰逢买家非工作时段，暂缓至当地工作时段再自动外发，绝不降级成人工审批
    const isFullAutoRoutine =
      !isRfq &&
      intent.intent === 'CATALOG_INQUIRY' &&
      policy.mode === 'FULL_AUTOPILOT' &&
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

    if (pendingApprovalByCustomer.has(customer.id) || !profile || !publicClaimsAll.length) continue;
    const channels = await repo.listCustomerChannels(p, customer.id);
    const channel = channels.find(
      (c) => c.id === inbound.channelId && c.type === 'EMAIL' && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus),
    );
    if (!channel) continue;

    const scopedClaims = claimsForCustomer(allClaims, customer).filter((c) => !c.sensitive);
    if (!scopedClaims.length) continue;

    const conversation = await repo.getCustomerConversation(p, customer.id);
    if (!conversation) continue;
    const latestMsg = await latestMessageOf(repo, p, conversation.id);
    if (!latestMsg || latestMsg.direction !== 'INBOUND') continue;

    const targetLanguage = inboundAiCtx?.overrideLanguage ?? inferReplyLanguage(customer.countryCode);
    const existingReplies = await repo.listReplyDrafts(p, conversation.id);
    let replyDraft = await reusableReply(repo, p, existingReplies, latestMsg, channel.id, targetLanguage);

    if (!replyDraft) {
      const messages = await repo.listConversationMessages(p, conversation.id);
      const baseProfile = inboundAiCtx
        ? attachAiDirectivesToProfile(businessProfile(profile, scopedClaims), inboundAiCtx.directivesPayload)
        : businessProfile(profile, scopedClaims);
      // 将企业基础出厂价目表与 RFQ 试算结果传入回复草稿模型，确保报价口径、MOQ 与交期不脱节
      const enrichedProfile =
        (isRfq || intent.intent === 'CATALOG_INQUIRY') && catalog.length > 0
          ? {
              ...baseProfile,
              priceCatalogReference: catalog.slice(0, 8).map((c) => ({
                productName: c.productName,
                hsCode: c.hsCode,
                exwUnitPrice: `${c.currency} ${c.exwUnitPrice}/${c.unit}`,
                moq: `${c.moq} ${c.unit}`,
                leadTime: c.leadTime,
                paymentTerms: c.paymentTerms,
                loadingPort: c.loadingPort,
              })),
              ...(prefill
                ? {
                    rfqPrefillSummary: {
                      product: prefill.product,
                      quantity: `${prefill.quantity} ${prefill.unit}`,
                      term: prefill.term,
                      currency: prefill.currency,
                      estimatedTotal: prefill.estimatedTotal,
                      note: prefill.note,
                    },
                  }
                : {}),
            }
          : baseProfile;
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
      const validIds = new Set(scopedClaims.map((c) => c.id));
      const evidenceIds = (generated.evidenceClaimIds ?? []).filter((cid) => validIds.has(cid));
      replyDraft = await repo.createReplyDraft(p, {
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
        evidenceClaimIds: evidenceIds.length ? evidenceIds : [scopedClaims[0]!.id],
        basisMessageId: latestMsg.id,
        modelProvider: generated.provider,
        modelName: generated.model,
        modelMode: generated.mode,
        parentDraftId: latestReplaceableReplyDraftId(existingReplies, channel.id),
      });
    }

    const attachmentIds =
      intent.intent === 'CATALOG_INQUIRY' || isRfq ? [...new Set(catalog.flatMap((c) => c.attachmentSourceIds ?? []))].slice(0, 3) : [];

    const approvalKind: AutopilotApprovalKind = isRfq ? 'RFQ_RESPONSE' : 'ROUTINE_REPLY';
    const riskTier: AutopilotRiskTier = isRfq ? 'L3_REDLINE' : 'L2_BATCH';
    const itemId = createHash('sha256').update(`reply:${replyDraft.id}`).digest('hex').slice(0, 32);

    const approvalItem: AutopilotApprovalItem = {
      id: itemId,
      companyId,
      kind: approvalKind,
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
      chineseSummary: `${intent.reason}｜${replyDraft.chineseText.slice(0, 140)}`,
      ...(attachmentIds.length ? { attachmentSourceIds: attachmentIds } : {}),
      ...(prefill ? { prefillQuote: prefill as unknown as AutopilotApprovalItem['prefillQuote'] } : {}),
      createdAt: nowIso,
      revision: 1,
    };

    const canAutoReply = isFullAutoRoutine && (!policy.respectBuyerWorkHours || isBuyerWorkHours(customer.countryCode, now));

    if (canAutoReply) {
      try {
        const res = await dispatchApprovalDraft(deps, p, companyId, approvalItem, policy);
        if (res.sent) {
          approvalItem.status = 'EXECUTED';
          approvalItem.decidedAt = nowIso;
          approvalItem.decidedBy = 'AUTOPILOT_L1';
          await saveApprovalItem(repo, p, companyId, approvalItem);
          summary.autoSent++;
          continue;
        }
      } catch (err) {
        approvalItem.executionError = err instanceof Error ? err.message : String(err);
      }
    }

    await saveApprovalItem(repo, p, companyId, approvalItem);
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
  if (policy.autoEnrichAndImport && policy.dailyEnrichCap > 0) {
    const hasCommercialEnricher = Boolean(deps.enrichmentClient || deps.env.APOLLO_API_KEY || deps.env.HUNTER_API_KEY);
    const enricher = hasCommercialEnricher ? (deps.enrichmentClient ?? createEnrichmentClient(deps.env, deps.fetchFn)) : null;
    const allCompletedJobs = (await repo.listCompanyDiscoveryJobs(p, companyId)).filter(
      (j) => j.status === 'COMPLETED' && !['simulated', 'curated-demo'].includes(j.modelMode),
    );
    const jobs = allCompletedJobs.slice(0, 12);
    const existingLeadIds = new Set(customers0.map((c) => c.sourceLeadId).filter(Boolean));
    let enrichUsed = 0;
    let remainingUncollectedLeads = 0;
    let missingEnricherHit = false;
    const allowFreeWebProbe = deps.env.NODE_ENV !== 'test' || Boolean(deps.dnsResolver || deps.deepseekWebTools);

    for (const job of jobs) {
      if (enrichUsed >= policy.dailyEnrichCap) break;
      const leads = await repo.listDiscoveryLeads(p, job.id);
      for (const lead of leads) {
        if (enrichUsed >= policy.dailyEnrichCap) break;
        if (existingLeadIds.has(lead.id) || lead.status === 'REJECTED') continue;
        const identityStatus = String((lead.profile['sourceQuality'] as Record<string, unknown> | undefined)?.['identity'] ?? '');
        if (identityStatus === 'TO_CONFIRM') continue;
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
        let bestName = verifiedLeadContact?.fullName ?? '采购负责人';
        let bestRole = verifiedLeadContact?.jobTitle ?? (verifiedLeadContact && !verifiedPersonal ? '企业采购角色邮箱' : '采购负责人');
        let bestSource = '公开采购线索';
        let bestSourceUrl: string | null = null;
        let verifiedEmail = Boolean(bestEmail);
        let isRoleEmail = Boolean(bestEmail && ROLE_EMAIL_RE.test(bestEmail));

        if (!bestEmail && lead.domain && !lead.domain.endsWith('.invalid')) {
          if (enricher) {
            enrichUsed++;
            const enriched = await enricher.enrichDomain(lead.domain, lead.legalName);
            const chosen = enriched.find((item) => item.verified && (!item.isRoleEmail || policy.allowRoleEmailFallback)) ?? enriched[0];
            if (chosen && (!chosen.isRoleEmail || policy.allowRoleEmailFallback)) {
              summary.autoEnriched++;
              bestEmail = chosen.email;
              bestName = chosen.fullName;
              bestRole = chosen.jobTitle || (chosen.isRoleEmail ? '企业采购角色邮箱' : '采购负责人');
              bestSource = chosen.source;
              bestSourceUrl = chosen.sourceUrl ?? null;
              verifiedEmail = chosen.verified;
              isRoleEmail = Boolean(chosen.isRoleEmail || ROLE_EMAIL_RE.test(chosen.email));
            }
          } else if (allowFreeWebProbe) {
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
              });
              const webContact =
                probe.discoveredContacts.find((c) => c.email && (!c.isRoleAddress || policy.allowRoleEmailFallback)) ??
                probe.discoveredContacts.find((c) => c.email);
              if (webContact?.email && (!webContact.isRoleAddress || policy.allowRoleEmailFallback)) {
                summary.autoEnriched++;
                bestEmail = webContact.email;
                bestName = webContact.name || '采购负责部门';
                bestRole = webContact.role || (webContact.isRoleAddress ? '企业采购角色邮箱' : '采购负责人');
                bestSource = webContact.sourceName || '企业官网公开联络';
                bestSourceUrl = webContact.sourceUrl || null;
                verifiedEmail = Boolean(webContact.mxVerified ?? probe.domainHealth?.mxHosts.length);
                isRoleEmail = Boolean(webContact.isRoleAddress || ROLE_EMAIL_RE.test(webContact.email));
              }
            } catch {
              /* 官网探测失败不阻断 */
            }
          } else {
            missingEnricherHit = true;
          }
        }

        if (bestEmail && verifiedEmail) {
          const origin = {
            reportId: job.marketAnalysisId,
            version: 1,
            jobId: job.id,
            product: String((job.criteria as Record<string, unknown>)?.['product'] ?? ''),
            collectedAt: nowIso,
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
              verificationStatus: 'VERIFIED',
              sourceUrl: bestSourceUrl,
            });
            const tasks = await repo.listCustomerTasks(p, importedCustomer.id);
            for (const t of tasks) {
              if (t.status === 'TODO') {
                await repo.decideCustomerTask(p, t.id, 'DONE');
              }
            }
            const nextTags = isRoleEmail ? [...new Set([...(importedCustomer.tags ?? []), '角色邮箱'])] : importedCustomer.tags;
            await repo.updateCustomer(p, importedCustomer.id, { status: 'READY_FOR_OUTREACH', tags: nextTags });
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
              after: { leadId: lead.id, email: bestEmail, contactName: bestName, contactRole: bestRole, isRoleEmail },
            });
          }
        }
      }
    }

    if (missingEnricherHit) {
      summary.notes.push('未配置商业找人密钥（Apollo/Hunter），本轮仅自动入池已有核验邮箱的买家；可在客户档案手动补录联系人邮箱。');
    }

    // ========== 阶段 2.1：打通全新 AI 需求勘探池（PROSPECT_POOL / DISCOVERY_FRONTIER）与全球目标市场组合 ==========
    if (enrichUsed < policy.dailyEnrichCap) {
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
        .filter((f) => !blockedCountries.has(f.countryCode.toUpperCase()))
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
            status: string;
            matchScore: number;
            aiVerdict?: string;
            domain?: string;
            discoveredEmails?: string[];
          }>) ?? [];
        const candidates = poolItems
          .filter(
            (item) =>
              (item.status === 'NEW' || (item.status === 'ENRICHED' && Boolean(item.discoveredEmails?.length))) &&
              item.matchScore >= 65 &&
              item.aiVerdict !== 'COMPETITOR' &&
              item.aiVerdict !== 'UPSTREAM_SUPPLIER' &&
              item.aiVerdict !== 'IRRELEVANT' &&
              Boolean(item.domain || item.discoveredEmails?.length),
          )
          .sort((a, b) => b.matchScore - a.matchScore);
        if (enrichUsed >= policy.dailyEnrichCap) {
          frontierPendingCount += candidates.length;
          continue;
        }
        for (let idx = 0; idx < candidates.length; idx++) {
          if (enrichUsed >= policy.dailyEnrichCap) {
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
              const promoted = await promoteFrontierPoolProspect(frontierDepsForAuto, p, companyId, fr.frontierKey, current.id);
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
      if (remainingUncollectedLeads <= 2 && allowFreeWebProbe && (deps.deepseekWebTools || deps.fetchFn)) {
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
              const exp = await runMarketFrontierExploreRound(frontierDepsForAuto, p, companyId, {
                countryCode: picked.countryCode,
                ...(matchedFr?.productName ? { productName: matchedFr.productName } : {}),
                sliceCount: 1,
              });
              // 当轮新发现的高潜候选立即做最多 2 家邮箱补齐与入池，避免拖到下一轮巡检才可写信
              let immediateImported = 0;
              const freshCandidates = exp.newProspects
                .filter(
                  (item) =>
                    item.matchScore >= 65 &&
                    item.aiVerdict !== 'COMPETITOR' &&
                    item.aiVerdict !== 'UPSTREAM_SUPPLIER' &&
                    item.aiVerdict !== 'IRRELEVANT' &&
                    Boolean(item.domain || item.discoveredEmails?.length),
                )
                .sort((a, b) => b.matchScore - a.matchScore)
                .slice(0, 2);
              for (const fresh of freshCandidates) {
                if (enrichUsed >= policy.dailyEnrichCap) break;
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
    if (remainingUncollectedLeads === 0 && deps.startBuyerDiscovery) {
      const state = await researchState(repo, p, companyId);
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
      for (const target of activeTargets.slice(0, 2)) {
        if (triggeredToday.get(target.id) === today) continue;
        const recentJob = allCompletedJobs.find(
          (j) => j.marketAnalysisId === target.data['reportId'] && Date.now() - Date.parse(j.createdAt) < 86_400_000,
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
  if (activeTransport !== 'NONE') {
    const maxStepsForBacklog = 1 + policy.sequenceOffsetsDays.length;
    const approvedBacklog = existingApprovals0.filter((a) => a.status === 'APPROVED');
    for (const approvedItem of approvedBacklog) {
      try {
        await paceBeforeNextSend(deps, policy, batchSentCount);
        const dispatch = await dispatchApprovalDraft(deps, p, companyId, approvedItem, policy);
        if (dispatch.sent) {
          batchSentCount++;
          const { executionError: _clearedError, ...baseApproved } = approvedItem;
          await saveApprovalItem(repo, p, companyId, {
            ...baseApproved,
            status: 'EXECUTED',
            decidedAt: nowIso,
            revision: approvedItem.revision + 1,
          });
          summary.autoSent++;
          if (approvedItem.sequenceStep) {
            const prevSeq = seqMap.get(approvedItem.customerId);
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
                ? { stage: 'POST_QUOTE' as const, ...(prevSeq?.quoteVersionId ? { quoteVersionId: prevSeq.quoteVersionId } : {}) }
                : {}),
              currentStep: approvedItem.sequenceStep,
              maxSteps: totalSteps,
              lastSentAt: nowIso,
              ...(nextAt && approvedItem.sequenceStep < totalSteps ? { nextStepAt: nextAt } : {}),
              updatedAt: nowIso,
              revision: (prevSeq?.revision ?? 0) + 1,
            };
            await saveSequence(repo, p, companyId, nextSeq);
            seqMap.set(approvedItem.customerId, nextSeq);
            summary.sequencesAdvanced++;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const transient =
          err instanceof AppError && (err.statusCode === 429 || err.code === 'DAILY_SEND_CAP_REACHED' || err.statusCode >= 500);
        await saveApprovalItem(repo, p, companyId, {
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
  if (policy.autoFollowUpSequence && profile && publicClaimsAll.length > 0) {
    const freshCustomers = await repo.listCustomers(p, companyId);
    const freshConvs = await repo.listConversations(p, companyId);
    const convByCustomer = new Map(freshConvs.map((c) => [c.customerId, c]));
    const openDrafts = await repo.openDrafts(p, companyId);
    const openDraftCustomers = new Set(openDrafts.map((d) => d.customerId));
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
      if (conv?.state === 'NEEDS_REPLY') continue;
      if (customer.status === 'NURTURING' && customer.nextActionAt && Date.parse(customer.nextActionAt) > now.getTime()) continue;

      const channels = await repo.listCustomerChannels(p, customer.id);
      const emailChannel = channels.find((c) => c.type === 'EMAIL' && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus));
      if (!emailChannel) continue;

      const existingSeq = seqMap.get(customer.id);
      let nextStep = 0;
      let kind: AutopilotApprovalKind = 'OUTREACH_FIRST';

      if (!conv?.lastMessageAt && !existingSeq && ['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status)) {
        nextStep = 1;
        kind = 'OUTREACH_FIRST';
      } else if (
        existingSeq &&
        (existingSeq.status === 'ACTIVE' || existingSeq.status === 'PAUSED') &&
        existingSeq.currentStep < existingSeq.maxSteps &&
        existingSeq.nextStepAt &&
        Date.parse(existingSeq.nextStepAt) <= now.getTime()
      ) {
        nextStep = existingSeq.currentStep + 1;
        kind = 'SEQUENCE_FOLLOWUP';
      } else {
        continue;
      }

      // 全自动模式下若当前非买家当地工作日 9-17 点，顺延至下一个工作时段自动外发，不降级成人工批示
      if (policy.mode === 'FULL_AUTOPILOT' && policy.respectBuyerWorkHours && !isBuyerWorkHours(customer.countryCode, now)) {
        const slot = nextBuyerWorkSlot(customer.countryCode, now);
        if (existingSeq) {
          const deferredSeq: OutreachSequenceRecord = {
            ...existingSeq,
            nextStepAt: slot,
            updatedAt: nowIso,
            revision: existingSeq.revision + 1,
          };
          await saveSequence(repo, p, companyId, deferredSeq);
          seqMap.set(customer.id, deferredSeq);
        }
        summary.notes.push(`${customer.legalName}：当前非买家当地工作时段，已顺延至 ${slot.slice(0, 16).replace('T', ' ')} UTC 自动发出`);
        continue;
      }

      const scopedClaims = claimsForCustomer(allClaims, customer).filter((c) => !c.sensitive);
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

      const seqAiCtx = await buildOutreachReplyAiContext(repo, p, companyId, customer.id).catch(() => null);
      if (seqAiCtx?.blockAutoOutreach) {
        continue;
      }

      stepBudget--;
      const isPostQuote = existingSeq?.stage === 'POST_QUOTE';
      const seqMaxSteps = isPostQuote ? 3 : maxSteps;
      const targetLanguage = seqAiCtx?.overrideLanguage ?? inferOutreachLanguage(customer.countryCode);
      const isRoleAddress = ROLE_EMAIL_RE.test(emailChannel.address) || (customer.tags ?? []).includes('角色邮箱');
      const baseHint = isPostQuote
        ? POST_QUOTE_STEP_HINTS[Math.min(nextStep - 1, POST_QUOTE_STEP_HINTS.length - 1)]!
        : SEQUENCE_STEP_HINTS[Math.min(nextStep - 1, SEQUENCE_STEP_HINTS.length - 1)]!;
      const stepHint =
        !isPostQuote && nextStep === 1 && isRoleAddress
          ? `${baseHint}（注：收件地址为企业采购/业务通用邮箱，请礼貌请对方协助转给负责该品类采购或技术评估的同事。）`
          : baseHint;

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
          profile: isRoleAddress
            ? {
                ...baseSeqProfile,
                outreachContext: '收件地址为企业通用角色邮箱，请先简短介绍核心产品并礼貌请求转交采购负责同事。',
              }
            : baseSeqProfile,
          approvedClaims: scopedClaims.map((c) => ({ id: c.id, category: c.category, claimText: c.claimText, product: c.product })),
          customer: richCustomerPayload,
          channel: { id: emailChannel.id, type: 'EMAIL', address: emailChannel.address },
          targetLanguage,
        });
        const created = await repo.createOutreachDraft(p, {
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
          evidenceClaimIds: scopedClaims.slice(0, 6).map((c) => c.id),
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
            ...messages.slice(-6).map((m) => ({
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
        const validIds = new Set(scopedClaims.map((c) => c.id));
        const evidenceIds = (generated.evidenceClaimIds ?? []).filter((cid) => validIds.has(cid));
        const created = await repo.createReplyDraft(p, {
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
          evidenceClaimIds: evidenceIds.length ? evidenceIds : [scopedClaims[0]!.id],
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
        riskTier: 'L2_BATCH',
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

      const canAutoSend =
        policy.mode === 'FULL_AUTOPILOT' &&
        !seqAiCtx?.forceApprovalMode &&
        (!policy.respectBuyerWorkHours || isBuyerWorkHours(customer.countryCode, now));
      if (policy.mode === 'FULL_AUTOPILOT' && seqAiCtx?.forceApprovalMode && seqAiCtx.forceApprovalReason) {
        approvalItem.riskTier = 'L3_REDLINE';
        approvalItem.chineseSummary = `[合规/VIP 护栏拦截：${seqAiCtx.forceApprovalReason}] ${approvalItem.chineseSummary}`;
      }

      if (canAutoSend) {
        try {
          await paceBeforeNextSend(deps, policy, batchSentCount);
          const res = await dispatchApprovalDraft(deps, p, companyId, approvalItem, policy);
          if (res.sent) {
            batchSentCount++;
            approvalItem.status = 'EXECUTED';
            approvalItem.decidedAt = nowIso;
            approvalItem.decidedBy = 'AUTOPILOT_L1';
            await saveApprovalItem(repo, p, companyId, approvalItem);
            await saveSequence(repo, p, companyId, {
              customerId: customer.id,
              customerName: customer.legalName,
              countryCode: customer.countryCode,
              channelId: emailChannel.id,
              status: nextStep >= seqMaxSteps ? 'COMPLETED' : 'ACTIVE',
              ...(isPostQuote
                ? { stage: 'POST_QUOTE' as const, ...(existingSeq?.quoteVersionId ? { quoteVersionId: existingSeq.quoteVersionId } : {}) }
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

      await saveApprovalItem(repo, p, companyId, approvalItem);
      pendingApprovalByCustomer.add(customer.id);
      summary.queuedForApproval++;
      summary.sequencesAdvanced++;
    }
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
  failed: Array<{ id: string; customerName: string; error: string }>;
}> {
  const { repository: repo } = deps;
  const policy = await getAutopilotPolicy(repo, p, companyId);
  const all = await listApprovalItems(repo, p, companyId);
  const seqs = await listSequences(repo, p, companyId);
  const seqMap = new Map(seqs.map((s) => [s.customerId, s]));
  const byId = new Map(all.map((item) => [item.id, item]));
  const nowIso = new Date().toISOString();
  const maxSteps = 1 + policy.sequenceOffsetsDays.length;

  let processed = 0;
  let executed = 0;
  let approved = 0;
  let rejected = 0;
  let learnedCount = 0;
  const failed: Array<{ id: string; customerName: string; error: string }> = [];

  for (const id of [...new Set(input.ids)]) {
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
      await paceBeforeNextSend(deps, policy, executed);
      const dispatch = await dispatchApprovalDraft(deps, p, companyId, item, policy);
      const next: AutopilotApprovalItem = {
        ...item,
        status: dispatch.sent ? 'EXECUTED' : 'APPROVED',
        decidedAt: nowIso,
        decidedBy: p.userId,
        ...(dispatch.sent ? {} : { executionError: dispatch.note }),
        revision: item.revision + 1,
      };
      await saveApprovalItem(repo, p, companyId, next);
      if (dispatch.sent) {
        executed++;
        if (item.sequenceStep) {
          const prevSeq = seqMap.get(item.customerId);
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
              ? { stage: 'POST_QUOTE' as const, ...(prevSeq?.quoteVersionId ? { quoteVersionId: prevSeq.quoteVersionId } : {}) }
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

  return { processed, executed, approved, rejected, learnedCount, failed };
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

  return {
    companyId,
    policy,
    mailReady: mailTransport !== 'NONE' && !circuitOpen,
    mailTransport,
    effectiveDailyCap: effectiveCap,
    assessmentDailyCap,
    ...(autonomyReadiness ? { autonomyReadiness } : {}),
    sentToday,
    bounceRatePct,
    circuitOpen,
    circuitReason,
    pendingApprovals: approvals.filter((a) => a.status === 'PENDING'),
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

        await ctx.step(`run-cycle-${round}`, () => runAutopilotCycle(deps, principal, input.companyId, `${ctx.runId}:r${round}`));

        await ctx.step(`maybe-digest-${round}`, async () => {
          const zone = await businessZone(deps.repository, principal, input.companyId);
          const nowDate = new Date();
          const today = businessDate(nowDate, zone);
          const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hour12: false }).format(nowDate));
          if (hour < policy.digestHour) return;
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

  const tenantRows = await args.pool.query<{ id: string }>(`SELECT id FROM tenants`);
  let checked = 0;
  let recovered = 0;

  for (const tenant of tenantRows.rows) {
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

    if (enabledCompanies.length === 0) continue;

    // 定位租户内有效负责人/管理员/运营成员作为执行主体
    const systemPrincipal: Principal = {
      tenantId: tenant.id,
      userId: '00000000-0000-4000-8000-000000000000',
      email: 'watchdog@firefly.local',
      role: 'OWNER',
    };
    const members = await args.repository.listTenantMembers(systemPrincipal).catch(() => []);
    const owner =
      members.find((m) => m.status === 'ACTIVE' && m.role === 'OWNER') ??
      members.find((m) => m.status === 'ACTIVE' && ['ADMIN', 'OPERATOR'].includes(m.role));
    if (!owner) continue;

    for (const item of enabledCompanies) {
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
  }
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
