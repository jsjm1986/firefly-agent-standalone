import { responseStrategy } from './response-strategy.js';
import { categoryMarkets } from './category-markets.js';
import { relationshipMonitor } from './care-plan.js';
import { supplyDiscoveryEvidence } from './supply-chain.js';
import { procurementMonitor, watchedNotices } from './procurement-watch.js';
import { reviewLead, reviewMarket, publicReview } from './source-review.js';
import { contactPolicies } from '../db/contact-policy.js';
import { leadTrails, saveTrails } from './purchase-trails.js';
import { sourceDate } from '@firefly/domain';
import { dailyBuyers, checkPlan } from './buyer-plan.js';
import { domainKey as buyerDomain } from '../db/customer-intake.js';
import { enterpriseSource } from './enterprise-brief.js';
import { resolveClaimProduct } from '../db/product-identity.js';
import { profilePassages } from './profile-passages.js';
import { assertContact } from '../db/customer-verification.js';
import { assessConversationInquiry } from '../conversations/inquiry-assessment.js';
import {
  attachProcurementContacts,
  noticeContacts,
  approvedResearchTerms,
  marketPublicEvidence,
  mergeProcurementBuyers,
  procurementBuyers,
  procurementMarketEvidence,
  procurementResearchEvidence,
  reuseProcurementEvidence,
  sellerPublicEvidence,
  type ProcurementReader,
} from './procurement-evidence.js';
import { defineProfileClarification, defineProfileGapReminder } from './profile-clarification.js';
import { profileProducts, profileReadiness, seriesFamilyOf } from './profile-readiness.js';
import { isTautologicalUseFact } from './use-fact-quality.js';
import { isHollowAfterStrip, stripMetaNarrative } from './meta-narrative-quality.js';
import { getPriceCatalog } from './autopilot.js';
import { PRODUCT_AI_SPEC_KIND } from './product-ai-spec.js';
import {
  attachAiDirectivesToProfile,
  buildCompanyAiExecutionContext,
  buildMarketSearchAiContext,
  buildOutreachReplyAiContext,
} from './ai-execution-context.js';
import { scheduleMarketPlaybooksAutoCompile } from './dossier-automation.js';
import { getMarketDiscoveryFrontier } from './discovery-frontier.js';
import type { ChatProvider } from '@firefly/harness';
import { combineSearchTerms, matchingTarget, normalizeMarketCountries, marketResearchScope, scopeText } from './market-selection.js';
import { mergeBuyerResearch } from './buyer-research.js';
import { buyerIdentity, buyerScope, discoveryFeedback } from './buyer-feedback.js';
import {
  BUYER_MATCH_TASK,
  BUYER_MATCH_WORKFLOW,
  buyerMatchingBlockers,
  buyerPreparationScope,
  reusableBuyerBatches,
} from './buyer-matching.js';
import { defineOutreachBatch } from './outreach-batch.js';
import { defineAutopilotOnceWorkflow, defineAutopilotWorkflow, type AutopilotDeps } from './autopilot.js';
import { defineFrontierExploreWorkflow, type DiscoveryFrontierDeps } from './discovery-frontier.js';
import { assertReplyCurrent, replyDraftId, reusableReply } from './reply-basis.js';
/**
 * v1 核心业务工作流定义。
 *
 * 所有外部读取/模型调用在 step 外可重复，所有写库副作用在 step 内，并把
 * ctx.stepIdempotencyKey(name) 放入审计 requestId / 模型元数据，便于重放排障。
 * 企业资料任务通过持久化信号接收归属确认与补交文件。
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { generateUseHypotheses, HYPOTHESIZED_USE_KIND, serializeHypotheses } from './use-hypotheses.js';
import { defineWorkflow, StepRetriesExhaustedError, type WorkflowContext, type WorkflowDefinition } from '@firefly/durable';
import {
  assertOpportunityCreateEligible,
  assertOpportunityEligible,
  buildGlobalDiscoveryPlan,
  countriesInScope,
  createTradeIntelligence,
  harvestGlobalBuyerSeeds,
  nationalProcurementProvider,
  ModelProviderError,
  verifyDiscoveryLeadsWithAuthority,
  type BuyerDnsResolver,
  type DeepSeekWebTools,
  type GlobalBuyerSeed,
  type GlobalDiscoveryCoverageItem,
  type GlobalDiscoveryPlan,
  type GlobalDiscoveryPlanInput,
  type ProcurementNotice,
  type ProcurementLookup,
  type PublicResearchTerm,
  deriveFollowUpSchedule,
  directory,
  inferOutreachLanguage,
  detectLetterLanguage,
  inferReplyLanguage,
  isAnboSpace,
  glassInsulatorArchiveScope,
  buyerLegalNameKey,
  buyerTypeMatches,
  buyerTypeIsUnverified,
  latestReplaceableDraftId,
  latestReplaceableReplyDraftId,
  permittedInput,
  privateCase,
  referenceBuyers,
  referenceMarket,
  schemas,
  selectedProviders,
  withinScope,
  type ModelGateway,
  type ScreenshotParseResult,
  type SourceContentExtractor,
} from '@firefly/domain';
import { AppError, type Principal } from '@firefly/shared';
import type {
  Conversation,
  Customer,
  CustomerChannel,
  DiscoveryLeadInput,
  EmailConnection,
  FollowUpPlan,
  ReplyDraft,
  Repository,
} from '../db/types.js';
import { chunkText, type WebsiteSourceFetcherLike } from '../routes/sources.js';
import { defineSourceIntake } from './source-intake.js';
import type { syncCompanyInbox } from '../routes/email-connections.js';
import { businessDate, businessZone, listTradeOrders, reviewTradeAmounts } from '../routes/trade-orders.js';
import {
  applicableClaims,
  draftEvidenceIds,
  assertCurrentClaimBasis,
  businessProfile,
  claimsForCustomer,
  marketFactsFingerprint,
  loadBusinessClaims,
  normalizedFactText,
} from '../db/profile-facts.js';

const actor = (tenantId: string, userId: string): Principal => ({ tenantId, userId, email: 'workflow@firefly.local', role: 'OWNER' });
function scopedSteps(ctx: WorkflowContext, prefix: string): WorkflowContext {
  return {
    runId: ctx.runId,
    tenantId: ctx.tenantId,
    step: (name, fn, options) => ctx.step(`${prefix}-${name}`, fn, options),
    stepIdempotencyKey: (name) => ctx.stepIdempotencyKey(`${prefix}-${name}`),
    sleep: (ms) => ctx.sleep(ms),
    waitSignal: (name, options) => ctx.waitSignal(`${prefix}-${name}`, options),
    signalHandled: (name) => ctx.signalHandled(`${prefix}-${name}`),
    isCancelled: () => ctx.isCancelled(),
  };
}
const base = z.object({ companyId: z.string().uuid(), userId: z.string().uuid(), threadId: z.string().uuid().optional() });
const meta = z.object({ modelProvider: z.string(), modelName: z.string(), modelMode: z.string() });
type Loose = Record<string, unknown>;
const arr = (value: unknown): Loose[] => (Array.isArray(value) ? (value as Loose[]) : []);
const obj = (value: unknown): Loose => (typeof value === 'object' && value !== null ? (value as Loose) : {});
const strArr = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);
const modelMeta = (value: unknown): z.infer<typeof meta> => {
  const row = obj(value);
  // 网关契约（ModelProvenance）把溯源信息放在顶层 provider/model/mode；
  // 兼容早期 meta 嵌套形状，最后回落 unknown。
  const direct = meta.safeParse({ modelProvider: row['provider'], modelName: row['model'], modelMode: row['mode'] });
  if (direct.success) return direct.data;
  const parsed = meta.safeParse(row['meta']);
  return parsed.success ? parsed.data : { modelProvider: 'unknown', modelName: 'unknown', modelMode: 'live' };
};

/** zod 校验失败的统一中文错误（details 保留 path/message 供排障）。 */
const invalidModelOutput = (entity: string, issues: Array<{ path: PropertyKey[]; message: string }>): AppError =>
  new AppError(502, 'MODEL_OUTPUT_INVALID', `${entity}结果结构不完整，请重试`, {
    issues: issues.slice(0, 3).map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message })),
  });

/** 递归按 key 排序的规范化 JSON（用于指纹计算，与键序无关）。 */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const row = value as Loose;
    return `{${Object.keys(row)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};
const fingerprintOf = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');

/** Zoho 同步邮件（fetcher 已纯文本化正文）。 */
export type EmailSyncMail = {
  messageId: string;
  folderId?: string;
  fromAddress: string;
  subject?: string;
  text: string;
  /** ISO 时间；缺省回落到同步时刻。 */
  receivedAt?: string;
};
export type EmailSyncFetchResult = {
  messages: EmailSyncMail[];
  /** 步进式游标：下一轮同步从该位置继续；null 表示不推进。 */
  nextCursor: string | null;
  /** 内容读取失败的 messageId（fetcher 内部分页/正文失败已降级时上报）。 */
  failures?: string[];
};
/**
 * Zoho API 调用封装（可注入）。生产装配应以解密后的令牌调用 Zoho Mail API；
 * 令牌缺失/失效时必须抛中文错误（如「企业邮箱授权已失效，请重新连接」）。
 */
export type EmailSyncFetcher = (args: {
  connection: EmailConnection;
  cursor: string | null;
  limit: number;
}) => Promise<EmailSyncFetchResult>;

export type WorkflowDeps = {
  repository: Repository;
  modelGateway: ModelGateway;
  /** 截图视觉解析器（旧系统语义：DeepSeek 视觉模型）；缺省时回退 modelGateway.parseConversationScreenshot。 */
  screenshotParser?: { parse(input: { mimeType: string; data: Buffer }): Promise<ScreenshotParseResult> };
  /** Zoho 同步 fetcher（可注入）；未配置时 email_sync 以中文错误显式失败。 */
  emailSyncFetcher?: EmailSyncFetcher;
  syncInbox?: (principal: Principal, companyId: string, requestId: string) => ReturnType<typeof syncCompanyInbox>;
  scheduleInbox?: (principal: Principal, companyId: string, subscription: string, dueAt: string) => Promise<unknown>;
  /** 上传存储读取（screenshot_parse 的 imageRef 解析用）。 */
  uploadStorage?: { get(key: string): Promise<Buffer> };
  materials?: Omit<Parameters<typeof defineSourceIntake>[0], 'repository'>;
  scheduleProfileReminder?: Parameters<typeof defineProfileClarification>[0]['scheduleProfileReminder'];
  websiteSourceFetcher?: WebsiteSourceFetcherLike;
  tradeIntelligence?: Pick<ReturnType<typeof createTradeIntelligence>, 'officialMarket'>;
  publicProcurement?: ProcurementReader;
  /** 私有案例租户 id：命中时复盘聚合剔除演练数据（对齐旧 privateCase 语义）。 */
  privateTenantId?: string;
  /** 全自动外贸托管依赖（提供时注册 autopilot_cycle 工作流）。 */
  autopilot?: AutopilotDeps;
  /** 全球勘探依赖（提供时注册 frontier_explore_round 工作流）。 */
  discoveryFrontier?: DiscoveryFrontierDeps;
  /** 可选真实大模型：供事件驱动的 AI 作业档案自动深度编译使用。 */
  chatProvider?: ChatProvider;
  /** 是否启用生产态跨行业全球权威种子扫描与发现期 DNS/HTTPS 验真（测试默认关闭，除非显式注入 fetcher/dns）。 */
  enableLiveGlobalDiscovery?: boolean;
  globalDiscoveryFetch?: typeof fetch;
  globalDiscoveryDns?: Pick<BuyerDnsResolver, 'resolveMx'>;
  deepseekWebTools?: DeepSeekWebTools;
};

/** 内容生成的严格业务参数（对齐旧 content 路由 createSchema）。 */
const contentSpec = z.object({
  format: z.enum(['VIDEO', 'IMAGE', 'ARTICLE']),
  platform: z.enum(['LINKEDIN', 'FACEBOOK', 'WEBSITE', 'EXHIBITION']),
  audience: z.string().min(2).max(200),
  targetLanguage: z.string().min(2).max(60),
  assetIds: z.array(z.string().uuid()).min(1).max(12),
  operatorBrief: z.string().max(2000).default(''),
});
const relocalizeSpec = z.object({ chineseTitle: z.string().min(1).max(180), chineseBody: z.string().min(1).max(8000) });

/** 邮箱地址规范化（逐行移植旧系统 email-connections 路由）。 */
const normalizedAddress = (value: unknown): string =>
  (String(value ?? '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? '').toLowerCase();

/** 商机协同任务类型（与 PG 枚举 opportunity_task_type 一致，见 007_opportunity_collaboration.sql）。 */
const OPPORTUNITY_TASK_TYPES = new Set(['DECISION_CHAIN_ENRICH', 'TECHNICAL_REVIEW', 'COMMERCIAL_REVIEW', 'DOCUMENT_PREP', 'MEETING_PREP']);

/** 比率（百分比一位小数）；分母为 0 返回 null —— 逐行移植旧系统 reviews 路由。 */
const rate = (n: number, d: number): number | null => (d ? Math.round((n / d) * 1000) / 10 : null);

export type ReviewAggregate = {
  metrics: Loose;
  buyerSegments: Loose[];
  channelPerformance: Loose[];
  rawStageLosses: Array<{ stage: string; count: number }>;
  limitations: string[];
};

/**
 * 复盘数据装配 —— 逐行语义移植旧系统 `routes/reviews.js` 的 collect()：
 * 获客/客户/触达/会话/跟进/商机全量按周期聚合，私有案例租户剔除演练数据（EXERCISE/.invalid）。
 * 口径说明原样保留在 limitations 中。
 */
async function collectReviewAggregate(
  repository: Repository,
  principal: Principal,
  companyId: string,
  start: string,
  end: string,
  isPrivateCase: boolean,
): Promise<ReviewAggregate> {
  const inside = (value: string | null | undefined): boolean => typeof value === 'string' && value >= start && value <= end;
  const jobs = (await repository.listCompanyDiscoveryJobs(principal, companyId)).filter((x) => inside(x.createdAt));
  const leadLists = await Promise.all(jobs.map((x) => repository.listDiscoveryLeads(principal, x.id)));
  const operatingRecord = (x: { profile: unknown; domain: string | null }): boolean =>
    !isPrivateCase || (obj(x.profile)['sourceType'] !== 'EXERCISE' && !x.domain?.endsWith('.invalid'));
  const uniqueLeads = new Map(
    leadLists
      .flat()
      .filter(operatingRecord)
      .map((x) => [x.dedupeKey, x]),
  );
  const allCustomers = (await repository.listCustomers(principal, companyId)).filter(operatingRecord);
  const operatingIds = new Set(allCustomers.map((customer) => customer.id));
  const newCustomers = allCustomers.filter((x) => inside(x.createdAt));
  const draftLists = await Promise.all(allCustomers.map((x) => repository.listOutreachDrafts(principal, x.id)));
  const executed = draftLists.flat().filter((x) => x.status === 'EXECUTED' && x.executedAt && inside(x.executedAt));
  const reachedIds = new Set(executed.map((x) => x.customerId));
  const conversations = (await repository.listConversations(principal, companyId)).filter((x) => operatingIds.has(x.customerId));
  const messageLists = await Promise.all(
    conversations.map(async (conversation) => ({
      conversation,
      messages: (await repository.listConversationMessages(principal, conversation.id)).filter((x) => inside(x.occurredAt)),
    })),
  );
  const outboundAt = new Map<string, string>();
  const remember = (id: string, time: string): void => {
    if (!outboundAt.has(id) || time < outboundAt.get(id)!) outboundAt.set(id, time);
  };
  for (const draft of executed) remember(draft.customerId, draft.executedAt!);
  for (const message of messageLists.flatMap((x) => x.messages)) {
    if (message.direction === 'OUTBOUND') {
      reachedIds.add(message.customerId);
      remember(message.customerId, message.occurredAt);
    }
  }
  const replyAt = new Map<string, string>();
  for (const message of messageLists.flatMap((x) => x.messages)) {
    if (
      message.direction === 'INBOUND' &&
      outboundAt.has(message.customerId) &&
      message.occurredAt > outboundAt.get(message.customerId)! &&
      (!replyAt.has(message.customerId) || message.occurredAt < replyAt.get(message.customerId)!)
    ) {
      replyAt.set(message.customerId, message.occurredAt);
    }
  }
  const inboundIds = new Set(replyAt.keys());
  const messagedIds = new Set(messageLists.flatMap((x) => x.messages.map((m) => m.customerId)));
  const followUps = (await repository.listFollowUpPlans(principal, companyId)).filter(
    (x) => operatingIds.has(x.customerId) && inside(x.createdAt),
  );
  const followIds = new Set(followUps.map((x) => x.customerId));
  const opportunities = (await repository.listOpportunities(principal, companyId)).filter(
    (x) => operatingIds.has(x.customerId) && (inside(x.createdAt) || inside(x.updatedAt)),
  );
  const created = opportunities.filter((x) => inside(x.createdAt));
  const opportunityIds = new Set(created.map((x) => x.customerId));
  const qualifiedIds = new Set(
    created.filter((x) => replyAt.has(x.customerId) && replyAt.get(x.customerId)! <= x.createdAt).map((x) => x.customerId),
  );
  const discoveredIds = new Set([...uniqueLeads.values()].map((x) => x!.id));
  const fromDiscovery = newCustomers.filter((x) => x.sourceLeadId && discoveredIds.has(x.sourceLeadId)).length;
  const newReached = newCustomers.filter((x) => outboundAt.has(x.id) && outboundAt.get(x.id)! >= x.createdAt).length;
  const activeCustomerIds = new Set([...newCustomers.map((x) => x.id), ...reachedIds, ...messagedIds, ...followIds, ...opportunityIds]);
  const customers = allCustomers.filter((x) => activeCustomerIds.has(x.id));
  const customerIds = new Set(customers.map((x) => x.id));
  const repliedIds = new Set([...inboundIds].filter((id) => customerIds.has(id)));
  const won = opportunities.filter((x) => x.status === 'WON').length;
  const lost = opportunities.filter((x) => x.status === 'LOST').length;
  const zone = await businessZone(repository, principal, companyId);
  const fromDay = businessDate(new Date(start), zone);
  const toDay = businessDate(new Date(end), zone);
  const orders = (await listTradeOrders(repository, principal, companyId, toDay)).filter((order) => operatingIds.has(order.customerId));
  const orderEntries = orders
    .flatMap((order) => order.entries.map((entry) => ({ entry, order })))
    .filter(({ entry }) => entry.occurredOn >= fromDay && entry.occurredOn <= toDay);
  const tradeAmounts = reviewTradeAmounts(orders, start, end, zone);
  const metrics: Loose = {
    discovered: uniqueLeads.size,
    collected: newCustomers.length,
    discoveryCollected: fromDiscovery,
    newOwnCustomers: newCustomers.filter((x) => obj(x.profile)['sourceType'] === 'OWN').length,
    activeAccounts: customers.length,
    existingAccountsActive: Math.max(0, customers.length - newCustomers.length),
    portfolioTotal: allCustomers.length,
    outreachExecuted: reachedIds.size,
    customersReplied: repliedIds.size,
    customersInFollowUp: followIds.size,
    opportunitiesCreated: created.length,
    opportunitiesActive: opportunities.filter((x) => ['ACTIVE', 'ON_HOLD'].includes(x.status)).length,
    won,
    lost,
    confirmedOrders: orders.filter((order) => inside(order.createdAt)).length,
    ordersShipped: new Set(orderEntries.filter(({ entry }) => entry.type === 'SHIPMENT' && entry.final).map(({ order }) => order.id)).size,
    recordedPayments: orderEntries.filter(({ entry }) => entry.type === 'PAYMENT').length,
    ...(tradeAmounts.length ? { tradeAmounts } : {}),
    repurchaseFollowUps: new Set(orderEntries.filter(({ entry }) => entry.type === 'REPURCHASE').map(({ order }) => order.id)).size,
    rates: {
      discoveryToCollection: rate(fromDiscovery, uniqueLeads.size),
      collectionToOutreach: rate(newReached, newCustomers.length),
      outreachToReply: rate(repliedIds.size, reachedIds.size),
      replyToOpportunity: rate(qualifiedIds.size, repliedIds.size),
      opportunityToWon: rate(created.filter((x) => x.status === 'WON').length, created.length),
    },
    unavailableMetrics: ['邮件送达率', '邮件打开率', '社媒已读率', tradeAmounts.length ? '未登记订单的成交金额' : '成交金额'],
  };
  const segmentNames = [...new Set(customers.map((x) => x.buyerType))];
  const buyerSegments = segmentNames
    .map((name) => {
      const ids = new Set(customers.filter((x) => x.buyerType === name).map((x) => x.id));
      return {
        name,
        customers: ids.size,
        outreach: [...reachedIds].filter((id) => ids.has(id)).length,
        replies: [...repliedIds].filter((id) => ids.has(id)).length,
        opportunities: [...opportunityIds].filter((id) => ids.has(id)).length,
      };
    })
    .sort((a, b) => b.customers - a.customers);
  const channels = ['EMAIL', 'LINKEDIN', 'FACEBOOK', 'WHATSAPP', 'WEBSITE'];
  const channelPerformance = channels
    .map((channel) => {
      const first = new Map<string, string>();
      for (const draft of executed.filter((x) => x.channelType === channel)) {
        if (!first.has(draft.customerId) || draft.executedAt! < first.get(draft.customerId)!)
          first.set(draft.customerId, draft.executedAt!);
      }
      const all = messageLists.flatMap((x) => x.messages).filter((m) => m.channelType === channel);
      for (const message of all.filter((m) => m.direction === 'OUTBOUND')) {
        if (!first.has(message.customerId) || message.occurredAt < first.get(message.customerId)!)
          first.set(message.customerId, message.occurredAt);
      }
      const replied = new Set(
        all
          .filter((m) => m.direction === 'INBOUND' && first.has(m.customerId) && m.occurredAt > first.get(m.customerId)!)
          .map((m) => m.customerId),
      );
      return { channel, outboundCustomers: first.size, repliedCustomers: replied.size, replyRate: rate(replied.size, first.size) };
    })
    .filter((x) => x.outboundCustomers);
  const rawStageLosses = [
    { stage: '发现→采集', count: Math.max(0, (metrics['discovered'] as number) - fromDiscovery) },
    { stage: '采集→触达', count: Math.max(0, (metrics['collected'] as number) - newReached) },
    { stage: '触达→回复', count: Math.max(0, (metrics['outreachExecuted'] as number) - (metrics['customersReplied'] as number)) },
    { stage: '回复→商机', count: Math.max(0, (metrics['customersReplied'] as number) - (metrics['opportunitiesCreated'] as number)) },
    { stage: '商机尚未成交', count: Math.max(0, (metrics['opportunitiesCreated'] as number) - won - lost) },
  ];
  return {
    metrics,
    buyerSegments,
    channelPerformance,
    rawStageLosses,
    limitations: [
      '回复率按期内已外发客户去重，回复必须晚于外发。新建商机按建立日期归属。',
      '时间窗口统计窗口内发生的活动，同时保留更早建立客户的持续跟进，不按新建时间切断客户旅程。',
      '渠道回复率只统计同一渠道的真实入站回复，不把跨渠道回复强行归因。',
      '当前商机成交仅以明确WON状态计算，报价不计入成交。',
      '样本量较小时仅用于内部方向判断，不代表行业基准。',
    ],
  };
}

export function createWorkflowDefinitions(deps: WorkflowDeps): Array<WorkflowDefinition<unknown, unknown>> {
  const repository = deps.repository;
  const gateway = deps.modelGateway;
  const tradeIntelligence = deps.tradeIntelligence ?? createTradeIntelligence();
  const lookupProcurement = async (scope: Loose, countryCodes: string[], publicTerms?: PublicResearchTerm[]) => {
    const reader = deps.publicProcurement;
    const product = scopeText(scope['product']);
    if (!reader || !product || !countryCodes.length) return { procurementNotices: [], procurementCoverage: [] };
    const cpvCode = scopeText(scope['cpvCode']);
    const explicitTerms = obj(scope['procurementKeywords']);
    const markets = [...new Set(countryCodes)];
    const inspect = async (countryCode: string, translated?: string): Promise<ProcurementLookup> => {
      const provider = nationalProcurementProvider(countryCode);
      if (!provider) return { countryCode, provider, status: 'UNSUPPORTED_COUNTRY', notices: [] };
      const keyword = scopeText(explicitTerms[countryCode]) || scopeText(scope['procurementKeyword']) || translated;
      try {
        const input = { countryCode, product, ...(cpvCode ? { cpvCode } : {}), ...(keyword ? { procurementKeyword: keyword } : {}) };
        const coverage = reader.inspect
          ? await reader.inspect(input)
          : await (async (): Promise<ProcurementLookup> => {
              const notices = await reader.search(input);
              return { countryCode, provider, status: notices.length ? 'FOUND' : 'EMPTY', notices };
            })();
        return {
          ...coverage,
          notices: coverage.notices.filter((notice) => notice.countryCode === countryCode),
          ...(keyword ? { keywordSource: translated === keyword ? 'TRANSLATED' : 'CONFIRMED' } : {}),
        };
      } catch {
        return { countryCode, provider, status: 'UNAVAILABLE', notices: [] };
      }
    };
    // 独立通道与本地平台并行，避免单次查询超时累加。翻译后再补查无当地词的来源。
    const supplemental = (countryCode: string, provider: 'WORLD_BANK' | 'COMPRAS_BR', translated?: string): Promise<ProcurementLookup> => {
      const read = provider === 'WORLD_BANK' ? reader.inspectProjects : reader.inspectCompras;
      const keyword = scopeText(explicitTerms[countryCode]) || scopeText(scope['procurementKeyword']) || translated;
      return Promise.resolve()
        .then(() => read!.call(reader, { countryCode, product, ...(keyword ? { procurementKeyword: keyword } : {}) }))
        .then((r) => ({ ...r, notices: r.notices.filter((n) => n.countryCode === countryCode && n.provider === provider) }))
        .catch(() => ({ countryCode, provider, status: 'UNAVAILABLE' as const, notices: [] }));
    };
    const lookups: ProcurementLookup[] = [];
    for (let index = 0; index < markets.length; index += 6) {
      lookups.push(
        ...(await Promise.all(
          markets
            .slice(index, index + 6)
            .flatMap((code) => [
              inspect(code),
              ...(reader.inspectProjects ? [supplemental(code, 'WORLD_BANK')] : []),
              ...(reader.inspectCompras && code === 'BR' ? [supplemental(code, 'COMPRAS_BR')] : []),
            ]),
        )),
      );
    }
    const missing = lookups.filter((lookup) => lookup.status === 'KEYWORD_REQUIRED');
    if (publicTerms && missing.length && gateway.translateProcurementTerms) {
      const translated = await gateway
        .translateProcurementTerms({
          product,
          publicTerms,
          countryCodes: [...new Set(missing.map(({ countryCode }) => countryCode))],
        })
        .catch(() => ({}) as Record<string, string>);
      for (let index = 0; index < lookups.length; index += 6) {
        const batch = lookups.slice(index, index + 6);
        const checked = await Promise.all(
          batch.map((lookup) =>
            lookup.status === 'KEYWORD_REQUIRED' && translated[lookup.countryCode]
              ? lookup.provider === 'WORLD_BANK' || lookup.provider === 'COMPRAS_BR'
                ? supplemental(lookup.countryCode, lookup.provider, translated[lookup.countryCode])
                : inspect(lookup.countryCode, translated[lookup.countryCode])
              : lookup,
          ),
        );
        lookups.splice(index, checked.length, ...checked);
      }
    }
    // 联邦开放数据与 PNCP 共用原公告。保留更具体的物料证据，撤销和冲突优先处理。
    const byUrl = new Map<string, ProcurementNotice>();
    for (const row of lookups.flatMap((item) => item.notices)) {
      const key = row.countryCode + '|' + row.sourceUrl;
      const prior = byUrl.get(key);
      if (!prior) {
        byUrl.set(key, row);
        continue;
      }
      const primary = prior.relevance === 'PRODUCT' ? prior : row;
      const secondary = primary === prior ? row : prior;
      const deadline = primary.submissionDeadline || secondary.submissionDeadline;
      const stages = [primary.stage, secondary.stage];
      const conflict =
        primary.submissionDeadline && secondary.submissionDeadline && primary.submissionDeadline !== secondary.submissionDeadline;
      byUrl.set(key, {
        ...primary,
        ...(deadline ? { submissionDeadline: deadline } : {}),
        stage: stages.includes('CANCELLED')
          ? 'CANCELLED'
          : stages.includes('RESULT')
            ? 'RESULT'
            : stages.includes('CLOSED')
              ? 'CLOSED'
              : conflict ||
                  (primary.buyerRegistration && secondary.buyerRegistration && primary.buyerRegistration !== secondary.buyerRegistration)
                ? 'UNKNOWN'
                : primary.stage,
        ...(secondary.projectContacts?.length && !primary.projectContacts?.length ? { projectContacts: secondary.projectContacts } : {}),
      });
    }
    return {
      procurementNotices: [...byUrl.values()],
      procurementCoverage: lookups.map(({ notices, ...lookup }) => ({ ...lookup, resultCount: notices.length })),
    };
  };
  const enrichProcurementScope = (scope: Loose, aiSearchCtx: Awaited<ReturnType<typeof buildMarketSearchAiContext>>): Loose => {
    const existingKeywords = obj(scope['procurementKeywords']);
    const mergedKeywords: Record<string, unknown> = { ...existingKeywords };
    for (const pb of aiSearchCtx.playbooks) {
      if ((pb.mode === 'llm' || pb.userEditedFields.includes('searchDirectives')) && pb.searchDirectives.localKeywords[0]) {
        if (!scopeText(mergedKeywords[pb.countryCode])) {
          mergedKeywords[pb.countryCode] = pb.searchDirectives.localKeywords[0];
        }
      }
    }
    return {
      ...scope,
      ...(!scopeText(scope['cpvCode']) && aiSearchCtx.cpvCodes[0] ? { cpvCode: aiSearchCtx.cpvCodes[0] } : {}),
      ...(Object.keys(mergedKeywords).length ? { procurementKeywords: mergedKeywords } : {}),
    };
  };
  const marketProcurement = (scope: Loose, analysis?: Loose, publicTerms?: PublicResearchTerm[]) =>
    lookupProcurement(
      scope,
      [...(countriesInScope(scope) ?? strArr(arr(analysis?.['priorityCountries']).map((row) => row['countryCode'])))],
      publicTerms,
    );
  const profileAnalysis = defineWorkflow({
    name: 'profile_analysis',
    inputSchema: base.extend({
      profileId: z.string().uuid().optional(),
    }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        const [company, sources, chunks] = await Promise.all([
          repository.getCompany(p, input.companyId),
          repository.listSources(p, input.companyId),
          repository.listSourceChunks(p, input.companyId),
        ]);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
        const fetcher = deps.websiteSourceFetcher;
        const facts = await loadBusinessClaims(repository, p, input.companyId, undefined, 'working');
        const latestProfile = await repository
          .getLatestProfile(p, input.companyId)
          .then((v) => v ?? undefined)
          .catch(() => undefined);
        const products = profileProducts(facts);
        const incomplete = products.filter((product) => {
          const readiness = profileReadiness(facts, product, seriesFamilyOf(latestProfile, product));
          return !readiness.hasProduct || !readiness.hasUse || !readiness.hasScopedCertificate;
        });
        const warnings: string[] = [];
        if (
          fetcher &&
          company.websiteUrl &&
          !sources.some((source) => source.kind === 'website' && source.sourceUrl === company.websiteUrl)
        ) {
          if (!products.length || incomplete.length) {
            const page = await fetcher.fetch(company.websiteUrl).catch(() => null);
            if (!page) {
              warnings.push('本次未能读取已登记的企业官网。已保留现有资料，请核对网址或补交产品目录和证书原件。');
              await repository.appendAudit(p, {
                action: 'PROFILE_PUBLIC_SOURCE_FAILED',
                entityType: 'company',
                entityId: company.id,
                requestId: ctx.stepIdempotencyKey('load-context'),
                after: { reason: 'WEBSITE_UNAVAILABLE' },
              });
            }
            if (page) {
              const source = await repository.createSource(
                p,
                {
                  companyId: input.companyId,
                  kind: 'website',
                  title: page.title,
                  sourceUrl: page.canonicalUrl,
                  mimeType: 'text/html',
                  extractedText: page.text,
                  sha256: createHash('sha256')
                    .update(page.canonicalUrl + '\n' + page.text)
                    .digest('hex'),
                },
                chunkText(page.text),
              );
              if (!sources.some((item) => item.id === source.id)) {
                sources.push(source);
                chunks.push(...(await repository.listSourceChunks(p, input.companyId)).filter((part) => part.sourceId === source.id));
              }
              await repository.appendAudit(p, {
                action: 'PROFILE_PUBLIC_SOURCE_SUPPLEMENTED',
                entityType: 'source_document',
                entityId: source.id,
                requestId: ctx.stepIdempotencyKey('load-context'),
                after: { sourceUrl: source.sourceUrl },
              });
            }
          }
        }
        const eligible = sources.filter(enterpriseSource);
        if (!eligible.length) throw new AppError(409, 'SOURCE_REQUIRED', '请先上传并解析企业资料，再生成企业画像');
        // chunks 必须按排除后的 source ids 过滤（新系统修正项，旧系统同款缺陷不修）：
        // case-index/客户研究/项目与报价 属私有资料，其文本块不得进入画像模型输入——
        // 修复前 chunks 全量拼接，三类私有内容虽被 sources 排除却仍经 sourceText 进模型。
        const eligibleIds = new Set(eligible.map((src) => src.id));
        const eligibleChunks = chunks.filter((item) => eligibleIds.has(item.sourceId));
        const sourceText = eligibleChunks.map((item) => item.content).join('\n\n');
        return { company, sources: eligible, chunks: eligibleChunks, sourceText, incomplete, warnings, existingProducts: products };
      });
      const generated = await ctx.step('call-model', async () =>
        gateway.generateEnterpriseProfile({
          company: loaded.company,
          sources: loaded.sources,
          sourceText: loaded.sourceText,
          passages: profilePassages(loaded.chunks, loaded.incomplete ?? []),
        } as never),
      );
      const persisted = await ctx.step('validate-persist', async () => {
        let tautologicalUsesDropped = 0;
        let metaNarrativesStripped = 0;
        const m = modelMeta(generated);
        const allowedSources = new Set(loaded.sources.map((source) => source.id));
        const generatedProfile = obj(obj(generated)['profile']);
        const seriesRows = arr(generatedProfile['productSeries']);
        const seriesProducts = seriesRows.flatMap((row) => {
          const value = obj(row)['product'];
          return typeof value === 'string' && value.trim() ? [value.trim()] : [];
        });
        const coreNames = arr(generatedProfile['coreProducts']).flatMap((row) => {
          const value = obj(row)['nameZh'];
          return typeof value === 'string' && value.trim() ? [value.trim()] : [];
        });
        const registry = [...seriesProducts, ...coreNames];
        const result = await repository.createProfile(p, {
          id: input.profileId ?? ctx.runId,
          companyId: input.companyId,
          modelProvider: m.modelProvider,
          modelName: m.modelName,
          modelMode: m.modelMode,
          profile: obj(obj(generated)['profile']),
          claims: arr(obj(generated)['claims']).flatMap((claim) => {
            const claimText = String(claim['claimText'] ?? claim['text'] ?? '').trim();
            if (!claimText) return [];
            // 零信息重言式质量闸（联恺案防线）：「X 用于 X 场景」类事实携带零商业信息，
            // 机械切除不入库——守卫比提示词长寿，提取管道无论如何演进此闸不退化。
            if (String(claim['category'] ?? '').toLowerCase() === 'application' && isTautologicalUseFact(claimText)) {
              tautologicalUsesDropped += 1;
              return [];
            }
            // 元叙述括注剥离（1.3②）：证据强度注解属 intelligenceItems/knowledgeGaps 职责，
            // 嵌在事实文本里污染全部下游消费——剥除括注保留事实本体；空壳整条弃置。
            const stripped = stripMetaNarrative(claimText);
            if (stripped.strippedCount > 0) {
              metaNarrativesStripped += stripped.strippedCount;
              if (isHollowAfterStrip(stripped.text)) return [];
            }
            const cleanedText = stripped.text;
            const sourceId =
              typeof claim['evidenceSourceId'] === 'string' && allowedSources.has(claim['evidenceSourceId'])
                ? claim['evidenceSourceId']
                : undefined;
            const category = String(claim['category'] ?? 'GENERAL');
            const rawProduct = scopeText(claim['product']).slice(0, 200);
            const product = rawProduct
              ? resolveClaimProduct(rawProduct, registry, loaded.existingProducts ?? []).slice(0, 200)
              : rawProduct;
            let excerpt = scopeText(claim['evidenceExcerpt']).slice(0, 600);
            const parts = sourceId ? loaded.chunks.filter((part) => part.sourceId === sourceId) : [];
            const isAnswer = loaded.sources.some((s) => s.id === sourceId && s.title.startsWith('企业画像对话补充'));
            const labeledUse =
              /^(主要用途|产品用途|服务场景|应用场景)[:：].{2,}$/.test(excerpt) &&
              category.toLowerCase() === 'application' &&
              parts.some((part) => part.content.split(/\r?\n/).some((line) => line.trim() === excerpt));
            let anchor =
              labeledUse ||
              excerpt.length >= 12 ||
              (isAnswer && excerpt.length >= 2 && parts.some((part) => part.content.trim() === excerpt))
                ? parts.find((part) => normalizedFactText(part.content).includes(normalizedFactText(excerpt)))
                : undefined;
            // 简短条款只有在原文中逐字出现、且主张与引文完全相同时，才扩展到同一行供复核。
            if (!anchor && excerpt.length >= 8 && normalizedFactText(excerpt) === normalizedFactText(cleanedText)) {
              for (const part of parts) {
                const line = part.content.split(/\r?\n/).find((row) => row.includes(excerpt) && row.length >= 12 && row.length <= 600);
                if (!line) continue;
                excerpt = line.trim();
                anchor = part;
                break;
              }
            }
            // 手工填写的产品字段可以很短。只接受同一来源、整行标注且产品值完全一致的原文。
            if (!anchor && product.length >= 2 && /^(?:core_product|product|主营产品|核心产品)$/i.test(category)) {
              for (const part of parts) {
                const labeled = part.content
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .find((line) => {
                    const value = line.match(/^(?:主营产品|核心产品|产品名称|主营服务|服务名称|产品或服务)\s*[:：]\s*(.+)$/)?.[1];
                    return value && normalizedFactText(value) === normalizedFactText(product);
                  });
                if (!labeled) continue;
                excerpt = labeled;
                anchor = part;
                break;
              }
            }
            return [
              {
                category,
                claimText: cleanedText,
                confidence: Number(claim['confidence'] ?? 0.8),
                sensitive: Boolean(claim['sensitive']),
                ...(sourceId ? { evidenceSourceId: sourceId } : {}),
                ...(anchor ? { evidenceExcerpt: excerpt, evidenceOrdinal: anchor.ordinal } : {}),
                ...(product ? { product } : {}),
                ...(typeof claim['factKey'] === 'string' && claim['factKey'].trim()
                  ? { factKey: claim['factKey'].trim().slice(0, 200) }
                  : {}),
                ...(z.iso.date().safeParse(claim['expiresOn']).success ? { expiresOn: claim['expiresOn'] } : {}),
              },
            ];
          }),
        } as never);
        await repository.appendAudit(p, {
          action: 'WORKFLOW_PROFILE_ANALYSIS',
          entityType: 'profile_version',
          entityId: result.profile.id,
          requestId: ctx.stepIdempotencyKey('validate-persist'),
          after: {
            version: result.profile.version,
            claimCount: result.claims.length,
            ...(tautologicalUsesDropped ? { tautologicalUsesDropped } : {}),
            ...(metaNarrativesStripped ? { metaNarrativesStripped } : {}),
          },
        });
        return result;
      });
      const threadId = input.threadId;
      const materials = deps.materials;
      const clarificationRunId =
        threadId && materials?.startClarification
          ? await ctx.step('offer-profile-clarification', async () => {
              const thread = await materials.harnessStore.getThread(threadId);
              if (thread?.tenantId !== ctx.tenantId || thread.companyId !== input.companyId || thread.status !== 'active') return;
              return materials.startClarification!(p, { companyId: input.companyId, threadId, profileId: persisted.profile.id });
            })
          : undefined;
      // 批次 C 差异标注（方案 5.2）：重复摄入明确标注变化——继承在案（不重审）与新增分别计数，
      // 用户可见「这次变了什么」而非面对全量列表无从分辨。
      const diff = {
        added: persisted.claims.filter((claim) => !(claim as { inheritedFrom?: string }).inheritedFrom).length,
        inherited: persisted.claims.filter((claim) => Boolean((claim as { inheritedFrom?: string }).inheritedFrom)).length,
      };
      // 批次 C 增强层（方案 5.1）：缺用途产品触发推测用途生成——持久化独立隔离层（HYPOTHESIZED_USE），
      // 供澄清提问变形确认式。模型成本门控：仅在有缺口且 chatProvider 可用时执行；失败诚实静默（推测非必需）。
      if (deps.chatProvider) {
        try {
          const { profileProducts, profileReadiness, seriesFamilyOf } = await import('./profile-readiness.js');
          const { loadBusinessClaims } = await import('../db/profile-facts.js');
          const workingClaims = await loadBusinessClaims(repository, p, input.companyId, undefined, 'working').catch(() => []);
          const products = profileProducts(workingClaims, persisted.profile);
          const missingUse = products.filter((name) => {
            const readiness = profileReadiness(workingClaims, name, seriesFamilyOf(persisted.profile, name));
            return readiness.hasProduct && !readiness.hasUse;
          });
          if (missingUse.length > 0) {
            const company = await repository.getCompany(p, input.companyId).catch(() => null);
            const hypotheses = await generateUseHypotheses({
              chatProvider: deps.chatProvider,
              products: missingUse,
              enterpriseContext: `${company?.legalName ?? ''} ${company?.industry ?? ''}`.trim(),
            });
            if (hypotheses.length > 0) {
              await repository.updateWorkspaceRecord(
                p,
                input.companyId,
                HYPOTHESIZED_USE_KIND,
                'latest',
                serializeHypotheses(hypotheses) as never,
              );
            }
          }
        } catch {
          // 推测生成失败不阻断摄入主流程——推测只是澄清弹药，非必需产物
        }
      }
      return {
        profile: persisted.profile,
        claims: persisted.claims,
        diff,
        warnings: loaded.warnings ?? [],
        ...(clarificationRunId ? { clarificationRunId } : {}),
      };
    },
  });

  const marketResearch = defineWorkflow({
    name: 'market_research',
    inputSchema: base.extend({ scope: z.record(z.string(), z.unknown()).optional() }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        const [company, profile] = await Promise.all([
          repository.getCompany(p, input.companyId),
          repository.getLatestProfile(p, input.companyId),
        ]);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
        if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先生成企业画像，再进行全球市场研究');
        // 研究范围严格校验（逐行移植旧 market.js marketBody + 路由守卫）。
        const parsed = marketResearchScope.safeParse(input.scope ?? {});
        if (!parsed.success) {
          throw new AppError(400, 'VALIDATION_ERROR', '市场研究范围参数不完整或格式不正确', {
            issues: parsed.error.issues.slice(0, 3).map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message })),
          });
        }
        const { countries, countryCode, countryCodes, ...scopeFields } = parsed.data;
        const codes = normalizeMarketCountries(countries, countryCodes, countryCode ? [countryCode] : undefined);
        const scope = { ...scopeFields, ...(codes ? { countries: codes } : {}) };
        if (scope.recheckSourcesOnly) {
          if (scope.sourceMode && scope.sourceMode !== 'live')
            throw new AppError(422, 'SOURCE_NOT_AVAILABLE', '复查已有网页时请选择联网来源');
          scope.sourceMode = 'live';
        }
        const anbo = isAnboSpace(p, company);
        // 许可判断必须按「生效 provider」进行（对齐旧 market.js permittedInput 语义）：
        // 未显式传 provider 时按 sourceMode 的默认 provider 判定——否则非安玻租户的 archive
        // 请求会因 provider 缺省被放行，随后落入 live 模型分支产出模拟报告却在 scope 标
        // providerId=workspace（假溯源）。判断在补默认 providerId 之前完成，不改动原 mutation 顺序。
        const effectiveProvider =
          scope.providerId ?? (scope.sourceMode ? selectedProviders[scope.sourceMode as keyof typeof selectedProviders] : undefined);
        if (!permittedInput('market', scope.sourceMode ?? '', effectiveProvider, anbo)) {
          throw new AppError(422, 'SOURCE_NOT_AVAILABLE', '该数据源尚未开放此类市场研究');
        }
        if (scope.sourceMode && !scope.providerId) scope.providerId = selectedProviders[scope.sourceMode as keyof typeof selectedProviders];
        if (scope.sourceMode === 'procurement' && !countriesInScope(scope)?.size) {
          throw new AppError(422, 'PROCUREMENT_MARKETS_REQUIRED', '请选择要查询采购公告的国家或地区');
        }
        const allClaims = await loadBusinessClaims(repository, p, input.companyId, undefined, 'working');
        const products = profileProducts(allClaims, profile);
        const product = scopeText(scope['product']) || (products.length === 1 ? products[0]! : '');
        if (product) scope['product'] = product;
        // 若用户未显式传入 6 位 HS 税号，自动从本企业基础价目表或该产品已核准主张中回填唯一 6 位 HS 税号，
        // 以便在联网模型缺来源或额度受限时自动衔接联合国 UN Comtrade 官方贸易统计，不阻断选国。
        if (!scope.hsCode) {
          const [catalog, storedSpecs] = await Promise.all([
            getPriceCatalog(repository, p, input.companyId).catch(() => []),
            repository.listWorkspaceRecords(p, input.companyId, PRODUCT_AI_SPEC_KIND).catch(() => []),
          ]);
          const normalizeHs6 = (raw: string | undefined): string | undefined => {
            const digits = (raw ?? '').replace(/[^0-9]/g, '');
            return digits.length >= 6 ? digits.slice(0, 6) : undefined;
          };
          const productKey = product ? normalizedFactText(product) : '';
          const matchedSpec = productKey
            ? storedSpecs.find((r) => r.recordKey === productKey)?.data
            : storedSpecs.length === 1
              ? storedSpecs[0]?.data
              : undefined;
          const specHsList =
            matchedSpec && matchedSpec['offeringMode'] !== 'SOFTWARE_SERVICE'
              ? (((matchedSpec['searchPack'] as Record<string, unknown> | undefined)?.['hsCodes'] as unknown[]) ?? [])
                  .filter((x): x is string => typeof x === 'string')
                  .map((h) => normalizeHs6(h))
                  .filter((h): h is string => Boolean(h))
              : [];
          const catalogWithHs = catalog
            .map((item) => ({ item, hs6: normalizeHs6(item.hsCode), key: normalizedFactText(item.productName) }))
            .filter((entry): entry is { item: (typeof catalog)[number]; hs6: string; key: string } => Boolean(entry.hs6));
          const exactCat = productKey
            ? catalogWithHs.find((entry) => entry.key === productKey || productKey.includes(entry.key) || entry.key.includes(productKey))
            : undefined;
          const uniqueCatalogHs = [...new Set(catalogWithHs.map((entry) => entry.hs6))];
          let resolvedHs = specHsList[0] ?? exactCat?.hs6 ?? (uniqueCatalogHs.length === 1 ? uniqueCatalogHs[0] : undefined);
          if (!resolvedHs) {
            const scopedApproved = applicableClaims(allClaims, product || undefined);
            const claimHsCodes = new Set<string>();
            for (const c of scopedApproved) {
              for (const m of `${c.claimText} ${c.evidenceExcerpt ?? ''}`.matchAll(/\bHS\s*(?:编码|税号|code)?\s*[:：]?\s*(\d{6})/gi)) {
                if (m[1]) claimHsCodes.add(m[1]);
              }
            }
            if (claimHsCodes.size === 1) resolvedHs = [...claimHsCodes][0];
          }
          if (resolvedHs) scope.hsCode = resolvedHs;
        }
        if (scope.sourceMode === 'official' && !scope.hsCode) throw new AppError(422, 'HS_REQUIRED', '请输入六位商品税号');
        const archiveCompatible = glassInsulatorArchiveScope({ product, ...(scope.hsCode ? { hsCode: scope.hsCode } : {}) });
        if (scope.sourceMode === 'archive' && !archiveCompatible) {
          throw new AppError(422, 'ARCHIVE_PRODUCT', '历史资料覆盖玻璃制绝缘子，其他产品请选择联网研究');
        }
        const useArchive = anbo && archiveCompatible && (!scope.sourceMode || scope.sourceMode === 'archive');
        if (scope.sourceMode !== 'official' && !product && products.length > 1) {
          throw new AppError(409, 'MARKET_PRODUCT_REQUIRED', '已确认多条产品线，请选择本次要研究的产品', { products });
        }
        const claims = applicableClaims(allClaims, product || undefined);
        const readiness = profileReadiness(claims, product, seriesFamilyOf(profile, product));
        const conditional = !readiness.hasProduct || !readiness.hasUse;
        return { company, profile: businessProfile(profile, claims), claims, scope, anbo, useArchive, conditional, readiness };
      });
      // 市场研究可读取贸易统计、归档、公开采购或联网模型。
      let generated: unknown;
      let metaOverride: z.infer<typeof meta> | null = null;
      let scopeFinal: typeof loaded.scope & { fallbackFrom?: 'live' } = loaded.scope;
      if (loaded.scope.sourceMode === 'procurement') {
        generated = await ctx.step('procurement-market', async () => {
          const allowed = countriesInScope(loaded.scope);
          const aiSearchCtx = await buildMarketSearchAiContext(repository, p, input.companyId, {
            ...(scopeText(loaded.scope.product) ? { productName: scopeText(loaded.scope.product) } : {}),
            ...(allowed ? { countryCodes: [...allowed] } : {}),
          });
          return {
            ...(await marketProcurement(enrichProcurementScope(loaded.scope, aiSearchCtx))),
            analysis: {
              priorityCountries: [],
              sourceStatus: 'TO_CONFIRM',
              limitations: ['本报告按公开公告研究具体采购，采购分类与进口规模分别核对。'],
            },
            evidence: [],
          };
        });
        metaOverride = { modelProvider: 'public-procurement', modelName: 'official-notices', modelMode: 'public-procurement' };
      } else if (loaded.scope.sourceMode === 'official') {
        generated = await ctx.step('official-data', async () => {
          const scopedBuyers =
            loaded.anbo && loaded.scope.hsCode === '854610' ? referenceBuyers(loaded.scope as never, 1000, privateCase(p)) : [];
          return tradeIntelligence.officialMarket(loaded.scope as never, scopedBuyers as never);
        });
        metaOverride = { modelProvider: 'UN Comtrade', modelName: `HS ${loaded.scope.hsCode}`, modelMode: 'official-statistics' };
        scopeFinal = {
          ...loaded.scope,
          studyPeriod: String(
            obj(obj(generated)['analysis'])['tradeIntelligence'] ? obj(obj(obj(generated)['analysis'])['tradeIntelligence'])['year'] : '',
          ),
        };
      } else if (loaded.useArchive) {
        generated = await ctx.step('archive-data', async () => referenceMarket(loaded.scope as never, privateCase(p)));
        metaOverride = { modelProvider: 'archive', modelName: 'WITS-HS854610', modelMode: 'archived-public' };
        scopeFinal = {
          ...loaded.scope,
          product: (loaded.scope['product'] as string | undefined) || '玻璃制绝缘子',
          studyPeriod: '2023–2024',
        };
      } else {
        await ctx.step('check-approved-claims', async () => {
          // 批次 C 分层确认（方案 5.1）：理解及市场预研属内部研究——「有可识别的产品、服务或
          // 供货能力」即可开始，不得要求逐条批准（强制批准系首次使用负担的结构性根源）。
          // loaded.claims 系 working 口径（DRAFT 可消费，信任倒置）。对外承诺级闸口
          // （触达/回复/报价）仍严格 APPROVED——分层而非放松。
          // 「可识别」判定复用就绪口径的 hasProduct（产品事实存在性）——working 口径下 DRAFT 即计入；
          // 兜底类别扫描覆盖服务能力形态（软件/服务类企业无 traditional 产品系列）。
          const CAPABILITY_CATEGORIES = new Set([
            'core_product',
            'product',
            '主营产品',
            '核心产品',
            'capability',
            'service',
            'factory_scale',
            '生产能力',
          ]);
          const hasIdentifiableProduct =
            loaded.readiness.hasProduct ||
            loaded.claims.some((claim) => CAPABILITY_CATEGORIES.has(String(claim.category ?? '').toLowerCase()));
          if (!hasIdentifiableProduct) {
            throw new AppError(
              409,
              'CAPABILITY_REQUIRED',
              '尚无该企业的可识别产品或供货能力——请先上传产品资料，即可开始市场预研（无需逐条批准事实）',
            );
          }
        });
        generated = await ctx.step('call-model', async () => {
          const [publicFacts, publicTerms, priorReports] = await Promise.all([
            sellerPublicEvidence(repository, p, input.companyId, loaded.claims),
            approvedResearchTerms(repository, p, input.companyId, loaded.claims, scopeText(loaded.scope['product'])),
            repository.listMarketAnalyses(p, input.companyId),
          ]);
          const allowed = countriesInScope(loaded.scope);
          const product = scopeText(loaded.scope.product);
          const prior =
            product &&
            priorReports.find(
              (r) =>
                r.status === 'COMPLETED' &&
                r.modelMode === 'live' &&
                scopeText(r.scope['product']) === product &&
                (!allowed || strArr(r.scope['countries']).some((c) => allowed.has(c))),
            );
          const earlier = prior
            ? marketPublicEvidence(await repository.listMarketEvidence(p, prior.id))
                .filter((e) => e.type === 'PURCHASE_SIGNAL' && e.countryCode && (!allowed || allowed.has(e.countryCode)))
                .slice(0, 6)
            : [];
          const publicQueryTerms = publicTerms.slice(0, 20).map(({ field, text }) => ({ field, text }));
          const aiSearchCtx = await buildMarketSearchAiContext(repository, p, input.companyId, {
            ...(product ? { productName: product } : {}),
            ...(allowed ? { countryCodes: [...allowed] } : {}),
          });
          const procurementScope = enrichProcurementScope(loaded.scope, aiSearchCtx);
          const coverage = await marketProcurement(
            procurementScope,
            undefined,
            loaded.scope.recheckSourcesOnly ? undefined : publicQueryTerms,
          );
          const notices = coverage.procurementNotices;
          let out: Loose;
          if (loaded.scope.recheckSourcesOnly) {
            if (!deps.websiteSourceFetcher || !earlier.length)
              throw new AppError(409, 'SOURCE_REVIEW_REQUIRED', '没有符合范围的采购原文，请先进行联网市场研究');
            out = await reviewMarket(deps.websiteSourceFetcher, earlier, false);
            if (!arr(out['evidence']).length && !notices.length)
              throw new AppError(422, 'SOURCE_REVIEW_EMPTY', '已有网页暂时无法复核，已保留原报告，请稍后重试。');
          } else
            try {
              const enrichedScope = {
                ...procurementScope,
                ...(aiSearchCtx.negativeKeywords.length ? { negativeKeywords: aiSearchCtx.negativeKeywords } : {}),
                ...(aiSearchCtx.excludedBuyerTypes.length ? { excludedBuyerTypes: aiSearchCtx.excludedBuyerTypes } : {}),
                ...(aiSearchCtx.aiDirectivesText ? { aiDirectives: aiSearchCtx.aiDirectivesText } : {}),
              };
              out = (await gateway.generateMarketAnalysis({
                company: loaded.company,
                profile: loaded.profile,
                approvedClaims: loaded.claims,
                scope: enrichedScope,
                publicEvidence: [...publicFacts, ...earlier, ...procurementResearchEvidence(notices).slice(0, 16)],
                publicTerms: publicQueryTerms,
              } as never)) as unknown as Loose;
            } catch (error) {
              if (!(error instanceof ModelProviderError)) throw error;
              if (deps.websiteSourceFetcher && earlier.length) {
                out = await reviewMarket(deps.websiteSourceFetcher, earlier, true);
                if (!arr(out['evidence']).length && !notices.length && !loaded.scope.hsCode) throw error;
              } else {
                if (!notices.length && !loaded.scope.hsCode) {
                  throw new AppError(
                    503,
                    'MARKET_RESEARCH_NEEDS_HS_OR_LIVE_WEB',
                    '当前联网检索暂未取得可核验的公开网页来源。请告知产品的 6 位海关 HS 编码（或在「报价与订单 → 基础价目表」填入），系统将自动读取联合国官方贸易统计生成可勾选的目标市场报告。',
                  );
                }
                out = {
                  provider: 'public-procurement',
                  model: 'official-sources',
                  mode: 'live',
                  evidence: [],
                  analysis: { sourceStatus: 'TO_CONFIRM', priorityCountries: [], limitations: ['联网模型暂不可用，保留独立公共来源。'] },
                };
              }
            }
          if (notices.length || countriesInScope(loaded.scope)) Object.assign(out, coverage);
          // live 结果优先国家按研究范围裁剪（对齐旧 market.js L76）：
          // 模型可能返回 scope 外的国家，落库前必须过滤，避免展示/获客引用超范围市场。
          const analysisRow = obj(out['analysis']);
          if (Array.isArray(analysisRow['priorityCountries'])) {
            analysisRow['priorityCountries'] = withinScope(
              arr(analysisRow['priorityCountries']).map((rowItem) => ({ ...rowItem, countryCode: String(rowItem['countryCode'] ?? '') })),
              countriesInScope(loaded.scope as never),
            );
          }
          return out;
        });
      }
      if (
        (!loaded.scope.sourceMode || loaded.scope.sourceMode === 'live') &&
        loaded.scope.hsCode &&
        obj(obj(generated)['analysis'])['sourceStatus'] === 'TO_CONFIRM'
      ) {
        const official = await ctx.step('market-statistics-fallback', async () =>
          tradeIntelligence.officialMarket({ ...loaded.scope, hsCode: loaded.scope.hsCode! }).catch(() => null),
        );
        if (official) {
          const live = obj(generated);
          const liveAnalysis = obj(live['analysis']);
          const liveCountries = new Map(arr(liveAnalysis['priorityCountries']).map((row) => [row['countryCode'], row]));
          const officialRows = arr(official.analysis.priorityCountries);
          const officialCountries = new Set(officialRows.map((row) => row['countryCode']));
          generated = {
            ...official,
            evidence: [...arr(live['evidence']), ...official.evidence],
            procurementNotices: live['procurementNotices'],
            procurementCoverage: live['procurementCoverage'],
            analysis: {
              ...liveAnalysis,
              ...official.analysis,
              priorityCountries: [
                ...officialRows.map((row) => ({ ...liveCountries.get(row['countryCode']), ...row })),
                ...[...liveCountries.values()].filter((row) => !officialCountries.has(String(row['countryCode']))),
              ],
              limitations: combineSearchTerms(liveAnalysis['limitations'], official.analysis.limitations, [
                '贸易统计按税号口径补充，联网得到的待核实线索和公开采购原文继续保留。',
              ]),
            },
          };
          metaOverride = { modelProvider: 'UN Comtrade', modelName: `HS ${loaded.scope.hsCode}`, modelMode: 'official-statistics' };
          scopeFinal = {
            ...loaded.scope,
            sourceMode: 'official',
            fallbackFrom: 'live',
            studyPeriod: String(official.analysis.tradeIntelligence.year),
          };
        }
      }
      const requestedHs = scopeText(input.scope?.['hsCode']);
      const analysisSource = obj(obj(generated)['analysis']);
      const unverified = [...(countriesInScope(loaded.scope as never) ?? [])].filter(
        (country) =>
          analysisSource['sourceStatus'] === 'TO_CONFIRM' ||
          arr(analysisSource['priorityCountries']).some((r) => r['countryCode'] === country && r['evidenceStatus'] === 'TO_CONFIRM'),
      );
      const categories =
        loaded.scope.hsCode === requestedHs && requestedHs && !loaded.scope.recheckSourcesOnly && unverified.length && !metaOverride
          ? await ctx.step('verify-category-directories', () => categoryMarkets(deps.publicProcurement, requestedHs, unverified))
          : [];
      const persisted = await ctx.step('validate-persist', async () => {
        const m = metaOverride ?? modelMeta(generated);
        const scope = (scopeFinal ?? obj(obj(generated)['scope'])) as Record<string, unknown>;
        const analysis = obj(obj(generated)['analysis'] ?? generated);
        const procurement = obj(generated)['procurementNotices'] === undefined ? await marketProcurement(scope, analysis) : obj(generated);
        const notices = (procurement['procurementNotices'] ?? []) as ProcurementNotice[];
        if (arr(procurement['procurementCoverage']).length) analysis['procurementCoverage'] = procurement['procurementCoverage'];
        if (notices.length) {
          analysis['publicProcurement'] = notices;
          analysis['procurementResearch'] = [...arr(analysis['procurementResearch']), ...noticeContacts(notices)];
          const productProof = [
            ...new Set(
              notices
                .filter((notice) => notice.provider !== 'VIETNAM' && notice.relevance === 'PRODUCT' && notice.stage !== 'CANCELLED')
                .map((notice) => notice.countryCode),
            ),
          ];
          analysis['publicProcurementMarkets'] = productProof;
          const priority = arr(analysis['priorityCountries']);
          analysis['priorityCountries'] = [
            ...priority,
            ...productProof
              .filter((countryCode) => !priority.some((row) => row['countryCode'] === countryCode))
              .map((countryCode) => ({
                countryCode,
                countryNameZh: directory.find((place) => place.code === countryCode)?.name ?? countryCode,
                evidenceStatus: 'PUBLIC_PROCUREMENT',
                rationale: '公开采购原文出现相关产品，可继续核对当地采购主体。',
              })),
          ];
        }
        // 外部模型不能自行赋予官方名录覆盖标记。
        delete analysis['categoryMarkets'];
        if (categories.length) {
          analysis['categoryMarkets'] = categories;
          const existing = arr(analysis['priorityCountries']);
          const additional = categories.filter((c) => !strArr(analysis['publicProcurementMarkets']).includes(c.countryCode));
          analysis['priorityCountries'] = [
            ...existing.filter((row) => !additional.some((c) => c.countryCode === row['countryCode'])),
            ...additional.map((c) => ({
              ...existing.find((r) => r['countryCode'] === c.countryCode),
              countryCode: c.countryCode,
              countryNameZh: directory.find((d) => d.code === c.countryCode)?.name ?? c.countryCode,
              evidenceStatus: 'IMPORT_CATEGORY',
              rationale: c.claim,
              importScale: '品类名录 ' + c.count + ' 个名称 · 需求待核',
            })),
          ];
          analysis['limitations'] = combineSearchTerms(analysis['limitations'], [
            '税号名录仅说明该品类曾有进口，不证明单个买方正在采购或产品完全匹配。',
          ]);
        }
        const rawEvidence = [
          ...arr(obj(generated)['evidence']),
          ...procurementMarketEvidence(notices),
          ...categories.map((c) => ({
            ...c,
            evidenceType: 'IMPORT_CATEGORY',
            sourceTier: 'PRIMARY',
            sourceExcerpt: c.sourceExcerpt,
            confidence: 0.8,
          })),
        ] as Loose[];
        // 市场范围约束（对齐旧 market.js 语义）：证据无国家标记时是报告级/全球证据，必须保留；
        // 只有带 countryCode 且超出 scope 的证据才过滤。把空串当国家码再按白名单过滤会让
        // live/official 的全球证据在受限 scope 下全部丢失（evidence=[]）。
        const allowed = countriesInScope(scope as never);
        const evidence = rawEvidence.filter((item) => {
          const code = typeof item['countryCode'] === 'string' ? item['countryCode'].trim() : '';
          if (!code) return true;
          return allowed ? allowed.has(code) : true;
        });
        if (Array.isArray(analysis['procurementResearch'])) {
          const proved = new Set(evidence.filter((e) => e['verifiedAt']).map((e) => e['countryCode'] + '|' + String(e['sourceUrl'])));
          analysis['procurementResearch'] = arr(analysis['procurementResearch']).filter((f) =>
            ['anchorUrl', 'sourceUrl'].every((k) => proved.has(f['countryCode'] + '|' + String(f[k]))),
          );
        }
        const result = await repository.createMarketAnalysis(p, {
          id: ctx.runId,
          companyId: input.companyId,
          profileVersionId: loaded.profile.id,
          modelProvider: m.modelProvider,
          modelName: m.modelName,
          modelMode: m.modelMode,
          scope: {
            ...scope,
            factFingerprint: marketFactsFingerprint(applicableClaims(loaded.claims, scopeText(scope['product']) || undefined)),
            informationReadiness: {
              state: loaded.conditional ? 'EXPLORATORY' : 'READY',
              missing: [
                ...(!loaded.readiness.hasProduct ? ['可追溯的产品事实'] : []),
                ...(!loaded.readiness.hasUse ? ['已确认的应用场景'] : []),
                ...(!loaded.readiness.hasScopedCertificate ? ['对应型号的有效认证证据'] : []),
              ],
            },
          } as never,
          analysis: analysis as never,
          evidence: evidence
            .map((item) => ({
              evidenceType: String(item['evidenceType'] ?? 'MARKET_SIGNAL'),
              claim: String(item['claim'] ?? ''),
              sourceUrl: String(item['sourceUrl'] ?? ''),
              sourceTitle: String(item['sourceTitle'] ?? ''),
              ...(typeof item['countryCode'] === 'string' ? { countryCode: item['countryCode'].toUpperCase() } : {}),
              ...(typeof item['sourceExcerpt'] === 'string' && typeof item['verifiedAt'] === 'string'
                ? {
                    sourceExcerpt: item['sourceExcerpt'],
                    verifiedAt: item['verifiedAt'],
                  }
                : {}),
              publishedAt: sourceDate(item['publishedAt']),
              sourceTier: String(item['sourceTier'] ?? 'SECONDARY'),
              confidence: Number(item['confidence'] ?? 0.5),
            }))
            .filter((item) => item.claim && item.sourceUrl),
        } as never);
        await repository.appendAudit(p, {
          action: 'WORKFLOW_MARKET_RESEARCH',
          entityType: 'market_analysis',
          entityId: result.analysis.id,
          requestId: ctx.stepIdempotencyKey('validate-persist'),
          after: {
            evidenceCount: result.evidence.length,
            verifiedEvidenceCount: result.evidence.filter((item) => item.verifiedAt).length,
            readiness: result.analysis.scope['informationReadiness'],
          },
        });
        return result;
      });
      const autoCountries = arr(obj(persisted.analysis.analysis)['priorityCountries'])
        .map((row) =>
          String(row['countryCode'] ?? '')
            .trim()
            .toUpperCase(),
        )
        .filter(Boolean)
        .slice(0, 3);
      if (autoCountries.length) {
        scheduleMarketPlaybooksAutoCompile(
          { repository, ...(deps.chatProvider ? { chatProvider: deps.chatProvider } : {}) },
          p,
          input.companyId,
          scopeText(persisted.analysis.scope['product']) || '主营产品',
          autoCountries,
        );
      }
      return { analysis: persisted.analysis, evidence: persisted.evidence };
    },
  });

  const buyerDiscovery = defineWorkflow({
    name: 'buyer_discovery',
    inputSchema: base.extend({
      mode: z.enum(['FOCUS', 'ICP', 'BROAD']).default('ICP'),
      targetCount: z.number().int().min(1).max(100).default(10),
      criteria: z.record(z.string(), z.unknown()).default({}),
      countries: z.array(z.string()).max(30).optional(),
      sourceMode: z.enum(['archive', 'live', 'procurement']).optional(),
      providerId: z.string().max(32).optional(),
      marketAnalysisId: z.string().uuid().optional(),
      reportId: z.string().uuid().optional(),
      analysisId: z.string().uuid().optional(),
      targetMarketId: z.string().uuid().optional(),
      reusePrior: z.boolean().optional(),
      reviewOf: z.object({ jobId: z.uuid(), leadId: z.uuid(), only: z.boolean() }).optional(),
      planActivation: z.string().uuid().optional(),
    }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        const refs = [input.marketAnalysisId, input.reportId, input.analysisId].filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        );
        if (new Set(refs).size > 1) throw new AppError(422, 'REPORT_REFERENCE_CONFLICT', 'reportId 与 analysisId 指向不同研究版本');
        const reportId = refs[0];
        const [company, profile] = await Promise.all([
          repository.getCompany(p, input.companyId),
          repository.getLatestProfile(p, input.companyId),
        ]);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
        if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先生成企业画像，再执行精准获客');
        if (reportId && !(await repository.getMarketAnalysis(p, input.companyId, reportId))) {
          throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '指定市场研究版本不存在');
        }
        const anbo = isAnboSpace(p, company);
        // 数据源约束 + 国家范围守卫（逐行移植旧 market.js discovery-jobs）。
        // 许可判断按「生效 provider」（同 market_research 修复）：否则非安玻租户的 archive
        // 请求因 provider 缺省被放行，落入 live 分支产出模拟线索。
        const effectiveProvider =
          input.providerId ?? (input.sourceMode ? selectedProviders[input.sourceMode as keyof typeof selectedProviders] : undefined);
        if (!permittedInput('discovery', input.sourceMode ?? '', effectiveProvider, anbo)) {
          throw new AppError(422, 'SOURCE_NOT_AVAILABLE', '该数据源尚未开放企业检索');
        }
        const raw = obj(input.criteria);
        const country = scopeText(raw['countryCode']).toUpperCase();
        const requestedCountries = [input.countries ?? [], strArr(raw['countries']), country ? [country] : []].flat();
        const requestedSegments = [...strArr(raw['buyerSegments']), ...[scopeText(raw['buyerType'])].filter(Boolean)];
        const requestedApplications = [...strArr(raw['applications']), ...[scopeText(raw['application'])].filter(Boolean)];
        const selected = await matchingTarget(repository, p, input.companyId, {
          id: input.targetMarketId,
          reportId,
          countries: requestedCountries,
          product: scopeText(raw['product']) || scopeText(raw['productKeyword']),
          hsCode: raw['hsCode'],
          buyerSegments: requestedSegments,
          applications: requestedApplications,
        });
        const archiveCompatible = glassInsulatorArchiveScope({ product: selected.product, hsCode: selected.hsCode });
        if (input.sourceMode === 'archive' && !archiveCompatible) {
          throw new AppError(422, 'ARCHIVE_PRODUCT', '已有买家资料适用于玻璃制绝缘子，请选择联网寻找其他产品的买家');
        }
        const useArchive = anbo && archiveCompatible && (!input.sourceMode || input.sourceMode === 'archive');
        const { market, criteria, allowed } = {
          market: selected.report,
          criteria: {
            ...raw,
            providerId:
              input.providerId ||
              selectedProviders[(input.sourceMode ?? (useArchive ? 'archive' : 'live')) as keyof typeof selectedProviders],
            targetMarketId: selected.target.id,
            product: selected.product,
            hsCode: selected.hsCode,
            countries: [selected.countryCode],
            regions: strArr(selected.report.scope['regions']),
            buyerSegments: requestedSegments.length ? requestedSegments : selected.buyerSegments,
            applications: requestedApplications.length ? requestedApplications : selected.applications,
            requiredSignals: combineSearchTerms(selected.requiredSignals, raw['requiredSignals']),
            cpvCode: selected.report.scope['cpvCode'],
            procurementKeyword: selected.report.scope['procurementKeyword'],
            procurementKeywords: selected.report.scope['procurementKeywords'],
            factFingerprint: selected.fingerprint,
          } as Record<string, unknown>,
          allowed: new Set([selected.countryCode]),
        };
        const claims = await loadBusinessClaims(repository, p, input.companyId, selected.product, 'working');
        if (marketFactsFingerprint(claims) !== selected.fingerprint) {
          throw new AppError(409, 'SCOPED_FACTS_CHANGED', '该产品的已确认事实有更新，请重新选择目标市场');
        }
        const feedback = await discoveryFeedback(repository, p, input.companyId, criteria);
        if (feedback.outcomes.length)
          criteria['verifiedOutcomes'] = feedback.outcomes.slice(0, 30).map(({ buyerType, outcome }) => ({ buyerType, outcome }));
        if (feedback.learning.length) criteria['buyerLearning'] = feedback.learning;
        const preferred = feedback.strategy
          .flatMap((s) => s.preferBuyerTypes)
          .flatMap((type) => strArr(criteria['buyerSegments']).filter((segment) => buyerTypeMatches(segment, type)));
        if (preferred.length) criteria['preferredBuyerTypes'] = [...new Set(preferred)];
        if (feedback.strategy.length) criteria['buyerStrategy'] = feedback.strategy;
        let previousLead;
        if (input.reviewOf) {
          const job = await repository.getDiscoveryJob(p, input.reviewOf.jobId);
          if (!job || job.companyId !== input.companyId || job.marketAnalysisId !== market.id || job.modelMode !== 'live')
            throw new AppError(404, 'DISCOVERY_NOT_FOUND', '未找到该报告下的真实获客批次');
          previousLead = (await repository.listDiscoveryLeads(p, job.id)).find(
            (l) =>
              l.id === input.reviewOf!.leadId &&
              l.countryCode === selected.countryCode &&
              l.legalName === obj(criteria['targetCompany'])['name'],
          );
          if (!previousLead) throw new AppError(404, 'LEAD_NOT_FOUND', '候选企业不在指定的市场或获客批次');
        }
        const aiSearchCtx = await buildMarketSearchAiContext(repository, p, input.companyId, {
          ...(selected.product ? { productName: selected.product } : {}),
          countryCodes: [selected.countryCode],
        });
        return {
          company,
          profile: businessProfile(profile, claims),
          claims,
          market,
          useArchive,
          criteria,
          allowed,
          feedback,
          previousLead,
          aiSearchCtx,
        };
      });
      const loadedAiSearchCtx = loaded.aiSearchCtx ?? {
        aiDirectivesText: '',
        hsCodes: [],
        cpvCodes: [],
        localKeywords: [],
        negativeKeywords: [],
        excludedBuyerTypes: [],
        targetBuyerRoles: [],
        playbooks: [],
        productSpec: null,
      };
      const checkSelection = async () => {
        if (input.planActivation) await checkPlan(repository, p, input.companyId, input.targetMarketId!, input.planActivation);
        const current = await matchingTarget(repository, p, input.companyId, {
          id: scopeText(loaded.criteria['targetMarketId']),
          reportId: loaded.market.id,
          countries: strArr(loaded.criteria['countries']),
          product: loaded.criteria['product'],
          buyerSegments: loaded.criteria['buyerSegments'],
          applications: loaded.criteria['applications'],
        });
        if (current.fingerprint !== loaded.criteria['factFingerprint']) {
          throw new AppError(409, 'SCOPED_FACTS_CHANGED', '产品事实已更新，请重新发起买家匹配');
        }
      };
      const criteria = loaded.criteria;
      const allowedBuyer = (lead: { countryCode: string; buyerType?: unknown; legalName?: unknown; domain?: unknown }) => {
        if (loaded.feedback.excludedDomains.has(buyerDomain(scopeText(lead.domain)))) return false;
        if (loaded.feedback.excludedBuyers.has(buyerIdentity(lead.countryCode, String(lead.legalName ?? '')))) return false;
        if (
          loaded.feedback.strategy
            .find((item) => item.countryCode === lead.countryCode)
            ?.excludeBuyerTypes.some((type) => buyerTypeMatches(String(lead.buyerType ?? ''), type))
        ) {
          return false;
        }
        const buyerTypeStr = String(lead.buyerType ?? '');
        const haystack = `${String(lead.legalName ?? '')} ${buyerTypeStr}`.toLowerCase();
        if (
          loadedAiSearchCtx.excludedBuyerTypes.some((type) => {
            const clean = type.trim();
            if (!clean) return false;
            return (
              buyerTypeMatches(buyerTypeStr, clean) || (clean.length >= 2 && clean.length <= 28 && haystack.includes(clean.toLowerCase()))
            );
          })
        ) {
          return false;
        }
        if (
          loadedAiSearchCtx.negativeKeywords.some((kw) => {
            const clean = kw.trim();
            return clean.length >= 2 && clean.length <= 40 && haystack.includes(clean.toLowerCase());
          })
        ) {
          return false;
        }
        return true;
      };
      const reusedBatches = input.reusePrior
        ? await ctx.step('reuse-matched-buyers', async () => {
            await checkSelection();
            const segments = strArr(criteria['buyerSegments']);
            return reusableBuyerBatches(
              repository,
              p,
              input.companyId,
              loaded.market.id,
              criteria as never,
              input.targetCount,
              (lead) =>
                loaded.allowed.has(lead.countryCode) &&
                allowedBuyer(lead) &&
                !loaded.feedback.badContacts.has(buyerIdentity(lead.countryCode, lead.legalName)) &&
                (!segments.length || segments.some((segment) => buyerTypeMatches(lead.buyerType, segment))),
            );
          })
        : [];
      const reused = reusedBatches.flatMap((batch) => batch.leads);
      if (reused.length >= input.targetCount) {
        return { job: reusedBatches[0]!.job, leads: [], reusedBatches };
      }
      const targetCount = input.targetCount - reused.length;
      const priorIdentities = new Set(reused.map((lead) => buyerIdentity(lead.countryCode, lead.legalName)));
      const priorKeys = new Set(reused.map((lead) => lead.dedupeKey));
      if (reused.length) criteria['knownBuyers'] = reused.map(({ legalName, domain }) => ({ legalName, domain }));
      const priorDomains = new Set<string>();
      const refreshExclusions = async () => {
        if (!input.planActivation) return;
        const code = strArr(criteria['countries'])[0]!;
        for (const row of await repository.knownBuyerIdentities(p, input.companyId, code)) {
          priorIdentities.add(buyerIdentity(code, row.legalName));
          const host = buyerDomain(row.domain);
          if (host) priorDomains.add(host);
        }
      };
      if (input.planActivation) {
        const known = await ctx.step('exclude-known-buyers', async () => {
          await checkSelection();
          await refreshExclusions();
          return { identities: [...priorIdentities], domains: [...priorDomains] };
        });
        for (const name of known.identities) priorIdentities.add(name);
        for (const domain of known.domains) priorDomains.add(domain);
      }
      // 模型调用只在确实研究新增买家时发生。
      const scopeCandidates = <
        T extends {
          countryCode: string;
          dedupeKey?: unknown;
          buyerType?: unknown;
          legalName?: unknown;
          domain?: unknown;
          contacts?: unknown;
        },
      >(
        candidates: T[],
      ) => {
        const target = obj(criteria['targetCompany']);
        const targetDomain = normalizedFactText(String(target['domain'] ?? ''));
        const targetName = buyerLegalNameKey(String(target['name'] ?? ''));
        const strategyFor = (country: string) => loaded.feedback.strategy.find((item) => item.countryCode === country);
        const priority = (lead: T) => {
          const rank =
            strategyFor(lead.countryCode)?.preferBuyerTypes.findIndex((type) => buyerTypeMatches(String(lead.buyerType ?? ''), type)) ?? -1;
          return rank < 0 ? 0 : 100 - rank;
        };
        return withinScope(candidates, loaded.allowed)
          .filter((lead) => {
            if (targetName) {
              return (
                allowedBuyer(lead) &&
                buyerLegalNameKey(String(lead.legalName ?? '')) === targetName &&
                (!targetDomain || normalizedFactText(String(lead.domain ?? '')) === targetDomain)
              );
            }
            return (
              allowedBuyer(lead) &&
              !priorDomains.has(buyerDomain(scopeText(lead.domain))) &&
              !priorKeys.has(String(lead.dedupeKey ?? '')) &&
              !priorIdentities.has(buyerIdentity(lead.countryCode, String(lead.legalName ?? '')))
            );
          })
          .sort((a, b) => priority(b) - priority(a))
          .slice(0, targetCount);
      };
      const targetCountry = strArr(criteria['countries'])[0]!;
      const globalPlanInput: GlobalDiscoveryPlanInput = {
        productName: scopeText(criteria['product']) || '主营产品',
        ...(loadedAiSearchCtx.productSpec?.offeringMode ? { offeringMode: loadedAiSearchCtx.productSpec.offeringMode } : {}),
        ...(loadedAiSearchCtx.productSpec?.industryLabel || loaded.company.industry
          ? { industryLabel: loadedAiSearchCtx.productSpec?.industryLabel || loaded.company.industry }
          : {}),
        countryCode: targetCountry,
        buyerSegments: strArr(criteria['buyerSegments']),
        targetBuyerRoles: loadedAiSearchCtx.targetBuyerRoles,
        englishNames: loadedAiSearchCtx.productSpec?.searchPack.englishNames ?? [],
        positiveKeywords: loadedAiSearchCtx.productSpec?.searchPack.positiveKeywords ?? [],
        localKeywords: [
          ...loadedAiSearchCtx.localKeywords,
          ...(scopeText(criteria['procurementKeyword']) ? [scopeText(criteria['procurementKeyword'])] : []),
        ],
        negativeKeywords: loadedAiSearchCtx.negativeKeywords,
        excludedBuyerTypes: loadedAiSearchCtx.excludedBuyerTypes,
        hsCodes: [...(scopeText(criteria['hsCode']) ? [scopeText(criteria['hsCode'])] : []), ...loadedAiSearchCtx.hsCodes],
        cpvCodes: [...(scopeText(criteria['cpvCode']) ? [scopeText(criteria['cpvCode'])] : []), ...loadedAiSearchCtx.cpvCodes],
        applications: strArr(criteria['applications']),
      };
      const globalPlan: GlobalDiscoveryPlan = buildGlobalDiscoveryPlan(globalPlanInput);
      const compactGlobalPlan = {
        offeringMode: globalPlan.offeringMode,
        industryLabel: globalPlan.industryLabel,
        countryCode: globalPlan.countryCode,
        countryNameEn: globalPlan.countryNameEn,
        countryNameZh: globalPlan.countryNameZh,
        languageCode: globalPlan.languageCode,
        languageName: globalPlan.languageName,
        usePublicProcurement: globalPlan.usePublicProcurement,
        recommendedChannels: globalPlan.recommendedChannels,
        entitySearchTerms: globalPlan.entitySearchTerms,
        localizedQueries: globalPlan.localizedQueries,
        nativeBuyerVocabulary: globalPlan.nativeBuyerVocabulary,
      };
      const shouldRunGlobalHarvest = Boolean(deps.enableLiveGlobalDiscovery || deps.globalDiscoveryFetch || deps.deepseekWebTools);
      const shouldRunDiscoveryAuthorityVerify = Boolean(
        deps.enableLiveGlobalDiscovery || deps.globalDiscoveryFetch || deps.globalDiscoveryDns,
      );
      const noticesForBatch = async () => {
        const prior = arr(loaded.market.analysis['procurementCoverage']).find(
          (row) => row['countryCode'] === targetCountry && row['keywordSource'] === 'TRANSLATED',
        );
        const scope = enrichProcurementScope(
          {
            ...criteria,
            procurementKeywords: {
              ...(prior?.['query'] ? { [targetCountry]: prior['query'] } : {}),
              ...obj(criteria['procurementKeywords']),
            },
          },
          loadedAiSearchCtx,
        );
        const fresh = await lookupProcurement(scope, [targetCountry]);
        const baseline = await watchedNotices(repository, p, input.companyId, loaded.market, targetCountry);
        const notices = reuseProcurementEvidence(baseline, fresh.procurementNotices, targetCountry);
        const target = obj(criteria['targetCompany']);
        return {
          notices: notices.filter(
            (notice) => !target['name'] || buyerLegalNameKey(notice.buyerName) === buyerLegalNameKey(String(target['name'])),
          ),
          coverage: fresh.procurementCoverage.map((row) => ({
            ...row,
            ...(prior?.['query'] === row.query && !obj(criteria['procurementKeywords'])[targetCountry]
              ? { keywordSource: 'TRANSLATED' }
              : {}),
          })),
        };
      };
      const addProcurement = (leads: DiscoveryLeadInput[], notices: ProcurementNotice[]) => {
        const segments = strArr(criteria['buyerSegments']);
        const { existing, added } = mergeProcurementBuyers(leads, procurementBuyers(notices, scopeText(criteria['product'])), () => true);
        const review: Array<{ reason: 'TYPE_UNCONFIRMED' | 'OUTSIDE_SEGMENT'; lead: DiscoveryLeadInput }> = [];
        const filterSegments = (rows: DiscoveryLeadInput[]) =>
          rows.filter((lead) => {
            if (!segments.length || segments.some((segment) => buyerTypeMatches(lead.buyerType, segment))) return true;
            review.push({ lead, reason: buyerTypeIsUnverified(lead.buyerType) ? 'TYPE_UNCONFIRMED' : 'OUTSIDE_SEGMENT' });
            return false;
          });
        const retained = scopeCandidates(filterSegments(existing));
        return {
          leads: [...retained, ...scopeCandidates(filterSegments(added)).slice(0, Math.max(0, targetCount - retained.length))].map((lead) =>
            attachProcurementContacts(lead, loaded.feedback.badContacts.get(buyerIdentity(lead.countryCode, lead.legalName))),
          ),
          review,
        };
      };
      // archive 归档证据路径（仅安玻空间，不扣 DISCOVERY_LEAD）。
      if (loaded.useArchive) {
        return ctx.step('archive-persist', async () => {
          await checkSelection();
          // referenceBuyers 接收完整 criteria（含 buyerSegments 分段过滤，对齐旧 market.js L178），
          // 结果再按「请求 ∩ 报告」交集裁剪——修复前清空 buyerSegments 导致分段过滤完全失效。
          const archived = referenceBuyers(
            criteria as never,
            reused.length ? 1000 : targetCount,
            privateCase(p),
          ) as unknown as DiscoveryLeadInput[];
          const { notices, coverage } = input.sourceMode === 'archive' ? { notices: [], coverage: [] } : await noticesForBatch();
          const { leads, review } = addProcurement(archived, notices);
          const result = await repository.createDiscoveryJob(p, {
            id: ctx.runId,
            companyId: input.companyId,
            marketAnalysisId: loaded.market.id,
            mode: input.mode,
            criteria: {
              ...criteria,
              ...(notices.length ? { publicProcurement: notices } : {}),
              ...(review.length ? { buyerScopeReview: review } : {}),
              ...(coverage.length ? { procurementCoverage: coverage } : {}),
            } as never,
            targetCount,
            modelProvider: 'archive',
            modelName: 'anbo-buyer-evidence',
            modelMode: 'archived-public',
            leads: leads as never,
          } as never);
          await repository.appendAudit(p, {
            action: 'WORKFLOW_BUYER_DISCOVERY',
            entityType: 'discovery_job',
            entityId: result.job.id,
            requestId: ctx.stepIdempotencyKey('archive-persist'),
            after: { leadCount: result.leads.length, modelMode: 'archived-public' },
          });
          return { ...result, ...(reused.length ? { reusedBatches } : {}) };
        });
      }
      const generated = await ctx.step('call-model', async () => {
        await checkSelection();
        const recheck = async () => {
          if (!loaded.previousLead || !deps.websiteSourceFetcher)
            throw new AppError(409, 'SOURCE_REVIEW_REQUIRED', '当前没有可复查的线索原文');
          return {
            ...publicReview,
            leads: [await reviewLead(deps.websiteSourceFetcher, loaded.previousLead)],
            sourceWarning: '仅回读原批次出处，未获得新搜索结果。',
          };
        };
        if (input.reviewOf?.only) return recheck();
        const [reportEvidence, publicFacts, publicTerms, { notices: scopedNotices, coverage }, globalHarvest, frontierState] =
          await Promise.all([
            repository.listMarketEvidence(p, loaded.market.id),
            sellerPublicEvidence(repository, p, input.companyId, loaded.claims ?? []),
            approvedResearchTerms(repository, p, input.companyId, loaded.claims ?? [], scopeText(criteria['product'])),
            noticesForBatch(),
            shouldRunGlobalHarvest
              ? harvestGlobalBuyerSeeds(globalPlanInput, {
                  ...(deps.globalDiscoveryFetch ? { fetchFn: deps.globalDiscoveryFetch } : {}),
                  ...(deps.deepseekWebTools ? { deepseekWebTools: deps.deepseekWebTools } : {}),
                }).catch(() => null)
              : Promise.resolve(null),
            getMarketDiscoveryFrontier(repository, p, input.companyId, {
              countryCode: targetCountry,
              ...(scopeText(criteria['product']) ? { productName: scopeText(criteria['product']) } : {}),
            }).catch(() => null),
          ]);
        const nextPendingSlices = (frontierState?.frontier.slices ?? [])
          .filter((s) => s.status === 'PENDING')
          .slice(0, 3)
          .map((s) => `${s.label}（${s.queryHint}）`);
        const frontierSeenDomains = (frontierState?.frontier.seenDomains ?? []).slice(-30);
        const frontierSeenNames = (frontierState?.frontier.seenNames ?? []).slice(-30);
        const publicEvidence = [
          ...marketPublicEvidence(reportEvidence, targetCountry),
          ...publicFacts,
          ...procurementResearchEvidence(scopedNotices).slice(0, 16),
          ...(globalHarvest?.publicEvidence ?? []),
          ...(await supplyDiscoveryEvidence(
            repository,
            p,
            input.companyId,
            loaded.market.id,
            targetCountry,
            scopeText(criteria['product']),
          )),
        ];
        if (input.sourceMode === 'procurement') {
          return {
            leads: [],
            provider: 'public-procurement',
            model: 'official-notices',
            mode: 'public-procurement',
            procurementNotices: scopedNotices,
            procurementCoverage: coverage,
            ...(!scopedNotices.length ? { sourceWarning: '本次未取得可核对的公开采购公告，请核对产品关键词、国家范围或稍后重试。' } : {}),
          };
        }
        let discovery;
        let sourceWarning: string | undefined;
        const aiSearchCtx = loadedAiSearchCtx;
        const enrichedCriteria = {
          ...criteria,
          ...(!criteria['cpvCode'] && aiSearchCtx.cpvCodes[0] ? { cpvCode: aiSearchCtx.cpvCodes[0] } : {}),
          ...(aiSearchCtx.negativeKeywords.length ? { negativeKeywords: aiSearchCtx.negativeKeywords } : {}),
          ...(aiSearchCtx.excludedBuyerTypes.length ? { excludedBuyerTypes: aiSearchCtx.excludedBuyerTypes } : {}),
          ...(aiSearchCtx.aiDirectivesText ? { aiDirectives: aiSearchCtx.aiDirectivesText } : {}),
          globalDiscoveryPlan: {
            ...compactGlobalPlan,
            ...(nextPendingSlices.length ? { priorityUnexploredSlices: nextPendingSlices } : {}),
            ...(frontierSeenDomains.length ? { alreadyCoveredDomains: frontierSeenDomains } : {}),
            ...(frontierSeenNames.length ? { alreadyCoveredCompanies: frontierSeenNames } : {}),
          },
        };
        try {
          discovery = await gateway.discoverBuyers({
            company: loaded.company,
            profile: loaded.profile,
            marketAnalysis: loaded.market,
            mode: input.mode,
            targetCount,
            criteria: enrichedCriteria,
            publicEvidence,
            publicTerms: publicTerms.slice(0, 20).map(({ field, text }) => ({ field, text })),
          } as never);
        } catch (error) {
          if (error instanceof ModelProviderError && loaded.previousLead && deps.websiteSourceFetcher && !scopedNotices.length)
            return recheck();
          if (!(error instanceof ModelProviderError) || !scopedNotices.length) throw error;
          discovery = { leads: [], provider: 'public-procurement', model: 'official-notices', mode: 'public-procurement' };
          sourceWarning = '联网模型暂未提供可用买家结果，已保留独立采购来源和有明确产品依据的候选。';
        }
        return {
          ...discovery,
          procurementNotices: scopedNotices,
          procurementCoverage: coverage,
          globalDiscoveryPlan: compactGlobalPlan,
          ...(globalHarvest?.seeds.length ? { globalSeeds: globalHarvest.seeds } : {}),
          ...(globalHarvest?.coverage.length ? { discoveryCoverage: globalHarvest.coverage } : {}),
          ...(discovery.mode === 'live' && ['openai', 'deepseek'].includes(discovery.provider)
            ? {
                supplementContext: { publicEvidence, publicTerms: publicTerms.slice(0, 20).map(({ field, text }) => ({ field, text })) },
              }
            : {}),
          ...(sourceWarning ? { sourceWarning } : {}),
        };
      });
      let completed = generated as Loose;
      const supplementContext = obj(completed['supplementContext']);
      const first = arr(completed['leads']) as unknown as DiscoveryLeadInput[];
      if (completed['supplementContext']) {
        const segments = strArr(criteria['buyerSegments']);
        const eligible = scopeCandidates(first).filter(
          (lead) => !segments.length || segments.some((segment) => buyerTypeMatches(lead.buyerType, segment)),
        );
        const knownBuyers = eligible.map((lead) => {
          const quality = obj(lead.profile['sourceQuality']);
          return {
            name: lead.legalName,
            ...(lead.domain ? { domain: lead.domain } : {}),
            missing: [
              ...(quality['identity'] === 'SOURCE_CHECKED' ? [] : ['企业主体原文']),
              ...(quality['procurement'] === 'RECENT' ? [] : ['适用产品的采购、项目或供应商准入原文']),
              ...(arr(lead.profile['procurementResearch']).some(
                (f) => f['name'] && f['authority'] === 'PURCHASING_HEAD' && f['tenure'] === 'CURRENT_DIRECTORY',
              )
                ? []
                : ['企业官网现任采购负责人目录、职责范围、原文职务和对接方式，排除历史新闻与离任人员']),
              ...(lead.contacts.length || arr(lead.profile['procurementResearch']).some((f) => f['email'])
                ? []
                : ['采购部门邮箱或国际供应商准入支持地址']),
              ...(arr(lead.profile['procurementResearch']).some((f) => f['kind'] === 'PORTAL') ? [] : ['官方供应商注册或采购入口']),
            ],
          };
        });
        const newBuyersNeeded = Math.max(0, targetCount - eligible.length);
        const documentedGaps = knownBuyers.some((buyer) => buyer.missing.length);
        if (newBuyersNeeded || documentedGaps) {
          const extra = await ctx.step('supplement-buyer-evidence', async () => {
            await checkSelection();
            try {
              const enrichedSupplementCriteria = {
                ...criteria,
                ...(!criteria['cpvCode'] && loadedAiSearchCtx.cpvCodes[0] ? { cpvCode: loadedAiSearchCtx.cpvCodes[0] } : {}),
                ...(loadedAiSearchCtx.negativeKeywords.length ? { negativeKeywords: loadedAiSearchCtx.negativeKeywords } : {}),
                ...(loadedAiSearchCtx.excludedBuyerTypes.length ? { excludedBuyerTypes: loadedAiSearchCtx.excludedBuyerTypes } : {}),
                ...(loadedAiSearchCtx.aiDirectivesText ? { aiDirectives: loadedAiSearchCtx.aiDirectivesText } : {}),
                globalDiscoveryPlan: compactGlobalPlan,
              };
              const result = await gateway.discoverBuyers({
                company: loaded.company,
                profile: loaded.profile,
                marketAnalysis: loaded.market,
                mode: input.mode,
                criteria: enrichedSupplementCriteria,
                targetCount,
                publicEvidence: supplementContext['publicEvidence'],
                publicTerms: supplementContext['publicTerms'],
                supplement: { newBuyersNeeded, knownBuyers },
              } as never);
              return { leads: result.leads, warning: result.sourceWarning };
            } catch (error) {
              if (!(error instanceof ModelProviderError)) throw error;
              return { leads: [], warning: '追加补查暂未取得可核对的结果，首轮买家和证据已保留。' };
            }
          });
          completed = {
            ...completed,
            leads: mergeBuyerResearch(first, extra.leads as unknown as DiscoveryLeadInput[]),
            researchPasses: 2,
            ...(extra.warning ? { sourceWarning: [completed['sourceWarning'], extra.warning].filter(Boolean).join(' ') } : {}),
          };
        } else {
          completed = { ...completed, researchPasses: 1 };
        }
      }
      return ctx.step('validate-persist', async () => {
        await checkSelection();
        await refreshExclusions();
        loaded.feedback = await discoveryFeedback(repository, p, input.companyId, criteria);
        const m = modelMeta(completed);
        // 「请求 ∩ 报告」交集范围约束 + targetCount 截断（对齐旧 market.js L196 withinScope(allowed)）；
        // 修复前只按报告范围裁剪，显式请求单子集国家时超范围线索漏入。模拟结果不可直接触达。
        const notices = (completed['procurementNotices'] ?? []) as ProcurementNotice[];
        const modelLeads = arr(completed['leads']).map((item) => ({
          ...item,
          countryCode: String(item['countryCode'] ?? ''),
          dedupeKey: item['dedupeKey'],
          buyerType: item['buyerType'],
          domain: item['domain'],
          legalName: item['legalName'],
          profile: obj(item['profile']),
          evidence: arr(item['evidence']).map(
            (entry): Loose => ({
              ...entry,
              publishedAt: sourceDate(entry['publishedAt']),
            }),
          ),
          contacts: arr(item['contacts']).filter((contact) => {
            const blocked = loaded.feedback.badContacts.get(
              buyerIdentity(String(item['countryCode'] ?? ''), String(item['legalName'] ?? '')),
            );
            return !blocked?.some((value) =>
              ['email', 'linkedinUrl', 'facebookUrl', 'whatsapp'].some(
                (field) => value === normalizedFactText(String(contact[field] ?? '')),
              ),
            );
          }),
        }));
        const { leads: rawLeads, review } = addProcurement(modelLeads as unknown as DiscoveryLeadInput[], notices);
        const harvestedSeeds = (Array.isArray(completed['globalSeeds']) ? completed['globalSeeds'] : []) as GlobalBuyerSeed[];
        const discoveryCoverage = (
          Array.isArray(completed['discoveryCoverage']) ? completed['discoveryCoverage'] : []
        ) as GlobalDiscoveryCoverageItem[];
        const leads =
          rawLeads.length > 0 && (harvestedSeeds.length > 0 || shouldRunDiscoveryAuthorityVerify)
            ? await verifyDiscoveryLeadsWithAuthority(rawLeads, harvestedSeeds, {
                ...(deps.globalDiscoveryFetch ? { fetchFn: deps.globalDiscoveryFetch } : {}),
                ...(deps.globalDiscoveryDns ? { dnsResolver: deps.globalDiscoveryDns } : {}),
                skipNetworkProbe: !shouldRunDiscoveryAuthorityVerify,
              })
            : rawLeads;
        if (!leads.length && criteria['targetCompany'])
          throw new AppError(422, 'BUYER_NOT_RECONFIRMED', '本次补查没有找到能确认仍为同一家企业的证据');
        const result = await repository.createDiscoveryJob(p, {
          id: ctx.runId,
          companyId: input.companyId,
          marketAnalysisId: loaded.market.id,
          mode: input.mode,
          criteria: {
            ...criteria,
            publicProcurement: notices,
            globalDiscoveryPlan: compactGlobalPlan,
            ...(discoveryCoverage.length ? { discoveryCoverage } : {}),
            ...(arr(completed['procurementCoverage']).length ? { procurementCoverage: completed['procurementCoverage'] } : {}),
            ...(review.length ? { buyerScopeReview: review } : {}),
            ...(typeof completed['sourceWarning'] === 'string' ? { sourceWarning: completed['sourceWarning'] } : {}),
            ...(typeof completed['researchPasses'] === 'number' ? { researchPasses: completed['researchPasses'] } : {}),
          } as never,
          targetCount,
          modelProvider: m.modelProvider,
          modelName: m.modelName,
          modelMode: m.modelMode,
          leads: leads as never,
        } as never);
        if (m.modelMode === 'live' || m.modelMode === 'public-procurement') {
          const product = scopeText(criteria['product']);
          const today = new Date().toISOString().slice(0, 10);
          const observations = [
            ...leadTrails(result.leads, product, today),
            ...notices
              .filter(
                (n) =>
                  n.stage === 'NOTICE' &&
                  n.submissionDeadline &&
                  n.submissionDeadline > today &&
                  result.leads.some(
                    (l) => l.countryCode === n.countryCode && normalizedFactText(l.legalName) === normalizedFactText(n.buyerName),
                  ),
              )
              .map((n) => ({
                country: n.countryCode,
                product,
                buyer: n.buyerName,
                ref: n.id,
                kind: 'NOTICE',
                date: n.checkedAt.slice(0, 10),
                deadline: n.submissionDeadline,
                detail: n.title.slice(0, 340),
                url: n.sourceUrl,
                domestic: n.bidScope === 'DOMESTIC',
              })),
          ];
          if (observations.length) await saveTrails(repository, p, input.companyId, loaded.market.id, observations);
        }
        await repository.appendAudit(p, {
          action: 'WORKFLOW_BUYER_DISCOVERY',
          entityType: 'discovery_job',
          entityId: result.job.id,
          requestId: ctx.stepIdempotencyKey('validate-persist'),
          after: { leadCount: result.leads.length },
        });
        return {
          ...result,
          ...(reused.length ? { reusedBatches } : {}),
          ...(typeof completed['sourceWarning'] === 'string' ? { sourceWarning: completed['sourceWarning'] } : {}),
          ...(!['live', 'public-procurement'].includes(m.modelMode) || m.modelProvider === 'fake'
            ? { warning: '这是模拟获客结果，不可直接触达或视为真实客户' }
            : {}),
        };
      });
    },
  });

  const buyerDevelopment = defineWorkflow({
    name: BUYER_MATCH_WORKFLOW,
    inputSchema: base.merge(buyerPreparationScope).extend({
      resumeMatching: z.boolean().optional(),
      taskId: z.string().uuid().optional(),
    }),
    async run(ctx, input) {
      const principal = actor(ctx.tenantId, input.userId);
      const checked = await ctx.step('resolve-selected-market', async () => {
        try {
          if (input.refreshResearch) throw new AppError(409, 'TARGET_RESEARCH_REQUIRED', '请先更新市场研究并重新选择市场，再开始买家匹配');
          if (input.resumeMatching && !(await repository.getLatestProfile(principal, input.companyId))) {
            throw new AppError(409, 'PROFILE_REQUIRED', '请先导入企业资料，确认产品及用途');
          }
          return await matchingTarget(repository, principal, input.companyId, {
            id: input.targetMarketId,
            reportId: input.reportId,
            countries: [input.countryCode],
            product: input.product,
            hsCode: input.hsCode,
            buyerSegments: input.buyerType ? [input.buyerType] : input.buyerSegments,
            applications: input.application ? [input.application] : [],
          });
        } catch (error) {
          if (!input.resumeMatching || !(error instanceof AppError) || !buyerMatchingBlockers.has(error.code)) throw error;
          return { blocked: { code: error.code, message: error.message } };
        }
      });
      if ('blocked' in checked) {
        const taskId = input.taskId ?? ctx.runId;
        const { code, message } = checked.blocked;
        const ready = buyerPreparationScope.parse(input);
        return ctx.step('save-pending-buyer-match', async () => {
          const task = await repository.updateWorkspaceRecord(principal, input.companyId, BUYER_MATCH_TASK, taskId, {
            ...ready,
            reportId: ready.reportId ?? null,
            targetMarketId: ready.targetMarketId ?? null,
            code,
            message,
            status: 'WAITING',
            attemptId: ctx.runId,
            threadId: input.threadId ?? null,
          });
          const material = deps.materials;
          const threadId = input.threadId;
          let clarificationRunId: string | undefined;
          if (code === 'MARKET_PRODUCT_EVIDENCE_REQUIRED' && threadId && material?.startClarification) {
            const thread = await material.harnessStore.getThread(threadId);
            const profile = await repository.getLatestProfile(principal, input.companyId);
            if (profile && thread?.tenantId === ctx.tenantId && thread.companyId === input.companyId && thread.status === 'active') {
              clarificationRunId = await material.startClarification(principal, {
                companyId: input.companyId,
                threadId,
                profileId: profile.id,
                ...(input.product ? { preferredProduct: input.product } : {}),
              });
            }
          }
          await repository.appendAudit(principal, {
            action: 'BUYER_MATCH_WAITING',
            entityType: 'workspace_record',
            entityId: task.id,
            requestId: ctx.stepIdempotencyKey('save-pending-buyer-match'),
            after: { code, countryCode: input.countryCode },
          });
          return {
            status: 'needs_input',
            taskId,
            attemptId: ctx.runId,
            code,
            message,
            countryCode: input.countryCode,
            product: input.product,
            reportId: input.reportId,
            clarificationRunId,
          };
        });
      }
      const selection = checked;
      const discovery = await buyerDiscovery.run(scopedSteps(ctx, 'buyers'), {
        companyId: input.companyId,
        userId: input.userId,
        mode: 'ICP',
        targetCount: input.targetCount,
        reportId: selection.report.id,
        targetMarketId: selection.target.id,
        countries: [selection.countryCode],
        sourceMode: input.sourceMode,
        reusePrior: input.resumeMatching && !input.newResearch,
        criteria: {
          ...(input.buyerType
            ? { buyerSegments: [input.buyerType] }
            : input.buyerSegments?.length
              ? { buyerSegments: input.buyerSegments }
              : {}),
          ...(input.application ? { applications: [input.application] } : {}),
          ...(input.requiredSignals ? { requiredSignals: input.requiredSignals } : {}),
        },
      });
      if (input.taskId)
        await ctx.step('complete-pending-buyer-match', async () => {
          const task = await repository.updateWorkspaceRecord(principal, input.companyId, BUYER_MATCH_TASK, input.taskId!, {
            status: 'COMPLETED',
            attemptId: ctx.runId,
          });
          await repository.appendAudit(principal, {
            action: 'BUYER_MATCH_RESUMED',
            entityType: 'workspace_record',
            entityId: task.id,
            requestId: ctx.stepIdempotencyKey('complete-pending-buyer-match'),
          });
        });
      return {
        analysis: selection.report,
        evidence: await repository.listMarketEvidence(principal, selection.report.id),
        ...discovery,
        reusedReport: true,
      };
    },
  });

  const buyerEnrichment = defineWorkflow({
    name: 'buyer_enrichment',
    inputSchema: base.extend({ jobId: z.string().uuid(), leadId: z.string().uuid(), recheckSourcesOnly: z.boolean().optional() }),
    async run(ctx, input) {
      const principal = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-buyer-assessment', async () => {
        const job = await repository.getDiscoveryJob(principal, input.jobId);
        if (!job || job.companyId !== input.companyId) throw new AppError(404, 'DISCOVERY_NOT_FOUND', '获客批次不存在');
        const lead = (await repository.listDiscoveryLeads(principal, job.id)).find((item) => item.id === input.leadId);
        if (!lead) throw new AppError(404, 'LEAD_NOT_FOUND', '候选企业不在该获客批次');
        const { report, product } = await buyerScope(repository, principal, job);
        if (!report) throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '未找到原市场研究版本');
        return { job, lead, report, product };
      });
      const result = await buyerDiscovery.run(scopedSteps(ctx, 'verify-buyer'), {
        companyId: input.companyId,
        userId: input.userId,
        mode: 'FOCUS',
        targetCount: 1,
        countries: [loaded.lead.countryCode],
        reportId: loaded.report.id,
        sourceMode: 'live',
        ...(loaded.job.modelMode === 'live' || input.recheckSourcesOnly
          ? { reviewOf: { jobId: input.jobId, leadId: input.leadId, only: !!input.recheckSourcesOnly } }
          : {}),
        targetMarketId: scopeText(loaded.job.criteria['targetMarketId']) || undefined,
        criteria: {
          ...(loaded.product ? { product: loaded.product } : {}),
          parentJobId: loaded.job.id,
          targetCompany: { name: loaded.lead.legalName, domain: loaded.lead.domain },
          evidenceGaps: ['实际采购场景或近期信号', '主体与官网归属', '采购或技术联系人的公开出处'],
        },
      });
      return result;
    },
  });

  const outreachGenerate = defineWorkflow({
    name: 'outreach_generate',
    inputSchema: base.extend({
      customerId: z.string().uuid(),
      channelId: z.string().uuid(),
      targetLanguage: z.string().min(2).optional(),
      purpose: z.literal('FIRST_TOUCH').optional(),
      reuseCurrent: z.boolean().optional(),
      product: z.string().trim().min(1).max(200).optional(),
    }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        const [customer, channels, profile, company] = await Promise.all([
          repository.getCustomer(p, input.customerId),
          repository.listCustomerChannels(p, input.customerId),
          repository.getLatestProfile(p, input.companyId),
          repository.getCompany(p, input.companyId),
        ]);
        if (!customer || customer.companyId !== input.companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        if (customer.status === 'DISQUALIFIED') throw new AppError(409, 'CUSTOMER_DISQUALIFIED', '该客户已被排除，不能生成触达草稿');
        // 就绪门槛（逐行移植旧 outreach.js）：只有通过工作库核验或已激活的客户可生成对外触达。
        if (!['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status)) {
          throw new AppError(409, 'CUSTOMER_NOT_READY', '客户尚未通过工作库核验，不能生成对外触达内容');
        }
        // 已有真实往来的客户拒绝首触，统一回到会话续接。
        const conversation = await repository.getCustomerConversation(p, input.customerId);
        if ((input.purpose ?? 'FIRST_TOUCH') === 'FIRST_TOUCH' && conversation?.lastMessageAt) {
          throw new AppError(409, 'EXISTING_CONVERSATION', '客户已有沟通记录，请在统一会话继续联系');
        }
        if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先生成企业画像，再生成触达草稿');
        const channel = channels.find((item) => item.id === input.channelId);
        if (!channel) throw new AppError(404, 'CHANNEL_NOT_FOUND', '联系渠道不存在');
        // 渠道就绪门槛：仅已确认的真实外联渠道（邮箱/LinkedIn/Facebook/WhatsApp）可执行触达。
        if (
          !['EMAIL', 'LINKEDIN', 'FACEBOOK', 'WHATSAPP'].includes(channel.type) ||
          !['VERIFIED', 'OPERATOR_CONFIRMED'].includes(channel.verificationStatus)
        ) {
          throw new AppError(409, 'CHANNEL_NOT_READY', '该渠道尚未确认或不支持当前触达执行');
        }
        const claims = await loadBusinessClaims(repository, p, input.companyId);
        const approved = claimsForCustomer(claims, customer, input.product).filter((claim) => !claim.sensitive);
        if (!approved.length)
          throw new AppError(409, 'APPROVED_CLAIM_REQUIRED', '至少需要一条已批准企业事实才能生成触达内容，请先确认有可公开的依据');
        await assertContact(repository, p, input, 'outreach', undefined, { preparation: true });
        const drafts = await repository.listOutreachDrafts(p, input.customerId);
        return { customer, channel, profile, company, claims: approved, drafts };
      });
      const outreachAiCtx = await buildOutreachReplyAiContext(repository, p, input.companyId, input.customerId, input.product).catch(
        () => null,
      );
      const language =
        input.targetLanguage ?? outreachAiCtx?.overrideLanguage ?? inferOutreachLanguage(loaded.customer.countryCode ?? 'CN');
      if (input.reuseCurrent) {
        const previous = loaded.drafts.find((d) => d.channelId === input.channelId && ['DRAFT', 'REVIEWED', 'COPIED'].includes(d.status));
        if (previous && previous.targetLanguage.toLowerCase() === language.toLowerCase()) {
          await assertCurrentClaimBasis(repository, p, input.companyId, previous.evidenceClaimIds, true);
          if (input.product) throw new AppError(409, 'EXISTING_DRAFT', '已有同渠道草稿。请先查看原稿，确认需要改写后再生成新版本。');
          return { draft: previous };
        }
        if (previous && (previous.status !== 'DRAFT' || input.threadId))
          throw new AppError(409, 'EXISTING_DRAFT', '此渠道已有其他语言版本，请核对并确认改写。');
      }
      const generated = await ctx.step('call-model', async () =>
        gateway.generateOutreachDraft({
          company: loaded.company,
          customer: loaded.customer,
          channel: loaded.channel,
          profile: outreachAiCtx
            ? attachAiDirectivesToProfile(businessProfile(loaded.profile, loaded.claims), outreachAiCtx.directivesPayload)
            : businessProfile(loaded.profile, loaded.claims),
          approvedClaims: loaded.claims,
          targetLanguage: language,
        } as never),
      );
      return ctx.step('validate-persist', async () => {
        const existing = await repository.getOutreachDraft(p, ctx.runId);
        if (existing) return { draft: existing };
        if ((await repository.getCustomerConversation(p, input.customerId))?.lastMessageAt) {
          throw new AppError(409, 'EXISTING_CONVERSATION', '该客户已有最新往来，请在统一会话继续联系');
        }
        const m = modelMeta(generated);
        const row = obj(generated);
        const evidenceClaimIds = draftEvidenceIds(row['evidenceClaimIds'], loaded.claims);
        await assertCurrentClaimBasis(repository, p, input.companyId, evidenceClaimIds, true);
        await assertContact(repository, p, input, 'outreach', undefined, { preparation: true });
        const draft = await repository.createOutreachDraft(p, {
          id: ctx.runId,
          companyId: input.companyId,
          customerId: input.customerId,
          channelId: input.channelId,
          channelType: loaded.channel.type,
          targetLanguage: language,
          subject: typeof row['subject'] === 'string' ? row['subject'] : null,
          chineseText: String(row['chineseText'] ?? ''),
          localizedText: String(row['localizedText'] ?? row['chineseText'] ?? ''),
          rationale: strArr(row['rationale']),
          warnings: [...strArr(row['warnings']), ...(!loaded.claims.length ? ['缺少适用于本客户且可对外引用的产品主张，仅询问需求'] : [])],
          evidenceClaimIds,
          modelProvider: m.modelProvider,
          modelName: m.modelName,
          modelMode: m.modelMode,
          parentDraftId: latestReplaceableDraftId(loaded.drafts, input.channelId),
        } as never);
        await repository.appendAudit(p, {
          action: 'WORKFLOW_OUTREACH_GENERATE',
          entityType: 'outreach_draft',
          entityId: draft.id,
          requestId: ctx.stepIdempotencyKey('validate-persist'),
        });
        return { draft };
      });
    },
  });

  const conversationReply = defineWorkflow({
    name: 'conversation_reply',
    inputSchema: base.extend({
      conversationId: z.string().uuid(),
      product: z.string().trim().min(1).max(200).optional(),
      channelId: z.string().uuid().optional(),
      targetLanguage: z.string().min(2).max(60).optional(),
      reuseCurrent: z.boolean().optional(),
      // 履约主动去信的业务意图通道（催款/发货通知/单证传递）：运营意图与关键事实由此进入拟稿上下文。
      purpose: z.string().trim().min(2).max(500).optional(),
    }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        const conversation = await repository.getConversation(p, input.conversationId);
        if (!conversation || conversation.companyId !== input.companyId) throw new AppError(404, 'CONVERSATION_NOT_FOUND', '会话不存在');
        const [messages, customer, channels, profile, company] = await Promise.all([
          repository.listConversationMessages(p, conversation.id),
          repository.getCustomer(p, conversation.customerId),
          repository.listCustomerChannels(p, conversation.customerId),
          repository.getLatestProfile(p, input.companyId),
          repository.getCompany(p, input.companyId),
        ]);
        if (!customer) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先生成企业画像，再生成回复草稿');
        if (!messages.length) throw new AppError(409, 'MESSAGE_REQUIRED', '当前会话还没有往来消息，不能生成回复草稿');
        // 已批准企业事实是回复生成的硬门槛（对齐旧 conversations.js）。
        const claims = await loadBusinessClaims(repository, p, input.companyId);
        const approved = claimsForCustomer(claims, customer, input.product).filter((claim) => !claim.sensitive);
        if (!approved.length) throw new AppError(409, 'APPROVED_CLAIM_REQUIRED', '至少需要一条已批准企业事实且可对外使用');
        // 渠道解析：显式 channelId 必须属于该客户；缺省回落到最近一条入站消息的渠道。
        const inbound = [...messages].reverse().find((message) => message.direction === 'INBOUND');
        let channel: CustomerChannel | undefined;
        if (input.channelId) {
          channel = channels.find((item) => item.id === input.channelId);
          if (!channel) throw new AppError(404, 'CHANNEL_NOT_FOUND', '联系渠道不存在');
        } else {
          channel = inbound ? channels.find((item) => item.id === inbound.channelId) : channels.length === 1 ? channels[0] : undefined;
        }
        if (!channel) throw new AppError(404, 'CHANNEL_NOT_FOUND', '联系渠道不存在');
        if (inbound && inbound.channelId !== channel.id) throw new AppError(409, 'REPLY_CHANNEL_CHANGED', '请使用本次来信的原渠道回复');
        await assertContact(
          repository,
          p,
          { companyId: input.companyId, customerId: customer.id, channelId: channel.id },
          'reply',
          undefined,
          {
            preparation: true,
          },
        );
        const drafts = await repository.listReplyDrafts(p, conversation.id);
        const targetLanguage = input.targetLanguage ?? inferReplyLanguage(customer.countryCode);
        const existing =
          input.reuseCurrent && !input.product && !input.purpose
            ? await reusableReply(repository, p, drafts, messages.at(-1)!, channel.id, targetLanguage)
            : undefined;
        return { conversation, messages, customer, channels, channel, profile, company, approved, inbound, drafts, existing };
      });
      if (loaded.existing) {
        await assertReplyCurrent(repository, p, loaded.existing);
        return { draft: loaded.existing, reused: true };
      }
      const replyAiCtx = await buildOutreachReplyAiContext(repository, p, input.companyId, loaded.customer.id, input.product).catch(
        () => null,
      );
      // 语言链三级裁决（安全终审 Wave 2）：显式入参/人工设置 > 买家实际来信检测 > 国码窄映射。
      const latestInbound = [...loaded.messages].reverse().find((m) => m.direction === 'INBOUND');
      const detectedLanguage = latestInbound ? detectLetterLanguage(latestInbound.originalText ?? '') : null;
      const targetLanguage =
        input.targetLanguage ?? replyAiCtx?.overrideLanguage ?? detectedLanguage ?? inferReplyLanguage(loaded.customer.countryCode ?? '');
      const generated = await ctx.step('call-model', async () =>
        gateway.generateConversationReply({
          company: loaded.company,
          conversation: loaded.conversation,
          messages: loaded.messages,
          customer: loaded.customer,
          channel: loaded.channel,
          channels: loaded.channels,
          purpose: input.purpose,
          profile: replyAiCtx
            ? attachAiDirectivesToProfile(businessProfile(loaded.profile, loaded.approved), replyAiCtx.directivesPayload)
            : businessProfile(loaded.profile, loaded.approved),
          approvedClaims: loaded.approved,
          targetLanguage,
        } as never),
      );
      return ctx.step('validate-persist', async () => {
        const beforeLast = loaded.messages.at(-1)?.id;
        const afterMessages = await repository.listConversationMessages(p, input.conversationId);
        if ((afterMessages.at(-1)?.id ?? undefined) !== beforeLast) {
          throw new AppError(409, 'NEW_MESSAGE', '拟稿期间收到新消息，请根据最新往来重新拟稿');
        }
        const m = modelMeta(generated);
        const row = obj(generated);
        const id = replyDraftId(ctx.runId, input.conversationId);
        const evidenceClaimIds = draftEvidenceIds(row['evidenceClaimIds'], loaded.approved);
        await assertCurrentClaimBasis(repository, p, input.companyId, evidenceClaimIds, true);
        await assertContact(
          repository,
          p,
          { companyId: input.companyId, customerId: loaded.customer.id, channelId: loaded.channel.id },
          'reply',
          undefined,
          { preparation: true },
        );
        const currentDrafts = await repository.listReplyDrafts(p, input.conversationId);
        const draft = await repository.createReplyDraft(p, {
          id,
          basisMessageId: beforeLast,
          reuseExisting: input.reuseCurrent && !input.product && !input.purpose,
          companyId: input.companyId,
          conversationId: input.conversationId,
          customerId: loaded.customer.id,
          channelId: loaded.channel.id,
          channelType: loaded.channel.type,
          targetLanguage,
          subject: typeof row['subject'] === 'string' ? row['subject'] : null,
          chineseText: String(row['chineseText'] ?? ''),
          localizedText: String(row['localizedText'] ?? row['chineseText'] ?? ''),
          rationale: strArr(row['rationale']),
          communicationSummary: String(row['communicationSummary'] ?? ''),
          missingInformation: strArr(row['missingInformation']),
          recommendedNextAction: String(row['recommendedNextAction'] ?? '人工复核后回复'),
          warnings: [
            ...strArr(row['warnings']),
            ...(!loaded.approved.length ? ['当前产品缺少已授权对外使用的依据，请仅回复已知需求和后续核对安排'] : []),
          ],
          evidenceClaimIds,
          modelProvider: m.modelProvider,
          modelName: m.modelName,
          modelMode: m.modelMode,
          parentDraftId: latestReplaceableReplyDraftId(currentDrafts, loaded.channel.id),
        } as never);
        if (draft.id === id)
          await repository.appendAudit(p, {
            action: 'WORKFLOW_CONVERSATION_REPLY',
            entityType: 'reply_draft',
            entityId: draft.id,
            requestId: ctx.stepIdempotencyKey('validate-persist'),
          });
        return { draft, reused: draft.id !== id };
      });
    },
  });

  const mailboxTriage = defineWorkflow({
    name: 'mailbox_triage',
    inputSchema: base.extend({ subscription: z.string().uuid().optional(), dueAt: z.string().datetime().optional() }),
    async run(ctx, input) {
      if (input.dueAt) await ctx.sleep(Math.max(1, Date.parse(input.dueAt) - Date.now()));
      const p = actor(ctx.tenantId, input.userId);
      const member = (await repository.listTenantMembers(p)).find((item) => item.id === p.userId);
      if (!member || member.status !== 'ACTIVE' || !['OWNER', 'ADMIN', 'OPERATOR'].includes(member.role)) {
        throw new AppError(403, 'FORBIDDEN', '发起人已无权同步企业邮箱');
      }
      const principal = { ...p, email: member.email, role: member.role };
      const subscribed = async () =>
        (await repository.listWorkspaceRecords(principal, input.companyId, 'MAILBOX_AUTOMATION'))[0]?.data['subscription'] ===
        input.subscription;
      if (input.subscription && !(await subscribed())) return { drafts: [], imported: 0 };
      const sync = deps.syncInbox;
      if (!sync) throw new AppError(503, 'EMAIL_SYNC_NOT_CONFIGURED', '邮箱同步服务尚未配置');
      if (input.subscription && input.dueAt && deps.scheduleInbox) {
        const subscription = input.subscription;
        const schedule = deps.scheduleInbox;
        const dueAt = new Date(Math.max(Date.parse(input.dueAt) + 15 * 60_000, Date.now() + 30_000)).toISOString();
        await ctx.step('schedule-inbox-check', async () => {
          if (!(await subscribed())) return false;
          await schedule(principal, input.companyId, subscription, dueAt);
          return true;
        });
      }
      const synced = await ctx.step('sync-inbox', async () => {
        try {
          return { ...(await sync(principal, input.companyId, ctx.stepIdempotencyKey('sync-inbox'))), syncError: null };
        } catch (error) {
          if (!input.subscription || !(error instanceof AppError)) throw error;
          return { imported: 0, unmatched: 0, failed: 0, syncedAt: new Date().toISOString(), syncError: error.message };
        }
      });
      let inquiryAssessedCount = 0;
      const queue = await ctx.step('find-mail-needing-reply', async () => {
        const pending: Array<{ conversationId: string; channelId: string }> = [];
        const reused: ReplyDraft[] = [];
        const unverified: Array<{ conversationId: string; message: string }> = [];
        if (synced.syncError) return { pending, reused, unverified };
        const conversations = await repository.listConversations(principal, input.companyId);
        const recent = await repository.listRecentConversationMessages(
          principal,
          conversations.map((c) => c.id),
          1,
        );
        const { blocked } = await contactPolicies(repository, principal, input.companyId);
        const statuses = new Map((await repository.listCustomers(principal, input.companyId)).map((c) => [c.id, c.status]));
        for (const conversation of conversations) {
          if (
            blocked.has(conversation.customerId) ||
            conversation.state !== 'NEEDS_REPLY' ||
            statuses.get(conversation.customerId) === 'DISQUALIFIED'
          )
            continue;
          const latest = recent.get(conversation.id)?.messages.at(-1);
          if (!latest || latest.direction !== 'INBOUND' || latest.channelType !== 'EMAIL') continue;
          if (statuses.get(conversation.customerId) === 'VERIFYING') {
            unverified.push({ conversationId: conversation.id, message: '已收取来信，请先完成客户核验再拟稿。' });
            continue;
          }
          /* 询盘意向钩子：来信已同步且会话需回复——此时正是运营最需要意向分诊的时刻。
           * 内联评估（非 fire-and-forget）：durable step 保证幂等/可观测；每轮上限 5 次控制成本。
           * staleness 闸门在服务内——已覆盖最新来信的会话不会重复花钱；单会话失败不阻塞分诊主链。 */
          if (inquiryAssessedCount < 5) {
            try {
              const inquiry = await ctx.step(`inquiry-${conversation.id}`, async () =>
                assessConversationInquiry(repository, gateway, principal, conversation.customerId),
              );
              if (inquiry.assessed) inquiryAssessedCount += 1;
            } catch {
              /* 单会话评估失败（模型抖动/余额闸）不阻塞邮件分诊 */
            }
          }
          const draft = await reusableReply(
            repository,
            principal,
            await repository.listReplyDrafts(principal, conversation.id),
            latest,
            latest.channelId,
          );
          if (draft && reused.length < 5) reused.push(draft);
          if (!draft && pending.length < 5) pending.push({ conversationId: conversation.id, channelId: latest.channelId });
          if (pending.length >= 5 && reused.length >= 5) break;
        }
        return { pending, reused, unverified };
      });
      const drafts = [];
      const skipped: Array<{ conversationId: string; message: string }> = Array.isArray(queue) ? [] : [...(queue.unverified ?? [])];
      const pending = Array.isArray(queue) ? (queue as Array<{ conversationId: string; channelId: string }>) : queue.pending;
      for (const item of pending) {
        const prefix = `reply-${item.conversationId}`;
        try {
          const reply = await conversationReply.run(scopedSteps(ctx, prefix), {
            companyId: input.companyId,
            userId: input.userId,
            ...item,
            reuseCurrent: true,
          });
          drafts.push(reply.draft);
        } catch (error) {
          if (!(error instanceof AppError) && !(error instanceof StepRetriesExhaustedError)) throw error;
          skipped.push({ conversationId: item.conversationId, message: error.message });
        }
      }
      const { blocked } = await contactPolicies(repository, principal, input.companyId);
      const dueFollowUps = (await repository.listFollowUpPlans(principal, input.companyId, 'OPEN')).filter(
        (plan) => !blocked.has(plan.customerId) && plan.dueAt && Date.parse(plan.dueAt) <= Date.now(),
      ).length;
      return { ...synced, drafts, reusedDrafts: Array.isArray(queue) ? [] : queue.reused, skipped, dueFollowUps };
    },
  });

  const followupRefresh = defineWorkflow({
    name: 'followup_refresh',
    inputSchema: base.extend({ incremental: z.boolean().optional(), customerId: z.string().uuid().optional() }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        const company = await repository.getCompany(p, input.companyId);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
        const profile = await repository.getLatestProfile(p, input.companyId);
        if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先生成企业画像，再刷新跟进计划');
        const claims = await loadBusinessClaims(repository, p, input.companyId);
        const approved = claims.filter((claim) => claim.status === 'APPROVED');
        if (!approved.length) throw new AppError(409, 'APPROVED_CLAIM_REQUIRED', '至少需要一条已批准企业事实');
        return { company, profile, approved };
      });
      const prepare = async (conversation: Conversation, nowIso: string, currentOnly: boolean) => {
        const [messages, customer, channels, drafts] = await Promise.all([
          repository.listConversationMessages(p, conversation.id),
          repository.getCustomer(p, conversation.customerId),
          repository.listCustomerChannels(p, conversation.customerId),
          repository.listReplyDrafts(p, conversation.id),
        ]);
        const lastMessage = messages.at(-1);
        if (!customer || (currentOnly && (!lastMessage || customer.status === 'DISQUALIFIED'))) return null;
        // 确定性调度（对齐旧 follow-up.js deriveSchedule）：reason/priority/dueAt 完全由规则推导，
        // 模型输出不得覆盖；模型只补全沟通摘要/风险/建议等分析性字段。
        const schedule = deriveFollowUpSchedule(conversation, currentOnly && lastMessage ? Date.parse(lastMessage.occurredAt) : undefined);
        const latestReplyDraft = drafts.find((draft) => draft.status !== 'SUPERSEDED') ?? null;
        const eligible = currentOnly
          ? channels.filter(
              (channel) => channel.type !== 'WEBSITE' && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(channel.verificationStatus),
            )
          : channels;
        const suggested =
          eligible.find((item) => item.id === lastMessage?.channelId) ??
          eligible.find((item) => item.verificationStatus !== 'UNVERIFIED') ??
          eligible[0] ??
          null;
        const profileObj = obj(customer.profile);
        const rawSignal =
          typeof profileObj['currentSignal'] === 'string' && String(profileObj['currentSignal']).trim()
            ? String(profileObj['currentSignal']).trim()
            : Array.isArray(profileObj['projectAndPurchaseSignals'])
              ? (profileObj['projectAndPurchaseSignals'] as Array<Record<string, unknown>>)
                  .map((s) => String(s?.['summary'] ?? s?.['title'] ?? s?.['signal'] ?? '').trim())
                  .filter(Boolean)
                  .slice(0, 2)
                  .join('；')
              : '';
        const knownEnterpriseSignal = rawSignal ? { text: rawSignal, observedAt: null, source: 'customer_profile' } : null;
        const approved = currentOnly ? claimsForCustomer(loaded.approved, customer).filter((claim) => !claim.sensitive) : loaded.approved;
        const feedback = responseStrategy(lastMessage);
        const reviewOnly = feedback && feedback.action !== 'reply';
        const followUpAiCtx = await buildOutreachReplyAiContext(repository, p, input.companyId, customer.id).catch(() => null);
        const generated = obj(
          await gateway.generateFollowUpAnalysis({
            company: loaded.company,
            profile: followUpAiCtx
              ? attachAiDirectivesToProfile(businessProfile(loaded.profile, approved), followUpAiCtx.directivesPayload)
              : businessProfile(loaded.profile, approved),
            approvedClaims: approved,
            customer,
            conversation,
            messages,
            latestReplyDraft: latestReplyDraft
              ? {
                  chineseText: latestReplyDraft.chineseText,
                  communicationSummary: latestReplyDraft.communicationSummary,
                  missingInformation: latestReplyDraft.missingInformation,
                  recommendedNextAction: latestReplyDraft.recommendedNextAction,
                }
              : null,
            knownEnterpriseSignal,
            deterministicContext: {
              reason: schedule.reason,
              priority: schedule.priority,
              dueAt: schedule.dueAt,
              ...(feedback ? { customerFeedback: feedback } : {}),
              suggestedChannelType: reviewOnly ? null : (suggested?.type ?? null),
              now: nowIso,
            },
          } as never),
        );
        const m = modelMeta(generated);
        return {
          messageId: lastMessage?.id,
          data: {
            companyId: input.companyId,
            customerId: conversation.customerId,
            conversationId: conversation.id,
            ownerUserId: conversation.ownerUserId,
            reason: schedule.reason,
            priority: schedule.priority,
            dueAt: schedule.dueAt,
            suggestedChannelId: reviewOnly ? null : (suggested?.id ?? null),
            suggestedChannelType: reviewOnly ? null : (suggested?.type ?? null),
            communicationSummary: String(generated['communicationSummary'] ?? ''),
            enterpriseSignalSummary: String(generated['enterpriseSignalSummary'] ?? ''),
            enterpriseSignalObservedAt: null,
            missingInformation: strArr(generated['missingInformation']),
            riskAssessment: String(generated['riskAssessment'] ?? ''),
            recommendedAction: feedback?.next ?? String(generated['recommendedAction'] ?? ''),
            messageGoal: reviewOnly ? '仅内部复查，暂不联系客户' : String(generated['messageGoal'] ?? ''),
            rationale: strArr(generated['rationale']),
            modelProvider: m.modelProvider,
            modelName: m.modelName,
            modelMode: m.modelMode,
          },
        };
      };
      if (input.incremental) {
        const queue = await ctx.step('find-followups-to-prepare', async () => {
          const [conversations, plans, customers] = await Promise.all([
            repository.listConversations(p, input.companyId),
            repository.listFollowUpPlans(p, input.companyId),
            repository.listCustomers(p, input.companyId),
          ]);
          const { blocked } = await contactPolicies(repository, p, input.companyId);
          const usable = new Set(
            customers.filter((customer) => customer.status !== 'DISQUALIFIED' && !blocked.has(customer.id)).map((customer) => customer.id),
          );
          const existing: FollowUpPlan[] = [];
          const pending: Conversation[] = [];
          for (const conversation of conversations) {
            if (
              !conversation.lastMessageAt ||
              !usable.has(conversation.customerId) ||
              (input.customerId && input.customerId !== conversation.customerId)
            )
              continue;
            const schedule = deriveFollowUpSchedule(conversation, Date.parse(conversation.lastMessageAt));
            const history = plans.filter((plan) => plan.conversationId === conversation.id && plan.reason === schedule.reason);
            const open = history.find((plan) => plan.status === 'OPEN');
            const completed = history.some((plan) => plan.status === 'COMPLETED' && plan.createdAt >= conversation.lastMessageAt!);
            if (open) existing.push(open);
            else if (!completed) pending.push(conversation);
          }
          return { pending, existing, at: new Date().toISOString() };
        });
        const results = [...queue.existing];
        const skipped: string[] = [];
        for (const conversation of queue.pending) {
          const prepared = await ctx.step('analyze-followup-' + conversation.id, async () => {
            const current = await repository.getConversation(p, conversation.id);
            if (current?.lastMessageAt !== conversation.lastMessageAt || current?.state !== conversation.state) return null;
            const draft = await prepare(conversation, queue.at, true);
            return draft ? { ...draft, id: randomUUID() } : null;
          });
          if (!prepared?.messageId) {
            skipped.push(conversation.customerId);
            continue;
          }
          const expectedMessageId = prepared.messageId;
          const plan = await ctx.step('save-followup-' + conversation.id, async () => {
            try {
              return await repository.replaceOpenFollowUpPlan(p, {
                ...prepared.data,
                id: prepared.id,
                expectedMessageId,
                expectedConversationState: conversation.state,
                reuseOpen: true,
              });
            } catch (error) {
              if (!(error instanceof AppError) || error.code !== 'FOLLOWUP_CONTEXT_CHANGED') throw error;
              return null;
            }
          });
          if (plan?.status === 'OPEN') results.push(plan);
          else skipped.push(conversation.customerId);
        }
        await ctx.step('audit-followup-refresh', () =>
          repository.appendAudit(p, {
            action: 'WORKFLOW_FOLLOWUP_REFRESH',
            entityType: 'company',
            entityId: input.companyId,
            requestId: ctx.stepIdempotencyKey('audit-followup-refresh'),
            after: { count: results.length, reused: queue.existing.length, skipped: skipped.length },
          }),
        );
        return { plans: results, count: results.length, reused: queue.existing.length, skipped };
      }
      // 已在运行的旧任务沿用原检查点顺序。
      return ctx.step('refresh-all', async () => {
        const conversations = await repository.listConversations(p, input.companyId);
        const results = [];
        const nowIso = new Date().toISOString();
        const { blocked } = await contactPolicies(repository, p, input.companyId);
        for (const conversation of conversations) {
          if (blocked.has(conversation.customerId)) continue;
          const prepared = await prepare(conversation, nowIso, false);
          if (prepared) results.push(await repository.replaceOpenFollowUpPlan(p, prepared.data));
        }
        await repository.appendAudit(p, {
          action: 'WORKFLOW_FOLLOWUP_REFRESH',
          entityType: 'company',
          entityId: input.companyId,
          requestId: ctx.stepIdempotencyKey('refresh-all'),
          after: { count: results.length },
        });
        return { plans: results, count: results.length };
      });
    },
  });

  const opportunityAssess = defineWorkflow({
    name: 'opportunity_assess',
    inputSchema: base
      .extend({
        customerId: z.string().uuid(),
        create: z.boolean().default(false),
        // 人工确认入参（对齐旧 opportunities.js createBody）：demandConfirmed/customerWillingNextStep
        // 是人工确认语义（旧 z.literal(true) 校验），模型契约中不存在这两个布尔，不得读模型输出；
        // customerNextStep/sellerNextStep/nextStepAt 为人工必填，模型建议不参与创建。
        demandConfirmed: z.boolean().optional(),
        customerWillingNextStep: z.boolean().optional(),
        title: z.string().trim().min(3).max(200).optional(),
        demandSummary: z.string().trim().min(3).max(1500).optional(),
        customerNextStep: z.string().trim().min(3).max(800).optional(),
        sellerNextStep: z.string().trim().min(3).max(800).optional(),
        nextStepAt: z.string().datetime().optional(),
      })
      .superRefine((value, issueCtx) => {
        // 创建时恢复旧 createBody 全量必填校验（zod 拒绝 → 400 VALIDATION_ERROR，先于模型调用）。
        if (!value.create) return;
        const fail = (path: string, message: string): void => {
          issueCtx.addIssue({ code: 'custom', path: [path], message });
        };
        if (value.demandConfirmed !== true) fail('demandConfirmed', '创建商机前必须由人工确认客户存在真实需求');
        if (value.customerWillingNextStep !== true) fail('customerWillingNextStep', '创建商机前必须由人工确认客户愿意推进下一步');
        if (!value.customerNextStep) fail('customerNextStep', '创建商机必须填写客户下一步安排');
        if (!value.sellerNextStep) fail('sellerNextStep', '创建商机必须填写我方下一步安排');
        if (!value.nextStepAt) fail('nextStepAt', '创建商机必须填写下一步时间');
      }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        const [customer, company, profile, conversation] = await Promise.all([
          repository.getCustomer(p, input.customerId),
          repository.getCompany(p, input.companyId),
          repository.getLatestProfile(p, input.companyId),
          repository.getCustomerConversation(p, input.customerId),
        ]);
        if (!customer) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const messages = conversation ? await repository.listConversationMessages(p, conversation.id) : [];
        const claims = profile ? await loadBusinessClaims(repository, p, input.companyId) : [];
        const opportunities = await repository.listOpportunities(p, input.companyId);
        // 六道门槛（逐行移植旧 opportunities.js assess L111-127，抛错顺序固定）。
        assertOpportunityCreateEligible({
          activeOpportunityExists: opportunities.some(
            (item) => item.customerId === input.customerId && ['ACTIVE', 'ON_HOLD'].includes(item.status),
          ),
          hasCompanyAndProfile: Boolean(company && profile),
          hasConversation: Boolean(conversation),
          hasInboundMessage: messages.some((message) => message.direction === 'INBOUND'),
          approvedClaimCount: claims.filter((claim) => claim.status === 'APPROVED').length,
          customerCompanyId: customer.companyId,
          companyId: input.companyId,
        });
        return { customer, company, profile, conversation, messages, claims: claims.filter((claim) => claim.status === 'APPROVED') };
      });
      const generated = await ctx.step('call-model', async () => {
        const aiCtx = await buildOutreachReplyAiContext(repository, p, input.companyId, input.customerId).catch(() => null);
        const baseProf = loaded.profile ? businessProfile(loaded.profile, loaded.claims) : null;
        return gateway.assessOpportunity({
          company: loaded.company,
          profile: baseProf ? (aiCtx ? attachAiDirectivesToProfile(baseProf, aiCtx.directivesPayload) : baseProf) : null,
          approvedClaims: loaded.claims,
          customer: loaded.customer,
          conversation: loaded.conversation,
          messages: loaded.messages,
        } as never);
      });
      return ctx.step('persist-if-create', async () => {
        const row = obj(generated);
        const eligible = Boolean(row['eligible']);
        assertOpportunityEligible(eligible, input.create === false, row);
        if (!input.create) return { assessment: row, opportunity: null, tasks: [] };
        const m = modelMeta(generated);
        const opportunity = await repository.createOpportunity(p, {
          companyId: input.companyId,
          customerId: input.customerId,
          conversationId: loaded.conversation!.id,
          // 契约字段是 suggestedTitle（模型契约不存在 title）；人工 title 优先（对齐旧 opportunities.js L62）。
          title: input.title ?? String(row['suggestedTitle'] ?? `${loaded.customer.legalName} 商机`),
          // owner 恢复旧语义：会话负责人（conversation.ownerUserId），不是发起评估的操作者。
          ownerUserId: loaded.conversation!.ownerUserId,
          demandSummary: input.demandSummary ?? String(row['demandSummary'] ?? ''),
          // 双方下一步与时间点为人工必填入参（superRefine 已在启动时拦截缺漏），模型建议不参与创建。
          customerNextStep: input.customerNextStep!,
          sellerNextStep: input.sellerNextStep!,
          nextStepAt: input.nextStepAt!,
          // 两布尔为人工确认语义（旧 z.literal(true)），创建时恒为 true；不得读模型输出。
          demandConfirmed: true,
          customerWillingNextStep: true,
          quantityOrTimelineConfirmed: Boolean(row['quantityOrTimelineConfirmed']),
          technicalFitVerified: Boolean(row['technicalFitVerified']),
          decisionChain: Array.isArray(row['decisionChain']) ? row['decisionChain'] : [],
          missingConditions: strArr(row['missingConditions']),
          riskSummary: String(row['riskSummary'] ?? ''),
          modelProvider: m.modelProvider,
          modelName: m.modelName,
          modelMode: m.modelMode,
        } as never);
        // 协同任务按模型建议逐条创建（旧 opportunities.js L67-69 类型化任务）：
        // 经办人为操作者（旧 request.user.userId），截止时间为人工必填 nextStepAt；
        // type 非法（PG 枚举外）或标题缺失的建议跳过，避免脏数据撞枚举约束。
        const tasks = [];
        for (const suggested of arr(row['suggestedTasks'])) {
          const type = String(suggested['type'] ?? '');
          const title = String(suggested['title'] ?? '').trim();
          if (!OPPORTUNITY_TASK_TYPES.has(type) || !title) continue;
          tasks.push(
            await repository.createOpportunityTask(p, {
              companyId: input.companyId,
              opportunityId: opportunity.id,
              customerId: input.customerId,
              type,
              title,
              assigneeUserId: input.userId,
              dueAt: input.nextStepAt!,
            } as never),
          );
        }
        await repository.appendAudit(p, {
          action: 'WORKFLOW_OPPORTUNITY_CREATE',
          entityType: 'opportunity',
          entityId: opportunity.id,
          requestId: ctx.stepIdempotencyKey('persist-if-create'),
        });
        return { assessment: row, opportunity, tasks };
      });
    },
  });

  const prepareRfq = defineWorkflow({
    name: 'prepare_rfq',
    inputSchema: base.extend({ customerId: z.string().uuid() }),
    async run(ctx, input) {
      const principal = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-inquiry', async () => {
        const customer = await repository.getCustomer(principal, input.customerId);
        if (!customer || customer.companyId !== input.companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const conversation = await repository.getCustomerConversation(principal, input.customerId);
        if (!conversation?.latestInboundAt) throw new AppError(409, 'INQUIRY_REQUIRED', '请先录入或同步客户询盘');
        const messages = await repository.listConversationMessages(principal, conversation.id);
        const latest = messages.at(-1);
        const existing =
          latest?.direction === 'INBOUND'
            ? await reusableReply(
                repository,
                principal,
                await repository.listReplyDrafts(principal, conversation.id),
                latest,
                latest.channelId,
              )
            : undefined;
        const opportunity = await repository.getActiveCustomerOpportunity(principal, input.customerId);
        return { conversation, latest, existing, opportunity };
      });
      const result = loaded.opportunity
        ? { opportunity: loaded.opportunity, assessment: null }
        : await opportunityAssess.run(scopedSteps(ctx, 'qualify'), { ...input, create: false });
      let draft: ReplyDraft | null = null;
      let replyIssue: { code: string; message: string } | null = null;
      if (loaded.latest?.direction === 'INBOUND') {
        try {
          if (loaded.existing) {
            await assertReplyCurrent(repository, principal, loaded.existing);
            await assertCurrentClaimBasis(repository, principal, input.companyId, loaded.existing.evidenceClaimIds ?? [], true);
            await assertContact(repository, principal, loaded.existing, 'reply', undefined, { preparation: true });
            draft = loaded.existing;
          } else {
            draft = (
              await conversationReply.run(scopedSteps(ctx, 'reply'), {
                ...input,
                conversationId: loaded.conversation.id,
                channelId: loaded.latest.channelId,
                reuseCurrent: true,
              })
            ).draft;
          }
        } catch (error) {
          if (
            !(error instanceof AppError) ||
            ![
              'REPLY_OUTDATED',
              'NEW_MESSAGE',
              'PROFILE_REQUIRED',
              'APPROVED_CLAIM_REQUIRED',
              'DRAFT_EVIDENCE_CHANGED',
              'DRAFT_EVIDENCE_INVALID',
              'CONTACT_STOPPED',
              'CONTACT_PAUSED',
              'ALREADY_DISPATCHING',
              'CHANNEL_NOT_FOUND',
              'REPLY_DRAFT_CHANGED',
            ].includes(error.code)
          )
            throw error;
          replyIssue = { code: error.code, message: error.message };
        }
      }
      return {
        ...result,
        draft,
        inquiry: {
          conversationId: loaded.conversation.id,
          messageId: loaded.latest?.direction === 'INBOUND' ? loaded.latest.id : null,
          status: draft ? 'READY_FOR_REVIEW' : replyIssue ? 'NEEDS_ATTENTION' : 'AWAITING_CUSTOMER',
          issue: replyIssue,
        },
      };
    },
  });

  const reviewGenerate = defineWorkflow({
    name: 'review_generate',
    inputSchema: base.extend({
      periodStart: z.string().datetime().optional(),
      periodEnd: z.string().datetime().optional(),
    }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      // 缺省周期：最近 30 天（旧系统由调用方显式指定；对话场景需要默认值）。
      const periodEnd = input.periodEnd ?? new Date().toISOString();
      const periodStart = input.periodStart ?? new Date(Date.parse(periodEnd) - 30 * 86_400_000).toISOString();
      const loaded = await ctx.step('load-context', async () => {
        if (Date.parse(periodEnd) <= Date.parse(periodStart)) throw new AppError(400, 'VALIDATION_ERROR', '结束时间必须晚于开始时间');
        const company = await repository.getCompany(p, input.companyId);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
        const profile = await repository.getLatestProfile(p, input.companyId);
        if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先生成企业画像，再生成经营复盘');
        const claims = await loadBusinessClaims(repository, p, input.companyId);
        const aggregate = await collectReviewAggregate(
          repository,
          p,
          input.companyId,
          periodStart,
          periodEnd,
          Boolean(deps.privateTenantId && deps.privateTenantId === ctx.tenantId),
        );
        return { company, profile, claims, aggregate };
      });
      await ctx.step('check-approved-claims', async () => {
        if (!loaded.claims.some((claim) => claim.status === 'APPROVED')) {
          throw new AppError(409, 'APPROVED_CLAIM_REQUIRED', '至少需要一条已批准的企业事实主张，才能生成经营复盘');
        }
      });
      const generated = await ctx.step('call-model', async () => {
        const aiDirectives = await buildCompanyAiExecutionContext(repository, p, input.companyId).catch(() => null);
        return gateway.analyzeReview({
          company: loaded.company,
          period: { start: periodStart, end: periodEnd },
          metrics: loaded.aggregate.metrics,
          buyerSegments: loaded.aggregate.buyerSegments,
          channelPerformance: loaded.aggregate.channelPerformance,
          rawStageLosses: loaded.aggregate.rawStageLosses,
          ...(aiDirectives ? { aiDirectives } : {}),
        } as never);
      });
      const validated = await ctx.step('validate', async () => {
        const parsed = schemas.reviewAnalysisSchema.safeParse(generated);
        if (!parsed.success) throw invalidModelOutput('复盘分析', parsed.error.issues);
        return parsed.data;
      });
      return ctx.step('persist', async () => {
        const explanationMap = new Map(validated.stageAnalysis.map((x) => [x.stage, x.explanation]));
        const stageLosses = loaded.aggregate.rawStageLosses.map((x) => ({
          ...x,
          explanation: explanationMap.get(x.stage) ?? '本期缺少足够数据解释该阶段。',
        }));
        const limitations = [...new Set([...loaded.aggregate.limitations, ...validated.limitations])];
        // 幂等：同公司同周期同指纹重放返回已有快照，不重复落库。
        const fingerprint = fingerprintOf({
          periodStart,
          periodEnd,
          metrics: loaded.aggregate.metrics,
          buyerSegments: loaded.aggregate.buyerSegments,
          channelPerformance: loaded.aggregate.channelPerformance,
          rawStageLosses: loaded.aggregate.rawStageLosses,
        });
        const existing = await repository.getLatestReviewSnapshot(p, input.companyId);
        if (existing && existing.periodStart === periodStart && existing.periodEnd === periodEnd) {
          const existingFingerprint = fingerprintOf({
            periodStart: existing.periodStart,
            periodEnd: existing.periodEnd,
            metrics: existing.metrics,
            buyerSegments: existing.buyerSegments,
            channelPerformance: existing.channelPerformance,
            rawStageLosses: arr(existing.stageLosses).map((x) => ({ stage: String(x['stage'] ?? ''), count: Number(x['count'] ?? 0) })),
          });
          if (existingFingerprint === fingerprint) {
            return { review: existing, actions: await repository.listReviewActions(p, existing.id), replayed: true };
          }
        }
        const m = modelMeta(generated);
        const saved = await repository.createReviewSnapshot(p, {
          companyId: input.companyId,
          periodStart,
          periodEnd,
          metrics: loaded.aggregate.metrics as never,
          buyerSegments: loaded.aggregate.buyerSegments,
          channelPerformance: loaded.aggregate.channelPerformance,
          stageLosses,
          executiveConclusion: validated.executiveConclusion,
          limitations,
          modelProvider: m.modelProvider,
          modelName: m.modelName,
          modelMode: m.modelMode,
          actions: validated.actions,
        } as never);
        await repository.appendAudit(p, {
          action: 'WORKFLOW_REVIEW_GENERATE',
          entityType: 'review',
          entityId: saved.review.id,
          requestId: ctx.stepIdempotencyKey('persist'),
          after: { periodStart, periodEnd, actionCount: saved.actions.length, fingerprint },
        });
        return { review: saved.review, actions: saved.actions, replayed: false };
      });
    },
  });

  const contentGenerate = defineWorkflow({
    name: 'content_generate',
    inputSchema: base.extend({
      format: z.enum(['VIDEO', 'IMAGE', 'ARTICLE']).optional(),
      platform: z.enum(['LINKEDIN', 'FACEBOOK', 'WEBSITE', 'EXHIBITION']).optional(),
      audience: z.string().optional(),
      targetLanguage: z.string().optional(),
      assetIds: z.array(z.string().uuid()).optional(),
      operatorBrief: z.string().max(2000).optional(),
      relocalize: z.object({ chineseTitle: z.string().min(1).max(180), chineseBody: z.string().min(1).max(8000) }).optional(),
      payload: z.record(z.string(), z.unknown()).optional(),
    }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        // 工具层可以把业务参数包在 payload 里透传；此处与顶层字段合并（顶层优先）。
        const payload = obj(input.payload);
        const merged: Loose = {};
        for (const key of ['format', 'platform', 'audience', 'targetLanguage', 'assetIds', 'operatorBrief', 'relocalize'] as const) {
          if (payload[key] !== undefined) merged[key] = payload[key];
          if ((input as unknown as Loose)[key] !== undefined) merged[key] = (input as unknown as Loose)[key];
        }
        const params = contentSpec.safeParse(merged);
        if (!params.success) {
          throw new AppError(400, 'VALIDATION_ERROR', '内容生成参数不完整或格式不正确', {
            issues: params.error.issues.slice(0, 3).map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message })),
          });
        }
        const spec = params.data;
        // relocalize 是显式业务指令：旧路由对中文标题/正文做严格 zod 校验。
        // 这里不能「解析失败就当没传」静默降级，否则运营改写会被无意丢弃。
        const relocalizeRaw = merged['relocalize'];
        const relocalize = relocalizeRaw === undefined ? null : relocalizeSpec.safeParse(relocalizeRaw);
        if (relocalize && !relocalize.success) {
          throw new AppError(400, 'VALIDATION_ERROR', '内容本地化参数不完整或格式不正确', {
            issues: relocalize.error.issues
              .slice(0, 3)
              .map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message })),
          });
        }
        const company = await repository.getCompany(p, input.companyId);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
        const profile = await repository.getLatestProfile(p, input.companyId);
        if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先生成企业画像');
        const claims = await loadBusinessClaims(repository, p, input.companyId);
        const assets = [];
        for (const assetId of spec.assetIds) {
          const item = await repository.getContentAsset(p, assetId);
          if (!item || item.companyId !== input.companyId) throw new AppError(404, 'NOT_FOUND', '内容素材不存在');
          // 素材授权校验：未确认使用权/可公开范围的素材不得纳入生成。
          if (!item.rightsConfirmed || !item.publicApproved)
            throw new AppError(409, 'CONTENT_ASSET_NOT_APPROVED', '素材尚未确认版权或可公开范围');
          assets.push(item);
        }
        if (spec.format === 'IMAGE' && !assets.some((x) => x.type === 'IMAGE'))
          throw new AppError(409, 'IMAGE_ASSET_REQUIRED', '生成图片内容至少需要一张已授权图片');
        if (spec.format === 'VIDEO' && !assets.some((x) => x.type === 'IMAGE' || x.type === 'VIDEO'))
          throw new AppError(409, 'VISUAL_ASSET_REQUIRED', '生成视频至少需要图片或视频素材');
        return { company, profile, claims, assets, spec, relocalize: relocalize?.success ? relocalize.data : null };
      });
      const approvedClaims = await ctx.step('check-approved-claims', async () => {
        const approved = loaded.claims.filter((claim) => claim.status === 'APPROVED' && !claim.sensitive);
        if (!approved.length)
          throw new AppError(409, 'APPROVED_CLAIMS_REQUIRED', '至少需要一条已批准企业事实且允许对外公开，请先复核产品资料');
        return approved;
      });
      const generated = await ctx.step('call-model', async () => {
        const aiDirectives = await buildCompanyAiExecutionContext(repository, p, input.companyId).catch(() => null);
        const baseProf = businessProfile(loaded.profile, approvedClaims);
        return gateway.generateContent({
          company: loaded.company,
          profile: aiDirectives ? attachAiDirectivesToProfile(baseProf, aiDirectives) : baseProf,
          approvedClaims,
          assets: loaded.assets,
          format: loaded.spec.format,
          platform: loaded.spec.platform,
          audience: loaded.spec.audience,
          targetLanguage: loaded.spec.targetLanguage,
          operatorBrief: loaded.spec.operatorBrief,
        } as never);
      });
      const persisted = await ctx.step('validate-persist', async () => {
        const parsed = schemas.contentGenerationSchema.safeParse(generated);
        if (!parsed.success) throw invalidModelOutput('内容生成', parsed.error.issues);
        const output = parsed.data;
        const m = modelMeta(generated);
        const allowedClaimIds = new Set(approvedClaims.map((claim) => claim.id));
        if (output.evidenceClaimIds.some((id) => !allowedClaimIds.has(id)))
          throw new AppError(409, 'CONTENT_BASIS_INVALID', '文案引用了未授权的依据，请重新拟稿');
        await assertCurrentClaimBasis(repository, p, input.companyId, output.evidenceClaimIds, true);
        for (const id of loaded.spec.assetIds) {
          const asset = await repository.getContentAsset(p, id);
          if (!asset?.rightsConfirmed || !asset.publicApproved || asset.companyId !== input.companyId)
            throw new AppError(409, 'CONTENT_ASSET_NOT_APPROVED', '引用素材已失效，请重新选择');
        }
        const project = await repository.createContentProject(p, {
          companyId: input.companyId,
          format: loaded.spec.format,
          platform: loaded.spec.platform,
          audience: loaded.spec.audience,
          targetLanguage: loaded.spec.targetLanguage,
          assetIds: loaded.spec.assetIds,
          parentProjectId: null,
          chineseTitle: output.chineseTitle,
          chineseBody: output.chineseBody,
          localizedTitle: output.localizedTitle,
          localizedBody: output.localizedBody,
          visualBrief: output.visualBrief,
          storyboard: output.storyboard,
          callToAction: output.callToAction,
          evidenceClaimIds: output.evidenceClaimIds.filter((claimId) => allowedClaimIds.has(claimId)),
          warnings: output.warnings,
          modelProvider: m.modelProvider,
          modelName: m.modelName,
          modelMode: m.modelMode,
        } as never);
        await repository.appendAudit(p, {
          action: 'WORKFLOW_CONTENT_GENERATE',
          entityType: 'content_project',
          entityId: project.id,
          requestId: ctx.stepIdempotencyKey('validate-persist'),
          after: { format: project.format, platform: project.platform, assetIds: project.assetIds, modelMode: project.modelMode },
        });
        return project;
      });
      // 如需要本地化：运营已在生成时改写中文主稿，立即重生成目标语言版本（对齐旧 relocalize 语义）。
      let localized = null;
      if (loaded.relocalize) {
        localized = await ctx.step('localize', async () => {
          const regenerated = await gateway.localizeContent({
            format: persisted.format,
            platform: persisted.platform,
            targetLanguage: persisted.targetLanguage,
            chineseTitle: loaded.relocalize!.chineseTitle,
            chineseBody: loaded.relocalize!.chineseBody,
            visualBrief: persisted.visualBrief,
            storyboard: persisted.storyboard,
            callToAction: persisted.callToAction,
          } as never);
          const parsed = schemas.contentGenerationSchema.safeParse(regenerated);
          if (!parsed.success) throw invalidModelOutput('内容本地化', parsed.error.issues);
          const output = parsed.data;
          const m = modelMeta(regenerated);
          await assertCurrentClaimBasis(repository, p, input.companyId, persisted.evidenceClaimIds, true);
          for (const id of persisted.assetIds) {
            const asset = await repository.getContentAsset(p, id);
            if (!asset?.rightsConfirmed || !asset.publicApproved || asset.companyId !== input.companyId)
              throw new AppError(409, 'CONTENT_ASSET_NOT_APPROVED', '引用素材已失效，请重新选择');
          }
          const next = await repository.createContentProject(p, {
            companyId: input.companyId,
            format: persisted.format,
            platform: persisted.platform,
            audience: persisted.audience,
            targetLanguage: persisted.targetLanguage,
            assetIds: persisted.assetIds,
            parentProjectId: persisted.id,
            chineseTitle: output.chineseTitle,
            chineseBody: output.chineseBody,
            localizedTitle: output.localizedTitle,
            localizedBody: output.localizedBody,
            visualBrief: output.visualBrief,
            storyboard: output.storyboard,
            callToAction: output.callToAction,
            evidenceClaimIds: persisted.evidenceClaimIds,
            warnings: output.warnings,
            modelProvider: m.modelProvider,
            modelName: m.modelName,
            modelMode: m.modelMode,
          } as never);
          await repository.appendAudit(p, {
            action: 'WORKFLOW_CONTENT_RELOCALIZE',
            entityType: 'content_project',
            entityId: next.id,
            requestId: ctx.stepIdempotencyKey('localize'),
            before: { projectId: persisted.id, version: persisted.version },
            after: { version: next.version },
          });
          return next;
        });
      }
      return { project: localized ?? persisted, draft: persisted, relocalized: Boolean(localized) };
    },
  });

  const screenshotParse = defineWorkflow({
    name: 'screenshot_parse',
    inputSchema: base.extend({
      customerId: z.string().uuid(),
      mimeType: z.string().default('image/png'),
      imageBase64: z.string().optional(),
      imageRef: z.string().optional(),
    }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-context', async () => {
        const customer = await repository.getCustomer(p, input.customerId);
        if (!customer || customer.companyId !== input.companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const mimeType = input.mimeType.toLowerCase();
        if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mimeType)) {
          throw new AppError(415, 'SCREENSHOT_TYPE_UNSUPPORTED', '会话截图仅支持 JPG、PNG、WebP 或 GIF');
        }
        let data: Buffer | null = null;
        if (input.imageBase64) {
          data = Buffer.from(input.imageBase64, 'base64');
        } else if (input.imageRef) {
          if (!deps.uploadStorage)
            throw new AppError(503, 'SCREENSHOT_STORAGE_NOT_CONFIGURED', '截图存储读取通道尚未配置，请改用 base64 上传');
          data = await deps.uploadStorage.get(input.imageRef).catch(() => null);
          if (!data) throw new AppError(404, 'SCREENSHOT_NOT_FOUND', '截图文件不存在或已被清理');
        }
        if (!data) throw new AppError(400, 'SCREENSHOT_REQUIRED', '请选择一张客户会话截图');
        if (!data.length) throw new AppError(422, 'SCREENSHOT_EMPTY', '截图文件为空');
        if (data.length > 10 * 1024 * 1024) throw new AppError(413, 'SCREENSHOT_TOO_LARGE', '会话截图不能超过 10MB');
        // Buffer 不能跨步骤边界（durable 引擎 JSONB 往返会丢失类型），以 base64 传递、使用点还原。
        return { customer, mimeType, dataBase64: data.toString('base64') };
      });
      const parsed = await ctx.step('parse-visual', async () => {
        const data = Buffer.from(loaded.dataBase64, 'base64');
        // 优先专用视觉解析器（旧系统语义：DeepSeek 视觉模型）；回退网关自带能力（fake/测试）。
        if (deps.screenshotParser) return deps.screenshotParser.parse({ mimeType: loaded.mimeType, data });
        if (typeof gateway.parseConversationScreenshot === 'function') {
          return gateway.parseConversationScreenshot({ mimeType: loaded.mimeType, data });
        }
        throw new AppError(503, 'VISION_MODEL_NOT_CONFIGURED', '截图识别模型尚未配置');
      });
      const validated = await ctx.step('validate', async () => {
        const result = schemas.screenshotParseSchema.safeParse(parsed);
        if (!result.success) throw new AppError(502, 'VISION_OUTPUT_INVALID', '截图中没有识别出可确认的客户消息，请换一张更清晰的截图');
        const output = result.data;
        if (
          (!output.originalText.trim() || !output.chineseText.trim()) &&
          !output.messages.some((message) => message.originalText.trim())
        ) {
          throw new AppError(502, 'VISION_OUTPUT_INVALID', '截图中没有识别出可确认的客户消息，请换一张更清晰的截图');
        }
        return { ...output, confidence: Math.max(0, Math.min(1, Number(output.confidence) || 0)) };
      });
      await ctx.step('audit', async () => {
        const sha256 = createHash('sha256').update(Buffer.from(loaded.dataBase64, 'base64')).digest('hex');
        await repository.appendAudit(p, {
          action: 'WORKFLOW_SCREENSHOT_PARSE',
          entityType: 'customer_record',
          entityId: loaded.customer.id,
          requestId: ctx.stepIdempotencyKey('audit'),
          after: {
            companyId: input.companyId,
            customerId: input.customerId,
            mimeType: loaded.mimeType,
            sha256,
            confidence: validated.confidence,
            messageCount: validated.messages.length,
            savedToConversation: false,
          },
        });
        return null;
      });
      // 两阶段语义：只返回结构化解析结果，不落库；由调用方人工确认后经消息导入通道写入会话。
      return {
        parsed: validated,
        requiresOperatorConfirmation: true,
        savedToConversation: false,
        ...(input.imageRef ? { externalReference: input.imageRef } : {}),
      };
    },
  });

  const emailSync = defineWorkflow({
    name: 'email_sync',
    inputSchema: base.extend({ limit: z.number().int().min(1).max(200).default(50) }),
    async run(ctx, input) {
      const p = actor(ctx.tenantId, input.userId);
      const loaded = await ctx.step('load-connection', async () => {
        const company = await repository.getCompany(p, input.companyId);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
        const connection = await repository.getEmailConnection(p, input.companyId);
        if (!connection || connection.status !== 'CONNECTED' || !connection.providerAccountId) {
          throw new AppError(409, 'EMAIL_NOT_CONNECTED', '企业邮箱尚未完成授权连接');
        }
        if (!connection.encryptedAccessToken && !connection.encryptedRefreshToken) {
          throw new AppError(409, 'EMAIL_RECONNECT_REQUIRED', '企业邮箱授权已失效，请重新连接');
        }
        // 按客户邮箱 channel 建立地址索引（规范化小写，与旧系统一致）。
        const customerChannels = new Map<string, { customer: Customer; channel: CustomerChannel }>();
        for (const customer of await repository.listCustomers(p, input.companyId)) {
          for (const channel of await repository.listCustomerChannels(p, customer.id)) {
            if (channel.type === 'EMAIL') customerChannels.set(normalizedAddress(channel.address), { customer, channel });
          }
        }
        return { connection, customerChannels };
      });
      const fetched = await ctx.step('fetch-messages', async () => {
        if (!deps.emailSyncFetcher)
          throw new AppError(503, 'EMAIL_SYNC_NOT_CONFIGURED', '邮箱同步服务尚未配置，请先在平台侧接入 Zoho 同步通道');
        return deps.emailSyncFetcher({ connection: loaded.connection, cursor: loaded.connection.syncCursor ?? null, limit: input.limit });
      });
      const matched = await ctx.step('match-import', async () => {
        let importedCount = 0;
        let unmatched = 0;
        let skipped = 0;
        const failures = [...(fetched.failures ?? [])];
        const messages: Loose[] = [];
        for (const mail of fetched.messages) {
          const match = loaded.customerChannels.get(normalizedAddress(mail.fromAddress));
          if (!match) {
            unmatched += 1;
            continue;
          }
          const externalReference = `zoho:${mail.messageId}`;
          const conversation = await repository.ensureConversation(p, input.companyId, match.customer.id);
          // 去重：同一 externalReference（zoho:messageId）不重复导入，重放/重复同步幂等。
          const existing = (await repository.listConversationMessages(p, conversation.id)).some(
            (item) => item.externalReference === externalReference,
          );
          if (existing) {
            skipped += 1;
            continue;
          }
          if (!mail.text.trim()) {
            failures.push(mail.messageId);
            continue;
          }
          const message = await repository.createConversationMessage(p, {
            companyId: input.companyId,
            conversationId: conversation.id,
            customerId: match.customer.id,
            channelId: match.channel.id,
            channelType: 'EMAIL',
            direction: 'INBOUND',
            origin: 'ZOHO_API_SYNC',
            originalText: mail.text,
            chineseText: mail.text,
            externalReference,
            occurredAt: mail.receivedAt ?? new Date().toISOString(),
          } as never);
          if (match.customer.status !== 'DISQUALIFIED')
            await repository.updateCustomer(p, match.customer.id, {
              ...(match.customer.status === 'READY_FOR_OUTREACH' ? { status: 'ACTIVE' } : {}),
              nextAction: '核对客户邮件并准备回复',
              nextActionAt: null,
            });
          importedCount += 1;
          messages.push({ messageId: mail.messageId, customerId: match.customer.id, conversationMessageId: message.id });
        }
        return { imported: importedCount, unmatched, skipped, failures, messages };
      });
      return ctx.step('finalize-sync', async () => {
        const syncedAt = new Date().toISOString();
        const failureCount = matched.failures.length;
        const nextCursor = fetched.nextCursor ?? loaded.connection.syncCursor ?? null;
        await repository.upsertEmailConnection(p, {
          companyId: input.companyId,
          lastSyncAt: syncedAt,
          lastInboundCount: matched.imported,
          syncCursor: nextCursor,
          lastError: failureCount ? `${failureCount} 封邮件内容未能读取` : null,
        } as never);
        await repository.appendAudit(p, {
          action: 'WORKFLOW_EMAIL_SYNC',
          entityType: 'email_connection',
          entityId: loaded.connection.id,
          requestId: ctx.stepIdempotencyKey('finalize-sync'),
          after: {
            companyId: input.companyId,
            imported: matched.imported,
            unmatched: matched.unmatched,
            skipped: matched.skipped,
            failures: failureCount,
            syncedAt,
            syncCursor: nextCursor,
          },
        });
        return {
          imported: matched.imported,
          unmatched: matched.unmatched,
          skipped: matched.skipped,
          failed: failureCount,
          syncedAt,
          syncCursor: nextCursor,
          messages: matched.messages,
        };
      });
    },
  });

  return [
    profileAnalysis,
    marketResearch,
    buyerDiscovery,
    buyerDevelopment,
    relationshipMonitor(repository),
    procurementMonitor(
      repository,
      lookupProcurement,
      deps.websiteSourceFetcher,
      deps.publicProcurement?.inspectAwards,
      gateway,
      deps.publicProcurement,
    ),
    dailyBuyers(repository, async (ctx, plan, input, jobId, round) => {
      const steps = scopedSteps(ctx, 'round-' + round);
      const result = await buyerDiscovery.run(
        { ...steps, runId: jobId },
        {
          userId: input.userId,
          companyId: input.companyId,
          mode: 'ICP',
          targetCount: plan.dailyLimit,
          reportId: plan.reportId,
          targetMarketId: input.targetId,
          countries: [plan.country],
          sourceMode: 'live',
          planActivation: input.activation,
          criteria: {},
        },
      );
      return {
        count: result.leads.length,
        simulated: ['simulated', 'curated-demo'].includes(result.job.modelMode) || result.job.modelProvider === 'fake',
        warning: 'sourceWarning' in result ? scopeText(result.sourceWarning) : '',
      };
    }),
    buyerEnrichment,
    mailboxTriage,
    prepareRfq,
    outreachGenerate,
    defineOutreachBatch(repository, gateway),
    conversationReply,
    followupRefresh,
    opportunityAssess,
    reviewGenerate,
    contentGenerate,
    ...(deps.materials
      ? [
          defineSourceIntake({ repository, ...deps.materials, websiteFetcher: deps.websiteSourceFetcher }, profileAnalysis),
          defineProfileClarification(
            {
              repository,
              ...deps.materials,
              ...(deps.scheduleProfileReminder ? { scheduleProfileReminder: deps.scheduleProfileReminder } : {}),
            },
            profileAnalysis,
          ),
          defineProfileGapReminder(repository),
        ]
      : []),
    screenshotParse,
    emailSync,
    ...(deps.autopilot ? [defineAutopilotWorkflow(deps.autopilot), defineAutopilotOnceWorkflow(deps.autopilot)] : []),
    ...(deps.discoveryFrontier ? [defineFrontierExploreWorkflow(deps.discoveryFrontier)] : []),
  ] as Array<WorkflowDefinition<unknown, unknown>>;
}
