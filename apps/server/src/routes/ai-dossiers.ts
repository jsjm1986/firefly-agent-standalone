/**
 * 全链路 AI-First 作业档案 REST 路由：
 * 1. 企业画像契约与单条事实在线修订/锁改：
 *    - GET   /api/v1/companies/:companyId/profile/ai-contract
 *    - PUT   /api/v1/companies/:companyId/profile/ai-contract
 *    - PATCH /api/v1/companies/:companyId/claims/:claimId
 * 2. 全球市场分国 AI 作业打法：
 *    - GET   /api/v1/companies/:companyId/markets/playbooks
 *    - POST  /api/v1/companies/:companyId/markets/playbooks/compile
 *    - PUT   /api/v1/companies/:companyId/markets/playbooks
 * 3. 潜在客户单客 AI 作业档案 & 客户询盘报价 AI 预填：
 *    - GET   /api/v1/companies/:companyId/customers/:customerId/ai-brief
 *    - POST  /api/v1/companies/:companyId/customers/:customerId/ai-brief/compile
 *    - PUT   /api/v1/companies/:companyId/customers/:customerId/ai-brief
 *    - POST  /api/v1/companies/:companyId/customers/:customerId/quote-prefill
 * 4. 外贸能力评估 AI 执行护栏 & 8 题补充一键同步记忆：
 *    - GET   /api/v1/companies/:companyId/trade-assessment/directives
 *    - PUT   /api/v1/companies/:companyId/trade-assessment/directives
 *    - POST  /api/v1/companies/:companyId/trade-assessment/sync-memory
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AppError,
  PRODUCT_OFFERING_MODES,
  assessmentAiDirectivesPatchSchema,
  buyerAiBriefPatchSchema,
  buyerIntelRefreshBatchSchema,
  claimInlineUpdateSchema,
  companyAiProfilePatchSchema,
  frontierExploreRequestSchema,
  globalMarketPortfolioMutationSchema,
  marketAiPlaybookPatchSchema,
} from '@firefly/shared';
import {
  buildGlobalDiscoveryPlan,
  classifyInboundIntent,
  harvestGlobalBuyerSeeds,
  prefillQuoteFromRfq,
  quoteGap,
  type BuyerDnsResolver,
  type BuyerWebsiteReader,
  BuyerContactExtractor,
  type DeepSeekWebTools,
  type GlobalDiscoveryPlanInput,
} from '@firefly/domain';
import type { ChatProvider } from '@firefly/harness';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import type { EnrichmentClient } from '../workflows/enrichment-pipeline.js';
import type { WorkflowRunner } from '../workflows/runner.js';
import type { AnnounceDeps } from '../workflows/announce.js';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import { getCompanyAiProfile, updateCompanyAiProfile } from '../workflows/company-ai-profile.js';
import { scheduleProductSpecsAutoCompile } from '../workflows/dossier-automation.js';
import { compileMarketAiPlaybook, listMarketAiPlaybooks, updateMarketAiPlaybook } from '../workflows/market-ai-playbook.js';
import { compileBuyerAiBrief, getBuyerAiBrief, updateBuyerAiBrief } from '../workflows/buyer-ai-brief.js';
import {
  getBuyerIntelligence,
  listCompanyBuyerIntelligenceSummary,
  listIntelligenceDataSources,
  refreshBuyerIntelligence,
  refreshStaleCustomersBatch,
} from '../workflows/buyer-intelligence.js';
import {
  getAssessmentAiDirectives,
  syncAssessmentSupplementToMemory,
  updateAssessmentAiDirectives,
} from '../workflows/assessment-ai-directives.js';
import { getPriceCatalog } from '../workflows/autopilot.js';
import { buildMarketSearchAiContext, buildOutreachReplyAiContext } from '../workflows/ai-execution-context.js';
import { detectAiDossierConflicts, evaluateFullAutoReadiness } from '../workflows/autonomy-readiness.js';
import {
  type DiscoveryFrontierDeps,
  batchFrontierProspectAction,
  dismissFrontierPoolProspect,
  enrichFrontierPoolProspect,
  getMarketDiscoveryFrontier,
  listCompanyDiscoveryFrontiers,
  promoteFrontierPoolProspect,
  replanMarketDiscoveryFrontier,
  restoreFrontierPoolProspect,
  FRONTIER_EXPLORE_WORKFLOW,
  updateFrontierBlueprint,
} from '../workflows/discovery-frontier.js';
import { recommendCrossIndustryMarketsWithAi } from '../workflows/ai-demand-discovery.js';
import {
  createMemoryDataSourceHealthStore,
  mergeSourceHealth,
  probeDataSource,
  type DataSourceHealthStore,
} from '../workflows/data-source-probes.js';
import { qualificationStatusOf, buildQualificationDimsIndex } from '../workflows/qualification-status.js';
import {
  REGION_PRESET_PACKS,
  getGlobalMarketPortfolio,
  listPortfolioCountryStats,
  updateGlobalMarketPortfolio,
} from '../workflows/global-market-portfolio.js';

export type AiDossierRouteDeps = {
  repository: Repository;
  env: ServerEnv;
  dataSourceHealth?: DataSourceHealthStore;
  workflowRunner?: WorkflowRunner;
  chatProvider?: ChatProvider;
  websiteReader?: BuyerWebsiteReader;
  contactExtractor?: BuyerContactExtractor;
  dnsResolver?: BuyerDnsResolver;
  fetchFn?: typeof fetch;
  enrichmentClient?: EnrichmentClient;
  announce?: AnnounceDeps;
  deepseekWebTools?: DeepSeekWebTools;
  startContactInvestigation?: DiscoveryFrontierDeps['startContactInvestigation'];
};

export async function registerAiDossierRoutes(app: FastifyInstance, deps: AiDossierRouteDeps): Promise<void> {
  const companyParam = z.object({ companyId: z.string().uuid() });
  const claimParam = z.object({ companyId: z.string().uuid(), claimId: z.string().uuid() });
  const customerParam = z.object({ companyId: z.string().uuid(), customerId: z.string().uuid() });

  const requireCompany = async (user: Parameters<Repository['getCompany']>[0], companyId: string) => {
    const company = await deps.repository.getCompany(user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    return company;
  };

  /* ---------- 1. 企业画像 AI 作业契约 & 单条事实在线修订/锁改 ---------- */

  app.get('/api/v1/companies/:companyId/profile/ai-contract', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    return getCompanyAiProfile(deps.repository, request.user, companyId);
  });

  app.put('/api/v1/companies/:companyId/profile/ai-contract', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const patch = companyAiProfilePatchSchema.parse(request.body ?? {});
    const contract = await updateCompanyAiProfile(deps.repository, request.user, companyId, patch);
    return { ok: true, contract, message: '已保存并锁定企业画像 AI 作业契约' };
  });

  app.patch('/api/v1/companies/:companyId/claims/:claimId', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, claimId } = claimParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const patch = claimInlineUpdateSchema.parse(request.body ?? {});
    if (patch.status !== undefined && !['OWNER', 'ADMIN', 'REVIEWER'].includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', '仅企业负责人、管理员或审核员可修改企业事实核准状态');
    }
    const updated = await deps.repository.updateClaim(request.user, companyId, claimId, patch);
    if (!updated) throw new AppError(404, 'CLAIM_NOT_FOUND', '未找到该条企业事实');
    await deps.repository.appendAudit(request.user, {
      action: 'CLAIM_INLINE_UPDATED',
      entityType: 'claim',
      entityId: claimId,
      after: { status: updated.status, sensitive: updated.sensitive, locked: Boolean(updated.locked) },
    });
    if (updated.status === 'APPROVED') {
      scheduleProductSpecsAutoCompile(
        { repository: deps.repository, ...(deps.chatProvider ? { chatProvider: deps.chatProvider } : {}) },
        request.user,
        companyId,
      );
    }
    return { ok: true, claim: updated, message: updated.locked ? '已保存并锁定该条事实（重跑画像不覆盖）' : '已更新该条企业事实' };
  });

  /* ---------- 2. 全球市场分国 AI 作业打法 ---------- */

  app.get('/api/v1/companies/:companyId/markets/playbooks', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    return listMarketAiPlaybooks(deps.repository, request.user, companyId);
  });

  app.post('/api/v1/companies/:companyId/markets/playbooks/compile', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = z
      .object({
        productName: z.string().trim().min(1).max(160),
        countryCode: z.string().trim().min(2).max(8),
      })
      .parse(request.body ?? {});
    const playbook = await compileMarketAiPlaybook(deps, request.user, companyId, body.productName, body.countryCode);
    const list = await listMarketAiPlaybooks(deps.repository, request.user, companyId);
    return {
      ok: true,
      playbook,
      playbooks: list.playbooks,
      message: `已完成「${playbook.countryName} · ${playbook.productName}」AI 作业打法编译`,
    };
  });

  app.put('/api/v1/companies/:companyId/markets/playbooks', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const patch = marketAiPlaybookPatchSchema.parse(request.body ?? {});
    const playbook = await updateMarketAiPlaybook(deps.repository, request.user, companyId, patch);
    const list = await listMarketAiPlaybooks(deps.repository, request.user, companyId);
    return {
      ok: true,
      playbook,
      playbooks: list.playbooks,
      message: `已保存并锁定「${playbook.countryName} · ${playbook.productName}」AI 作业打法`,
    };
  });

  /* ---------- 3. 潜在客户单客 AI 作业档案 & 客户询盘报价 AI 预填 ---------- */

  app.get('/api/v1/companies/:companyId/customers/:customerId/ai-brief', { preHandler: authenticate }, async (request) => {
    const { companyId, customerId } = customerParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const [brief, customer] = await Promise.all([
      getBuyerAiBrief(deps.repository, request.user, companyId, customerId),
      deps.repository.getCustomer(request.user, customerId),
    ]);
    const communicationMemory = Array.isArray(customer?.profile['communicationMemory']) ? customer!.profile['communicationMemory'] : [];
    return { brief, communicationMemory };
  });

  app.post(
    '/api/v1/companies/:companyId/customers/:customerId/ai-brief/compile',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId, customerId } = customerParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const brief = await compileBuyerAiBrief(deps, request.user, companyId, customerId);
      return { ok: true, brief, message: `已完成「${brief.legalName}」单客 AI 作业档案编译` };
    },
  );

  app.put('/api/v1/companies/:companyId/customers/:customerId/ai-brief', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, customerId } = customerParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const patch = buyerAiBriefPatchSchema.parse(request.body ?? {});
    const brief = await updateBuyerAiBrief(deps.repository, request.user, companyId, customerId, patch);
    return { ok: true, brief, message: `已保存并锁定「${brief.legalName}」单客 AI 作业档案` };
  });

  app.post('/api/v1/companies/:companyId/customers/:customerId/quote-prefill', { preHandler: authenticate }, async (request) => {
    const { companyId, customerId } = customerParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const customer = await deps.repository.getCustomer(request.user, customerId);
    if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');

    const [catalog, conv, aiCtx] = await Promise.all([
      getPriceCatalog(deps.repository, request.user, companyId),
      deps.repository.getCustomerConversation(request.user, customerId),
      buildOutreachReplyAiContext(deps.repository, request.user, companyId, customerId).catch(() => null),
    ]);
    if (!catalog.length) {
      throw new AppError(409, 'PRICE_CATALOG_EMPTY', '尚未录入企业底价表，请先在「基础价目表」录入至少一款产品底价');
    }
    const messages = conv ? await deps.repository.listConversationMessages(request.user, conv.id) : [];
    const fallbackText = messages.findLast((m) => m.direction === 'INBOUND')?.originalText ?? '';
    if (!fallbackText.trim()) throw new AppError(409, 'RFQ_REQUIRED', '请补充客户本次询价的产品、数量与单位，或手动录入报价。');
    const intent = classifyInboundIntent(fallbackText);
    const today = new Date().toISOString().slice(0, 10);
    const prefill = prefillQuoteFromRfq(catalog, fallbackText, customerId, today, intent.rfq, aiCtx?.quoteOverrides);
    if (!prefill) {
      throw new AppError(409, 'PREFILL_NO_MATCH', quoteGap(catalog, fallbackText, intent.rfq) || '请核实报价条件。');
    }
    return {
      ok: true,
      prefill,
      buyerLanguage: aiCtx?.buyerBrief.preferredLanguage ?? 'English',
      quoteOverrides: aiCtx?.quoteOverrides ?? {},
      message: `已结合单客 AI 档案与市场商务护栏预填 ${prefill.product}（${prefill.term} ${prefill.currency}）报价草稿`,
    };
  });

  /* ---------- 4. 外贸能力评估 AI 执行护栏 & 8 题补充一键同步记忆 ---------- */

  app.get('/api/v1/companies/:companyId/trade-assessment/directives', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const directives = await getAssessmentAiDirectives(deps.repository, request.user, companyId);
    return { directives };
  });

  app.put('/api/v1/companies/:companyId/trade-assessment/directives', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const patch = assessmentAiDirectivesPatchSchema.parse(request.body ?? {});
    const directives = await updateAssessmentAiDirectives(deps.repository, request.user, companyId, patch);
    return { ok: true, directives, message: '已保存并锁定外贸能力评估 AI 执行护栏' };
  });

  app.post('/api/v1/companies/:companyId/trade-assessment/sync-memory', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const res = await syncAssessmentSupplementToMemory(deps.repository, request.user, companyId);
    return {
      ok: true,
      ...res,
      message: `已将 ${res.syncedCount} 条评估补充边界同步至企业 AI 经营记忆（人工锁定防覆盖）`,
    };
  });

  /* ---------- 5. 全自动就绪度体检 & 跨档案冲突扫描 ---------- */

  app.get('/api/v1/companies/:companyId/autonomy-readiness', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const readiness = await evaluateFullAutoReadiness(deps.repository, request.user, companyId);
    return { readiness };
  });

  app.get('/api/v1/companies/:companyId/ai-dossiers/conflicts', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const conflicts = await detectAiDossierConflicts(deps.repository, request.user, companyId);
    return { conflicts };
  });

  /* ---------- 6. 潜在客户多源权威情报与定期/即时保鲜 ---------- */

  const intelDeps = {
    repository: deps.repository,
    env: deps.env,
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
    ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
    ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
    ...(deps.enrichmentClient ? { enrichmentClient: deps.enrichmentClient } : {}),
    ...(deps.announce ? { announce: deps.announce } : {}),
    ...(deps.startContactInvestigation ? { startContactInvestigation: deps.startContactInvestigation } : {}),
  };

  const healthStore = deps.dataSourceHealth ?? createMemoryDataSourceHealthStore();

  app.get('/api/v1/companies/:companyId/intelligence/sources', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const health = await healthStore.listAll().catch(() => []);
    return { sources: mergeSourceHealth(listIntelligenceDataSources(deps.env), health) };
  });

  // BE-02 连通实测：对单个数据源执行零成本探针并落健康记录。失败也是事实，按 200 返回结果体。
  app.post(
    '/api/v1/companies/:companyId/intelligence/sources/:sourceKey/probe',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId } = companyParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const { sourceKey } = z.object({ sourceKey: z.string().min(1).max(60) }).parse(request.params);
      const known = listIntelligenceDataSources(deps.env).find((src) => src.key === sourceKey);
      if (!known) throw new AppError(404, 'NOT_FOUND', '未注册的数据源');
      const fetcher = (deps.fetchFn ?? fetch) as never;
      const outcome = await probeDataSource(sourceKey, deps.env, fetcher);
      const record = await healthStore.recordProbe(sourceKey, outcome, new Date().toISOString());
      return { outcome, health: record };
    },
  );

  app.get('/api/v1/companies/:companyId/customers/intelligence/summary', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    return listCompanyBuyerIntelligenceSummary(deps.repository, request.user, companyId);
  });

  app.get('/api/v1/companies/:companyId/customers/:customerId/intelligence', { preHandler: authenticate }, async (request) => {
    const { companyId, customerId } = customerParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const dossier = await getBuyerIntelligence(deps.repository, request.user, companyId, customerId);
    return { dossier };
  });

  app.post(
    '/api/v1/companies/:companyId/customers/:customerId/intelligence/refresh',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId, customerId } = customerParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const res = await refreshBuyerIntelligence(intelDeps, request.user, companyId, customerId, {
        trigger: 'manual',
        announceChanges: true,
      });
      return {
        ok: true,
        ...res,
        message: `已完成「${res.dossier.legalName}」多源权威情报刷新（权威分 ${res.dossier.authorityScore}/100，新增变更 ${res.changes.length} 项${res.addedChannels ? `，补充联系渠道 ${res.addedChannels} 条` : ''}）`,
      };
    },
  );

  app.post('/api/v1/companies/:companyId/intelligence/global-discovery-plan', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    const company = await requireCompany(request.user, companyId);
    const body = z
      .object({
        countryCode: z.string().trim().min(2).max(3),
        productName: z.string().trim().max(160).optional(),
        offeringMode: z.enum(PRODUCT_OFFERING_MODES).optional(),
        industryLabel: z.string().trim().max(100).optional(),
        buyerSegments: z.array(z.string().trim().min(1).max(80)).max(8).optional(),
        localKeywords: z.array(z.string().trim().min(1).max(80)).max(8).optional(),
        runLiveSeedScan: z.boolean().default(false),
      })
      .parse(request.body ?? {});

    const cc = body.countryCode.toUpperCase();
    const aiSearchCtx = await buildMarketSearchAiContext(deps.repository, request.user, companyId, {
      ...(body.productName ? { productName: body.productName } : {}),
      countryCodes: [cc],
    });
    const spec = aiSearchCtx.productSpec;
    const reqProdNorm = (body.productName ?? '').trim().toLowerCase();
    const reqIndNorm = (body.industryLabel ?? '').trim().toLowerCase();
    const specMatchesRequest = Boolean(
      spec &&
        (!reqProdNorm ||
          spec.productName.trim().toLowerCase().includes(reqProdNorm) ||
          reqProdNorm.includes(spec.productName.trim().toLowerCase())) &&
        (!body.offeringMode || spec.offeringMode === body.offeringMode) &&
        (!reqIndNorm ||
          spec.industryLabel.trim().toLowerCase().includes(reqIndNorm) ||
          reqIndNorm.includes(spec.industryLabel.trim().toLowerCase())),
    );
    const resolvedProduct = body.productName || spec?.productName || company.displayName || '主营产品';

    const planInput: GlobalDiscoveryPlanInput = {
      productName: resolvedProduct,
      offeringMode: body.offeringMode ?? (specMatchesRequest ? spec?.offeringMode : undefined),
      industryLabel: body.industryLabel ?? (specMatchesRequest ? spec?.industryLabel : undefined) ?? company.industry,
      countryCode: cc,
      buyerSegments: body.buyerSegments,
      targetBuyerRoles: specMatchesRequest ? aiSearchCtx.targetBuyerRoles : [],
      englishNames: specMatchesRequest ? (spec?.searchPack.englishNames ?? []) : [],
      positiveKeywords: specMatchesRequest ? (spec?.searchPack.positiveKeywords ?? []) : [],
      localKeywords: [...(body.localKeywords ?? []), ...(specMatchesRequest ? aiSearchCtx.localKeywords : [])],
      negativeKeywords: specMatchesRequest ? aiSearchCtx.negativeKeywords : [],
      excludedBuyerTypes: specMatchesRequest ? aiSearchCtx.excludedBuyerTypes : [],
      hsCodes: specMatchesRequest ? aiSearchCtx.hsCodes : [],
      cpvCodes: specMatchesRequest ? aiSearchCtx.cpvCodes : [],
      applications: specMatchesRequest ? (spec?.buyerIcp.applications ?? []) : [],
    };

    if (body.runLiveSeedScan) {
      if (!writeRoles.includes(request.user.role)) {
        throw new AppError(403, 'FORBIDDEN', '当前角色无权触发实时全网找客扫描');
      }
      const harvest = await harvestGlobalBuyerSeeds(planInput, {
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.deepseekWebTools ? { deepseekWebTools: deps.deepseekWebTools } : {}),
      });
      return { plan: harvest.plan, harvest };
    }

    const plan = buildGlobalDiscoveryPlan(planInput);
    return { plan };
  });

  app.post(
    '/api/v1/companies/:companyId/customers/intelligence/refresh-batch',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId } = companyParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const body = buyerIntelRefreshBatchSchema.parse(request.body ?? {});
      const res = await refreshStaleCustomersBatch(intelDeps, request.user, companyId, {
        ...(body.customerIds ? { customerIds: body.customerIds } : {}),
        onlyStale: body.onlyStale,
        limit: body.limit,
        trigger: 'manual',
      });
      const summary = await listCompanyBuyerIntelligenceSummary(deps.repository, request.user, companyId);
      return {
        ok: true,
        ...res,
        summary,
        message:
          res.refreshed > 0
            ? `已批量刷新 ${res.refreshed} 家潜在客户的权威情报档案${res.highAlertCustomers.length ? `（其中 ${res.highAlertCustomers.length} 家有重要动态或预警）` : ''}`
            : '当前所有潜在客户档案均在有效保鲜期内，暂无过期项需要刷新',
      };
    },
  );

  /* ---------- 7. 全球目标市场组合（249 国开放 + 全球自动滚动）与三维非重复勘探图谱 ---------- */

  app.get('/api/v1/companies/:companyId/market-portfolio', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const q = z.object({ productName: z.string().trim().max(160).optional() }).parse(request.query ?? {});
    const [portfolio, countryStats, recommendation] = await Promise.all([
      getGlobalMarketPortfolio(deps.repository, request.user, companyId),
      listPortfolioCountryStats(deps.repository, request.user, companyId),
      recommendCrossIndustryMarketsWithAi(deps.repository, request.user, companyId, deps.chatProvider, {
        ...(q.productName ? { productName: q.productName } : {}),
        forceRefresh: false,
        cacheOnly: true,
      }).catch(() => null),
    ]);
    return {
      portfolio,
      countryStats,
      recommendation,
      regionPacks: REGION_PRESET_PACKS,
    };
  });

  app.put('/api/v1/companies/:companyId/market-portfolio', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = globalMarketPortfolioMutationSchema.parse(request.body ?? {});
    const { portfolio, changedCodes, unknownInputs } = await updateGlobalMarketPortfolio(deps.repository, request.user, companyId, body, {
      ...(deps.chatProvider ? { chatProvider: deps.chatProvider } : {}),
    });
    const [countryStats, recommendation] = await Promise.all([
      listPortfolioCountryStats(deps.repository, request.user, companyId),
      recommendCrossIndustryMarketsWithAi(deps.repository, request.user, companyId, deps.chatProvider, {
        ...(body.productName ? { productName: body.productName } : {}),
        forceRefresh: false,
        cacheOnly: true,
      }).catch(() => null),
    ]);
    const activeCount = portfolio.entries.filter((e) => e.status === 'ACTIVE').length;
    return {
      ok: true,
      portfolio,
      countryStats,
      recommendation,
      changedCodes,
      unknownInputs,
      message:
        portfolio.rolloutMode === 'GLOBAL_AUTO'
          ? `已保存目标市场配置（全球自动滚动拓展 · 当前主攻 ${activeCount} 国）`
          : `已保存目标市场清单（当前主攻 ${activeCount} 国）`,
    };
  });

  const frontierDeps = {
    repository: deps.repository,
    env: deps.env,
    ...(deps.chatProvider ? { chatProvider: deps.chatProvider } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.dnsResolver ? { dnsResolver: deps.dnsResolver } : {}),
    ...(deps.websiteReader ? { websiteReader: deps.websiteReader } : {}),
    ...(deps.contactExtractor ? { contactExtractor: deps.contactExtractor } : {}),
    ...(deps.deepseekWebTools ? { deepseekWebTools: deps.deepseekWebTools } : {}),
    ...(deps.enrichmentClient ? { enrichmentClient: deps.enrichmentClient } : {}),
    ...(deps.announce ? { announce: deps.announce } : {}),
    ...(deps.startContactInvestigation ? { startContactInvestigation: deps.startContactInvestigation } : {}),
  };

  app.get('/api/v1/companies/:companyId/discovery/opportunities', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const q = z
      .object({
        productName: z.string().trim().max(160).optional(),
        offeringMode: z.enum(PRODUCT_OFFERING_MODES).optional(),
        industryLabel: z.string().trim().max(100).optional(),
      })
      .parse(request.query ?? {});
    const recommendation = await recommendCrossIndustryMarketsWithAi(deps.repository, request.user, companyId, deps.chatProvider, {
      ...q,
      forceRefresh: false,
      cacheOnly: true,
    });
    return { recommendation };
  });

  app.post(
    '/api/v1/companies/:companyId/discovery/opportunities/recommend',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId } = companyParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const body = z
        .object({
          productName: z.string().trim().max(160).optional(),
          offeringMode: z.enum(PRODUCT_OFFERING_MODES).optional(),
          industryLabel: z.string().trim().max(100).optional(),
          forceRefresh: z.boolean().default(true),
        })
        .parse(request.body ?? {});
      const recommendation = await recommendCrossIndustryMarketsWithAi(deps.repository, request.user, companyId, deps.chatProvider, body);
      return {
        ok: true,
        recommendation,
        message: `AI 已基于企业画像与产品推演出 ${recommendation.recommendedMarkets.length} 个优先目标出口国与潜在买方画像`,
      };
    },
  );

  app.get('/api/v1/companies/:companyId/discovery/frontiers', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const frontiers = await listCompanyDiscoveryFrontiers(deps.repository, request.user, companyId);
    return { frontiers };
  });

  app.get('/api/v1/companies/:companyId/discovery/frontier', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const q = z
      .object({
        countryCode: z.string().trim().min(2).max(3),
        productName: z.string().trim().max(160).optional(),
        offeringMode: z.enum(PRODUCT_OFFERING_MODES).optional(),
        industryLabel: z.string().trim().max(100).optional(),
      })
      .parse(request.query ?? {});
    const { frontier, prospects } = await getMarketDiscoveryFrontier(deps.repository, request.user, companyId, q, {
      chatProvider: deps.chatProvider,
      ensureAiBlueprint: false,
    });
    // 批次 B（方案 4.3）：统一资格状态随条目下发——市场页与托管/对话读同一份服务端事实
    // 批次 E（方案 7.1）：联查九维证据注入——与 workbench 同一份派生事实
    const qualificationDims = await buildQualificationDimsIndex(deps.repository, request.user, companyId).catch(() => new Map());
    return {
      frontier,
      prospects: prospects.map((item) => ({
        ...item,
        qualification: qualificationStatusOf({
          ...item,
          ...(item.qualificationId && qualificationDims.has(item.qualificationId)
            ? { qualificationDimensions: qualificationDims.get(item.qualificationId) }
            : {}),
        }),
      })),
    };
  });

  app.post('/api/v1/companies/:companyId/discovery/frontier/replan', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = z
      .object({
        countryCode: z.string().trim().min(2).max(3),
        productName: z.string().trim().max(160).optional(),
        offeringMode: z.enum(PRODUCT_OFFERING_MODES).optional(),
        industryLabel: z.string().trim().max(100).optional(),
      })
      .parse(request.body ?? {});
    const { frontier, prospects } = await replanMarketDiscoveryFrontier(frontierDeps, request.user, companyId, body);
    return {
      ok: true,
      frontier,
      prospects,
      message:
        frontier.aiBlueprint?.generatedBy === 'AI'
          ? `AI 已结合最新企业画像推演出 ${frontier.aiBlueprint.buyerArchetypes.length} 类下游需求买方与 ${frontier.slices.length} 个精准检索切片`
          : '已按最新产品口径刷新本国勘探图谱',
    };
  });

  app.post('/api/v1/companies/:companyId/discovery/frontier/explore', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = frontierExploreRequestSchema.parse(request.body ?? {});
    // durable 勘探（frontier_explore_round）：替代原同步内联执行——原路径 HTTP 长连分钟级等待、
    // 无任务身份、无法取消、关闭浏览器后执行沦为孤儿继续写库。前端轮询图谱轮次感知完成。
    if (!deps.workflowRunner) throw new AppError(503, 'WORKFLOW_UNAVAILABLE', '后台任务引擎不可用');
    const started = await deps.workflowRunner.startWorkflow(
      FRONTIER_EXPLORE_WORKFLOW,
      { ...body, companyId, userId: request.user.userId },
      { tenantId: request.user.tenantId },
    );
    return {
      ok: true,
      started: true,
      runId: started.runId,
      message: '勘探已在后台启动：进度可见、可随时取消，完成后候选池自动更新并在主对话如实汇报',
    };
  });

  const prospectActionSchema = z.object({ frontierKey: z.string().trim().min(3).max(120) });
  const prospectParam = z.object({ companyId: z.string().uuid(), prospectId: z.string().trim().min(3).max(64) });

  app.post(
    '/api/v1/companies/:companyId/discovery/frontier/prospects/:prospectId/enrich',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId, prospectId } = prospectParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const { frontierKey } = prospectActionSchema.parse(request.body ?? {});
      const res = await enrichFrontierPoolProspect(frontierDeps, request.user, companyId, frontierKey, prospectId);
      return {
        ok: true,
        ...res,
        message: `已完成「${res.prospect.legalName}」深度核验（权威分 ${res.prospect.authorityScore}/100${res.prospect.discoveredEmails?.length ? `，发现邮箱 ${res.prospect.discoveredEmails.length} 个` : ''}${res.prospect.lei ? `，LEI ${res.prospect.lei}` : ''}）`,
      };
    },
  );

  app.post(
    '/api/v1/companies/:companyId/discovery/frontier/prospects/:prospectId/promote',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId, prospectId } = prospectParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const { frontierKey } = prospectActionSchema.parse(request.body ?? {});
      const res = await promoteFrontierPoolProspect(frontierDeps, request.user, companyId, frontierKey, prospectId);
      return {
        ok: true,
        ...res,
        message:
          res.action === 'CREATE'
            ? `已将「${res.prospect.legalName}」正式导入客户工作台，并启动后台多源权威建档`
            : `「${res.prospect.legalName}」已在客户工作台中，已同步关联`,
      };
    },
  );

  app.post(
    '/api/v1/companies/:companyId/discovery/frontier/prospects/:prospectId/dismiss',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId, prospectId } = prospectParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const { frontierKey } = prospectActionSchema.parse(request.body ?? {});
      const res = await dismissFrontierPoolProspect(deps.repository, request.user, companyId, frontierKey, prospectId);
      return {
        ok: true,
        ...res,
        message: `已排重「${res.prospect.legalName}」并锁定其域名，后续探索将自动跳过（可随时在「已排重」中撤销恢复）`,
      };
    },
  );

  app.post(
    '/api/v1/companies/:companyId/discovery/frontier/prospects/:prospectId/restore',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId, prospectId } = prospectParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const { frontierKey } = prospectActionSchema.parse(request.body ?? {});
      const res = await restoreFrontierPoolProspect(deps.repository, request.user, companyId, frontierKey, prospectId);
      return {
        ok: true,
        ...res,
        message: `已撤销排重，将「${res.prospect.legalName}」恢复至潜在客户候选池`,
      };
    },
  );

  app.post(
    '/api/v1/companies/:companyId/discovery/frontier/prospects/batch',
    { preHandler: requireRole(...writeRoles) },
    async (request) => {
      const { companyId } = companyParam.parse(request.params);
      await requireCompany(request.user, companyId);
      const body = z
        .object({
          frontierKey: z.string().trim().min(3).max(120),
          action: z.enum(['enrich', 'promote', 'dismiss', 'restore']),
          prospectIds: z.array(z.string().trim().min(3).max(64)).min(1).max(30),
        })
        .parse(request.body ?? {});
      const res = await batchFrontierProspectAction(frontierDeps, request.user, companyId, body.frontierKey, body.prospectIds, body.action);
      const actionLabel =
        body.action === 'enrich'
          ? '深挖验真'
          : body.action === 'promote'
            ? '导入客户工作台'
            : body.action === 'dismiss'
              ? '排重'
              : '恢复候选';
      return {
        ok: true,
        ...res,
        message: `批量${actionLabel}完成：成功 ${res.succeeded} 家${res.failed ? `，失败 ${res.failed} 家（${res.failures[0]?.reason ?? '原因未知'}${res.failed > 1 ? ' 等' : ''}）` : ''}`,
      };
    },
  );

  app.put('/api/v1/companies/:companyId/discovery/frontier/blueprint', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = z
      .object({
        frontierKey: z.string().trim().min(3).max(120),
        clear: z.boolean().optional(),
        companyPositioning: z.string().trim().max(400).optional(),
        demandChainSummary: z.string().trim().max(400).optional(),
        competitorExclusionRules: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
        competitorNegativeTerms: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
      })
      .parse(request.body ?? {});
    const res = await updateFrontierBlueprint(deps.repository, request.user, companyId, body.frontierKey, {
      ...(body.clear ? { clear: true } : {}),
      ...(body.companyPositioning !== undefined ? { companyPositioning: body.companyPositioning } : {}),
      ...(body.demandChainSummary !== undefined ? { demandChainSummary: body.demandChainSummary } : {}),
      ...(body.competitorExclusionRules !== undefined ? { competitorExclusionRules: body.competitorExclusionRules } : {}),
      ...(body.competitorNegativeTerms !== undefined ? { competitorNegativeTerms: body.competitorNegativeTerms } : {}),
    });
    return {
      ok: true,
      ...res,
      message: body.clear ? '已清空当前 AI 需求蓝图，下次推演将重新生成' : '已保存并锁定本国 AI 需求蓝图口径',
    };
  });
}
