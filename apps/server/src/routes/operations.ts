import { researchProgress } from '../workflows/business-state.js';
import { getGlobalMarketPortfolio } from '../workflows/global-market-portfolio.js';
/**
 * 确定性运营端点（P1）：开发会话、套餐/订单、安玻案例准备、十步旅程聚合。
 * 路径语义对齐旧系统 routes/auth.js、billing.js、workspace-desk.js、companies.js。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { PLAN_CATALOG, prepareAnbo } from '@firefly/domain';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';

export type OperationRoutesContext = {
  env: ServerEnv;
  repository: Repository;
};

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

const devSessionSchema = z.object({
  tenantId: z.string().uuid().default('11111111-1111-4111-8111-111111111111'),
  tenantName: z.string().min(1).max(100).default('四川安玻电力'),
  userId: z.string().uuid().default('22222222-2222-4222-8222-222222222222'),
  email: z.string().email().default('owner@anbo.example'),
  role: z.enum(['OWNER', 'ADMIN', 'OPERATOR', 'REVIEWER', 'VIEWER']).default('OWNER'),
});
const orderSchema = z.object({
  planCode: z.enum(['STARTER', 'GROWTH', 'SCALE']),
  billingCycle: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']),
});

function addJourneyState(steps: Array<{ completed: boolean; [key: string]: unknown }>) {
  const currentIndex = steps.findIndex((step) => !step.completed);
  return steps.map((step, index) => ({
    ...step,
    status: step.completed ? 'DONE' : index === currentIndex ? 'CURRENT' : 'LOCKED',
  }));
}

export async function registerOperationRoutes(app: FastifyInstance, context: OperationRoutesContext): Promise<void> {
  const repository = context.repository;

  app.post('/api/v1/auth/dev-session', async (request) => {
    if (!context.env.DEV_LOGIN_ENABLED || context.env.NODE_ENV === 'production') {
      throw new AppError(404, 'NOT_FOUND', '接口不存在');
    }
    const body = devSessionSchema.parse(request.body ?? {});
    const principal = { tenantId: body.tenantId, userId: body.userId, email: body.email, role: body.role };
    if (context.env.FIREFLY_PRIVATE_TENANT_ID && principal.tenantId === context.env.FIREFLY_PRIVATE_TENANT_ID) {
      throw new AppError(403, 'CREDENTIALS_REQUIRED', '请使用企业账户登录');
    }
    await repository.bootstrapPrincipal(principal, body.tenantName);
    await repository.ensureTrialSubscription(principal, context.env.TRIAL_DAYS);
    return { token: app.jwt.sign(principal, { expiresIn: '8h' }), principal, warning: 'development-only token' };
  });

  // 套餐目录任何情况都返回完整四档（TRIAL/STARTER/GROWTH/SCALE）：定价页在两种模式下
  // 都需要目录渲染；是否可购买由 pricingStatus/localTestMode 标志与下单 409 共同表达。
  app.get('/api/v1/billing/plans', async () => ({
    items: Object.values(PLAN_CATALOG),
    billingCycles: ['MONTHLY', 'QUARTERLY', 'YEARLY'],
    pricingStatus: context.env.BILLING_ENFORCEMENT_ENABLED ? 'OWNER_CONFIGURATION_REQUIRED' : 'LOCAL_TEST_DISABLED',
    paymentStatus: 'NOT_CONNECTED',
    localTestMode: !context.env.BILLING_ENFORCEMENT_ENABLED,
  }));

  app.post('/api/v1/billing/orders', { preHandler: requireRole('OWNER') }, async (request, reply) => {
    if (!context.env.BILLING_ENFORCEMENT_ENABLED) {
      throw new AppError(409, 'BILLING_DISABLED_IN_LOCAL_TEST', '本地自测已开放全部功能，不需要订阅');
    }
    const body = orderSchema.parse(request.body);
    const order = await repository.createBillingOrder(request.user, body);
    await repository.appendAudit(request.user, {
      action: 'billing_order.created',
      entityType: 'billing_order',
      entityId: order.id,
      requestId: request.id,
      after: { ...body, status: order.status, amountCnyFen: null },
    });
    return reply.code(201).send({
      order,
      nextStep: 'CONFIGURE_PRICE_AND_PAYMENT',
      paymentInitiated: false,
      warning: '尚未配置正式售价与微信/支付宝商户参数，本订单不会自动扣款或激活订阅',
    });
  });

  app.post('/api/v1/companies/:companyId/case-study/prepare', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw notFound('企业');
    return prepareAnbo(repository as never, request.user as never, company as never);
  });

  app.get('/api/v1/companies/:companyId/journey-status', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw notFound('企业');
    const [sources, profile, discoveryJobs, customers, conversations, followUpPlans, opportunities, review] = await Promise.all([
      repository.listSources(request.user, companyId),
      repository.getLatestProfile(request.user, companyId),
      repository.listCompanyDiscoveryJobs(request.user, companyId),
      repository.listCustomers(request.user, companyId),
      repository.listConversations(request.user, companyId),
      repository.listFollowUpPlans(request.user, companyId),
      repository.listOpportunities(request.user, companyId),
      repository.getLatestReviewSnapshot(request.user, companyId),
    ]);
    const claims = profile ? await repository.listClaims(request.user, profile.id) : [];
    const [progress, marketPortfolio] = await Promise.all([
      researchProgress(repository, request.user, companyId),
      getGlobalMarketPortfolio(repository, request.user, companyId).catch(() => null),
    ]);
    const portfolioActive = (marketPortfolio?.entries ?? []).filter((e) => e.status === 'ACTIVE');
    const portfolioGlobalAuto = marketPortfolio?.rolloutMode === 'GLOBAL_AUTO';
    const market = progress.markets.find((m) => m.active.length) ?? progress.markets[0];
    const marketDetail = portfolioGlobalAuto
      ? portfolioActive.length
        ? `全球自动滚动拓展 · 当前重点 ${portfolioActive
            .slice(0, 4)
            .map((e) => e.countryNameZh)
            .join('、')}`
        : '已开启全球自动滚动拓展'
      : portfolioActive.length
        ? `已选定 ${portfolioActive
            .slice(0, 4)
            .map((e) => e.countryNameZh)
            .join('、')}${portfolioActive.length > 4 ? ` 等 ${portfolioActive.length} 国` : ''}`
        : !market
          ? '等待研究或自由添加目标国'
          : market.active.length
            ? '已确认 ' + market.active.join('、')
            : market.eligible.length
              ? '已有可比较市场，请确认开发范围'
              : market.countries.map((row) => row.code + ' ' + row.reason).join('，') || '已有报告，需补充市场证据';
    const approvedClaimCount = claims.filter((claim) => claim.status === 'APPROVED').length;
    const outreachDrafts: Awaited<ReturnType<Repository['listOutreachDrafts']>> = [];
    for (let i = 0; i < customers.length; i += 6) {
      const batch = customers.slice(i, i + 6);
      const chunks = await Promise.all(batch.map((customer) => repository.listOutreachDrafts(request.user, customer.id)));
      for (const rows of chunks) outreachDrafts.push(...rows);
    }
    const executedOutreachCount = outreachDrafts.filter((draft) => draft.status === 'EXECUTED').length;
    const inboundConversationCount = conversations.filter((conversation) => conversation.latestInboundAt !== null).length;
    const activeCountries = new Map(progress.markets.filter((m) => m.active.length).map((m) => [m.reportId, new Set(m.active)]));
    const activeJobs = discoveryJobs.filter((job) => job.status === 'COMPLETED' && activeCountries.has(job.marketAnalysisId));
    let discoveryCount = 0;
    for (let i = 0; i < activeJobs.length; i += 6) {
      const batch = activeJobs.slice(i, i + 6);
      const counts = await Promise.all(
        batch.map(async (job) => {
          const countries = activeCountries.get(job.marketAnalysisId)!;
          const leads = await repository.listDiscoveryLeads(request.user, job.id);
          return leads.filter((lead) => countries.has(lead.countryCode)).length;
        }),
      );
      discoveryCount += counts.reduce((total, count) => total + count, 0);
    }
    const steps = addJourneyState([
      { code: 'LOGIN', label: '登录', view: 'profile', completed: true, count: 1, detail: '租户身份已验证' },
      {
        code: 'PROFILE',
        label: '企业画像',
        view: 'profile',
        completed: progress.profileReady,
        count: approvedClaimCount,
        detail: `${sources.filter((source) => source.status === 'READY').length} 份资料 · ${approvedClaimCount} 条已批准事实`,
      },
      {
        code: 'MARKET',
        label: '市场分析',
        view: 'market',
        completed: progress.marketReady || portfolioActive.length > 0 || portfolioGlobalAuto,
        count: Math.max(progress.markets.length, portfolioActive.length),
        detail: marketDetail,
      },
      {
        code: 'DISCOVERY',
        label: '精准获客',
        view: 'discovery',
        completed: progress.marketReady && discoveryCount > 0,
        count: discoveryCount,
        detail: `${discoveryCount} 家有证据的候选企业`,
      },
      {
        code: 'CUSTOMER',
        label: '客户入库',
        view: 'library',
        completed: customers.length > 0,
        count: customers.length,
        detail: `${customers.length} 家客户档案`,
      },
      {
        code: 'OUTREACH',
        label: '人工触达',
        view: 'outreach',
        completed: executedOutreachCount > 0,
        count: executedOutreachCount,
        detail: `${executedOutreachCount} 次已人工确认执行`,
      },
      {
        code: 'CONVERSATION',
        label: '客户回复',
        view: 'inbox',
        completed: inboundConversationCount > 0,
        count: inboundConversationCount,
        detail: `${inboundConversationCount} 个会话已有真实导入回复`,
      },
      {
        code: 'FOLLOW_UP',
        label: '智能跟进',
        view: 'follow',
        completed: followUpPlans.length > 0,
        count: followUpPlans.length,
        detail: `${followUpPlans.length} 个有记录的跟进计划`,
      },
      {
        code: 'OPPORTUNITY',
        label: '商机协同',
        view: 'opportunity',
        completed: opportunities.length > 0,
        count: opportunities.length,
        detail: `${opportunities.length} 个商机`,
      },
      {
        code: 'REVIEW',
        label: '全链路复盘',
        view: 'review',
        completed: review !== null,
        count: review ? 1 : 0,
        detail: review ? `已生成 ${review.periodStart.slice(0, 10)} 至 ${review.periodEnd.slice(0, 10)} 复盘` : '等待生成复盘',
      },
    ]);
    const next = (steps.find((step) => step.status === 'CURRENT') ?? steps.at(-1)!) as Record<string, unknown> & { completed: boolean };
    return {
      companyId,
      completedSteps: steps.filter((step) => step.completed).length,
      totalSteps: steps.length,
      steps,
      nextAction: {
        code: next['code'],
        label: next.completed ? '查看最新复盘' : `继续：${String(next['label'] ?? '')}`,
        view: next['view'],
        detail: next['detail'],
      },
      externalExecutionMode: 'MANUAL_COPY',
    };
  });
}
