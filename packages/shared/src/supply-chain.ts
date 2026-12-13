import { currentPurchasingHead, type ProcurementFinding } from './procurement.js';

export type AwardLink = {
  company: string;
  companyId?: string;
  companyCountry?: string;
  website?: string;
  role: 'WINNER' | 'BIDDER' | 'SUBCONTRACTOR' | 'DISTRIBUTOR';
  registry?: { url: string; excerpt: string; email?: string };
  buyer: string;
  title: string;
  noticeId: string;
  date: string;
  url: string;
  excerpt: string;
  match: 'PRODUCT' | 'CATEGORY';
};

export type SupplyEvidence = AwardLink & {
  origin: 'PUBLIC' | 'DOCUMENT' | 'REFERENCE' | 'SEARCH';
  path: 'PROJECT' | 'BUYER' | 'RELATED' | 'UPSTREAM';
  via?: string;
};
export type SourcingSignal = {
  origin?: 'WEBSITE' | 'CONTRACT' | 'NOTICE';
  kind: 'RFQ' | 'IMPORT' | 'SUPPLIER_ENTRY' | 'OUTSOURCE' | 'IN_HOUSE' | 'NO_PURCHASE';
  scope: 'PRODUCT' | 'COMPANY';
  url: string;
  excerpt: string;
  checkedAt: string;
  published?: string;
  deadline?: string;
};
export const signalTitles = {
  RFQ: '征集报价',
  IMPORT: '进口记录',
  SUPPLIER_ENTRY: '供应商准入',
  OUTSOURCE: '外部采购',
  IN_HOUSE: '自主生产或交付',
  NO_PURCHASE: '暂不采购',
};
export type SourcingReview = {
  demand: 'CURRENT' | 'HISTORY' | 'CONFLICT' | 'UNKNOWN';
  fit: 'REPLIED' | 'POTENTIAL' | 'REVIEW' | 'HOLD';
  reasons: string[];
  missing: string[];
  next: string;
};
export type SupplierOpportunity = {
  stage: 'RECHECK' | 'ALTERNATE' | 'RENEWAL' | 'OPEN' | 'HOLD';
  why: string;
  next: string;
  suppliers: string[];
  refs: string[];
  reviewAt?: string;
};
export type DirectoryReview = {
  verification?: MailboxCheck;
  email: string;
  status: 'MATCH' | 'CONFLICT' | 'UNCONFIRMED';
  reason: string;
  urls: string[];
  checkedAt: string;
};
export type DirectoryContact = { name: string; role: string; email: string; source: string; lastSeen: string; checkedAt: string };
export type SupplyCandidate = {
  directory?: DirectoryContact[];
  directoryReviews?: DirectoryReview[];
  opportunity?: SupplierOpportunity;
  supplierPages?: { url: string; label: string; checkedAt: string; contact?: ProcurementFinding; listUrl?: string }[];
  historyStatus?: 'TRADE' | 'AWARD' | 'CATEGORY' | 'SUPPLEMENT';
  knownVia?: 'CUSTOMER' | 'SUPPLY' | 'PROJECT';
  assurance?: ContactAssurance[];
  purchases?: PurchaseHistory;
  sourcing?: { signals: SourcingSignal[]; checked: string[]; gaps: string[] };
  review?: SourcingReview;
  company: string;
  companyId?: string;
  country?: string;
  evidence: SupplyEvidence[];
  website?: string;
  identityChecked: boolean;
  findings: ProcurementFinding[];
  replyConfirmed?: boolean;
  priority: 'CHECK_FIRST' | 'CHECK' | 'HOLD';
  reason: string;
  next: string;
};
export type SupplyTrace = {
  basis?: 'HISTORY';
  buyerPurchases?: PurchaseHistory;
  country: string;
  product: string;
  buyer: string;
  reportId: string;
  demands: { noticeId: string; title: string; url: string; deadline: string }[];
  checkedAt: string;
  candidates: SupplyCandidate[];
  gaps: string[];
  sources: { url: string; title: string }[];
  stale?: boolean;
};
export const supplyRoles = { WINNER: '中标供货', BIDDER: '参与投标', SUBCONTRACTOR: '分包', DISTRIBUTOR: '经销' };
export const supplyPaths = { PROJECT: '同一项目', BUYER: '同一采购方', RELATED: '其他相关项目', UPSTREAM: '上一级供货关系' };

export function supplySummary(traces: SupplyTrace[]) {
  const all = traces.filter((t) => !t.stale).flatMap((t) => t.candidates.map((c) => ({ c, market: t.country })));
  const unique = (items: typeof all) =>
    new Set(items.map(({ c, market }) => [c.country ?? market, c.companyId || c.company.normalize('NFKC').trim().toLowerCase()].join('|')))
      .size;
  const usable = all.filter(({ c }) => c.priority !== 'HOLD');
  return {
    companies: unique(all),
    corroborated: unique(usable.filter(({ c }) => c.assurance?.some((a) => a.job === 'CORROBORATED'))),
    deliverable: unique(usable.filter(({ c }) => c.assurance?.some((a) => a.verification?.status === 'VALID' && a.mail !== 'BOUNCED'))),
    verifiedMail: unique(usable.filter(({ c }) => c.assurance?.some((a) => a.mail === 'REPLIED'))),
    trading: unique(
      usable.filter(({ c }) => c.purchases?.rows.some((r) => r.origin !== 'DOCUMENT' && r.kind !== 'AWARD' && r.scope === 'PRODUCT')),
    ),
    cycles: unique(usable.filter(({ c }) => c.purchases?.cycle?.state === 'REVIEW')),
    current: unique(usable.filter(({ c }) => c.review?.demand === 'CURRENT')),
    historical: unique(usable.filter(({ c }) => c.review?.demand === 'HISTORY')),
    potential: unique(usable.filter(({ c }) => c.review?.fit === 'POTENTIAL')),
    requested: unique(usable.filter(({ c }) => c.review?.fit === 'REPLIED')),
    first: unique(usable.filter(({ c }) => c.priority === 'CHECK_FIRST')),
    withHead: unique(usable.filter(({ c }) => c.findings.some((f) => currentPurchasingHead(f)))),
    withMx: unique(usable.filter(({ c }) => c.findings.some((f) => f.email && f.mx === 'FOUND'))),
    withReply: unique(usable.filter(({ c }) => c.replyConfirmed)),
  };
}
export type PurchaseRecord = {
  queryHs?: string;
  lastObserved?: string;
  website?: string;
  buyerId?: string;
  supplierId?: string;
  period?: 'MONTH';
  kind: 'CONTRACT' | 'SHIPMENT' | 'AWARD';
  ref: string;
  date: string;
  buyer: string;
  supplier: string;
  product: string;
  country: string;
  url: string;
  scope: 'PRODUCT' | 'CATEGORY';
  amount?: number;
  currency?: string;
  hsCode?: string;
  origin: 'PUBLIC' | 'DOCUMENT' | 'LICENSED';
  sourceName?: string;
  identityUrl?: string;
};
export type CustomsMarket = {
  country: string;
  hsCode: string;
  checkedAt: string;
  gaps: string[];
  series: { source: string; url: string; mirror: boolean; partner: string; months: { month: string; usd: number; kg?: number }[] }[];
};
export type MailboxCheck = { status: 'VALID' | 'INVALID' | 'RISKY' | 'UNKNOWN'; checkedAt: string; provider: 'Hunter' };
export type ContactAssurance = {
  verification?: MailboxCheck;
  name: string;
  email?: string;
  job: 'LISTED' | 'CORROBORATED' | 'CONFLICT' | 'UNVERIFIED';
  mail: 'UNKNOWN' | 'DOMAIN' | 'REPLIED' | 'BOUNCED';
  role: string;
  urls: string[];
  reasons: string[];
  checkedAt: string;
};
export type PurchaseCycle = {
  kind: 'CONTRACT' | 'SHIPMENT';
  dates: string[];
  intervalDays: number;
  earliest: string;
  latest: string;
  reviewAt: string;
  state: 'UPCOMING' | 'REVIEW' | 'EXPIRED';
  why: string;
};
export type PurchaseHistory = { rows: PurchaseRecord[]; gaps: string[]; cycle?: PurchaseCycle; checkedAt: string };

export function eligibleDomains(traces: SupplyTrace[]) {
  const owners = new Map<string, Set<string>>();
  const eligible = new Set<string>();
  for (const t of traces)
    for (const c of t.candidates) {
      if (t.stale || !c.identityChecked || !c.website) continue;
      const url = URL.parse(c.website);
      if (!url || url.protocol !== 'https:') continue;
      const domain = url.hostname.replace(/^www\./, '');
      if (!owners.has(domain)) owners.set(domain, new Set());
      owners.get(domain)!.add([c.country ?? t.country, c.companyId, c.company.toLowerCase()].join('|'));
      if (c.priority !== 'HOLD' && c.review?.fit !== 'HOLD') eligible.add(domain);
    }
  return new Set([...eligible].filter((d) => owners.get(d)?.size === 1));
}

export function eligibleAddresses(traces: SupplyTrace[]) {
  const allowed = new Set<string>(),
    veto = new Set<string>();
  const domains = eligibleDomains(traces);
  for (const t of traces)
    for (const c of t.candidates) {
      if (t.stale || !c.identityChecked || c.priority === 'HOLD') continue;
      for (const a of c.assurance ?? []) {
        const address = a.email?.toLowerCase();
        if (!address) continue;
        if (a.mail === 'BOUNCED' || a.job === 'CONFLICT' || a.verification?.status === 'INVALID') veto.add(address);
        if (a.mail === 'DOMAIN' && ['CORROBORATED', 'LISTED'].includes(a.job)) allowed.add(address);
      }
      for (const check of c.directoryReviews ?? []) {
        const address = check.email.toLowerCase();
        if (check.status === 'CONFLICT' || check.verification?.status === 'INVALID') veto.add(address);
        const host = c.website && URL.parse(c.website)?.hostname.replace(/^www[.]/, '');
        if (
          check.status === 'MATCH' &&
          host &&
          domains.has(host) &&
          address.split('@')[1] === host &&
          c.directory?.some((a) => a.email === address) &&
          Date.parse(check.checkedAt) <= Date.now() &&
          Date.parse(check.checkedAt) >= Date.now() - 7 * 86400000
        )
          allowed.add(address);
      }
    }
  for (const address of veto) allowed.delete(address);
  return allowed;
}
