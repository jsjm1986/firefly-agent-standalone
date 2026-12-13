import { AppError, type Principal } from '@firefly/shared';
import { z } from 'zod';
import type { DiscoveryJob, JsonObject, LeadCompany, Repository, WorkspaceRecord } from '../db/types.js';
import { normalizedFactText } from '../db/profile-facts.js';
import { buyerIdentity, learnFromBuyers, usableBuyerType } from './buyer-feedback-learning.js';
export { buyerIdentity } from './buyer-feedback-learning.js';

export const buyerOutcome = z.enum(['NO_FIT', 'BAD_CONTACT', 'NOT_NOW', 'QUALIFIED', 'RFQ']);
export const buyerStrategy = z.object({
  product: z.string().trim().min(1).max(200),
  countryCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/),
  preferBuyerTypes: z.array(z.string().trim().min(1).max(150)).max(8).default([]),
  excludeBuyerTypes: z.array(z.string().trim().min(1).max(150)).max(8).default([]),
});

export async function buyerScope(repository: Repository, principal: Principal, job: DiscoveryJob) {
  const report = await repository.getMarketAnalysis(principal, job.companyId, job.marketAnalysisId);
  return { report, product: String(job.criteria['product'] ?? report?.scope['product'] ?? '') };
}

type BuyerReview = {
  state?: string;
  status?: string;
  outcome?: z.infer<typeof buyerOutcome> | null;
  reason?: string | null;
  note?: string | null;
  revisitOn?: string | null;
};

export async function saveBuyerFeedback(
  repository: Repository,
  principal: Principal,
  job: DiscoveryJob,
  lead: LeadCompany,
  change: BuyerReview,
) {
  const { product } = await buyerScope(repository, principal, job);
  const record = await repository.updateWorkspaceRecord(principal, job.companyId, 'BUYER_REVIEW', `${job.id}:${lead.id}`, {
    ...change,
    ...(change.outcome === 'BAD_CONTACT'
      ? {
          rejectedContactValues: lead.contacts.flatMap((contact) =>
            [contact.email, contact.linkedinUrl, contact.facebookUrl, contact.whatsapp].flatMap((value) =>
              value ? [normalizedFactText(value)] : [],
            ),
          ),
        }
      : change.outcome !== undefined
        ? { rejectedContactValues: [] }
        : {}),
    jobId: job.id,
    leadId: lead.id,
    dedupeKey: lead.dedupeKey,
    name: lead.legalName,
    buyerType: lead.buyerType,
    countryCode: lead.countryCode,
    product,
  });
  await repository.appendAudit(principal, {
    action: 'BUYER_REVIEW_UPDATED',
    entityType: 'workspace_record',
    entityId: lead.id,
    after: { recordKey: record.recordKey, recordId: record.id, ...record.data },
  });
  return record;
}

/** 应用评估只作用于本企业、本产品及本国家。最新一次人工反馈可以撤回旧排除。 */
export async function discoveryFeedback(repository: Repository, principal: Principal, companyId: string, criteria: JsonObject) {
  const product = typeof criteria['product'] === 'string' ? criteria['product'].trim() : '';
  const countries = new Set(
    Array.isArray(criteria['countries']) ? criteria['countries'].filter((v): v is string => typeof v === 'string') : [],
  );
  const scope = await repository.listWorkspaceRecords(principal, companyId, 'BUYER_REVIEW');
  const records = scope.filter(
    ({ tenantId, companyId: company, data }) =>
      tenantId === principal.tenantId &&
      company === companyId &&
      normalizedFactText(String(data['product'] ?? '')) === normalizedFactText(product) &&
      countries.has(String(data['countryCode'])),
  );
  const newest = new Map<string, WorkspaceRecord>();
  for (const record of records) {
    if (typeof record.data['dedupeKey'] !== 'string') continue;
    const key =
      typeof record.data['name'] === 'string'
        ? buyerIdentity(String(record.data['countryCode']), record.data['name'])
        : record.data['dedupeKey'];
    if (!newest.has(key)) newest.set(key, record);
  }
  const today = new Date().toISOString().slice(0, 10);
  const excludedBuyers = new Set<string>();
  const outcomes = [...newest].flatMap(([identity, { data }]) => {
    const outcome = buyerOutcome.safeParse(data['outcome']);
    if (data['outcome'] === 'NOT_NOW' && z.iso.date().safeParse(data['revisitOn']).success && String(data['revisitOn']) <= today) return [];
    if ((data['state'] ?? data['status']) === 'DEFERRED' || data['outcome'] === 'NO_FIT' || data['outcome'] === 'NOT_NOW')
      excludedBuyers.add(identity);
    if (!outcome.success) return [];
    return [
      {
        identity,
        dedupeKey: String(data['dedupeKey']),
        name: String(data['name']),
        buyerType: String(data['buyerType']),
        outcome: outcome.data,
        note: data['note'],
      },
    ];
  });
  const strategies = new Map<string, ReturnType<typeof buyerStrategy.parse>>();
  for (const record of records) {
    if (!record.recordKey.startsWith('strategy:')) continue;
    const strategy = buyerStrategy.safeParse(record.data);
    if (strategy.success && !strategies.has(strategy.data.countryCode)) strategies.set(strategy.data.countryCode, strategy.data);
  }
  const { positiveBuyers, ...feedback } = await learnFromBuyers(repository, principal, companyId, {
    product,
    countries,
    newest,
    strategies,
    excludedBuyers,
  });
  return {
    outcomes: outcomes.filter(
      (item) => usableBuyerType(item.buyerType) && (!['QUALIFIED', 'RFQ'].includes(item.outcome) || positiveBuyers.has(item.identity)),
    ),
    ...feedback,
    badContacts: new Map(
      [...newest.entries()].flatMap(([key, item]) =>
        item.data['outcome'] === 'BAD_CONTACT' && Array.isArray(item.data['rejectedContactValues'])
          ? [[key, item.data['rejectedContactValues'] as string[]] as const]
          : [],
      ),
    ),
  };
}

export async function collectScopedLeads(
  repository: Repository,
  principal: Principal,
  companyId: string,
  leadIds: string[],
  jobId?: string,
) {
  const jobs = jobId
    ? [await repository.getDiscoveryJob(principal, jobId)].flatMap((job) => (job?.companyId === companyId ? [job] : []))
    : await repository.listCompanyDiscoveryJobs(principal, companyId);
  const markets = await repository.listWorkspaceRecords(principal, companyId, 'TARGET_MARKET');
  const pending = new Set(leadIds);
  const reviewRecords = await repository.listWorkspaceRecords(principal, companyId, 'BUYER_REVIEW');
  const deferred = new Set(reviewRecords.filter((item) => item.data['state'] === 'DEFERRED').map((item) => item.recordKey));
  const batches = [];
  for (const job of jobs) {
    if (!pending.size) break;
    const leads = (await repository.listDiscoveryLeads(principal, job.id)).filter((lead) => pending.has(lead.id));
    if (!leads.length) continue;
    if (
      leads.some((lead) =>
        markets.some(
          ({ data }) => data['reportId'] === job.marketAnalysisId && data['countryCode'] === lead.countryCode && data['state'] === 'PAUSED',
        ),
      )
    ) {
      throw new AppError(409, 'MARKET_PAUSED', '该市场已暂停，请先恢复该市场，再将候选买家加入工作台');
    }
    if (leads.some((lead) => deferred.has(`${job.id}:${lead.id}`))) {
      throw new AppError(409, 'BUYER_DEFERRED', '候选企业已暂缓，请先恢复筛选');
    }
    if (
      leads.some((lead) => {
        const quality = lead.profile['sourceQuality'];
        return (
          quality &&
          typeof quality === 'object' &&
          !Array.isArray(quality) &&
          (quality as Record<string, unknown>)['identity'] === 'TO_CONFIRM'
        );
      })
    )
      throw new AppError(409, 'BUYER_IDENTITY_REQUIRED', '该候选的企业主体尚待确认，请先补查再入池');
    const { report, product } = await buyerScope(repository, principal, job);
    if (!report) throw new AppError(404, 'MARKET_ANALYSIS_NOT_FOUND', '未找到候选企业对应的研究报告');
    const ids = leads.map((lead) => lead.id);
    ids.forEach((id) => pending.delete(id));
    batches.push({
      ids,
      origin: {
        reportId: report.id,
        version: report.version,
        jobId: job.id,
        product,
        hsCode: job.criteria['hsCode'] ?? report.scope['hsCode'],
        collectedAt: new Date().toISOString(),
      },
    });
  }
  if (pending.size) throw new AppError(404, 'LEAD_NOT_FOUND', '所选企业不在当前获客批次');
  const customers = new Map<string, Awaited<ReturnType<Repository['collectLeads']>>['customers'][number]>();
  const tasks = [];
  let createdCount = 0;
  for (const batch of batches) {
    const collected = await repository.collectLeads(principal, companyId, batch.ids, batch.origin);
    createdCount += collected.createdCount;
    for (const customer of collected.customers) customers.set(customer.id, customer);
    tasks.push(...collected.tasks);
  }
  return { customers: [...customers.values()], tasks, createdCount, existingCount: customers.size - createdCount };
}
