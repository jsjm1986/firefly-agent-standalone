import { z } from 'zod';
import { AppError, type Principal } from '@firefly/shared';
import type { DiscoveryJob, JsonObject, LeadCompany, Repository } from '../db/types.js';
import { normalizedFactText } from '../db/profile-facts.js';
import { buyerIdentity } from './buyer-feedback.js';
import { buyerSegmentsSchema, requiredSignalsSchema, scopeList } from './market-selection.js';

export const BUYER_MATCH_WORKFLOW = 'buyer_development';
export const BUYER_MATCH_TASK = 'BUYER_MATCH_TASK';
export const buyerMatchingBlockers = new Set([
  'PROFILE_REQUIRED',
  'MARKET_PRODUCT_EVIDENCE_REQUIRED',
  'MARKET_ANALYSIS_STALE',
  'MARKET_SOURCE_REQUIRED',
  'TARGET_MARKET_REQUIRED',
  'TARGET_MARKET_AMBIGUOUS',
  'TARGET_MARKET_NOT_FOUND',
  'TARGET_CHANGED',
  'TARGET_RESEARCH_REQUIRED',
]);

export const buyerPreparationScope = z.object({
  countryCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/),
  product: z.string().trim().min(1).max(200).optional(),
  hsCode: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
  application: z.string().trim().min(1).max(200).optional(),
  buyerType: z.string().trim().min(1).max(150).optional(),
  buyerSegments: buyerSegmentsSchema.optional(),
  targetCount: z.number().int().min(1).max(100).default(10),
  requiredSignals: requiredSignalsSchema.optional(),
  sourceMode: z.enum(['archive', 'live', 'procurement']).optional(),
  reportId: z.string().uuid().optional(),
  targetMarketId: z.string().uuid().optional(),
  refreshResearch: z.boolean().default(false),
  newResearch: z.boolean().optional().describe('用户明确要求重新找一批买家时才设置为 true。'),
});

export type MatchedBuyerBatch = { job: DiscoveryJob; leads: LeadCompany[] };

export const buyerMatchResumeInput = z.object({ taskId: z.string().uuid(), attemptId: z.string().uuid() });

export async function resumeBuyerMatch(
  repository: Repository,
  principal: Principal,
  companyId: string,
  input: z.infer<typeof buyerMatchResumeInput>,
) {
  const records = await repository.listWorkspaceRecords(principal, companyId, BUYER_MATCH_TASK, input.taskId);
  const task = records.find(({ recordKey }) => recordKey === input.taskId);
  if (!task) throw new AppError(404, 'BUYER_MATCH_TASK_NOT_FOUND', '匹配任务不存在');
  if (task.data['status'] !== 'WAITING' || task.data['attemptId'] !== input.attemptId) {
    throw new AppError(409, 'BUYER_MATCH_TASK_CHANGED', '此匹配任务已有新进展，请查看当前待办');
  }
  const {
    reportId,
    targetMarketId,
    refreshResearch: _refresh,
    ...scope
  } = buyerPreparationScope.parse({
    ...task.data,
    reportId: task.data['reportId'] ?? undefined,
    targetMarketId: task.data['targetMarketId'] ?? undefined,
  });
  const mustReselect = [
    'MARKET_ANALYSIS_STALE',
    'MARKET_PRODUCT_EVIDENCE_REQUIRED',
    'MARKET_SOURCE_REQUIRED',
    'TARGET_CHANGED',
    'TARGET_MARKET_NOT_FOUND',
    'TARGET_RESEARCH_REQUIRED',
  ].includes(String(task.data['code']));
  return {
    input: { ...scope, taskId: input.taskId, resumeMatching: true, ...(mustReselect ? {} : { reportId, targetMarketId }) },
    key: `resume-buyer:${input.taskId}:${input.attemptId}`,
  };
}

const reusableAge = 90 * 86_400_000;
const scopeFields = ['countries', 'applications', 'buyerSegments', 'requiredSignals'] as const;
const scopeKey = (criteria: JsonObject) =>
  JSON.stringify([
    criteria['targetMarketId'],
    criteria['factFingerprint'],
    criteria['providerId'],
    normalizedFactText(String(criteria['product'] ?? '')),
    criteria['hsCode'],
    ...scopeFields.map((field) => scopeList(criteria[field]).map(normalizedFactText).sort()),
  ]);

export async function reusableBuyerBatches(
  repository: Repository,
  principal: Principal,
  companyId: string,
  reportId: string,
  criteria: JsonObject,
  limit: number,
  isEligible: (lead: LeadCompany) => boolean,
): Promise<MatchedBuyerBatch[]> {
  const [jobs, reviews] = await Promise.all([
    repository.listCompanyDiscoveryJobs(principal, companyId),
    repository.listWorkspaceRecords(principal, companyId, 'BUYER_REVIEW'),
  ]);
  const deferred = new Set(
    reviews.filter(({ data }) => data['state'] === 'DEFERRED' || data['status'] === 'DEFERRED').map(({ recordKey }) => recordKey),
  );
  const selectedScope = scopeKey(criteria);
  const cutoff = Date.now() - reusableAge;
  const result: MatchedBuyerBatch[] = [];
  const seen = new Set<string>();
  for (const job of jobs) {
    if (
      job.marketAnalysisId !== reportId ||
      job.status !== 'COMPLETED' ||
      Date.parse(job.createdAt) < cutoff ||
      ['simulated', 'curated-demo'].includes(job.modelMode) ||
      job.criteria['targetCompany'] ||
      scopeKey(job.criteria) !== selectedScope
    )
      continue;
    const leads: LeadCompany[] = [];
    for (const lead of await repository.listDiscoveryLeads(principal, job.id)) {
      const identity = buyerIdentity(lead.countryCode, lead.legalName);
      const quality = lead.profile['sourceQuality'];
      if (
        seen.has(identity) ||
        !isEligible(lead) ||
        deferred.has(`${job.id}:${lead.id}`) ||
        lead.status === 'REJECTED' ||
        lead.profile['sourceType'] === 'EXERCISE' ||
        (quality && typeof quality === 'object' && 'identity' in quality && quality.identity === 'TO_CONFIRM') ||
        !lead.evidence.some((evidence) => /^https?:\/\//i.test(evidence.sourceUrl) && Boolean(evidence.claim))
      )
        continue;
      seen.add(identity);
      leads.push(lead);
      if (seen.size >= limit) break;
    }
    if (leads.length) result.push({ job, leads });
    if (seen.size >= limit) break;
  }
  return result;
}
