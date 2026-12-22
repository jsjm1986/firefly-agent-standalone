/**
 * 客户经营看板聚合 —— 逐行对齐旧系统 `customer-workspace.js` 的 `GET customer-portfolio`。
 *
 * 聚合维度：queue（domain account-queue 七态）/view/assignee/batch/country/source/status/search
 * 筛选 + queues/summary/groups 统计 + 分页； urgency 排序与原样保留。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { loadCustomerQueue } from '../workflows/customer-queue.js';
import { accountQueues, directory } from '@firefly/domain';
import type { CustomerContact, Principal, Repository } from '../db/types.js';
import { authenticate } from '../auth/index.js';

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

const portfolioQuery = z.object({
  queue: z.enum(accountQueues).optional(),
  assignee: z.union([z.literal('me'), z.string().uuid()]).optional(),
  view: z.enum(['ALL', 'NEEDS_ACTION', 'INACTIVE', 'ACTIVE_OPPORTUNITY', 'NURTURING']).default('ALL'),
  batch: z.string().min(1).max(160).optional(),
  country: z.string().length(2).optional(),
  source: z.enum(['OWN', 'DISCOVERY', 'EXERCISE']).optional(),
  status: z.string().max(40).optional(),
  search: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(10).max(100).default(20),
});

const rec = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export type CustomerPortfolioContext = {
  repository: Repository;
};

export async function registerCustomerPortfolioRoutes(app: FastifyInstance, context: CustomerPortfolioContext): Promise<void> {
  const repository = context.repository;

  app.get('/api/v1/companies/:companyId/customer-portfolio', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const query = portfolioQuery.parse(request.query ?? {});
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const principal: Principal = request.user;
    const [customers, queue] = await Promise.all([
      repository.listCustomers(principal, companyId),
      loadCustomerQueue(repository, principal, companyId),
    ]);
    const rows = customers.map((customer) => {
      const { conversation, lastMessage: latestMessage, opportunity, followUp, action: work, now, restriction } = queue(customer);
      const activityCandidates = [
        customer.updatedAt,
        customer.createdAt,
        latestMessage?.occurredAt,
        opportunity?.updatedAt,
        followUp?.updatedAt,
      ].filter(Boolean) as string[];
      const lastActivityAt = activityCandidates.sort().at(-1) ?? customer.createdAt;
      const daysInactive = Math.max(0, Math.floor((now - new Date(lastActivityAt).getTime()) / 86_400_000));
      const rowProfile = rec(customer.profile);
      const rowOrigins = arr(rowProfile['researchOrigins']) as Array<Record<string, unknown>>;
      const batches = rowOrigins
        .map((origin) => ({
          jobId: typeof origin['jobId'] === 'string' ? (origin['jobId'] as string) : null,
          label:
            typeof origin['batchLabel'] === 'string'
              ? (origin['batchLabel'] as string)
              : typeof origin['jobId'] === 'string'
                ? (origin['jobId'] as string)
                : null,
          collectedAt: typeof origin['collectedAt'] === 'string' ? (origin['collectedAt'] as string) : null,
          automatic: origin['automatic'] === true,
        }))
        .filter((b): b is { jobId: string; label: string; collectedAt: string | null; automatic: boolean } => Boolean(b.jobId));
      return {
        customer,
        work,
        lastActivityAt,
        daysInactive,
        batches,
        needsAction: !restriction && (['FOLLOW', 'REPLY'].includes(work.queue) || (customer.status === 'ACTIVE' && daysInactive >= 14)),
        latestMessage: latestMessage
          ? { direction: latestMessage.direction, channelType: latestMessage.channelType, chineseText: latestMessage.chineseText }
          : null,
        conversationState: conversation?.state ?? null,
        opportunity: opportunity
          ? {
              id: opportunity.id,
              title: opportunity.title,
              stage: opportunity.stage,
              status: opportunity.status,
              nextStep: opportunity.sellerNextStep,
              nextStepAt: opportunity.nextStepAt,
            }
          : null,
        followUp: followUp
          ? {
              id: followUp.id,
              status: followUp.status,
              priority: followUp.priority,
              dueAt: followUp.dueAt,
              recommendedAction: followUp.recommendedAction,
            }
          : null,
      };
    });
    const normalizedSearch = query.search.toLowerCase();
    const eligible = rows.filter((row) => {
      if (query.assignee && row.customer.ownerUserId !== (query.assignee === 'me' ? principal.userId : query.assignee)) return false;
      const profile = rec(row.customer.profile);
      const origins = arr(profile['researchOrigins']) as Array<Record<string, unknown>>;
      if (query.batch && !origins.some((origin) => origin['jobId'] === query.batch || origin['batchId'] === query.batch)) return false;
      const customer = row.customer;
      const own = profile['sourceType'] === 'OWN' || arr(profile['intakeReferences']).length > 0;
      const example = profile['sourceType'] === 'EXERCISE' || profile['dataStatus'] === 'CURATED_DEMO';
      if ((query.country && query.country !== customer.countryCode) || (query.status && query.status !== customer.status)) return false;
      if (
        (query.source === 'OWN' && !own) ||
        (query.source === 'EXERCISE' && !example) ||
        (query.source === 'DISCOVERY' && (example || (!customer.sourceLeadId && !origins.length)))
      )
        return false;
      const searchFields = [
        customer.legalName,
        customer.countryCode,
        directory.find((place) => place.code === customer.countryCode)?.name,
        profile['marketScope'],
        profile['sourceLabel'],
        customer.buyerType,
        customer.domain,
        customer.nextAction,
        ...customer.contacts.flatMap((contact: CustomerContact) => [contact.fullName, contact.email, contact.jobTitle]),
        ...(customer.tags || []),
      ];
      if (normalizedSearch && !searchFields.filter(Boolean).join(' ').toLowerCase().includes(normalizedSearch)) return false;
      if (query.view === 'NEEDS_ACTION') return row.needsAction;
      if (query.view === 'INACTIVE') return row.daysInactive >= 30;
      if (query.view === 'ACTIVE_OPPORTUNITY') return Boolean(row.opportunity && ['ACTIVE', 'ON_HOLD'].includes(row.opportunity.status));
      if (query.view === 'NURTURING') return row.customer.status === 'NURTURING';
      return true;
    });
    const urgency = ['REPLY', 'FOLLOW', 'FIRST_TOUCH', 'VERIFY', 'OPPORTUNITY', 'ENGAGED', 'CLOSED'];
    const filtered = eligible
      .filter((row) => !query.queue || row.work.queue === query.queue)
      .sort(
        (a, b) =>
          urgency.indexOf(a.work.queue) - urgency.indexOf(b.work.queue) ||
          (a.work.dueAt && b.work.dueAt ? Date.parse(a.work.dueAt) - Date.parse(b.work.dueAt) : 0) ||
          b.lastActivityAt.localeCompare(a.lastActivityAt),
      );
    const queues = Object.fromEntries(accountQueues.map((key) => [key, eligible.filter((row) => row.work.queue === key).length]));
    const start = (query.page - 1) * query.pageSize;
    const groupCount = (key: (row: (typeof rows)[number]) => string | null | undefined) =>
      [...rows.reduce((map, row) => map.set(key(row), (map.get(key(row)) ?? 0) + 1), new Map<string | null | undefined, number>())]
        .map(([name, count]) => ({ name: name || '未分类', count }))
        .sort((a, b) => b.count - a.count);
    return {
      queues,
      eligibleTotal: eligible.length,
      items: filtered.slice(start, start + query.pageSize),
      total: filtered.length,
      page: query.page,
      pageSize: query.pageSize,
      summary: {
        // 不变量：视图 tab 计数必须等于该视图实际呈现行数（ALL 视图含演练数据），
        // 与下方 needsAction 等兄弟计数同口径；真实客户口径归 enterprise-brief 等业务面，不属于筛选 tab。
        all: rows.length,
        needsAction: rows.filter((row) => row.needsAction).length,
        inactive: rows.filter((row) => row.daysInactive >= 30).length,
        activeOpportunities: rows.filter((row) => row.opportunity && ['ACTIVE', 'ON_HOLD'].includes(row.opportunity.status)).length,
        nurturing: rows.filter((row) => row.customer.status === 'NURTURING').length,
      },
      groups: {
        country: groupCount((row) => row.customer.countryCode),
        buyerType: groupCount((row) => row.customer.buyerType),
        status: groupCount((row) => row.customer.status),
      },
      // 批次血缘汇总（BE-00 入池纪律配套的审查入口）：去重后的入池批次清单，
      // 供前端过滤器枚举——每条含展示标签与归属客户数、最近入池时间。
      batches: [
        ...rows
          .flatMap((row) => row.batches)
          .reduce((map, b) => {
            const prev = map.get(b.jobId);
            map.set(b.jobId, {
              jobId: b.jobId,
              label: b.label,
              count: (prev?.count ?? 0) + 1,
              automatic: prev?.automatic || b.automatic,
              latestAt:
                !prev?.latestAt || (b.collectedAt && b.collectedAt > prev.latestAt)
                  ? (b.collectedAt ?? prev?.latestAt ?? null)
                  : prev.latestAt,
            });
            return map;
          }, new Map<string, { jobId: string; label: string; count: number; automatic: boolean; latestAt: string | null }>())
          .values(),
      ].sort((a, b) => (b.latestAt ?? '').localeCompare(a.latestAt ?? '')),
    };
  });
}
