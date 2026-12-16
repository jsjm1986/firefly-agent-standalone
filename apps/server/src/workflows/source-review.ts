import { reviewPublicPages, type PublicResearchEvidence } from '@firefly/domain';
import { AppError } from '@firefly/shared';
import type { LeadCompany, DiscoveryLeadInput } from '../db/types.js';
import type { WebsiteSourceFetcherLike } from '../routes/sources.js';
import { scopeText } from './market-selection.js';

export const publicReview = { provider: 'public-web', model: 'source-review', mode: 'live' };

export async function reviewMarket(reader: WebsiteSourceFetcherLike, sources: PublicResearchEvidence[], fallback: boolean) {
  const { evidence, findings, requested, fetched } = await reviewPublicPages(
    reader,
    sources.map((s) => ({
      sourceUrl: s.url,
      sourceTitle: s.title,
      sourceExcerpt: s.excerpt,
      countryCode: s.countryCode,
      evidenceType: s.type ?? 'MARKET_CONTEXT',
      claim: '已复查原文，具体规格和当前需求待核实',
      sourceTier: 'SECONDARY',
      confidence: 0.6,
      publishedAt: s.publishedAt ?? null,
    })),
  );
  const countries = new Set(evidence.map((e) => e.countryCode).filter(Boolean));
  return {
    ...publicReview,
    evidence,
    analysis: {
      executiveSummary: '本次复查已有采购和项目来源，取得 ' + fetched + '/' + requested + ' 个网页，核对 ' + evidence.length + ' 条原文。',
      sourceStatus: evidence.length ? 'SOURCE_CHECKED' : 'TO_CONFIRM',
      procurementResearch: findings,
      priorityCountries: [...countries].map((countryCode) => ({
        countryCode,
        evidenceStatus: 'SOURCE_CHECKED',
        rationale: '仅复查已有出处，未重新评估市场规模和优先级。',
      })),
      limitations: [
        ...(fallback ? ['联网模型暂不可用，已改为回读原文。'] : []),
        '未执行新的全网搜索。仅说明公开时点的项目或任职信息，需核实招标变更和人员现职。',
      ],
    },
  };
}

export async function reviewLead(reader: WebsiteSourceFetcherLike, lead: LeadCompany): Promise<DiscoveryLeadInput> {
  const rows = lead.evidence.map((e) => ({
    ...e,
    countryCode: lead.countryCode,
    sourceTier: e.sourceTier === 'PRIMARY' ? ('PRIMARY' as const) : ('SECONDARY' as const),
  }));
  const roles = Array.isArray(lead.profile['decisionChain'])
    ? lead.profile['decisionChain'].flatMap((d) =>
        d && typeof d === 'object' ? [{ name: scopeText(d.name), role: scopeText(d.role), sourceUrl: scopeText(d.sourceUrl) }] : [],
      )
    : [];
  const { evidence, findings, requested, fetched } = await reviewPublicPages(reader, rows, {
    legalName: lead.legalName,
    countryCode: lead.countryCode,
    domain: lead.domain,
    useSitemap: true,
    roles,
  });
  if (!evidence.some((e) => e.evidenceType === 'ENTITY_IDENTITY'))
    throw new AppError(422, 'BUYER_NOT_RECONFIRMED', '复查官网和已保存出处后仍不能确认企业全称，保留原线索，不归入新联系人。');
  return {
    legalName: lead.legalName,
    dedupeKey: lead.dedupeKey,
    countryCode: lead.countryCode,
    domain: lead.domain,
    buyerType: lead.buyerType,
    fitScore: lead.fitScore,
    reachabilityScore: 0,
    intentScore: 0,
    contacts: [],
    evidence,
    profile: {
      businessSummary: '复查原批次 ' + fetched + '/' + requested + ' 个网页，未重新评估匹配度。原批次保留全部历史信息。',
      sourceQuality: { identity: 'SOURCE_CHECKED', procurement: 'TO_CONFIRM' },
      procurementResearch: findings,
      decisionChain: [
        ...new Map(
          findings.filter((f) => f.kind === 'PERSON' || f.kind === 'PERSON_EMAIL').map((f) => [[f.sourceUrl, f.name, f.role].join('|'), f]),
        ).values(),
      ].map((f) => ({
        authority: f.authority,
        tenure: f.tenure,
        name: f.name,
        role: f.role,
        sourceUrl: f.sourceUrl,
        sourceExcerpt: f.sourceExcerpt,
        sourceChecked: true,
        verified: false,
        influence: '公开资料中的角色，需核实现职和决策权限',
      })),
      nextIntelligenceTasks: ['核对当前采购窗口与型号', '确认负责部门与联系用途'],
    },
  };
}
