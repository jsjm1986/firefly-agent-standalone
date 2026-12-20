import type { ProcurementClue } from './development.js';
import { currentPurchasingHead, type ProcurementFinding } from './procurement.js';

export type AwardLink = {
  company: string;
  companyId?: string;
  companyCountry?: string;
  website?: string;
  role: 'WINNER' | 'BIDDER' | 'SUBCONTRACTOR' | 'DISTRIBUTOR';
  /** 原表品项及产地，数量沿用表内单位，不等于上游实采量。 */
  itemOrigins?: { item: number; description: string; quantity: string; unit: string; origin: string }[];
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
  registrationWarning?: boolean;
  buyerWebsite?: string;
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
export type TeamContact = { name: string; role: string; email: string; sourceUrl: string; verification?: MailboxCheck };
export type BuyerRoute = { label: string; url: string; checkedAt: string };
export type RegistryOfficers = { number: string; checkedAt: string; url: string; directors: string[] };
export type CompanyDesk = { email: string; home: string; contact: string; checkedAt: string };
export type TradePreview = {
  supplier: string;
  product: string;
  source: string;
  originCountry?: string;
  quantity?: number;
  unit?: string;
  corroboration?: string;
  observedOn: string;
};
export type ReceiptSample = { consignee: string; date: string; hsCode: string; source: string; observedOn: string };
export type BuyerDisclosure = { buyer: string; product: string; url: string; checkedAt: string } & (
  | { kind: 'SIGNER'; email?: string; person: string; project: string; from: string; until: string; limit: string }
  | { kind: 'SHIPMENT'; ref: string; date: string; supplier: string; quantity: number; unit: string }
  | { kind: 'CONTRACT'; ref: string; date: string; supplier: string; amount: number; currency: string }
);
export type DirectoryRole = {
  receiptAt?: string;
  verification?: MailboxCheck;
  name: string;
  role: string;
  source: string;
  checkedAt: string;
  email?: string;
  method?: 'PUBLISHED' | 'MAILTO';
  mx?: 'FOUND' | 'NONE' | 'UNAVAILABLE';
};
export type DecisionChain = {
  staff?: DirectoryRole[];
  samples?: ReceiptSample[];
  disclosures?: BuyerDisclosure[];
  audit?: {
    signer?: Extract<BuyerDisclosure, { kind: 'SIGNER' }>;
    matched: boolean;
    transaction: boolean;
    approval: boolean;
    recipient: boolean;
    demand: boolean;
    gaps: string[];
  };
  preview?: TradePreview;
  replyLink?: { outbound: string; inbound: string; at: string; recipientMatched?: boolean };

  officers?: RegistryOfficers;
  desk?: CompanyDesk;
  authority?: { name: string; sourceId: string; at: string; scope: 'SELF_REPORTED' | 'DENIED' };
  transactions?: {
    ref: string;
    kind: 'CONTRACT' | 'SHIPMENT';
    party: string;
    date: string;
    product: string;
    url: string;
    quantity?: number;
    unit?: string;
    amount?: number;
    currency?: string;
    status: 'RECORD' | 'AGREEMENT' | 'AMENDED' | 'UNVERIFIED';
  }[];

  relationships: { party: string; kind: 'SHIPMENT' | 'CONTRACT'; date: string; url: string; end?: string; amended: boolean }[];

  activity: { code: string; months: string[]; url: string; related: boolean }[];
  routes: BuyerRoute[];
  liaisons: { name: string; role: string; email: string; url: string; checkedAt: string }[];
  questions: string[];
};
export type SourceReview = {
  sellerReady: boolean;
  subject: string;
  website?: string;
  route: 'PAUSE' | 'INQUIRY' | 'RENEWAL' | 'ENTRY' | 'RESEARCH';
  reason: string;
  question: string;
  source?: string;
  reviewAt?: string;
  missing: string[];
  evidence: { listed: number; namedEmails: number; technical: number; replied: number; approval: boolean; current: boolean };
};
export type ImportReview = SourceReview & {
  shipments: number;
  dates: string[];
  previous: number;
  lanes: { shipper: string; description: string; dates: string[]; gapDays?: number; intervalDays?: number; reviewAt?: string }[];
};
export type PublicBill = { observedAt?: string; master: string; house?: string; arrival: string; shipper?: string; commodity: string };
export type SupplierResearch = {
  supplier: string;
  subject: string;
  source: string;
  checkedAt: string;
  bills?: PublicBill[];
  staff?: DirectoryRole[];
};
export type SupplierTrail = {
  supplier: string;
  orders: number;
  lines: number;
  lastDate: string;
  example: { ref: string; product: string; url: string };
  research: (SupplierResearch & { match: 'NAME_ONLY' | 'UNCONFIRMED' })[];
};
export type CommercialEntry = {
  kind: 'INQUIRY' | 'RETURN' | 'CONTRACT' | 'REPLENISH' | 'ALTERNATE' | 'AWARD' | 'BID' | 'ACCESS' | 'SCOPE' | 'VERIFY';
  title: string;
  basis: string;
  investigate: string;
  trigger: string;
  stop: string;
  reviewAt?: string;
  deadline?: string;
  source?: string;
  blockers: string[];
  qualified: boolean;
  projects?: number;
  windows?: ChannelWindow[];
};
export type SupplyCandidate = {
  commercialEntry?: CommercialEntry;
  supplierResearch?: SupplierResearch[];
  upstream?: SupplierTrail[];

  researchStaff?: DirectoryRole[];
  receiptSamples?: ReceiptSample[];
  buyerDisclosures?: BuyerDisclosure[];
  publicPreview?: TradePreview;
  registryOfficers?: RegistryOfficers;
  companyDesk?: CompanyDesk;
  researchRoutes?: BuyerRoute[];
  researchLiaisons?: ProcurementFinding[];
  relatedCodes?: string[];
  decisionChain?: DecisionChain;
  priorConversation?: boolean;
  teamChecks?: (TeamContact & { verification: MailboxCheck })[];
  siteSource?: string;
  siteCheckedAt?: string;
  directory?: DirectoryContact[];
  directoryReviews?: DirectoryReview[];
  sourcingReview?: SourceReview;
  opportunity?: SupplierOpportunity;
  supplierPages?: {
    origin?: 'NOTICE' | 'WEBSITE';
    url: string;
    label: string;
    checkedAt: string;
    contact?: ProcurementFinding;
    listUrl?: string;
  }[];
  buyerLink?: {
    evidence: 'RFQ' | 'INQUIRY' | 'TRADE' | 'IMPORT_LIST' | 'SOURCING' | 'ENTRY' | 'NONE';
    evidenceUrl?: string;
    team?: TeamContact[];
    people: {
      name: string;
      role: string;
      sourceUrl: string;
      email?: string;
      checkedAt?: string;
      job?: 'LISTED' | 'CORROBORATED';
      mail: 'NO_ADDRESS' | 'DOMAIN' | 'CHECKED' | 'REPLIED' | 'RISK';
    }[];
    months: number;
    years: number;
    contactable: boolean;
    note: string;
  };
  historyStatus?: 'WEBSITE' | 'TRADE' | 'AWARD' | 'CATEGORY' | 'SUPPLEMENT';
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
  excludedByRule?: boolean;
  priority: 'CHECK_FIRST' | 'CHECK' | 'HOLD';
  reason: string;
  next: string;
};
export type ChannelWindow = { buyer: string; noticeId: string; url: string; checked: string; deadline: string; domestic: boolean };
export type SupplyTrace = {
  channelWindows?: ChannelWindow[];
  importReviews?: ImportReview[];
  importLeads?: (SupplierResearch & { retained?: boolean; keyword?: string; bills: PublicBill[] })[];
  siteProgress?: { total: number; attempted: number; selected: number; verified: number };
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
  const usable = all.filter(
    ({ c }) => c.priority !== 'HOLD' && c.sourcingReview?.sellerReady !== false && c.sourcingReview?.route !== 'PAUSE',
  );
  return {
    companies: unique(all),
    qualified: unique(usable.filter(({ c }) => c.commercialEntry?.qualified)),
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
  awardLine?: { itemId: string; unitPrice: number; sourceUrl: string };
  orderLine?: { number: string; line: string; unitCode?: string; department?: string; unitPrice?: number; reportedCount?: number };
  contractBasis?: 'AGREEMENT';
  laterDisclosure?: { filed: string; url: string };
  contractEnd?: string;
  projectContact?: { name?: string; email: string; mx?: ProcurementFinding['mx'] };
  quantity?: number;
  unit?: string;
  queryHs?: string;
  lastObserved?: string;
  website?: string;
  buyerId?: string;
  supplierId?: string;
  period?: 'MONTH' | 'YEAR';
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

const directoryHost = (value: string) => {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password && !url.port ? url.hostname.replace(/^www\./, '') : '';
};
const normalizedOwner = (value: string) => value.trim().normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
export function noticeAddresses(n: ProcurementClue, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const host = directoryHost(n.buyerWebsite ?? '');
  const age = Date.parse(today) - Date.parse(n.checked);
  if (
    !host ||
    !n.websiteChecked ||
    !n.buyer.trim() ||
    n.stage !== 'deadline' ||
    !(n.deadline > today) ||
    !(age >= 0 && age <= 2 * 86400000) ||
    n.reviewReasons?.length ||
    n.bidScope === 'DOMESTIC' ||
    n.provider === 'VIETNAM'
  )
    return [];
  const rows = n.details ?? [];
  return rows.filter((f) => {
    const address = f.email?.toLowerCase();
    if (
      !address ||
      !f.name ||
      !f.role ||
      f.kind !== 'PERSON_EMAIL' ||
      f.mx !== 'FOUND' ||
      f.countryCode !== n.country ||
      !currentPurchasingHead(f, today) ||
      !(Date.parse(f.checkedAt) <= now) ||
      directoryHost(f.sourceUrl) !== host ||
      directoryHost(f.anchorUrl) !== host ||
      address.split('@')[1] !== host ||
      /^(?:info|team|procurement|purchasing|buyer|support|supplier|contact|admin|office|sales|tenders?|sourcing|vendor|achats|compras|einkauf)(?:[+._-]|@)/i.test(
        address,
      )
    )
      return false;
    const text = normalizedOwner(f.sourceExcerpt);
    if (![address, f.name, f.role].every((part) => text.includes(normalizedOwner(part)))) return false;
    return !rows.some(
      (o) =>
        (o.email?.toLowerCase() === address && (o.purpose || (o.name && normalizedOwner(o.name) !== normalizedOwner(f.name!)))) ||
        (o.name &&
          normalizedOwner(o.name) === normalizedOwner(f.name!) &&
          (o.tenure === 'HISTORICAL' || (o.email && o.email.toLowerCase() !== address))),
    );
  });
}

export function noticeMailbox(n: ProcurementClue, f: ProcurementFinding, now = Date.now()) {
  return n.mailboxChecks?.find((row) => {
    const age = now - Date.parse(row.check.checkedAt);
    return (
      row.email === f.email?.toLowerCase() &&
      row.name === f.name &&
      row.sourceUrl === f.sourceUrl &&
      row.check.provider === 'Hunter' &&
      age >= 0 &&
      age <= 30 * 86400000
    );
  })?.check;
}

export function eligibleAddresses(traces: SupplyTrace[], signals: ProcurementClue[] = []) {
  const allowed = new Set<string>(),
    veto = new Set<string>();
  const domains = eligibleDomains(traces);
  const owners = new Map<string, string>();
  const claim = (address: string, country: string, buyer: string, name: string) => {
    const owner = JSON.stringify([country, normalizedOwner(buyer), normalizedOwner(name)]);
    if (owners.has(address) && owners.get(address) !== owner) veto.add(address);
    owners.set(address, owner);
  };
  for (const t of traces)
    for (const c of t.candidates) {
      if (t.stale || !c.identityChecked || c.priority === 'HOLD') continue;
      for (const m of c.decisionChain?.staff ?? []) {
        const address = m.email?.toLowerCase(),
          host = directoryHost(c.website ?? '');
        if (
          !address ||
          !host ||
          !domains.has(host) ||
          !m.name ||
          !m.role ||
          !m.method ||
          m.mx !== 'FOUND' ||
          directoryHost(m.source) !== host ||
          address.split('@')[1] !== host ||
          c.review?.fit === 'HOLD' ||
          (c.country && c.country !== t.country)
        )
          continue;
        const age = Date.now() - Date.parse(m.checkedAt);
        if (!(age >= 0 && age <= 7 * 86400000)) continue;
        if (
          (m.verification && ['INVALID', 'RISKY'].includes(m.verification.status)) ||
          c.findings.some((f) => f.email?.toLowerCase() === address && (f.purpose || f.name !== m.name || f.role !== m.role))
        ) {
          veto.add(address);
          continue;
        }
        claim(address, t.country, c.company, m.name);
        allowed.add(address);
      }
      for (const m of c.buyerLink?.team ?? []) {
        const address = m.email.toLowerCase(),
          host = directoryHost(c.website ?? '');
        if (m.verification && ['INVALID', 'RISKY'].includes(m.verification.status)) veto.add(address);
        if (
          !host ||
          !domains.has(host) ||
          address.split('@')[1] !== host ||
          !m.name ||
          !m.role ||
          directoryHost(m.sourceUrl) !== host ||
          c.review?.fit === 'HOLD' ||
          (c.country && c.country !== t.country)
        )
          continue;
        const rows = c.findings.filter((f) => f.email?.toLowerCase() === address);
        if (rows.some((f) => f.purpose || f.name !== m.name || f.role !== m.role)) {
          veto.add(address);
          continue;
        }
        if (
          !rows.some(
            (f) =>
              f.kind === 'PERSON_EMAIL' &&
              f.authority === 'PROCUREMENT_ROLE' &&
              f.tenure === 'CURRENT_DIRECTORY' &&
              f.mx === 'FOUND' &&
              f.countryCode === t.country &&
              f.sourceUrl === m.sourceUrl &&
              directoryHost(f.anchorUrl) === host &&
              Date.parse(f.checkedAt) <= Date.now() &&
              Date.parse(f.checkedAt) >= Date.now() - 7 * 86400000,
          )
        )
          continue;
        claim(address, t.country, c.company, m.name);
        allowed.add(address);
      }
      for (const a of c.assurance ?? []) {
        const address = a.email?.toLowerCase();
        if (!address) continue;
        if (a.mail === 'BOUNCED' || a.job === 'CONFLICT' || a.verification?.status === 'INVALID') veto.add(address);
        const host = directoryHost(c.website ?? '');
        const age = Date.now() - Date.parse(a.checkedAt);
        if (
          a.mail === 'DOMAIN' &&
          ['CORROBORATED', 'LISTED'].includes(a.job) &&
          host &&
          domains.has(host) &&
          address.split('@')[1] === host &&
          a.name &&
          a.urls?.some((u) => directoryHost(u) === host) &&
          age >= 0 &&
          age <= 30 * 86400000
        ) {
          claim(address, c.country ?? t.country, c.company, a.name);
          allowed.add(address);
        }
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
  for (const signal of signals) {
    for (const f of noticeAddresses(signal)) {
      const email = f.email!.toLowerCase();
      claim(email, signal.country, signal.buyer, f.name!);
      if (noticeMailbox(signal, f)?.status === 'INVALID') veto.add(email);
      allowed.add(email);
    }
  }
  for (const address of allowed) {
    if (
      /^(?:procurement|sales|info|team|contact|jobs|noreply|office|purchasing|admin|buyer|tenders?|support|sourcing|suppliers?|compras|achats|einkauf)(?:@|[+._-])/i.test(
        address,
      )
    )
      veto.add(address);
  }
  for (const address of veto) allowed.delete(address);
  return allowed;
}

// Derived from the policy-filtered projection only. This list never grants send permission.
export const buyerStages = {
  REPLIED: '已回复可推进',
  FIRST: '首联待审批',
  DEMAND: '在期需求待核',
  HISTORY: '有采购依据',
  NURTURE: '长期培育',
  TARGET: '潜在客户',
  HOLD: '暂停推进',
} as const;
export type BuyerStage = keyof typeof buyerStages;
export function buyerStage(c: SupplyCandidate, stale = false): BuyerStage {
  const link = c.buyerLink;
  if (stale || c.priority === 'HOLD' || c.review?.fit === 'HOLD' || c.review?.demand === 'CONFLICT' || c.opportunity?.stage === 'HOLD')
    return 'HOLD';
  if (c.sourcingReview?.sellerReady === false || c.sourcingReview?.route === 'PAUSE') return 'HOLD';
  if (link?.contactable && c.identityChecked && c.review?.demand === 'CURRENT') return 'REPLIED';
  if (c.review?.demand === 'CURRENT' || link?.evidence === 'RFQ' || link?.evidence === 'INQUIRY') {
    if (
      !c.priorConversation &&
      !c.replyConfirmed &&
      c.identityChecked &&
      c.review?.demand === 'CURRENT' &&
      c.review.fit === 'POTENTIAL' &&
      link?.evidence === 'RFQ' &&
      link.people.some((p) => p.email && p.mail === 'CHECKED')
    )
      return 'FIRST';
    return 'DEMAND';
  }
  if (c.priorConversation || c.purchases?.cycle || c.opportunity?.reviewAt || link?.evidence === 'ENTRY') return 'NURTURE';
  if (c.review?.demand === 'HISTORY' || c.purchases?.rows.some((r) => r.origin !== 'DOCUMENT') || link?.evidence === 'SOURCING')
    return 'HISTORY';
  return 'TARGET';
}
export function buyerNext(c: SupplyCandidate, stale = false) {
  const stage = buyerStage(c, stale);
  if (stale) return '先刷新过期证据';
  if (c.sourcingReview?.route === 'PAUSE') return c.sourcingReview.question;
  if (c.sourcingReview?.sellerReady === false) return '我方产品或用途依据不完整，仅保留为研究样本；请核对企业画像与本次选品。';
  if (stage !== 'HOLD' && c.decisionChain?.authority?.scope === 'DENIED') return '本人已说明不掌握最终审批权，请核实实际签批人';
  if (stage === 'FIRST') return '核对采购权限和联络许可，准备首封草稿，审批后才能发送';
  if (stage === 'REPLIED') return '查看原会话，核对负责人和最近承诺，按客户要求继续';
  if (stage === 'DEMAND') {
    if (c.priorConversation) return '核对已有往来和最新需求，继续原会话';
    if (!c.buyerLink?.people.length) return '核对在职采购负责人和项目权限';
    if (!c.buyerLink.people.some((p) => p.email && p.mail === 'CHECKED')) return '核实负责人工作邮箱的实际可达性';
    return c.review?.missing[0] || c.next;
  }
  if (c.commercialEntry) return c.commercialEntry.blockers[0] ?? c.commercialEntry.investigate;
  return c.next;
}
