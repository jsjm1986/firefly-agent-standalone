import { z } from 'zod';
import {
  procurementStage,
  type ProcurementLookup,
  type ProcurementNotice,
  type ProcurementScope,
  type PublicResearchEvidence,
  type PublicResearchTerm,
} from '@firefly/domain';
import { readProcurementFindings, type ProcurementFinding, type Principal } from '@firefly/shared';
import type { Claim, DiscoveryLeadInput, MarketEvidence, MarketEvidenceInput, Repository } from '../db/types.js';
import { buyerIdentity } from './buyer-feedback.js';
import { factsFingerprint } from '../db/profile-facts.js';
import {
  factsForProduct,
  hasFactSource,
  isProductFact,
  isUseFact,
  profileProducts,
  seriesFamilyOf,
  useFactsForProduct,
} from './profile-readiness.js';

export const PUBLIC_SEARCH_TERM = 'PROFILE_PUBLIC_SEARCH_TERM';

export function researchTermField(claim: Claim): PublicResearchTerm['field'] | undefined {
  if (isUseFact(claim)) return 'APPLICATION';
  if (/specification|型号|规格|参数|technical_spec/i.test(claim.category)) return 'SPECIFICATION';
  if (isProductFact(claim)) return 'PRODUCT';
  return undefined;
}

export async function approvedResearchTerms(repository: Repository, p: Principal, companyId: string, facts: Claim[], product?: string) {
  const [records, latestProfile] = await Promise.all([
    repository.listWorkspaceRecords(p, companyId, PUBLIC_SEARCH_TERM),
    product
      ? repository
          .getLatestProfile(p, companyId)
          .then((v) => v ?? undefined)
          .catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  const termsByFact = new Map(records.map((record) => [record.recordKey, record.data['text'] ?? record.data['term']]));
  const family = product ? seriesFamilyOf(latestProfile, product) : undefined;
  const knownProducts = profileProducts(facts, latestProfile);
  const selected = product
    ? [
        ...new Map(
          [...factsForProduct(facts, product), ...useFactsForProduct(facts, product, family, knownProducts)].map((c) => [c.id, c]),
        ).values(),
      ]
    : facts;
  const terms = selected.flatMap((claim): Array<PublicResearchTerm & { claimId: string }> => {
    const field = researchTermField(claim);
    const text = termsByFact.get(factsFingerprint([claim]));
    return claim.status === 'APPROVED' && hasFactSource(claim) && field && typeof text === 'string' && text
      ? [{ field, text, claimId: claim.id }]
      : [];
  });
  return terms;
}

export type ProcurementReader = {
  discoverSites?: import('@firefly/domain').SiteLookup;
  findPurchasers?: (domain: string) => Promise<{ rows: import('@firefly/shared').DirectoryContact[]; gaps: string[] }>;
  verifyMailbox?: (email: string) => Promise<import('@firefly/shared').MailboxCheck>;
  licensedFor?: (tenantId: string) => boolean;
  inspectLicensed?(input: {
    country: string;
    product: string;
    keyword: string;
    hsCode?: string;
    signal: AbortSignal;
  }): Promise<{ rows: import('@firefly/shared').PurchaseRecord[]; gaps: string[] }>;
  inspectTraderHistory?(input: {
    country: string;
    hsCode: string;
    company: string;
    ukTraderId: string;
    signal: AbortSignal;
  }): Promise<{ rows: import('@firefly/shared').PurchaseRecord[]; gaps: string[] }>;
  inspectHistoricalBuyers?(input: {
    previousAwards?: import('@firefly/shared').PurchaseRecord[];
    traders?: { company: string; ukTraderId: string }[];
    country: string;
    product: string;
    keyword: string;
    hsCode?: string;
    signal: AbortSignal;
  }): Promise<{ rows: import('@firefly/shared').PurchaseRecord[]; gaps: string[] }>;
  inspectBuyerTransactions?(input: {
    awards?: import('@firefly/shared').PurchaseRecord[];
    historyEnd?: string;
    country: string;
    company: string;
    companyId?: string;
    product: string;
    keyword: string;
    signal: AbortSignal;
  }): Promise<{ rows: import('@firefly/shared').PurchaseRecord[]; gaps: string[] }>;
  inspectCustomsMarket?(input: { country: string; hsCode: string; signal: AbortSignal }): Promise<import('@firefly/shared').CustomsMarket>;
  inspectAwards?: import('@firefly/domain').AwardReader;
  search(scope: ProcurementScope): Promise<ProcurementNotice[]>;
  inspectCompras?(scope: ProcurementScope): Promise<ProcurementLookup>;
  inspectProjects?(scope: ProcurementScope): Promise<ProcurementLookup>;
  inspect?(scope: ProcurementScope): Promise<ProcurementLookup>;
};

const storedNotice = z.object({
  provider: z.enum(['TED', 'PNCP', 'WORLD_BANK', 'COMPRAS_BR', 'VIETNAM', 'UK']),
  buyerWebsite: z.string().optional(),
  reviewReasons: z.array(z.string()).optional(),
  deadlineKind: z.enum(['TENDER', 'REQUEST']).optional(),
  bidScope: z.enum(['DOMESTIC', 'INTERNATIONAL']).optional(),
  projectContacts: z.unknown().transform(readProcurementFindings).optional(),
  id: z.string().min(1),
  countryCode: z.string().regex(/^[A-Z]{2}$/),
  title: z.string().min(1),
  buyerName: z.string(),
  buyerRegistration: z.string().optional(),
  sourceUrl: z.string(),
  sourceExcerpt: z.string().min(1),
  publishedAt: z.iso.date(),
  checkedAt: z.iso.datetime({ offset: true }),
  stage: z.enum(['NOTICE', 'CLOSED', 'RESULT', 'CANCELLED', 'UNKNOWN']),
  submissionDeadline: z.iso.date().optional(),
  contact: z
    .object({ role: z.string().min(2), email: z.email(), excerpt: z.string(), name: z.string().optional() })
    .refine((c) => c.excerpt.includes(c.role) && c.excerpt.includes(c.email) && (!c.name || c.excerpt.includes(c.name)))
    .optional()
    .catch(undefined),
  relevance: z.enum(['PRODUCT', 'CATEGORY']),
});

export function reuseProcurementEvidence(saved: unknown, fresh: ProcurementNotice[], countryCode: string): ProcurementNotice[] {
  const bySource = new Map<string, ProcurementNotice>();
  for (const item of Array.isArray(saved) ? saved : []) {
    const parsed = storedNotice.safeParse(item);
    if (!parsed.success || parsed.data.countryCode !== countryCode) continue;
    const { buyerRegistration, submissionDeadline, buyerWebsite, reviewReasons, deadlineKind, ...notice } = parsed.data;
    if (
      (['PNCP', 'COMPRAS_BR'].includes(notice.provider) && countryCode !== 'BR') ||
      (notice.provider === 'VIETNAM' && countryCode !== 'VN') ||
      (notice.provider === 'UK' && countryCode !== 'GB')
    )
      continue;
    const officialLink =
      notice.provider === 'UK'
        ? /^https:\/\/www\.find-tender\.service\.gov\.uk\/Notice\/\d{6}-\d{4}$/
        : notice.provider === 'VIETNAM'
          ? /^https:\/\/dauthau\.huesoft\.vn\/tenders\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
          : notice.provider === 'PNCP' || notice.provider === 'COMPRAS_BR'
            ? /^https:\/\/pncp\.gov\.br\/app\/editais\/\d{14}\/\d{4}\/\d{1,10}$/
            : notice.provider === 'WORLD_BANK'
              ? /^https:\/\/projects\.worldbank\.org\/en\/projects-operations\/procurement-detail\/OP\d{8,10}$/
              : /^https:\/\/ted\.europa\.eu\/en\/notice\/-\/detail\/\d{1,8}-\d{4}$/;
    const deadline = submissionDeadline ? { submissionDeadline } : {};
    if (officialLink.test(notice.sourceUrl))
      bySource.set(notice.sourceUrl, {
        ...notice,
        ...deadline,
        ...(buyerWebsite ? { buyerWebsite } : {}),
        ...(reviewReasons?.length ? { reviewReasons } : {}),
        ...(deadlineKind ? { deadlineKind } : {}),
        stage: procurementStage({ ...notice, ...deadline }),
        ...(buyerRegistration ? { buyerRegistration } : {}),
      });
  }
  for (const notice of fresh) {
    if (notice.countryCode === countryCode) {
      const submissionDeadline = notice.submissionDeadline ?? bySource.get(notice.sourceUrl)?.submissionDeadline;
      const enriched = { ...notice, ...(submissionDeadline ? { submissionDeadline } : {}) };
      bySource.set(notice.sourceUrl, { ...enriched, stage: procurementStage(enriched) });
    }
  }
  return [...bySource.values()];
}

function leadObjects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : [];
}

export function mergeProcurementBuyers(
  existing: DiscoveryLeadInput[],
  supplemental: DiscoveryLeadInput[],
  allowNew: (lead: DiscoveryLeadInput) => boolean,
): { existing: DiscoveryLeadInput[]; added: DiscoveryLeadInput[] } {
  const byIdentity = new Map(supplemental.map((lead) => [lead.dedupeKey, lead]));
  const enriched = existing.map((lead) => {
    const key = buyerIdentity(lead.countryCode, lead.legalName);
    const supplement = byIdentity.get(key);
    if (!supplement) return lead;
    byIdentity.delete(key);
    const signals = leadObjects(lead.profile['projectAndPurchaseSignals']);
    const publicProcurement = leadObjects(lead.profile['publicProcurement']);
    const evidenceUrls = new Set(lead.evidence.map((item) => item.sourceUrl));
    const quality = lead.profile['sourceQuality'];
    return {
      ...lead,
      profile: {
        ...lead.profile,
        sourceQuality: {
          ...(quality && typeof quality === 'object' && !Array.isArray(quality) ? quality : {}),
          identity: 'SOURCE_CHECKED',
        },
        procurementResearch: [
          ...readProcurementFindings(lead.profile['procurementResearch']),
          ...readProcurementFindings(supplement.profile['procurementResearch']),
        ],
        publicProcurement: [
          ...publicProcurement,
          ...leadObjects(supplement.profile['publicProcurement']).filter(
            (item) => !publicProcurement.some((entry) => entry['sourceUrl'] === item['sourceUrl']),
          ),
        ],
        projectAndPurchaseSignals: [
          ...signals,
          ...leadObjects(supplement.profile['projectAndPurchaseSignals']).filter(
            (item) => !signals.some((entry) => entry['sourceUrl'] === item['sourceUrl']),
          ),
        ],
      },
      evidence: [...lead.evidence, ...supplement.evidence.filter((item) => !evidenceUrls.has(item.sourceUrl))],
    };
  });
  return { existing: enriched, added: [...byIdentity.values()].filter(allowNew) };
}

function publicUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      /(?:password|access[_-]?token|signature|api[_-]?key|secret|credential)/i.test(url.search)
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export async function sellerPublicEvidence(
  repository: Repository,
  p: Principal,
  companyId: string,
  facts: Claim[],
): Promise<PublicResearchEvidence[]> {
  const eligible = facts.filter(
    (fact) =>
      !fact.sensitive &&
      fact.evidenceSourceId &&
      fact.evidenceExcerpt &&
      /^(?:core_product|product|application|用途|应用|产品)$/i.test(fact.category.trim()),
  );
  if (!eligible.length) return [];
  const sources = new Map((await repository.listSources(p, companyId)).map((source) => [source.id, source]));
  return eligible
    .flatMap((fact) => {
      const source = sources.get(fact.evidenceSourceId!);
      const url = source?.kind === 'website' && source.sourceUrl ? publicUrl(source.sourceUrl) : null;
      const excerpt = fact.evidenceExcerpt!;
      return url && source?.extractedText.replace(/\s+/g, ' ').includes(excerpt.replace(/\s+/g, ' '))
        ? [{ title: source.title.slice(0, 240), url, excerpt: excerpt.slice(0, 600), type: 'PUBLIC_PRODUCT_APPLICATION' }]
        : [];
    })
    .slice(0, 12);
}

export function marketPublicEvidence(evidence: MarketEvidence[], countryCode?: string): PublicResearchEvidence[] {
  return evidence
    .flatMap((entry) => {
      const url = publicUrl(entry.sourceUrl);
      const officialTrade = url && entry.evidenceType === 'OFFICIAL_STATISTICS' && new URL(url).hostname === 'comtradeapi.un.org';
      const excerpt = entry.verifiedAt ? entry.sourceExcerpt : officialTrade ? entry.claim : undefined;
      if (!url || !excerpt || (countryCode && entry.countryCode && entry.countryCode !== countryCode)) return [];
      return [
        {
          title: entry.sourceTitle.slice(0, 240),
          url,
          excerpt: excerpt.slice(0, 700),
          type: entry.evidenceType,
          ...(entry.countryCode ? { countryCode: entry.countryCode } : {}),
          ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
        },
      ];
    })
    .slice(0, 20);
}

export function procurementResearchEvidence(notices: ProcurementNotice[]): PublicResearchEvidence[] {
  return notices.map((notice) => ({
    title: notice.title,
    url: notice.sourceUrl,
    countryCode: notice.countryCode,
    excerpt: notice.sourceExcerpt,
    publishedAt: notice.publishedAt,
    type:
      notice.stage === 'CANCELLED' || notice.stage === 'CLOSED' || notice.stage === 'RESULT'
        ? `PUBLIC_PROCUREMENT_${notice.stage}`
        : notice.relevance === 'PRODUCT'
          ? 'PUBLIC_PROCUREMENT_PRODUCT'
          : 'PUBLIC_PROCUREMENT_CATEGORY',
  }));
}

export function noticeContacts(notices: ProcurementNotice[]): ProcurementFinding[] {
  return notices.flatMap<ProcurementFinding>((n) =>
    n.projectContacts?.length
      ? (n.projectContacts ?? [])
          .filter(
            (f) => n.sourceUrl === f.sourceUrl && f.anchorUrl === n.sourceUrl && f.countryCode === n.countryCode && n.stage === 'NOTICE',
          )
          .map((f) => ({ ...f, purpose: 'PROJECT_ONLY' as const, authority: 'PROJECT_CONTACT' as const }))
      : n.contact && n.stage !== 'CANCELLED' && n.relevance === 'PRODUCT' && n.buyerName
        ? [
            {
              kind: 'ROLE_EMAIL' as const,
              role: n.contact.role,
              email: n.contact.email,
              sourceExcerpt: n.contact.excerpt,
              countryCode: n.countryCode,
              sourceUrl: n.sourceUrl,
              anchorUrl: n.sourceUrl,
              checkedAt: n.checkedAt,
            },
          ]
        : [],
  );
}

// 仅纳入已对照的公开邮箱。保留岗位和公告证据，不创建已确认发送渠道。
export function attachProcurementContacts(lead: DiscoveryLeadInput, blocked: string[] = []): DiscoveryLeadInput {
  const rows = readProcurementFindings(lead.profile['procurementResearch']);
  if (!rows.length) return lead;
  const unavailable = new Set(
    rows
      .filter(
        (row) =>
          row.kind === 'EXTERNAL_EMAIL' ||
          row.kind === 'PUBLIC_INBOX' ||
          row.purpose === 'PROJECT_ONLY' ||
          row.tenure === 'HISTORICAL' ||
          row.mx === 'NONE',
      )
      .flatMap((row) => (row.email ? [row.email.toLowerCase()] : [])),
  );
  const contacts = lead.contacts.filter(
    (c) => !c.email || (!unavailable.has(c.email.toLowerCase()) && !blocked.includes(c.email.toLowerCase())),
  );
  const seen = new Set(contacts.map((c) => c.email?.toLowerCase()));
  const kept = rows.filter((r) => !r.email || !blocked.includes(r.email.toLowerCase()));
  for (const f of kept) {
    const named =
      f.kind === 'PERSON_EMAIL' && f.name && f.role && leadObjects([lead.profile['sourceQuality']])[0]?.['identity'] === 'SOURCE_CHECKED';
    if (
      f.tenure === 'HISTORICAL' ||
      f.purpose === 'PROJECT_ONLY' ||
      f.role === '招标咨询，限本项目' ||
      (!named && !['COMPANY_EMAIL', 'ROLE_EMAIL'].includes(f.kind)) ||
      !f.email ||
      f.mx === 'NONE' ||
      seen.has(f.email.toLowerCase())
    )
      continue;
    seen.add(f.email.toLowerCase());
    contacts.push({
      fullName: named ? f.name! : '企业公开联络',
      jobTitle: f.role || '采购相关部门',
      email: f.email,
      linkedinUrl: null,
      facebookUrl: null,
      whatsapp: null,
      verificationStatus: 'PUBLIC_SOURCE',
      sourceUrl: f.sourceUrl,
      sourceExcerpt: f.sourceExcerpt,
    });
  }
  return { ...lead, contacts, profile: { ...lead.profile, procurementResearch: kept } };
}

export function procurementMarketEvidence(notices: ProcurementNotice[]): MarketEvidenceInput[] {
  return notices.map((notice) => ({
    evidenceType: notice.relevance === 'PRODUCT' ? 'PUBLIC_PROCUREMENT_PRODUCT' : 'PUBLIC_PROCUREMENT_CATEGORY',
    claim: [
      notice.stage === 'RESULT'
        ? '历史采购结果'
        : notice.stage === 'CANCELLED'
          ? '已取消的采购'
          : notice.stage === 'CLOSED'
            ? '采购已截止'
            : '公开采购线索',
      ...(notice.submissionDeadline ? [(notice.deadlineKind === 'REQUEST' ? '申请截止 ' : '截止 ') + notice.submissionDeadline] : []),
      notice.relevance === 'CATEGORY'
        ? '同类采购，具体产品待核实'
        : notice.reviewReasons?.length
          ? '关键词匹配，适配性待复核'
          : '原文明示该产品',
      ...(notice.reviewReasons ?? []),
      notice.buyerName,
    ]
      .filter(Boolean)
      .join(' · '),
    sourceUrl: notice.sourceUrl,
    sourceTitle: `${notice.provider} · ${notice.title}`.slice(0, 700),
    countryCode: notice.countryCode,
    publishedAt: notice.publishedAt,
    sourceExcerpt: notice.sourceExcerpt,
    verifiedAt: notice.checkedAt,
    sourceTier: notice.provider === 'VIETNAM' ? 'SECONDARY' : 'PRIMARY',
    confidence: notice.provider === 'VIETNAM' ? 0.5 : notice.relevance === 'PRODUCT' ? 0.9 : 0.55,
  }));
}

/** 类别线索保留在采购附录。只有公告原文明示该产品并给出采购主体时才补充候选。 */
export function procurementBuyers(notices: ProcurementNotice[], product: string): DiscoveryLeadInput[] {
  const byBuyer = new Map<string, ProcurementNotice[]>();
  for (const notice of notices) {
    if (notice.provider === 'VIETNAM' || !notice.buyerName || notice.relevance !== 'PRODUCT' || notice.stage === 'CANCELLED') continue;
    const key = buyerIdentity(notice.countryCode, notice.buyerName);
    const existing = byBuyer.get(key) ?? [];
    existing.push(notice);
    byBuyer.set(key, existing);
  }
  return [...byBuyer].map(([dedupeKey, rows]) => {
    const { buyerName, buyerRegistration, countryCode } = rows[0]!;
    return {
      dedupeKey,
      legalName: buyerName,
      domain: null,
      countryCode,
      buyerType: '公开采购机构',
      fitScore: 0,
      intentScore: 0,
      reachabilityScore: 0,
      contacts: [],
      profile: {
        businessSummary: '公开采购原文列出了该主体及相关产品。采购窗口、买方类型和合作条件待核对。',
        legalIdentity: { registeredName: buyerName, ...(buyerRegistration ? { registrationNumber: buyerRegistration } : {}) },
        fitAnalysis: {
          matchedProducts: [product],
          gaps: ['核对采购规格、场景与当前进度', ...new Set(rows.flatMap((row) => row.reviewReasons ?? []))],
        },
        projectAndPurchaseSignals: rows.map((row) => ({
          signal: [row.sourceExcerpt, ...(row.reviewReasons ?? [])].join(' · '),
          signalType: row.stage === 'RESULT' ? 'HISTORICAL_AWARD' : row.stage === 'CLOSED' ? 'HISTORICAL_NOTICE' : 'PUBLIC_NOTICE',
          observedAt: row.publishedAt,
          sourceUrl: row.sourceUrl,
        })),
        sourceQuality: {
          identity: 'SOURCE_CHECKED',
          procurement: rows.some((row) => row.stage === 'NOTICE' || row.stage === 'UNKNOWN')
            ? 'NOTICE_REVIEW_REQUIRED'
            : 'HISTORICAL_OR_UNDATED',
        },
        procurementResearch: noticeContacts(rows),
        publicProcurement: rows,
      },
      evidence: procurementMarketEvidence(rows),
    };
  });
}
