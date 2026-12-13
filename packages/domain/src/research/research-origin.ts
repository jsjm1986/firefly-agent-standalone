/**
 * 研究来源追踪 —— 逐行语义移植自旧系统 `系统文件/apps/api/dist/src/domain/research-origin.js`。
 * 把获客任务来源（jobId + leadId + 国家 + 证据摘要）附加到客户画像，幂等。
 */

export interface ResearchOrigin {
  jobId?: string;
  [key: string]: unknown;
}

export interface ResearchLead {
  id: string;
  countryCode?: string;
  country_code?: string;
  evidence?: Array<{ sourceTitle?: string; sourceUrl?: string; publishedAt?: string | null }>;
  profile_json?: { sourceEvidence?: Array<{ sourceTitle?: string; sourceUrl?: string; publishedAt?: string | null }> };
  [key: string]: unknown;
}

export function withOrigin<T extends { researchOrigins?: unknown[] }>(
  profile: T = {} as T,
  origin: ResearchOrigin | null | undefined,
  lead: ResearchLead,
): T {
  if (!origin) return profile;
  const list = Array.isArray(profile.researchOrigins) ? profile.researchOrigins : [];
  if (list.some((r) => (r as { jobId?: string; leadId?: string }).jobId === origin.jobId && (r as { leadId?: string }).leadId === lead.id))
    return profile;
  return {
    ...profile,
    researchOrigins: [
      ...list,
      {
        ...origin,
        leadId: lead.id,
        countryCode: lead.countryCode || lead.country_code,
        evidence: (lead.evidence || lead.profile_json?.sourceEvidence || []).map((e) => ({
          sourceTitle: e.sourceTitle,
          sourceUrl: e.sourceUrl,
          publishedAt: e.publishedAt,
        })),
      },
    ],
  };
}
