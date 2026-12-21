import { listDigitalAssets, saveDigitalAsset } from '../workflows/digital-assets.js';
import { isExerciseCustomer } from '../db/customer-counting.js';
import { customerSalesPlan, salesContext } from '../workflows/sales-decision.js';
import { outreachOutcomes, salesUnlocks } from '../workflows/sales-loop.js';
import { responseStrategy } from '../workflows/response-strategy.js';
import { loadBusinessClaims } from '../db/profile-facts.js';
import type { ChatProvider } from '@firefly/harness';
import { adviseStages, customerImportSchema, runCustomerImport } from '../workflows/customer-import.js';
import { requireRole, writeRoles } from '../auth/index.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, normalizeCustomerStage, readProcurementFindings, type ProspectPoolItem } from '@firefly/shared';
import { authenticate } from '../auth/index.js';
import type { Repository, DiscoveryLeadMatch } from '../db/types.js';
import { contactPolicies } from '../db/contact-policy.js';
import { PROSPECT_POOL_KIND } from '../workflows/discovery-frontier.js';
import { qualificationStatusOf, buildQualificationDimsIndex } from '../workflows/qualification-status.js';

const originSchema = z.object({ assessment: z.object({ procurementResearch: z.unknown() }) });
function research(profile: Record<string, unknown>) {
  const history = Array.isArray(profile['researchOrigins']) ? profile['researchOrigins'] : [];
  const entries = [
    ...readProcurementFindings(profile['procurementResearch']),
    ...history.flatMap((item) => {
      const assessment = originSchema.safeParse(item);
      return assessment.success ? readProcurementFindings(assessment.data.assessment.procurementResearch) : [];
    }),
  ].sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt));
  const seen = new Set<string>();
  return entries.filter((f) => {
    const key = JSON.stringify([f.sourceUrl, f.kind, f.name, f.email, f.purpose]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 工作台只取汇总及列表所需字段，不下发内部记录、凭据及所有客户的完整聊天历史。
export function registerWorkbench(app: FastifyInstance, repository: Repository, chat?: ChatProvider) {
  const assets = '/api/v1/companies/:companyId/digital-assets';
  const params = z.object({ companyId: z.string().uuid() });
  app.get(assets, { preHandler: authenticate }, async (req) => ({
    items: await listDigitalAssets(repository, req.user, params.parse(req.params).companyId),
  }));
  app.put(assets, { preHandler: requireRole(...writeRoles) }, async (req) => ({
    item: await saveDigitalAsset(repository, req.user, params.parse(req.params).companyId, req.body),
  }));
  app.post('/api/v1/companies/:companyId/customers/import-suggestions', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const p = request.user;
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    if (!(await repository.getCompany(p, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const notes = z
      .array(z.object({ row: z.number().int().min(1).max(500), note: z.string().trim().min(1).max(500) }))
      .min(1)
      .max(25)
      .parse(request.body);
    if (!chat) throw new AppError(503, 'AI_DISABLED', '未配置模型，请按已有建议核对。');
    try {
      const items = await adviseStages(chat, notes);
      await repository.appendAudit(p, {
        action: 'CUSTOMER_IMPORT_SUGGESTED',
        entityType: 'company',
        entityId: companyId,
        after: { rows: notes.length, matched: items.length },
      });
      return { items };
    } catch {
      throw new AppError(503, 'AI_UNAVAILABLE', '暂未取得可靠建议，已保留原有阶段，请手动核对。');
    }
  });

  app.post('/api/v1/companies/:companyId/customers/import', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const p = request.user;
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    if (!(await repository.getCompany(p, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const input = customerImportSchema.parse(request.body);
    const items = await runCustomerImport(repository, p, companyId, input);
    return { items, preview: input.preview };
  });
  function leadPage(leads: DiscoveryLeadMatch[]) {
    return {
      leadTotal: leads[0]?.total ?? 0,
      leads: leads
        .filter(({ lead }) => lead.status !== 'REJECTED')
        .map(({ lead, product, modelMode }) => ({
          id: lead.id,
          jobId: lead.discoveryJobId,
          identityPending: z.object({ identity: z.literal('TO_CONFIRM') }).safeParse(lead.profile['sourceQuality']).success,
          product,
          modelMode,
          legalName: lead.legalName,
          countryCode: lead.countryCode,
          buyerType: lead.buyerType,
          domain: lead.domain,
          contacts: lead.contacts,
          procurement: research(lead.profile),
          score: lead.fitScore,
          evidence: lead.evidence.slice(0, 12),
          // FE-09④：AI 需求依据只在证据锚定成功时存在（锚定链保证 aiEvidenceQuote 逐字出自取证原文），
          // 缺失时不下发——获客页按文档「无证据留空」，绝不回退原始摘录冒充需求依据。
          ...(typeof lead.profile['aiDemandReason'] === 'string' && lead.profile['aiDemandReason']
            ? {
                aiDemandReason: lead.profile['aiDemandReason'],
                ...(typeof lead.profile['aiEvidenceQuote'] === 'string' ? { aiEvidenceQuote: lead.profile['aiEvidenceQuote'] } : {}),
              }
            : {}),
          status: lead.status,
        })),
    };
  }
  app.get('/api/v1/companies/:companyId/workbench/leads', { preHandler: authenticate }, async (request) => {
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const { offset } = z.object({ offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).parse(request.query);
    if (!(await repository.getCompany(request.user, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    return leadPage(
      await repository.searchDiscoveryLeads(request.user, companyId, { limit: 100, activeWithTotal: true, perProduct: true, offset }),
    );
  });
  app.get('/api/v1/companies/:companyId/workbench', { preHandler: authenticate }, async (request) => {
    const p = request.user;
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await repository.getCompany(p, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const [
      customers,
      channels,
      conversations,
      quotes,
      orders,
      leads,
      pools,
      opportunities,
      { blocked },
      sources,
      claims,
      qualificationDims,
    ] = await Promise.all([
      repository.listCustomers(p, companyId),
      repository.listCompanyChannels(p, companyId),
      repository.listConversations(p, companyId),
      repository.listQuoteVersions(p.tenantId, companyId),
      repository.listWorkspaceRecords(p, companyId, 'TRADE_ORDER'),
      repository.searchDiscoveryLeads(p, companyId, { limit: 100, activeWithTotal: true, perProduct: true }).then(leadPage),
      repository.listWorkspaceRecords(p, companyId, PROSPECT_POOL_KIND),
      repository.listOpportunities(p, companyId),
      contactPolicies(repository, p, companyId),
      repository.listSources(p, companyId),
      loadBusinessClaims(repository, p, companyId),
      // 批次 E（方案 7.1）：调查记录随快照联查——qualificationId→九维证据索引（防逐条 N+1）
      buildQualificationDimsIndex(repository, p, companyId),
    ]);
    const recent = await repository.listRecentConversationMessages(
      p,
      conversations.map((c) => c.id),
      1,
    );
    const contacted = new Map(conversations.filter((c) => !!c.lastMessageAt).map((c) => [c.customerId, c]));
    const now = new Date();
    const ctx = await salesContext(repository, p, companyId);
    const plans = new Map(customers.map((c) => [c.id, customerSalesPlan(ctx, c, now)]));
    const actions = new Map<string, { next: string | undefined; due: string | undefined; blocked: string | undefined }>(
      customers.map((c) => {
        const conv = contacted.get(c.id);
        if (conv) {
          const feedback = responseStrategy(recent.get(conv.id)?.messages.at(-1));
          return [
            c.id,
            {
              next: feedback?.next,
              due:
                feedback?.action === 'reply'
                  ? recent.get(conv.id)?.messages.at(-1)?.occurredAt
                  : (feedback?.dueAt ?? conv.followUpAt ?? undefined),
              blocked: undefined,
            },
          ] as const;
        }
        const plan = plans.get(c.id)?.decision;
        return [
          c.id,
          {
            next: plan?.reason,
            due: plan?.route === 'NURTURE' && !c.nextActionAt ? plans.get(c.id)?.products[0]?.reviewAt : undefined,
            blocked: plan && (plan.route === 'HOLD' || plan.route === 'NURTURE') ? plan.reason : undefined,
          },
        ] as const;
      }),
    );
    return {
      company: { id: company.id, name: company.displayName || company.legalName, industry: company.industry, website: company.websiteUrl },
      sources: sources.map(({ id, title, status, kind }) => ({ id, title, status, kind })),
      facts: claims
        .filter((c) => !c.sensitive && c.status === 'APPROVED' && (!c.expiresOn || c.expiresOn >= new Date().toISOString().slice(0, 10)))
        .map(({ category, claimText, product, evidenceSourceId }) => ({ category, claimText, product, evidenceSourceId })),
      customers: customers.map(
        ({ id, legalName, countryCode, domain, buyerType, contacts, status, nextAction, nextActionAt, sourceLeadId, tags, profile }) => ({
          id,
          legalName,
          countryCode,
          domain,
          buyerType,
          contacts,
          status,
          nextAction: actions.get(id)?.next || nextAction,
          nextActionAt: actions.get(id)?.due || nextActionAt,
          sourceLeadId,
          tags,
          checks: plans.get(id)?.checks ?? [],
          salesProducts: plans.get(id)?.products ?? [],
          procurement: research(profile),
          source: String(profile['sourceLabel'] || ''),
          // FE-06：存量旧四段写法在投影边界归一（免数据迁移），前端另有一重防御归一。
          importStage:
            typeof profile['importStage'] === 'string'
              ? (normalizeCustomerStage(profile['importStage']) ?? profile['importStage'])
              : undefined,
          importNote: profile['importStage'] ? profile['businessSummary'] : undefined,
          isExercise: isExerciseCustomer({ profile, domain }),
          restriction: blocked.get(id)?.reason || actions.get(id)?.blocked,
        }),
      ),
      channels: channels.map(({ id, customerId, type, address, verificationStatus, sourceUrl }) => ({
        id,
        customerId,
        type,
        address,
        verificationStatus,
        sourceUrl,
      })),
      conversations: conversations.map((c) => {
        const last = recent.get(c.id)?.messages.at(-1);
        return {
          customerId: c.customerId,
          state: c.state,
          lastMessageAt: c.lastMessageAt,
          channel: last?.channelType,
          preview: (last?.chineseText || last?.originalText || '').slice(0, 300),
        };
      }),
      opportunities: opportunities.map(({ customerId, title, status }) => ({ customerId, title, status })),
      quotes: quotes.map((v) => {
        const input = v.input as Record<string, unknown> | undefined;
        return {
          id: v.id,
          revision: v.revision,
          createdAt: v.createdAt,
          customerId: input?.customerId,
          term: input?.term,
          currency: input?.currency,
          total: (v.result as Record<string, unknown> | undefined)?.['computedTotal'],
          simulation: input?.simulation,
        };
      }),
      orders: orders.map(({ data }) => ({
        customerId: data['customerId'],
        orderNumber: data['orderRef'],
        shipped:
          data['service'] !== true &&
          Array.isArray(data['entries']) &&
          data['entries'].some((e) => e?.type === 'SHIPMENT' && e.final === true),
        total: data['total'],
        currency: data['currency'],
      })),
      salesLoop: {
        unlocks: salesUnlocks(
          ctx,
          customers.filter((c) => c.status !== 'DISQUALIFIED' && !contacted.has(c.id)),
          now,
          customers,
        ),
        outcomes: await outreachOutcomes(repository, p, companyId, now),
      },
      ...leads,
      pools: pools.map(({ recordKey, data }) => ({
        key: recordKey,
        product: data['productName'],
        items: (Array.isArray(data['items']) ? (data['items'] as ProspectPoolItem[]) : [])
          .filter((item) => !['DISMISSED'].includes(item.status))
          // 批次 B（方案 4.3）：每条附加服务端统一资格状态——四入口同一份事实，未研判不显示百分比
          // 批次 E（方案 7.1）：联查九维证据注入——驱动已证实需求/可跟进商机派生；缺证保守不攀升
          .map((item) => ({
            ...item,
            qualification: qualificationStatusOf({
              ...item,
              ...(item.qualificationId && qualificationDims.has(item.qualificationId)
                ? { qualificationDimensions: qualificationDims.get(item.qualificationId) }
                : {}),
            }),
          })),
      })),
    };
  });
}
