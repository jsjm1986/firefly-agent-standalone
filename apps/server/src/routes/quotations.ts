/**
 * 报价确定性 API —— 逐行对齐旧系统 routes/quotations.js 的报价部分。
 *
 * 服务端权威原则：客户端提交的总价、revision、tenantId、审批信息一概不信任；
 * 结构校验后由 domain/trade 引擎重算，ready 才允许写入不可变版本。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { AppError } from '@firefly/shared';
import { referenceRates } from '../workflows/reference-rates.js';
import { tradeCore } from '@firefly/domain';
import type { Principal, Repository } from '../db/types.js';
import { authenticate, requireRole } from '../auth/index.js';
import { withLiveSellerName } from '../lib/seller-name.js';

export type QuotationRoutesContext = {
  repository: Repository;
};

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

type StructuredError = {
  statusCode?: unknown;
  code?: unknown;
  message?: unknown;
  details?: unknown;
};

/** 旧路由的 safe()：domain/service 错误统一转为错误协议；本实现保留 details（问题清单不丢失）。 */
async function safe<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const row = error as StructuredError;
    if (typeof row?.statusCode === 'number') {
      throw new AppError(
        row.statusCode,
        typeof row.code === 'string' && row.code ? row.code : 'QUOTE_INPUT',
        typeof row.message === 'string' && row.message ? row.message : '报价参数无效，请核实数值和完整字段',
        row.details,
      );
    }
    throw error;
  }
}

function createQuoteStore(repository: Repository, opportunityId?: string): tradeCore.QuotationStore {
  return {
    createImmutable: async (args) => {
      let result: Awaited<ReturnType<Repository['createQuoteVersion']>>;
      try {
        result = await repository.createQuoteVersion({
          tenantId: args.tenantId,
          companyId: args.companyId,
          actorId: args.actorId,
          idempotencyKey: args.idempotencyKey,
          requestHash: opportunityId
            ? createHash('sha256')
                .update(args.requestHash + ':' + opportunityId)
                .digest('hex')
            : args.requestHash,
          candidate: { ...args.candidate, ...(opportunityId ? { opportunityId } : {}) },
        });
      } catch (error) {
        // 对齐旧生产实现 quotation-postgres.cjs：幂等冲突必须有稳定机器可读 code。
        // MemoryRepository 沿袭旧内存实现只带 statusCode=409，这里只补 code，不改变消息与状态。
        const row = error as { statusCode?: unknown; code?: unknown };
        if (row?.statusCode === 409 && typeof row.code !== 'string') {
          (error as { code?: string }).code = 'IDEMPOTENCY_CONFLICT';
        }
        throw error;
      }
      return { version: result.version as unknown as tradeCore.QuoteSnapshot, replayed: result.replayed };
    },
    get: async (tenantId, companyId, id) => {
      const found = (await repository.listQuoteVersions(tenantId, companyId)).find((item) => item.id === id);
      return (found as unknown as tradeCore.QuoteSnapshot | undefined) ?? null;
    },
    list: async (tenantId, companyId) =>
      (await repository.listQuoteVersions(tenantId, companyId)).map((item) => item as unknown as tradeCore.QuoteSnapshot),
  };
}

function createServiceRepository(repository: Repository): tradeCore.QuotationRepository {
  return {
    getCompany: async (principal, companyId) => {
      const company = await repository.getCompany(principal as Principal, companyId);
      return company as unknown as Awaited<ReturnType<tradeCore.QuotationRepository['getCompany']>>;
    },
    getCustomer: async (principal, customerId) => {
      const customer = await repository.getCustomer(principal as Principal, customerId);
      return customer as unknown as Awaited<ReturnType<tradeCore.QuotationRepository['getCustomer']>>;
    },
  };
}

/** 由 Repository 装配服务端权威报价 service；不旁路存储层。 */
export function createRepositoryQuotationService(
  repository: Repository,
  opportunityId?: string,
): ReturnType<typeof tradeCore.createQuotationService> {
  return tradeCore.createQuotationService({
    repository: createServiceRepository(repository),
    quotes: createQuoteStore(repository, opportunityId),
  });
}

export async function createWorkspaceQuote(
  repository: Repository,
  principal: Principal,
  companyId: string,
  body: unknown,
  idempotencyKey?: string,
) {
  const input = z.object({ opportunityId: z.string().uuid().optional(), customerId: z.string().optional() }).safeParse(body);
  if (!input.success && body && typeof body === 'object' && 'opportunityId' in body) throw input.error;
  const opportunityId = input.data?.opportunityId;
  if (opportunityId) {
    const opportunity = await repository.getOpportunity(principal, opportunityId);
    if (!opportunity || opportunity.companyId !== companyId) throw notFound('商机');
    if (opportunity.customerId !== input.data?.customerId)
      throw new AppError(422, 'QUOTE_OPPORTUNITY_MISMATCH', '报价客户必须与所选商机一致');
  }
  const service = createRepositoryQuotationService(repository, opportunityId);
  return safe(() => service.createVersion(principal, companyId, body, idempotencyKey));
}

export async function registerQuotationRoutes(app: FastifyInstance, context: QuotationRoutesContext): Promise<void> {
  const repository = context.repository;
  const service = createRepositoryQuotationService(repository);
  const base = '/api/v1/companies/:companyId/quotations';
  const write = requireRole('OWNER', 'ADMIN', 'OPERATOR');
  const companyId = (value: unknown): string => z.object({ companyId: z.string().uuid() }).parse(value).companyId;

  app.get(base + '/reference-rates', { preHandler: authenticate }, async (request) => {
    const id = companyId(request.params);
    if (!(await repository.getCompany(request.user, id))) throw notFound('企业');
    const { currency, date } = z.object({ currency: z.string().length(3), date: z.string().length(10) }).parse(request.query);
    return referenceRates(currency, date);
  });
  app.get(`${base}/template`, { preHandler: authenticate }, async (request) => {
    const id = companyId(request.params);
    if (!(await repository.getCompany(request.user, id))) throw notFound('企业');
    const query = z.object({ example: z.string().optional(), customerId: z.string().optional() }).parse(request.query ?? {});
    let template = tradeCore.makeQuote();
    if (query.example === '1') {
      const customer = await repository.getCustomer(request.user, z.string().uuid().parse(query.customerId));
      if (
        !customer ||
        customer.companyId !== id ||
        !(customer.profile?.['sourceType'] === 'EXERCISE' || customer.domain?.endsWith('.invalid'))
      )
        throw notFound('演练客户');
      template = tradeCore.demo();
      template.customerId = customer.id;
    }
    return {
      template,
      terms: [...Object.keys(tradeCore.terms), 'SERVICE'],
      currencies: Object.keys(tradeCore.currencies),
      bases: tradeCore.bases,
    };
  });

  app.post(`${base}/calculate`, { preHandler: write, bodyLimit: 131_072 }, async (request) => ({
    calculation: await safe(() => service.calculate(request.user, companyId(request.params), request.body)),
  }));

  app.post(base, { preHandler: write, bodyLimit: 131_072 }, async (request, reply) => {
    const header = request.headers['idempotency-key'];
    const idempotencyKey = typeof header === 'string' ? header : undefined;
    const id = companyId(request.params);
    const result = await createWorkspaceQuote(repository, request.user, id, request.body, idempotencyKey);
    // 幂等重放不产生新版本，也不重复记审计。
    if (!result.replayed) {
      await repository.appendAudit(request.user, {
        action: 'quote_version.created',
        entityType: 'quote_version',
        entityId: result.version.id,
        after: {
          companyId: id,
          revision: result.version.revision,
          total: result.version.result.computedTotal,
          currency: result.version.input.currency,
        },
      });
    }
    return reply.code(result.replayed ? 200 : 201).send(result);
  });

  app.get(base, { preHandler: authenticate }, async (request) => ({
    items: (await safe(() => service.listVersions(request.user, companyId(request.params)))).map((quote) => ({
      id: quote.id,
      revision: quote.revision,
      customer: quote.customer,
      total: quote.result.computedTotal,
      currency: quote.input.currency,
      term: quote.input.term,
      createdAt: quote.createdAt,
      simulation: quote.input.simulation,
    })),
  }));

  app.get(`${base}/:id`, { preHandler: authenticate }, async (request) => {
    const cid = companyId(request.params);
    const version = await safe(() =>
      service.getVersion(
        request.user,
        cid,
        z
          .string()
          .uuid()
          .parse((request.params as Record<string, unknown>)['id']),
      ),
    );
    // 注册事实读时投射：外文注册名现值覆盖快照署名——web 预览/详情与 PDF 链同一份真。
    const company = await repository.getCompany(request.user, cid);
    return { version: withLiveSellerName(version, company) };
  });
}
