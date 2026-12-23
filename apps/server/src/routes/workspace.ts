import { registerWorkbench } from './workbench.js';
import { licensedFor } from '../env.js';
import { careStatus, careRequest, changeCare } from '../workflows/care-plan.js';
import { buyerFiles, buyerFileQuery, buyerReviewSchema, reviewBuyerFile } from '../workflows/buyer-files.js';
import { detectFactConflicts, batchReviewIds } from '../db/fact-conflicts.js';
import { reviewRelationships } from '../workflows/relationship-care.js';
import {
  addProcurementReference,
  referenceRequest,
  procurementWatches,
  changeWatch,
  watchRequest,
} from '../workflows/procurement-watch.js';
import { conversationForWork } from '../workflows/customer-queue.js';
import { contactPolicies, preferenceRequest, preparePreference, savePreference } from '../db/contact-policy.js';
import { customerDevelopment } from '../workflows/customer-development.js';
import { enterpriseBrief } from '../workflows/enterprise-brief.js';
import { resolveCompanyScope } from '../tools/company-scope.js';
import { profileGaps, researchProgress } from '../workflows/business-state.js';
/**
 * 工作区聚合 API：一次打开工作区、租户成员、集成状态、账单摘要。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, readProcurementFindings, type BusinessGuide } from '@firefly/shared';
import type { AgentRuntime } from '@firefly/harness';
import { integrations } from '@firefly/domain';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { businessGuide } from '../workflows/business-guide.js';
import { MATERIALS_WORKFLOW, MATERIALS_REVIEW_STEP, type MaterialsReview, materialsInput } from '../workflows/source-intake.js';
import type { WorkflowRunner } from '../workflows/runner.js';
import { buyerPlans, changeBuyerPlan, planRequest, prepareBuyerPlan } from '../workflows/buyer-plan.js';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';

/** 工作区内嵌会话消息上限：每会话仅携带最近 50 条，防止大租户工作区快照膨胀。 */
export const WORKSPACE_MESSAGE_CAP = 50;

async function workspaceBundle(repository: Repository, principal: Parameters<Repository['listCompanies']>[0], companyId?: string) {
  const companies = await repository.listCompanies(principal);
  const company = companyId ? await repository.getCompany(principal, companyId) : companies.length === 1 ? companies[0] : null;
  if (!company) return { company: null, companies };
  const [
    sources,
    profile,
    marketAnalyses,
    discoveryJobs,
    customers,
    conversations,
    followUps,
    opportunities,
    contentProjects,
    review,
    quoteVersions,
    members,
    audit,
    { blocked },
  ] = await Promise.all([
    repository.listSources(principal, company.id),
    repository.getLatestProfile(principal, company.id),
    repository.listMarketAnalyses(principal, company.id),
    repository.listCompanyDiscoveryJobs(principal, company.id),
    repository.listCustomers(principal, company.id),
    repository.listConversations(principal, company.id),
    repository.listFollowUpPlans(principal, company.id),
    repository.listOpportunities(principal, company.id),
    repository.listContentProjects(principal, company.id),
    repository.getLatestReviewSnapshot(principal, company.id),
    repository.listQuoteVersions(principal.tenantId, company.id),
    repository.listTenantMembers(principal),
    repository.listAudit(principal, 50),
    contactPolicies(repository, principal, company.id),
  ]);
  const claims = profile ? await repository.listClaims(principal, profile.id) : [];
  // 统一会话页需要内嵌消息：单条批量查询替代逐会话 N+1，每会话在 SQL 层截断到最近
  // WORKSPACE_MESSAGE_CAP 条（非内存切片），并携带 messageCount 总数与 hasMore 标志
  //（大租户膨胀防护；完整时间线走会话端点按需加载）。
  const recentMessages = await repository.listRecentConversationMessages(
    principal,
    conversations.map((conversation) => conversation.id),
    WORKSPACE_MESSAGE_CAP,
  );
  const conversationsWithMessages = conversations.map((conversation) => {
    const bucket = recentMessages.get(conversation.id) ?? { messages: [], total: 0 };
    return {
      ...conversationForWork(conversation, bucket.messages.at(-1)),
      messages: bucket.messages,
      messageCount: bucket.total,
      hasMore: bucket.total > WORKSPACE_MESSAGE_CAP,
    };
  });
  const latestDiscovery = discoveryJobs[0] ?? null;
  const discoveryLeads = latestDiscovery ? await repository.listDiscoveryLeads(principal, latestDiscovery.id) : [];
  // 最新市场报告 = 版本号最高者（不能依赖 listMarketAnalyses 返回顺序，更不能取 .at(-1) 最低版本）。
  const latestMarketAnalysis = marketAnalyses.reduce<(typeof marketAnalyses)[number] | null>(
    (best, row) => (best === null || row.version > best.version ? row : best),
    null,
  );
  return {
    progress: await researchProgress(repository, principal, company.id),
    company,
    companies,
    sources,
    profile,
    claims,
    factConflicts: detectFactConflicts(claims),
    batchReviewIds: batchReviewIds(claims),
    marketAnalyses,
    latestMarketAnalysis,
    discoveryJobs,
    latestDiscovery,
    discoveryLeads,
    customers: customers.map((c) => (blocked.has(c.id) ? { ...c, restriction: blocked.get(c.id) } : c)),
    conversations: conversationsWithMessages,
    followUps,
    opportunities,
    contentProjects,
    review,
    quoteVersions,
    members,
    audit,
  };
}

export async function registerWorkspaceRoutes(
  app: FastifyInstance,
  context: {
    env: ServerEnv;
    repository: Repository;
    runtime: Pick<AgentRuntime<never>, 'getThread' | 'listEvents'>;
    chatProvider?: import('@firefly/harness').ChatProvider;
    workflowRunner: WorkflowRunner;
  },
): Promise<void> {
  const repository = context.repository;
  registerWorkbench(app, repository, context.chatProvider);

  app.get('/api/v1/workspace/companies', { preHandler: authenticate }, async (request) => {
    // 平台操作员名册投影：前端据此露出平台后台入口（闸本体在服务端，此为呈现提示）。
    const operators = context.env.PLATFORM_OPERATOR_EMAILS.split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    return {
      role: request.user.role,
      platformOperator: operators.includes(request.user.email.toLowerCase()),
      companies: (await repository.listCompanies(request.user)).map((c) => ({ id: c.id, name: c.displayName || c.legalName })),
    };
  });

  app.get('/api/v1/workspace/brief', { preHandler: authenticate }, async (request) => {
    const input = z.object({ companyId: z.string().uuid().optional() }).parse(request.query ?? {});
    return enterpriseBrief(repository, request.user, await resolveCompanyScope(repository, request.user, input));
  });

  app.get('/api/v1/workspace/buyer-batches/:jobId', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.query);
    const { jobId } = z.object({ jobId: z.string().uuid() }).parse(request.params);
    const job = await repository.getDiscoveryJob(request.user, jobId);
    if (!job || job.companyId !== companyId) throw new AppError(404, 'JOB_NOT_FOUND', '当前企业下没有这批候选');
    const leads = await repository.listDiscoveryLeads(request.user, jobId);
    const simulated = ['simulated', 'curated-demo'].includes(job.modelMode);
    return {
      leads: leads.map(({ id, legalName, buyerType, evidence, profile }) => {
        const quality = z
          .object({ identity: z.string().optional(), procurement: z.string().optional() })
          .safeParse(profile['sourceQuality']).data;
        const checked = evidence.filter((e) => e.verifiedAt && e.sourceExcerpt);
        const source = checked.find((e) => e.evidenceType === 'PURCHASE_SIGNAL') ?? checked[0];
        const identity = quality?.identity === 'SOURCE_CHECKED';
        const signal =
          quality?.procurement === 'RECENT'
            ? '近期采购线索，需确认需求'
            : quality?.procurement === 'HISTORICAL_OR_UNDATED'
              ? '历史线索或日期不明'
              : quality?.procurement === 'NOTICE_REVIEW_REQUIRED'
                ? '公告进度待核对'
                : '采购意向待核实';
        return {
          id,
          legalName,
          buyerType,
          findings: simulated ? [] : readProcurementFindings(profile['procurementResearch']),
          status: simulated ? '模拟候选' : (identity ? '已对照企业主体' : '企业主体待核实') + ' · ' + signal,
          reason: simulated ? '仅用于体验流程' : (source?.sourceExcerpt?.slice(0, 260) ?? '尚无可核对的原文，请先补查企业官网或登记信息。'),
          source: simulated ? '' : (source?.sourceUrl ?? evidence[0]?.sourceUrl ?? ''),
          checked: Boolean(source) && !simulated,
        };
      }),
    };
  });

  app.post('/api/v1/workspace/contact-preference', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, confirm, ...input } = preferenceRequest
      .extend({ companyId: z.string().uuid(), confirm: z.boolean() })
      .strict()
      .parse(request.body);
    await resolveCompanyScope(repository, request.user, { companyId });
    if (!confirm) return preparePreference(repository, request.user, companyId, input);
    return savePreference(repository, request.user, companyId, input);
  });

  app.get('/api/v1/workspace/development', { preHandler: authenticate }, async (request) => {
    const input = z.object({ companyId: z.string().uuid().optional() }).parse(request.query);
    const id = await resolveCompanyScope(repository, request.user, input);
    const development = await customerDevelopment(repository, request.user, id);
    const page = await buyerFiles(repository, request.user, id, { limit: 1 }, development);
    return { ...development, buyerFileDue: page.due };
  });

  app.get('/api/v1/workspace/buyer-files', { preHandler: authenticate }, async (request) => {
    const { companyId, ...filters } = buyerFileQuery
      .extend({
        companyId: z.uuid().optional(),
        limit: z.coerce.number().int().min(1).max(20).optional(),
        offset: z.coerce.number().int().nonnegative().optional(),
        dueOnly: z
          .enum(['true', 'false', '0', '1'])
          .optional()
          .transform((v) => v === 'true' || v === '1'),
      })
      .strict()
      .parse(request.query);
    const id = await resolveCompanyScope(repository, request.user, { companyId });
    return buyerFiles(repository, request.user, id, filters);
  });
  app.post('/api/v1/workspace/buyer-files/review', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, ...input } = buyerReviewSchema.extend({ companyId: z.uuid().optional() }).strict().parse(request.body);
    const id = await resolveCompanyScope(repository, request.user, { companyId });
    return { item: await reviewBuyerFile(repository, request.user, id, input) };
  });

  app.get('/api/v1/workspace/relationship-care', { preHandler: authenticate }, async (request) => {
    const query = z.object({ companyId: z.uuid().optional(), preview: z.enum(['1']).optional() }).parse(request.query);
    const id = await resolveCompanyScope(repository, request.user, query);
    const plan = await careStatus(repository, request.user, id);
    return {
      plan,
      enabled: !!context.workflowRunner.persistent,
      ...(query.preview ? { preview: await reviewRelationships(repository, request.user, id, { limit: plan.limit }) } : {}),
    };
  });
  app.post('/api/v1/workspace/relationship-care', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, ...input } = careRequest
      .extend({ companyId: z.uuid(), revision: z.number().int().nonnegative() })
      .strict()
      .parse(request.body);
    await resolveCompanyScope(repository, request.user, { companyId });
    return { plan: await changeCare(repository, context.workflowRunner, request.user, companyId, input) };
  });
  app.get('/api/v1/workspace/procurement-watches', { preHandler: authenticate }, async (request) => {
    const input = z.object({ companyId: z.uuid().optional() }).parse(request.query);
    const id = await resolveCompanyScope(repository, request.user, input);
    return {
      licensedEnabled: licensedFor(context.env, request.user.tenantId),
      mailboxEnabled: !!context.env.HUNTER_API_KEY && context.env.MODEL_PROVIDER !== 'fake',
      enabled: Boolean(context.workflowRunner.persistent),
      items: await procurementWatches(repository, request.user, id),
    };
  });

  app.post('/api/v1/workspace/procurement-watches/references', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, ...input } = referenceRequest.extend({ companyId: z.uuid() }).strict().parse(request.body);
    await resolveCompanyScope(repository, request.user, { companyId });
    return { plan: await addProcurementReference(repository, request.user, companyId, input) };
  });
  app.post('/api/v1/workspace/procurement-watches', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, ...input } = watchRequest
      .extend({ companyId: z.uuid(), revision: z.number().int().nonnegative() })
      .strict()
      .parse(request.body);
    await resolveCompanyScope(repository, request.user, { companyId });
    return {
      plan: await changeWatch(
        repository,
        context.workflowRunner,
        request.user,
        companyId,
        input,
        !!context.env.HUNTER_API_KEY && context.env.MODEL_PROVIDER !== 'fake',
        licensedFor(context.env, request.user.tenantId),
      ),
    };
  });

  app.get('/api/v1/workspace/buyer-plans', { preHandler: authenticate }, async (request) => {
    const input = z.object({ companyId: z.string().uuid() }).parse(request.query);
    const id = await resolveCompanyScope(repository, request.user, input);
    return { enabled: Boolean(context.workflowRunner.persistent), plans: await buyerPlans(repository, request.user, id) };
  });

  app.post('/api/v1/workspace/buyer-plans', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, confirm, ...input } = planRequest
      .extend({ companyId: z.string().uuid(), confirm: z.boolean() })
      .strict()
      .parse(request.body);
    await resolveCompanyScope(repository, request.user, { companyId });
    if (!confirm) {
      const { userId: _, activation: __, ...preview } = await prepareBuyerPlan(repository, request.user, companyId, input);
      return { preview };
    }
    return { plan: await changeBuyerPlan(repository, context.workflowRunner, request.user, companyId, input) };
  });

  app.get('/api/v1/workspace/next-step', { preHandler: authenticate }, async (request): Promise<BusinessGuide> => {
    const { companyId, threadId, customerId, intent, later } = z
      .object({
        later: z.literal('1').optional(),
        companyId: z.string().uuid().optional(),
        threadId: z.string().uuid().optional(),
        customerId: z.string().uuid().optional(),
        intent: z.enum(['prepare-reply', 'prepare-outreach']).optional(),
      })
      .parse(request.query ?? {});
    const principal = request.user;
    const thread = threadId ? await context.runtime.getThread(threadId) : null;
    if (threadId && (!thread || thread.tenantId !== principal.tenantId)) throw new AppError(404, 'THREAD_NOT_FOUND', '会话不存在');
    const scopedId = thread?.companyId ?? companyId;
    const companies = scopedId ? [] : await repository.listCompanies(principal);
    const company = scopedId ? await repository.getCompany(principal, scopedId) : companies.length === 1 ? companies[0]! : null;
    if (scopedId && !company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    if (companyId && company?.id !== companyId) throw new AppError(404, 'COMPANY_NOT_FOUND', '此对话中的企业不存在');
    if (thread && thread.status !== 'archived') {
      const blocks = (await context.runtime.listEvents(thread.id)).filter((event) => event.type === 'ui_block').reverse();
      const latestIntake = blocks.find(
        ({ payload }) => (payload['block'] as { component?: string } | undefined)?.component === 'SourceIntake',
      );
      const block = latestIntake?.payload['block'] as { id: string; props: { runId: string } } | undefined;
      if (block) {
        const run = await context.workflowRunner.queryRun(block.props.runId).catch(() => null);
        const input = materialsInput.safeParse(run?.input);
        if (
          run?.workflow === MATERIALS_WORKFLOW &&
          run.tenantId === principal.tenantId &&
          input.success &&
          input.data.threadId === thread.id &&
          ['queued', 'running', 'waiting', 'sleeping'].includes(run.status)
        ) {
          const review =
            run.status === 'waiting' && thread.companyId && company
              ? ((await context.workflowRunner.readCheckpoint?.(run.runId, MATERIALS_REVIEW_STEP)) as MaterialsReview | undefined)
              : undefined;
          const direct =
            review &&
            company &&
            review.entries.some((e) => e.state === 'ready') &&
            review.entries.every((e) => ['ready', 'duplicate'].includes(e.state)) &&
            review.suggestedNames.length <= 1 &&
            review.suggestedNames.every((name) => [company.legalName, company.displayName].includes(name));
          return {
            ...(company ? { companyId: company.id } : {}),
            title: run.status === 'waiting' ? '确认资料归属' : '正在整理企业资料',
            detail:
              run.status === 'waiting'
                ? direct
                  ? '请核对「' + input.data.filename + '」是否属于「' + company!.displayName + '」。可直接回复“确认入库”。'
                  : '请打开资料任务，核对文件、企业名称和未读出的内容后再入库。'
                : '资料已收到。读完后，助手会请你核对文件及本方企业归属。',
            action: { kind: 'focus', blockId: block.id, label: '查看资料任务', ...(direct ? { intakeRevision: review.revision } : {}) },
          };
        }
      }
      if (company && !intent && !later && writeRoles.includes(principal.role)) {
        const cards = blocks.flatMap((e) => {
          const b = e.payload['block'] as { component?: string; id: string; props: { runId?: string } } | undefined;
          return b?.component === 'ProfileClarification' && b.props?.runId ? [b] : [];
        });
        if (cards.length) {
          const [profile, { remaining }] = await Promise.all([
            repository.getLatestProfile(principal, company.id),
            profileGaps(repository, principal, company.id),
          ]);
          const current = remaining.find(
            ({ data }) => data['threadId'] === thread.id && data['status'] === 'OPEN' && data['profileId'] === profile?.id,
          );
          const card = current && cards.find((c) => c.props.runId === current.data['runId']);
          if (card && current)
            return {
              companyId: company.id,
              title: '补充当前画像',
              detail: String(current.data['question']),
              action: { kind: 'focus', blockId: card.id, label: '查看问题和选项' },
            };
        }
      }
    }
    return businessGuide(repository, principal, {
      company,
      later: later === '1',
      companyOptions: companies,
      ...(threadId ? { threadId } : {}),
      ...(customerId && intent ? { customerId, intent } : {}),
    });
  });

  app.post('/api/v1/workspace/open', { preHandler: authenticate }, async (request) => {
    const body = z.object({ companyId: z.string().optional() }).parse(request.body ?? {});
    if (body.companyId && !(await repository.getCompany(request.user, body.companyId)))
      throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    return workspaceBundle(repository, request.user, body.companyId);
  });

  app.get('/api/v1/companies/:companyId/workspace/summary', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string() }).parse(request.params);
    const bundle = await workspaceBundle(repository, request.user, companyId);
    if (!bundle.company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const customers = 'customers' in bundle ? bundle.customers : [];
    return {
      company: bundle.company,
      metrics: {
        sources: 'sources' in bundle ? bundle.sources.length : 0,
        customers: customers.length,
        conversations: 'conversations' in bundle ? bundle.conversations.length : 0,
        openFollowUps: 'followUps' in bundle ? bundle.followUps.filter((item) => item.status === 'OPEN').length : 0,
        opportunities: 'opportunities' in bundle ? bundle.opportunities.length : 0,
        pendingClaims: 'claims' in bundle ? bundle.claims.filter((item) => !['APPROVED', 'REJECTED'].includes(item.status)).length : 0,
      },
      latest: {
        profile: 'profile' in bundle ? bundle.profile : null,
        marketAnalysis: 'latestMarketAnalysis' in bundle ? bundle.latestMarketAnalysis : null,
        discovery: 'latestDiscovery' in bundle ? bundle.latestDiscovery : null,
        review: 'review' in bundle ? bundle.review : null,
      },
    };
  });

  /* 注册事实更正：foreignTradeName 是单证与拟稿署名的确定性事实源（严禁音译的护栏）。
   * 建档时可能缺失或误植——没有更正通道就意味着错误签名永远钉在正式单证上。
   * 仅限 OWNER/ADMIN：注册名是法人级事实，不是业务员级输入。 */
  app.patch('/api/v1/companies/:companyId/registry', { preHandler: requireRole('OWNER', 'ADMIN') }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const body = z
      .object({ foreignTradeName: z.union([z.string().trim().min(1, '请输入对外贸易外文注册名').max(200), z.null()]) })
      .parse(request.body);
    const updated = await repository.updateCompanyRegistry(request.user, companyId, { foreignTradeName: body.foreignTradeName });
    if (!updated) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    await repository.appendAudit(request.user, {
      action: 'company.registry_updated',
      entityType: 'company',
      entityId: companyId,
      after: { foreignTradeName: body.foreignTradeName },
    });
    return { company: updated };
  });

  app.get('/api/v1/companies/:companyId/integrations', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string() }).parse(request.params);
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const [records, email, archiveRecords] = await Promise.all([
      repository.listWorkspaceRecords(request.user, companyId, 'INTEGRATION'),
      repository.getEmailConnection(request.user, companyId),
      repository.listWorkspaceRecords(request.user, companyId, 'WITS_ARCHIVE'),
    ]);
    return {
      integrations: integrations(
        context.env,
        records,
        email,
        Boolean(context.env.ZOHO_CLIENT_ID && context.env.ZOHO_CLIENT_SECRET),
        archiveRecords.length > 0,
      ),
    };
  });

  app.get('/api/v1/tenant/members', { preHandler: authenticate }, async (request) => ({
    members: await repository.listTenantMembers(request.user),
  }));

  // 对齐旧 companies.js：任何已登录角色均可创建企业（仅 authenticate，不做角色收紧），
  // 审计动作沿用旧小写点分格式 'company.created'。
  app.post('/api/v1/companies', { preHandler: authenticate }, async (request, reply) => {
    const body = z
      .object({
        legalName: z.string().trim().min(2).max(200),
        displayName: z.string().trim().min(2).max(100),
        countryCode: z.string().length(2).optional(),
        industry: z.string().max(100).optional(),
        websiteUrl: z.string().url().optional(),
      })
      .parse(request.body);
    const company = await repository.createCompany(request.user, body);
    await repository.appendAudit(request.user, { action: 'company.created', entityType: 'company', entityId: company.id, after: company });
    return reply.code(201).send({ company });
  });
}
