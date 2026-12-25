import { createInvestigateTools } from './investigate.js';
import type { DeepSeekWebTools, ProcurementLookup } from '@firefly/domain';
import { batchReviewIds, conflictingClaimIds } from '../db/fact-conflicts.js';
import { customerSalesPlan, salesContext } from '../workflows/sales-decision.js';
import { salesLoop } from '../workflows/sales-loop.js';
import { digitalAssetInput } from '@firefly/shared';
import { listDigitalAssets, saveDigitalAsset } from '../workflows/digital-assets.js';
import { buyerStage, buyerStages, buyerNext } from '@firefly/shared';
import { customerImportSchema, runCustomerImport } from '../workflows/customer-import.js';
import { createTradeDocumentForQuote, prepareTradeDocumentData, tradeDocumentInputSchema } from '../routes/trade-documents.js';
import { sendQuoteEmailInputSchema, sendQuoteEmailWithPdf } from '../routes/autopilot.js';
import { licensedFor } from '../env.js';
import { careRequest, careStatus, changeCare, prepareCare } from '../workflows/care-plan.js';
import { reviewRelationships } from '../workflows/relationship-care.js';
import { supplySummary } from '@firefly/shared';
import {
  addProcurementReference,
  referenceRequest,
  procurementWatches,
  changeWatch,
  prepareWatch,
  watchRequest,
} from '../workflows/procurement-watch.js';
import { discoveryFeedback } from '../workflows/buyer-feedback.js';
import { buyerFileQuery, buyerFiles, buyerReviewSchema, prepareBuyerReview, reviewBuyerFile } from '../workflows/buyer-files.js';
import { conversationForWork, workConversations } from '../workflows/customer-queue.js';
import { customerDevelopment } from '../workflows/customer-development.js';
import { contactPolicies, preferenceRequest, preparePreference, savePreference } from '../db/contact-policy.js';
import { countCountableCustomers } from '../db/customer-counting.js';
import { researchState, reconcileQuestions, profileGaps as currentProfileGaps, dueOpportunities } from '../workflows/business-state.js';
import { assertCurrentClaimBasis } from '../db/profile-facts.js';
import { assertContact } from '../db/customer-verification.js';
import { enterpriseBrief, enterpriseSource, searchEnterpriseSources } from '../workflows/enterprise-brief.js';
import {
  AUTOPILOT_ONCE_WORKFLOW,
  AUTOPILOT_WORKFLOW,
  checkAutopilotReadiness,
  decideAutopilotApprovals,
  getAutopilotDashboard,
  getAutopilotPolicy,
  getPriceCatalog,
  saveAutopilotPolicy,
  savePriceCatalog,
  type AutopilotDeps,
} from '../workflows/autopilot.js';
import { defaultSmtpTransport, loadStoredSmtpMailbox, sendViaSmtpMailbox } from '../mail/smtp-imap.js';
import { getNotificationConfig } from '../workflows/notifier.js';
import { getTradeAssessmentState, runTradeCapabilityAssessment, saveTradeAssessmentSupplement } from '../workflows/trade-assessment.js';
import {
  COMPANY_MEMORY_CATEGORIES,
  COMPANY_MEMORY_CATEGORY_LABELS,
  deleteCompanyMemoryItem,
  getCompanyMemory,
  saveCompanyMemoryItem,
} from '../workflows/company-memory.js';
import { compileAllProductAiSpecs, compileProductAiSpec, listProductAiSpecs, updateProductAiSpec } from '../workflows/product-ai-spec.js';
import { getCompanyAiProfile, updateCompanyAiProfile } from '../workflows/company-ai-profile.js';
import { listMarketAiPlaybooks, updateMarketAiPlaybook } from '../workflows/market-ai-playbook.js';
import { getBuyerAiBrief, updateBuyerAiBrief } from '../workflows/buyer-ai-brief.js';
import { getAssessmentAiDirectives, updateAssessmentAiDirectives } from '../workflows/assessment-ai-directives.js';
import type { ChatProvider, HarnessStore } from '@firefly/harness';
import { buyerPlans, planRequest, prepareBuyerPlan, changeBuyerPlan } from '../workflows/buyer-plan.js';
import { businessGuide } from '../workflows/business-guide.js';
import { assertOutreachReady } from '../db/customer-verification.js';
import { OUTREACH_BATCH_WORKFLOW, outreachBatchInput, waitForOutreachBatch } from '../workflows/outreach-batch.js';
import { recordExternalDelivery } from '../workflows/manual-execution.js';
import {
  CLARIFICATION_WORKFLOW,
  clarificationResponse,
  clarificationSignal,
  QUESTION_STEP,
  type ProfileQuestion,
} from '../workflows/profile-clarification.js';
import {
  matchingTarget,
  alignMarketProduct,
  normalizeMarketCountries,
  buyerSegmentsSchema,
  marketResearchScope,
  requiredSignalsSchema,
  saveMarketSelection,
} from '../workflows/market-selection.js';
import { buyerOutcome, buyerStrategy, collectScopedLeads, saveBuyerFeedback } from '../workflows/buyer-feedback.js';
import { businessProfile, changedBusinessBasis, factsFingerprint, loadBusinessClaims, normalizedFactText } from '../db/profile-facts.js';
import { domainKey } from '../db/customer-intake.js';
/**
 * 契约 v1 工具集（16 读 + 15 写 + 1 外部）。
 *
 * 工具只做编排与 UI 块产出；业务读取全部走 Repository。写工具要么启动 durable
 * 工作流，要么执行确定性状态迁移；审批门由 harness runtime 按 riskLevel/approval 统一处理。
 * UI props 由 ./ui-blocks.ts 统一装配，严格对齐 @firefly/shared 注册表 schema。
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolDefinition, ToolInvocation, ToolResult, UiBlock, Principal, SupplyTrace, BuyerFile } from '@firefly/shared';
import {
  AI_SPEC_USAGE_LABELS,
  AUTONOMY_LEVEL_ZH,
  AppError,
  resolveAutonomyLevel,
  BUYER_AUTONOMY_TIER_LABELS,
  BUYER_FIT_VERDICT_LABELS,
  BUYER_FRESHNESS_LABELS,
  BUYER_SOURCE_TIER_LABELS,
  MARKET_PRIORITY_TIER_LABELS,
  PRODUCT_OFFERING_MODE_LABELS,
  SICHUAN_INDUSTRY_CODES,
  assessmentAiDirectivesPatchSchema,
  buyerAiBriefPatchSchema,
  companyAiProfilePatchSchema,
  marketAiPlaybookPatchSchema,
  priceCatalogItemSchema,
  productAiSpecPatchSchema,
  tradeAssessmentSupplementSchema,
  validateUiBlock,
  type TradeCapabilityAssessment,
} from '@firefly/shared';
import type { DiscoveryLeadMatch, MarketEvidence, Repository, ResearchOrigin, LeadCompany } from '../db/types.js';
import type { MeteringStore } from '../model/metering.js';
import { chunkText } from '../routes/sources.js';
import type { WorkflowRunner } from '../workflows/runner.js';
import {
  BUYER_MATCH_TASK,
  BUYER_MATCH_WORKFLOW,
  buyerMatchResumeInput,
  buyerPreparationScope,
  resumeBuyerMatch,
} from '../workflows/buyer-matching.js';
import { materialsUrl, startCompanyMaterials, websiteMaterialsInput } from '../workflows/source-intake.js';
import type { ModelGateway } from '@firefly/domain';
import {
  assertOpportunityUpdateGates,
  buildGlobalDiscoveryPlan,
  directory,
  harvestGlobalBuyerSeeds,
  isAnboSpace,
  tradeCore,
  type GlobalDiscoveryPlanInput,
} from '@firefly/domain';
import { buildMarketSearchAiContext } from '../workflows/ai-execution-context.js';
import {
  batchFrontierProspectAction,
  getMarketDiscoveryFrontier,
  listCompanyDiscoveryFrontiers,
  FRONTIER_EXPLORE_WORKFLOW,
} from '../workflows/discovery-frontier.js';
import { recommendCrossIndustryMarketsWithAi } from '../workflows/ai-demand-discovery.js';
import { getGlobalMarketPortfolio, listPortfolioCountryStats, updateGlobalMarketPortfolio } from '../workflows/global-market-portfolio.js';
import { companyOption, companySelectionSchema as companyInput, resolveCompanyScope } from './company-scope.js';
import { createRepositoryQuotationService, createWorkspaceQuote } from '../routes/quotations.js';
import { companyBankSchema, renderBankText, saveCompanyBank } from '../lib/company-bank.js';
import { findUnbackedCapabilities } from '../lib/capability-gap.js';
import { emailPreviewSchema, type sendReviewedCompanyEmail } from '../routes/email-connections.js';
import { createTradeOrder, listTradeOrders, tradeOrderInput, tradeOrderUpdate, updateTradeOrder } from '../routes/trade-orders.js';
import { evaluateFullAutoReadiness } from '../workflows/autonomy-readiness.js';
import {
  scheduleBuyerBriefsAutoCompile,
  scheduleMarketPlaybooksAutoCompile,
  scheduleProductSpecsAutoCompile,
} from '../workflows/dossier-automation.js';
import {
  getBuyerIntelligence,
  refreshBuyerIntelligence,
  refreshStaleCustomersBatch,
  scheduleBuyerIntelligenceRefresh,
} from '../workflows/buyer-intelligence.js';
import type { ServerEnv } from '../env.js';
import { outreachBatchBlocks, pendingBuyerMatchBlocks, type WorkflowCompletionUiBinder } from './workflow-completion.js';
import { isAutoNextAction } from '../lib/customer-next-action.js';
import {
  billingBlocks,
  buildCustomerQueueRows,
  buyerResearchBlocks,
  buyerReviewOf,
  claimReviewListBlock,
  companyProfileSummaryBlock,
  contentProjectCardBlocks,
  conversationTimelineBlock,
  customerDetailBlocks,
  customerDetailWithQueue,
  customerTableBlocks,
  emptyNotice,
  followUpListBlock,
  integrationStatusBlock,
  leadTableBlock,
  marketAnalysisBlocks,
  normalizeTargetMarketRecord,
  opportunityAssessmentBlock,
  procurementNoticeBlock,
  buyerScopeReviewBlock,
  procurementCoverageBlock,
  opportunityChecklistBlock,
  opportunityDetailBlocks,
  outreachDraftEditorBlocks,
  quoteListBlocks,
  quoteVersionBlock,
  reviewReportBlocks,
  successNotice,
  targetMarketManagementBlock,
  targetMarketSelectorBlock,
  tradeOrderStatusBlock,
  uiBlock,
  workspaceOverviewBlocks,
} from './ui-blocks.js';

export type ServerToolContext = {
  principal: Principal;
  companyId?: string;
  threadId?: string;
  env: ServerEnv;
  repository: Repository;
  metering: MeteringStore;
  harnessStore?: HarnessStore;
  workflowRunner: WorkflowRunner;
  workflowUiBinder?: WorkflowCompletionUiBinder;
  invocation?: ToolInvocation;
  latestUserText?: () => Promise<string>;
  sendReviewedEmail?: (
    principal: Principal,
    draftId: string,
    kind: 'outreach' | 'reply',
    companyId: string,
    expected: z.infer<typeof emailPreviewSchema>,
  ) => ReturnType<typeof sendReviewedCompanyEmail>;
  autopilotDeps?: AutopilotDeps;
  chatProvider?: ChatProvider;
  modelGateway: ModelGateway;
  /** 调查工具能力：联网搜索/抓取（生产装配，测试注入桩）。 */
  deepseekWebTools?: DeepSeekWebTools;
  /** 调查工具能力：政府采购通道阅读器（生产装配，测试注入桩）。 */
  publicProcurement?: {
    inspect?(input: { countryCode: string; product: string; cpvCode?: string; procurementKeyword?: string }): Promise<ProcurementLookup>;
  };
  /** 调查循环启动器（server 装配运行时注入；缺省时 investigate_start 退化为仅建档）。 */
  startInvestigationLoop?: (input: {
    goal: string;
    countryCode?: string;
    productName?: string;
    industryLabel?: string;
  }) => Promise<{ threadId: string; investigationKey: string; runId: string }>;
};

const id = z.string().min(1);
const arr = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? (value as Array<Record<string, unknown>>) : []);
const obj = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const empty = z.object({});
const progressBlock = (workflow: string, runId: string, detail: string): UiBlock =>
  uiBlock('WorkflowProgress', { workflow, runId, status: 'queued', detail }, '展示长任务进度');

function marketEvidenceForAgent(report: { modelMode: string }, evidence: MarketEvidence[]) {
  if (report.modelMode !== 'live') return evidence;
  return evidence.map((row) =>
    row.verifiedAt && row.sourceExcerpt
      ? { ...row, verification: '已对照原文，仅引用原文支持的范围' }
      : { ...row, claim: '未经原文核对的搜索线索，不得据此陈述数字或结论。', verification: '待核对' },
  );
}

function companyIdOf(ctx: ServerToolContext, input: unknown): Promise<string> {
  return resolveCompanyScope(ctx.repository, ctx.principal, input, ctx.companyId);
}

// 历史记录含原始单据、来源和补查详情。概览只返回数量，具体内容由独立只读工具分页提供。
function historyOverview<T extends { history?: SupplyTrace[] }>(data: T) {
  const { history, ...rest } = data;
  if (!history) return rest;
  return {
    ...rest,
    historySummary: {
      siteProgress: history.filter((t) => !t.stale && t.siteProgress).map((t) => ({ country: t.country, ...t.siteProgress })),
      total: history.reduce((n, t) => n + (t.stale ? 0 : t.candidates.length), 0),
      stale: history.filter((t) => t.stale).length,
      tool: 'procurement_buyer_history',
    },
  };
}
const buyerHistoryInput = companyInput.extend({
  stage: z
    .enum(Object.keys(buyerStages) as [keyof typeof buyerStages, ...(keyof typeof buyerStages)[]])
    .optional()
    .describe(
      '按跟进阶段筛选。FIRST 已有在期需求且负责人邮箱通过技术检查，仍需审批。REPLIED 已匹配负责人来信。DEMAND 在期需求待核，HISTORY 历史采购，NURTURE 培育，TARGET 潜在，HOLD 暂停。',
    ),
  reportId: z.uuid().optional().describe('指定真实市场报告 UUID，留空查询本企业可见报告。'),
  country: z.string().trim().min(2).max(80).optional().describe('采购方所在国家的两位代码或中英文国家名。'),
  buyer: z.string().trim().min(2).max(350).optional().describe('历史采购方名称、名称片段或登记号，不是本企业名称。'),
  offset: z.number().int().nonnegative().optional().describe('从零开始，下一页沿用筛选条件和返回的 nextOffset。'),
  limit: z.number().int().min(1).max(5).optional().describe('每页最多 5 条买家记录。'),
});
const historyKey = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\d]/gu, '');
const historyLabels = {
  WEBSITE: '企业官网采购线索',
  TRADE: '历史合同或货运',
  AWARD: '历史授标',
  CATEGORY: '同类或较早记录',
  SUPPLEMENT: '补充材料待核实',
};
const uploadHistory =
  '可上传「采购历史.csv」，每行一份已签合同或货运记录，列出类型、国家、买方、卖方、产品、日期、单据编号和公开 HTTPS 来源链接。金额和币种一起填，建议补充双方登记号和 HS 编码。';

async function readBuyerHistory(input: z.output<typeof buyerHistoryInput>, ctx: ServerToolContext) {
  const country =
    input.country && directory.find((d) => [d.code, d.name, d.en].some((n) => n.toLowerCase() === input.country!.toLowerCase()))?.code;
  if (input.country && !country) throw new AppError(422, 'COUNTRY_INVALID', '请核对买方所在国家或两位国家代码。');
  const key = historyKey(input.buyer ?? '');
  if (input.buyer && !key) throw new AppError(422, 'BUYER_INVALID', '请填写历史买家的名称或登记号。');
  const watches = (await procurementWatches(ctx.repository, ctx.principal, await companyIdOf(ctx, input))).filter(
    (w) => (!input.reportId || w.reportId === input.reportId) && (!country || w.countries.includes(country)),
  );
  const offset = input.offset ?? 0,
    limit = input.limit ?? 5;
  const filters = {
    ...(input.reportId ? { reportId: input.reportId } : {}),
    ...(country ? { country } : {}),
    ...(input.buyer ? { buyer: input.buyer } : {}),
    ...(input.stage ? { stage: input.stage } : {}),
  };
  const traces = watches.flatMap((w) => (w.history ?? []).filter((t) => t.reportId === w.reportId && (!country || country === t.country)));
  const gaps = new Set<string>();
  let stale = 0;
  const rows = traces.flatMap((t) => {
    if (t.stale) {
      stale++;
      return [];
    }
    t.gaps.forEach((gap) => gaps.add(gap));
    return t.candidates
      .filter(
        (c) =>
          (!country || country === (c.country ?? t.country)) &&
          (!input.stage || buyerStage(c) === input.stage) &&
          (!key || historyKey(c.company).includes(key) || historyKey(c.companyId ?? '') === key),
      )
      .map((c) => ({ t, c }));
  });
  if (stale) gaps.add('已排除 ' + stale + ' 组过时结果，可复查对应报告。');
  if (!watches.length) gaps.add('当前范围暂无可查询的真实采购监测报告。');
  else if (!rows.length) gaps.add('没有符合筛选条件的可用记录，不能据此判断企业从未采购。');
  for (const watch of watches) watch.gaps.forEach((gap) => gaps.add(gap));
  const items = rows.slice(offset, offset + limit).map(({ t, c }) => {
    const records = c.purchases?.rows ?? [];
    // 先展示支撑结论的单据，避免最新上传的待核记录覆盖已查实的合同或授标。
    const rank = (r: (typeof records)[number]) => (r.origin === 'DOCUMENT' ? 3 : r.scope === 'CATEGORY' ? 2 : r.kind === 'AWARD' ? 1 : 0);
    const shown = [...records].sort((a, b) => rank(a) - rank(b) || b.date.localeCompare(a.date)).slice(0, input.buyer ? 3 : 1);
    return {
      reportId: t.reportId,
      country: c.country ?? t.country,
      product: t.product,
      buyer: c.company,
      buyerId: c.companyId,
      checkedAt: t.checkedAt,
      historyStatus: c.historyStatus ?? 'SUPPLEMENT',
      knownVia: c.knownVia,
      reason: c.reason,
      stage: buyerStage(c),
      stageLabel: buyerStages[buyerStage(c)],
      next: buyerNext(c),
      priority: c.priority,
      identityChecked: c.identityChecked,
      ...(c.identityChecked && c.priority !== 'HOLD' && c.website ? { website: c.website, siteSource: c.siteSource } : {}),
      ...(c.priority !== 'HOLD' && c.buyerLink ? { buyerLink: c.buyerLink, sourcing: c.sourcing?.signals.slice(0, 5) } : {}),
      ...(c.priority !== 'HOLD' && c.identityChecked && c.decisionChain ? { decisionChain: c.decisionChain } : {}),
      ...(c.priority !== 'HOLD' && c.supplierPages?.length ? { supplierPages: c.supplierPages } : {}),
      opportunity: c.opportunity,
      commercialEntry: c.commercialEntry,
      sourcingReview: c.sourcingReview,
      ...(c.directory?.length
        ? {
            directory: c.directory.slice(0, 3),
            directoryReviews: c.directoryReviews?.slice(0, 3),
            directoryNote: '第三方目录的待核候选，任职、权限和邮箱归属尚未确认，不自动联系。',
          }
        : {}),
      purchases: {
        total: records.length,
        rows: shown.map((r) => ({ ...r, product: r.product.slice(0, 300) })),
        omitted: records.length - shown.length,
        cycle: c.purchases?.cycle,
        gaps: c.purchases?.gaps.slice(0, 4) ?? [],
      },
    };
  });
  const nextOffset = offset + items.length < rows.length ? offset + items.length : null;
  const caveat =
    '历史记录不能证明当前在采、已向我方询价或同意联系。授标不等于签约，收发货方可能是代理，复购窗口仅用于内部核查。准入咨询邮箱仅限核实相应准入事项。';
  const summary =
    (!rows.length
      ? '未找到符合条件的历史买家记录。'
      : !items.length
        ? '本页没有记录，请返回前页。'
        : '共 ' +
          rows.length +
          ' 条历史买家记录，当前显示第 ' +
          (offset + 1) +
          ' 至 ' +
          (offset + items.length) +
          ' 条。' +
          (nextOffset !== null ? '可继续查看下一页。' : '')) +
    caveat +
    (!rows.length ? uploadHistory : '') +
    (stale ? '另已排除 ' + stale + ' 组过时结果。' : '');
  const ui = items.length
    ? [
        uiBlock(
          'DataTable',
          {
            title: '历史买家与待核事项',
            columns: [
              { key: 'buyer', title: '买家' },
              { key: 'product', title: '产品' },
              { key: 'stageLabel', title: '推进阶段' },
              { key: 'basis', title: '历史依据' },
              { key: 'next', title: '下一步' },
            ],
            rows: items.map((i) => ({
              buyer: i.buyer + ' · ' + i.country,
              stageLabel: i.stageLabel,
              product: i.product,
              basis: [historyLabels[i.historyStatus], i.purchases.rows[0]?.date].filter(Boolean).join(' · '),
              next: i.next,
            })),
          },
          '查看历史采购依据',
        ),
      ]
    : [];
  return {
    output: {
      view: 'procurement_buyer_history',
      filters,
      offset,
      limit,
      total: rows.length,
      items,
      nextOffset,
      staleExcluded: stale,
      gaps: [...gaps].slice(0, 10),
      moreGaps: Math.max(0, gaps.size - 10),
      caveat,
      upload: uploadHistory,
    },
    summary,
    ui,
  };
}

const buyerFilesInput = buyerFileQuery.safeExtend(companyInput.shape);
const buyerReviewInput = buyerReviewSchema.safeExtend(companyInput.shape);
const fileStatus = { DUE: '到期复核', WATCH: '持续观察', DEFERRED: '已推迟', HOLD: '暂停推进' };

// 列表保留用户选择及审批所需版本。单档再取时间线，避免大批历史资料挤掉后续对话。
function fileSummary(file: BuyerFile, detail = false) {
  const {
    id,
    revision,
    basis,
    name,
    country,
    registration,
    customerId,
    firstSeen,
    lastSeen,
    status,
    reviewAt,
    why,
    next,
    value,
    products,
    missing,
    sources,
    suppliers,
    contacts,
    events,
    evidence,
  } = file;
  const n = detail ? 10 : 3;
  return {
    id,
    revision,
    basis,
    name,
    country,
    registration,
    customerId,
    firstSeen,
    lastSeen,
    status,
    reviewAt,
    why,
    value,
    next: status === 'HOLD' ? '暂停推进，不复核或联系。' : next,
    products: products.slice(0, n),
    missing: missing.slice(0, n),
    ...(status !== 'HOLD' && file.checks?.length
      ? { checks: file.checks.slice(0, n).map((check) => ({ ...check, sources: detail ? check.sources : [] })) }
      : {}),
    eventCount: events.length,
    evidenceCount: evidence.length,
    events: [...events].sort((a, b) => b.at.localeCompare(a.at)).slice(0, detail ? 12 : 1),
    ...(detail
      ? {
          sources: sources.slice(0, n),
          suppliers: suppliers.slice(0, n),
          evidence: evidence.slice(0, n),
          ...(status !== 'HOLD' ? { contacts: contacts.slice(0, n) } : {}),
        }
      : {}),
  };
}

async function readBuyerFiles(input: z.output<typeof buyerFilesInput>, ctx: ServerToolContext) {
  const { companyId: _, companyName: __, limit = 5, offset = 0, ...filters } = input;
  const page = await buyerFiles(ctx.repository, ctx.principal, await companyIdOf(ctx, input), { ...filters, limit, offset });
  const items = page.items.map((f) => fileSummary(f, !!input.id || page.total === 1));
  const caveat = '复核日期是内部安排。历史活动不能证明当前需求，档案不授予联系许可。';
  const funnelNote =
    page.funnel && page.funnel.tierA + page.funnel.tierB + page.funnel.tierC > 0
      ? `商机漏斗：可提交评审 ${page.funnel.qualifiedReview} 家、可审批首联 ${page.funnel.actionableOutreach} 家、深度调查 ${page.funnel.activeInvestigation} 家（A级 ${page.funnel.tierA} 家 / B级 ${page.funnel.tierB} 家 / C级 ${page.funnel.tierC} 家）。`
      : '';
  const summary =
    (!page.total
      ? input.dueOnly
        ? '当前没有到期复核的买家档案。'
        : '没有找到符合条件的买家档案，可核对名称或先查看历史买家。'
      : !items.length
        ? '这一页没有买家档案，请返回前一页。'
        : (input.dueOnly
            ? '共 ' + page.total + ' 份档案待复核。'
            : '共 ' + page.total + ' 份买家档案，到期 ' + page.due + ' 份，暂停 ' + page.held + ' 份。') +
          funnelNote +
          (items.length === 1
            ? '「' + items[0]!.name + '」' + fileStatus[items[0]!.status] + '。' + items[0]!.next + ' '
            : '本页 ' + items.length + ' 份，可按序号选择查看。') +
          (page.nextOffset !== null ? '可继续查看下一页。' : '')) + caveat;
  const stageText: Record<string, string> = {
    QUALIFIED_REVIEW: '可评审',
    ACTIONABLE_OUTREACH: '可审批首联',
    ACTIVE_INVESTIGATION: '深度调查',
    WATCH_ONLY: '观察',
  };
  const ui = items.length
    ? [
        uiBlock(
          'DataTable',
          {
            title: '长期商机档案',
            columns: [
              { key: 'index', title: '本页序号' },
              { key: 'buyer', title: '买家' },
              { key: 'priority', title: '分级与阶段' },
              { key: 'state', title: '状态' },
              { key: 'reviewAt', title: '复核日期' },
              { key: 'why', title: '依据' },
              { key: 'next', title: '下一步' },
            ],
            rows: items.map((f, i) => {
              const top = f.checks?.[0];
              return {
                index: i + 1,
                buyer: f.name + ' · ' + f.country,
                priority: top?.priorityTier
                  ? top.priorityTier + '级 · ' + (top.opportunityStage ? (stageText[top.opportunityStage] ?? '') : '')
                  : '待分级',
                state: fileStatus[f.status],
                reviewAt: f.reviewAt?.slice(0, 10) ?? '待定',
                why: f.why,
                next: f.next,
              };
            }),
          },
          '查看买家档案和复核安排',
        ),
      ]
    : [];
  if (items.length === 1 && items[0]!.events.length)
    ui.push(
      uiBlock(
        'DataTable',
        {
          title: '近期变化',
          columns: [
            { key: 'date', title: '日期' },
            { key: 'event', title: '记录' },
            { key: 'source', title: '来源' },
          ],
          rows: items[0]!.events.map((e) => ({ date: e.at.slice(0, 10), event: e.text, source: e.url ?? '见档案记录' })),
        },
        '核对这家买家的近期变化',
      ),
    );
  return { output: { view: 'buyer_files', filters, limit, ...page, items, caveat }, summary, ui };
}

const customerSearchInput = companyInput.extend({
  query: z.string().trim().min(1).max(200).optional().describe('要找的客户或采购方名称、简称或网站域名。'),
  countryCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/)
    .optional()
    .describe('买家所在国家或地区的两位代码。'),
  product: z.string().trim().min(1).max(200).optional().describe('市场报告或获客批次中的本方产品名称。'),
  reportId: z.string().uuid().optional().describe('已知市场报告 UUID，仅查该报告下的线索和已入池客户。'),
  limit: z.number().int().min(1).max(25).default(10).describe('每组最多显示条数。'),
});

async function searchCustomers(ctx: ServerToolContext, input: z.output<typeof customerSearchInput>) {
  const { repository, principal } = ctx;
  const companyId = await companyIdOf(ctx, input);
  if (input.reportId && !(await repository.getMarketAnalysis(principal, companyId, input.reportId))) {
    throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '指定市场研究版本不存在');
  }
  const [allCustomers, matches] = await Promise.all([
    repository.listCustomers(principal, companyId),
    repository.searchDiscoveryLeads(principal, companyId, { ...input, limit: input.limit + 1 }),
  ]);
  const query = normalizedFactText(input.query ?? '');
  const domain = domainKey(query) || query;
  const product = normalizedFactText(input.product ?? '');
  const customers = allCustomers.filter((customer) => {
    if (input.countryCode && customer.countryCode !== input.countryCode) return false;
    if (query && !normalizedFactText(customer.legalName).includes(query) && !domainKey(customer.domain).includes(domain)) return false;
    if (!product && !input.reportId) return true;
    return arr(customer.profile['researchOrigins']).some(
      (origin) =>
        (!product || normalizedFactText(String(origin['product'] ?? '')) === product) &&
        (!input.reportId || origin['reportId'] === input.reportId),
    );
  });
  const existingByLead = new Map(
    allCustomers.filter((customer) => customer.sourceLeadId).map((customer) => [customer.sourceLeadId, customer.id]),
  );
  const visibleCustomers = customers.slice(0, input.limit);
  const visibleMatches = matches.slice(0, input.limit);
  const batches = new Map<string, DiscoveryLeadMatch[]>();
  for (const match of visibleMatches) {
    const group = batches.get(match.lead.discoveryJobId) ?? [];
    group.push(match);
    batches.set(match.lead.discoveryJobId, group);
  }
  const [rows, ...leadBlocks] = await Promise.all([
    visibleCustomers.length ? buildCustomerQueueRows(repository, principal, companyId, visibleCustomers) : [],
    ...[...batches.entries()].map(async ([jobId, batch]) => {
      const reviews = await repository.listWorkspaceRecords(principal, companyId, 'BUYER_REVIEW', `${jobId}:`);
      const { researchedAt, product: batchProduct, modelMode } = batch[0]!;
      const title = [modelMode === 'simulated' ? '模拟匹配记录' : '历史匹配', batchProduct, researchedAt.slice(0, 10)]
        .filter(Boolean)
        .join(' · ');
      return leadTableBlock(
        batch.map(({ lead }) => (existingByLead.has(lead.id) ? { ...lead, status: 'COLLECTED' } : lead)),
        reviews,
        title,
      );
    }),
  ]);
  const ui = [...customerTableBlocks(rows, '客户工作台'), ...leadBlocks.filter((block): block is UiBlock => Boolean(block))];
  const hasMore = customers.length > input.limit || matches.length > input.limit;
  if (hasMore) ui.push(emptyNotice('还有匹配记录', '可增加客户名称、国家、产品或指定报告，缩小范围。'));
  if (!ui.length) ui.push(emptyNotice('未找到已有客户', '当前企业的客户工作台和历次获客批次中，没有符合条件的记录。'));
  return {
    output: {
      companyId,
      hasMore,
      customers: visibleCustomers.map(({ id: customerId, legalName, domain, countryCode, buyerType, status }) => ({
        customerId,
        legalName,
        domain,
        countryCode,
        buyerType,
        status,
      })),
      leads: visibleMatches.map(({ lead, reportId, product, researchedAt, modelMode }) => ({
        leadId: lead.id,
        jobId: lead.discoveryJobId,
        customerId: existingByLead.get(lead.id),
        legalName: lead.legalName,
        domain: lead.domain,
        countryCode: lead.countryCode,
        buyerType: lead.buyerType,
        fitScore: lead.fitScore,
        evidenceCount: lead.evidence.length,
        reportId,
        product,
        researchedAt,
        modelMode,
      })),
    },
    summary: `客户工作台 ${visibleCustomers.length} 家，历史匹配 ${visibleMatches.length} 家${hasMore ? '，还有更多记录' : ''}`,
    ui,
  };
}

async function start(ctx: ServerToolContext, workflow: string, input: Record<string, unknown>, detail: string, businessKey?: string) {
  const companyId = await companyIdOf(ctx, input);
  const { companyName: _companyName, ...workflowInput } = input;
  const invocationKey =
    ctx.invocation &&
    createHash('sha256')
      .update(ctx.invocation.runId + ':' + ctx.invocation.callId)
      .digest('hex');
  const idempotencyKey =
    businessKey ?? invocationKey ?? (typeof input['idempotencyKey'] === 'string' ? input['idempotencyKey'] : undefined);
  const run = await ctx.workflowRunner.startWorkflow(
    workflow,
    { ...workflowInput, companyId, userId: ctx.principal.userId, ...(ctx.invocation && ctx.threadId ? { threadId: ctx.threadId } : {}) },
    {
      tenantId: ctx.principal.tenantId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
  );
  if (
    businessKey &&
    run.alreadyExisted &&
    ctx.threadId &&
    obj((await ctx.workflowRunner.queryRun(run.runId)).input)['threadId'] !== ctx.threadId
  ) {
    return { output: { runId: run.runId, status: run.status }, summary: '此匹配已在另一条企业对话继续' };
  }
  const progress = progressBlock(workflow, run.runId, detail);
  ctx.workflowUiBinder?.bind(run.runId, ctx.threadId, progress.id);
  return {
    output: { runId: run.runId, status: run.status, workflow },
    summary: detail,
    ui: [progress],
    ...(ctx.invocation ? { deferredRef: run.runId } : {}),
  };
}

function readTool<I>(
  name: string,
  description: string,
  inputSchema: z.ZodType<I>,
  execute: (input: I, ctx: ServerToolContext) => Promise<{ output: unknown; summary: string; ui?: UiBlock[] }>,
): ToolDefinition<ServerToolContext> {
  return {
    name,
    description,
    inputSchema,
    riskLevel: 'read',
    approval: 'never',
    execute: (runtimeCtx, runtimeInput) => execute(runtimeInput as I, runtimeCtx),
  } as ToolDefinition<ServerToolContext>;
}
function writeTool<I>(
  name: string,
  description: string,
  inputSchema: z.ZodType<I>,
  execute: (input: I, ctx: ServerToolContext) => Promise<ToolResult>,
  riskLevel: 'write' | 'external' = 'write',
): ToolDefinition<ServerToolContext> {
  return {
    name,
    description,
    inputSchema,
    riskLevel,
    approval: 'always',
    execute: (runtimeCtx, runtimeInput) => execute(runtimeInput as I, runtimeCtx),
  } as ToolDefinition<ServerToolContext>;
}

async function customersOf(ctx: ServerToolContext, companyId: string): Promise<Awaited<ReturnType<Repository['listCustomers']>>> {
  return ctx.repository.listCustomers(ctx.principal, companyId);
}

async function customerMap(ctx: ServerToolContext, companyId: string) {
  return customersOf(ctx, companyId);
}

function companyWriteTool<I>(
  name: string,
  description: string,
  inputSchema: z.ZodType<I>,
  execute: (input: I, ctx: ServerToolContext) => Promise<ToolResult>,
  riskLevel: 'write' | 'external' = 'write',
): ToolDefinition<ServerToolContext> {
  return {
    ...writeTool(name, description, inputSchema, execute, riskLevel),
    prepareApproval: async (ctx, input) => {
      const companyId = await companyIdOf(ctx, input);
      const company = await ctx.repository.getCompany(ctx.principal, companyId);
      if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '当前工作区未找到该企业');
      const { companyName: _companyName, ...args } = obj(input);
      return { args: { ...args, companyId }, description: `操作企业为「${company.legalName}」` };
    },
  };
}

// ---------------------------------------------------------------------------
// 目标市场 / 批量触达共用编排助手
// ---------------------------------------------------------------------------

type ReportRefInput = { reportId?: string | undefined; analysisId?: string | undefined; marketAnalysisId?: string | undefined };

/** reportId / analysisId / marketAnalysisId 是同一业务概念的兼容别名；同时传且不一致必须显式拒绝。 */
function reportReferenceOf(input: ReportRefInput): string | undefined {
  const refs = [input.reportId, input.analysisId, input.marketAnalysisId].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  if (new Set(refs).size > 1) throw new AppError(422, 'REPORT_REFERENCE_CONFLICT', 'reportId 与 analysisId 指向不同研究版本');
  return refs[0];
}

async function marketReportFor(ctx: ServerToolContext, companyId: string, input: ReportRefInput) {
  const reference = reportReferenceOf(input);
  const report = reference
    ? await ctx.repository.getMarketAnalysis(ctx.principal, companyId, reference)
    : await ctx.repository.getLatestMarketAnalysis(ctx.principal, companyId);
  if (!report) {
    throw reference
      ? new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '指定市场研究版本不存在')
      : new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '尚未生成全球市场分析');
  }
  return report;
}

type TargetMarketSelectionInput = ReportRefInput & {
  companyId?: string | undefined;
  countryCode?: string | undefined;
  countryCodes?: string[] | undefined;
  buyerSegments?: string[] | undefined;
  requiredSignals?: string[] | undefined;
  status?: 'ACTIVE' | 'PAUSED' | 'FOCUS' | 'WATCH' | 'EXCLUDED' | undefined;
  state?: 'ACTIVE' | 'PAUSED' | undefined;
};

function desiredTargetState(input: TargetMarketSelectionInput, forceActive: boolean): 'ACTIVE' | 'PAUSED' {
  if (forceActive) return 'ACTIVE';
  if (input.state) return input.state;
  if (input.status === 'ACTIVE' || input.status === 'PAUSED') return input.status;
  if (input.status === 'WATCH' || input.status === 'EXCLUDED') return 'PAUSED';
  return 'ACTIVE';
}

/** 按旧 sales-workspace POST /target-markets 语义圈定市场：指定报告版本 + 国别，键由国别/产品/HS 派生。 */
async function selectTargetMarkets(ctx: ServerToolContext, input: TargetMarketSelectionInput, forceActive: boolean) {
  const companyId = await companyIdOf(ctx, input);
  const [company, report] = await Promise.all([
    ctx.repository.getCompany(ctx.principal, companyId),
    marketReportFor(ctx, companyId, input),
  ]);
  if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
  const trade = obj(obj(report.analysis)['tradeIntelligence']);
  const hsCode = String(
    trade['hsCode'] || (report.scope['sourceMode'] === 'archive' && isAnboSpace(ctx.principal, company) ? '854610' : ''),
  );
  const state = desiredTargetState(input, forceActive);
  const { records, countryCodes: codes } = await saveMarketSelection(ctx.repository, ctx.principal, companyId, report, {
    countryCodes: input.countryCodes ?? (input.countryCode ? [input.countryCode] : []),
    state,
    hsCode,
    buyerSegments: input.buyerSegments,
    requiredSignals: input.requiredSignals,
  });
  if (state === 'ACTIVE' && codes.length) {
    scheduleMarketPlaybooksAutoCompile(
      { repository: ctx.repository, ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}) },
      ctx.principal,
      companyId,
      String(report.scope['product'] ?? '主营产品'),
      codes,
    );
  }
  if (forceActive) {
    await ctx.repository.appendAudit(ctx.principal, {
      action: 'TARGET_MARKETS_SELECTED',
      entityType: 'company',
      entityId: companyId,
      after: { countryCodes: codes, reportId: report.id, reportVersion: report.version, state },
    });
  } else {
    // 兼容既有 target_market_set_status 审计契约：每条记录单独审计，entityId 必须是工作区记录 uuid；
    // recordKey 明细保留旧工具的 reportId:countryCode 展示形式（实际存储键已按旧 HTTP 语义升级为哈希）。
    for (const [index, record] of records.entries()) {
      const countryCode = codes[index]!;
      await ctx.repository.appendAudit(ctx.principal, {
        action: 'TARGET_MARKET_UPDATED',
        entityType: 'workspace_record',
        entityId: record.id,
        after: {
          recordKey: record.recordKey,
          legacyLookupKey: `${report.id}:${countryCode}`,
          reportId: report.id,
          countryCode,
          status: input.status ?? state,
        },
      });
    }
  }
  return { companyId, report, records, state, countryCodes: codes };
}

/** 按旧 PATCH /target-markets/:id 语义暂停/恢复：以记录 id 为准，reportId/analysisId 只作防错校验。 */
async function setTargetMarketState(
  ctx: ServerToolContext,
  input: ReportRefInput & { companyId?: string | undefined; targetMarketId: string; state: 'ACTIVE' | 'PAUSED' },
) {
  const companyId = await companyIdOf(ctx, input);
  const records = await ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'TARGET_MARKET');
  const existing = records.find((record) => record.id === input.targetMarketId);
  if (!existing) throw new AppError(404, 'TARGET_MARKET_NOT_FOUND', '目标市场不存在');
  const reportId = reportReferenceOf(input);
  const existingReportId = typeof existing.data['reportId'] === 'string' ? existing.data['reportId'] : undefined;
  if (reportId && existingReportId && existingReportId !== reportId) {
    throw new AppError(409, 'TARGET_CHANGED', '目标市场或研究版本已变更，请重新选择目标市场');
  }
  const record = await ctx.repository.updateWorkspaceRecord(ctx.principal, companyId, 'TARGET_MARKET', existing.recordKey, {
    state: input.state,
  } as never);
  await ctx.repository.appendAudit(ctx.principal, {
    action: 'TARGET_MARKET_STATUS_UPDATED',
    entityType: 'workspace_record',
    entityId: record.id,
    after: { targetMarketId: record.id, state: input.state, reportId: existingReportId ?? null },
  });
  return { companyId, record };
}

function normalizeForNoteCheck(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/^[\s\-*•·]+/gm, '')
    .replace(/[\s\-—–_•·|]+/g, '')
    .replace(/[：:；;，,。\.！!？?「」『』“”"‘’'（）()【】\[\]]+/g, '');
}

async function verifyNote(ctx: ServerToolContext, text: string) {
  const original = await ctx.latestUserText?.();
  if (!original) {
    throw new AppError(409, 'NOTE_CHANGED', '请先让用户直接发送本方产品或服务的原文；不要重试空内容。');
  }
  if (original.includes(text)) return;

  // 允许去除空白、列表符和全角/半角标点后的忠实原文摘录（兼容 SchemaForm 表单提交与多行合并）
  const normOrig = normalizeForNoteCheck(original);
  const normText = normalizeForNoteCheck(text);
  if (normText.length >= 2 && normOrig.includes(normText)) return;

  // 允许按句/行拆开的多段摘录，只要每段实质内容都出自用户本轮原话（防止大模型凭空编造）
  const segments = text
    .split(/[\r\n。；;]+/)
    .map((s) => normalizeForNoteCheck(s))
    .filter((s) => s.length >= 4);
  if (segments.length > 0) {
    const matchedAll = segments.every((seg) => {
      if (normOrig.includes(seg)) return true;
      // 兼容「产品名 + 用途内容」从表单 "- 产品名 用途：xxx" 中合并去掉"用途"二字等轻微连接词
      const parts = seg.split(/主要用于|用于|主要卖给|主要买方为|买方为|买方类型为|用途|场景/).filter((p) => p.length >= 3);
      return parts.length > 0 && parts.every((p) => normOrig.includes(p));
    });
    if (matchedAll) return;
  }

  throw new AppError(
    409,
    'NOTE_CHANGED',
    '录入内容必须忠实来自用户本轮原话（不要改写或补充未提及的内容）；请直接原样复制用户发送的句子再试一次，切勿反复改写重试。',
  );
}

export function createServerTools(): ToolDefinition<ServerToolContext>[] {
  // 对话报价构建器：执行路径与审批前试算共用同一构建逻辑——保证审批预演价格与确定性引擎最终输出分文不差（盲批根治的结构基础）
  const chatQuoteInputSchema = companyInput.extend({
    opportunityId: id.optional(),
    customerId: z.string().uuid().optional().describe('报价客户 UUID；可改传 customerName 自动匹配工作台客户'),
    customerName: z.string().trim().min(1).max(200).optional().describe('客户名称（自动匹配本企业客户档案）'),
    term: z
      .enum(['EXW', 'FCA', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'SERVICE'])
      .optional()
      .describe('请明确货物贸易术语，服务用 SERVICE，需确认范围、币种、单位、成本、毛利、付款和交期'),
    packingIncluded: z.boolean().optional().describe('手填货物成本时须确认已含约定出口包装'),
    serviceScope: z.string().trim().min(1).max(300).optional().describe('服务交付范围或方式'),
    currency: z.enum(['USD', 'EUR', 'CNY', 'GBP', 'JPY', 'AUD', 'SGD', 'MYR', 'AED']).optional().describe('报价币种，默认 USD'),
    goods: z
      .array(
        z.object({
          description: z.string().trim().min(1).max(240).describe('产品名称或型号规格'),
          quantity: z.union([z.number().positive(), z.string().trim().min(1)]).describe('报价数量'),
          unit: z.string().trim().min(1).max(30).optional().describe('计价单位，如 pcs / set / ton'),
          unitCost: z
            .union([z.number().positive(), z.string().trim().min(1)])
            .optional()
            .describe('不含利润的单位成本；留空时自动匹配底价表（最低售价地板由底价表统一带出，不接受逐单临时指定）'),
          source: z.string().trim().max(200).optional().describe('成本依据说明'),
        }),
      )
      .min(1)
      .max(50)
      .optional()
      .describe('报价货物明细行'),
    marginPct: z
      .union([z.number().min(0).max(95), z.string().trim().min(1)])
      .optional()
      .describe('目标毛利率（百分比数值，如 20 表示 20%）'),
    originCharges: z
      .union([z.number().min(0), z.string().trim().min(1)])
      .optional()
      .describe('起运港/内陆/报关/港杂总费用（FOB/CFR/CIF 等条款适用）'),
    freight: z
      .union([z.number().min(0), z.string().trim().min(1)])
      .optional()
      .describe('国际海运/空运主运费（CFR/CIF/CPT/CIP 适用）'),
    insuranceRate: z
      .union([z.number().min(0), z.string().trim().min(1)])
      .optional()
      .describe('货运保险费率（百分比，如 0.3 表示 0.3%，CIF/CIP 适用）'),
    insurancePremium: z
      .union([z.number().min(0), z.string().trim().min(1)])
      .optional()
      .describe('货运保险固定保费金额（CIF/CIP 适用）'),
    loadingPort: z
      .string()
      .trim()
      .max(120)
      .optional()
      .describe('EXW、FCA 须填本单已确认的交货地点，不能用价目表的装运港代替。海运条款按需填装运港。'),
    destinationPort: z.string().trim().max(120).optional().describe('目的港/目的地，如 Hamburg'),
    payment: z.string().trim().max(240).optional().describe('付款条件'),
    leadTime: z.string().trim().max(240).optional().describe('交货周期'),
    validDays: z.number().int().min(1).max(180).optional().describe('报价有效天数，默认 30 天'),
    notes: z.string().trim().max(1000).optional().describe('备注说明'),
    payload: z.record(z.string(), z.unknown()).optional().describe('可选：旧版完整报价结构（schema=1）'),
    idempotencyKey: z.string().min(1).optional().describe('可选幂等提交键；省略时自动生成'),
  });

  type ChatQuoteInput = z.infer<typeof chatQuoteInputSchema>;

  async function buildChatQuoteBody(input: ChatQuoteInput, ctx: ServerToolContext, companyId: string): Promise<Record<string, unknown>> {
    let quoteBody: Record<string, unknown>;
    if (input.payload && input.payload['schema'] === 1) {
      quoteBody = { ...input.payload, ...(input.opportunityId ? { opportunityId: input.opportunityId } : {}) };
    } else {
      if (!input.goods?.length) {
        throw new AppError(422, 'QUOTE_GOODS_REQUIRED', '请提供至少一项报价货物名称与数量（如 product/description 与 quantity）');
      }

      let resolvedCustomerId = input.customerId;

      if (!resolvedCustomerId && input.customerName) {
        const customers = await ctx.repository.listCustomers(ctx.principal, companyId);

        const needle = input.customerName.trim().toLowerCase();

        const candidates = customers.filter(
          (c) => c.legalName.toLowerCase().includes(needle) || (c.domain ?? '').toLowerCase().includes(needle),
        );

        const exact = candidates.filter((c) => c.legalName.toLowerCase() === needle || c.domain?.toLowerCase() === needle);

        const matches = exact.length ? exact : candidates;

        if (matches.length > 1) throw new AppError(422, 'QUOTE_CUSTOMER_AMBIGUOUS', '匹配到多位客户，请先确认客户全名或编号');

        resolvedCustomerId = matches[0]?.id;
      }

      if (!resolvedCustomerId) {
        throw new AppError(422, 'QUOTE_CUSTOMER_REQUIRED', '请先指定要报价的客户（请提供工作台中的客户名称或先将买家导入客户工作台）');
      }

      const catalog = await getPriceCatalog(ctx.repository, ctx.principal, companyId);

      const today = new Date().toISOString().slice(0, 10);

      const validUntil = new Date(Date.parse(today + 'T00:00:00Z') + (input.validDays ?? 30) * 86_400_000).toISOString().slice(0, 10);

      const q = tradeCore.makeQuote({ today });

      const term = input.term ?? 'EXW';

      const service = term === 'SERVICE';

      if (
        service &&
        (!input.serviceScope ||
          !input.currency ||
          !input.payment ||
          !input.leadTime ||
          input.marginPct === undefined ||
          input.goods.some((g) => !g.unit || g.unitCost === undefined))
      )
        throw new AppError(422, 'SERVICE_TERMS_REQUIRED', '请明确服务范围、币种、计价单位、成本、毛利、付款及交期');

      if (
        service &&
        [input.freight, input.originCharges, input.insuranceRate, input.insurancePremium, input.loadingPort, input.destinationPort].some(
          (x) => x !== undefined,
        )
      )
        throw new AppError(422, 'SERVICE_LOGISTICS', '请将实体货运与服务交付分别报价');

      // 正式报价只沿用同一产品的条款。多行存在分歧或缺项时，由用户明确本单条件。

      const key = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

      const matches = input.goods.map((row) => {
        if (service) return undefined;

        const same = catalog.filter((c) => key(c.productName) === key(row.description));

        if (same.length > 1) throw new AppError(422, 'QUOTE_PRODUCT_AMBIGUOUS', '底价表中有同名产品，请核对型号并合并重复记录');

        return same[0];
      });

      const common = <K extends 'currency' | 'defaultMarginPct' | 'paymentTerms' | 'leadTime' | 'loadingPort'>(prop: K) => {
        const value = matches[0]?.[prop];

        return value && matches.every((c) => c?.[prop] === value) ? value : undefined;
      };

      const currency = input.currency ?? common('currency');

      const loadingPort = input.loadingPort || (term === 'EXW' || term === 'FCA' ? '' : common('loadingPort')) || '';

      const rate = input.marginPct ?? common('defaultMarginPct');

      const payment = input.payment || common('paymentTerms');

      const leadTime = input.leadTime || common('leadTime');

      const gaps = [
        !service && !input.term && '贸易术语',

        !service && !matches.every(Boolean) && !input.packingIncluded && '是否含出口包装',

        !currency && '报价币种',

        !loadingPort && !service && (term === 'EXW' ? '工厂交货地点' : term === 'FCA' ? '指定交货地点' : '装运港'),

        rate === undefined && '目标毛利率',

        !payment && '付款条件',

        !leadTime && '交期及起算条件',
      ];

      input.goods.forEach((row, i) => {
        const item = matches[i];

        if (!item && !row.unit) gaps.push(row.description + '的单位');

        if (!item && row.unitCost === undefined) gaps.push(row.description + '的单位成本');

        if (item && row.unit && key(row.unit) !== key(item.unit) && row.unitCost === undefined)
          gaps.push(row.description + '换算后的单位成本');

        if (item && Number(row.quantity) < item.moq) gaps.push(row.description + '低于起订量，请核对底价表或调整数量');
      });

      if (!currency || !payment || !leadTime || rate === undefined || gaps.some(Boolean))
        throw new AppError(
          422,

          'QUOTE_TERMS_REQUIRED',

          '生成正式报价前请补充或核对' + gaps.filter(Boolean).join('、') + '。可先在报价构建器试算。',
        );

      q.customerId = resolvedCustomerId;

      q.term = term;

      q.currency = currency;

      q.validUntil = validUntil;

      q.conditions.packingIncluded = !service && (input.packingIncluded ?? matches.every(Boolean));

      q.goods = input.goods.map((row, idx) => {
        const catItem = matches[idx];

        const resolvedUnitCost = row.unitCost !== undefined ? String(row.unitCost) : (catItem?.exwUnitPrice ?? '');

        if (!resolvedUnitCost) {
          throw new AppError(
            422,

            'UNIT_COST_REQUIRED',

            `底价表中未找到「${row.description}」的出厂单价，请直接告诉我该产品的出厂单价，或先将其录入基础底价表`,
          );
        }

        return {
          id: `item-${idx + 1}`,

          description: row.description,

          quantity: String(row.quantity),

          unit: row.unit ?? catItem?.unit ?? '',

          unitCost: resolvedUnitCost,

          currency: row.unitCost !== undefined ? currency : (catItem?.currency ?? currency),

          // 地板价随成本同源带出——含利最低售价是宁可不卖的纪律线，引擎硬校验
          ...(catItem?.floorUnitPrice ? { floorUnitPrice: catItem.floorUnitPrice } : {}),

          source:
            row.source ||
            (catItem && row.unitCost === undefined
              ? `企业基础底价表（${catItem.productName}）`
              : service
                ? '对话确认服务成本'
                : '对话确认出厂成本'),

          validUntil,

          status: 'quoted',
        };
      });

      const destinationPort = input.destinationPort || '';

      q.route.origin = loadingPort;

      q.route.loadingPort = loadingPort;

      q.route.destinationPort = destinationPort;

      q.route.handover = loadingPort;

      q.route.destinationPlace = destinationPort;

      q.route.destinationCharges = 'buyer';

      q.pricing.rate = String(rate);

      q.conditions.payment = payment;

      q.conditions.leadTime = leadTime;

      q.notes = input.notes ?? '';

      if (service) {
        q.route.origin = input.serviceScope!;

        q.route.loadingPort = '';

        q.route.destinationPort = '';

        q.route.handover = '';

        q.route.destinationPlace = '';

        q.conditions.packingIncluded = false;

        q.conditions.exclusions = '';
      }

      // 费用映射（绝不编造海运费或保险费，用户提供了才标记 quoted）

      const hasOriginLump = input.originCharges !== undefined && String(input.originCharges).trim() !== '';

      const hasFreight = input.freight !== undefined && String(input.freight).trim() !== '';

      q.costs = q.costs.map((cost) => {
        if (cost.id === 'destination') {
          return { ...cost, amount: '0', currency, status: 'na', source: '目的港费用由买方承担', validUntil };
        }

        if (cost.id === 'freight' && hasFreight) {
          return { ...cost, amount: String(input.freight), currency, status: 'quoted', source: '对话确认主运费', validUntil };
        }

        if (cost.stage === 'origin' && hasOriginLump) {
          if (cost.id === 'terminal') {
            return {
              ...cost,

              amount: String(input.originCharges),

              currency,

              status: 'quoted',

              source: '对话确认起运港/内陆/报关综合费用',

              validUntil,
            };
          }

          return {
            ...cost,

            amount: '0',

            currency,

            status: 'included',

            includedIn: 'terminal',

            source: '已并入起运港综合费用',

            validUntil,
          };
        }

        return { ...cost, currency };
      });

      if (input.insurancePremium !== undefined && String(input.insurancePremium).trim() !== '') {
        q.insurance = {
          ...q.insurance,

          mode: 'premium',

          premium: String(input.insurancePremium),

          currency,

          source: '对话确认保费',

          validUntil,

          routeConfirmed: true,
        };
      } else if (input.insuranceRate !== undefined && String(input.insuranceRate).trim() !== '') {
        q.insurance = {
          ...q.insurance,

          mode: 'rate',

          rate: String(input.insuranceRate),

          currency,

          source: '对话确认保险费率',

          validUntil,

          routeConfirmed: true,
        };
      }

      quoteBody = {
        ...(q as unknown as Record<string, unknown>),

        ...(input.opportunityId ? { opportunityId: input.opportunityId } : {}),
      };
    }

    return quoteBody;
  }

  return [
    readTool(
      'workspace_list_companies',
      '列出当前工作区的企业全名、显示名和 UUID。企业不明确或重名时用这些名称请用户选择。',
      empty,
      async (_, ctx) => {
        const companies = (await ctx.repository.listCompanies(ctx.principal)).map(companyOption);
        return { output: { companies }, summary: companies.length ? `当前工作区有 ${companies.length} 家企业` : '当前工作区还没有企业' };
      },
    ),
    readTool(
      'workspace_get_overview',
      '读取企业的客户、会话、跟进、商机、画像与市场状态。可传用户说的企业名称或简称。省略企业时，使用会话绑定企业或工作区的唯一企业。',
      companyInput,
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const [company, customers, conversations, followUps, opportunities, profile, market] = await Promise.all([
          ctx.repository.getCompany(ctx.principal, companyId),
          ctx.repository.listCustomers(ctx.principal, companyId),
          ctx.repository.listConversations(ctx.principal, companyId),
          ctx.repository.listFollowUpPlans(ctx.principal, companyId, 'OPEN'),
          ctx.repository.listOpportunities(ctx.principal, companyId),
          ctx.repository.getLatestProfile(ctx.principal, companyId),
          ctx.repository.getLatestMarketAnalysis(ctx.principal, companyId),
        ]);
        const now = Date.now();
        const overdue = followUps.filter((item) => Date.parse(item.dueAt) <= now).length;
        const activeOpportunities = opportunities.filter((item) => ['ACTIVE', 'ON_HOLD'].includes(item.status)).length;
        const countableCustomers = countCountableCustomers(customers);
        const excludedCustomers = customers.length - countableCustomers;
        const output = {
          company,
          counts: {
            customers: countableCustomers,
            conversations: conversations.length,
            openFollowUps: followUps.length,
            opportunities: opportunities.length,
          },
          hasProfile: Boolean(profile),
          hasMarketAnalysis: Boolean(market),
        };
        return {
          output,
          summary: `工作台概览：客户 ${countableCustomers} 家${excludedCustomers ? `（另有 ${excludedCustomers} 家演练或已停用客户不计入）` : ''}，开放跟进 ${followUps.length} 项，商机 ${opportunities.length} 个`,
          ui: workspaceOverviewBlocks({
            customers: countableCustomers,
            conversations: conversations.length,
            openFollowUps: followUps.length,
            overdueFollowUps: overdue,
            opportunities: opportunities.length,
            activeOpportunities,
            hasProfile: Boolean(profile),
            hasMarketAnalysis: Boolean(market),
            ...(company?.displayName ? { companyName: company.displayName } : {}),
          }),
        };
      },
    ),

    readTool(
      'customer_list',
      '读取客户列表，可按状态过滤。',
      companyInput.extend({ status: z.string().optional() }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        let customers = await ctx.repository.listCustomers(ctx.principal, companyId);
        if (input.status) customers = customers.filter((item) => item.status === input.status);
        const rows = await buildCustomerQueueRows(ctx.repository, ctx.principal, companyId, customers);
        return {
          output: { customers },
          summary: `共找到 ${customers.length} 家客户`,
          ui: rows.length
            ? customerTableBlocks(rows, '客户列表')
            : [emptyNotice('暂无客户', input.status ? '当前筛选条件下没有客户。' : '客户工作台还没有客户，可先完成精准获客并导入线索。')],
        };
      },
    ),

    readTool(
      'customer_search',
      '查找当前本方企业的客户工作台和历次获客匹配。查询客户名称、简称、域名，或按国家、产品和市场报告筛选。只读取已有记录。查客户时把客户名称放在 query，企业参数默认省略。',
      customerSearchInput,
      (input, ctx) => searchCustomers(ctx, input),
    ),

    readTool(
      'customer_sales_plan',
      '按客户和产品核对 commercialEntry 切入条件、复核触发事件、停止条件、采购依据、角色线索、联系限制、历史反馈及复查窗口。不会发送消息。',
      companyInput.extend({ customerId: id }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const customer = await ctx.repository.getCustomer(ctx.principal, input.customerId);
        if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const [sales, policies, conv] = await Promise.all([
          salesContext(ctx.repository, ctx.principal, companyId),
          contactPolicies(ctx.repository, ctx.principal, companyId, customer.id),
          ctx.repository.getCustomerConversation(ctx.principal, customer.id),
        ]);
        const plan = customerSalesPlan(sales, customer);
        const restriction = policies.blocked.get(customer.id);
        const next = restriction?.reason || (conv?.lastMessageAt ? '已有往来，核对最新来信和承诺后继续原会话' : plan.decision.reason);
        return { output: { ...plan, next, restriction, followUpAt: conv?.followUpAt }, summary: customer.legalName + ' · ' + next };
      },
    ),
    readTool(
      'sales_loop_status',
      '查看本企业销售闭环卡点（每个卡点影响几家、去哪里处理）和首联效果（按证据类型统计已发、回复、退信、商机、成交）。只读。',
      companyInput,
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const loop = await salesLoop(ctx.repository, ctx.principal, companyId);
        return { output: loop, summary: `共 ${loop.unlocks.length} 个闭环卡点，${loop.outcomes.length} 类首联依据` };
      },
    ),
    readTool(
      'customer_get_detail',
      '读取单个客户详情、联系限制、渠道、任务、会话、已有首封和回复草稿及依据风险。拟稿前必查。',
      z.object({ customerId: id }),
      async (input, ctx) => {
        const customer = await ctx.repository.getCustomer(ctx.principal, input.customerId);
        if (!customer || (ctx.companyId && ctx.companyId !== customer.companyId))
          throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const [channels, tasks, conversation] = await Promise.all([
          ctx.repository.listCustomerChannels(ctx.principal, customer.id),
          ctx.repository.listCustomerTasks(ctx.principal, customer.id),
          ctx.repository.getCustomerConversation(ctx.principal, customer.id),
        ]);
        const messages = conversation ? await ctx.repository.listConversationMessages(ctx.principal, conversation.id) : [];
        const [first, replies, { blocked }] = await Promise.all([
          ctx.repository.listOutreachDrafts(ctx.principal, customer.id),
          conversation ? ctx.repository.listReplyDrafts(ctx.principal, conversation.id) : [],
          contactPolicies(ctx.repository, ctx.principal, customer.companyId, customer.id),
        ]);
        const restriction = blocked.get(customer.id) ?? null;
        const drafts = [...first, ...replies].filter((d) => ['DRAFT', 'REVIEWED', 'COPIED', 'SENDING'].includes(d.status));
        const pendingDrafts = await Promise.all(
          drafts.map(async (d) => {
            const ids = d.evidenceClaimIds ?? [];
            let review = !ids.length
              ? '未绑定企业事实，不能把草稿中的数字、认证、案例或承诺当成已核实事实。'
              : '引用仍有效，正文须人工复核。';
            if (ids.length) {
              try {
                await assertCurrentClaimBasis(ctx.repository, ctx.principal, customer.companyId, ids, true);
              } catch (e) {
                if (!(e instanceof AppError) || e.code !== 'DRAFT_EVIDENCE_CHANGED') throw e;
                review = e.message;
              }
            }
            return {
              id: d.id,
              channelId: d.channelId,
              status: d.status,
              channelType: d.channelType,
              version: d.version,
              kind: 'conversationId' in d ? 'reply' : 'outreach',
              language: d.targetLanguage,
              subject: d.subject,
              evidenceClaimIds: ids,
              warnings: d.warnings,
              review,
              chineseText: d.chineseText,
              localizedText: d.localizedText,
            };
          }),
        );
        const output = {
          salesPlan: customerSalesPlan(await salesContext(ctx.repository, ctx.principal, customer.companyId), customer),
          restriction,
          pendingDrafts,
          customer,
          channels,
          tasks,
          conversation: conversation ? conversationForWork(conversation, messages.at(-1)) : null,
          messages,
        };
        const ui = await customerDetailBlocks(ctx.repository, ctx.principal, customer);
        if (restriction) ui.unshift(emptyNotice(restriction.until ? '暂停联系至 ' + restriction.until : '停止联系', restriction.reason));
        else
          for (const draft of drafts.slice(0, 3)) {
            if (draft.status !== 'SENDING')
              ui.push(...outreachDraftEditorBlocks(draft, customer.legalName, 'conversationId' in draft ? '已有回复' : '已有首封'));
          }
        return { output, summary: `已读取客户「${customer.legalName}」详情` + '，已有 ' + drafts.length + ' 份待处理草稿', ui };
      },
    ),

    {
      ...companyWriteTool(
        'customer_contact_preference',
        '按用户明确要求暂停联系、停止联系或在客户明确重新同意后恢复。请先查询客户，注明理由。暂停须含时区和日期。',
        companyInput.merge(preferenceRequest),
        async (input, ctx) => savePreference(ctx.repository, ctx.principal, await companyIdOf(ctx, input), input),
      ),
      prepareApproval: async (ctx, raw) => {
        const companyId = await companyIdOf(ctx, raw);
        const { args, userSummary } = await preparePreference(ctx.repository, ctx.principal, companyId, preferenceRequest.parse(raw));
        return { args: { ...args, companyId }, userSummary };
      },
    },
    readTool(
      'customer_development',
      '客户长期经营和主动开发清单。读取上次往来、约定、决策角色、缺项、已有草稿、在办商机和近期报告中可核对的采购原文。只读，按优先级每次最多 12 家，offset 翻页。',
      companyInput.extend({
        offset: z.number().int().nonnegative().optional(),
      }),
      async (input, ctx) => {
        const data = await customerDevelopment(ctx.repository, ctx.principal, await companyIdOf(ctx, input));
        const start = input.offset ?? 0;
        const accounts = data.accounts.slice(start, start + 12);
        const summary =
          '共 ' +
          data.total +
          ' 家客户，待回复 ' +
          data.counts.reply +
          ' 家，到期复查 ' +
          data.counts.follow +
          ' 家，待核对或准备 ' +
          (data.counts.check + data.counts.introduce + data.counts.receipt) +
          ' 家，暂缓或停止 ' +
          (data.counts.wait + data.counts.blocked) +
          ' 家。有截止日待核对的公告 ' +
          data.signals.filter((n) => n.stage === 'deadline').length +
          ' 条。';
        const ui = accounts.length
          ? [
              uiBlock(
                'DataTable',
                {
                  title: '客户跟进与联系安排',
                  columns: [
                    { key: 'buyer', title: '客户' },
                    { key: 'why', title: '当前情况' },
                    { key: 'due', title: '相关日期' },
                    { key: 'next', title: '建议' },
                  ],
                  rows: accounts.map((a) => ({
                    buyer: a.name + (a.example ? '（演练）' : ''),
                    why: a.why,
                    due: a.due?.slice(0, 10) || '待定',
                    next: a.next,
                  })),
                },
                '查看客户经营清单',
              ),
            ]
          : [];
        return {
          summary,
          ui,
          output: {
            ...historyOverview(data),
            accounts,
            signals: data.signals.slice(0, 10),
            signalTotal: data.signals.length,
            offset: start,
          },
        };
      },
    ),
    readTool('customer_get_queue', '读取今日优先客户队列。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const customers = (await ctx.repository.listCustomers(ctx.principal, companyId)).filter((item) => item.status !== 'DISQUALIFIED');
      const allRows = await buildCustomerQueueRows(ctx.repository, ctx.principal, companyId, customers);
      const rows = allRows.slice(0, 20);
      const output = {
        queue: rows.map((row) => ({
          customerId: row.customerId,
          legalName: row.companyName,
          queue: row.stage,
          status: row.customerStatus,
          nextAction: row.nextAction,
          dueAt: row.dueAt,
          priority: row.priority,
        })),
      };
      return {
        output,
        summary: `今日优先队列共 ${rows.length} 家客户`,
        ui: rows.length
          ? customerTableBlocks(rows, '今日优先队列')
          : [emptyNotice('今日暂无优先客户', '当前没有需要处理的客户队列。可以导入新线索，或检查是否全部客户已关闭。')],
      };
    }),

    readTool('conversation_get', '读取统一会话及消息时间线。', z.object({ conversationId: id }), async (input, ctx) => {
      const conversation = await ctx.repository.getConversation(ctx.principal, input.conversationId);
      if (!conversation || (ctx.companyId && ctx.companyId !== conversation.companyId))
        throw new AppError(404, 'CONVERSATION_NOT_FOUND', '会话不存在');
      const [messages, customer] = await Promise.all([
        ctx.repository.listConversationMessages(ctx.principal, conversation.id),
        ctx.repository.getCustomer(ctx.principal, conversation.customerId),
      ]);
      const block = conversationTimelineBlock(messages, customer?.legalName);
      return {
        output: { conversation, messages },
        summary: `会话共有 ${messages.length} 条消息`,
        ui: [block ?? emptyNotice('暂无会话消息', '该会话还没有记录任何往来消息。')],
      };
    }),

    readTool('followup_list', '读取跟进任务列表。', companyInput.extend({ status: z.string().optional() }), async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const [plans, customers] = await Promise.all([
        ctx.repository.listFollowUpPlans(ctx.principal, companyId, input.status),
        customerMap(ctx, companyId),
      ]);
      const block = followUpListBlock(plans, customers, input.status === 'OPEN' ? '开放跟进任务' : '跟进任务');
      return {
        output: { plans },
        summary: `共有 ${plans.length} 项跟进任务`,
        ui: [block ?? emptyNotice('暂无跟进任务', '当前筛选条件下没有跟进任务。')],
      };
    }),

    readTool('opportunity_list', '读取商机列表（含协同任务）。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const [opportunities, customers] = await Promise.all([
        ctx.repository.listOpportunities(ctx.principal, companyId),
        customerMap(ctx, companyId),
      ]);
      const names = new Map(customers.map((customer) => [customer.id, customer.legalName] as const));
      const taskEntries = await Promise.all(
        opportunities.map(
          async (opportunity) => [opportunity.id, await ctx.repository.listOpportunityTasks(ctx.principal, opportunity.id)] as const,
        ),
      );
      const tasksByOpportunity = new Map(taskEntries);
      const withTasks = opportunities.map((opportunity) => ({ ...opportunity, tasks: tasksByOpportunity.get(opportunity.id) ?? [] }));
      return {
        output: { opportunities: withTasks },
        summary: `共有 ${opportunities.length} 个商机`,
        ui: opportunities.length
          ? opportunities
              .slice(0, 10)
              .flatMap((opportunity) =>
                opportunityDetailBlocks(opportunity, tasksByOpportunity.get(opportunity.id) ?? [], names.get(opportunity.customerId)),
              )
          : [emptyNotice('暂无商机', '当前还没有商机。只有在真实需求与客户下一步意愿达到门槛后才能创建商机。')],
      };
    }),

    readTool('market_get_latest', '读取最新全球市场分析。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const analysis = await ctx.repository.getLatestMarketAnalysis(ctx.principal, companyId);
      if (!analysis) throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '尚未生成全球市场分析');
      const [evidence, targetRecords] = await Promise.all([
        ctx.repository.listMarketEvidence(ctx.principal, analysis.id),
        ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'TARGET_MARKET'),
      ]);
      const blocks = marketAnalysisBlocks(analysis, evidence);
      const selector = targetMarketSelectorBlock(analysis, [], targetRecords);
      if (selector) blocks.push(selector);
      return { output: { analysis, evidence: marketEvidenceForAgent(analysis, evidence) }, summary: '已读取最新全球市场分析', ui: blocks };
    }),

    readTool(
      'market_list_versions',
      '读取全球市场研究版本列表；传 version 或 reportId/analysisId 时读取该版本详情（含证据、画像依据与已批准事实数）。',
      companyInput.extend({
        version: z.number().int().positive().optional().describe('研究版本号；不传则只返回版本列表'),
        reportId: id.optional().describe('研究版本 id（与 analysisId 同义）'),
        analysisId: id.optional().describe('研究版本 id 别名'),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const versions = await ctx.repository.listMarketAnalyses(ctx.principal, companyId);
        const reference = reportReferenceOf(input);
        let analysis = null as Awaited<ReturnType<Repository['getMarketAnalysis']>>;
        if (reference) analysis = await ctx.repository.getMarketAnalysis(ctx.principal, companyId, reference);
        else if (input.version !== undefined) analysis = versions.find((item) => item.version === input.version) ?? null;
        if ((reference || input.version !== undefined) && !analysis) throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '研究版本不存在');
        if (!analysis) {
          const items = versions.map(({ id: analysisId, version, scope, createdAt, modelMode, profileVersionId }) => ({
            id: analysisId,
            version,
            scope,
            createdAt,
            modelMode,
            profileVersionId,
          }));
          return {
            output: { items },
            summary: `共有 ${items.length} 个市场研究版本`,
            ui: items.length
              ? [
                  uiBlock(
                    'DataTable',
                    {
                      title: '市场研究版本',
                      columns: [
                        { key: 'version', title: '版本' },
                        { key: 'createdAt', title: '创建时间' },
                        { key: 'modelMode', title: '模式' },
                        { key: 'id', title: '研究 ID' },
                      ],
                      rows: items.map((item) => ({
                        version: item.version,
                        createdAt: item.createdAt,
                        modelMode: item.modelMode,
                        id: item.id,
                      })),
                    },
                    '展示市场研究版本列表',
                  ),
                ]
              : [emptyNotice('暂无市场研究版本', '完成全球市场研究后，这里会保留每次研究的不可变版本。')],
          };
        }
        if (input.version !== undefined && analysis.version !== input.version) {
          throw new AppError(422, 'REPORT_REFERENCE_CONFLICT', 'version 与 reportId/analysisId 指向不同研究版本');
        }
        const [evidence, profileBasis, targets] = await Promise.all([
          ctx.repository.listMarketEvidence(ctx.principal, analysis.id),
          ctx.repository.getProfileVersion(ctx.principal, companyId, analysis.profileVersionId),
          ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'TARGET_MARKET'),
        ]);
        const approvedAtRead = profileBasis
          ? (await ctx.repository.listClaims(ctx.principal, profileBasis.id)).filter((claim) => claim.status === 'APPROVED').length
          : 0;
        const detail = uiBlock(
          'KeyValueGrid',
          {
            title: '研究版本详情',
            items: [
              { label: '研究版本', value: `第 ${analysis.version} 版` },
              { label: '画像依据', value: profileBasis ? `画像第 ${profileBasis.version} 版` : '画像版本不存在' },
              { label: '已批准事实', value: `${approvedAtRead} 条` },
              { label: '市场证据', value: `${evidence.length} 条` },
            ],
            columns: 2,
          },
          '展示研究版本、画像依据与证据规模',
        );
        return {
          output: { analysis, evidence: marketEvidenceForAgent(analysis, evidence), profileBasis, approvedAtRead },
          summary: `已读取市场研究第 ${analysis.version} 版详情`,
          ui: [
            detail,
            ...marketAnalysisBlocks(analysis, evidence),
            ...[targetMarketSelectorBlock(analysis, [], targets)].filter((block): block is UiBlock => Boolean(block)),
          ],
        };
      },
    ),

    readTool(
      'discovery_get_latest',
      '读取精准获客结果，默认最新批次；查询历史客户详情时传 customer_search 返回的 jobId 和 leadId，读取当时的适配、项目信号、联系人、风险与证据。',
      companyInput.extend({
        jobId: z.string().uuid().optional(),
        leadId: id.optional(),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const job = input.jobId
          ? await ctx.repository.getDiscoveryJob(ctx.principal, input.jobId)
          : (await ctx.repository.listCompanyDiscoveryJobs(ctx.principal, companyId))[0];
        if (!job || job.companyId !== companyId)
          throw new AppError(404, 'DISCOVERY_JOB_NOT_FOUND', input.jobId ? '当前企业没有该获客批次' : '尚未执行精准获客');
        const [leads, reviews] = await Promise.all([
          ctx.repository.listDiscoveryLeads(ctx.principal, job.id),
          ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'BUYER_REVIEW', `${job.id}:`),
        ]);
        if (input.leadId) {
          const lead = leads.find((item) => item.id === input.leadId);
          if (!lead) throw new AppError(404, 'LEAD_NOT_FOUND', '获客线索不存在');
          const evidence = lead.evidence;
          const review = buyerReviewOf(reviews, job.id, lead.id);
          const detailBlocks = buyerResearchBlocks({
            companyName: lead.legalName,
            profile: lead.profile,
            domain: lead.domain,
            buyerType: lead.buyerType,
            contacts: lead.contacts,
            evidence: evidence.length ? evidence : lead.evidence,
            jobId: job.id,
            leadId: lead.id,
            reviewStatus: review.status,
            ...(review.reason ? { reviewReason: review.reason } : {}),
          });
          const table = leadTableBlock([lead], reviews);
          return {
            output: { job, lead, evidence },
            summary: `已读取买家「${lead.legalName}」研究详情`,
            ui: [...(table ? [table] : []), ...detailBlocks],
          };
        }
        const block = leadTableBlock(leads, reviews);
        const procurement = procurementNoticeBlock(job.criteria['publicProcurement']);
        const review = buyerScopeReviewBlock(job.criteria['buyerScopeReview']);
        const coverage = procurementCoverageBlock(job.criteria['procurementCoverage']);
        return {
          output: { job, leads, reviews },
          summary: '最新获客任务返回 ' + leads.length + ' 条线索',
          ui: [
            block ?? emptyNotice('暂无获客线索', '最新获客任务没有返回可展示的线索。'),
            ...(procurement ? [procurement] : []),
            ...(review ? [review] : []),
            ...(coverage ? [coverage] : []),
          ],
        };
      },
    ),

    readTool(
      'buyer_strategy_get',
      '按产品和国家查看真实反馈样本、下轮优先买方类型和排除规则。只调整候选顺序，不能扩大市场或自动发送。',
      companyInput.extend({
        product: z.string().trim().min(1).max(200),
        countryCode: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z]{2}$/),
      }),
      async (input, ctx) => {
        const { learning, strategy } = await discoveryFeedback(ctx.repository, ctx.principal, await companyIdOf(ctx, input), {
          product: input.product,
          countries: [input.countryCode],
        });
        return {
          output: { learning, strategy },
          summary: strategy.length ? '已整理该市场优先和排除规则' : '该市场暂无优先或排除规则，继续积累客户反馈',
        };
      },
    ),
    readTool(
      'relationship_care_get',
      '查看已有客户的长期复查计划，预览今天可能需要补充的内部跟进，不写入或发送消息。',
      companyInput,
      async (input, ctx) => {
        const id = await companyIdOf(ctx, input);
        const plan = await careStatus(ctx.repository, ctx.principal, id);
        const preview = await reviewRelationships(ctx.repository, ctx.principal, id, { limit: plan.limit });
        return {
          output: { plan, preview },
          summary: '已检查 ' + preview.checked + ' 家，本轮可新增内部待办 ' + preview.items.length + ' 项。',
        };
      },
    ),
    {
      ...companyWriteTool(
        'relationship_care_change',
        '已有客户按日复查并补齐到期内部跟进，默认90天，每日最多20家，days=1只查一次。可暂停、恢复、结束，不会发信。',
        companyInput.merge(careRequest),
        async (input, ctx) => {
          const result = await changeCare(ctx.repository, ctx.workflowRunner, ctx.principal, await companyIdOf(ctx, input), input);
          return { output: result, summary: '已更新客户复查计划，仅安排内部跟进。' };
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const request = careRequest.parse(raw);
        const companyId = await companyIdOf(ctx, raw);
        const plan = await prepareCare(ctx.repository, ctx.principal, companyId, request);
        return {
          args: { companyId, action: request.action, days: plan.days, limit: plan.limit, revision: plan.revision },
          userSummary:
            { start: '开启', pause: '暂停', cancel: '结束', resume: '恢复' }[request.action] +
            '客户复查，剩余 ' +
            (plan.days - plan.completed) +
            ' 轮，每天最多补齐 ' +
            plan.limit +
            ' 家的内部跟进，不发信、不替换已有待办。',
        };
      },
    },
    readTool(
      'buyer_files',
      '查看本企业买家长期商机档案、近期变化、依据缺口和复核安排。query 按买家检索，country 填两位国家代码，dueOnly=true 仅看已到期。默认每页 5 份，沿用 filters、limit、nextOffset 翻页。用列表中的 id 查单档详情，不填客户或企业 UUID。只读，不联系买家。',
      buyerFilesInput,
      readBuyerFiles,
    ),
    {
      ...companyWriteTool(
        'buyer_file_review',
        '仅在用户明确要求时，为一份买家档案记录内部复核结论 REVIEWED 或推迟复核 DEFER。先从 buyer_files 取同一行 id、basis 和 revision。note 仅记录用户提供的内容。推迟须有未来的复核日期 reviewAt，格式 YYYY-MM-DD。须审批，不联系买家。',
        buyerReviewInput,
        async (input, ctx) => {
          const { companyId: _, companyName: __, ...request } = input;
          const file = await reviewBuyerFile(ctx.repository, ctx.principal, await companyIdOf(ctx, input), request);
          return {
            output: fileSummary(file),
            summary:
              '已为「' +
              file.name +
              '」' +
              (request.action === 'DEFER' ? '推迟内部复核' : '记录内部复核结果') +
              (file.reviewAt ? '，下次复核日期为 ' + file.reviewAt.slice(0, 10) : '') +
              '。未联系买家。',
          };
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const companyId = await companyIdOf(ctx, raw);
        const { companyId: _, companyName: __, ...request } = buyerReviewInput.parse(raw);
        const file = await prepareBuyerReview(ctx.repository, ctx.principal, companyId, request);
        const action = request.action === 'DEFER' ? '推迟内部复核' : '记录内部复核结果';
        const date = request.reviewAt ?? file.suggestedReviewAt;
        return {
          args: { companyId, ...request },
          userSummary:
            '为「' +
            file.name +
            '」(' +
            file.country +
            (file.registration ? ' · ' + file.registration : '') +
            ') ' +
            action +
            (date ? '，下次复核日期为 ' + date : '') +
            '。' +
            (request.note ? '备注「' + request.note + '」。' : '') +
            '只更新内部档案，不联系买家。',
        };
      },
    },
    readTool(
      'procurement_buyer_history',
      '从产品反查谁买过、历史买家、采购历史、合同和进口提单，评估第二供应商准入、采购周期、续约和替换机会。只读已复查的历史快照，无需在招项目。按报告、国家、买家名称或登记号筛选，返回历史证据、缺口及补充资料方法，按 nextOffset 翻页。历史不代表当前意向。',
      buyerHistoryInput,
      readBuyerHistory,
    ),
    readTool(
      'procurement_supply_chain',
      '按真实需求追查同一项目或采购方的中标商、投标商、分包和渠道关系，区分其他项目，核对采购交易、海关数据、采购周期、我方匹配度、在职采购岗位、邮箱和来信。返回研究候选，不能按采购意图或触达许可处理。',
      companyInput.extend({
        reportId: z.uuid().optional(),
        country: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z]{2}$/)
          .optional(),
        noticeId: z.string().trim().min(1).optional(),
        company: z.string().trim().min(2).max(320).optional().describe('关联企业名称或登记号'),
        offset: z.number().int().nonnegative().optional(),
      }),
      async (input, ctx) => {
        const watches = await procurementWatches(ctx.repository, ctx.principal, await companyIdOf(ctx, input));
        const traces = watches
          .flatMap((w) => w.supply ?? [])
          .filter(
            (t) =>
              (!input.reportId || t.reportId === input.reportId) &&
              (!input.country || t.country === input.country) &&
              (!input.noticeId || t.demands.some((d) => d.noticeId === input.noticeId)),
          );
        if (input.company) {
          const key = input.company.normalize('NFKC').toLowerCase();
          for (const t of traces)
            t.candidates = t.candidates.filter((c) => c.company.normalize('NFKC').toLowerCase().includes(key) || c.companyId === key);
        }
        const counts = supplySummary(traces);
        const offset = input.offset ?? 0;
        const rows = traces.flatMap((t) =>
          t.candidates.map((c) => ({
            buyer: t.buyer,
            reportId: t.reportId,
            market: t.country,
            stale: t.stale,
            demands: t.demands,
            company: c,
          })),
        );
        return {
          output: {
            counts,
            total: rows.length,
            items: rows.slice(offset, offset + 5),
            gaps: traces.flatMap((t) => t.gaps),
            projects: traces
              .filter((t) => !t.stale)
              .map((t) => ({ buyer: t.buyer, reportId: t.reportId, country: t.country, purchases: t.buyerPurchases })),
            scopes: watches
              .filter((w) => !input.reportId || w.reportId === input.reportId)
              .map((w) => ({
                reportId: w.reportId,
                product: w.product,
                countries: w.countries,
                revision: w.revision,
                status: w.status,
                trialHsCode: w.trialHsCode,
                customs: w.customs?.filter((m) => !input.country || m.country === input.country),
              })),
          },
          summary: traces.length
            ? '关联企业 ' +
              counts.companies +
              ' 家，优先核查 ' +
              counts.first +
              ' 家，负责人有近期有效来信 ' +
              counts.withReply +
              ' 家，有当期外采依据 ' +
              counts.current +
              ' 家，初步匹配 ' +
              counts.potential +
              ' 家，符合条件且向我方询价 ' +
              counts.requested +
              ' 家。'
            : '暂无追查结果，可先复查一次采购报告。',
        };
      },
    ),
    readTool(
      'procurement_opportunities',
      '统计在招产品、项目邮箱、现任采购负责人、同一人有效来信和符合条件的采购机会，给出原文与缺口。对方仍需确认项目授权。',
      companyInput.extend({
        country: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z]{2}$/)
          .optional(),
        product: z.string().trim().max(200).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      async (input, ctx) => {
        const data = await customerDevelopment(ctx.repository, ctx.principal, await companyIdOf(ctx, input));
        const items = data.signals.filter(
          (n) => (!input.country || n.country === input.country) && (!input.product || n.product === input.product),
        );
        const qualified = items.filter((n) => n.qualification?.qualified).length;
        const review = items.filter((n) => n.pendingReview).length;
        const open = items.filter((n) => n.stage === 'deadline').length;
        const offset = input.offset ?? 0;
        return {
          output: { qualified, review, open, total: items.length, gaps: data.gaps, items: items.slice(offset, offset + 10) },
          summary:
            '已核对 ' +
            items.length +
            ' 条，产品匹配且有未来截止日 ' +
            open +
            ' 条，另有 ' +
            review +
            ' 条待核实，符合跟进条件 ' +
            qualified +
            ' 条。',
        };
      },
    ),
    companyWriteTool(
      'procurement_reference_add',
      '为监测到的公告保留一条补充清单的公开网址和摘要。先用 procurement_watch_list 取报告、版本 revision、国家和公告编号。须有可核对的来源，不改变商机等级。',
      companyInput.merge(referenceRequest),
      async (input, ctx) => {
        const result = await addProcurementReference(
          ctx.repository,
          ctx.principal,
          await companyIdOf(ctx, input),
          referenceRequest.parse(input),
        );
        return { output: { reportId: result.reportId, revision: result.revision }, summary: '已附加核对记录，仍须以最新官方标书为准。' };
      },
    ),
    readTool(
      'procurement_watch_list',
      '查看本企业各份真实报告可跟踪的采购范围、最新公告、项目联络人、变化和缺失来源。',
      companyInput,
      async (input, ctx) => {
        const items = await procurementWatches(ctx.repository, ctx.principal, await companyIdOf(ctx, input));
        return {
          output: {
            licensedEnabled: licensedFor(ctx.env, ctx.principal.tenantId),
            items: items.map(({ supply, ...item }) => ({ ...historyOverview(item), supplySummary: supplySummary(supply ?? []) })),
          },
          summary: items.map((r) => r.product + ' · ' + r.countries.join('/') + ' · ' + r.message).join('。') || '暂无可跟踪的真实市场研究',
        };
      },
    ),
    {
      ...companyWriteTool(
        'procurement_watch_change',
        '开启、暂停、恢复或结束公开采购复查。先查询 procurement_watch_list 选择 reportId。默认每天一次，共 7 轮，可选最长 365 天，合同到期前分阶段内部复核。自动追查供应链与采购交易，trialHsCode 可单独试查海关月度进口。buyerSites 可指定最多四家企业采购官网，整组替换。仅使用用户提供或已核实的公开网站、HMRC 贸易编号 ukTraderId 和英国 Companies House 公司注册号 ukCompanyNumber。两类编号不可互换，登记董事不等于采购授权人。purchaseSources 只接受用户提供或已核原文的历史记录。仅在用户明确要求时传 directoryDomains，最多 3 个已核官网域名，本次提交 Hunter 查询采购岗候选，可能消耗额度。deepSearch 开启联网模型补查，另计模型用量。chainSources 仅在用户提供公开依据后使用，整组替换。仅研究，绝不触达。',
        companyInput.merge(watchRequest),
        async (input, ctx) => {
          const plan = await changeWatch(
            ctx.repository,
            ctx.workflowRunner,
            ctx.principal,
            await companyIdOf(ctx, input),
            input,
            !!ctx.env.HUNTER_API_KEY && ctx.env.MODEL_PROVIDER !== 'fake',
            licensedFor(ctx.env, ctx.principal.tenantId),
          );
          return { output: historyOverview(plan), summary: plan.product + ' · ' + plan.message };
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const input = watchRequest.parse(raw);
        const companyId = await companyIdOf(ctx, raw);
        const plan = await prepareWatch(
          ctx.repository,
          ctx.principal,
          companyId,
          input,
          !!ctx.env.HUNTER_API_KEY && ctx.env.MODEL_PROVIDER !== 'fake',
          licensedFor(ctx.env, ctx.principal.tenantId),
        );
        return {
          args: {
            companyId,
            action: input.action,
            reportId: plan.reportId,
            days: plan.days,
            revision: plan.revision,
            ...(input.action === 'start'
              ? {
                  deepSearch: plan.deepSearch,
                  ...(input.verifyEmails ? { verifyEmails: input.verifyEmails } : {}),
                  ...(input.trialHsCode !== undefined ? { trialHsCode: input.trialHsCode } : {}),
                  ...(input.licensedMarkets?.length ? { licensedMarkets: input.licensedMarkets } : {}),
                  ...(input.directoryDomains?.length ? { directoryDomains: input.directoryDomains } : {}),
                  ...(input.upstreamSources ? { upstreamSources: input.upstreamSources } : {}),
                  ...(input.buyerSites ? { buyerSites: input.buyerSites } : {}),
                  ...(input.purchaseSources ? { purchaseSources: input.purchaseSources } : {}),
                  ...(input.chainSources ? { chainSources: input.chainSources } : {}),
                }
              : {}),
          },
          userSummary:
            { start: '开启', pause: '暂停', resume: '恢复', cancel: '结束' }[input.action] +
            '「' +
            plan.product +
            '」在 ' +
            plan.countries.join('/') +
            ' 的每日采购监测，剩余 ' +
            (plan.days - plan.completed) +
            ' 轮。同步追查供应链。' +
            (plan.deepSearch ? '每轮使用联网模型补查。' : '') +
            (input.action === 'start' && plan.trialHsCode ? '按 HS ' + plan.trialHsCode + ' 试查进口，不修改报告。' : '') +
            (input.verifyEmails ? '本次会把 ' + input.verifyEmails.join('、') + ' 提交给 Hunter 核验，可能消耗额度。' : '') +
            (input.licensedMarkets?.length
              ? '仅本次将 ' + input.licensedMarkets.join('、') + ' 的产品、搜索词和适用税号提交给 Panjiva 查询授权运输记录，可能消耗配额。'
              : '') +
            (input.directoryDomains?.length
              ? '仅本次将域名 ' + input.directoryDomains.join('、') + ' 提交给 Hunter 查询采购岗位，可能消耗额度。返回人员仅作待核候选。'
              : '') +
            (input.action === 'start' && (input.upstreamSources || plan.upstreamSources?.length)
              ? '每轮核对上游页面 ' +
                (plan.upstreamSources?.map((s) => s.supplier + ' → ' + s.subject + ' ' + s.url).join('、') || '清空') +
                '。'
              : '') +
            (input.buyerSites
              ? '定向复查名单改为 ' +
                (input.buyerSites
                  .map(
                    (s) =>
                      s.company +
                      ' ' +
                      s.website +
                      (s.ukTraderId ? '，向英国海关查询公开编号 ' + s.ukTraderId : '') +
                      (s.ukCompanyNumber ? '，查英国公司登记 ' + s.ukCompanyNumber : '') +
                      (s.tradePreview ? '，附待核公开样本 ' + s.tradePreview.source : '') +
                      (s.receiptSamples?.length ? '，附收货样本 ' + s.receiptSamples.length + ' 条' : '') +
                      (s.proofPages?.length ? '，核对买方原文 ' + s.proofPages.join('、') : ''),
                  )
                  .join('、') || '空') +
                '。'
              : '') +
            (input.purchaseSources ? '补充 ' + input.purchaseSources.length + ' 条待核交易。' : '') +
            (input.chainSources ? '替换为 ' + input.chainSources.length + ' 条外部依据。' : '') +
            '不选市场、不联系客户。',
        };
      },
    },
    readTool('buyer_plan_list', '查询本方每日寻找新买家的计划、结果、暂停或中断原因。', companyInput, async (input, ctx) => {
      const plans = await buyerPlans(ctx.repository, ctx.principal, await companyIdOf(ctx, input));
      return {
        output: { plans },
        summary: plans.length ? plans.map((p) => p.product + ' · ' + p.country + '，' + p.message).join('。') : '还没有买家研究计划',
      };
    }),
    {
      ...companyWriteTool(
        'buyer_plan_change',
        '设置、暂停、恢复或结束已选市场的每日新买家计划。仅匹配，绝不触达。首次默认每天最多 10 家，共 7 轮。先读取 enterprise_brief 的 targetId。',
        companyInput.merge(planRequest),
        async (input, ctx) => {
          const companyId = await companyIdOf(ctx, input);
          const plan = await changeBuyerPlan(ctx.repository, ctx.workflowRunner, ctx.principal, companyId, input);
          return { output: plan, summary: plan.product + ' · ' + plan.country + '，' + plan.message };
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const input = planRequest.parse(raw);
        const companyId = await companyIdOf(ctx, raw);
        const company = await ctx.repository.getCompany(ctx.principal, companyId);
        const plan = await prepareBuyerPlan(ctx.repository, ctx.principal, companyId, input);
        const action = { start: '开启', pause: '暂停', cancel: '结束', resume: '恢复' }[input.action];
        return {
          args: {
            companyId,
            action: input.action,
            targetId: plan.targetId,
            basis: plan.basis,
            revision: plan.revision,
            dailyLimit: plan.dailyLimit,
            days: plan.days,
          },
          userSummary:
            (company?.displayName ?? '') +
            ' · ' +
            action +
            '「' +
            plan.product +
            '」在 ' +
            plan.country +
            ' 的买家研究。每天最多 ' +
            plan.dailyLimit +
            ' 家，剩余 ' +
            (plan.days - plan.completed) +
            ' 轮。研究调用模型按实际用量计费，只生成候选，不联系客户。',
        };
      },
    },
    readTool(
      'enterprise_brief',
      '理解本方业务、已核对产品或服务及原文、市场选择、候选和实际商机。可按完整产品名限定产品和市场，商机按企业汇总。hints 仅是待核对的方向。',
      companyInput.extend({
        product: z.string().trim().min(1).max(200).optional(),
      }),
      async (input, ctx) => {
        const brief = await enterpriseBrief(ctx.repository, ctx.principal, await companyIdOf(ctx, input), input.product);
        const ready = brief.products.filter((p) => p.ready);
        const markets = brief.markets.filter((m) => m.selected);
        const detail = [
          ready.length
            ? '已核对产品和用途 ' +
              ready
                .map((p) => p.name)
                .slice(0, 5)
                .join('、')
            : brief.pendingCount
              ? '产品或用途仍待核对'
              : '还需要产品或服务及其用途的依据',
          markets.length
            ? '已选市场 ' +
              markets
                .slice(0, 6)
                .map((m) => m.product + ' · ' + m.country + (m.mode === 'simulated' ? '（模拟）' : ''))
                .join('，')
            : '尚无有效的已选市场',
          ...brief.products
            .slice(0, 4)
            .map((p) => p.name + ' · ' + (p.readiness?.outreach ? '已具备营销资料' : '待完善') + ' · 下一步' + p.readiness?.next),
          '进行中和暂缓商机 ' + brief.counts.opportunities + ' 项，待回复客户 ' + brief.counts.replies + ' 家',
        ].join('。');
        return {
          output: { ...brief, markets: brief.markets.slice(0, 32), marketRows: brief.markets.length },
          summary: brief.company.name + ' · ' + detail,
          ui: [
            emptyNotice(brief.company.name + ' · ' + brief.sourceCount + ' 份资料', detail),
            ...brief.opportunities.slice(0, 3).map((o) => emptyNotice(o.customer + ' · ' + o.title, o.next || '请核对下一步')),
          ],
        };
      },
    ),
    readTool(
      'enterprise_search_sources',
      '按产品、用途、型号或关键词在本方企业原件中查找。优先完整短语，空格分隔可匹配部分词，matched 是当前摘录命中词，只按原文采信，不得推断未命中项。',
      companyInput.extend({
        query: z.string().trim().min(2).max(100),
        sourceId: z.string().uuid().optional(),
        limit: z.number().int().min(1).max(12).default(5),
      }),
      async (input, ctx) => {
        const output = await searchEnterpriseSources(
          ctx.repository,
          ctx.principal,
          await companyIdOf(ctx, input),
          input.query,
          input.limit ?? 5,
          input.sourceId,
        );
        return {
          output,
          summary:
            '找到 ' +
            output.passages.length +
            ' 段资料原文（内部核对用，尚未核准，不能作为对外承诺）' +
            (output.hasMore ? '，可缩小范围继续查找' : ''),
          ui: output.passages.map((hit) =>
            emptyNotice(
              hit.title + ' · 原文片段 ' + (hit.ordinal + 1) + (hit.exact ? ' · 待核对' : ' · 命中“' + hit.matched.join('、') + '”'),
              hit.excerpt,
            ),
          ),
        };
      },
    ),

    readTool(
      'profile_buyer_routes',
      '按产品查看潜在客户类型、可能合作方式和研究优先级，提供所有产品索引。省略 companyId 使用工作区默认企业，省略 product 查看首个可研究产品。仅为假设，不能计为商机。',
      companyInput.extend({ product: z.string().trim().min(1).max(200).optional(), offset: z.number().int().min(0).optional() }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const { buyerGroups } = await getCompanyAiProfile(ctx.repository, ctx.principal, companyId);
        const group = input.product
          ? buyerGroups.find((g) => normalizedFactText(g.product) === normalizedFactText(input.product!))
          : buyerGroups[0];
        const offset = input.offset ?? 0,
          items = group?.rows.slice(offset, offset + 12) ?? [],
          total = group?.rows.length ?? 0;
        const caveat = '仅供内部研究。优先级表示核查顺序，角色与合作方式待验证。';
        return {
          output: {
            view: 'profile_buyer_routes',
            series: group?.series,
            products: buyerGroups.map((g) => ({ product: g.product, ready: g.ready, total: g.rows.length, series: g.series })),
            product: group?.product,
            question: group?.question,
            ready: group?.ready,
            items,
            total,
            offset,
            nextOffset: offset + items.length < total ? offset + items.length : null,
            caveat,
          },
          summary: group
            ? group.product + ' · ' + total + ' 条潜在客户方向。' + (group.question ?? '') + caveat
            : '请先核对画像中的产品或服务名称。',
          ui: items.length
            ? [
                uiBlock(
                  'DataTable',
                  {
                    title: group!.product + ' · 潜在客户方向（待核实）',
                    columns: [
                      { key: 'channel', title: '渠道与角色' },
                      { key: 'target', title: '重点对象' },
                      { key: 'way', title: '可能合作方式' },
                      { key: 'priority', title: '研究优先级' },
                    ],
                    rows: items.map((r) => ({
                      channel: r.channel + ' · ' + { BUYER: '买方', PARTNER: '伙伴', INFLUENCER: '影响者' }[r.relationship],
                      target: r.targets.join('、'),
                      way: r.cooperation,
                      priority: r.priority,
                    })),
                  },
                  'detail',
                ),
              ]
            : [],
        };
      },
    ),
    readTool('profile_get', '读取最新企业画像。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const [profile, company] = await Promise.all([
        ctx.repository.getLatestProfile(ctx.principal, companyId),
        ctx.repository.getCompany(ctx.principal, companyId),
      ]);
      if (!profile) throw new AppError(404, 'PROFILE_NOT_FOUND', '尚未生成企业画像');
      return {
        output: { profile: businessProfile(profile, await loadBusinessClaims(ctx.repository, ctx.principal, companyId)) },
        summary: `企业画像第 ${profile.version} 版`,
        ui: [companyProfileSummaryBlock(profile, company)],
      };
    }),

    readTool(
      'business_next_step',
      '当用户问今天先做什么、如何开始或下一步怎么走时，按工作区真实进展推荐一项可执行动作。',
      companyInput,
      async (input, ctx) => {
        const explicitlyScoped = input.companyId || input.companyName || ctx.companyId;
        const companies = explicitlyScoped ? [] : await ctx.repository.listCompanies(ctx.principal);
        const company = explicitlyScoped
          ? await ctx.repository.getCompany(ctx.principal, await companyIdOf(ctx, input))
          : companies.length === 1
            ? companies[0]!
            : null;
        const next = await businessGuide(ctx.repository, ctx.principal, {
          company,
          companyOptions: companies,
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
        });
        return {
          output: next,
          summary: next.title,
          ui: next.action?.kind === 'review' && ctx.threadId ? [next.action.block] : [emptyNotice(next.title, next.detail)],
        };
      },
    ),

    readTool(
      'business_pending_list',
      '查看本方企业的画像补充、待继续的买家匹配、待回复的来信、到期跟进和订单履约事项。',
      companyInput,
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const [gaps, tasks, followUps, conversations, orders, customers] = await Promise.all([
          currentProfileGaps(ctx.repository, ctx.principal, companyId).then((state) => state.remaining),
          ctx.repository.listWorkspaceRecords(ctx.principal, companyId, BUYER_MATCH_TASK),
          ctx.repository.listFollowUpPlans(ctx.principal, companyId, 'OPEN'),
          workConversations(ctx.repository, ctx.principal, companyId),
          listTradeOrders(ctx.repository, ctx.principal, companyId),
          ctx.repository.listCustomers(ctx.principal, companyId),
        ]);
        const profileGaps = gaps.filter(
          ({ data }) =>
            data['status'] === 'OPEN' ||
            data['status'] === 'REVIEW_REQUIRED' ||
            (data['status'] === 'DEFERRED' && Date.parse(String(data['revisitAt'])) <= Date.now()),
        );
        const matching = tasks.filter(({ data }) => data['status'] === 'WAITING');
        const { blocked } = await contactPolicies(ctx.repository, ctx.principal, companyId);
        const customerNames = new Map(
          customers.filter((c) => c.status !== 'DISQUALIFIED' && !blocked.has(c.id)).map((customer) => [customer.id, customer.legalName]),
        );
        const drafts = (await ctx.repository.openDrafts(ctx.principal, companyId)).filter(
          (d) => d.status === 'SENDING' || customerNames.has(d.customerId),
        );
        const checkHistory = conversations.filter((c) => c.state === 'CHECK_HISTORY' && customerNames.has(c.customerId));
        const ambiguous = new Set(checkHistory.map((c) => c.customerId));
        const dueCustomers = customers
          .filter((c) => !ambiguous.has(c.id) && customerNames.has(c.id) && c.nextActionAt && Date.parse(c.nextActionAt) <= Date.now())
          .map((c) => ({ customerId: c.id, name: c.legalName, nextAction: c.nextAction, dueAt: c.nextActionAt }));
        const dueDeals = (await dueOpportunities(ctx.repository, ctx.principal, companyId)).filter((o) => customerNames.has(o.customerId));
        const replies = conversations
          .filter((item) => item.state === 'NEEDS_REPLY' && customerNames.has(item.customerId))
          .map((item) => ({
            conversationId: item.id,
            customerId: item.customerId,
            customerName: customerNames.get(item.customerId) ?? '客户',
            lastMessageAt: item.lastMessageAt,
          }));
        const dueFollowUps = followUps.filter(
          (plan) =>
            !ambiguous.has(plan.customerId) &&
            customerNames.has(plan.customerId) &&
            plan.reason !== 'REPLY_ACTION' &&
            Date.parse(plan.dueAt) <= Date.now(),
        );
        const dueOrders = orders.filter((order) => order.due.length);
        const followUp = followUpListBlock(dueFollowUps.slice(0, 10), customers, '已到期的客户跟进');
        const trade = tradeOrderStatusBlock(dueOrders, '订单到期待办');
        const ui = [
          ...(replies.length
            ? [
                uiBlock(
                  'CustomerTable',
                  {
                    title: '待回复客户',
                    customers: replies.slice(0, 10).map((item) => ({
                      customerId: item.customerId,
                      companyName: item.customerName,
                      stage: 'REPLY',
                      nextAction: '查看最新往来并准备回复',
                    })),
                  },
                  '进入待回复客户',
                ),
              ]
            : []),
          ...checkHistory
            .slice(0, 10)
            .map((c) => emptyNotice('核对往来 · ' + customerNames.get(c.customerId), '最后一条消息与会话状态不一致，请先核对。')),
          ...dueDeals.slice(0, 10).map((o) => emptyNotice('商机已到期 · ' + o.title, o.sellerNextStep || '核对下一步')),
          ...dueCustomers.slice(0, 10).map((c) => emptyNotice('客户下一步已到期 · ' + c.name, c.nextAction || '核对下一步安排')),
          ...drafts
            .slice(0, 10)
            .map((d) =>
              emptyNotice(
                (d.kind === 'reply' ? '回复草稿' : '首次联系') + ' · ' + (customerNames.get(d.customerId) ?? '历史客户'),
                d.status === 'SENDING'
                  ? '请核对邮箱发送结果，避免重复联系'
                  : d.status === 'COPIED'
                    ? '核对是否已在站外发送'
                    : d.status === 'REVIEWED'
                      ? '核对收件人与内容'
                      : '待复核',
              ),
            ),
          ...(followUp ? [followUp] : []),
          ...(trade ? [trade] : []),
          ...profileGaps.slice(0, 10).map(({ data }) => emptyNotice('企业画像待办', String(data['question'] ?? '请检查画像缺项'))),
          ...matching.slice(0, 10).flatMap(({ recordKey, data }) => pendingBuyerMatchBlocks(recordKey, data)),
        ];
        return {
          output: {
            profileGaps,
            matching,
            replies,
            checkHistory,
            dueCustomers,
            dueFollowUps,
            dueOrders,
            drafts,
            dueOpportunities: dueDeals,
          },
          summary: `待处理草稿 ${drafts.length} 份，待核对沟通 ${checkHistory.length} 家，客户下一步到期 ${dueCustomers.length} 家，到期商机 ${dueDeals.length} 项，待回复 ${replies.length} 家，到期跟进 ${dueFollowUps.length} 项，履约待办 ${dueOrders.length} 笔，画像和匹配待办 ${profileGaps.length + matching.length} 项`,
          ui: ui.length ? ui : [emptyNotice('暂无待办', '当前工作区没有等待处理的业务事项。')],
        };
      },
    ),

    readTool('claims_list', '读取画像事实主张复核列表。', companyInput.extend({ profileVersionId: id.optional() }), async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const profile = input.profileVersionId
        ? await ctx.repository.getProfileVersion(ctx.principal, companyId, input.profileVersionId)
        : await ctx.repository.getLatestProfile(ctx.principal, companyId);
      if (!profile) throw new AppError(404, 'PROFILE_NOT_FOUND', '尚未生成企业画像');
      const [claims, sources] = await Promise.all([
        ctx.repository.listClaims(ctx.principal, profile.id),
        ctx.repository.listSources(ctx.principal, companyId),
      ]);
      const block = await claimReviewListBlock(ctx.repository, ctx.principal, companyId, claims, sources);
      return {
        output: { profile, claims },
        summary: `共有 ${claims.length} 条事实主张`,
        ui: [block ?? emptyNotice('暂无待核对信息', '当前画像版本没有需要复核的事实主张。')],
      };
    }),

    readTool('quote_list', '读取报价版本列表（含配套单证状态）。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const versions = await ctx.repository.listQuoteVersions(ctx.principal.tenantId, companyId);
      const documents = versions[0] ? await ctx.repository.listTradeDocuments(ctx.principal, companyId, versions[0].id) : [];
      return { output: { versions, documents }, summary: `共有 ${versions.length} 个报价版本`, ui: quoteListBlocks(versions, documents) };
    }),

    readTool('review_get_latest', '读取最新经营复盘。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const review = await ctx.repository.getLatestReviewSnapshot(ctx.principal, companyId);
      if (!review) throw new AppError(404, 'REVIEW_NOT_FOUND', '尚未生成经营复盘');
      const actions = await ctx.repository.listReviewActions(ctx.principal, review.id);
      return { output: { review, actions }, summary: '已读取最新经营复盘', ui: reviewReportBlocks(review, actions) };
    }),

    readTool('content_list', '读取内容项目列表。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const projects = await ctx.repository.listContentProjects(ctx.principal, companyId);
      return {
        output: { projects },
        summary: `共有 ${projects.length} 个内容项目`,
        ui: projects.length
          ? contentProjectCardBlocks(projects.slice(0, 12))
          : [emptyNotice('暂无内容项目', '内容工作室还没有项目。可以先生成一篇市场内容或产品内容。')],
      };
    }),

    readTool(
      'digital_asset_list',
      '查询当前企业归档的官网、平台店铺、社媒主页、业务号和域名邮箱。归档不代表通道授权。',
      companyInput,
      async (input, ctx) => {
        const items = await listDigitalAssets(ctx.repository, ctx.principal, await companyIdOf(ctx, input));
        return { output: { items }, summary: '已读取 ' + items.length + ' 份海外数字资产档案。登记不代表账号已授权。' };
      },
    ),
    companyWriteTool(
      'digital_asset_save',
      '用户明确要求时归档本企业公开主页、平台、业务号或域名邮箱。不得记录密码与密钥。更新或停用先查版本，不授权任何收发。',
      companyInput.merge(digitalAssetInput),
      async (input, ctx) => {
        const item = await saveDigitalAsset(ctx.repository, ctx.principal, await companyIdOf(ctx, input), input);
        return { output: { item }, summary: (item.inactive ? '已停用档案 · ' : '已归档 · ') + item.name + '。未改变实际通道授权。' };
      },
    ),
    readTool('integration_list', '读取集成状态列表。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const records = await ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'INTEGRATION');
      return {
        output: { integrations: records },
        summary: '已读取集成状态',
        ui: [await integrationStatusBlock(ctx.repository, ctx.principal, companyId, ctx.env, records)],
      };
    }),

    readTool('billing_get_summary', '读取账户余额与用量摘要（余额制：按 token 实际用量计扣）。', empty, async (_input, ctx) => {
      const tenantId = ctx.principal.tenantId;
      const since30 = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const [balance, recent] = await Promise.all([
        ctx.metering.getBalanceView(tenantId),
        ctx.metering.listEvents(tenantId, { since: since30, limit: 500 }),
      ]);
      const byCapability = new Map<string, { costCents: number; totalTokens: number; calls: number }>();
      for (const e of recent) {
        const slot = byCapability.get(e.capability) ?? { costCents: 0, totalTokens: 0, calls: 0 };
        slot.costCents += e.costCents;
        slot.totalTokens += e.totalTokens;
        slot.calls += 1;
        byCapability.set(e.capability, slot);
      }
      const summary = {
        balanceCents: balance?.balanceCents ?? 0,
        spend30dCents: recent.reduce((sum, e) => sum + e.costCents, 0),
        tokens30d: recent.reduce((sum, e) => sum + e.totalTokens, 0),
        currency: balance?.currency ?? 'USD',
        byCapability: [...byCapability.entries()].map(([capability, row]) => ({ capability, ...row })),
      };
      return {
        output: { ...summary, model: '余额制·按实际 token 用量计扣，余额不足时 AI 调用将被拦截' },
        summary: '已读取余额与用量摘要',
        ui: billingBlocks(summary),
      };
    }),

    {
      ...companyWriteTool(
        'profile_add_note',
        '将用户在本轮明确提供的本方企业介绍、产品或服务资料原文加入资料库并整理画像。仅提取连续原文，不能代写，也不要录入客户询盘。',
        companyInput.extend({
          text: z.string().trim().min(2).max(5000),
        }),
        async (input, ctx) => {
          const companyId = await companyIdOf(ctx, input);
          await verifyNote(ctx, input.text);
          const sha256 = createHash('sha256').update(input.text).digest('hex');
          await ctx.repository.atomic(ctx.principal, 'profile-note:' + companyId + ':' + sha256, async () => {
            const source = await ctx.repository.createSource(
              ctx.principal,
              {
                companyId,
                title: '企业介绍 · 对话原文',
                kind: 'other',
                mimeType: 'text/plain',
                sha256,
                extractedText: input.text,
              },
              chunkText(input.text),
            );
            if (!enterpriseSource(source)) throw new AppError(409, 'PRIVATE_SOURCE', '已有资料不属于企业画像范围');
            await ctx.repository.appendAudit(ctx.principal, {
              action: 'PROFILE_NOTE_ADDED',
              entityType: 'source_document',
              entityId: source.id,
              after: { companyId, threadId: ctx.threadId },
            });
          });
          return start(ctx, 'profile_analysis', { companyId }, '已保存对话原文，正在核对本方企业资料');
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const companyId = await companyIdOf(ctx, raw);
        const text = z.string().trim().min(2).max(5000).parse(obj(raw)['text']);
        await verifyNote(ctx, text);
        const company = await ctx.repository.getCompany(ctx.principal, companyId);
        return {
          args: { companyId, text },
          userSummary: '将以下原文保存到「' + company?.displayName + '」并执行画像分析（按 token 实际用量计费）。\n' + text,
        };
      },
    },
    writeTool(
      'profile_add_website',
      '用户提供本方官网或产品页时，读取为待复核画像资料。支持首次建档。',
      z.object({ url: materialsUrl }),
      async (input, ctx) => {
        if (!ctx.threadId) throw new AppError(409, 'THREAD_REQUIRED', '请在企业对话里添加官网资料');
        const source = websiteMaterialsInput(ctx.principal, ctx.threadId, input.url);
        const run = await startCompanyMaterials(ctx.workflowRunner, ctx.repository, ctx.principal, source, new URL(input.url).href);
        return {
          output: { runId: run.runId, status: run.status },
          summary: '已开始读取官网资料',
          ui: [uiBlock('SourceIntake', { runId: run.runId, filename: source.filename }, '核对官网资料和企业归属', run.runId)],
        };
      },
    ),
    companyWriteTool('profile_start_analysis', '启动企业画像分析工作流。', companyInput, async (input, ctx) =>
      start(ctx, 'profile_analysis', input, '企业画像分析工作流已启动'),
    ),
    companyWriteTool(
      'profile_continue_clarification',
      '用户要接着补画像时在当前对话恢复缺项。若问题由另一条对话持有，引导用户回到原对话。',
      companyInput,
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        if (!ctx.threadId) throw new AppError(409, 'THREAD_REQUIRED', '请在企业对话里补充画像');
        const profile = await ctx.repository.getLatestProfile(ctx.principal, companyId);
        if (!profile) throw new AppError(409, 'PROFILE_REQUIRED', '请先上传企业资料生成画像');
        const gaps = await currentProfileGaps(ctx.repository, ctx.principal, companyId).then((state) => state.remaining);
        const open = gaps.find((item) => item.data['status'] === 'OPEN' && item.data['threadId'] === ctx.threadId);
        const openId = String(open?.data['runId'] ?? '');
        const current = openId ? await ctx.workflowRunner.queryRun(openId).catch(() => null) : null;
        const previousRunId = current && ['failed', 'cancelled', 'completed'].includes(current.status) ? current.runId : undefined;
        const runId =
          current && !previousRunId
            ? current.runId
            : (
                await ctx.workflowRunner.startWorkflow(
                  CLARIFICATION_WORKFLOW,
                  {
                    companyId,
                    userId: ctx.principal.userId,
                    threadId: ctx.threadId,
                    profileId: profile.id,
                    ...(previousRunId ? { previousRunId, resumeKey: open?.recordKey } : {}),
                  },
                  {
                    tenantId: ctx.principal.tenantId,
                    ...(ctx.invocation ? { idempotencyKey: ctx.invocation.runId + ':' + ctx.invocation.callId } : {}),
                  },
                )
              ).runId;
        return { output: { runId }, summary: '正在核对画像待补项', ui: [uiBlock('ProfileClarification', { runId }, '展示当前待确认问题')] };
      },
    ),
    writeTool(
      'profile_answer_clarification',
      '提交用户对当前画像问题的明确回复。选择下次补充用 defer，说明该项不适用用 not_applicable，补充事实用 answer 和 text。',
      z.object({
        runId: z.string().uuid(),
        type: z.enum(['answer', 'defer', 'not_applicable']).default('answer'),
        text: z.string().trim().min(2).max(1800).optional(),
        revisitDays: z.union([z.literal(1), z.literal(7), z.literal(30)]).optional(),
      }),
      async (input, ctx) => {
        const run = await ctx.workflowRunner.queryRun(input.runId).catch(() => null);
        const runInput = run ? obj(run.input) : {};
        const sameThread = runInput['threadId'] === ctx.threadId;
        const sameCompany = Boolean(ctx.companyId && runInput['companyId'] === ctx.companyId);
        if (!run || run.workflow !== CLARIFICATION_WORKFLOW || run.tenantId !== ctx.principal.tenantId || (!sameThread && !sameCompany))
          throw new AppError(
            404,
            'PROFILE_QUESTION_NOT_FOUND',
            '当前企业没有此澄清问题，请改用 profile_continue_clarification 或 profile_add_note',
          );
        const question = (await ctx.workflowRunner.readCheckpoint?.(run.runId, QUESTION_STEP)) as ProfileQuestion | undefined;
        if (run.status !== 'waiting' || !question) throw new AppError(409, 'PROFILE_QUESTION_CHANGED', '请先查看当前待回答的问题');
        const parsed = clarificationResponse.safeParse({ ...input, type: input.type ?? 'answer', revision: question.revision });
        if (!parsed.success) throw new AppError(400, 'PROFILE_ANSWER_REQUIRED', '请提供要补充的事实，或选择延期、此项不适用');
        await ctx.workflowRunner.signalRun(run.runId, clarificationSignal(question.revision), {
          userId: ctx.principal.userId,
          response: parsed.data,
        });
        const summary =
          parsed.data.type === 'defer'
            ? '已安排稍后提醒补充此项'
            : parsed.data.type === 'not_applicable'
              ? '已记下此项不适用'
              : '已提交回复，正在更新待复核资料';
        return { output: { runId: run.runId }, summary };
      },
    ),
    {
      ...companyWriteTool(
        'market_start_research',
        '启动市场研究。用户点名某国时，把该国两位代码写进 scope.countries，例如巴西写 ["BR"]；只有用户要求全球研究时才不限定国家或地区。可选年度贸易统计、联网研究、公开采购或已有档案。补查采购原文、岗位、邮箱或准入渠道时用 live，复查同产品同范围上次采购原文。这个工具只生成报告。',
        companyInput.extend({ scope: marketResearchScope.optional() }),
        async (input, ctx) => start(ctx, 'market_research', input, '已启动市场研究'),
      ),
      prepareApproval: async (ctx, raw) => {
        const companyId = await companyIdOf(ctx, raw);
        const [company, { progress }] = await Promise.all([
          ctx.repository.getCompany(ctx.principal, companyId),
          researchState(ctx.repository, ctx.principal, companyId),
        ]);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '找不到本方企业');
        const scope = alignMarketProduct(marketResearchScope.parse(obj(raw)['scope'] ?? {}), progress.products);
        if (!scope.product && progress.products.length > 1 && scope.sourceMode !== 'official')
          throw new AppError(409, 'MARKET_PRODUCT_REQUIRED', '请先选择本次要研究的产品或服务。可选项有 ' + progress.products.join('、'));
        const codes = normalizeMarketCountries(scope.countries, scope.countryCodes, scope.countryCode ? [scope.countryCode] : undefined);
        const markets = codes?.map((code) => directory.find((row) => row.code === code)?.name ?? code) ?? scope.regions;
        const label = scope.product || (scope.hsCode ? 'HS ' + scope.hsCode : '企业业务');
        const exploratory = scope.product && !progress.products.includes(scope.product);
        const signals = scope.requiredSignals?.length ? '核对' + scope.requiredSignals.join('、').slice(0, 220) + '。' : '';
        const segments = scope.buyerSegments?.length ? '限于' + scope.buyerSegments.join('、') + '。' : '';
        const purpose = scope.applications?.length ? '重点看' + scope.applications.join('、') + '。' : '';
        return {
          args: { companyId, scope },
          userSummary:
            '为「' +
            company.displayName +
            '」研究' +
            (markets?.join('、') || '全球市场') +
            '的「' +
            label +
            '」。' +
            purpose +
            segments +
            signals +
            (exploratory ? '产品或用途尚未核对，本次仅供探索。' : '') +
            (scope.recheckSourcesOnly ? '只复查已有网页和公共采购接口，不调用模型搜索。' : '调用模型研究，按 token 实际用量计费。') +
            '只生成报告，等你选择市场后再找买家。',
        };
      },
    },
    companyWriteTool(
      'discovery_start',
      '在用户已选定的目标市场内启动精准获客。按目标市场 id，或已确认的报告、产品与国家定位，禁止扩大范围。',
      companyInput.extend({
        mode: z.enum(['FOCUS', 'ICP', 'BROAD']).optional(),
        targetCount: z.number().int().min(1).max(100).optional(),
        sourceMode: z.enum(['archive', 'live', 'procurement']).optional(),
        criteria: z.record(z.string(), z.unknown()).optional(),
        marketAnalysisId: id.optional().describe('作为获客依据的市场研究版本 id'),
        reportId: id.optional().describe('市场研究版本 id（与 marketAnalysisId 同义）'),
        analysisId: id.optional().describe('市场研究版本 id 别名'),
        targetMarketId: id.optional().describe('已圈定且有效的目标市场 id'),
      }),
      async (input, ctx) => start(ctx, 'buyer_discovery', input, '精准获客工作流已启动'),
    ),

    {
      ...companyWriteTool(
        'prepare_market_buyers',
        '（传统市场报告路径，仅用于依赖旧市场研究报告的买家匹配）常规全行业找潜在需求客户请优先使用 global_market_portfolio_manage + frontier_explore_next，无需先跑旧市场研究报告。',
        companyInput.merge(buyerPreparationScope),
        async (input, ctx) => {
          const companyId = await companyIdOf(ctx, input);
          const legacyTargets = await ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'TARGET_MARKET');
          const hasLegacyTarget = legacyTargets.some(
            (t) =>
              t.data['state'] === 'ACTIVE' &&
              t.data['countryCode'] === input.countryCode &&
              (!input.product || normalizedFactText(String(t.data['product'])) === normalizedFactText(input.product)),
          );
          if (!hasLegacyTarget && !input.targetMarketId && !input.reportId) {
            const portfolio = await getGlobalMarketPortfolio(ctx.repository, ctx.principal, companyId).catch(() => null);
            const activeInPortfolio = (portfolio?.entries ?? []).some((e) => e.status === 'ACTIVE' && e.countryCode === input.countryCode);
            const excludedInPortfolio = (portfolio?.entries ?? []).some(
              (e) => e.status === 'EXCLUDED' && e.countryCode === input.countryCode,
            );
            if ((activeInPortfolio || portfolio?.rolloutMode === 'GLOBAL_AUTO') && !excludedInPortfolio) {
              // durable 勘探（frontier_explore_round）：替代原同步内联执行——BE-00 事故平面，
              // 取消后仍在跑、副作用静默落库。deferred 挂起后完成投影回灌结果。
              return start(
                ctx,
                FRONTIER_EXPLORE_WORKFLOW,
                {
                  countryCode: input.countryCode.toUpperCase(),
                  ...(input.product ? { productName: input.product } : {}),
                  sliceCount: 2,
                  companyId,
                },
                `已启动「${input.countryCode.toUpperCase()}」全球买家探索：后台持久化执行、进度可见、可随时取消，完成后如实汇报`,
              );
            }
          }
          return start(ctx, BUYER_MATCH_WORKFLOW, { ...input, resumeMatching: true }, '正在准备目标市场的候选买家');
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const companyId = await companyIdOf(ctx, raw);
        const input = buyerPreparationScope.parse(raw);
        const company = await ctx.repository.getCompany(ctx.principal, companyId);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '当前工作区未找到该企业');
        const targets = await ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'TARGET_MARKET');
        const choices = targets.filter(
          (t) =>
            t.data['state'] === 'ACTIVE' &&
            t.data['countryCode'] === input.countryCode &&
            (!input.product || normalizedFactText(String(t.data['product'])) === normalizedFactText(input.product)),
        );
        if (input.targetMarketId && !targets.some((t) => t.id === input.targetMarketId))
          throw new AppError(404, 'TARGET_MARKET_NOT_FOUND', '找不到目标市场。已知产品和国家时请省略编号，再按已选市场定位。');
        if (input.reportId && !(await ctx.repository.getMarketAnalysis(ctx.principal, companyId, input.reportId)))
          throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '找不到研究报告，请核对版本或按产品和国家定位。');
        const single = choices.length === 1 ? choices[0] : undefined;
        if (
          single &&
          ((input.targetMarketId && single.id !== input.targetMarketId) || (input.reportId && single.data['reportId'] !== input.reportId))
        ) {
          throw new AppError(409, 'TARGET_CHANGED', '编号与本次产品或国家不一致，请重新读取已选市场。');
        }
        if (single && !input.refreshResearch) {
          input.targetMarketId = single.id;
          input.reportId = String(single.data['reportId']);
          if (input.application || input.buyerType || input.buyerSegments?.length)
            await matchingTarget(ctx.repository, ctx.principal, companyId, {
              id: single.id,
              countries: [input.countryCode],
              product: input.product,
              applications: input.application ? [input.application] : [],
              buyerSegments: input.buyerType ? [input.buyerType] : input.buyerSegments,
            });
        }
        const label = input.product || single?.data['product'] || '已选产品';
        return {
          args: { ...input, companyId },
          userSummary:
            '为「' +
            company.displayName +
            '」在' +
            input.countryCode +
            '查找' +
            label +
            '相关买家，最多 ' +
            input.targetCount +
            ' 家。' +
            (single ? '沿用已选市场。' : '缺少已选市场时将保存待办。') +
            '本次不收录、不联系。',
        };
      },
    },
    companyWriteTool(
      'resume_market_buyers',
      '在用户确认后继续已保存的买家匹配。用 business_pending_list 返回的 recordKey 和 data.attemptId。',
      companyInput.merge(buyerMatchResumeInput),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const task = await resumeBuyerMatch(ctx.repository, ctx.principal, companyId, input);
        return start(ctx, BUYER_MATCH_WORKFLOW, { ...task.input, companyId }, '正在继续已保存的买家匹配', task.key);
      },
    ),
    companyWriteTool(
      'enrich_buyer',
      '补查指定获客批次中的一家企业，核对主体、采购场景和联系人出处，为此公司生成独立的新一批研究结果。只重读已有网页时传 recheckSourcesOnly。',
      companyInput.extend({
        jobId: z.string().uuid(),
        leadId: z.string().uuid(),
        recheckSourcesOnly: z.boolean().optional(),
      }),
      async (input, ctx) => start(ctx, 'buyer_enrichment', input, '正在核对该买家和公开联系证据'),
    ),
    companyWriteTool(
      'record_buyer_outcome',
      '按原获客批次记录人工确认的客户经营结果，包括不匹配、联系人有误、暂缓、合格或实际询盘。',
      companyInput.extend({
        jobId: z.string().uuid(),
        leadId: z.string().uuid(),
        outcome: buyerOutcome,
        note: z.string().trim().min(1).max(600).optional(),
        revisitOn: z.iso.date().optional(),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const job = await ctx.repository.getDiscoveryJob(ctx.principal, input.jobId);
        if (!job || job.companyId !== companyId) throw new AppError(404, 'DISCOVERY_NOT_FOUND', '获客批次不存在');
        const lead = (await ctx.repository.listDiscoveryLeads(ctx.principal, job.id)).find((item) => item.id === input.leadId);
        if (!lead) throw new AppError(404, 'LEAD_NOT_FOUND', '候选企业不存在');
        const record = await saveBuyerFeedback(ctx.repository, ctx.principal, job, lead, {
          outcome: input.outcome,
          note: input.note ?? null,
          state: ['NO_FIT', 'NOT_NOW'].includes(input.outcome) ? 'DEFERRED' : 'OPEN',
          reason: input.outcome === 'NO_FIT' ? '产品不匹配' : input.outcome === 'NOT_NOW' ? '时机未到' : null,
          revisitOn:
            input.outcome === 'NOT_NOW' ? (input.revisitOn ?? new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)) : null,
        });
        return { output: record.data, summary: '已记录客户结果，下次同范围获客会引用' };
      },
    ),
    companyWriteTool(
      'sync_company_inbox',
      '同步本企业邮箱，将已确认渠道的来信归入客户会话，为最多五个待回复会话准备草稿，同时读取到期跟进数。不会发送。',
      companyInput,
      async (input, ctx) => start(ctx, 'mailbox_triage', input, '正在同步企业邮箱并处理待回复来信'),
    ),
    companyWriteTool(
      'prepare_customer_rfq',
      '处理一位客户的最新询盘，一次确认后评估建商机条件并准备或复用待审回复，呈现缺失信息供用户核实。',
      companyInput.extend({ customerId: z.string().uuid() }),
      async (input, ctx) => start(ctx, 'prepare_rfq', input, '正在核对询盘条件并准备回复'),
    ),
    readTool(
      'trade_orders_list',
      '读取真实订单的出运、未收款和复购待办。可按客户或订单编号查找，也可只看已到期事项。',
      companyInput.extend({
        customerId: z.string().uuid().optional(),
        orderRef: z.string().trim().min(1).max(160).optional(),
        dueOnly: z.boolean().optional(),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const orders = (await listTradeOrders(ctx.repository, ctx.principal, companyId)).filter(
          (order) =>
            (!input.customerId || order.customerId === input.customerId) &&
            (!input.orderRef || normalizedFactText(order.orderRef).includes(normalizedFactText(input.orderRef))) &&
            (!input.dueOnly || order.due.length),
        );
        const due = orders.filter((order) => order.due.length);
        const block = tradeOrderStatusBlock([...due, ...orders.filter((order) => !order.due.length)]);
        return {
          output: { orders },
          summary: `共 ${orders.length} 笔订单，${due.length} 笔有到期待办`,
          ui: [block ?? emptyNotice('没有符合条件的订单', input.dueOnly ? '当前没有到期待办。' : '可按客户、订单编号调整查询。')],
        };
      },
    ),
    companyWriteTool(
      'trade_order_register',
      '根据正式不可变报价与用户确认的客户订单或合同依据登记成交。必须按付款条件锚定收款期限 paymentDueAt：含定金/预付条款时定金到账是排产前提，收款期限应为订单确认当日；尾款发货前付清类条款同样以先到期限为准——不锚定期限的订单不会进入收款待办跟踪，等同于放弃收款纪律。',
      companyInput.merge(tradeOrderInput),
      async ({ companyId, companyName, ...input }, ctx) => {
        const order = await createTradeOrder(ctx.repository, ctx.principal, await companyIdOf(ctx, { companyId, companyName }), input);
        // 收款期限缺失不得静默：待办聚合不跟踪无锚订单，收款纪律即失效——如实上浮提示补锚
        const anchorWarning = order.paymentDueAt
          ? ''
          : '；⚠️ 收款期限未锚定（paymentDueAt 空），本单不进入收款待办跟踪，请按付款条件用 trade_order_update 补锚';
        return { output: order, summary: `已登记订单 ${order.orderRef}${anchorWarning}`, ui: [tradeOrderStatusBlock([order])!] };
      },
    ),
    companyWriteTool(
      'trade_order_update',
      '调整订单期限日期（shipDueAt/paymentDueAt/repurchaseAt）或冲正退款。注意：收款到账登记请用专用工具 trade_order_record_payment，出运登记请用 trade_order_record_shipment——本工具的 RECORD 分支仅保留给冲正（REVERSAL）与复购登记，绝不许用 SCHEDULE 的 note 叙事代替款项入账。需人工确认。',
      companyInput.extend({ orderId: z.string().uuid() }).and(tradeOrderUpdate),
      async ({ companyId, companyName, orderId, ...input }, ctx) => {
        const order = await updateTradeOrder(
          ctx.repository,
          ctx.principal,
          await companyIdOf(ctx, { companyId, companyName }),
          orderId,
          input,
        );
        return { output: order, summary: `已更新订单 ${order.orderRef}`, ui: [tradeOrderStatusBlock([order])!] };
      },
    ),
    // 扁平收款/出运录入工具：判别联合 schema 的 RECORD 分支在实证中被模型持续绕开（选 SCHEDULE 叙事）——
    // 工具即指令面，把高频正确动作做成无分支的平坦形状，revision 由工具自读自算，不给错误留路径。
    companyWriteTool(
      'trade_order_record_payment',
      '登记订单收款到账（定金/尾款/全款）。金额、水单参考号、到账日期结构化入账，驱动收款核销与欠款计算——这是款项入账的唯一正确路径，绝不可用订单备注叙事代替。重复水单号自动幂等去重。',
      companyInput.extend({
        orderId: z.string().uuid().describe('订单 ID'),
        reference: z.string().trim().min(1).max(120).describe('水单/到账参考号'),
        occurredOn: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe('到账日期 YYYY-MM-DD'),
        amount: z
          .union([z.string(), z.number()])
          .transform((v) => String(v).trim())
          .describe('到账金额（订单币种）'),
        reason: z.string().trim().max(500).optional().describe('款项说明，如「30% 定金」「尾款发货前付清」'),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const orders = await listTradeOrders(ctx.repository, ctx.principal, companyId);
        const current = orders.find((order) => order.id === input.orderId);
        if (!current) throw new AppError(404, 'TRADE_ORDER_NOT_FOUND', '未找到可访问的订单');
        const order = await updateTradeOrder(
          ctx.repository,
          ctx.principal,
          companyId,
          input.orderId,
          tradeOrderUpdate.parse({
            revision: current.revision,
            action: 'RECORD',
            entry: {
              type: 'PAYMENT',
              reference: input.reference,
              occurredOn: input.occurredOn,
              amount: input.amount,
              ...(input.reason ? { reason: input.reason } : {}),
            },
          }),
        );
        return {
          output: order,
          summary: `订单 ${order.orderRef} 收款入账 ${order.currency} ${input.amount}（${input.reference}）`,
          ui: [tradeOrderStatusBlock([order])!],
        };
      },
    ),
    companyWriteTool(
      'trade_order_record_shipment',
      '登记订单出运（整批或分批）。发运日期、参考号、本批数量结构化入账，分批数量逐笔扣减——出运记录驱动履约进度与尾款催收锚点，绝不可用订单备注叙事代替。',
      companyInput.extend({
        orderId: z.string().uuid().describe('订单 ID'),
        reference: z.string().trim().min(1).max(120).describe('出运参考号（提单/运单号，暂未出号可填内部批号）'),
        occurredOn: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe('出运日期 YYYY-MM-DD'),
        final: z.boolean().describe('是否为最后一批（true=订单货物发运完毕）'),
        items: z
          .array(
            z.object({
              id: z.string().min(1).describe('订单货物行 id，如 item-1'),
              quantity: z
                .union([z.string(), z.number()])
                .transform((v) => String(v).trim())
                .describe('本批该货行发运数量'),
            }),
          )
          .min(1)
          .describe('本批发运的货物行与数量'),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const orders = await listTradeOrders(ctx.repository, ctx.principal, companyId);
        const current = orders.find((order) => order.id === input.orderId);
        if (!current) throw new AppError(404, 'TRADE_ORDER_NOT_FOUND', '未找到可访问的订单');
        const order = await updateTradeOrder(
          ctx.repository,
          ctx.principal,
          companyId,
          input.orderId,
          tradeOrderUpdate.parse({
            revision: current.revision,
            action: 'RECORD',
            entry: {
              type: 'SHIPMENT',
              reference: input.reference,
              occurredOn: input.occurredOn,
              final: input.final,
              items: input.items,
            },
          }),
        );
        return {
          output: order,
          summary: `订单 ${order.orderRef} 出运登记（${input.reference}${input.final ? '，尾批' : '，分批'}）`,
          ui: [tradeOrderStatusBlock([order])!],
        };
      },
    ),
    readTool(
      'trade_document_list',
      '查询指定正式报价版本下已生成的外贸单证（形式发票 PI、商业发票 INVOICE、装箱单 PACKING、销售合同 CONTRACT、正式报价单 QUOTATION）及 PDF 下载链接。',
      companyInput.extend({ quoteId: z.string().uuid().optional().describe('报价版本 ID；省略时自动读取最新一版正式报价') }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const versions = await ctx.repository.listQuoteVersions(ctx.principal.tenantId, companyId);
        const quote = input.quoteId ? versions.find((v) => v.id === input.quoteId) : versions[0];
        if (!quote) {
          return {
            output: { items: [] },
            summary: '当前企业还没有已保存的正式报价版本，无法查询配套外贸单证',
            ui: [emptyNotice('暂无正式报价与单证', '请先通过对话或报价页保存一版正式报价，再生成 PI / 发票 / 装箱单 PDF。')],
          };
        }
        const docs = await ctx.repository.listTradeDocuments(ctx.principal, companyId, quote.id);
        const typeZh: Record<string, string> = {
          QUOTATION: '正式报价单',
          PI: '形式发票 (PI)',
          INVOICE: '商业发票 (CI)',
          PACKING: '装箱单 (PL)',
          CONTRACT: '销售合同',
        };
        const items: Array<Record<string, unknown> & { id: string; createdAt: string; pdfUrl: string }> = docs.map((d) => ({
          ...(d as Record<string, unknown>),
          id: d.id,
          createdAt: d.createdAt,
          pdfUrl: `/api/v1/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(quote.id)}/documents/${encodeURIComponent(d.id)}/pdf`,
        }));
        return {
          output: { quoteId: quote.id, revision: quote.revision, items },
          summary: `报价 V${quote.revision} 下共有 ${items.length} 份外贸单证`,
          ui: items.length
            ? [
                uiBlock(
                  'DataTable',
                  {
                    title: `报价 V${quote.revision} 配套外贸单证（${items.length} 份）`,
                    columns: [
                      { key: 'type', title: '单证类型' },
                      { key: 'ref', title: '订单 / 出运号' },
                      { key: 'createdAt', title: '生成时间' },
                      { key: 'docId', title: '单证编号' },
                    ],
                    rows: items.map((d) => {
                      const docType = String(d['type'] ?? '');
                      return {
                        type: typeZh[docType] ?? docType,
                        ref:
                          [d['orderRef'], d['shipmentRef']]
                            .map((x) => String(x ?? '').trim())
                            .filter(Boolean)
                            .join(' · ') || '—',
                        createdAt: String(d.createdAt ?? '')
                          .slice(0, 16)
                          .replace('T', ' '),
                        docId: d.id.slice(0, 8),
                      };
                    }),
                  },
                  '展示该报价下已生成的外贸单证清单',
                ),
                uiBlock(
                  'MarkdownText',
                  {
                    content: items
                      .map((d) => {
                        const docType = String(d['type'] ?? '');
                        return `- [${typeZh[docType] ?? docType} · 下载 PDF](${d.pdfUrl})`;
                      })
                      .concat([
                        `- [打开报价与单证详情页](/quotation/${encodeURIComponent(quote.id)}?company=${encodeURIComponent(companyId)})`,
                      ])
                      .join('\n'),
                  },
                  '提供外贸单证 PDF 直链下载入口',
                ),
              ]
            : [emptyNotice('该报价尚未生成外贸单证', '可直接吩咐我：「基于这版报价帮我出一份形式发票 PI」。')],
        };
      },
    ),
    companyWriteTool(
      'company_bank_save',
      '登记企业收款银行账户（受益人/开户行/SWIFT/账号），一次登记后所有形式发票 PI、商业发票自动引用。收款账户是收款票据的生死字段，未登记前系统拒绝出具 PI/INVOICE。',
      companyInput.merge(companyBankSchema),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const bank = await saveCompanyBank(ctx.repository, ctx.principal, companyId, input);
        return {
          output: { bank },
          summary: `企业收款账户已登记：${bank.beneficiary}｜${bank.bankName}，后续 PI/INVOICE 将自动引用`,
          ui: [
            uiBlock(
              'KeyValueGrid',
              {
                title: '企业收款账户已登记',
                items: [
                  { label: '受益人', value: bank.beneficiary },
                  { label: '开户行', value: bank.bankName },
                  { label: 'SWIFT/BIC', value: bank.swift || '—' },
                  { label: '账号', value: bank.account },
                ],
              },
              '展示已登记的企业收款账户',
            ),
            uiBlock(
              'MarkdownText',
              { content: '**单证引用文本**\n\n' + renderBankText(bank).replace(/\n/g, '\n\n') },
              '展示单证上的银行信息文本',
            ),
          ],
        };
      },
    ),

    {
      ...companyWriteTool(
        'trade_document_create',
        '基于已保存的正式不可变报价版本，在对话中直接生成规范外贸单证（形式发票 PI、正式报价单 QUOTATION、商业发票 INVOICE、装箱单 PACKING、销售合同 CONTRACT）并返回可下载 PDF 链接。',
        companyInput
          .extend({
            quoteId: z.string().uuid().optional().describe('报价版本 ID；不填时默认取最新一版正式报价'),
          })
          .merge(tradeDocumentInputSchema),
        async ({ companyId: rawCid, companyName, quoteId, ...docBody }, ctx) => {
          const companyId = await companyIdOf(ctx, { companyId: rawCid, companyName });
          const versions = await ctx.repository.listQuoteVersions(ctx.principal.tenantId, companyId);
          const resolvedQuoteId = quoteId ?? versions[0]?.id;
          if (!resolvedQuoteId) {
            throw new AppError(409, 'QUOTE_REQUIRED', '当前还没有已保存的正式报价版本，请先生成并保存报价后再出单证');
          }
          const { document, quote } = await createTradeDocumentForQuote(ctx.repository, ctx.principal, companyId, resolvedQuoteId, docBody);
          const typeZh: Record<string, string> = {
            QUOTATION: '正式报价单',
            PI: '形式发票 (PI)',
            INVOICE: '商业发票 (CI)',
            PACKING: '装箱单 (PL)',
            CONTRACT: '销售合同',
          };
          const pdfUrl = `/api/v1/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(quote.id)}/documents/${encodeURIComponent(document.id)}/pdf`;
          const pageUrl = `/quotation/${encodeURIComponent(quote.id)}?company=${encodeURIComponent(companyId)}`;
          const docType = String(document['type'] ?? docBody.type ?? '');
          const label = typeZh[docType] ?? docType;
          const orderRefStr = String(document['orderRef'] ?? '').trim();
          const shipmentRefStr = String(document['shipmentRef'] ?? '').trim();
          const packagesStr = String(document['packages'] ?? '').trim();
          const grossKgStr = String(document['grossKg'] ?? '').trim();
          const netKgStr = String(document['netKg'] ?? '').trim();
          return {
            output: { document, quoteId: quote.id, revision: quote.revision, pdfUrl, pageUrl },
            summary: `已为报价 V${quote.revision} 生成${label}（编号 ${document.id.slice(0, 8)}），可直接下载 PDF`,
            ui: [
              uiBlock(
                'KeyValueGrid',
                {
                  title: `${label}已生成`,
                  items: [
                    { label: '关联报价', value: `V${quote.revision}（${quote.id.slice(0, 8)}）` },
                    { label: '单证类型', value: label },
                    { label: '订单号 / 出运号', value: [orderRefStr, shipmentRefStr].filter(Boolean).join(' · ') || '—' },
                    {
                      label: '包装与毛净重',
                      value:
                        [packagesStr, grossKgStr ? `毛重 ${grossKgStr}kg` : '', netKgStr ? `净重 ${netKgStr}kg` : '']
                          .filter(Boolean)
                          .join(' / ') || '按报价条款',
                    },
                  ],
                },
                '展示刚生成的外贸单证关键要素',
              ),
              uiBlock(
                'MarkdownText',
                {
                  content: `[下载 ${label} PDF 文件](${pdfUrl})　｜　[在报价与单证页查看全部详情](${pageUrl})`,
                },
                '提供单证 PDF 直接下载链接',
              ),
            ],
          };
        },
      ),
      // 单证校验拦截上浮——与报价预演同教义：PACKING 件数/唛头/毛净重、INVOICE 银行账户等
      // 确定性校验若在批准后执行时才爆，每次纠错白烧一次审批往返（装箱单三连拒实证）。
      // 准备段与执行共用同一 prepareTradeDocumentData——批准前呈现的就是执行时的校验结果。
      prepareApproval: async (ctx, raw) => {
        const companyId = await companyIdOf(ctx, raw);
        const company = await ctx.repository.getCompany(ctx.principal, companyId);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '当前工作区未找到该企业');
        const { companyName: _companyName, ...args } = obj(raw);
        const base = `操作企业为「${company.legalName}」`;
        const typeZh: Record<string, string> = {
          QUOTATION: '正式报价单',
          PI: '形式发票 (PI)',
          INVOICE: '商业发票 (CI)',
          PACKING: '装箱单 (PL)',
          CONTRACT: '销售合同',
        };
        const docType = String(obj(raw)['type'] ?? '');
        const label = typeZh[docType] ?? docType;
        try {
          const versions = await ctx.repository.listQuoteVersions(ctx.principal.tenantId, companyId);
          const rawQuoteId = obj(raw)['quoteId'];
          const resolvedQuoteId = typeof rawQuoteId === 'string' && rawQuoteId ? rawQuoteId : versions[0]?.id;
          if (!resolvedQuoteId) {
            return {
              args: { ...args, companyId },
              userSummary: `⚠️ 确定性拦截：当前还没有已保存的正式报价版本，批准后执行将被拒绝——请先生成并保存报价\n${base}`,
              description: base,
            };
          }
          const { companyId: _cid, companyName: _cn, quoteId: _q, ...docBody } = obj(raw);
          const { data, quote } = await prepareTradeDocumentData(ctx.repository, ctx.principal, companyId, resolvedQuoteId, docBody);
          const lines = [
            `生成${label}（关联报价 V${quote.revision}）：`,
            [data.orderRef ? `订单 ${data.orderRef}` : '', data.shipmentRef ? `出运 ${data.shipmentRef}` : '']
              .filter(Boolean)
              .join(' · ') || `类型 ${label}`,
          ];
          if (docType === 'PACKING')
            lines.push(
              `件数 ${data.packages ?? '—'} · 毛重 ${data.grossKg ?? '—'}kg · 净重 ${data.netKg ?? '—'}kg · 唛头 ${data.marks ?? '—'}`,
            );
          if (['PI', 'INVOICE'].includes(docType)) {
            const injected = !obj(raw)['bank'] && data.bank;
            lines.push(
              data.bank
                ? `收款账户：${injected ? '企业档案自动注入——' : ''}${String(data.bank).split('\n')[0]}${String(data.bank).split('\n')[3] ?? ''}`
                : '收款账户：—',
            );
          }
          return { args: { ...args, companyId }, userSummary: [...lines, base].join('\n'), description: base };
        } catch (error) {
          const message = error instanceof AppError ? error.message : error instanceof Error ? error.message : String(error);
          return {
            args: { ...args, companyId },
            userSummary: `⚠️ 本提交存在确定性拦截，批准后执行将被拒绝，请修正后重新提交：\n· ${message}\n${base}`,
            description: base,
          };
        }
      },
    },
    companyWriteTool(
      'send_reviewed_email',
      '使用已授权企业邮箱发送一份人工复核完成的邮件草稿。仅可传用户确认的草稿 ID，先展示对应草稿、渠道和正文。此动作会对外发送。',
      companyInput.extend({
        draftId: z.string().uuid(),
        kind: z.enum(['outreach', 'reply']),
        preview: emailPreviewSchema,
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        if (!ctx.sendReviewedEmail) throw new AppError(503, 'EMAIL_CONNECTOR_NOT_CONFIGURED', '企业邮箱发送暂不可用');
        const result = await ctx.sendReviewedEmail(ctx.principal, input.draftId, input.kind, companyId, input.preview);
        return {
          output: { draftId: result.draft.id, provider: result.provider, receipt: result.draft.externalReference },
          summary: '企业邮箱已返回发送回执',
        };
      },
      'external',
    ),

    companyWriteTool(
      'lead_import_to_workbench',
      '把指定获客批次的候选企业导入工作台。优先沿用候选卡片的 jobId。',
      companyInput.extend({ jobId: z.string().uuid().optional(), leadIds: z.array(id).min(1) }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const result = await collectScopedLeads(ctx.repository, ctx.principal, companyId, input.leadIds, input.jobId);
        if (result.customers.length) {
          const importedIds = result.customers.map((c) => c.id);
          scheduleBuyerBriefsAutoCompile(
            { repository: ctx.repository, ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}) },
            ctx.principal,
            companyId,
            importedIds,
          );
          if (ctx.autopilotDeps) {
            scheduleBuyerIntelligenceRefresh(
              {
                repository: ctx.repository,
                env: ctx.autopilotDeps.env,
                ...(ctx.autopilotDeps.fetchFn ? { fetchFn: ctx.autopilotDeps.fetchFn } : {}),
                ...(ctx.autopilotDeps.dnsResolver ? { dnsResolver: ctx.autopilotDeps.dnsResolver } : {}),
                ...(ctx.autopilotDeps.websiteReader ? { websiteReader: ctx.autopilotDeps.websiteReader } : {}),
                ...(ctx.autopilotDeps.contactExtractor ? { contactExtractor: ctx.autopilotDeps.contactExtractor } : {}),
                ...(ctx.autopilotDeps.enrichmentClient ? { enrichmentClient: ctx.autopilotDeps.enrichmentClient } : {}),
                ...(ctx.autopilotDeps.announce ? { announce: ctx.autopilotDeps.announce } : {}),
              },
              ctx.principal,
              companyId,
              importedIds,
            );
          }
        }
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'TOOL_LEAD_IMPORT',
          entityType: 'company',
          entityId: companyId,
          after: { leadIds: input.leadIds, createdCount: result.createdCount },
        });
        const rows = await buildCustomerQueueRows(ctx.repository, ctx.principal, companyId, result.customers);
        return {
          output: result,
          summary: `已导入 ${result.createdCount} 条新线索，${result.existingCount} 条已存在`,
          ui: [
            successNotice('线索导入完成', `已导入 ${result.createdCount} 条新线索，${result.existingCount} 条原本已在工作台。`),
            ...customerTableBlocks(rows, '导入后的客户'),
          ],
        };
      },
    ),

    companyWriteTool(
      'outreach_generate_draft',
      '先查 customer_get_detail。仅用于尚未产生往来记录的首次触达（客户已有往来会话时请直接改用 reply_generate_draft 并传 customerId 或 conversationId）。已有同渠道草稿直接展示，用户明确要求新版本时才传 regenerate。',
      companyInput.extend({
        customerId: id,
        channelId: id,
        product: z.string().trim().min(1).max(200).optional(),
        targetLanguage: z.string().optional(),
        regenerate: z.boolean().optional(),
      }),
      async ({ regenerate, ...input }, ctx) =>
        start(ctx, 'outreach_generate', { ...input, reuseCurrent: !regenerate }, '正在核对并准备首次联系草稿'),
    ),

    companyWriteTool(
      'outreach_batch_prepare',
      '批量准备首次触达草稿，最多 10 家。逐家保存进度和跳过原因，草稿等待人工复核。',
      companyInput.merge(outreachBatchInput),
      async (input, ctx) => {
        if (ctx.invocation) return start(ctx, OUTREACH_BATCH_WORKFLOW, input, '正在准备批量触达草稿');
        const companyId = await companyIdOf(ctx, input);
        const run = await ctx.workflowRunner.startWorkflow(
          OUTREACH_BATCH_WORKFLOW,
          { ...input, companyId, userId: ctx.principal.userId },
          {
            tenantId: ctx.principal.tenantId,
          },
        );
        const output = await waitForOutreachBatch(ctx.workflowRunner, run.runId);
        return { output, summary: '已生成 ' + output.summary.generated + ' 份待复核草稿', ui: outreachBatchBlocks(output) };
      },
    ),

    writeTool(
      'outreach_mark_copied',
      '把触达或回复草稿标记为已复制（两种草稿体系自动识别）。注意：用户已明示在站外发送时应直接用 draft_mark_executed 登记，无需先标记复制。',
      z.object({ draftId: id }),
      async (input, ctx) => {
        const outreach = await ctx.repository.getOutreachDraft(ctx.principal, input.draftId);
        if (outreach && !(ctx.companyId && ctx.companyId !== outreach.companyId)) {
          await assertCurrentClaimBasis(ctx.repository, ctx.principal, outreach.companyId, outreach.evidenceClaimIds ?? [], true);
          await assertContact(ctx.repository, ctx.principal, outreach, 'outreach');
          const draft = await ctx.repository.transitionOutreachDraft(ctx.principal, input.draftId, 'REVIEWED', 'COPIED', {});
          if (!draft) throw new AppError(409, 'INVALID_OUTREACH_STATE', '触达草稿必须先复核通过，才能标记为已复制');
          await ctx.repository.appendAudit(ctx.principal, {
            action: 'TOOL_OUTREACH_COPIED',
            entityType: 'outreach_draft',
            entityId: draft.id,
          });
          const customer = await ctx.repository.getCustomer(ctx.principal, draft.customerId);
          return {
            output: { draft },
            summary: '触达草稿已标记为已复制',
            ui: outreachDraftEditorBlocks(draft, customer?.legalName, '首次触达'),
          };
        }
        // 回复草稿体系：会话回复同样支持复制登记——两套体系在此汇合，不再以「草稿不存在」误导
        const reply = await ctx.repository.getReplyDraft(ctx.principal, input.draftId);
        if (reply && !(ctx.companyId && ctx.companyId !== reply.companyId)) {
          await assertCurrentClaimBasis(ctx.repository, ctx.principal, reply.companyId, reply.evidenceClaimIds ?? [], true);
          await assertContact(ctx.repository, ctx.principal, reply, 'reply');
          const draft = await ctx.repository.transitionReplyDraft(ctx.principal, input.draftId, 'REVIEWED', 'COPIED', {});
          if (!draft) throw new AppError(409, 'INVALID_DRAFT_TRANSITION', '回复草稿必须先复核通过，才能标记为已复制');
          await ctx.repository.appendAudit(ctx.principal, { action: 'TOOL_REPLY_COPIED', entityType: 'reply_draft', entityId: draft.id });
          const customer = await ctx.repository.getCustomer(ctx.principal, draft.customerId);
          return {
            output: { draft },
            summary: '回复草稿已标记为已复制',
            ui: [successNotice('回复草稿已复制', '正文已标记为已复制；用户在站外发送后，用 draft_mark_executed 登记执行。')],
          };
        }
        throw new AppError(404, 'DRAFT_NOT_FOUND', '草稿不存在');
      },
    ),

    companyWriteTool(
      'reply_generate_draft',
      '为已有往来的客户准备邮件草稿——回复来信或履约主动去信（催收尾款、发货通知、单证传递、变更沟通）皆用此工具落结构化待审草稿，严禁在聊天正文直接代写完整信件。主动去信必须传 purpose 写明去信目的与关键业务事实（金额、单号、日期逐字取自订单/收款记录，不得凭记忆编造）。优先复用适用的待审草稿；可传 conversationId 或直接传 customerId 自动定位会话；用户要求改写时传 regenerate。',
      companyInput.extend({
        conversationId: id.optional().describe('会话 ID；若未传则按 customerId 自动定位该客户会话'),
        customerId: id.optional().describe('客户 ID（当不知道 conversationId 时直接传 customerId 即可）'),
        channelId: id.optional(),
        product: z.string().trim().min(1).max(200).optional(),
        targetLanguage: z.string().min(2).max(60).optional(),
        regenerate: z.boolean().optional(),
        purpose: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .optional()
          .describe(
            '履约主动去信的目的与业务事实（中文），如「催收尾款：订单 SO-2026-011 尾款 41510.40 美元，PI 约定发货后 30 天付清，现已逾期」。回复来信时无需传。',
          ),
      }),
      async ({ regenerate, customerId, conversationId, ...input }, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        let resolvedConversationId = conversationId;
        if (!resolvedConversationId && customerId) {
          const conv = await ctx.repository.ensureConversation(ctx.principal, companyId, customerId);
          resolvedConversationId = conv.id;
        }
        if (!resolvedConversationId) {
          throw new AppError(422, 'CONVERSATION_REQUIRED', '请提供会话 ID（conversationId）或客户 ID（customerId）');
        }
        return start(
          ctx,
          'conversation_reply',
          { ...input, companyId, conversationId: resolvedConversationId, reuseCurrent: !regenerate },
          '正在准备当前会话的回复',
        );
      },
    ),
    companyWriteTool(
      'followup_refresh',
      '补齐当前会话状态需要的跟进计划，保留现有计划和截止时间。可指定一位客户。',
      companyInput.extend({
        customerId: z.string().uuid().optional(),
      }),
      async (input, ctx) => start(ctx, 'followup_refresh', { ...input, incremental: true }, '正在检查客户跟进计划'),
    ),
    companyWriteTool('opportunity_assess', '启动商机评估工作流。', companyInput.extend({ customerId: id }), async (input, ctx) =>
      start(ctx, 'opportunity_assess', { ...input, create: false }, '商机评估工作流已启动'),
    ),
    companyWriteTool(
      'opportunity_create',
      '创建商机（先经 AI 评估资格）。对齐旧 opportunities.js 创建契约：必须由人工确认真实需求与客户下一步意愿（两布尔只接受 true），并人工填写双方下一步安排与时间点。',
      companyInput.extend({
        customerId: id,
        demandConfirmed: z.literal(true).describe('人工确认客户存在真实需求；未确认不得创建商机'),
        customerWillingNextStep: z.literal(true).describe('人工确认客户愿意推进下一步；未确认不得创建商机'),
        customerNextStep: z.string().trim().min(3).max(800).describe('人工填写的客户下一步安排（必填）'),
        sellerNextStep: z.string().trim().min(3).max(800).describe('人工填写的我方下一步安排（必填）'),
        nextStepAt: z.string().datetime().describe('人工填写的下一步时间（ISO 时间，必填）'),
        title: z.string().trim().min(3).max(200).optional().describe('可选：人工指定商机标题，缺省采用评估建议标题'),
        demandSummary: z.string().trim().min(3).max(1500).optional().describe('可选：人工改写需求摘要，缺省采用评估摘要'),
      }),
      async (input, ctx) => start(ctx, 'opportunity_assess', { ...input, create: true }, '商机创建流程已启动'),
    ),
    companyWriteTool(
      'review_generate',
      '启动经营复盘工作流。',
      companyInput.extend({ periodStart: z.string().datetime().optional(), periodEnd: z.string().datetime().optional() }),
      async (input, ctx) => start(ctx, 'review_generate', input, '经营复盘工作流已启动'),
    ),
    companyWriteTool(
      'content_generate',
      '启动内容生成工作流。格式、平台、受众、目标语言与至少 1 个已授权素材均为必填（对齐旧内容工作室契约）。',
      companyInput.extend({
        format: z.enum(['VIDEO', 'IMAGE', 'ARTICLE']).describe('内容格式：VIDEO 视频脚本 / IMAGE 图片贴 / ARTICLE 文章'),
        platform: z
          .enum(['LINKEDIN', 'FACEBOOK', 'WEBSITE', 'EXHIBITION'])
          .describe('发布平台：LINKEDIN / FACEBOOK / WEBSITE / EXHIBITION'),
        audience: z.string().min(2).max(200).describe('目标读者画像，例如「海外输电项目采购与技术负责人」'),
        targetLanguage: z.string().min(2).max(60).describe('目标语言名称，例如 English、Spanish、Portuguese、German'),
        assetIds: z
          .array(z.string().uuid())
          .min(1)
          .max(12)
          .describe('至少 1 个、最多 12 个已确认版权且批准公开的内容素材 id；IMAGE 必须含图片，VIDEO 必须含图片或视频'),
        operatorBrief: z.string().max(2000).optional().describe('运营补充要求（可选），不得虚构事实'),
        relocalize: z
          .object({
            chineseTitle: z.string().min(1).max(180).describe('运营改写后的中文标题'),
            chineseBody: z.string().min(1).max(8000).describe('运营改写后的中文正文'),
          })
          .optional()
          .describe('可选：生成后立即按运营改写中文稿重做一次目标语言本地化'),
        payload: z.record(z.string(), z.unknown()).optional().describe('兼容字段：与顶层相同的业务参数包；顶层值优先'),
      }),
      async (input, ctx) => start(ctx, 'content_generate', input, '内容生成工作流已启动'),
    ),

    writeTool(
      'claim_decide',
      '复核画像事实主张（批准或驳回）。同一画像版本有多条事实待复核时，必须在一次调用中用 decisions 数组批量提交全部决议，严禁逐条串行调用——逐条决议会让用户面对连绵不绝的审批卡。',
      z
        .object({
          profileVersionId: id,
          claimId: id.optional().describe('单条模式：事实主张 id（与 decision 成对；批量模式改用 decisions）'),
          decision: z.enum(['approve', 'reject']).optional().describe('单条模式：批准或驳回'),
          decisions: z
            .array(
              z.object({
                claimId: id,
                decision: z.enum(['approve', 'reject']),
                reason: z.string().optional(),
              }),
            )
            .min(1)
            .max(50)
            .optional()
            .describe('批量模式：一次提交多条事实的决议，同一版本多条待复核时必须使用'),
          reason: z.string().optional(),
        })
        .refine((value) => (value.claimId && value.decision) || (value.decisions?.length ?? 0) > 0, {
          message: '须传 claimId+decision 单条，或 decisions 批量',
        }),
      async (input, ctx) => {
        if (!['OWNER', 'ADMIN', 'REVIEWER'].includes(ctx.principal.role)) throw new AppError(403, 'FORBIDDEN', '当前角色无权复核企业事实');
        const claims = await ctx.repository.listClaims(ctx.principal, input.profileVersionId);
        const batch =
          (input.decisions?.length ?? 0) > 0
            ? input.decisions!
            : [{ claimId: input.claimId!, decision: input.decision!, ...(input.reason !== undefined ? { reason: input.reason } : {}) }];
        const decidedClaims = [];
        for (const item of batch) {
          const claim = claims.find((entry) => entry.id === item.claimId);
          if (!claim) throw new AppError(404, 'CLAIM_NOT_FOUND', `事实主张不存在：${item.claimId}`);
          const decided = await ctx.repository.decideClaim(
            ctx.principal,
            item.claimId,
            item.decision === 'approve' ? 'APPROVED' : 'REJECTED',
            item.reason,
            ctx.companyId,
          );
          if (!decided) throw new AppError(404, 'CLAIM_NOT_FOUND', '事实主张不存在');
          await ctx.repository.appendAudit(ctx.principal, {
            action: item.decision === 'approve' ? 'CLAIM_APPROVED' : 'CLAIM_REJECTED',
            entityType: 'claim',
            entityId: item.claimId,
            after: { status: decided.status, reason: item.reason ?? null },
          });
          decidedClaims.push(decided);
        }
        const last = decidedClaims[decidedClaims.length - 1]!;
        await reconcileQuestions(ctx.repository, ctx.principal, last.companyId, ctx.workflowRunner);
        if (decidedClaims.some((entry) => entry.status === 'APPROVED')) {
          scheduleProductSpecsAutoCompile(
            { repository: ctx.repository, ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}) },
            ctx.principal,
            last.companyId,
          );
        }
        const updatedClaims = await ctx.repository.listClaims(ctx.principal, input.profileVersionId);
        const sources = await ctx.repository.listSources(ctx.principal, last.companyId);
        const block = await claimReviewListBlock(ctx.repository, ctx.principal, last.companyId, updatedClaims, sources);
        const approvedCount = decidedClaims.filter((entry) => entry.status === 'APPROVED').length;
        const rejectedCount = decidedClaims.length - approvedCount;
        const batchSummary =
          decidedClaims.length > 1
            ? `已批量复核 ${decidedClaims.length} 条事实主张（批准 ${approvedCount}、驳回 ${rejectedCount}）`
            : approvedCount === 1
              ? '事实主张已批准'
              : '事实主张已驳回';
        return {
          output: {
            claim: last,
            claims: decidedClaims,
            impact: await changedBusinessBasis(ctx.repository, ctx.principal, last),
          },
          summary: batchSummary,
          ui: [block ?? successNotice('企业信息复核完成', batchSummary)],
        };
      },
    ),

    writeTool(
      'customer_update_memory',
      '追加客户记忆。',
      z.object({
        customerId: id,
        key: z.string().min(1),
        text: z.string().min(1),
        kind: z.string().default('NOTE'),
        sourceMessageId: z.string().default('agent'),
        dueAt: z.string().nullable().optional(),
        expectedVersion: z.number().int().default(0),
      }),
      async (input, ctx) => {
        const owner = await ctx.repository.getCustomer(ctx.principal, input.customerId);
        if (!owner || (ctx.companyId && ctx.companyId !== owner.companyId)) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const entries = await ctx.repository.createCustomerMemory(
          ctx.principal,
          input.customerId,
          {
            key: input.key,
            sourceMessageId: input.sourceMessageId,
            kind: input.kind,
            text: input.text,
            author: ctx.principal.userId,
            ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
          },
          input.expectedVersion,
        );
        if (!entries) throw new AppError(409, 'MEMORY_VERSION_CONFLICT', '客户记忆已被其他人更新，请刷新后重试');
        const customer = await ctx.repository.getCustomer(ctx.principal, input.customerId);
        if (!customer || (ctx.companyId && ctx.companyId !== customer.companyId))
          throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        return {
          output: { entries },
          summary: '客户记忆已更新',
          ui: [await customerDetailWithQueue(ctx.repository, ctx.principal, customer)],
        };
      },
    ),

    {
      ...companyWriteTool(
        'quote_create_or_update',
        '在对话中直接创建正式不可变报价版本（服务端 BigInt 确定性重算，绝不由 AI 心算总价）。支持直接传结构化字段（customerId/customerName、term、currency、goods、marginPct、originCharges、freight、loadingPort、destinationPort 等，缺失单价/毛利/付款/交期自动从企业基础价目表匹配），也兼容原始 payload。',
        chatQuoteInputSchema,
        async (input, ctx) => {
          const companyId = await companyIdOf(ctx, input);
          const quoteBody = await buildChatQuoteBody(input, ctx, companyId);

          const rawKey = input.idempotencyKey?.trim();
          const resolvedKey =
            rawKey && /^[A-Za-z0-9_-]{16,128}$/.test(rawKey)
              ? rawKey
              : 'chatq_' +
                createHash('sha256')
                  .update(JSON.stringify([companyId, quoteBody]))
                  .digest('hex')
                  .slice(0, 32);

          let result;
          try {
            result = await createWorkspaceQuote(ctx.repository, ctx.principal, companyId, quoteBody, resolvedKey);
          } catch (err) {
            if (err instanceof AppError && err.code === 'QUOTE_INCOMPLETE' && Array.isArray(err.details)) {
              const detailText = (err.details as Array<{ message?: string }>)
                .map((d) => d.message)
                .filter(Boolean)
                .slice(0, 5)
                .join('；');
              throw new AppError(
                422,
                'QUOTE_INCOMPLETE',
                `按当前贸易条款生成正式报价还缺少以下真实成本项：${detailText}。请补充这些费用，或先改用 EXW 出厂价生成正式报价。`,
                err.details,
              );
            }
            throw err;
          }
          if (!result.replayed)
            await ctx.repository.appendAudit(ctx.principal, {
              action: 'QUOTE_VERSION_CREATED',
              entityType: 'quote_version',
              entityId: result.version.id,
            });
          const version = (result as unknown as { version: Parameters<typeof quoteVersionBlock>[0] }).version;
          const documents = await ctx.repository.listTradeDocuments(ctx.principal, companyId, version.id);
          return {
            output: result,
            summary: `正式报价 V${version.revision} 已由确定性报价引擎核算并保存，可立即生成 PI/报价单 PDF 或直接发给客户`,
            ui: quoteVersionBlock(version, documents),
          };
        },
      ),
      // 盲批根治：批准前用同一构建器+同一确定性引擎试算，把单价/合计/条款直接写进审批摘要——
      // 用户在拍板前看到的就是批准后生成的精确数字，不再是只读技术入参的橡皮图章。
      prepareApproval: async (ctx, raw) => {
        const companyId = await companyIdOf(ctx, raw);
        const company = await ctx.repository.getCompany(ctx.principal, companyId);
        if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '当前工作区未找到该企业');
        const { companyName: _companyName, ...args } = obj(raw);
        const base = `操作企业为「${company.legalName}」`;
        let userSummary: string | undefined;
        try {
          const quoteBody = await buildChatQuoteBody(raw as ChatQuoteInput, ctx, companyId);
          const service = createRepositoryQuotationService(ctx.repository);
          const evaluation = await service.calculate(ctx.principal, companyId, quoteBody);
          const fmt = (value: string | null | undefined) => {
            if (!value) return '—';
            const [intPart = '', decPart] = String(value).split('.');
            const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
            return decPart !== undefined ? `${grouped}.${decPart}` : grouped;
          };
          const cur = evaluation.currency ?? '';
          const rows = evaluation.items.map((item: tradeCore.QuoteItem) => {
            const unitPrice = item.unitPrice ?? item.goodsUnit ?? '—';
            return `· ${item.description}：${item.quantity} ${item.unit || '件'} × ${cur} ${fmt(unitPrice)} = ${cur} ${fmt(item.goodsAmount)}`;
          });
          const totalLine = `合计 ${cur} ${fmt(evaluation.computedTotal)}`;
          // 评估拦截项必须上浮——calculate 不抛错而是返回 issues，预演若只显示数字，
          // 地板价拦截等纪律就成了批准后才发现的盲区（与盲批同源缺陷）
          const issueLines =
            evaluation.ready === false && Array.isArray(evaluation.issues) && evaluation.issues.length
              ? [
                  `⚠️ 本试算存在 ${evaluation.issues.length} 项确定性拦截，批准后无法生成版本，请先修正：`,
                  ...evaluation.issues.slice(0, 5).map((issue: { message?: string }) => `· ${issue.message ?? ''}`),
                ]
              : [];
          const body = raw as ChatQuoteInput;
          const termsLine = [
            body.term && body.term !== 'SERVICE' ? `条款 ${body.term}${body.loadingPort ? ' ' + body.loadingPort : ''}` : '',
            body.payment ? `付款 ${body.payment}` : '',
            body.leadTime ? `交期 ${body.leadTime}` : '',
          ]
            .filter(Boolean)
            .join(' · ');
          // 能力缺口警示：报价规格引用的公差/粗糙度/形位参数若无已核准能力事实支撑，黄牌上浮——
          // 承诺级规格不能仅靠审批人自觉比对，缺口必须可见（显微镜实证：同心度/Ra 无核准事实即入报价）
          let capabilityWarning = '';
          try {
            const profile = await ctx.repository.getLatestProfile(ctx.principal, companyId);
            const scanText = [...(body.goods ?? []).map((g: { description: string }) => g.description), body.notes ?? ''].join('\n');
            if (scanText.trim()) {
              // 无画像=零核准事实——缺口更须亮牌而非跳过（实证案例正是能力事实全无核准记录）
              const approved = profile
                ? (await ctx.repository.listClaims(ctx.principal, profile.id))
                    .filter((claim) => claim.status === 'APPROVED')
                    .map((claim) => claim.claimText)
                : [];
              const gaps = findUnbackedCapabilities(scanText, approved);
              if (gaps.length)
                capabilityWarning = `⚠️ 能力缺口：规格引用 ${gaps.map((g) => g.label).join('、')}，但画像中无已核准的对应能力事实——请确认具备该能力再放行承诺`;
            }
          } catch {
            // 能力扫描失败不阻断报价主链
          }
          userSummary = [
            `正式报价试算（服务端确定性引擎预演，批准后将按此精确生成不可变版本）：`,
            ...rows,
            totalLine,
            termsLine,
            ...issueLines,
            capabilityWarning,
            base,
          ]
            .filter(Boolean)
            .join('\n');
        } catch (error) {
          // 入参不完整时让既有校验错误原样上浮——与执行路径同一文案，agent 可在烧掉一次审批往返前修正
          if (error instanceof AppError) throw error;
        }
        return { args: { ...args, companyId }, description: base, ...(userSummary ? { userSummary } : {}) };
      },
    },

    companyWriteTool(
      'quote_send_email',
      '将已保存的正式报价版本（默认自动渲染并附带正式报价单或形式发票 PI 的 PDF 附件）通过企业邮箱直接发送给关联买家，并自动写入会话记录与报价后跟进计划。属于对外发送动作，必须由用户审批确认。',
      companyInput
        .extend({
          quoteId: z.string().uuid().optional().describe('报价版本 ID；不填时默认发送最新一版正式报价'),
        })
        .merge(sendQuoteEmailInputSchema),
      async ({ companyId: rawCid, companyName, quoteId, ...sendBody }, ctx) => {
        const companyId = await companyIdOf(ctx, { companyId: rawCid, companyName });
        const versions = await ctx.repository.listQuoteVersions(ctx.principal.tenantId, companyId);
        const resolvedQuoteId = quoteId ?? versions[0]?.id;
        if (!resolvedQuoteId) {
          throw new AppError(409, 'QUOTE_REQUIRED', '当前还没有已保存的正式报价版本，请先生成报价再发送邮件');
        }
        const sent = await sendQuoteEmailWithPdf(
          {
            repository: ctx.repository,
            env: ctx.env,
            ...(ctx.autopilotDeps?.smtpTransport ? { smtpTransport: ctx.autopilotDeps.smtpTransport } : {}),
            ...(ctx.autopilotDeps?.sendZohoEmail ? { sendZohoEmail: ctx.autopilotDeps.sendZohoEmail } : {}),
          },
          ctx.principal,
          companyId,
          resolvedQuoteId,
          sendBody,
        );
        return {
          output: sent,
          summary: `已通过企业邮箱向 ${sent.customerName}（${sent.toEmail}）发送正式报价 V${sent.revision}${sent.attachedPdfFilename ? `，并附上 ${sent.attachedPdfFilename}` : ''}`,
          ui: [
            uiBlock(
              'KeyValueGrid',
              {
                title: '报价与单证 PDF 邮件已发出',
                items: [
                  { label: '收件买家', value: `${sent.customerName}（${sent.toEmail}）` },
                  { label: '报价版本', value: `V${sent.revision}` },
                  { label: '附带 PDF 单证', value: sent.attachedPdfFilename || '正文报价（未附 PDF）' },
                  { label: '发信通道', value: sent.transport === 'SMTP' ? '企业邮箱 (SMTP)' : 'Zoho 企业邮箱' },
                  { label: '后续跟进', value: sent.postQuoteSequence ? '已自动启动报价后跟进计划' : '已记入会话时间线' },
                ],
              },
              '展示报价邮件发送回执',
            ),
          ],
        };
      },
      'external',
    ),

    writeTool(
      'email_send',
      '发送对外邮件（外部副作用，必须审批）。已配置通用企业邮箱时直接真实发送并回写会话；未配置邮箱通道时记录审计并提示先绑定企业邮箱。',
      z.object({ to: z.string().email(), subject: z.string().min(1), body: z.string().min(1), customerId: z.string().uuid().optional() }),
      async (input, ctx) => {
        const companyId = ctx.companyId ?? (await ctx.repository.listCompanies(ctx.principal))[0]?.id;
        const smtp = companyId ? await loadStoredSmtpMailbox(ctx.repository, ctx.principal, companyId).catch(() => null) : null;
        if (companyId && smtp?.enabled && smtp.status !== 'DISABLED' && !smtp.circuitOpen) {
          const policy = await getAutopilotPolicy(ctx.repository, ctx.principal, companyId);
          const sent = await sendViaSmtpMailbox({
            repo: ctx.repository,
            env: ctx.env,
            principal: ctx.principal,
            companyId,
            to: input.to,
            subject: input.subject,
            body: input.body,
            dailySendCap: policy.dailySendCap,
            warmupEnabled: policy.warmupEnabled,
            warmupStartDate: policy.warmupStartDate,
            bounceThresholdPct: policy.bounceCircuitThresholdPct,
            transport: ctx.autopilotDeps?.smtpTransport ?? defaultSmtpTransport,
          });
          await ctx.repository.appendAudit(ctx.principal, {
            action: 'EMAIL_SENT',
            entityType: input.customerId ? 'customer' : 'email',
            entityId: input.customerId ?? null,
            after: { to: input.to, subject: input.subject, messageId: sent.messageId, status: 'SENT' },
          });
          return {
            output: { status: 'SENT', to: input.to, subject: input.subject, messageId: sent.messageId },
            summary: `邮件已通过企业邮箱（${sent.from}）成功发往 ${input.to}`,
            ui: [
              uiBlock(
                'Notice',
                { level: 'success', title: '邮件已通过企业邮箱发出', content: `收件人：${input.to}｜主题：${input.subject}` },
                '展示邮件真实发送成功回执',
              ),
            ],
          };
        }
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'EMAIL_SEND_REQUESTED',
          entityType: input.customerId ? 'customer' : 'email',
          entityId: input.customerId ?? null,
          after: { to: input.to, subject: input.subject, bodyPreview: input.body.slice(0, 200), status: 'INTEGRATION_PENDING' },
        });
        return {
          output: { status: 'INTEGRATION_PENDING', to: input.to, subject: input.subject },
          summary: '邮件发送请求已通过审批并记录；当前企业尚未绑定可用企业邮箱，请先在「设置 → 发信邮箱」完成配置',
          ui: [
            uiBlock(
              'Notice',
              {
                level: 'warning',
                title: '尚未绑定可用企业邮箱',
                content: '请先在「设置 → 发信邮箱」一键选择您的邮箱服务商并填入授权码，之后即可直接发信。',
              },
              '说明邮件发送状态',
            ),
          ],
        };
      },
      'external',
    ),

    // ---- 第二波核心修复：触达主链 / 商机 / 市场 ----

    writeTool(
      'customer_register_channel',
      '登记客户联系渠道（邮箱/LinkedIn/Facebook/WhatsApp/Website），必须确认归属。',
      z
        .object({
          customerId: id,
          type: z.enum(['EMAIL', 'LINKEDIN', 'FACEBOOK', 'WHATSAPP', 'WEBSITE']),
          address: z.string().trim().min(3).max(320),
          scope: z.enum(['COMPANY', 'CONTACT']).optional(),
          contactId: id.optional(),
          sourceUrl: z.string().url().optional(),
          note: z.string().max(500).optional(),
          confirmOwnership: z.literal(true),
        })
        .superRefine((value, issueCtx) => {
          const fail = (message: string): void => {
            issueCtx.addIssue({ code: 'custom', message });
          };
          if (value.type === 'EMAIL' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.address)) fail('请输入正确的邮箱地址');
          if (['LINKEDIN', 'FACEBOOK', 'WEBSITE'].includes(value.type) && !/^https?:\/\/.+/i.test(value.address))
            fail('请输入以 http 或 https 开头的链接');
          if (value.type === 'WHATSAPP' && !/^\+[1-9]\d{6,14}$/.test(value.address.replace(/[\s()-]/g, '')))
            fail('WhatsApp 请使用带国家码的号码，例如 +5511999999999');
          if (value.scope === 'CONTACT' && !value.contactId) fail('联系人渠道必须选择联系人');
        }),
      async (input, ctx) => {
        const customer = await ctx.repository.getCustomer(ctx.principal, input.customerId);
        if (!customer || (ctx.companyId && ctx.companyId !== customer.companyId))
          throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const contact = input.contactId ? customer.contacts.find((contact) => contact.id === input.contactId) : undefined;
        if (input.contactId && !contact) {
          throw new AppError(422, 'CONTACT_NOT_IN_CUSTOMER', '联系人不属于该客户');
        }
        if (input.scope === 'COMPANY' && contact) throw new AppError(422, 'CHANNEL_SCOPE_CONFLICT', '联系人渠道应归属所选联系人');
        const address = input.type === 'WHATSAPP' ? input.address.replace(/[\s()-]/g, '') : input.address;
        const channel = await ctx.repository.createCustomerChannel(ctx.principal, {
          companyId: customer.companyId,
          customerId: input.customerId,
          type: input.type,
          address,
          scope: contact ? 'CONTACT' : 'COMPANY',
          contactId: contact?.id ?? null,
          displayName: contact?.fullName || address,
          sourceUrl: input.sourceUrl ?? null,
          verificationStatus: 'OPERATOR_CONFIRMED',
        });
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'CUSTOMER_CHANNEL_REGISTERED',
          entityType: 'customer_channel',
          entityId: channel.id,
          after: { customerId: input.customerId, type: input.type, note: input.note ?? null },
        });
        return {
          output: { channel },
          summary: `已登记${input.type === 'EMAIL' ? '邮箱' : input.type}渠道`,
          ui: [
            successNotice('渠道已登记', '该渠道已由运营确认归属，可用于触达与回复。'),
            await customerDetailWithQueue(
              ctx.repository,
              ctx.principal,
              (await ctx.repository.getCustomer(ctx.principal, input.customerId))!,
            ),
          ],
        };
      },
    ),

    writeTool(
      'customer_update',
      '更新客户状态/负责人/下一步/标签。READY_FOR_OUTREACH 必须通过任务与确认渠道双门槛。',
      z.object({
        customerId: id,
        status: z.enum(['VERIFYING', 'READY_FOR_OUTREACH', 'ACTIVE', 'NURTURING', 'DISQUALIFIED']).optional(),
        ownerUserId: id.optional(),
        nextAction: z.string().max(500).optional(),
        nextActionAt: z.string().datetime().nullable().optional(),
        plannedAt: z.string().datetime().nullable().optional(),
        tags: z.array(z.string().max(40)).max(12).optional(),
      }),
      async (input, ctx) => {
        const customer = await ctx.repository.getCustomer(ctx.principal, input.customerId);
        if (!customer || (ctx.companyId && ctx.companyId !== customer.companyId))
          throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        if (input.status === 'READY_FOR_OUTREACH' || (input.status === 'ACTIVE' && customer.status !== 'ACTIVE')) {
          await assertOutreachReady(ctx.repository, ctx.principal, customer.id);
        }
        if (input.ownerUserId) {
          const members = await ctx.repository.listTenantMembers(ctx.principal);
          if (!members.some((member) => member.id === input.ownerUserId && member.status === 'ACTIVE')) {
            throw new AppError(422, 'OWNER_UNKNOWN', '负责人不在企业团队');
          }
        }
        const patch: Record<string, unknown> = {};
        if (input.status) patch['status'] = input.status;
        if (input.ownerUserId) patch['ownerUserId'] = input.ownerUserId;
        if (input.nextAction !== undefined) patch['nextAction'] = input.nextAction;
        const nextActionAt = input.nextActionAt !== undefined ? input.nextActionAt : input.plannedAt;
        if (nextActionAt !== undefined) patch['nextActionAt'] = nextActionAt;
        if (input.tags) patch['tags'] = input.tags;
        const updated = await ctx.repository.updateCustomer(ctx.principal, customer.id, patch as never);
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'CUSTOMER_UPDATED',
          entityType: 'customer',
          entityId: customer.id,
          before: { status: customer.status },
          after: patch,
        });
        return {
          output: { customer: updated },
          summary: '客户信息已更新',
          ui: [
            successNotice(
              '客户已更新',
              input.status === 'READY_FOR_OUTREACH' ? '客户和联系方式已核对，可以准备联系草稿。' : '客户信息已更新。',
            ),
            await customerDetailWithQueue(ctx.repository, ctx.principal, updated!),
          ],
        };
      },
    ),

    writeTool(
      'customer_task_decide',
      '处理客户核验任务（完成/取消）。渠道核验任务须先登记并确认真实渠道。',
      z.object({
        taskId: id,
        decision: z.enum(['DONE', 'CANCELLED']),
      }),
      async (input, ctx) => {
        const task = await ctx.repository.getCustomerTask(ctx.principal, input.taskId);
        if (!task || (ctx.companyId && ctx.companyId !== task.companyId)) throw new AppError(404, 'NOT_FOUND', '核验任务不存在');
        if (!['TODO', 'IN_PROGRESS'].includes(task.status)) throw new AppError(409, 'TASK_NOT_OPEN', '核验任务已处理');
        if (input.decision === 'DONE' && task.type === 'CHANNEL_VERIFY') {
          const channels = await ctx.repository.listCustomerChannels(ctx.principal, task.customerId);
          if (
            !channels.some(
              (channel) => channel.type !== 'WEBSITE' && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(channel.verificationStatus),
            )
          ) {
            throw new AppError(409, 'CONFIRMED_CHANNEL_REQUIRED', '请先登记并确认至少一个真实渠道，再完成渠道核验任务');
          }
        }
        const decided = await ctx.repository.decideCustomerTask(ctx.principal, input.taskId, input.decision);
        if (!decided) throw new AppError(409, 'TASK_NOT_OPEN', '核验任务不存在或已处理');
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'CUSTOMER_TASK_DECIDED',
          entityType: 'customer_task',
          entityId: input.taskId,
          after: { decision: input.decision },
        });
        const customer = await ctx.repository.getCustomer(ctx.principal, task.customerId);
        return {
          output: { task: decided },
          summary: input.decision === 'DONE' ? '核验任务已完成' : '核验任务已取消',
          ui: customer
            ? [
                successNotice('任务已处理', `「${task.title}」${input.decision === 'DONE' ? '已完成' : '已取消'}。`),
                await customerDetailWithQueue(ctx.repository, ctx.principal, customer),
              ]
            : [successNotice('任务已处理', '核验任务状态已更新。')],
        };
      },
    ),

    writeTool(
      'draft_mark_executed',
      '把已复制的触达/回复草稿标记为已在站外执行，并写入会话往来。',
      z.object({
        draftId: id,
        kind: z.enum(['outreach', 'reply']).optional(),
        externalReference: z.string().max(500).optional(),
        executionNote: z.string().max(2000).optional(),
      }),
      async (input, ctx) => {
        const output = await recordExternalDelivery(ctx.repository, ctx.principal, input, ctx.companyId);
        const { draft } = output;
        if ('conversationId' in draft)
          return {
            output,
            summary: '回复已写入会话并按最新状态安排跟进',
            ui: [successNotice('回复已执行', '回复内容已写入统一会话时间线。')],
          };
        const customer = await ctx.repository.getCustomer(ctx.principal, draft.customerId);
        return {
          output,
          summary: '触达已写入会话并按最新状态安排跟进',
          ui: outreachDraftEditorBlocks(draft, customer?.legalName, '首次触达'),
        };
      },
    ),

    writeTool(
      'conversation_import_messages',
      '人工确认后导入站外往来消息到统一会话（幂等去重）。',
      z.object({
        customerId: id,
        channelId: id,
        direction: z.enum(['INBOUND', 'OUTBOUND']),
        originalText: z.string().min(1).max(10000),
        chineseText: z.string().min(1).max(10000),
        externalReference: z.string().max(500).nullable().optional(),
        occurredAt: z.string().datetime().optional(),
      }),
      async (input, ctx) => {
        const customer = await ctx.repository.getCustomer(ctx.principal, input.customerId);
        if (!customer || (ctx.companyId && ctx.companyId !== customer.companyId))
          throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const channels = await ctx.repository.listCustomerChannels(ctx.principal, input.customerId);
        const channel = channels.find(
          (item) => item.id === input.channelId && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(item.verificationStatus),
        );
        if (!channel) throw new AppError(404, 'CHANNEL_NOT_FOUND', '联系渠道不存在');
        const conversation = await ctx.repository.ensureConversation(ctx.principal, customer.companyId, input.customerId);
        const existing = await ctx.repository.listConversationMessages(ctx.principal, conversation.id);
        if (input.externalReference && existing.some((item) => item.externalReference === input.externalReference)) {
          return {
            output: { duplicated: true, conversationId: conversation.id },
            summary: '相同外部引用的消息已存在，未重复导入',
            ui: [successNotice('消息已存在', '该消息此前已导入会话，本次未重复写入。')],
          };
        }
        const message = await ctx.repository.createConversationMessage(ctx.principal, {
          companyId: customer.companyId,
          conversationId: conversation.id,
          customerId: input.customerId,
          channelId: channel.id,
          channelType: channel.type,
          direction: input.direction,
          origin: 'MANUAL_IMPORT',
          originalText: input.originalText,
          chineseText: input.chineseText,
          externalReference: input.externalReference ?? null,
          occurredAt: input.occurredAt ?? new Date().toISOString(),
        } as never);
        if (input.direction === 'INBOUND' && customer.status !== 'DISQUALIFIED') {
          const autoNextAction = isAutoNextAction(customer.nextAction);
          await ctx.repository.updateCustomer(ctx.principal, input.customerId, {
            ...(customer.status === 'READY_FOR_OUTREACH' ? { status: 'ACTIVE' } : {}),
            ...(autoNextAction ? { nextAction: '核对客户回复并准备下一步动作' } : {}),
          } as never);
        }
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'CONVERSATION_MESSAGE_IMPORTED',
          entityType: 'conversation_message',
          entityId: message.id,
          after: { direction: input.direction, customerId: input.customerId },
        });
        return {
          output: { message, conversationId: conversation.id, duplicated: false },
          summary: '往来消息已导入统一会话',
          ui: [successNotice('消息已导入', `${input.direction === 'INBOUND' ? '客户来信' : '外发记录'}已写入统一会话时间线。`)],
        };
      },
    ),

    writeTool(
      'opportunity_update',
      '更新商机阶段/状态/字段，阶段必须逐步推进且满足门槛。',
      z.object({
        opportunityId: id,
        stage: z
          .enum(['NEED_DISCOVERY', 'NEED_CLARIFICATION', 'TECHNICAL_VALIDATION', 'SOLUTION_COORDINATION', 'MUTUAL_ACTION'])
          .optional(),
        status: z.enum(['ACTIVE', 'ON_HOLD', 'WON', 'LOST']).optional(),
        lostReason: z.string().max(500).optional(),
        demandSummary: z.string().max(2000).optional(),
        customerNextStep: z.string().max(800).optional(),
        sellerNextStep: z.string().max(800).optional(),
        nextStepAt: z.string().datetime().optional(),
        demandConfirmed: z.boolean().optional(),
        customerWillingNextStep: z.boolean().optional(),
        quantityOrTimelineConfirmed: z.boolean().optional(),
        technicalFitVerified: z.boolean().optional(),
        decisionChain: z.array(z.record(z.string(), z.unknown())).optional(),
        ownerUserId: id.optional(),
      }),
      async (input, ctx) => {
        const before = await ctx.repository.getOpportunity(ctx.principal, input.opportunityId);
        if (!before || (ctx.companyId && ctx.companyId !== before.companyId)) throw new AppError(404, 'NOT_FOUND', '商机不存在');
        const next = {
          stage: input.stage ?? before.stage,
          demandConfirmed: input.demandConfirmed ?? before.demandConfirmed,
          customerWillingNextStep: input.customerWillingNextStep ?? before.customerWillingNextStep,
          quantityOrTimelineConfirmed: input.quantityOrTimelineConfirmed ?? before.quantityOrTimelineConfirmed,
          technicalFitVerified: input.technicalFitVerified ?? before.technicalFitVerified,
          customerNextStep: input.customerNextStep ?? before.customerNextStep,
          sellerNextStep: input.sellerNextStep ?? before.sellerNextStep,
          decisionChain: (input.decisionChain ?? before.decisionChain) as Array<{ verified?: boolean }>,
        };
        assertOpportunityUpdateGates(
          {
            ...(input.stage ? { stage: input.stage } : {}),
            ...(input.status ? { status: input.status } : {}),
            lostReason: input.lostReason ?? null,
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
          if (input[key] !== undefined) patch[key] = input[key];
        }
        const updated = await ctx.repository.updateOpportunity(ctx.principal, input.opportunityId, patch as never);
        if (!updated) throw new AppError(404, 'NOT_FOUND', '商机不存在');
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'OPPORTUNITY_UPDATED',
          entityType: 'opportunity',
          entityId: input.opportunityId,
          before: { stage: before.stage, status: before.status },
          after: patch,
        });
        return {
          output: { opportunity: updated },
          summary: '商机已更新',
          ui: [
            opportunityChecklistBlock(updated),
            successNotice('商机已更新', input.status === 'WON' ? '商机已确认成交。' : '商机信息已更新。'),
          ],
        };
      },
    ),

    writeTool(
      'opportunity_task_create',
      '创建商机协同任务。',
      z.object({
        opportunityId: id,
        type: z.enum(['DECISION_CHAIN_ENRICH', 'TECHNICAL_REVIEW', 'COMMERCIAL_REVIEW', 'DOCUMENT_PREP', 'MEETING_PREP']),
        title: z.string().min(2).max(200),
        assigneeUserId: id.optional(),
        dueAt: z.string().datetime().optional(),
      }),
      async (input, ctx) => {
        const opportunity = await ctx.repository.getOpportunity(ctx.principal, input.opportunityId);
        if (!opportunity || (ctx.companyId && ctx.companyId !== opportunity.companyId)) throw new AppError(404, 'NOT_FOUND', '商机不存在');
        const task = await ctx.repository.createOpportunityTask(ctx.principal, {
          companyId: opportunity.companyId,
          opportunityId: input.opportunityId,
          customerId: opportunity.customerId,
          type: input.type,
          title: input.title,
          assigneeUserId: input.assigneeUserId ?? ctx.principal.userId,
          dueAt: input.dueAt ?? null,
        } as never);
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'OPPORTUNITY_TASK_CREATED',
          entityType: 'opportunity_task',
          entityId: task.id,
        });
        return { output: { task }, summary: '协同任务已创建', ui: [successNotice('任务已创建', `「${input.title}」已加入商机协同。`)] };
      },
    ),

    writeTool(
      'opportunity_task_decide',
      '处理商机协同任务（完成/取消）。',
      z.object({
        taskId: id,
        decision: z.enum(['DONE', 'CANCELLED']),
        result: z.string().max(1000).optional(),
      }),
      async (input, ctx) => {
        const decided = await ctx.repository.decideOpportunityTask(
          ctx.principal,
          input.taskId,
          input.decision,
          input.result ?? null,
          ctx.companyId,
        );
        if (!decided) throw new AppError(409, 'TASK_NOT_OPEN', '协同任务不存在或已处理');
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'OPPORTUNITY_TASK_DECIDED',
          entityType: 'opportunity_task',
          entityId: input.taskId,
          after: { decision: input.decision },
        });
        return {
          output: { task: decided },
          summary: input.decision === 'DONE' ? '协同任务已完成' : '协同任务已取消',
          ui: [successNotice('任务已处理', `「${decided.title}」${input.decision === 'DONE' ? '已完成' : '已取消'}。`)],
        };
      },
    ),

    writeTool(
      'review_action_decide',
      '处理复盘行动项（完成/取消）。',
      z.object({
        actionId: id,
        decision: z.enum(['APPLIED', 'REJECTED', 'DONE', 'CANCELLED']),
      }),
      async (input, ctx) => {
        const decision = input.decision === 'DONE' ? 'APPLIED' : input.decision === 'CANCELLED' ? 'REJECTED' : input.decision;
        const decided = await ctx.repository.decideReviewAction(ctx.principal, input.actionId, decision, ctx.companyId);
        if (!decided) throw new AppError(409, 'REVIEW_ACTION_NOT_OPEN', '行动项不存在或已处理');
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'REVIEW_ACTION_DECIDED',
          entityType: 'review_action',
          entityId: input.actionId,
          after: { decision: input.decision },
        });
        return {
          output: { action: decided },
          summary: decision === 'APPLIED' ? '行动项已应用' : '行动项已驳回',
          ui: [successNotice('行动项已处理', '复盘行动项状态已更新。')],
        };
      },
    ),

    readTool('buyer_review_list', '读取候选企业筛选状态（暂缓/开放）。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const records = await ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'BUYER_REVIEW');
      return {
        output: { records },
        summary: `共 ${records.length} 条候选筛选记录`,
        ui: records.length
          ? [
              uiBlock(
                'DataTable',
                {
                  title: '候选企业筛选',
                  columns: [
                    { key: 'key', title: '候选' },
                    { key: 'state', title: '状态' },
                    { key: 'reason', title: '原因' },
                  ],
                  rows: records.map((record) => ({
                    key: record.recordKey,
                    state: String((record.data as Record<string, unknown>)['state'] ?? ''),
                    reason: String((record.data as Record<string, unknown>)['reason'] ?? '—'),
                  })),
                },
                '展示候选筛选状态',
              ),
            ]
          : [emptyNotice('暂无筛选记录', '还没有候选企业被暂缓或恢复。')],
      };
    }),

    companyWriteTool(
      'buyer_review_upsert',
      '暂缓或恢复候选企业（线索筛选）。',
      companyInput.extend({
        jobId: z.string().uuid(),
        leadId: z.string().uuid(),
        state: z.enum(['DEFERRED', 'OPEN']),
        reason: z.enum(['产品不匹配', '主体待核实', '已有合作方', '时机未到']).optional(),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        if (input.state === 'DEFERRED' && !input.reason) throw new AppError(422, 'REASON_REQUIRED', '请选择暂缓原因');
        const job = await ctx.repository.getDiscoveryJob(ctx.principal, input.jobId);
        if (!job || job.companyId !== companyId) throw new AppError(404, 'DISCOVERY_NOT_FOUND', '获客批次不存在');
        const lead = (await ctx.repository.listDiscoveryLeads(ctx.principal, job.id)).find((item) => item.id === input.leadId);
        if (!lead) throw new AppError(404, 'LEAD_NOT_FOUND', '候选企业不在指定批次');
        const reason = input.state === 'DEFERRED' ? (input.reason ?? null) : null;
        const outcome = reason === '产品不匹配' ? 'NO_FIT' : reason === '时机未到' ? 'NOT_NOW' : null;
        const record = await saveBuyerFeedback(ctx.repository, ctx.principal, job, lead, {
          state: input.state,
          reason,
          outcome,
          revisitOn: outcome === 'NOT_NOW' ? new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10) : null,
        });
        return {
          output: { record },
          summary: input.state === 'DEFERRED' ? '候选企业已暂缓' : '候选企业已恢复筛选',
          ui: [
            successNotice(
              input.state === 'DEFERRED' ? '候选已暂缓' : '候选已恢复',
              input.state === 'DEFERRED' ? `暂缓原因：${input.reason}` : '该候选企业已恢复为开放状态。',
            ),
          ],
        };
      },
    ),

    companyWriteTool(
      'apply_buyer_strategy',
      '将用户确认的获客复盘行动落实为下次使用的产品及国家筛选规则。必须提供已采纳的获客或市场复盘行动 ID 和明确的优先或排除买方类型。',
      companyInput.merge(buyerStrategy).extend({
        reviewId: z.string().uuid(),
        actionId: z.string().uuid(),
      }),
      async ({ companyId: requestedId, companyName, reviewId, actionId, ...strategy }, ctx) => {
        const companyId = await companyIdOf(ctx, { companyId: requestedId, companyName });
        const action = (await ctx.repository.listReviewActions(ctx.principal, reviewId)).find(
          (row) => row.id === actionId && row.companyId === companyId,
        );
        if (!action) throw new AppError(404, 'REVIEW_ACTION_NOT_FOUND', '未找到该企业的复盘行动');
        if (action.status !== 'APPLIED' || !['ACQUISITION', 'MARKET'].includes(action.area))
          throw new AppError(409, 'BUYER_STRATEGY_REVIEW_REQUIRED', '请先采纳对应的获客或市场复盘行动');
        const prefer = strategy.preferBuyerTypes.map((type) => type.normalize('NFKC').toLowerCase());
        if (strategy.excludeBuyerTypes.some((type) => prefer.includes(type.normalize('NFKC').toLowerCase()))) {
          throw new AppError(422, 'BUYER_STRATEGY_CONFLICT', '同一买方类型不能同时设为优先与排除');
        }
        const record = await ctx.repository.updateWorkspaceRecord(
          ctx.principal,
          companyId,
          'BUYER_REVIEW',
          `strategy:${action.id}`,
          strategy,
        );
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'BUYER_STRATEGY_APPLIED',
          entityType: 'review_action',
          entityId: action.id,
          after: record.data,
        });
        return { output: { strategy: record.data }, summary: '获客策略已应用到后续同产品和市场的研究' };
      },
    ),

    readTool(
      'target_market_list',
      '读取目标市场清单（含状态）；可用 reportId/analysisId 只查看指定研究版本圈定的目标。',
      companyInput.extend({
        reportId: id.optional().describe('来源市场研究版本 id'),
        analysisId: id.optional().describe('来源市场研究版本 id 别名'),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const reference = reportReferenceOf(input);
        const [all, globalPortfolio] = await Promise.all([
          ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'TARGET_MARKET'),
          getGlobalMarketPortfolio(ctx.repository, ctx.principal, companyId).catch(() => null),
        ]);
        const records = reference ? all.filter((record) => record.data['reportId'] === reference) : all;
        const portfolioActive = (globalPortfolio?.entries ?? []).filter((e) => e.status === 'ACTIVE');
        const portfolioNote = globalPortfolio
          ? globalPortfolio.rolloutMode === 'GLOBAL_AUTO'
            ? `；全球目标市场组合已开启「全球自动滚动拓展」（主攻 ${portfolioActive.length} 国：${
                portfolioActive
                  .slice(0, 6)
                  .map((e) => `${e.countryNameZh}(${e.countryCode})`)
                  .join('、') || '全球待拓展'
              }），可直接用 frontier_explore_next 挖掘潜在客户，无需重跑旧市场报告`
            : portfolioActive.length > 0
              ? `；全球目标市场组合已选定 ${portfolioActive.length} 国（${portfolioActive
                  .slice(0, 6)
                  .map((e) => `${e.countryNameZh}(${e.countryCode})`)
                  .join('、')}），可直接用 frontier_explore_next 挖掘潜在客户`
              : ''
          : '';
        return {
          output: {
            records,
            ...(globalPortfolio
              ? {
                  globalPortfolio: {
                    rolloutMode: globalPortfolio.rolloutMode,
                    focusRegions: globalPortfolio.focusRegions,
                    activeCountries: portfolioActive.map((e) => ({
                      countryCode: e.countryCode,
                      countryNameZh: e.countryNameZh,
                      priority: e.priority,
                    })),
                    excludedCountries: globalPortfolio.entries.filter((e) => e.status === 'EXCLUDED').map((e) => e.countryCode),
                  },
                }
              : {}),
          },
          summary: `市场报告圈定目标 ${records.length} 个${portfolioNote}`,
          ui: [
            targetMarketManagementBlock(records) ??
              emptyNotice(
                portfolioActive.length > 0 || globalPortfolio?.rolloutMode === 'GLOBAL_AUTO' ? '全球目标市场已配置' : '暂无目标市场',
                portfolioActive.length > 0 || globalPortfolio?.rolloutMode === 'GLOBAL_AUTO'
                  ? `全球目标市场组合已生效${portfolioActive.length ? `（当前主攻：${portfolioActive.map((e) => e.countryNameZh).join('、')}）` : '（全球自动滚动拓展）'}，可直接启动 AI 探索找买家（自动避开已查过的方向）。`
                  : reference
                    ? '指定研究版本下还没有圈定目标市场。'
                    : '可在「全球市场」页自由选国，或在对话中直接告诉我你想开发的国家。',
              ),
          ],
        };
      },
    ),

    companyWriteTool(
      'target_market_select',
      '按指定市场研究版本圈定目标市场（旧系统语义：reportId + 国别；缺省 reportId 时才用最新版本）。',
      companyInput.extend({
        reportId: id.optional().describe('指定市场研究版本 id；缺省使用最新版本'),
        analysisId: id.optional().describe('市场研究版本 id 别名'),
        countryCode: z.string().length(2).optional().describe('单个目标国家/地区代码'),
        countryCodes: z.array(z.string().length(2)).min(1).max(30).optional().describe('目标国家/地区代码列表'),
        buyerSegments: buyerSegmentsSchema.optional().describe('本次确认的目标买家类型'),
        requiredSignals: requiredSignalsSchema.optional().describe('用户指定的公开采购信号'),
      }),
      async (input, ctx) => {
        const result = await selectTargetMarkets(ctx, input, true);
        const records = await ctx.repository.listWorkspaceRecords(ctx.principal, result.companyId, 'TARGET_MARKET');
        return {
          output: { report: result.report, records: result.records, record: result.records[0] ?? null },
          summary: `已按研究第 ${result.report.version} 版圈定 ${result.countryCodes.length} 个目标市场`,
          ui: [
            targetMarketManagementBlock(records) ?? successNotice('目标市场已确认', `已确认 ${result.countryCodes.length} 个目标市场。`),
          ],
        };
      },
    ),

    companyWriteTool(
      'target_market_set_status',
      '暂停/恢复已圈定目标市场；兼容按 reportId/analysisId + 国别圈定。',
      companyInput.extend({
        targetMarketId: id.optional().describe('已保存目标市场 id；传入时执行暂停/恢复'),
        reportId: id.optional().describe('市场研究版本 id；选择目标或防错校验用'),
        analysisId: id.optional().describe('市场研究版本 id 别名'),
        countryCode: z.string().length(2).optional(),
        countryCodes: z.array(z.string().length(2)).min(1).max(30).optional(),
        status: z
          .enum(['ACTIVE', 'PAUSED', 'FOCUS', 'WATCH', 'EXCLUDED'])
          .optional()
          .describe('ACTIVE/PAUSED 为旧系统状态；FOCUS/WATCH/EXCLUDED 仅兼容旧工具输入'),
        state: z.enum(['ACTIVE', 'PAUSED']).optional().describe('目标市场状态：ACTIVE 开发中 / PAUSED 已暂停'),
      }),
      async (input, ctx) => {
        if (input.targetMarketId) {
          const state = input.state ?? (input.status === 'ACTIVE' || input.status === 'PAUSED' ? input.status : undefined);
          if (!state) throw new AppError(422, 'TARGET_STATE_REQUIRED', '暂停或恢复目标市场必须传入 ACTIVE 或 PAUSED');
          const result = await setTargetMarketState(ctx, { ...input, targetMarketId: input.targetMarketId, state });
          const records = await ctx.repository.listWorkspaceRecords(ctx.principal, result.companyId, 'TARGET_MARKET');
          return {
            output: { record: result.record },
            summary: state === 'PAUSED' ? '目标市场已暂停' : '目标市场已恢复',
            ui: [
              targetMarketManagementBlock(records) ??
                successNotice('目标市场已更新', state === 'PAUSED' ? '该目标市场已暂停。' : '该目标市场已恢复开发。'),
            ],
          };
        }
        const result = await selectTargetMarkets(ctx, input, false);
        const records = await ctx.repository.listWorkspaceRecords(ctx.principal, result.companyId, 'TARGET_MARKET');
        return {
          output: { report: result.report, records: result.records, record: result.records[0] ?? null },
          summary: '目标市场已更新',
          ui: [
            targetMarketManagementBlock(records) ??
              successNotice('目标市场已更新', `已按研究第 ${result.report.version} 版更新 ${result.countryCodes.length} 个目标市场。`),
          ],
        };
      },
    ),

    readTool(
      'memory_suggest',
      '基于最近会话消息建议客户记忆条目（按 token 实际用量计费）。',
      z.object({ customerId: id }),
      async (input, ctx) => {
        const customer = await ctx.repository.getCustomer(ctx.principal, input.customerId);
        if (!customer || (ctx.companyId && ctx.companyId !== customer.companyId))
          throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
        const conversation = await ctx.repository.getCustomerConversation(ctx.principal, input.customerId);
        const messages = conversation ? (await ctx.repository.listConversationMessages(ctx.principal, conversation.id)).slice(-35) : [];
        if (!messages.length)
          return {
            output: { items: [] },
            summary: '暂无会话消息，无法建议记忆',
            ui: [emptyNotice('暂无会话消息', '先有客户往来消息后才能建议记忆。')],
          };
        let items: unknown[] = [];
        if (typeof ctx.modelGateway.suggestMemory === 'function') {
          const rawSuggestions = await ctx.modelGateway.suggestMemory({ customer, conversation, messages } as never);
          items = Array.isArray(rawSuggestions) ? rawSuggestions : arr(obj(rawSuggestions)['items']);
        } else {
          items = messages
            .slice(-2)
            .map((message) => ({ sourceMessageId: message.id, kind: '待确认', text: message.chineseText, quote: message.originalText }));
        }
        return {
          output: { items },
          summary: `建议了 ${items.length} 条记忆条目`,
          ui: items.length
            ? [
                uiBlock(
                  'DataTable',
                  {
                    title: '记忆建议',
                    columns: [
                      { key: 'kind', title: '类型' },
                      { key: 'text', title: '内容' },
                    ],
                    rows: items.map((item) => ({ kind: String(obj(item)['kind'] ?? ''), text: String(obj(item)['text'] ?? '') })),
                  },
                  '展示记忆建议',
                ),
              ]
            : [emptyNotice('暂无可建议的记忆', '近期会话没有可提取的记忆信号。')],
        };
      },
    ),

    readTool(
      'customer_import_preview',
      '预演批量导入自有客户名单：只校验不入库，不花钱也不需用户批准。每行必填名称和国家，负责人可省略。用户贴入名单后先调本工具把预演结果给用户看；用户确认后，再调 customer_import 正式入库。',
      companyInput.extend({ rows: customerImportSchema.shape.rows }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const items = await runCustomerImport(ctx.repository, ctx.principal, companyId, { ...input, preview: true });
        return {
          output: { items, preview: true },
          summary: `预演完成：${items.length} 行通过校验`,
          ui: [
            successNotice(
              '导入预演',
              `共 ${items.length} 行通过校验。用户确认无误后，调 customer_import 正式入库（届时系统会请用户一键批准）。`,
            ),
          ],
        };
      },
    ),

    companyWriteTool(
      'customer_import',
      '正式批量导入自有客户名单（真实写库，需用户批准）。每行只必填名称和国家，负责人可省略并自动使用当前操作者。正确流程：先用 customer_import_preview 免审批预演给用户看结果，用户确认后再调本工具并传 preview=false 一次入库——不要对预演本身申请批准。',
      companyInput.extend(customerImportSchema.shape),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const items = await runCustomerImport(ctx.repository, ctx.principal, companyId, input);
        const created = items.filter((item) => item.action === 'CREATE').length;
        return {
          output: { items, preview: input.preview },
          summary: input.preview ? `预览完成：${items.length} 行待确认` : `已导入 ${items.length} 行客户`,
          ui: [
            successNotice(
              input.preview ? '导入预览' : '导入完成',
              input.preview
                ? `共 ${items.length} 行通过校验，确认后再次提交并设 preview=false 落库。`
                : `共处理 ${items.length} 行（新建 ${created}）。`,
            ),
          ],
        };
      },
    ),

    companyWriteTool(
      'content_asset_register',
      '登记内容素材（必须先确认版权与可公开范围）。',
      companyInput.extend({
        kind: z.enum(['image', 'video', 'document']).optional(),
        type: z.enum(['IMAGE', 'VIDEO', 'DOCUMENT']).optional(),
        title: z.string().min(1).max(200),
        storageKey: z.string().min(1).max(500).optional(),
        url: z.string().url().optional(),
        rightsConfirmed: z.literal(true),
        publicApproved: z.literal(true),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const assetType = input.type ?? (input.kind === 'video' ? 'VIDEO' : input.kind === 'document' ? 'DOCUMENT' : 'IMAGE');
        const asset = await ctx.repository.createContentAsset(ctx.principal, {
          companyId,
          type: assetType,
          originalName: input.title,
          mimeType: assetType === 'VIDEO' ? 'video/mp4' : assetType === 'DOCUMENT' ? 'application/pdf' : 'image/jpeg',
          storageKey: input.storageKey ?? input.url ?? '',
          rightsConfirmed: true,
          publicApproved: true,
        } as never);
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'CONTENT_ASSET_REGISTERED',
          entityType: 'content_asset',
          entityId: asset.id,
        });
        return { output: { asset }, summary: '素材已登记', ui: [successNotice('素材已登记', `「${input.title}」可用于内容生成。`)] };
      },
    ),

    readTool('content_asset_list', '读取内容素材列表。', companyInput, async (input, ctx) => {
      const companyId = await companyIdOf(ctx, input);
      const assets = await ctx.repository.listContentAssets(ctx.principal, companyId);
      return {
        output: { assets },
        summary: `共 ${assets.length} 个素材`,
        ui: assets.length
          ? [
              uiBlock(
                'DataTable',
                {
                  title: '内容素材',
                  columns: [
                    { key: 'title', title: '素材' },
                    { key: 'type', title: '类型' },
                  ],
                  rows: assets.map((asset) => ({ title: asset.originalName, type: asset.type })),
                },
                '展示内容素材',
              ),
            ]
          : [emptyNotice('暂无素材', '先登记已授权素材，再生成内容。')],
      };
    }),

    companyWriteTool(
      'integration_register',
      '登记社媒/平台集成资产（管理员）。',
      companyInput.extend({
        provider: z.string().min(1).max(32),
        prepared: z.boolean(),
        accountId: z
          .string()
          .regex(/^[\w. -]*$/)
          .max(120)
          .optional(),
        resourceId: z.string().regex(/^\d*$/).max(60).optional(),
        pageUrl: z.string().url().optional(),
        coverage: z.array(z.string().length(2)).max(30).optional(),
      }),
      async (input, ctx) => {
        if (!['OWNER', 'ADMIN'].includes(ctx.principal.role)) throw new AppError(403, 'FORBIDDEN', '无权执行此操作');
        const companyId = await companyIdOf(ctx, input);
        const record = await ctx.repository.updateWorkspaceRecord(ctx.principal, companyId, 'INTEGRATION', input.provider, {
          prepared: input.prepared,
          accountId: input.accountId ?? '',
          resourceId: input.resourceId ?? '',
          pageUrl: input.pageUrl ?? '',
          coverage: input.coverage ?? [],
          updatedBy: ctx.principal.userId,
        } as never);
        // 审计 entity_id 用工作区记录真实 uuid；provider 是文本键（非 uuid），入 after 明细（同 BUYER_REVIEW_UPDATED 修复）。
        await ctx.repository.appendAudit(ctx.principal, {
          action: 'INTEGRATION_REGISTERED',
          entityType: 'workspace_record',
          entityId: record.id,
          after: { recordKey: input.provider, provider: input.provider, prepared: input.prepared },
        });
        return { output: { record }, summary: '集成资产已登记', ui: [successNotice('集成已登记', `${input.provider} 集成信息已保存。`)] };
      },
    ),

    readTool(
      'autopilot_get_status',
      '查看当前企业的全自动外贸托管状态、自治模式、今日批示包待拍板项、多步开发序列进度、邮箱与基础价目表就绪状态。',
      companyInput,
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const [dashboard, smtpMailbox, zohoMailbox, catalog, notif] = await Promise.all([
          getAutopilotDashboard(ctx.repository, ctx.principal, companyId),
          loadStoredSmtpMailbox(ctx.repository, ctx.principal, companyId),
          ctx.repository.getEmailConnection(ctx.principal, companyId),
          getPriceCatalog(ctx.repository, ctx.principal, companyId),
          getNotificationConfig(ctx.repository, ctx.principal, companyId),
        ]);
        const mailboxConfigured = Boolean((smtpMailbox && smtpMailbox.enabled) || zohoMailbox?.status === 'CONNECTED');
        const mailboxEmail = smtpMailbox?.enabled ? smtpMailbox.senderEmail : (zohoMailbox?.primarySender ?? null);
        const kindZh: Record<string, string> = {
          OUTREACH_FIRST: '首次开发信',
          SEQUENCE_FOLLOWUP: '自动跟进',
          ROUTINE_REPLY: '常规资料回复',
          RFQ_RESPONSE: '高意向询盘（需重点复核）',
        };
        const ui: UiBlock[] = [
          uiBlock(
            'MetricRow',
            {
              metrics: [
                {
                  label: '托管状态',
                  value: dashboard.policy.enabled ? AUTONOMY_LEVEL_ZH[resolveAutonomyLevel(dashboard.policy)] : '待开启',
                },
                { label: '今日发信', value: `${dashboard.sentToday}/${dashboard.effectiveDailyCap}` },
                { label: '待您拍板', value: `${dashboard.pendingApprovals.length} 项` },
                { label: '自动跟进中', value: `${dashboard.sequences.active} 家` },
                { label: '已录底价产品', value: `${catalog.length} 款` },
              ],
            },
            '展示外贸托管运行状态',
          ),
        ];
        if (dashboard.circuitOpen && dashboard.circuitReason) {
          ui.push(uiBlock('Notice', { level: 'error', title: '发信保护已暂停', content: dashboard.circuitReason }, '展示发信熔断提示'));
        }
        if (!mailboxConfigured) {
          ui.push(
            uiBlock(
              'Notice',
              {
                level: 'warning',
                title: '尚未绑定发信企业邮箱',
                content: '当前可以先演练生成开发信草稿；绑定企业邮箱（系统设置 → 发信邮箱）后，系统即可自动收发外贸邮件。',
              },
              '提示连接发信邮箱',
            ),
          );
        }
        if (dashboard.pendingApprovals.length > 0) {
          ui.push(
            uiBlock(
              'DataTable',
              {
                title: `今日待拍板清单（${dashboard.pendingApprovals.length} 项）`,
                columns: [
                  { key: 'customer', title: '买家企业' },
                  { key: 'kind', title: '类型' },
                  { key: 'email', title: '收件邮箱' },
                  { key: 'summary', title: '内容摘要与报价试算' },
                ],
                rows: dashboard.pendingApprovals.slice(0, 20).map((item) => ({
                  customer: item.customerName,
                  kind: `${kindZh[item.kind] ?? item.kind}${item.sequenceStep ? ` · 第${item.sequenceStep}封` : ''}`,
                  email: item.toEmail,
                  summary: item.prefillQuote
                    ? `${item.subject}｜自动试算 ${item.prefillQuote.term} ${item.prefillQuote.currency} ${item.prefillQuote.estimatedTotal ?? '待补全'}`
                    : `${item.subject}｜${item.chineseSummary}`,
                })),
              },
              '展示今日批示包清单',
            ),
          );
        }
        return {
          output: {
            ...dashboard,
            mailboxConfigured,
            mailboxEmail,
            priceCatalogCount: catalog.length,
            notificationEnabled: notif.enabled,
          },
          summary: `托管${dashboard.policy.enabled ? '运行中' : '未开启'}（${AUTONOMY_LEVEL_ZH[resolveAutonomyLevel(dashboard.policy)]}）· 今日已发 ${dashboard.sentToday}/${dashboard.effectiveDailyCap} 封 · 待拍板 ${dashboard.pendingApprovals.length} 项 · 邮箱${mailboxConfigured ? '已绑定' : '未绑定'}`,
          ui,
        };
      },
    ),

    {
      ...companyWriteTool(
        'autopilot_configure',
        '通过对话开启、暂停或调整外贸自动托管设置（稳健批示模式或全自动外发模式、每日发信上限、渐进预热、按买家工作时间发信等）。未传入的项保留原设置。',
        companyInput.extend({
          enabled: z.boolean().optional().describe('是否开启自动定时托管'),
          autonomyLevel: z
            .enum(['L0_ADVISORY', 'L1_DRAFT_REVIEW', 'L2_WHITELIST_AUTO', 'L3_FULL_AUTO'])
            .optional()
            .describe(
              '自治分级：L0_ADVISORY 仅建议不产出草稿；L1_DRAFT_REVIEW 草稿待人工批示（默认）；L2_WHITELIST_AUTO 白名单国家内自动发送；L3_FULL_AUTO 全自动（红线仍拦截，须单独授权）',
            ),
          authorizeFullAuto: z
            .boolean()
            .optional()
            .describe('仅当用户在同一条消息中明确说出授权/确认开启全自动时才传 true——L3 全自动启用须有授权时间戳审计'),
          whitelistSkus: z
            .array(z.string().trim().min(1).max(120))
            .max(200)
            .optional()
            .describe('仅对明确授权的完整产品名或型号自动发送。传空数组会清除产品限制。'),
          whitelistCountries: z
            .array(z.string().length(2))
            .max(100)
            .optional()
            .describe('L2 白名单国家（ISO 两字母码，如 ["DE","US"]）：名单内常规动作自动执行，越界转人工批示'),
          mode: z.enum(['SUPERVISED_BATCH', 'FULL_AUTOPILOT']).optional().describe('【已废弃，勿用】旧二级模式，请改用 autonomyLevel'),
          dailySendCap: z.number().int().min(1).max(300).optional().describe('每日最多发信封数（1–300）'),
          cycleIntervalMinutes: z.number().int().min(15).max(1440).optional().describe('自动巡检间隔（分钟）'),
          warmupEnabled: z.boolean().optional().describe('是否开启新邮箱 14 天渐进预热'),
          respectBuyerWorkHours: z.boolean().optional().describe('是否仅在买家当地工作日 9–17 点自动发信'),
          autoEnrichAndImport: z.boolean().optional().describe('是否自动补全买家邮箱并入库'),
          allowRoleEmailFallback: z
            .boolean()
            .optional()
            .describe('找不到个人邮箱时，是否允许向已核验的采购/商务角色邮箱（如 purchasing@）发送并礼貌请求转交'),
          autoFollowUpSequence: z.boolean().optional().describe('是否自动推进多步开发跟进'),
          autoFollowUpPostQuote: z.boolean().optional().describe('发出正式报价单后是否自动开启 D+3 / D+7 / D+14 报价跟进'),
          autoCaptureColdRfq: z.boolean().optional().describe('是否自动识别陌生买家主动来信询盘并建档预警'),
          autoHandleOooAndReferral: z.boolean().optional().describe('是否自动处理休假回复与转介新联系人'),
          autoReplyRoutineInquiry: z.boolean().optional().describe('全自动模式下是否直发常规资料回复（索要目录/规格书）'),
          minSendIntervalSec: z.number().int().min(0).max(900).optional().describe('同批次发信最小安全间隔（秒，防封号默认 90）'),
          dailyEnrichCap: z.number().int().min(0).max(200).optional().describe('每日商业找人额度上限'),
        }),
        async (input, ctx) => {
          if (!['OWNER', 'ADMIN'].includes(ctx.principal.role)) throw new AppError(403, 'FORBIDDEN', '仅企业负责人或管理员可修改托管配置');
          const companyId = await companyIdOf(ctx, input);
          const { companyId: _cid, companyName: _cname, ...patch } = input;
          const cleanedPatch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
          const autonomyReadiness = await evaluateFullAutoReadiness(ctx.repository, ctx.principal, companyId);
          const existing = await getAutopilotPolicy(ctx.repository, ctx.principal, companyId);
          const stopping = cleanedPatch.enabled === false;
          const targetLevel =
            cleanedPatch.autonomyLevel ??
            (cleanedPatch.mode === 'FULL_AUTOPILOT'
              ? 'L3_FULL_AUTO'
              : cleanedPatch.mode === 'SUPERVISED_BATCH'
                ? 'L1_DRAFT_REVIEW'
                : resolveAutonomyLevel(existing));
          const blockedFullAuto = !stopping && targetLevel === 'L3_FULL_AUTO' && !autonomyReadiness.eligibleForFullAuto;
          // Do not partially apply a rejected change and accidentally start the old mode.
          const policy = blockedFullAuto
            ? existing
            : await saveAutopilotPolicy(
                ctx.repository,
                ctx.principal,
                companyId,
                stopping && targetLevel === 'L3_FULL_AUTO' ? { enabled: false } : cleanedPatch,
              );
          let workflowRunId: string | null = null;
          if (!blockedFullAuto && policy.enabled && ctx.workflowRunner.persistent && policy.activation) {
            const started = await ctx.workflowRunner.startWorkflow(
              AUTOPILOT_WORKFLOW,
              { companyId, userId: ctx.principal.userId, activation: policy.activation, round: 0 },
              { tenantId: ctx.principal.tenantId, idempotencyKey: `autopilot:${companyId}:${policy.activation}` },
            );
            workflowRunId = started.runId;
          }
          const readiness = await checkAutopilotReadiness(ctx.repository, ctx.principal, companyId);
          const modeLabel = AUTONOMY_LEVEL_ZH[resolveAutonomyLevel(policy)];
          const ui: UiBlock[] = [
            uiBlock(
              'MetricRow',
              {
                metrics: [
                  { label: '托管状态', value: policy.enabled ? '已开启' : '已暂停' },
                  { label: '自治分级', value: AUTONOMY_LEVEL_ZH[resolveAutonomyLevel(policy)] },
                  { label: '全自动就绪', value: `${autonomyReadiness.score}%` },
                  { label: '每日上限', value: `${policy.dailySendCap} 封` },
                ],
              },
              '展示更新后的托管配置',
            ),
            blockedFullAuto
              ? uiBlock(
                  'Notice',
                  {
                    level: 'warning',
                    title: '全自动条件未满足，原设置未变',
                    content: `${autonomyReadiness.headline}（补齐并定调后随时可在顶部一键切换为全自动托管。）`,
                  },
                  '说明全自动拦截原因与半自动保底',
                )
              : successNotice(
                  policy.enabled ? '外贸自动托管已生效' : '外贸自动托管已暂停',
                  policy.enabled
                    ? resolveAutonomyLevel(policy) === 'L0_ADVISORY'
                      ? '只分析并汇报建议，不自动入池、生成草稿或补发。'
                      : '系统按「' + modeLabel + '」巡检，正式询盘、报价与重要客户需逐项确认。'
                    : '已停止后台定时自动巡检，随时可以通过对话或顶部开关重新开启。',
                ),
          ];
          if (policy.enabled && !blockedFullAuto && readiness.missingSteps.length > 0) {
            ui.push(
              uiBlock(
                'Notice',
                {
                  level: 'warning',
                  title: '还有几项前置准备待补齐',
                  content: readiness.missingSteps.map((s, i) => `${i + 1}. ${s}`).join('；'),
                },
                '提示托管前置就绪缺口',
              ),
            );
          }
          return {
            output: { policy, workflowRunId, readiness, autonomyReadiness, blockedFullAuto },
            summary: blockedFullAuto
              ? `全自动条件未满足，本次未变更设置。${autonomyReadiness.headline}`
              : policy.enabled
                ? readiness.missingSteps.length > 0
                  ? `已开启外贸自动托管（${modeLabel}，每日发信上限 ${policy.dailySendCap} 封），但尚有 ${readiness.missingSteps.length} 项前置准备待补齐：${readiness.missingSteps.join('；')}`
                  : `已开启外贸自动托管（${modeLabel}，每日发信上限 ${policy.dailySendCap} 封）`
                : '已暂停外贸自动托管巡检',
            ui,
          };
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const input = obj(raw);
        const companyId = await companyIdOf(ctx, input);
        const existing = await getAutopilotPolicy(ctx.repository, ctx.principal, companyId);
        const enabled = typeof input['enabled'] === 'boolean' ? input['enabled'] : existing.enabled;
        const cap = typeof input['dailySendCap'] === 'number' ? input['dailySendCap'] : existing.dailySendCap;
        const levelText =
          AUTONOMY_LEVEL_ZH[
            resolveAutonomyLevel({
              mode: undefined,
              autonomyLevel: (input['autonomyLevel'] as never) ?? existing.autonomyLevel ?? existing.mode,
            })
          ];
        const scope = Array.isArray(input.whitelistSkus)
          ? '，产品范围' + (input.whitelistSkus.length ? input.whitelistSkus.join('、') : '解除限制')
          : '';
        const userSummary =
          (enabled
            ? '开启外贸自动托管，' + levelText + '，每日发信上限 ' + cap + ' 封'
            : '暂停外贸自动托管定时巡检，保存级别' + levelText) + scope;
        return { args: { ...input, companyId }, userSummary };
      },
    },

    {
      ...companyWriteTool(
        'autopilot_decide_approvals',
        '在对话中一键放行或驳回今日批示包里的待发外贸邮件。默认只处理常规开发与跟进批次（L2_BATCH），询盘及待核实邮件（L3_REDLINE）只可明确指定单个 ID 放行。',
        companyInput.extend({
          decision: z.enum(['APPROVE', 'REJECT']).default('APPROVE'),
          scope: z.enum(['L2_BATCH', 'ALL']).default('L2_BATCH').describe('L2_BATCH 常规开发与跟进；ALL 仅驳回时包含需逐封审核的邮件'),
          ids: z.array(z.string().min(1)).max(100).optional().describe('可选：指定要处理的批示条目 ID 列表'),
          reason: z.string().trim().max(400).optional().describe('可选：审批备注或驳回原因'),
        }),
        async (input, ctx) => {
          if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) throw new AppError(403, 'FORBIDDEN', '无权处理批示包');
          const companyId = await companyIdOf(ctx, input);
          const dashboard = await getAutopilotDashboard(ctx.repository, ctx.principal, companyId);
          const targetIds =
            input.ids && input.ids.length > 0
              ? input.ids
              : dashboard.pendingApprovals
                  .filter((item) => (input.decision === 'REJECT' && input.scope === 'ALL') || item.riskTier === 'L2_BATCH')
                  .map((item) => item.id);
          if (targetIds.length === 0) {
            return {
              output: { processed: 0, executed: 0, approved: 0, rejected: 0, failed: [] },
              summary: '当前没有符合条件的待拍板邮件',
              ui: [emptyNotice('暂无待拍板邮件', '今日批示包目前为空；可以说“立即巡检”让系统检查新来信和待跟进客户。')],
            };
          }
          const deps: AutopilotDeps = ctx.autopilotDeps ?? {
            env: ctx.env,
            repository: ctx.repository,
            modelGateway: ctx.modelGateway,
          };
          const result = await decideAutopilotApprovals(deps, ctx.principal, companyId, {
            ids: targetIds,
            decision: input.decision,
            ...(input.reason ? { reason: input.reason } : {}),
          });
          const summaryText =
            input.decision === 'REJECT'
              ? `已驳回 ${result.rejected} 项待发邮件`
              : result.failed.length > 0
                ? `已发出 ${result.executed} 封，复核通过 ${result.approved} 项，${result.failed.length} 项未发出（${result.failed[0]!.customerName}：${result.failed[0]!.error}）`
                : result.executed > 0
                  ? `已批准并成功发出 ${result.executed} 封外贸邮件`
                  : `已批量复核通过 ${result.approved} 项邮件草稿（绑定企业邮箱后即可自动发出）`;
          return {
            output: result,
            summary: summaryText,
            ui: [
              uiBlock(
                'MetricRow',
                {
                  metrics: [
                    { label: '本次处理', value: `${result.processed} 项` },
                    { label: '已外发', value: `${result.executed} 封` },
                    { label: '已复核/留存', value: `${result.approved} 项` },
                    { label: '已驳回', value: `${result.rejected} 项` },
                  ],
                },
                '展示批示包处理结果',
              ),
              successNotice(input.decision === 'REJECT' ? '已批量驳回' : '批示放行已完成', summaryText),
            ],
          };
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const input = obj(raw);
        const companyId = await companyIdOf(ctx, input);
        const dashboard = await getAutopilotDashboard(ctx.repository, ctx.principal, companyId);
        const decision = input['decision'] === 'REJECT' ? 'REJECT' : 'APPROVE';
        const scope = input['scope'] === 'ALL' ? 'ALL' : 'L2_BATCH';
        const explicitIds = Array.isArray(input['ids']) ? input['ids'].filter((v: unknown): v is string => typeof v === 'string') : [];
        const targets = explicitIds.length
          ? dashboard.pendingApprovals.filter((i) => explicitIds.includes(i.id))
          : dashboard.pendingApprovals.filter((i) => (decision === 'REJECT' && scope === 'ALL') || i.riskTier === 'L2_BATCH');
        const names = targets
          .slice(0, 3)
          .map((t) => t.customerName)
          .join('、');
        const userSummary =
          targets.length === 0
            ? '检查并处理今日待拍板邮件（当前无待处理项）'
            : `${decision === 'REJECT' ? '驳回' : '批准并放行'} ${targets.length} 封待发外贸邮件（${names}${targets.length > 3 ? ' 等' : ''}）`;
        return { args: { ...input, companyId }, userSummary };
      },
    },

    {
      ...companyWriteTool(
        'profile_quick_confirm',
        '一键确认企业资料画像中所有带原文依据的待核对事实，同时可选授权公开英文检索词，让新手无需逐条点击几十项断言。',
        companyInput.extend({
          approveAllBacked: z
            .boolean()
            .optional()
            .describe('用户明确要求批量确认才传 true。仅核准有原文、未过期的非敏感项。指定 ID 时仅处理指定项。'),
          approveClaimIds: z.array(id).optional().describe('仅批准用户指定的事实 ID'),
          rejectClaimIds: z.array(id).optional().describe('可选：指定驳回的事实 ID'),
          publicSearchTerms: z
            .array(z.object({ claimId: id, term: z.string().trim().min(2).max(120) }))
            .max(30)
            .optional()
            .describe('可选：为已核准产品补充海外公开检索英文词'),
        }),
        async (input, ctx) => {
          if (!['OWNER', 'ADMIN', 'REVIEWER'].includes(ctx.principal.role))
            throw new AppError(403, 'FORBIDDEN', '仅负责人、管理员或复核员可确认企业档案');
          const companyId = await companyIdOf(ctx, input);
          const claims = await ctx.repository.listCompanyClaims(ctx.principal, companyId);
          const byId = new Map(claims.map((c) => [c.id, c]));
          const rejectSet = new Set(input.rejectClaimIds ?? []);
          const approveIds = new Set<string>(input.approveClaimIds ?? []);
          const collisions = [...approveIds].filter((id) => rejectSet.has(id));
          if (collisions.length)
            throw new AppError(409, 'CLAIM_CONFLICT', '同一条资料同时选中了确认和驳回，请重新核对。', { claimIds: collisions });
          const conflictIds = conflictingClaimIds(claims);
          if (input.approveAllBacked === true && !input.approveClaimIds?.length) {
            for (const cid of batchReviewIds(claims)) if (!rejectSet.has(cid)) approveIds.add(cid);
          }
          let approved = 0;
          let rejected = 0;
          let termsSaved = 0;
          for (const cid of approveIds) {
            if (rejectSet.has(cid)) continue;
            const claim = byId.get(cid);
            if (!claim || claim.status === 'APPROVED' || claim.status === 'SUPERSEDED') continue;
            await ctx.repository.decideClaim(ctx.principal, cid, 'APPROVED', '通过对话一键确认企业档案');
            approved++;
          }
          for (const cid of rejectSet) {
            const claim = byId.get(cid);
            if (!claim || claim.status === 'REJECTED' || claim.status === 'SUPERSEDED') continue;
            await ctx.repository.decideClaim(ctx.principal, cid, 'REJECTED', '通过对话驳回企业档案条目');
            rejected++;
          }
          const refreshed = await ctx.repository.listCompanyClaims(ctx.principal, companyId);
          const refreshedMap = new Map(refreshed.map((c) => [c.id, c]));
          for (const entry of input.publicSearchTerms ?? []) {
            const claim = refreshedMap.get(entry.claimId);
            if (!claim || claim.sensitive || claim.status !== 'APPROVED') continue;
            const key = factsFingerprint([claim]);
            await ctx.repository.updateWorkspaceRecord(ctx.principal, companyId, 'PROFILE_PUBLIC_SEARCH_TERM', key, {
              claimId: claim.id,
              product: claim.product ?? '',
              category: claim.category,
              text: entry.term,
              term: entry.term,
              authorizedBy: ctx.principal.userId,
              authorizedAt: new Date().toISOString(),
            });
            termsSaved++;
          }
          await reconcileQuestions(ctx.repository, ctx.principal, companyId, ctx.workflowRunner);
          const state = await researchState(ctx.repository, ctx.principal, companyId);
          const profileReady = state.progress.profileReady;
          if (profileReady) {
            scheduleProductSpecsAutoCompile(
              { repository: ctx.repository, ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}) },
              ctx.principal,
              companyId,
            );
          }
          const staleMarkets = state.progress.markets.filter((m) => !m.current).length;
          await ctx.repository.appendAudit(ctx.principal, {
            action: 'PROFILE_QUICK_CONFIRMED',
            entityType: 'company',
            entityId: companyId,
            after: { approved, rejected, termsSaved, profileReady },
          });
          const totalApproved = refreshed.filter((c) => c.status === 'APPROVED').length;
          const statusNotice: UiBlock = !profileReady
            ? uiBlock(
                'Notice',
                {
                  level: 'warning',
                  title: '企业画像尚缺产品或应用场景',
                  content:
                    totalApproved === 0
                      ? '当前尚未确认任何带原文依据的企业资料，请先上传产品目录/手册，或直接在对话里告诉我「我们主营什么产品、用在什么场景」。'
                      : '已确认部分信息，但还缺少「主营产品」与「产品用途/应用场景」的完整对应，请用一句话补充产品主要用在什么行业或场景，补齐后即可选定出口国家。',
                },
                '提示企业档案待补项',
              )
            : successNotice(
                '企业档案已确认就绪',
                `已确认 ${state.progress.products.join('、')} 的产品与用途，正在后台同步编译 AI 产品作业说明书。现在可以直接对我说「帮我推荐最适合卖去哪些国家」「把德国和沙特加入目标市场」或「开启外贸自动托管」。`,
              );
          return {
            output: {
              approved,
              rejected,
              termsSaved,
              totalApproved,
              needsReview: [...conflictIds],
              confirmed: refreshed
                .filter((c) => approveIds.has(c.id) && c.status === 'APPROVED')
                .map((c) => ({ id: c.id, text: c.claimText })),
              profileReady,
              readyProducts: state.progress.products,
              staleMarkets,
            },
            summary: !profileReady
              ? `本次确认 ${approved} 条事实（累计 ${totalApproved} 条），但企业画像尚未同时满足主营产品与应用场景，需补充后才可选国`
              : approved > 0 || termsSaved > 0
                ? `已一键确认 ${approved} 条企业资料事实（累计已确认 ${totalApproved} 条），企业档案已就绪，可直接开始选国找买家`
                : `企业资料目前已有 ${totalApproved} 条确认事实，企业档案已就绪，可直接开始选国找买家`,
            ui: [
              uiBlock(
                'MetricRow',
                {
                  metrics: [
                    { label: '本次确认', value: `${approved} 条` },
                    { label: '累计已确认', value: `${totalApproved} 条` },
                    { label: '档案状态', value: profileReady ? '已就绪' : '待补产品/用途' },
                  ],
                },
                '展示企业资料确认结果',
              ),
              statusNotice,
            ],
          };
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const input = obj(raw);
        const companyId = await companyIdOf(ctx, input);
        const claims = await ctx.repository.listCompanyClaims(ctx.principal, companyId);
        const backedPending = claims.filter((c) => ['DRAFT', 'PENDING'].includes(c.status) && c.evidenceExcerpt).length;
        return {
          args: { ...input, companyId },
          userSummary: `一键核准企业档案中有资料原文支持的 ${backedPending} 条待确认信息`,
        };
      },
    },

    readTool(
      'price_catalog_list',
      '查看当前企业的基础出厂价目与包装参数表（用于收到客户询盘时自动试算报价）。',
      companyInput,
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const items = await getPriceCatalog(ctx.repository, ctx.principal, companyId);
        return {
          output: { items },
          summary: items.length ? `已维护 ${items.length} 款产品的基础出厂底价` : '尚未录入产品基础出厂底价',
          ui: items.length
            ? [
                uiBlock(
                  'DataTable',
                  {
                    title: `企业基础出厂价目表（${items.length} 款）`,
                    columns: [
                      { key: 'product', title: '产品名称' },
                      { key: 'price', title: '单位成本（地板价）' },
                      { key: 'margin', title: '默认毛利' },
                      { key: 'moq', title: '起订量' },
                      { key: 'leadTime', title: '交期与装运港' },
                    ],
                    rows: items.map((item) => ({
                      product: item.productName,
                      price: `${item.currency} ${item.exwUnitPrice} / ${item.unit}${item.floorUnitPrice ? `（地板 ${item.floorUnitPrice}）` : ''}`,
                      margin: item.defaultMarginPct ? item.defaultMarginPct + '%' : '待补充',
                      moq: `${item.moq} ${item.unit}`,
                      leadTime: `${item.leadTime} · ${item.loadingPort}`,
                    })),
                  },
                  '展示基础出厂价目表',
                ),
              ]
            : [
                emptyNotice(
                  '尚未录入基础出厂价',
                  '你可以直接在对话里告诉我，例如：「帮我录入底价：U120B 玻璃绝缘子出厂价 12.5 美元，起订量 500 件，毛利 20%」。录入后收到询盘时会自动算好报价预览。',
                ),
              ],
        };
      },
    ),

    {
      ...companyWriteTool(
        'price_catalog_upsert',
        '通过对话录入或更新一款产品的单位成本、最低售价地板、毛利率、起订量和交期，存入企业基础价目表，供托管引擎收到询盘时自动精准试算报价。双轨定价纪律：exwUnitPrice 是不含利润的单位成本（毛利计算基准），floorUnitPrice 是含利最低售价地板——报价跌破地板将被确定性引擎硬拦截，地板是宁可不卖的纪律线，务必如实设立。',
        companyInput.extend({
          productName: z.string().trim().min(1).max(200).describe('产品名称或型号'),
          exwUnitPrice: z
            .union([z.string(), z.number()])
            .transform((v) => String(v).trim())
            .refine((v) => /^\d+(\.\d{1,6})?$/.test(v), '出厂单价须为正数')
            .describe('不含利润的单位成本（EXW 出厂口径，毛利计算基准）——不是含利售价'),
          floorUnitPrice: z
            .union([z.string(), z.number()])
            .transform((v) => String(v).trim())
            .refine((v) => /^\d+(\.\d{1,6})?$/.test(v), '最低售价须为正数')
            .optional()
            .describe('含利最低售价地板：低于此价宁可不卖。报价单价跌破地板将被硬拦截'),
          currency: z.enum(['USD', 'CNY', 'EUR', 'GBP', 'AUD', 'SGD', 'MYR', 'AED', 'JPY']).optional(),
          unit: z.string().trim().min(1).max(32).optional().describe('计量单位，如 pcs / set / ton'),
          defaultMarginPct: z
            .union([z.string(), z.number()])
            .transform((v) => String(v).trim())
            .optional()
            .describe('建议毛利率百分比，如 18'),
          moq: z.coerce.number().int().min(1).optional().describe('最小起订量'),
          hsCode: z.string().trim().max(32).optional(),
          leadTime: z.string().trim().max(120).optional(),
          loadingPort: z.string().trim().max(80).optional(),
          paymentTerms: z.string().trim().max(200).optional(),
          unitsPerPackage: z.coerce.number().int().min(1).optional().describe('每件包装内含产品数量，如 10'),
          packageGrossKg: z
            .union([z.string(), z.number()])
            .transform((v) => String(v).trim())
            .refine((v) => /^\d+(\.\d{1,4})?$/.test(v), '每件毛重须为非负数')
            .optional()
            .describe('每件包装毛重（kg）'),
          packageNetKg: z
            .union([z.string(), z.number()])
            .transform((v) => String(v).trim())
            .refine((v) => /^\d+(\.\d{1,4})?$/.test(v), '每件净重须为非负数')
            .optional()
            .describe('每件包装净重（kg）'),
          packageCbm: z
            .union([z.string(), z.number()])
            .transform((v) => String(v).trim())
            .refine((v) => /^\d+(\.\d{1,6})?$/.test(v), '每件体积须为非负数')
            .optional()
            .describe('每件包装体积（CBM）'),
        }),
        async (input, ctx) => {
          if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) throw new AppError(403, 'FORBIDDEN', '无权维护企业基础价目表');
          const companyId = await companyIdOf(ctx, input);
          const existing = await getPriceCatalog(ctx.repository, ctx.principal, companyId);
          const matchIndex = existing.findIndex((item) => item.productName.trim().toLowerCase() === input.productName.trim().toLowerCase());
          const prev = matchIndex >= 0 ? existing[matchIndex] : undefined;
          if (!prev && (!input.currency || !input.unit || !input.moq))
            throw new AppError(422, 'CATALOG_BASIS_REQUIRED', '请确认底价币种、计价单位和起订量，避免误用其他产品的价格。');
          // 地板低于成本=定价结构自相矛盾（含利红线穿透成本线），录入时即拒——
          // 宁可拦住录入也不让自相矛盾的价目表流进报价引擎
          if (input.floorUnitPrice !== undefined && Number(input.floorUnitPrice) < Number(input.exwUnitPrice))
            throw new AppError(
              422,
              'FLOOR_BELOW_COST',
              `最低售价地板 ${input.floorUnitPrice} 低于单位成本 ${input.exwUnitPrice}——地板是含利红线，必然高于成本，请核对两个数字`,
            );
          const userSuppliedPackaging =
            input.unitsPerPackage !== undefined ||
            input.packageGrossKg !== undefined ||
            input.packageNetKg !== undefined ||
            input.packageCbm !== undefined;
          const prevConfirmedPackaging = Boolean(
            prev && prev.packagingConfirmed !== false && prev.packageGrossKg?.trim() && prev.packageCbm?.trim(),
          );
          const packagingConfirmed = userSuppliedPackaging
            ? Boolean((input.packageGrossKg ?? prev?.packageGrossKg ?? '').trim() && (input.packageCbm ?? prev?.packageCbm ?? '').trim())
            : prevConfirmedPackaging;
          const candidate = priceCatalogItemSchema.parse({
            id: prev?.id ?? createHash('sha256').update(`${companyId}:${input.productName}`).digest('hex').slice(0, 12),
            productName: input.productName,
            hsCode: input.hsCode ?? prev?.hsCode ?? '',
            currency: input.currency ?? prev?.currency ?? 'USD',
            unit: input.unit ?? prev?.unit ?? 'pcs',
            exwUnitPrice: input.exwUnitPrice,
            floorUnitPrice: input.floorUnitPrice ?? prev?.floorUnitPrice ?? '',
            defaultMarginPct: input.defaultMarginPct ?? prev?.defaultMarginPct ?? '',
            moq: input.moq ?? prev?.moq ?? 1,
            leadTime: input.leadTime ?? prev?.leadTime ?? '',
            paymentTerms: input.paymentTerms ?? prev?.paymentTerms ?? '',
            unitsPerPackage: input.unitsPerPackage ?? (prevConfirmedPackaging ? prev?.unitsPerPackage : undefined) ?? 1,
            packageGrossKg: input.packageGrossKg ?? (prevConfirmedPackaging ? prev?.packageGrossKg : undefined) ?? '',
            packageNetKg: input.packageNetKg ?? (prevConfirmedPackaging ? prev?.packageNetKg : undefined) ?? '',
            packageCbm: input.packageCbm ?? (prevConfirmedPackaging ? prev?.packageCbm : undefined) ?? '',
            packagingConfirmed,
            loadingPort: input.loadingPort ?? prev?.loadingPort ?? '',
            attachmentSourceIds: prev?.attachmentSourceIds ?? [],
          });
          const next = matchIndex >= 0 ? existing.map((item, idx) => (idx === matchIndex ? candidate : item)) : [...existing, candidate];
          const saved = await savePriceCatalog(ctx.repository, ctx.principal, companyId, next);
          const packHint = candidate.packagingConfirmed
            ? `箱规：${candidate.unitsPerPackage} ${candidate.unit}/件，毛重 ${candidate.packageGrossKg}kg，体积 ${candidate.packageCbm}m³`
            : '包装毛重与体积待补充（不影响 EXW/FOB 算价，测算海运/空运费前补一句单件毛重和体积即可）';
          return {
            output: { item: candidate, items: saved },
            summary: `已保存「${candidate.productName}」单位成本 ${candidate.currency} ${candidate.exwUnitPrice}/${candidate.unit}${candidate.floorUnitPrice ? `，最低售价地板 ${candidate.currency} ${candidate.floorUnitPrice}` : '，⚠️ 未设最低售价地板'}（毛利 ${candidate.defaultMarginPct ? candidate.defaultMarginPct + '%' : '待补充'}，起订量 ${candidate.moq}；${packHint}）`,
            ui: [
              uiBlock(
                'DataTable',
                {
                  title: `企业基础出厂价目表（${saved.length} 款）`,
                  columns: [
                    { key: 'product', title: '产品名称' },
                    { key: 'price', title: '单位成本（地板价）' },
                    { key: 'margin', title: '默认毛利' },
                    { key: 'moq', title: '起订量' },
                    { key: 'pack', title: '包装与交期' },
                  ],
                  rows: saved.map((item) => ({
                    product: item.productName,
                    price: `${item.currency} ${item.exwUnitPrice} / ${item.unit}${item.floorUnitPrice ? `（地板 ${item.floorUnitPrice}）` : ''}`,
                    margin: item.defaultMarginPct ? item.defaultMarginPct + '%' : '待补充',
                    moq: `${item.moq} ${item.unit}`,
                    pack: `${item.leadTime} · ${item.packageGrossKg && item.packageCbm ? `${item.packageGrossKg}kg/${item.packageCbm}m³` : '箱规待补'}`,
                  })),
                },
                '展示保存后的基础价目表',
              ),
              successNotice(
                '产品底价已入库',
                `「${candidate.productName}」已保存。${packHint}。后续收到客户询盘时，系统会自动调用精准算价引擎生成预填报价供您核准。`,
              ),
            ],
          };
        },
      ),
      prepareApproval: async (ctx, raw) => {
        const input = obj(raw);
        const companyId = await companyIdOf(ctx, input);
        const productName = typeof input['productName'] === 'string' ? input['productName'] : '产品';
        const price = input['exwUnitPrice'] !== undefined ? String(input['exwUnitPrice']) : '';
        const currency = typeof input['currency'] === 'string' ? input['currency'] : 'USD';
        const unit = typeof input['unit'] === 'string' ? input['unit'] : 'pcs';
        const moq = input['moq'] !== undefined ? Number(input['moq']) : 100;
        const margin = input['defaultMarginPct'] !== undefined ? String(input['defaultMarginPct']) : '18';
        return {
          args: { ...input, companyId },
          userSummary: `保存「${productName}」出厂底价：${currency} ${price}/${unit}，建议毛利 ${margin}%，起订量 ${moq} ${unit}`,
        };
      },
    },

    companyWriteTool(
      'autopilot_run_cycle',
      '立即执行一轮外贸托管巡检（同步来信与意图分诊、补全入池高优买家、推进多步开发序列并汇总批示包）。后台持久化执行：进度可见、可取消，完成后如实汇报结果。',
      companyInput,
      async (input, ctx) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) throw new AppError(403, 'FORBIDDEN', '无权执行托管巡检');
        // durable 单轮巡检（autopilot_cycle_once）：替代原同步内联执行——原路径无任务身份、
        // 无法取消、取消后副作用静默落库（BE-00 事故）。deferred 挂起后由完成投影回灌结果。
        return start(ctx, AUTOPILOT_ONCE_WORKFLOW, input, '本轮托管巡检已在后台启动，进度可见、可随时取消，完成后将如实汇报');
      },
    ),

    /* ---------- 企业外贸能力诊断评估（四川贸产融合政企定制版 · 六力模型） ---------- */

    readTool(
      'trade_assessment_get',
      '仅用于查看企业已生成的最新《外贸能力诊断报告》及历史版本。若用户要求「做一次评估 / 开始评估 / 重算评估」，请直接调用 trade_assessment_run，切勿同时并发调用本工具。',
      companyInput,
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const state = await getTradeAssessmentState(ctx.repository, ctx.principal, companyId);
        if (!state.latest) {
          return {
            output: state,
            summary: '当前尚未生成过外贸能力诊断报告，可直接调用 trade_assessment_run 立即基于企业资料库与画像生成初版报告。',
            ui: [
              uiBlock(
                'Notice',
                {
                  level: 'info',
                  title: '尚未生成企业外贸能力诊断报告',
                  content:
                    '对我说「帮我做一次外贸能力评估」，我将结合您的全部企业资料库与企业画像，按四川六力模型出具《一企一档》诊断报告。',
                },
                '提示尚未执行外贸能力评估',
              ),
            ],
          };
        }
        return {
          output: state,
          summary: `最新外贸能力评估 V${state.latest.version}：${state.latest.totalScore} 分（${state.latest.gradeLabel} · ${state.latest.cultivationTierLabel}），核心堵点：${state.latest.bottlenecks.map((b) => `${b.code} ${b.label.split('（')[0]}`).join('、')}`,
          ui: tradeAssessmentUiBlocks(state.latest, companyId, ctx.threadId),
        };
      },
    ),

    {
      name: 'trade_assessment_run',
      description:
        '当用户要求评估企业外贸能力、判断能不能做外贸或重算诊断时直接调用本工具（无需先调用或并发调用 trade_assessment_get）。结合企业全部资料库、企业画像、市场报告、价目表与可选补充快答，按四川经信/商务「六力模型」（6大维度24项指标）执行评估并生成新版本《一企一档》报告。',
      inputSchema: companyInput.extend({
        industry: z.enum(SICHUAN_INDUSTRY_CODES).optional().describe('可选：显式指定四川六大优势产业代码'),
        supplement: tradeAssessmentSupplementSchema.optional().describe('可选：用户在对话中一并补充的组织/财务/实绩/认证快答信息'),
      }),
      riskLevel: 'write',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可执行外贸能力评估');
        }
        const input = rawInput as {
          companyId?: string;
          companyName?: string;
          industry?: (typeof SICHUAN_INDUSTRY_CODES)[number];
          supplement?: z.infer<typeof tradeAssessmentSupplementSchema>;
        };
        const companyId = await companyIdOf(ctx, input);
        const res = await runTradeCapabilityAssessment(
          { env: ctx.env, repository: ctx.repository, ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}) },
          ctx.principal,
          companyId,
          {
            ...(input.industry ? { industry: input.industry } : {}),
            ...(input.supplement ? { supplement: input.supplement } : {}),
          },
        );
        const a = res.assessment;
        return {
          output: res,
          summary: `已完成外贸能力评估 V${a.version}（${a.mode === 'COMPLETE_WITH_SUPPLEMENT' ? '完整深度诊断' : '线上初诊'}）：总分 ${a.totalScore} 分，判定为「${a.gradeLabel} · ${a.cultivationTierLabel}」，核心堵点：${a.bottlenecks.map((b) => `${b.code} ${b.label.split('（')[0]}`).join('、')}，推荐首单路径：${a.firstOrderPath.label}`,
          ui: tradeAssessmentUiBlocks(a, companyId, ctx.threadId),
        };
      },
    },

    {
      name: 'trade_assessment_update_supplement',
      description:
        '保存用户在对话中补充的 8 题外贸能力快答（产业归属、年外贸额、专精特新资质、进出口权与海关备案、外贸团队、负责人意愿、产能富余、财务风控与认证）并自动重算升级诊断报告。',
      inputSchema: companyInput.merge(tradeAssessmentSupplementSchema),
      riskLevel: 'write',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '无权更新外贸能力评估补充信息');
        }
        const { companyId: rawCid, companyName: rawName, ...patch } = rawInput as Record<string, unknown>;
        const companyId = await companyIdOf(ctx, { companyId: rawCid, companyName: rawName });
        await saveTradeAssessmentSupplement(ctx.repository, ctx.principal, companyId, patch);
        const res = await runTradeCapabilityAssessment(
          { env: ctx.env, repository: ctx.repository, ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}) },
          ctx.principal,
          companyId,
        );
        const a = res.assessment;
        return {
          output: res,
          summary: `已记录补充信息并升级至 V${a.version} 评估报告：总分 ${a.totalScore} 分（${a.gradeLabel} · ${a.cultivationTierLabel}），资料覆盖率提升至 ${a.dataCoveragePct}%`,
          ui: tradeAssessmentUiBlocks(a, companyId, ctx.threadId),
        };
      },
    },

    /* ---------- Bot 跨线程回忆 + 企业长期经营记忆（OpenClaw / Hermes 范式） ---------- */

    readTool(
      'thread_list',
      '列出当前企业下的全部对话线程（包括唯一主对话、各详情页的「页面协助」线程以及非空历史对话），用于跨线程定位与回忆。',
      companyInput.extend({
        includeArchived: z.boolean().optional().describe('是否包含已归档的历史对话，默认 false'),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        if (!ctx.harnessStore) return { output: { threads: [] }, summary: '当前会话存储未启用跨线程查询' };
        const all = await ctx.harnessStore.listThreads({ tenantId: ctx.principal.tenantId });
        const scoped = all
          .filter(
            (t) =>
              t.companyId === companyId &&
              (input.includeArchived ? true : t.status !== 'archived') &&
              (t.kind === 'main' || t.kind === 'page_assist' || (t.messageCount ?? 0) > 0),
          )
          .slice(0, 20)
          .map((t) => ({
            threadId: t.id,
            title: t.title,
            kind: t.kind ?? 'main',
            pageKey: t.pageKey ?? null,
            category: t.category ?? null,
            messageCount: t.messageCount ?? 0,
            snippet: t.lastUserMessage ?? '',
            updatedAt: t.updatedAt,
            isCurrent: t.id === ctx.threadId,
          }));
        return {
          output: { threads: scoped, total: scoped.length },
          summary: `共查到当前企业的 ${scoped.length} 条有效对话记录（含主对话、页面协助与历史记录）`,
        };
      },
    ),

    readTool(
      'thread_search',
      '按关键词跨当前企业的全部对话线程（主对话、各页面协助与历史对话）检索过往原话与结论，解决跨窗口信息回忆。',
      companyInput.extend({
        query: z.string().trim().min(1).max(120).describe('检索关键词或短语，多词用空格分隔'),
        limit: z.number().int().min(1).max(12).default(8).describe('最多返回条数，默认 8'),
        includeCurrent: z.boolean().optional().describe('是否包含当前所在线程，默认 true'),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        if (!ctx.harnessStore) return { output: { hits: [] }, summary: '当前会话存储未启用跨线程检索' };
        const terms = input.query
          .toLowerCase()
          .split(/\s+/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 1);
        if (!terms.length) return { output: { hits: [] }, summary: '请提供有效的检索关键词' };

        const threads = (await ctx.harnessStore.listThreads({ tenantId: ctx.principal.tenantId }))
          .filter((t) => t.companyId === companyId && (input.includeCurrent === false ? t.id !== ctx.threadId : true))
          .slice(0, 30);

        const hits: Array<{
          threadId: string;
          threadTitle: string;
          threadKind: string;
          seq: number;
          role: string;
          createdAt: string;
          excerpt: string;
          score: number;
        }> = [];

        for (const thread of threads) {
          const events = await ctx.harnessStore.listEvents(thread.id);
          for (const ev of events) {
            let text = '';
            let role = '';
            if (ev.type === 'user_message' || ev.type === 'steer') {
              text = typeof ev.payload['content'] === 'string' ? ev.payload['content'] : '';
              role = '用户';
            } else if (ev.type === 'agent_message') {
              text = typeof ev.payload['content'] === 'string' ? ev.payload['content'] : '';
              role = '助手';
            } else if (ev.type === 'context_checkpoint') {
              text = typeof ev.payload['summary'] === 'string' ? ev.payload['summary'] : '';
              role = '前情摘要';
            } else if (ev.type === 'system_announce') {
              text = `${String(ev.payload['title'] ?? '')} ${String(ev.payload['summary'] ?? '')}`.trim();
              role = '后台汇报';
            } else {
              continue;
            }
            const lower = text.toLowerCase();
            if (!lower || lower.includes('[跨线程召回]')) continue;
            let matched = 0;
            for (const term of terms) {
              if (lower.includes(term)) matched += 1;
            }
            if (matched === 0) continue;
            const firstPos = lower.indexOf(terms[0]!);
            const start = firstPos > 60 ? firstPos - 60 : 0;
            const snippet = (start > 0 ? '…' : '') + text.replace(/\s+/g, ' ').slice(start, start + 240);
            hits.push({
              threadId: thread.id,
              threadTitle: thread.title,
              threadKind: thread.kind ?? 'main',
              seq: ev.seq,
              role,
              createdAt: ev.createdAt,
              excerpt: `[跨线程召回] ${snippet}`,
              score: matched * 10 + (role === '用户' ? 3 : 1),
            });
          }
        }

        hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.createdAt < b.createdAt ? 1 : -1));
        const top = hits.slice(0, input.limit).map(({ score: _s, ...rest }) => rest);
        return {
          output: { query: input.query, totalHits: hits.length, hits: top },
          summary:
            top.length > 0
              ? `跨线程共检索到 ${hits.length} 条相关记录，已返回最相关的 ${top.length} 条片段`
              : `在当前企业的历史对话与页面协助中未找到与「${input.query}」匹配的记录`,
        };
      },
    ),

    readTool(
      'thread_read_history',
      '按 threadId 读取当前企业下指定对话线程（例如某个「页面协助」或历史对话）的最近若干条对话与前情摘要，用于接续讨论。',
      companyInput.extend({
        threadId: z.string().uuid().describe('目标对话线程 UUID（可先通过 thread_list 或 thread_search 获取）'),
        limit: z.number().int().min(1).max(20).default(10).describe('最多读取条数，默认 10'),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        if (!ctx.harnessStore) return { output: { entries: [] }, summary: '当前会话存储未启用历史读取' };
        const target = await ctx.harnessStore.getThread(input.threadId);
        if (!target || target.tenantId !== ctx.principal.tenantId || target.companyId !== companyId) {
          throw new AppError(404, 'THREAD_NOT_FOUND', '未找到属于当前企业的该条对话记录');
        }
        const events = await ctx.harnessStore.listEvents(target.id);
        const entries: Array<{ seq: number; role: string; createdAt: string; content: string }> = [];
        for (const ev of events) {
          if (ev.type === 'user_message' || ev.type === 'steer') {
            const c = typeof ev.payload['content'] === 'string' ? ev.payload['content'].trim() : '';
            if (c) entries.push({ seq: ev.seq, role: '用户', createdAt: ev.createdAt, content: `[跨线程召回] ${c.slice(0, 320)}` });
          } else if (ev.type === 'agent_message') {
            const c = typeof ev.payload['content'] === 'string' ? ev.payload['content'].trim() : '';
            if (c) entries.push({ seq: ev.seq, role: '助手', createdAt: ev.createdAt, content: `[跨线程召回] ${c.slice(0, 320)}` });
          } else if (ev.type === 'context_checkpoint') {
            const c = typeof ev.payload['summary'] === 'string' ? ev.payload['summary'].trim() : '';
            if (c) entries.push({ seq: ev.seq, role: '前情摘要', createdAt: ev.createdAt, content: `[跨线程召回] ${c.slice(0, 480)}` });
          } else if (ev.type === 'system_announce') {
            const c = `${String(ev.payload['title'] ?? '')}：${String(ev.payload['summary'] ?? '')}`.trim();
            if (c) entries.push({ seq: ev.seq, role: '后台汇报', createdAt: ev.createdAt, content: `[跨线程召回] ${c.slice(0, 300)}` });
          }
        }
        const recent = entries.slice(-input.limit);
        return {
          output: {
            thread: { id: target.id, title: target.title, kind: target.kind ?? 'main', pageKey: target.pageKey ?? null },
            totalEntries: entries.length,
            entries: recent,
          },
          summary: `已读取「${target.title}」最近 ${recent.length} 条记录`,
        };
      },
    ),

    readTool(
      'company_memory_list',
      '查看系统为当前企业记住的全部长期经营偏好、选国客群规则、报价账期红线与邮件风格（跨主对话、页面协助与自动托管持续生效）。',
      companyInput,
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const snapshot = await getCompanyMemory(ctx.repository, ctx.principal, companyId);
        const sourceLabels: Record<string, string> = { user: '对话记住', flush: '压缩沉淀', dream: '夜间整理' };
        const ui: UiBlock[] = snapshot.items.length
          ? [
              uiBlock(
                'DataTable',
                {
                  title: `企业长期经营记忆（共 ${snapshot.items.length} 条，跨全部对话与自动托管生效）`,
                  columns: [
                    { key: 'category', title: '分类' },
                    { key: 'content', title: '记住的规则与偏好' },
                    { key: 'source', title: '来源' },
                  ],
                  rows: snapshot.items.map((item) => ({
                    category: COMPANY_MEMORY_CATEGORY_LABELS[item.category],
                    content: item.content,
                    source: sourceLabels[item.source] ?? item.source,
                  })),
                },
                '展示企业长期经营记忆',
              ),
            ]
          : [
              uiBlock(
                'Notice',
                {
                  level: 'info',
                  title: '暂未保存长期经营偏好',
                  content:
                    '你可以随时对我说「记住：以后优先开发马来西亚 EPC 客户，报价统一报 FOB 上海，不接受 OA 90 天账期」，系统会在所有对话与自动托管中自动遵守。',
                },
                '提示暂无企业长期记忆',
              ),
            ];
        return {
          output: snapshot,
          summary: `当前共保存 ${snapshot.items.length} 条企业长期经营记忆`,
          ui,
        };
      },
    ),

    {
      name: 'company_memory_save',
      description:
        '持久化保存一条跨对话长期生效的企业经营偏好、选国/客群要求、报价/账期红线或邮件沟通风格。写红线即写行为——保存须企业负责人批准后生效（托管设置中可随时编辑/删除）。',
      inputSchema: companyInput.extend({
        category: z
          .enum(COMPANY_MEMORY_CATEGORIES)
          .optional()
          .describe(
            '分类：market_preference 选国与客群偏好 / pricing_terms 报价与账期红线 / outreach_style 邮件与沟通风格 / learned_rule 已验证经验',
          ),
        content: z.string().trim().min(4).max(180).describe('简明中文规则，不超过 180 字'),
      }),
      riskLevel: 'write',
      approval: 'always',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可保存企业长期记忆');
        }
        const input = rawInput as {
          companyId?: string;
          companyName?: string;
          category?: (typeof COMPANY_MEMORY_CATEGORIES)[number];
          content: string;
        };
        const companyId = await companyIdOf(ctx, input);
        const saved = await saveCompanyMemoryItem(ctx.repository, ctx.principal, companyId, {
          ...(input.category ? { category: input.category } : {}),
          content: input.content,
          source: 'user',
        });
        if (!saved.item) {
          throw new AppError(400, 'INVALID_MEMORY', '记忆内容过短或包含系统回放标记，请用一句简明中文描述偏好或规则');
        }
        return {
          output: saved,
          summary: `已记住（${COMPANY_MEMORY_CATEGORY_LABELS[saved.item.category]}）：${saved.item.content}`,
          ui: [
            successNotice(
              '已写入企业长期经营记忆',
              `【${COMPANY_MEMORY_CATEGORY_LABELS[saved.item.category]}】${saved.item.content}（后续主对话、页面协助与自动托管将自动遵循，随时可在「托管设置 → AI 经营记忆」查看或删改）。`,
            ),
          ],
        };
      },
    },

    {
      name: 'company_memory_delete',
      description: '删除一条不再适用的企业长期经营记忆（支持按 itemId 精确删除，或按关键词 query 匹配删除）。',
      inputSchema: companyInput.extend({
        itemId: z.string().trim().min(1).optional().describe('记忆条目 ID（可选）'),
        query: z.string().trim().min(1).max(100).optional().describe('关键词匹配删除（可选）'),
      }),
      riskLevel: 'write',
      approval: 'always',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可删除企业长期记忆');
        }
        const input = rawInput as { companyId?: string; companyName?: string; itemId?: string; query?: string };
        const companyId = await companyIdOf(ctx, input);
        const current = await getCompanyMemory(ctx.repository, ctx.principal, companyId);
        let targetId = input.itemId;
        if (!targetId && input.query) {
          const q = input.query.toLowerCase();
          targetId = current.items.find((item) => item.content.toLowerCase().includes(q))?.id;
        }
        if (!targetId) {
          return {
            output: { deleted: false, snapshot: current },
            summary: '未匹配到对应的长期记忆条目，请先查看已保存的记忆清单',
          };
        }
        const res = await deleteCompanyMemoryItem(ctx.repository, ctx.principal, companyId, targetId);
        return {
          output: res,
          summary: res.deleted ? `已删除该条长期记忆，剩余 ${res.snapshot.items.length} 条` : '未找到指定记忆条目',
        };
      },
    },

    /* ---------- 给 AI 用的跨行业产品作业说明书（PRODUCT_AI_SPEC） ---------- */

    readTool(
      'product_spec_get',
      '读取当前企业给 AI 消费的结构化「产品作业说明书」（含行业自适应动态参数、检索与防偏排除词、目标买方与剔除规则、核准背书与禁说红线）。',
      companyInput.extend({
        productName: z.string().trim().max(160).optional().describe('可选：指定某一款产品名称，不传则返回全部主营产品概览'),
      }),
      async (input, ctx) => {
        const companyId = await companyIdOf(ctx, input);
        const { specs } = await listProductAiSpecs(ctx.repository, ctx.principal, companyId);
        if (!specs.length) {
          return {
            output: { specs: [] },
            summary: '当前企业尚未提取出主营产品，请先上传产品资料或完善企业画像',
          };
        }
        const target = input.productName
          ? specs.find(
              (s) =>
                normalizedFactText(s.productName) === normalizedFactText(input.productName!) ||
                normalizedFactText(s.productName).includes(normalizedFactText(input.productName!)),
            )
          : specs[0];
        if (!target) {
          return {
            output: { specs },
            summary: `未匹配到「${input.productName}」，当前共有 ${specs.length} 条产品线：${specs.map((s) => s.productName).join('、')}`,
          };
        }
        const qs = new URLSearchParams({
          company: companyId,
          tab: 'specs',
          product: target.productName,
          ...(ctx.threadId ? { thread: ctx.threadId } : {}),
        }).toString();
        const ui: UiBlock[] = [
          uiBlock(
            'KeyValueGrid',
            {
              title: `AI 产品作业说明书 · ${target.productName}（就绪度 ${target.readiness.score}/100）`,
              items: [
                { label: '业务形态与行业', value: `${PRODUCT_OFFERING_MODE_LABELS[target.offeringMode]} · ${target.industryLabel}` },
                { label: 'AI 定义', value: target.aiDefinition },
                { label: '正向检索词', value: target.searchPack.positiveKeywords.join('、') || '待补' },
                { label: '负向排除词（防搜偏）', value: target.searchPack.negativeKeywords.join('、') || '暂无（建议补充）' },
                { label: '目标买方角色', value: target.buyerIcp.targetBuyerRoles.join('、') || '待补' },
                { label: '禁说红线', value: target.proofAndRedlines.redlines.join('；') || '按资料原文严格核实，不编造' },
              ],
            },
            '展示给 AI 用的产品作业说明书摘要',
          ),
          ...(target.dynamicSpecs.length
            ? [
                uiBlock(
                  'DataTable',
                  {
                    title: `${target.productName} · 行业动态规格表（${target.dynamicSpecs.length} 项）`,
                    columns: [
                      { key: 'group', title: '维度组' },
                      { key: 'label', title: '指标' },
                      { key: 'value', title: '规格值' },
                      { key: 'usage', title: 'AI 用途' },
                    ],
                    rows: target.dynamicSpecs.slice(0, 12).map((d) => ({
                      group: d.group,
                      label: d.label,
                      value: d.value,
                      usage: d.aiUsage.map((u) => AI_SPEC_USAGE_LABELS[u]).join(' / '),
                    })),
                  },
                  '展示行业动态规格表',
                ),
              ]
            : []),
          uiBlock(
            'MarkdownText',
            { content: `[在「企业资料库 · AI 产品说明书」查看与编辑完整视图（含所见即 AI 所读原文）](/library?${qs})` },
            '提供 AI 产品说明书可视化页链接',
          ),
        ];
        return {
          output: { spec: target, totalProducts: specs.length },
          summary: `已读取「${target.productName}」AI 产品作业说明书（就绪度 ${target.readiness.score}/100，动态参数 ${target.dynamicSpecs.length} 项）`,
          ui,
        };
      },
    ),

    {
      name: 'product_spec_compile',
      description:
        '结合企业资料库原文、已核准事实、价目表与长期记忆，重新编译「给 AI 用的跨行业产品作业说明书」（自动保留用户锁定的排除词、红线与规格）。',
      inputSchema: companyInput.extend({
        productName: z.string().trim().min(1).max(160).optional().describe('指定产品名称；不传则编译企业全部主营产品'),
      }),
      riskLevel: 'write',
      approval: 'always',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可编译 AI 产品说明书');
        }
        const input = rawInput as { companyId?: string; companyName?: string; productName?: string };
        const companyId = await companyIdOf(ctx, input);
        const deps = { repository: ctx.repository, ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}) };
        if (input.productName) {
          const spec = await compileProductAiSpec(deps, ctx.principal, companyId, input.productName);
          const qs = new URLSearchParams({
            company: companyId,
            tab: 'specs',
            product: spec.productName,
            ...(ctx.threadId ? { thread: ctx.threadId } : {}),
          }).toString();
          return {
            output: { spec },
            summary: `已完成「${spec.productName}」AI 说明书编译（就绪度 ${spec.readiness.score}/100，动态规格 ${spec.dynamicSpecs.length} 项）`,
            ui: [
              successNotice(
                `「${spec.productName}」AI 产品说明书已编译`,
                `AI 就绪度 ${spec.readiness.score}/100，已提炼 ${spec.dynamicSpecs.length} 项行业规格、${spec.searchPack.negativeKeywords.length} 个防搜偏排除词与 ${spec.proofAndRedlines.redlines.length} 条红线。`,
              ),
              uiBlock('MarkdownText', { content: `[打开「AI 产品说明书」核对与微调](/library?${qs})` }, '跳转说明书页面'),
            ],
          };
        }
        const specs = await compileAllProductAiSpecs(deps, ctx.principal, companyId);
        return {
          output: { specs },
          summary: `已完成 ${specs.length} 条产品线的 AI 作业说明书编译`,
          ui: [
            successNotice(
              `已完成 ${specs.length} 条产品线的 AI 说明书编译`,
              specs.map((s) => `${s.productName}（就绪度 ${s.readiness.score}/100）`).join('；'),
            ),
          ],
        };
      },
    },

    {
      name: 'product_spec_update',
      description:
        '通过对话直接更新某款产品的 AI 作业说明书（如补充负向排除词防搜偏、添加无效买家剔除条件、增加对外禁说红线或修正行业规格），自动锁定用户修订项。',
      inputSchema: companyInput.merge(productAiSpecPatchSchema),
      riskLevel: 'write',
      approval: 'always',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可修改 AI 产品说明书');
        }
        const { companyId: rawCid, companyName: rawName, ...patch } = rawInput as Record<string, unknown>;
        const companyId = await companyIdOf(ctx, { companyId: rawCid, companyName: rawName });
        const parsedPatch = productAiSpecPatchSchema.parse(patch);
        const updated = await updateProductAiSpec(ctx.repository, ctx.principal, companyId, parsedPatch);
        return {
          output: { spec: updated },
          summary: `已更新并锁定「${updated.productName}」AI 作业说明书（V${updated.version}，就绪度 ${updated.readiness.score}/100）`,
          ui: [
            successNotice(
              `已更新「${updated.productName}」AI 说明书`,
              `当前版本 V${updated.version}，AI 就绪度 ${updated.readiness.score}/100；你修订的区块已自动锁定，后续重新编译也不会覆盖。`,
            ),
          ],
        };
      },
    },

    /* ---------- 全链路 AI-First 作业档案对话工具 ---------- */

    {
      name: 'company_profile_contract_get',
      description: '读取企业画像 AI 作业契约（定位、核准优势、目标与不做买方、对外沟通边界、严禁承诺红线与 AI 读取原文）。',
      inputSchema: companyInput,
      riskLevel: 'read',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        const companyId = await companyIdOf(ctx, rawInput as Record<string, unknown>);
        const { contract } = await getCompanyAiProfile(ctx.repository, ctx.principal, companyId);
        return {
          output: { contract },
          summary: `企业画像 AI 作业契约 V${contract.version}（已锁定 ${contract.userEditedFields.length} 项）`,
          ui: [
            uiBlock(
              'KeyValueGrid',
              {
                title: '企业画像 AI 作业契约',
                items: [
                  { label: 'AI 定位', value: contract.aiIdentity },
                  { label: '出口能力', value: contract.exportCapabilitySummary },
                  { label: '优先买方', value: contract.preferredBuyerSegments.join('、') || '待补' },
                  { label: '明确不做', value: contract.excludedBuyerSegments.join('、') || '暂无' },
                  { label: '禁说红线', value: contract.forbiddenClaims.slice(0, 3).join('；') || '暂无' },
                ],
              },
              'detail',
            ),
          ],
        };
      },
    },

    {
      name: 'company_profile_contract_update',
      description: '通过对话直接修订并锁定企业画像 AI 作业契约（如增加不做买方、对外沟通边界或严禁承诺红线），重跑画像不覆盖。',
      inputSchema: companyInput.merge(companyAiProfilePatchSchema),
      riskLevel: 'write',
      approval: 'always',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可修订企业画像');
        }
        const { companyId: rawCid, companyName: rawName, ...patch } = rawInput as Record<string, unknown>;
        const companyId = await companyIdOf(ctx, { companyId: rawCid, companyName: rawName });
        const updated = await updateCompanyAiProfile(ctx.repository, ctx.principal, companyId, companyAiProfilePatchSchema.parse(patch));
        return {
          output: { contract: updated },
          summary: `已更新并锁定企业画像 AI 作业契约（V${updated.version}）`,
          ui: [successNotice('企业画像 AI 契约已保存锁定', `当前 V${updated.version}，已锁定 ${updated.userEditedFields.length} 个区块。`)],
        };
      },
    },

    {
      name: 'market_playbook_get',
      description: '读取全球市场分国 AI 作业打法（优先级权重、触达语种/通道顺序、当地关键词与排除词、合规门槛、商务护栏与红线）。',
      inputSchema: companyInput.extend({
        countryCode: z.string().trim().min(2).max(8).optional(),
        productName: z.string().trim().max(160).optional(),
      }),
      riskLevel: 'read',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        const input = rawInput as Record<string, unknown>;
        const companyId = await companyIdOf(ctx, input);
        const { playbooks } = await listMarketAiPlaybooks(ctx.repository, ctx.principal, companyId);
        const cc = typeof input['countryCode'] === 'string' ? input['countryCode'].trim().toUpperCase() : '';
        const prod = typeof input['productName'] === 'string' ? normalizedFactText(input['productName']) : '';
        const filtered = playbooks.filter((p) => (!cc || p.countryCode === cc) && (!prod || normalizedFactText(p.productName) === prod));
        return {
          output: { playbooks: filtered },
          summary: `读取到 ${filtered.length} 份分国 AI 作业打法`,
          ui: filtered.length
            ? [
                uiBlock(
                  'DataTable',
                  {
                    title: '全球市场分国 AI 作业打法',
                    columns: [
                      { key: 'market', title: '国家 / 产品' },
                      { key: 'tier', title: '优先级' },
                      { key: 'lang', title: '语种与通道' },
                      { key: 'strategy', title: '切入打法' },
                    ],
                    rows: filtered.slice(0, 10).map((p) => ({
                      market: `${p.countryName}(${p.countryCode}) · ${p.productName}`,
                      tier: `${MARKET_PRIORITY_TIER_LABELS[p.priorityTier]} (${p.priorityWeight})`,
                      lang: `${p.outreachLanguage} · ${p.channelOrder.slice(0, 2).join('→')}`,
                      strategy: p.entryStrategy.slice(0, 80),
                    })),
                  },
                  'list',
                ),
              ]
            : [emptyNotice('暂无分国 AI 作业打法', '请先运行一次全球市场分析或直接告诉我要设置哪个国家的开发打法。')],
        };
      },
    },

    {
      name: 'market_playbook_update',
      description:
        '通过对话直接修订并锁定某个目标国家的 AI 作业打法（语种、通道顺序、优先级权重、当地关键词与排除词、合规门槛、商务护栏与禁说红线）。',
      inputSchema: companyInput.merge(marketAiPlaybookPatchSchema),
      riskLevel: 'write',
      approval: 'always',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可修订市场 AI 作业打法');
        }
        const { companyId: rawCid, companyName: rawName, ...patch } = rawInput as Record<string, unknown>;
        const companyId = await companyIdOf(ctx, { companyId: rawCid, companyName: rawName });
        const updated = await updateMarketAiPlaybook(ctx.repository, ctx.principal, companyId, marketAiPlaybookPatchSchema.parse(patch));
        return {
          output: { playbook: updated },
          summary: `已更新并锁定「${updated.countryName} · ${updated.productName}」AI 作业打法`,
          ui: [
            successNotice(
              `已锁定 ${updated.countryName}(${updated.countryCode}) AI 作业打法`,
              `${MARKET_PRIORITY_TIER_LABELS[updated.priorityTier]}（权重 ${updated.priorityWeight}）· ${updated.outreachLanguage} · ${updated.channelOrder.slice(0, 2).join('→')}；重跑市场报告后保留锁定。`,
            ),
          ],
        };
      },
    },

    {
      name: 'buyer_brief_get',
      description:
        '读取指定潜在客户的单客 AI 作业档案（匹配判定、绑定产品、破冰切入点、语种通道、VIP 托管权限、单客毛利/条款覆盖、人工批注与红线）。',
      inputSchema: companyInput.extend({ customerId: z.string().uuid() }),
      riskLevel: 'read',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        const input = rawInput as { companyId?: string; companyName?: string; customerId: string };
        const companyId = await companyIdOf(ctx, input);
        const brief = await getBuyerAiBrief(ctx.repository, ctx.principal, companyId, input.customerId);
        return {
          output: { brief },
          summary: `已读取「${brief.legalName}」单客 AI 作业档案（${BUYER_FIT_VERDICT_LABELS[brief.fitVerdict]}）`,
          ui: [
            uiBlock(
              'KeyValueGrid',
              {
                title: `单客 AI 作业档案 · ${brief.legalName}`,
                items: [
                  {
                    label: '匹配与托管',
                    value: `${BUYER_FIT_VERDICT_LABELS[brief.fitVerdict]} · ${BUYER_AUTONOMY_TIER_LABELS[brief.autonomyTier]}`,
                  },
                  { label: '绑定产品', value: brief.linkedProducts.join('、') || '未绑定' },
                  { label: '语种与通道', value: `${brief.preferredLanguage} · ${brief.preferredChannel}` },
                  { label: '切入点', value: brief.outreachAngle },
                  { label: '人工批注', value: brief.humanReviewNotes || '无' },
                  { label: '单客红线', value: brief.riskRedlines.slice(0, 3).join('；') || '无' },
                ],
              },
              'detail',
            ),
          ],
        };
      },
    },

    {
      name: 'buyer_brief_update',
      description:
        '通过对话直接修订并锁定某位客户的单客 AI 作业档案（绑定产品线、VIP 强制人工批示/暂停自动序列、沟通语种、破冰角度、单客毛利/条款覆盖、人工指令与红线）。',
      inputSchema: companyInput.extend({ customerId: z.string().uuid() }).merge(buyerAiBriefPatchSchema),
      riskLevel: 'write',
      approval: 'always',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可修订单客 AI 作业档案');
        }
        const { companyId: rawCid, companyName: rawName, customerId, ...patch } = rawInput as Record<string, unknown>;
        const companyId = await companyIdOf(ctx, { companyId: rawCid, companyName: rawName });
        const updated = await updateBuyerAiBrief(
          ctx.repository,
          ctx.principal,
          companyId,
          String(customerId),
          buyerAiBriefPatchSchema.parse(patch),
        );
        return {
          output: { brief: updated },
          summary: `已更新并锁定「${updated.legalName}」单客 AI 作业档案（V${updated.version}）`,
          ui: [
            successNotice(
              `已锁定「${updated.legalName}」单客 AI 档案`,
              `托管权限：${BUYER_AUTONOMY_TIER_LABELS[updated.autonomyTier]}；后续开发信、自动跟进、询盘回复与报价试算立即生效。`,
            ),
          ],
        };
      },
    },

    {
      name: 'assessment_directives_get',
      description: '读取企业外贸能力评估 AI 执行护栏（合规闸门、强制人工批示、市场导向、付款风控底线与建议日发信上限）。',
      inputSchema: companyInput,
      riskLevel: 'read',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        const companyId = await companyIdOf(ctx, rawInput as Record<string, unknown>);
        const directives = await getAssessmentAiDirectives(ctx.repository, ctx.principal, companyId);
        return {
          output: { directives },
          summary: `外贸评估 AI 执行护栏（合规强制批示：${directives.complianceGate.enforceApprovalMode ? '开启' : '未触发'}，建议日发上限 ${directives.capacityThrottle.recommendedDailySendCap} 封）`,
          ui: [
            uiBlock(
              'KeyValueGrid',
              {
                title: '外贸能力评估 AI 执行护栏',
                items: [
                  { label: '合规发信闸门', value: directives.complianceGate.enforceApprovalMode ? '强制人工批示再发' : '按托管策略运行' },
                  { label: '合规指令', value: directives.complianceGate.note },
                  { label: '付款风控底线', value: directives.commercialGuardrails.paymentFloor },
                  { label: '优先区域', value: directives.marketSteering.priorityRegions.join('、') || '暂无' },
                  {
                    label: '产能日发建议',
                    value: `${directives.capacityThrottle.recommendedDailySendCap} 封/日 · ${directives.capacityThrottle.capacityNote}`,
                  },
                ],
              },
              'detail',
            ),
          ],
        };
      },
    },

    {
      name: 'assessment_directives_update',
      description: '通过对话直接修订并锁定外贸评估 AI 执行护栏（开启/关闭合规强制批示、付款底线、认证提示与产能节流上限）。',
      inputSchema: companyInput.merge(assessmentAiDirectivesPatchSchema),
      riskLevel: 'write',
      approval: 'always',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可修订外贸评估执行护栏');
        }
        const { companyId: rawCid, companyName: rawName, ...patch } = rawInput as Record<string, unknown>;
        const companyId = await companyIdOf(ctx, { companyId: rawCid, companyName: rawName });
        const updated = await updateAssessmentAiDirectives(
          ctx.repository,
          ctx.principal,
          companyId,
          assessmentAiDirectivesPatchSchema.parse(patch),
        );
        return {
          output: { directives: updated },
          summary: '已更新并锁定外贸能力评估 AI 执行护栏',
          ui: [successNotice('外贸评估 AI 执行护栏已保存锁定', updated.complianceGate.note)],
        };
      },
    },

    {
      name: 'customer_intelligence_get',
      description: '查看指定潜在客户的多源权威情报档案（T1 全球法人 LEI/工商/招采、T2 官网与域名邮局体检、近期项目动态及新鲜度状态）。',
      inputSchema: companyInput.extend({
        customerId: id.optional().describe('客户 ID（与 customerName 二选一）'),
        customerName: z.string().trim().min(1).max(160).optional().describe('客户名称关键词'),
      }),
      riskLevel: 'read',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        const parsed = rawInput as { companyId?: string; companyName?: string; customerId?: string; customerName?: string };
        const companyId = await companyIdOf(ctx, parsed);
        let customerId = parsed.customerId;
        if (!customerId && parsed.customerName) {
          const all = await ctx.repository.listCustomers(ctx.principal, companyId);
          const kw = parsed.customerName.toLowerCase();
          customerId = all.find((c) => c.legalName.toLowerCase().includes(kw))?.id;
        }
        if (!customerId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '未找到匹配客户，请提供客户 ID 或准确名称');
        const dossier = await getBuyerIntelligence(ctx.repository, ctx.principal, companyId, customerId);
        return {
          output: { dossier },
          summary: `${dossier.legalName} 权威情报：${dossier.authorityScore}/100（${BUYER_FRESHNESS_LABELS[dossier.freshnessStatus]}，${dossier.highestTier ? BUYER_SOURCE_TIER_LABELS[dossier.highestTier] : '尚未核验'}）`,
          ui: [
            uiBlock(
              'KeyValueGrid',
              {
                title: `${dossier.legalName} · 多源权威情报档案`,
                items: [
                  {
                    label: '权威评分与保鲜状态',
                    value: `${dossier.authorityScore}/100 · ${BUYER_FRESHNESS_LABELS[dossier.freshnessStatus]}（每 ${dossier.refreshCadenceDays} 天自动复核）`,
                  },
                  {
                    label: 'T1 法定主体核验',
                    value: dossier.entity.lei
                      ? `LEI ${dossier.entity.lei}（${dossier.entity.entityStatus}）${dossier.entity.ultimateParent ? ` · 控股集团 ${dossier.entity.ultimateParent}` : ''}`
                      : dossier.entity.registrationId
                        ? `注册号 ${dossier.entity.registrationId}（${dossier.entity.entityStatus}）`
                        : '暂未匹配到 T1 法人注册号，建议执行实时刷新',
                  },
                  {
                    label: 'T2 域名与邮局健康',
                    value: dossier.domainHealth
                      ? `${dossier.domainHealth.domain} · ${dossier.domainHealth.mailProvider || '无 MX 记录'}${dossier.domainHealth.domainAgeYears != null ? ` · 域龄 ${dossier.domainHealth.domainAgeYears} 年` : ''}`
                      : '尚未体检官网域名',
                  },
                  {
                    label: '招采与动态线索',
                    value: `招采/项目 ${dossier.procurementSignals.length} 条 · 供应商入口 ${dossier.supplierPortals.length} 个 · 新闻动态 ${dossier.recentNews.length} 条`,
                  },
                  ...(dossier.riskAlerts.length ? [{ label: '权威风险预警', value: dossier.riskAlerts.join('；') }] : []),
                ],
              },
              '展示单客多源权威情报快照',
            ),
          ],
        };
      },
    },

    {
      name: 'customer_intelligence_refresh',
      description:
        '立即为指定潜在客户（或批量过期客户）执行多源权威情报刷新（GLEIF LEI、Wikidata、SEC、政府招采反查、RDAP/DNS 邮局体检、官网关键路径深抓与公开新闻），并自动反哺 AI 作业档案。',
      inputSchema: companyInput.extend({
        customerId: id.optional().describe('单客刷新时传客户 ID；不传则按过期优先批量刷新'),
        customerName: z.string().trim().min(1).max(160).optional().describe('单客刷新时可传客户名称'),
        limit: z.number().int().min(1).max(10).default(5).describe('批量刷新上限（默认 5 家）'),
      }),
      riskLevel: 'write',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可执行权威情报刷新');
        }
        const parsed = rawInput as {
          companyId?: string;
          companyName?: string;
          customerId?: string;
          customerName?: string;
          limit?: number;
        };
        const companyId = await companyIdOf(ctx, parsed);
        if (!ctx.autopilotDeps) {
          throw new AppError(503, 'INTEL_SERVICE_UNAVAILABLE', '权威情报探测依赖未初始化');
        }
        const intelDeps = {
          repository: ctx.repository,
          env: ctx.autopilotDeps.env,
          ...(ctx.autopilotDeps.fetchFn ? { fetchFn: ctx.autopilotDeps.fetchFn } : {}),
          ...(ctx.autopilotDeps.dnsResolver ? { dnsResolver: ctx.autopilotDeps.dnsResolver } : {}),
          ...(ctx.autopilotDeps.websiteReader ? { websiteReader: ctx.autopilotDeps.websiteReader } : {}),
          ...(ctx.autopilotDeps.contactExtractor ? { contactExtractor: ctx.autopilotDeps.contactExtractor } : {}),
          ...(ctx.autopilotDeps.enrichmentClient ? { enrichmentClient: ctx.autopilotDeps.enrichmentClient } : {}),
          ...(ctx.autopilotDeps.announce ? { announce: ctx.autopilotDeps.announce } : {}),
        };

        let targetId = parsed.customerId;
        if (!targetId && parsed.customerName) {
          const all = await ctx.repository.listCustomers(ctx.principal, companyId);
          const kw = parsed.customerName.toLowerCase();
          targetId = all.find((c) => c.legalName.toLowerCase().includes(kw))?.id;
          if (!targetId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', `未找到名称包含「${parsed.customerName}」的客户`);
        }

        if (targetId) {
          const res = await refreshBuyerIntelligence(intelDeps, ctx.principal, companyId, targetId, {
            trigger: 'manual',
            announceChanges: false,
          });
          const d = res.dossier;
          return {
            output: res,
            summary: `已完成「${d.legalName}」多源权威情报刷新：权威分 ${d.authorityScore}/100，命中 ${d.sourceChecks.filter((s) => s.status === 'HIT').length} 个权威源，新变更 ${res.changes.length} 项`,
            ui: [
              uiBlock(
                'MetricRow',
                {
                  metrics: [
                    { label: '权威评分', value: `${d.authorityScore}/100` },
                    { label: '最高来源', value: d.highestTier ? BUYER_SOURCE_TIER_LABELS[d.highestTier] : '待补充' },
                    { label: '招采/动态', value: `${d.procurementSignals.length + d.recentNews.length} 条` },
                    { label: '新增渠道', value: `${res.addedChannels} 条` },
                  ],
                },
                '展示单客权威刷新核心指标',
              ),
              successNotice(
                `已刷新「${d.legalName}」权威档案`,
                res.changes.length
                  ? `最新发现：${res.changes
                      .slice(0, 3)
                      .map((c) => c.summary)
                      .join('；')}`
                  : `已完成全部权威源交叉核验，下次自动保鲜日期：${d.nextRefreshAt?.slice(0, 10) ?? '自动排期'}。`,
              ),
            ],
          };
        }

        const batch = await refreshStaleCustomersBatch(intelDeps, ctx.principal, companyId, {
          onlyStale: true,
          limit: parsed.limit ?? 5,
          trigger: 'manual',
        });
        return {
          output: batch,
          summary:
            batch.refreshed > 0
              ? `已批量刷新 ${batch.refreshed} 家过期/未核验客户的权威情报档案`
              : '当前全部潜在客户档案均处于新鲜保鲜期内，无需重复刷新',
          ui: [
            successNotice(
              batch.refreshed > 0 ? `已刷新 ${batch.refreshed} 家客户权威情报` : '客户权威档案均为最新',
              batch.results.length
                ? batch.results.map((r) => `${r.legalName}（${r.authorityScore}分 · 变更 ${r.changeCount} 项）`).join('；')
                : '分层自动保鲜机制正在持续运行中。',
            ),
          ],
        };
      },
    },

    {
      name: 'global_buyer_discovery_scan',
      description:
        '跨行业 × 全球任意国家潜在客户发现规划与实时权威种子扫描：根据本企业业务形态（标准工业品/OEM定制/工程成套/消费品/软件服务）与目标国家自动生成当地语种找客通道和检索词，并即时从 GLEIF 全球法人库、Wikidata 实体图谱、SEC EDGAR 及当地行业新闻抓取真实存续企业种子。',
      inputSchema: companyInput.extend({
        countryCode: z.string().trim().min(2).max(3).describe('目标国家 2 位 ISO 代码，如 DE / US / JP / MX / SA / MY / BR'),
        productName: z.string().trim().max(160).optional().describe('产品或服务名称（缺省自动读取企业产品说明书）'),
        offeringMode: z
          .enum(['STANDARD_GOODS', 'CUSTOM_OEM', 'ENGINEERING_PROJECT', 'CONSUMER_GOODS', 'SOFTWARE_SERVICE'])
          .optional()
          .describe('可选覆盖业务形态'),
        industryLabel: z.string().trim().max(100).optional().describe('可选覆盖所属行业名称'),
        runLiveSeedScan: z.boolean().default(true).describe('是否立即执行 GLEIF/Wikidata/SEC/新闻多源实时种子扫描'),
      }),
      riskLevel: 'read',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        const parsed = rawInput as {
          companyId?: string;
          companyName?: string;
          countryCode: string;
          productName?: string;
          offeringMode?: 'STANDARD_GOODS' | 'CUSTOM_OEM' | 'ENGINEERING_PROJECT' | 'CONSUMER_GOODS' | 'SOFTWARE_SERVICE';
          industryLabel?: string;
          runLiveSeedScan?: boolean;
        };
        const companyId = await companyIdOf(ctx, parsed);
        const company = await ctx.repository.getCompany(ctx.principal, companyId);
        const cc = parsed.countryCode.toUpperCase();
        const aiSearchCtx = await buildMarketSearchAiContext(ctx.repository, ctx.principal, companyId, {
          ...(parsed.productName ? { productName: parsed.productName } : {}),
          countryCodes: [cc],
        });
        const spec = aiSearchCtx.productSpec;
        const reqProdNorm = (parsed.productName ?? '').trim().toLowerCase();
        const reqIndNorm = (parsed.industryLabel ?? '').trim().toLowerCase();
        const specMatchesRequest = Boolean(
          spec &&
            (!reqProdNorm ||
              spec.productName.trim().toLowerCase().includes(reqProdNorm) ||
              reqProdNorm.includes(spec.productName.trim().toLowerCase())) &&
            (!parsed.offeringMode || spec.offeringMode === parsed.offeringMode) &&
            (!reqIndNorm ||
              spec.industryLabel.trim().toLowerCase().includes(reqIndNorm) ||
              reqIndNorm.includes(spec.industryLabel.trim().toLowerCase())),
        );
        const planInput: GlobalDiscoveryPlanInput = {
          productName: parsed.productName || spec?.productName || company?.displayName || '主营产品',
          offeringMode: parsed.offeringMode ?? (specMatchesRequest ? spec?.offeringMode : undefined),
          industryLabel: parsed.industryLabel ?? (specMatchesRequest ? spec?.industryLabel : undefined) ?? company?.industry,
          countryCode: cc,
          targetBuyerRoles: specMatchesRequest ? aiSearchCtx.targetBuyerRoles : [],
          englishNames: specMatchesRequest ? (spec?.searchPack.englishNames ?? []) : [],
          positiveKeywords: specMatchesRequest ? (spec?.searchPack.positiveKeywords ?? []) : [],
          localKeywords: specMatchesRequest ? aiSearchCtx.localKeywords : [],
          negativeKeywords: specMatchesRequest ? aiSearchCtx.negativeKeywords : [],
          excludedBuyerTypes: specMatchesRequest ? aiSearchCtx.excludedBuyerTypes : [],
          hsCodes: specMatchesRequest ? aiSearchCtx.hsCodes : [],
          cpvCodes: specMatchesRequest ? aiSearchCtx.cpvCodes : [],
          applications: specMatchesRequest ? (spec?.buyerIcp.applications ?? []) : [],
        };

        if (parsed.runLiveSeedScan === false) {
          const plan = buildGlobalDiscoveryPlan(planInput);
          return {
            output: { plan },
            summary: `已生成「${plan.productName} → ${plan.countryNameZh} (${plan.countryCode})」跨行业找客规划：${plan.recommendedChannels.length} 条推荐通道，当地语种 ${plan.languageName}`,
            ui: [
              uiBlock(
                'DataTable',
                {
                  title: `${plan.countryNameZh} (${plan.countryCode}) · 推荐权威找客通道（${plan.languageName}）`,
                  columns: [
                    { key: 'label', title: '找客通道' },
                    { key: 'tier', title: '权威等级' },
                    { key: 'rationale', title: '适配原因' },
                  ],
                  rows: plan.recommendedChannels.map((ch) => ({
                    label: ch.label,
                    tier: BUYER_SOURCE_TIER_LABELS[ch.tier],
                    rationale: ch.rationale,
                  })),
                },
                '展示按行业与国家动态生成的找客通道',
              ),
            ],
          };
        }

        const harvest = await harvestGlobalBuyerSeeds(planInput, {
          ...(ctx.autopilotDeps?.fetchFn ? { fetchFn: ctx.autopilotDeps.fetchFn } : {}),
          ...(ctx.autopilotDeps?.deepseekWebTools ? { deepseekWebTools: ctx.autopilotDeps.deepseekWebTools } : {}),
        });
        const { plan, seeds, newsSignals, coverage } = harvest;
        const blocks: UiBlock[] = [
          uiBlock(
            'MetricRow',
            {
              metrics: [
                { label: '目标市场/语种', value: `${plan.countryNameZh} · ${plan.languageName}` },
                { label: '行业形态', value: plan.industryLabel },
                { label: 'T1 存续种子', value: `${seeds.length} 家` },
                { label: '行业活信号', value: `${newsSignals.length} 条` },
              ],
            },
            '展示全球跨行业找客扫描汇总指标',
          ),
        ];

        if (seeds.length) {
          blocks.push(
            uiBlock(
              'DataTable',
              {
                title: `${plan.countryNameZh} (${plan.countryCode}) · 真实存续潜在买家种子`,
                columns: [
                  { key: 'legalName', title: '企业法定全称' },
                  { key: 'identity', title: '权威编码/官网' },
                  { key: 'source', title: '来源库' },
                  { key: 'hint', title: '所在地/行业线索' },
                ],
                rows: seeds.slice(0, 10).map((s) => ({
                  legalName: s.legalName,
                  identity: [s.lei ? `LEI ${s.lei}` : (s.registrationId ?? ''), s.domain ?? ''].filter(Boolean).join(' · ') || '已核实',
                  source: s.sourceName,
                  hint: [s.city, s.industryHint].filter(Boolean).join(' · ') || s.entityStatus,
                })),
              },
              '展示实时拉取的全球权威存续企业种子',
            ),
          );
        }

        blocks.push(
          uiBlock(
            'DataTable',
            {
              title: '多源检索覆盖回执与当地语种词组',
              columns: [
                { key: 'source', title: '数据源' },
                { key: 'status', title: '状态' },
                { key: 'detail', title: '核验明细' },
              ],
              rows: coverage.map((c) => ({
                source: c.sourceName,
                status: c.status === 'HIT' ? `命中 ${c.hitCount}` : c.status,
                detail: c.detail,
              })),
            },
            '展示跨行业全球找客多源覆盖回执',
          ),
        );

        return {
          output: { plan, harvest },
          summary: `已完成「${plan.productName} → ${plan.countryNameZh} (${plan.countryCode})」全球权威扫描：命中 ${seeds.length} 家 T1 存续企业种子、${newsSignals.length} 条当地行业动态`,
          ui: blocks,
        };
      },
    },

    {
      name: 'ai_demand_recommend_markets',
      description:
        '零行业预设的 AI 跨行业市场与买方直推工具：直接读取本企业完整画像、现有资质、产能/价位与具体产品（不强制依赖海关 HS 统计），推演最值得切入的 3–5 个出口目标国家、每类潜在需求买方画像及首单切入打法，并呈现一键启动勘探的横向对比矩阵。',
      inputSchema: companyInput.extend({
        productName: z.string().trim().max(160).optional().describe('指定产品或服务名称（缺省使用企业主营产品）'),
        offeringMode: z.enum(['STANDARD_GOODS', 'CUSTOM_OEM', 'ENGINEERING_PROJECT', 'CONSUMER_GOODS', 'SOFTWARE_SERVICE']).optional(),
        industryLabel: z.string().trim().max(100).optional(),
        forceRefresh: z.boolean().optional().describe('是否强制让 AI 重新推演'),
      }),
      riskLevel: 'read',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        const parsed = rawInput as {
          companyId?: string;
          companyName?: string;
          productName?: string;
          offeringMode?: 'STANDARD_GOODS' | 'CUSTOM_OEM' | 'ENGINEERING_PROJECT' | 'CONSUMER_GOODS' | 'SOFTWARE_SERVICE';
          industryLabel?: string;
          forceRefresh?: boolean;
        };
        const companyId = await companyIdOf(ctx, parsed);
        const rec = await recommendCrossIndustryMarketsWithAi(ctx.repository, ctx.principal, companyId, ctx.chatProvider, {
          ...(parsed.productName ? { productName: parsed.productName } : {}),
          ...(parsed.offeringMode ? { offeringMode: parsed.offeringMode } : {}),
          ...(parsed.industryLabel ? { industryLabel: parsed.industryLabel } : {}),
          ...(parsed.forceRefresh ? { forceRefresh: true } : {}),
        });
        const diffLabel: Record<string, string> = { EASY: '门槛低·首单快', MEDIUM: '中等门槛', HARD: '高壁垒·高毛利' };
        const topMarkets = rec.recommendedMarkets.slice(0, 5);
        const bestFit = Math.max(...topMarkets.map((m) => m.fitScore));
        const bestKey = topMarkets.find((m) => m.fitScore === bestFit)?.countryCode;
        const blocks: UiBlock[] = [
          uiBlock(
            'ComparisonMatrix',
            {
              title: `AI 跨行业优先出口国与潜在买方推演 · ${rec.productName}`,
              subtitle: rec.companySummary,
              selectAction: 'agent-choice',
              options: topMarkets.map((m, idx) => ({
                key: m.countryCode,
                title: `${m.countryNameZh}（${m.countryCode}）`,
                badge: diffLabel[m.entryDifficulty] ?? m.entryDifficulty,
                recommended: idx === 0,
                summary: m.whyThisMarket,
                actionLabel: `立即探索${m.countryNameZh}买方`,
                payload: {
                  choiceKey: `explore_${m.countryCode}`,
                  choiceLabel: `优先按 ${m.countryNameZh}（${m.countryCode}）启动 AI 潜在需求客户探索（产品：${rec.productName}）`,
                  countryCode: m.countryCode,
                  productName: rec.productName,
                },
              })),
              criteria: [
                {
                  key: 'fit',
                  label: 'AI 综合适配分',
                  values: Object.fromEntries(topMarkets.map((m) => [m.countryCode, `${m.fitScore} / 100`])),
                  ...(bestKey ? { highlightOptionKey: bestKey } : {}),
                },
                {
                  key: 'buyers',
                  label: '重点潜在需求客户',
                  values: Object.fromEntries(topMarkets.map((m) => [m.countryCode, m.idealBuyerTypes.join('、')])),
                },
                {
                  key: 'strategy',
                  label: '首单切入打法',
                  values: Object.fromEntries(topMarkets.map((m) => [m.countryCode, m.firstOrderStrategy])),
                },
                {
                  key: 'cycle',
                  label: '预计首单周期',
                  values: Object.fromEntries(topMarkets.map((m) => [m.countryCode, m.estimatedCycle])),
                },
                {
                  key: 'compliance',
                  label: '准入与合规提醒',
                  values: Object.fromEntries(
                    topMarkets.map((m) => [m.countryCode, m.complianceWatchouts.join('；') || '按常规清关与商务条款核验']),
                  ),
                },
              ],
            },
            '展示 AI 跨行业推演的优先出口国与买方对比矩阵',
          ),
        ];
        return {
          output: rec,
          summary: `AI 已基于企业画像与「${rec.productName}」推演出 ${topMarkets.length} 个优先目标出口国：${topMarkets.map((m) => `${m.countryNameZh}(${m.fitScore}分)`).join('、')}`,
          ui: blocks,
        };
      },
    },

    {
      name: 'frontier_explore_next',
      description:
        '全行业通用 AI 需求推演 + 全球三维非重复勘探工具：先由 AI 结合完整企业画像与产品自主推导该国下游潜在需求买方画像与原生检索切片（绝不限死预设行业），搜索前自动注入 -site: 硬排重，搜回候选后由 AI 批量研判自动拦截同行竞争对手与无关企业，为每家真实潜在客户写清「需求依据与切入抓手」并存入候选池。',
      inputSchema: companyInput.extend({
        countryCode: z.string().trim().min(2).max(3).describe('目标国家 2 位 ISO 代码，如 DE / MY / BR / US / MX / ZA / JP'),
        productName: z.string().trim().max(160).optional().describe('产品名称（缺省使用企业主营产品）'),
        offeringMode: z.enum(['STANDARD_GOODS', 'CUSTOM_OEM', 'ENGINEERING_PROJECT', 'CONSUMER_GOODS', 'SOFTWARE_SERVICE']).optional(),
        industryLabel: z.string().trim().max(100).optional(),
        sliceCount: z.number().int().min(1).max(3).default(2).describe('本轮并行勘探切片数（默认 2）'),
        refreshBlueprint: z.boolean().optional().describe('是否强制让 AI 根据最新企业画像重新推演检索蓝图'),
        snowballCompany: z.string().trim().max(120).optional().describe('可选：围绕某家已知优质企业做雪球裂变'),
        snowballMode: z.enum(['SNOWBALL_BRAND', 'SNOWBALL_AWARD', 'SNOWBALL_LOOKALIKE']).optional(),
        snowballHint: z.string().trim().max(200).optional().describe('可选：雪球裂变线索词（如对方代理的品牌名或主营方向）'),
      }),
      riskLevel: 'write',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可执行全球买家探索');
        }
        const parsed = rawInput as {
          companyId?: string;
          companyName?: string;
          countryCode: string;
          productName?: string;
          offeringMode?: 'STANDARD_GOODS' | 'CUSTOM_OEM' | 'ENGINEERING_PROJECT' | 'CONSUMER_GOODS' | 'SOFTWARE_SERVICE';
          industryLabel?: string;
          sliceCount?: number;
          refreshBlueprint?: boolean;
          snowballCompany?: string;
          snowballMode?: 'SNOWBALL_BRAND' | 'SNOWBALL_AWARD' | 'SNOWBALL_LOOKALIKE';
          snowballHint?: string;
        };
        const companyId = await companyIdOf(ctx, parsed);
        // durable 勘探（frontier_explore_round）：替代原会话内同步内联执行——BE-00 事故平面
        // （取消后仍在跑、3 家候选静默写入候选池）。deferred 挂起后取消可传导至工作流，
        // 协作式探针在最终落库前拦截，副作用绝不静默发生；完成/中止都如实汇报。
        return start(
          ctx,
          FRONTIER_EXPLORE_WORKFLOW,
          {
            companyId,
            countryCode: parsed.countryCode.toUpperCase(),
            ...(parsed.productName ? { productName: parsed.productName } : {}),
            ...(parsed.offeringMode ? { offeringMode: parsed.offeringMode } : {}),
            ...(parsed.industryLabel ? { industryLabel: parsed.industryLabel } : {}),
            sliceCount: parsed.sliceCount ?? 2,
            ...(parsed.refreshBlueprint ? { refreshBlueprint: true } : {}),
            ...(parsed.snowballCompany
              ? {
                  snowballTarget: {
                    mode: parsed.snowballMode ?? 'SNOWBALL_LOOKALIKE',
                    companyName: parsed.snowballCompany,
                    ...(parsed.snowballHint ? { hint: parsed.snowballHint } : {}),
                  },
                }
              : {}),
          },
          `已启动「${parsed.countryCode.toUpperCase()}」全球勘探：后台持久化执行、进度可见、可随时取消，完成后如实汇报`,
        );
      },
    },

    {
      name: 'frontier_prospect_action',
      description:
        '对全球非重复勘探候选池中的潜在客户执行操作：深挖验真（核查官网/邮局/全球法人库与公开邮箱并由 AI 复核需求）、正式导入客户工作台（自动生成单客 AI 作业档案并接入自动托管开发）、排重跳过或撤销排重。支持通过候选 ID 或企业名称匹配，支持单家或批量处理。',
      inputSchema: companyInput.extend({
        action: z
          .enum(['enrich', 'promote', 'dismiss', 'restore'])
          .describe('enrich=深挖验真, promote=导入客户工作台, dismiss=排重, restore=撤销排重'),
        frontierKey: z.string().trim().min(3).max(120).optional().describe('勘探图谱标识（可选，不传则按 countryCode 或企业名自动定位）'),
        countryCode: z.string().trim().min(2).max(3).optional().describe('国家代码（如 DE / MY / US）'),
        prospectIds: z.array(z.string().trim().min(3).max(64)).max(20).optional().describe('要处理的候选 ID 列表'),
        companyNames: z.array(z.string().trim().min(1).max(120)).max(20).optional().describe('要处理的候选企业名称关键词列表'),
      }),
      riskLevel: 'write',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可操作候选池客户');
        }
        const parsed = rawInput as {
          companyId?: string;
          companyName?: string;
          action: 'enrich' | 'promote' | 'dismiss' | 'restore';
          frontierKey?: string;
          countryCode?: string;
          prospectIds?: string[];
          companyNames?: string[];
        };
        const companyId = await companyIdOf(ctx, parsed);
        const allFrontiers = await listCompanyDiscoveryFrontiers(ctx.repository, ctx.principal, companyId);
        let frontierKey = parsed.frontierKey;
        if (!frontierKey && parsed.countryCode) {
          const cc = parsed.countryCode.toUpperCase();
          frontierKey = allFrontiers.find((f) => f.countryCode === cc)?.frontierKey;
        }
        if (!frontierKey && allFrontiers.length > 0) {
          frontierKey = allFrontiers[0]!.frontierKey;
        }
        if (!frontierKey) {
          throw new AppError(404, 'FRONTIER_NOT_FOUND', '当前尚未有探索记录，请先执行一次全球找客探索');
        }
        const targetFrontier = allFrontiers.find((f) => f.frontierKey === frontierKey);
        const { prospects } = await getMarketDiscoveryFrontier(
          ctx.repository,
          ctx.principal,
          companyId,
          {
            countryCode: targetFrontier?.countryCode ?? (parsed.countryCode?.toUpperCase() || 'DE'),
            ...(targetFrontier?.productName ? { productName: targetFrontier.productName } : {}),
          },
          { ensureAiBlueprint: false },
        );
        const targetIds = new Set<string>(parsed.prospectIds ?? []);
        for (const nameQuery of parsed.companyNames ?? []) {
          const needle = nameQuery.trim().toLowerCase();
          if (!needle) continue;
          const hit = prospects.find((p) => p.legalName.toLowerCase().includes(needle) || (p.domain ?? '').toLowerCase().includes(needle));
          if (hit) targetIds.add(hit.id);
        }
        if (targetIds.size === 0) {
          throw new AppError(404, 'PROSPECT_NOT_FOUND', '在候选池中未匹配到指定企业，请核对名称或先执行探索');
        }
        const res = await batchFrontierProspectAction(
          {
            repository: ctx.repository,
            env: ctx.env,
            ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}),
            ...(ctx.autopilotDeps?.fetchFn ? { fetchFn: ctx.autopilotDeps.fetchFn } : {}),
            ...(ctx.autopilotDeps?.dnsResolver ? { dnsResolver: ctx.autopilotDeps.dnsResolver } : {}),
            ...(ctx.autopilotDeps?.websiteReader ? { websiteReader: ctx.autopilotDeps.websiteReader } : {}),
            ...(ctx.autopilotDeps?.contactExtractor ? { contactExtractor: ctx.autopilotDeps.contactExtractor } : {}),
            ...(ctx.autopilotDeps?.deepseekWebTools ? { deepseekWebTools: ctx.autopilotDeps.deepseekWebTools } : {}),
          },
          ctx.principal,
          companyId,
          frontierKey,
          [...targetIds],
          parsed.action,
        );
        const actionLabel =
          parsed.action === 'enrich'
            ? '深挖验真'
            : parsed.action === 'promote'
              ? '正式导入客户工作台'
              : parsed.action === 'dismiss'
                ? '排重跳过'
                : '撤销排重恢复候选';
        const touched = res.prospects.filter((p) => targetIds.has(p.id));
        const blocks: UiBlock[] = [
          uiBlock(
            'Notice',
            {
              level: res.failed > 0 ? 'warning' : 'success',
              title: `候选池${actionLabel}完成`,
              content: `成功处理 ${res.succeeded} 家${
                res.failed
                  ? `，另有 ${res.failed} 家失败：${res.failures
                      .slice(0, 3)
                      .map((f) => f.reason)
                      .join('；')}${res.failed > 3 ? ' 等' : ''}`
                  : ''
              }`,
            },
            '展示候选池操作结果回执',
          ),
        ];
        if (touched.length > 0) {
          blocks.push(
            uiBlock(
              'DataTable',
              {
                title: `本次已${actionLabel}的企业（${touched.length} 家）`,
                columns: [
                  { key: 'legalName', title: '企业名称' },
                  { key: 'status', title: '当前状态' },
                  { key: 'detail', title: '核验 / 邮箱 / 依据' },
                ],
                rows: touched.slice(0, 12).map((p) => ({
                  legalName: p.legalName,
                  status:
                    p.status === 'PROMOTED'
                      ? '已入客户台'
                      : p.status === 'ENRICHED'
                        ? '已深挖验真'
                        : p.status === 'DISMISSED'
                          ? '已排重'
                          : '待核验',
                  detail: [
                    p.discoveredEmails?.length ? `邮箱 ${p.discoveredEmails[0]}` : '',
                    p.lei ? `法人码 ${p.lei}` : '',
                    p.mxVerified ? '邮局可收信' : '',
                    p.aiDemandReason || '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                    .slice(0, 140),
                })),
              },
              '展示处理后的候选明细',
            ),
          );
        }
        return {
          output: res,
          summary: `候选池${actionLabel}完成：成功 ${res.succeeded} 家${
            res.failed
              ? `，失败 ${res.failed} 家（${res.failures
                  .map((f) => f.reason)
                  .slice(0, 3)
                  .join('；')}${res.failed > 3 ? ' 等' : ''}）`
              : ''
          }`,
          ui: blocks,
        };
      },
    },

    {
      name: 'global_market_portfolio_manage',
      description:
        '查看或调整企业的「全球目标市场组合」（覆盖全球 249 个国家与地区，支持任意国家名/ISO 两位代码/大洲区域名）：支持查看当前开发国家、添加任意国家或按区域批量添加（如东南亚/中东/拉美/欧洲/非洲/北美）、暂停、恢复、永久排除拉黑、移出清单、调整优先级、一键采纳 AI 推荐国家，以及开启/关闭「全球自动滚动拓展」（逐国打穿后自动按全球需求梯队拓展新国）。',
      inputSchema: companyInput.extend({
        action: z
          .enum(['view', 'add', 'remove', 'pause', 'resume', 'exclude', 'unexclude', 'set_priority', 'set_mode', 'adopt_ai'])
          .default('view')
          .describe(
            '操作类型：view=查看清单, add=添加国家或区域, remove=移出清单, pause=暂停, resume=恢复, exclude=永久排除拉黑, unexclude=移出排除名单, set_priority=调整优先级, set_mode=切换定向深耕/全球自动滚动模式, adopt_ai=一键采纳AI推荐国',
          ),
        countries: z
          .array(z.string().trim().min(1).max(80))
          .max(60)
          .optional()
          .describe('要操作的国家或区域列表（如 ["CL", "波兰", "土耳其"] 或 ["拉美", "欧洲"]），覆盖全球 249 国'),
        priority: z.enum(['HIGH', 'MEDIUM', 'LOW']).optional().describe('add 或 set_priority 时设置的优先级'),
        rolloutMode: z
          .enum(['FOCUSED', 'GLOBAL_AUTO'])
          .optional()
          .describe('set_mode 时设置：FOCUSED=定向深耕, GLOBAL_AUTO=全球自动滚动拓展'),
        focusRegions: z
          .array(z.string().trim().min(1).max(40))
          .max(12)
          .optional()
          .describe('全球自动滚动拓展时的区域范围；传 ["全球"] 或 [] 表示全球不限大洲'),
        note: z.string().trim().max(200).optional().describe('可选备注'),
      }),
      riskLevel: 'write',
      approval: 'never',
      execute: async (ctx, rawInput) => {
        const parsed = rawInput as {
          companyId?: string;
          companyName?: string;
          action: 'view' | 'add' | 'remove' | 'pause' | 'resume' | 'exclude' | 'unexclude' | 'set_priority' | 'set_mode' | 'adopt_ai';
          countries?: string[];
          priority?: 'HIGH' | 'MEDIUM' | 'LOW';
          rolloutMode?: 'FOCUSED' | 'GLOBAL_AUTO';
          focusRegions?: string[];
          note?: string;
        };
        const companyId = await companyIdOf(ctx, parsed);
        const isWrite = parsed.action !== 'view';
        if (isWrite && !['OWNER', 'ADMIN', 'OPERATOR'].includes(ctx.principal.role)) {
          throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或运营人员可调整目标市场清单');
        }

        let portfolio = await getGlobalMarketPortfolio(ctx.repository, ctx.principal, companyId);
        let changedCodes: string[] = [];
        let unknownInputs: string[] = [];

        if (isWrite) {
          const mutation: Parameters<typeof updateGlobalMarketPortfolio>[3] = {};
          if (parsed.action === 'adopt_ai') {
            mutation.adoptAiRecommended = true;
          } else if (parsed.action === 'add') {
            if (!parsed.countries?.length) throw new AppError(400, 'VALIDATION_ERROR', '请指定要添加的国家或区域');
            mutation.addCountries = parsed.countries;
            if (parsed.priority) mutation.addPriority = parsed.priority;
            if (parsed.note) mutation.addNote = parsed.note;
          } else if (parsed.action === 'remove') {
            if (!parsed.countries?.length) throw new AppError(400, 'VALIDATION_ERROR', '请指定要移出的国家或区域');
            mutation.removeCountries = parsed.countries;
          } else if (parsed.action === 'pause') {
            if (!parsed.countries?.length) throw new AppError(400, 'VALIDATION_ERROR', '请指定要暂停的国家或区域');
            mutation.pauseCountries = parsed.countries;
          } else if (parsed.action === 'resume') {
            if (!parsed.countries?.length) throw new AppError(400, 'VALIDATION_ERROR', '请指定要恢复的国家或区域');
            mutation.resumeCountries = parsed.countries;
          } else if (parsed.action === 'exclude') {
            if (!parsed.countries?.length) throw new AppError(400, 'VALIDATION_ERROR', '请指定要排除的国家或区域');
            mutation.excludeCountries = parsed.countries;
          } else if (parsed.action === 'unexclude') {
            if (!parsed.countries?.length) throw new AppError(400, 'VALIDATION_ERROR', '请指定要移出排除名单的国家或区域');
            mutation.unexcludeCountries = parsed.countries;
          } else if (parsed.action === 'set_priority') {
            if (!parsed.countries?.length || !parsed.priority) {
              throw new AppError(400, 'VALIDATION_ERROR', '请指定要调整优先级的国家与优先级（HIGH/MEDIUM/LOW）');
            }
            mutation.setPriorities = parsed.countries.map((c) => ({ country: c, priority: parsed.priority! }));
          } else if (parsed.action === 'set_mode') {
            if (parsed.rolloutMode) mutation.rolloutMode = parsed.rolloutMode;
            if (parsed.focusRegions !== undefined) mutation.focusRegions = parsed.focusRegions;
          }
          const updated = await updateGlobalMarketPortfolio(ctx.repository, ctx.principal, companyId, mutation, {
            ...(ctx.chatProvider ? { chatProvider: ctx.chatProvider } : {}),
          });
          portfolio = updated.portfolio;
          changedCodes = updated.changedCodes;
          unknownInputs = updated.unknownInputs;
        }

        const stats = await listPortfolioCountryStats(ctx.repository, ctx.principal, companyId);
        const active = portfolio.entries.filter((e) => e.status === 'ACTIVE');
        const paused = portfolio.entries.filter((e) => e.status === 'PAUSED');
        const excluded = portfolio.entries.filter((e) => e.status === 'EXCLUDED');
        const modeText =
          portfolio.rolloutMode === 'GLOBAL_AUTO'
            ? `全球自动滚动拓展（范围：${portfolio.focusRegions.length ? portfolio.focusRegions.join('、') : '全球不限大洲'}）`
            : '定向深耕（仅开发清单内国家）';

        const blocks: UiBlock[] = [
          uiBlock(
            'Notice',
            {
              level: unknownInputs.length ? 'warning' : 'success',
              title: isWrite ? '目标市场清单已更新' : '当前全球目标市场组合',
              content: [
                `当前模式：${modeText}。`,
                `主攻开发中 ${active.length} 国${paused.length ? `，暂停 ${paused.length} 国` : ''}${excluded.length ? `，永久排除 ${excluded.length} 国` : ''}。`,
                unknownInputs.length ? `未识别词条：${unknownInputs.join('、')}。` : '',
              ]
                .filter(Boolean)
                .join(''),
            },
            '展示全球目标市场组合状态',
          ),
        ];

        if (portfolio.entries.length > 0) {
          const statusLabel: Record<string, string> = { ACTIVE: '开发中', PAUSED: '已暂停', EXCLUDED: '已排除' };
          const prioLabel: Record<string, string> = { HIGH: '高优先', MEDIUM: '常规', LOW: '观察' };
          const sourceLabel: Record<string, string> = {
            USER: '手动添加',
            AI_RECOMMENDED: '采纳 AI 推荐',
            REPORT: '报告选定',
            GLOBAL_ROLLOUT: '全球滚动拓展',
          };
          blocks.push(
            uiBlock(
              'DataTable',
              {
                title: `全球目标市场明细（共 ${portfolio.entries.length} 国）`,
                columns: [
                  { key: 'country', title: '国家 / 区域' },
                  { key: 'status', title: '状态' },
                  { key: 'priority', title: '优先级' },
                  { key: 'progress', title: '找客进展' },
                  { key: 'source', title: '来源' },
                ],
                rows: portfolio.entries.slice(0, 20).map((e) => {
                  const st = stats[e.countryCode];
                  return {
                    country: `${e.countryNameZh} (${e.countryCode}) · ${e.region}`,
                    status: statusLabel[e.status] ?? e.status,
                    priority: e.status === 'EXCLUDED' ? '—' : (prioLabel[e.priority] ?? e.priority),
                    progress:
                      st && st.totalRounds > 0
                        ? `已探 ${st.totalRounds} 轮 · 候选 ${st.totalUniqueProspects} 家 · 入台 ${st.promotedCount} 家`
                        : '尚未开始探索',
                    source: sourceLabel[e.source] ?? e.source,
                  };
                }),
              },
              '展示全球目标市场明细表',
            ),
          );
        }

        return {
          output: { portfolio, changedCodes, unknownInputs, stats },
          summary: `${isWrite ? '已更新' : '当前'}目标市场组合：${modeText}，开发中 ${active.length} 国${
            active.length
              ? `（${active
                  .slice(0, 6)
                  .map((e) => e.countryNameZh)
                  .join('、')}）`
              : ''
          }${excluded.length ? `，已排除 ${excluded.map((e) => e.countryNameZh).join('、')}` : ''}`,
          ui: blocks,
        };
      },
    },

    {
      name: 'present_interactive_ui',
      description: [
        '按当前行业、产品与市场特征，即时组合受控白名单内的通用结构化交互卡片（单次 1–3 块，勿超过 3 块，一次调用即可输出多张卡，切勿重复调用追加同一批卡片）。仅在专用业务工具无法覆盖复杂对比、可视化图表、行内批量填表或动态表单时调用。各核心组件精确 props 契约：',
        '- ComparisonMatrix: { title, subtitle?, selectAction?: "agent-choice", options: [{ key, title, badge?, recommended?, summary?, actionLabel?, payload? }](2–5项), criteria: [{ key, label, hint?, values: Record<optionKey, string|number|boolean|null>, highlightOptionKey? }] }',
        '- ChartBlock: { title, subtitle?, chartType: "bar"|"horizontal_bar"|"line"|"radar", unit?, primaryLegend?, secondaryLegend?, maxValue?, series: [{ label, value, secondaryValue?, hint?, highlight? }](2–12项) }',
        '- EditableTable: { title, subtitle?, allowAddRow?, submitAction?: "agent-table-submit", submitLabel?, contextPayload?, columns: [{ key, title, editable?, type?: "text"|"number"|"select"|"checkbox", options?: [{ value, label }], placeholder? }], rows: [Record<colKey, string|number|boolean|null>] }',
        '- SchemaForm: { title?, description?, submitAction?: "agent-form-submit", submitLabel?, contextPayload?, fields: [{ name, label, type: "text"|"textarea"|"number"|"select"|"multiselect"|"date"|"switch", required?, options?: [{ value, label }], placeholder?, defaultValue?, help? }] }',
        '- ActionBar: { actions: [{ action?: "agent-choice", label, style?: "primary"|"default"|"danger", payload? }] }',
        '- DataTable: { title?, columns: [{ key, title }], rows: [Record<colKey, scalar>], emptyText? }；KeyValueGrid: { title?, columns?, items: [{ label, value, hint? }] }；MetricRow: { metrics: [{ label, value, trend?, hint? }] }；ProgressSteps: { steps: [{ key, label, status, detail? }] }；Notice: { level: "info"|"success"|"warning"|"error", title?, content }。',
      ].join('\n'),
      inputSchema: z.object({
        summary: z.string().trim().min(1).max(200).optional().describe('一句话概括卡片展示目的'),
        blocks: z
          .array(
            z.object({
              component: z
                .enum([
                  'ComparisonMatrix',
                  'ChartBlock',
                  'EditableTable',
                  'SchemaForm',
                  'ActionBar',
                  'DataTable',
                  'KeyValueGrid',
                  'MetricRow',
                  'ProgressSteps',
                  'Notice',
                ])
                .describe('受控白名单内的通用组件名'),
              props: z.record(z.string(), z.unknown()).describe('严格对齐描述中对应组件的 props 对象'),
              purpose: z.string().trim().max(120).optional().describe('展示目的简述'),
            }),
          )
          .min(1)
          .max(3)
          .describe('1–3 个白名单通用 UI 卡片块（一次传齐本轮需要的 1–3 张卡片）'),
      }),
      riskLevel: 'read',
      approval: 'never',
      execute: async (_ctx, rawInput) => {
        const parsed = rawInput as {
          summary?: string;
          blocks: Array<{
            component:
              | 'ComparisonMatrix'
              | 'ChartBlock'
              | 'EditableTable'
              | 'SchemaForm'
              | 'ActionBar'
              | 'DataTable'
              | 'KeyValueGrid'
              | 'MetricRow'
              | 'ProgressSteps'
              | 'Notice';
            props: Record<string, unknown>;
            purpose?: string;
          }>;
        };

        const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
        const normalizeOptions = (rawOpts: unknown): Array<{ value: string; label: string }> | undefined => {
          if (!Array.isArray(rawOpts)) return undefined;
          return rawOpts
            .map((o) => {
              if (typeof o === 'string' || typeof o === 'number' || typeof o === 'boolean') {
                const s = String(o);
                return { value: s, label: s };
              }
              if (isRec(o)) {
                const value = String(o.value ?? o.key ?? o.label ?? '');
                const label = String(o.label ?? o.title ?? o.value ?? '');
                if (value) return { value, label: label || value };
              }
              return null;
            })
            .filter((x): x is { value: string; label: string } => x !== null);
        };

        const validatedBlocks: UiBlock[] = parsed.blocks.map((item, idx) => {
          const props: Record<string, unknown> = { ...item.props };

          // 兼容无害字段同义词并在严格 validateUiBlock 之前补齐安全默认动作名
          if (item.component === 'ComparisonMatrix') {
            if (!Array.isArray(props.options) && Array.isArray(props.columns)) {
              props.options = props.columns;
              delete props.columns;
            }
            if (!Array.isArray(props.criteria) && Array.isArray(props.rows)) {
              props.criteria = props.rows;
              delete props.rows;
            }
            if (Array.isArray(props.options)) {
              props.options = props.options.map((opt, oi) => {
                if (!isRec(opt)) return opt;
                const next: Record<string, unknown> = { ...opt };
                if (typeof next.key !== 'string' || !next.key) next.key = String(next.id ?? `opt_${oi + 1}`);
                if (typeof next.title !== 'string' || !next.title) {
                  if (typeof next.label === 'string' && next.label) next.title = next.label;
                  else if (typeof next.name === 'string' && next.name) next.title = next.name;
                }
                if (next.summary === undefined && typeof next.description === 'string') {
                  next.summary = next.description;
                }
                return next;
              });
            }
            if (Array.isArray(props.criteria)) {
              props.criteria = props.criteria.map((c, ci) => {
                if (!isRec(c)) return c;
                const next: Record<string, unknown> = { ...c };
                if (typeof next.key !== 'string' || !next.key) next.key = String(next.id ?? `dim_${ci + 1}`);
                if (typeof next.label !== 'string' || !next.label) {
                  if (typeof next.title === 'string' && next.title) next.label = next.title;
                  else if (typeof next.name === 'string' && next.name) next.label = next.name;
                }
                return next;
              });
            }
            if (typeof props.selectAction === 'string' && props.selectAction.trim().length === 0) {
              delete props.selectAction;
            } else if (props.selectAction === undefined && Array.isArray(props.options)) {
              const hasOptionAction = props.options.some((o) => isRec(o) && ('actionLabel' in o || 'payload' in o || 'recommended' in o));
              if (hasOptionAction) props.selectAction = 'agent-choice';
            }
          } else if (item.component === 'ChartBlock') {
            if (!props.chartType && typeof props.type === 'string') {
              const t = props.type.toLowerCase();
              props.chartType = t === 'hbar' || t === 'horizontal' ? 'horizontal_bar' : t;
              delete props.type;
            }
            if (!Array.isArray(props.series)) {
              if (Array.isArray(props.data)) {
                props.series = props.data;
                delete props.data;
              } else if (Array.isArray(props.points)) {
                props.series = props.points;
                delete props.points;
              }
            }
            if (Array.isArray(props.series)) {
              props.series = props.series.map((pt) => {
                if (!isRec(pt)) return pt;
                const next: Record<string, unknown> = { ...pt };
                if (typeof next.label !== 'string' || !next.label) {
                  const candidate = next.name ?? next.dimension ?? next.category ?? next.axis;
                  if (typeof candidate === 'string' && candidate) next.label = candidate;
                }
                if (typeof next.value !== 'number') {
                  const rawNum = next.value ?? next.score ?? next.y;
                  const parsedNum = typeof rawNum === 'string' ? Number(rawNum) : rawNum;
                  if (typeof parsedNum === 'number' && Number.isFinite(parsedNum)) next.value = parsedNum;
                }
                if (next.secondaryValue !== undefined && typeof next.secondaryValue !== 'number') {
                  const parsedSec = Number(next.secondaryValue);
                  if (Number.isFinite(parsedSec)) next.secondaryValue = parsedSec;
                }
                return next;
              });
            }
          } else if (item.component === 'EditableTable') {
            if (Array.isArray(props.columns)) {
              props.columns = props.columns.map((col, ci) => {
                if (!isRec(col)) return col;
                const next: Record<string, unknown> = { ...col };
                if (typeof next.key !== 'string' || !next.key) next.key = String(next.name ?? `col_${ci + 1}`);
                if (typeof next.title !== 'string' || !next.title) {
                  if (typeof next.label === 'string' && next.label) next.title = next.label;
                  else if (typeof next.name === 'string' && next.name) next.title = next.name;
                }
                if (next.options !== undefined) {
                  const normalized = normalizeOptions(next.options);
                  if (normalized) next.options = normalized;
                }
                return next;
              });
            }
            if (typeof props.submitAction !== 'string' || props.submitAction.trim().length === 0) {
              props.submitAction = 'agent-table-submit';
            }
          } else if (item.component === 'SchemaForm') {
            if (Array.isArray(props.fields)) {
              props.fields = props.fields.map((field, fi) => {
                if (!isRec(field)) return field;
                const next: Record<string, unknown> = { ...field };
                if (typeof next.name !== 'string' || !next.name) next.name = String(next.key ?? `field_${fi + 1}`);
                if (typeof next.label !== 'string' || !next.label) {
                  if (typeof next.title === 'string' && next.title) next.label = next.title;
                }
                if (next.options !== undefined) {
                  const normalized = normalizeOptions(next.options);
                  if (normalized) next.options = normalized;
                }
                return next;
              });
            }
            if (typeof props.submitAction !== 'string' || props.submitAction.trim().length === 0) {
              props.submitAction = 'agent-form-submit';
            }
          } else if (item.component === 'DataTable' && Array.isArray(props.columns)) {
            props.columns = props.columns.map((col, ci) => {
              if (!isRec(col)) return col;
              const next: Record<string, unknown> = { ...col };
              if (typeof next.key !== 'string' || !next.key) next.key = String(next.name ?? `col_${ci + 1}`);
              if (typeof next.title !== 'string' || !next.title) {
                if (typeof next.label === 'string' && next.label) next.title = next.label;
              }
              return next;
            });
          } else if (item.component === 'ActionBar' && Array.isArray(props.actions)) {
            props.actions = props.actions.map((act) => {
              if (!isRec(act)) return act;
              const actionName = typeof act.action === 'string' && act.action.trim().length > 0 ? act.action.trim() : 'agent-choice';
              const existingPayload = isRec(act.payload) ? act.payload : {};
              return {
                ...act,
                action: actionName,
                ...(actionName === 'agent-choice' && !existingPayload.choiceLabel && typeof act.label === 'string'
                  ? { payload: { ...existingPayload, choiceLabel: act.label } }
                  : {}),
              };
            });
          }

          const block = uiBlock(item.component, props, item.purpose ?? parsed.summary ?? '展示跨行业动态结构化卡片');
          const check = validateUiBlock(block);
          if (!check.ok) {
            throw new AppError(400, 'INVALID_UI_BLOCK', `第 ${idx + 1} 个卡片校验失败：${check.error}`);
          }
          return block;
        });

        const componentNames = validatedBlocks.map((b) => b.component).join('、');
        return {
          output: {
            renderedCount: validatedBlocks.length,
            components: validatedBlocks.map((b) => b.component),
          },
          summary: parsed.summary ?? `已呈现 ${validatedBlocks.length} 张结构化交互卡片（${componentNames}）`,
          ui: validatedBlocks,
        };
      },
    },
    ...createInvestigateTools(),
  ];
}

function tradeAssessmentUiBlocks(a: TradeCapabilityAssessment, companyId: string, threadId?: string): UiBlock[] {
  const isSichuan = (a.regionScope ?? 'SICHUAN') === 'SICHUAN';
  const qs = new URLSearchParams({ company: companyId, ...(threadId ? { thread: threadId } : {}) }).toString();
  const blocks: UiBlock[] = [
    uiBlock(
      'MetricRow',
      {
        metrics: [
          {
            label: '综合得分',
            value: `${a.totalScore} 分`,
            hint: `V${a.version} · ${a.mode === 'COMPLETE_WITH_SUPPLEMENT' ? '完整诊断' : '线上初诊'}`,
          },
          { label: '诊断分档', value: a.gradeLabel },
          { label: isSichuan ? '四川培育梯队' : '出口培育梯队', value: a.cultivationTierLabel },
          { label: '资料覆盖率', value: `${a.dataCoveragePct}%`, hint: `实证 ${a.evidenceCount} / 待补 ${a.missingCount}` },
        ],
      },
      '展示企业外贸能力评估核心指标',
    ),
  ];

  if (a.redlineTriggered) {
    blocks.push(
      uiBlock(
        'Notice',
        {
          level: 'error',
          title: '触发合规红线一票警示（分档封顶不超过 C 类）',
          content:
            a.redlineReason ??
            (isSichuan
              ? '存在出口管制或重大合规风险，请优先对接商务部门与成都海关核验。'
              : '存在出口管制或重大合规风险，请优先对接当地商务部门与海关核验。'),
        },
        '展示外贸能力评估合规红线警示',
      ),
    );
  } else if (a.mode === 'INITIAL_AUTO' && a.supplementQuestionsPending.length > 0) {
    blocks.push(
      uiBlock(
        'Notice',
        {
          level: 'warning',
          title: `当前为线上初诊（尚有 ${a.supplementQuestionsPending.length} 项组织/财务/实绩信息资料库未覆盖）`,
          content: `直接告诉我您的「年出口额、有无进出口权、外贸团队人数、产能富余度、资金账期承受度」，或点下方链接花 1 分钟完成 8 题快答，即可升级为完整版《一企一档》报告。`,
        },
        '提示补充快答升级完整诊断',
      ),
    );
  } else {
    blocks.push(
      uiBlock(
        'Notice',
        {
          level: 'success',
          title: `${a.gradeLabel} · ${a.firstOrderPath.label.split('（')[0]}`,
          content: a.firstOrderPath.rationale,
        },
        '展示完整诊断核心结论',
      ),
    );
  }

  blocks.push(
    uiBlock(
      'KeyValueGrid',
      {
        title: '三层递进诊断结论（潜力 → 能力 → 堵点）',
        columns: 1,
        items: [
          { label: '第一层 · 潜力评估', value: a.threeLayerDiagnosis.potency },
          { label: '第二层 · 能力评估', value: a.threeLayerDiagnosis.capability },
          { label: '第三层 · 堵点归因', value: a.threeLayerDiagnosis.bottleneckSummary },
          { label: isSichuan ? '归属四川产业' : '归属制造产业', value: `${a.industryLabel}（${a.industryFocus}）` },
          { label: '推荐首单路径', value: a.firstOrderPath.label },
        ],
      },
      '展示三层递进外贸诊断结论',
    ),
    uiBlock(
      'DataTable',
      {
        title: '六维「六力模型」加权评分明细',
        columns: [
          { key: 'label', title: '一级维度' },
          { key: 'weight', title: '行业权重' },
          { key: 'score', title: '维度得分' },
          { key: 'weighted', title: '加权分' },
          { key: 'summary', title: '诊断说明' },
        ],
        rows: a.dimensions.map((d) => ({
          label: d.label,
          weight: `${d.weight}%`,
          score: `${d.score} 分`,
          weighted: `${d.weightedScore.toFixed(1)}`,
          summary: d.summary,
        })),
      },
      '展示六力模型各维度得分',
    ),
    uiBlock(
      'DataTable',
      {
        title: isSichuan ? '核心堵点标签（T1–T8）与四川政企政策适配' : '核心堵点标签（T1–T8）与出口政策工具适配',
        columns: [
          { key: 'tag', title: '堵点标签' },
          { key: 'reason', title: '归因依据' },
          { key: 'policy', title: isSichuan ? '适配四川政策工具' : '适配出口政策工具' },
          { key: 'authority', title: '主管部门' },
        ],
        rows: a.bottlenecks.map((b) => ({
          tag: `${b.code} ${b.label.split('（')[0]}`,
          reason: b.evidenceReason,
          policy: b.policyTools[0] ?? '',
          authority: b.authorities.join(' / '),
        })),
      },
      '展示堵点与政策工具清单',
    ),
    uiBlock(
      'MarkdownText',
      {
        content: `[打开完整《企业外贸能力诊断报告》页面（含六维 SVG 雷达图、24 项取证明细、8 题快答升级与 PDF 打印导出）](/assessment?${qs})`,
      },
      '提供外贸能力诊断报告详情页入口',
    ),
  );
  return blocks;
}
