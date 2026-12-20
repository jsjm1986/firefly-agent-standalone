import { assessImports, assessBuyer } from './buyer-assessment.js';
import { filterTrade, projectSuppliers } from './upstream.js';
import { isDealerListing } from '@firefly/domain';
import { reviewProof, discoverDisclosures } from './procurement-audit.js';
import { linkedReply, deliveryReport } from '../mail/thread-proof.js';
import { linkBuyer } from './buyer-link.js';
import { supplierOpportunity } from './supplier-opportunity.js';
import { historyOf } from './purchase-history.js';
import { z } from 'zod';
import {
  inspectSourcing,
  parseVietnamAwardPages,
  buyerTypeMatches,
  checkMailDomains,
  reviewPublicPages,
  type AwardReader,
  type ModelGateway,
  type PublicResearchEvidence,
} from '@firefly/domain';
import {
  currentPurchasingHead,
  type AwardLink,
  type Principal,
  type ProcurementClue,
  type PurchaseRecord,
  type ProcurementFinding,
  type ProcurementWatch,
  type SupplyCandidate,
  type SupplyEvidence,
  type SupplyTrace,
} from '@firefly/shared';
import type { Claim, Repository } from '../db/types.js';
import type { WebsiteSourceFetcherLike } from '../routes/sources.js';
import { contactPolicies } from '../db/contact-policy.js';
import { domainKey } from '../db/customer-intake.js';
import { buyerIdentity, discoveryFeedback } from './buyer-feedback.js';
import { decisionChain } from './buyer-decision-chain.js';
import { productInquiry, sourcingReview } from './sourcing-review.js';
import { isMailboxBounce, isSyncedMail, responseStrategy } from './response-strategy.js';
import { loadBusinessClaims, normalizedFactText as norm } from '../db/profile-facts.js';
import { commercialEntry, familyOf, sellerScope, relatedProduct } from './commercial-entry.js';
import { matchingTarget } from './market-selection.js';
import { assessContactMail, inspectContactAssurance } from './contact-assurance.js';
import { verifiedInbound } from './procurement-qualification.js';

const nameKey = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const https = z
  .url({ protocol: /^https$/ })
  .max(1500)
  .refine((v) => {
    if (!URL.canParse(v)) return false;
    const u = new URL(v);
    return (
      !u.username &&
      !u.password &&
      !u.port &&
      u.hostname.includes('.') &&
      !/^[.\d]+$|\.(invalid|local|internal|localhost)$/i.test(u.hostname) &&
      !/token|password|signature|api[_-]?key|credential|secret/i.test(u.search)
    );
  });
const label = z.string().trim().min(2).max(320);
const code = z.string().regex(/^[A-Z]{2}$/);
const award = z.object({
  company: label,
  companyCountry: code.optional(),
  companyId: z.string().trim().min(2).max(80).optional(),
  buyer: label,
  role: z.enum(['WINNER', 'BIDDER', 'DISTRIBUTOR', 'SUBCONTRACTOR']),
  title: z.string().trim().min(2).max(1200),
  date: z.iso.date(),
  noticeId: z.string().trim().min(1).max(180),
  url: https,
  excerpt: z.string().trim().min(10).max(1800),
  website: https.optional(),
  match: z.enum(['PRODUCT', 'CATEGORY']),
  registry: z.object({ url: https, excerpt: z.string().max(900), email: z.email().optional() }).optional(),
});
// 仅在启动时明确补充，交由审核者确认。补充信息不等同平台数据，不允许写入邮箱、采购权限或核验状态。
export const chainSource = award
  .omit({ registry: true })
  .extend({ country: code, project: z.string().trim().min(1).max(150) })
  .strict();
type Reference = z.infer<typeof chainSource>;
type Base = Pick<SupplyTrace, 'buyer' | 'country' | 'product' | 'demands' | 'reportId'>;
const same = (x: string, y: string) => !!nameKey(x) && nameKey(x) === nameKey(y);
const inMarket = (r: Reference, t: Base) => r.country === t.country && t.demands.some((d) => d.noticeId === r.project);
const traceKey = (t: Base) => [t.reportId, t.product, t.country, nameKey(t.buyer)].join('|');
const byPriority = (c: SupplyCandidate) => (c.priority === 'HOLD' ? 2 : c.priority === 'CHECK_FIRST' ? 0 : 1);
const websiteKey = (u: string) => u.replace(/\/$/, '');
const age = (date: string, now: number) => (now - Date.parse(date)) / 86400000;

export function demandGroups(rows: ProcurementClue[], today: string) {
  const groups = new Map<string, Base>();
  for (const n of rows) {
    if (!(n.stage === 'deadline' || n.pendingReview) || !n.buyer || !n.noticeId || n.deadline <= today || n.stage === 'closed') continue;
    const key = traceKey({ ...n, demands: [] });
    const group = groups.get(key) ?? { country: n.country, product: n.product, reportId: n.reportId, buyer: n.buyer, demands: [] };
    if (!group.demands.some((d) => d.url === n.url))
      group.demands.push({ noticeId: n.noticeId, url: n.url, title: n.title, deadline: n.deadline });
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.demands[0]!.deadline.localeCompare(b.demands[0]!.deadline));
}

type InputLink = AwardLink & { origin: SupplyEvidence['origin'] };
export function routeSuppliers(group: Base, rows: InputLink[], now: number): SupplyCandidate[] {
  const buckets = new Map<string, SupplyEvidence[]>();
  const valid = rows.filter(
    (r) =>
      award.safeParse(r).success &&
      age(r.date, now) >= 0 &&
      age(r.date, now) <= 1096 &&
      nameKey(r.company) &&
      !same(r.company, group.buyer) &&
      !same(r.company, r.buyer),
  );
  const direct = new Set(valid.filter((r) => r.origin === 'PUBLIC' && same(r.buyer, group.buyer)).map((r) => nameKey(r.company)));
  const ids = new Map<string, Set<string>>();
  const name = (r: InputLink) => (r.companyCountry ?? group.country) + '|' + nameKey(r.company);
  for (const r of valid) if (r.companyId) ids.set(name(r), new Set([...(ids.get(name(r)) ?? []), r.companyId]));
  for (const r of valid) {
    const own = same(r.buyer, group.buyer);
    const path = own
      ? group.demands.some((d) => d.noticeId === r.noticeId)
        ? 'PROJECT'
        : 'BUYER'
      : direct.has(nameKey(r.buyer))
        ? 'UPSTREAM'
        : 'RELATED';
    const code = r.companyCountry ?? group.country;
    const known = ids.get(name(r));
    const id = r.companyId || (known?.size === 1 ? [...known][0] : undefined);
    const key = code + '|' + (id ? 'id:' + id : 'name:' + nameKey(r.company));
    const list = buckets.get(key) ?? [];
    if (!list.some((l) => l.url === r.url && l.noticeId === r.noticeId && l.role === r.role && same(l.buyer, r.buyer)))
      list.push({ ...r, path, ...(path === 'UPSTREAM' ? { via: r.buyer } : {}) });
    buckets.set(key, list);
  }
  const candidates: SupplyCandidate[] = [];
  for (const list of buckets.values()) {
    list.sort(
      (a, b) =>
        Number(b.role === 'WINNER' && b.origin === 'PUBLIC') - Number(a.role === 'WINNER' && a.origin === 'PUBLIC') ||
        Number(a.origin !== 'PUBLIC') - Number(b.origin !== 'PUBLIC') ||
        b.date.localeCompare(a.date),
    );
    const first = list[0]!;
    const strong = list.filter((l) => l.origin === 'PUBLIC' && age(l.date, now) <= 730);
    const names = list.map((l) => name(l).replace(/ limited$/, ' ltd'));
    const suffix = / (?:ltd|inc|llc|ltda|gmbh|plc)$/;
    const conflict =
      new Set(names.map((n) => n.replace(suffix, ''))).size > 1 ||
      new Set(names.filter((n) => suffix.test(n))).size > 1 ||
      list.some((l) => (ids.get(name(l))?.size ?? 0) > 1) ||
      new Set(list.flatMap((l) => (l.website ? [domainKey(l.website)] : []))).size > 1;
    const close = strong.some((l) => l.match === 'PRODUCT' && l.path !== 'RELATED');
    const repeat = new Set(strong.filter((l) => l.match === 'PRODUCT' && l.role === 'WINNER').map((l) => l.noticeId)).size >= 2;
    const related = list.every((l) => l.path === 'RELATED');
    // 对于需要外部补充的市场，仅将同一登记号在同一采购方多次出现作为优先核查理由。
    const repeatedBid =
      new Set(
        list
          .filter((l) => l.companyId && l.path === 'BUYER' && age(l.date, now) <= 365 && (l.role === 'WINNER' || l.role === 'BIDDER'))
          .map((l) => l.noticeId),
      ).size >= 2;
    const won = strong.filter((l) => l.role === 'WINNER' && l.companyId && l.path !== 'RELATED');
    const priority = conflict ? 'HOLD' : close || repeat || repeatedBid ? 'CHECK_FIRST' : 'CHECK';
    const reason = conflict
      ? '同名主体或官网存在冲突'
      : won.length
        ? new Set(won.map((l) => l.noticeId)).size > 1
          ? '多次中标，核对下一次选厂时间、品类和外采分工'
          : '已查到中标结果，核对外采范围和备选供应商准入'
        : repeatedBid
          ? '近一年多次参与同一买方的项目，核对本次参与情况'
          : !strong.length
            ? '补充或较早的项目资料，关系待核实'
            : repeat
              ? '多次中标相关产品，需查外采范围'
              : close
                ? '有直接项目或供货关系依据'
                : related
                  ? '其他项目的相关企业，未证实参与本次采购'
                  : '有同一买方的相关记录，仍需核对规格';
    const originLink =
      !conflict &&
      list.find(
        (l) => l.role === 'WINNER' && l.path !== 'RELATED' && (l.origin === 'PUBLIC' || l.origin === 'DOCUMENT') && l.itemOrigins?.length,
      );
    const originItem = originLink
      ? (originLink.itemOrigins?.find((x) => x.origin.includes('+')) ?? originLink.itemOrigins?.[0])
      : undefined;
    candidates.push({
      company: first.company,
      companyId: list.find((l) => l.companyId)?.companyId,
      country: list.find((l) => l.companyCountry)?.companyCountry,
      priority,
      reason:
        originLink && originItem
          ? reason +
            '。' +
            (originLink.origin === 'DOCUMENT' ? '补充材料' : '公开清单') +
            '第' +
            originItem.item +
            '项列明产地 ' +
            originItem.origin +
            '，上游下单主体待核'
          : reason,
      identityChecked: false,
      evidence: list.slice(0, 10),
      findings: [],
      next: conflict
        ? '核对登记号与法人，暂停开发'
        : originItem
          ? '按品项核对原厂、当地配套分工、换厂审批、样品验证和选厂截止日'
          : '核对企业官网、供货范围及是否对外采购',
    });
  }
  return candidates.sort(
    (a, b) =>
      byPriority(a) - byPriority(b) ||
      Number(!a.evidence.some((e) => e.match === 'PRODUCT')) - Number(!b.evidence.some((e) => e.match === 'PRODUCT')) ||
      b.evidence.length - a.evidence.length ||
      b.evidence[0]!.date.localeCompare(a.evidence[0]!.date),
  );
}

// Search only provides research leads. Require both parties in a contiguous passage on a returned page.
// Even when matched it cannot upgrade to a structured award or prove the supplier's procurement intent.
async function webLinks(batch: Batch[], gateway: ModelGateway, reader: WebsiteSourceFetcherLike, keywords: Record<string, string>) {
  if (!gateway.searchSupply) throw new Error('缺少联网研究服务');
  const raw = await gateway.searchSupply({
    product: batch[0]!.group.product,
    projects: batch.flatMap(({ group, links, closed }) =>
      group.demands.slice(0, 3).map((d) => ({
        country: group.country,
        buyer: group.buyer,
        title: d.title,
        noticeId: d.noticeId,
        companies: [...new Set(links.map((l) => l.company))].slice(0, 8),
        previousNotices: closed?.map((c) => c.noticeId).slice(0, 5),
        previousTitles: closed?.slice(0, 5).map((c) => c.title),
      })),
    ),
  });

  const sources = new Set([...raw.sourceUrls].map(websiteKey));
  const cited = (s?: string): s is string => !!s && https.safeParse(s).success && sources.has(websiteKey(s));
  for (const b of batch) {
    if (b.group.country !== 'VN' || !b.closed?.length) continue;
    const history = b.closed;
    const docs = (raw.awardPages ?? []).filter((page) => cited(page.url)).slice(0, 6);
    for (const url of [...raw.sourceUrls]
      .filter((u) => /^https:\/\/dauthau\.asia\/ketqua\/luachon-nhathau\//.test(u) && cited(u) && !docs.some((d) => d.url === u))
      .slice(0, 3)) {
      const page = await reader.fetch(url, AbortSignal.timeout(4500)).catch(() => null);
      if (page && websiteKey(page.canonicalUrl) === websiteKey(url)) docs.push({ url, text: page.text });
    }
    const result = parseVietnamAwardPages(
      {
        country: b.group.country,
        product: b.group.product,
        keyword: keywords[b.group.country] ?? '',
        buyer: b.group.buyer,
        signal: AbortSignal.timeout(3000),
      },
      docs,
    );
    for (const r of result.links) {
      if (r.role !== 'WINNER' || !history.some((c) => c.noticeId.split('-')[0] === r.noticeId.split('-')[0] && same(c.title, r.title)))
        continue;
      if (!b.links.some((l) => l.url === r.url && l.companyId === r.companyId && l.role === r.role))
        b.links.push({ ...r, origin: 'PUBLIC' });
      if (!b.sources.some((s) => s.url === r.url)) b.sources.push({ url: r.url, title: '核对授标原文 · ' + r.noticeId });
    }
    const covered = history.filter((n) =>
      b.links.some(
        (r) =>
          r.origin === 'PUBLIC' && r.role === 'WINNER' && r.noticeId.split('-')[0] === n.noticeId.split('-')[0] && same(r.title, n.title),
      ),
    );
    if (covered.length < history.length)
      b.gaps.push(history.length - covered.length + ' 个近期截标项目的授标原文未能核实，请留待下轮复查。');
  }
  const data = z.object({ links: z.array(z.unknown()).max(20) }).parse(JSON.parse(raw.outputText));
  const pages = new Map<string, Promise<string>>();
  for (const value of data.links.slice(0, 12)) {
    const r = z.record(z.string(), z.string()).safeParse(value).data;
    if (!r) continue;
    const b = batch.find(({ group: g }) => g.country === r['country'] && g.demands.some((d) => d.noticeId === r['project']));
    if (!b || !r['company']) continue;
    const site = cited(r['website']) ? r['website'] : undefined;
    // 搜索建议只参与本轮官网核对。不要改写公开授标/上传原件的来源。
    if (site) {
      const hints = (b.suggestedSites ??= new Map<string, Set<string>>());
      const key = nameKey(r['company']);
      hints.set(key, (hints.get(key) ?? new Set<string>()).add(site));
    }
    const link = award.safeParse({ ...r, website: undefined, match: 'CATEGORY' });
    if (!link.success || !cited(link.data.url)) continue;
    const { url, excerpt, buyer, company } = link.data;
    const quote = ' ' + nameKey(excerpt) + ' ';
    if (excerpt.length < 20 || ![buyer, company].every((n) => quote.includes(' ' + nameKey(n) + ' '))) continue;
    if (!pages.has(url)) {
      if (pages.size >= 5) continue;
      pages.set(
        url,
        reader
          .fetch(url)
          .then((p) => (domainKey(p.canonicalUrl) === domainKey(url) ? ' ' + nameKey(p.text) + ' ' : ''))
          .catch(() => ''),
      );
    }
    if ((await pages.get(url))?.includes(quote)) b.links.push({ ...link.data, origin: 'SEARCH' });
  }
}

// Re-read public URLs only. No person, mailbox, job title, approval or verification is inherited.
export function priorCompanySites(watch: ProcurementWatch, group: Base, c: SupplyCandidate) {
  if (!c.companyId) return [];
  const candidates = [...(watch.supply ?? []), ...(watch.history ?? [])]
    .filter((t) => t.country === group.country && relatedProduct(t.product, group.product))
    .flatMap((t) => t.candidates)
    .filter(
      (old) =>
        old.identityChecked &&
        old.website &&
        old.companyId === c.companyId &&
        same(old.company, c.company) &&
        (old.country ?? group.country) === (c.country ?? group.country),
    );
  const urls = new Set<string>();
  for (const old of candidates) {
    if (!old.website || !https.safeParse(old.website).success) continue;
    urls.add(old.website);
    for (const f of old.findings)
      if (
        f.tenure !== 'HISTORICAL' &&
        https.safeParse(f.sourceUrl).success &&
        domainKey(f.sourceUrl) === domainKey(old.website) &&
        (f.kind === 'PERSON' || f.kind === 'ROLE_EMAIL' || f.kind === 'PERSON_EMAIL')
      )
        urls.add(f.sourceUrl);
  }
  return [...urls];
}

export async function inspectCompany(
  repo: Repository,
  p: Principal,
  companyId: string,
  t: SupplyTrace,
  c: SupplyCandidate,
  reader: WebsiteSourceFetcherLike,
  sites: Map<string, Promise<Awaited<ReturnType<typeof reviewPublicPages>>>>,
  officialPages: string[] = [],
  suggestedSites: Iterable<string> = [],
) {
  const country = c.country ?? t.country;
  const found = await repo.searchDiscoveryLeads(p, companyId, { query: c.company, countryCode: country, limit: 6 });
  const urls = new Set([
    ...officialPages.filter((u) => https.safeParse(u).success),
    ...c.evidence.flatMap((l) => (l.website ? [l.website] : [])),
  ]);
  for (const row of c.purchases?.rows ?? [])
    if (row.origin === 'PUBLIC' && row.website && https.safeParse(row.website).success) urls.add(row.website);
  for (const { lead, modelMode } of found) {
    if (
      modelMode !== 'live' ||
      lead.tenantId !== p.tenantId ||
      lead.countryCode !== country ||
      !same(lead.legalName, c.company) ||
      !lead.domain ||
      lead.status === 'REJECTED' ||
      lead.profile['dataStatus'] === 'CURATED_DEMO'
    )
      continue;
    for (const row of lead.evidence)
      if (
        row.evidenceType === 'ENTITY_IDENTITY' &&
        row.verifiedAt &&
        domainKey(row.sourceUrl) === domainKey(lead.domain) &&
        https.safeParse(row.sourceUrl).success
      )
        urls.add(row.sourceUrl);
  }
  for (const url of urls)
    if (isDealerListing(url)) {
      urls.delete(url);
      t.gaps.push(c.company + ' · 经销商名录不能证明官网归属，待核对独立官网。');
    }
  const knownDomains = new Set([...urls].map(domainKey));
  for (const url of suggestedSites) {
    if (!https.safeParse(url).success || isDealerListing(url)) continue;
    if (knownDomains.size && !knownDomains.has(domainKey(url))) {
      t.gaps.push(c.company + ' · 搜索建议的其他域名待核，未将其联系人并入企业档案');
      continue;
    }
    urls.add(url);
  }
  const domains = new Set([...urls].map(domainKey));
  if (domains.size > 1) {
    c.priority = 'HOLD';
    c.reason = '同名企业存在多个官网';
    c.next = '核对登记号及官网归属';
    return;
  }
  const domain = [...domains][0];
  if (!domain) return;
  const key = [country, nameKey(c.company), domain, ...[...urls].slice(0, 3)].join('|');
  if (!sites.has(key))
    sites.set(
      key,
      reviewPublicPages(
        reader,
        [...urls].slice(0, 3).map((sourceUrl) => ({
          sourceUrl,
          sourceTitle: c.company,
          sourceExcerpt: c.company,
          claim: '复核企业主体',
          evidenceType: 'ENTITY_IDENTITY',
          countryCode: country,
          sourceTier: 'PRIMARY' as const,
          confidence: 0.6,
          publishedAt: null,
        })),
        { domain, legalName: c.company, countryCode: country, roles: [], useSitemap: true },
      ),
    );
  let result = await sites.get(key)!;
  // Only a terminal British company suffix may vary. Keep every geographic and legal qualifier.
  const alias =
    country === 'GB' && /\s(?:limited|ltd)\.?$/i.test(c.company)
      ? c.company.replace(/\s(?:limited|ltd)\.?$/i, (m) => (/limited/i.test(m) ? ' Ltd' : ' Limited'))
      : undefined;
  let legal = c.company;
  if (alias && !result.evidence.some((e) => e.evidenceType === 'ENTITY_IDENTITY' && e.verifiedAt)) {
    legal = alias;
    result = await reviewPublicPages(
      reader,
      [...urls].slice(0, 3).map((sourceUrl) => ({
        sourceUrl,
        sourceTitle: alias,
        sourceExcerpt: alias,
        claim: '复核企业主体',
        evidenceType: 'ENTITY_IDENTITY',
        countryCode: country,
        sourceTier: 'PRIMARY' as const,
        confidence: 0.6,
        publishedAt: null,
      })),
      { domain, legalName: alias, countryCode: country, roles: [], useSitemap: true },
    );
  }
  const page = result.evidence.find(
    (e) =>
      e.evidenceType === 'ENTITY_IDENTITY' &&
      e.verifiedAt &&
      domainKey(e.sourceUrl) === domain &&
      (' ' + nameKey(e.sourceExcerpt ?? '') + ' ').includes(' ' + nameKey(legal) + ' '),
  );
  if (!page) {
    t.gaps.push(c.company + ' · 未能从官网核对企业全称');
    return;
  }
  c.website = page.sourceUrl;
  c.identityChecked = true;
  const official = result.findings.filter(
    (f) => domainKey(f.sourceUrl) === domain && domainKey(f.anchorUrl) === domain && !f.purpose && f.countryCode === country,
  );
  c.findings = official
    .filter((f) => f.tenure !== 'HISTORICAL')
    .sort((a, b) => Number(currentPurchasingHead(b)) - Number(currentPurchasingHead(a)))
    .slice(0, 12);
  c.assurance = await inspectContactAssurance({ ...c, findings: official }, reader, AbortSignal.timeout(12000)).catch(() => {
    t.gaps.push(c.company + ' · 在职核对未完成');
    return [];
  });
  if (
    c.findings.some((f) => currentPurchasingHead(f) && f.kind === 'PERSON_EMAIL' && f.mx === 'FOUND') &&
    c.evidence.some((e) => (e.path === 'BUYER' || e.path === 'PROJECT') && age(e.date, Date.now()) <= 365)
  ) {
    c.priority = 'CHECK_FIRST';
    c.reason =
      (c.evidence.some((e) => e.itemOrigins?.length) ? c.reason + '。' : '') + '有同买方项目记录及官网采购负责人邮箱，参与和意向待核实';
  }
  c.next = c.findings.some((f) => currentPurchasingHead(f))
    ? c.evidence.some((e) => e.itemOrigins?.length)
      ? '核对分项外采主体、换厂审批、选厂截止日和负责人项目授权'
      : '确认负责人品类权限、实际外采和联络授权'
    : c.findings.some((f) => f.email)
      ? '核对邮箱用途，查现任采购负责人及外采范围'
      : '继续查采购目录、供应商准入和现任负责人';
}

type Batch = {
  suggestedSites?: Map<string, Set<string>>;
  closed?: { noticeId: string; title: string }[];
  group: Base;
  links: InputLink[];
  gaps: string[];
  sources: SupplyTrace['sources'];
};
export async function traceSupply(
  repo: Repository,
  p: Principal,
  companyId: string,
  watch: ProcurementWatch,
  live: ProcurementClue[],
  refs: Reference[],
  keywords: Record<string, string>,
  read?: AwardReader,
  reader?: WebsiteSourceFetcherLike,
  gateway?: ModelGateway,
  history: PurchaseRecord[] = [],
) {
  const now = Date.now(),
    today = new Date(now).toISOString().slice(0, 10);
  const groups = demandGroups(live, today);
  // Keep the award watch alive after the last open window, without treating it as open demand.
  if (watch.deepSearch) {
    const active = new Set(groups.map(traceKey));
    const closed = new Map<string, Base>();
    for (const n of live) {
      if (
        n.stage !== 'closed' ||
        !n.buyer ||
        !n.deadline ||
        !n.noticeId ||
        !n.url ||
        !(age(n.deadline, now) >= 0 && age(n.deadline, now) <= 180)
      )
        continue;
      const key = traceKey({ ...n, demands: [] });
      if (active.has(key)) continue;
      const g = closed.get(key) ?? { buyer: n.buyer, reportId: n.reportId, product: n.product, country: n.country, demands: [] };
      if (!g.demands.some((d) => d.noticeId === n.noticeId))
        g.demands.push({ title: n.title, noticeId: n.noticeId, deadline: n.deadline, url: n.url });
      closed.set(key, g);
    }
    groups.push(...closed.values());
  }
  // 以公开授标行启动反查。历史组没有在期需求，不虚构截止日，也不接收未核对的登记资料。
  const seeds = new Map<string, PurchaseRecord[]>();
  const recheckedLines = new Set<string>();
  if (watch.deepSearch && read)
    for (const row of history) {
      if (
        row.country !== 'BR' ||
        !watch.countries.includes(row.country) ||
        row.kind !== 'AWARD' ||
        row.origin !== 'PUBLIC' ||
        row.scope !== 'PRODUCT' ||
        !row.supplierId ||
        !row.awardLine ||
        row.laterDisclosure ||
        !row.buyerId ||
        !row.ref.startsWith(row.buyerId + '-1-') ||
        !/^\d{14}-1-\d{1,10}\/\d{4} #\d+$/.test(row.ref) ||
        !(age(row.date, now) >= 0 && age(row.date, now) <= 365)
      )
        continue;
      const g: Base = { buyer: row.buyer, reportId: watch.reportId, product: watch.product, country: row.country, demands: [] };
      const key = traceKey(g);
      if (!groups.some((other) => traceKey(other) === key)) groups.push(g);
      const list = seeds.get(key) ?? [];
      list.push(row);
      seeds.set(key, list);
    }
  const limit = 4;
  const round = watch.completed ?? 0;
  // Keep the nearest deadline, rotate the remaining capacity through later buyers.
  const rotate = <T>(items: T[], slots: number) => {
    if (slots < 2 || items.length <= slots) return items;
    const index = 1 + ((round * (slots - 1)) % (items.length - 1));
    return [items[0]!, ...items.slice(index), ...items.slice(1, index)];
  };
  const gaps = groups.length > limit ? ['供应链每轮保留最早截止项目并轮查其余买方，共 4 家'] : [];
  const selected = rotate(groups, limit).slice(0, limit);
  const documents: { url: string; text: string }[] = [];
  if (selected.some((g) => g.country === 'VN')) {
    try {
      documents.push(...(await repo.listAwardDocuments(p, companyId)));
    } catch {
      gaps.push('企业资料库中的开标原文暂时不可用');
    }
  }
  const batch: Batch[] = await Promise.all(
    selected.map(async (group) => {
      const local: Batch = { group, links: [], gaps: [], sources: [] };
      local.closed = live
        .filter(
          (n) =>
            n.stage === 'closed' &&
            n.country === group.country &&
            n.reportId === group.reportId &&
            n.product === group.product &&
            n.buyer &&
            same(n.buyer, group.buyer) &&
            n.noticeId &&
            n.deadline &&
            age(n.deadline, now) >= 0 &&
            age(n.deadline, now) <= 180,
        )
        .map((n) => ({ noticeId: n.noticeId!, title: n.title }))
        .slice(0, 5);
      if (read)
        try {
          // 越南镜像按采购方查历史记录。逐公告接口按各自编号读取，避免遗漏第二个分包。
          const requests: { noticeId: string; historical?: boolean }[] = group.demands
            .slice(0, ['GB', 'BR'].includes(group.country) ? 3 : 1)
            .map(({ noticeId }) => ({ noticeId }));
          if (requests.length < group.demands.length && ['GB', 'BR'].includes(group.country)) local.gaps.push('本轮仅逐一核对前 3 份公告');
          const signal = AbortSignal.timeout(18000);
          const priorAwards = seeds.get(traceKey(group)) ?? [];
          const notices = [...new Set(priorAwards.map((r) => r.ref.split(' ')[0]!))].filter(
            (id) => !requests.some((d) => d.noticeId === id),
          );
          if (notices.length && requests.length < 3)
            requests.push(
              ...rotate(notices, 3)
                .slice(0, 3 - requests.length)
                .map((noticeId) => ({ noticeId, historical: true })),
            );
          for (const demand of requests) {
            const result = await read({
              country: group.country,
              buyer: group.buyer,
              product: group.product,
              keyword: keywords[group.country] ?? '',
              noticeId: demand.noticeId,
              signal,
            });
            const matching = !demand.historical
              ? result.links
              : result.links.filter(
                  (l) =>
                    l.role === 'WINNER' &&
                    l.companyCountry === group.country &&
                    same(l.buyer, group.buyer) &&
                    l.noticeId === demand.noticeId &&
                    URL.canParse(l.url) &&
                    priorAwards.some(
                      (r) =>
                        r.ref.split(' ')[0] === l.noticeId &&
                        r.supplierId === l.companyId &&
                        same(r.supplier, l.company) &&
                        r.date === l.date &&
                        r.awardLine!.itemId === new URL(l.url).searchParams.get('idCompraItem'),
                    ),
                );
            if (demand.historical) for (const l of matching) recheckedLines.add(l.url);
            if (demand.historical && !matching.length) local.gaps.push('历史授标的采购方、品项或中标主体未能交叉核实');
            local.links.push(...matching.slice(0, 80).map((l) => ({ ...l, origin: 'PUBLIC' as const })));
            local.sources.push(...(result.sources ?? []).filter((s) => https.safeParse(s.url).success).slice(0, 5));
            if (result.partial || result.gap) local.gaps.push(result.gap || '授标数据只覆盖部分记录');
          }
          local.gaps = [...new Set(local.gaps)];
          local.sources = [...new Map(local.sources.map((s) => [s.url, s])).values()];
        } catch {
          local.gaps.push('授标来源暂时不可用');
        }
      else local.gaps.push('未启用授标接口');
      if (group.country === 'VN' && documents.length) {
        const result = parseVietnamAwardPages(
          {
            country: group.country,
            product: group.product,
            buyer: group.buyer,
            keyword: keywords[group.country] ?? '',
            signal: AbortSignal.timeout(3000),
          },
          documents,
        );
        // Uploaded copies supply leads only. Never trust contact details embedded in them.
        for (const { website: _, registry: __, ...link } of result.links.slice(0, 80)) {
          if (!local.links.some((l) => l.url === link.url && l.companyId === link.companyId && l.role === link.role))
            local.links.push({ ...link, origin: 'DOCUMENT' });
        }
      }
      for (const ref of refs.filter((r) => inMarket(r, group))) {
        const { country: _, project: __, ...link } = ref;
        local.links.push({ ...link, origin: 'REFERENCE' });
      }
      return local;
    }),
  );
  if (batch.some((b) => b.group.demands.length) && watch.deepSearch && gateway && reader) {
    try {
      await webLinks(
        batch.filter((b) => b.group.demands.length),
        gateway,
        reader,
        keywords,
      );
    } catch {
      gaps.push('供应链联网研究未完成，已保留独立接口和补充记录');
    }
  }
  // 再查一层真实的对外采购。只接纳中标方自身作为采购人的记录，跨项目同名或循环不得形成上游关系。
  if (read) {
    const second = batch.flatMap((b) =>
      b.links
        .filter(
          (l) =>
            l.origin === 'PUBLIC' &&
            (l.match === 'PRODUCT' || recheckedLines.has(l.url)) &&
            same(l.buyer, b.group.buyer) &&
            l.companyCountry === b.group.country &&
            l.role === 'WINNER',
        )
        .filter((l, i, a) => a.findIndex((v) => same(v.company, l.company)) === i)
        .map((l) => ({ b, l })),
    );
    if (second.length > 2) gaps.push('上游采购每轮查 2 家同产品中标商');
    await Promise.all(
      rotate(second, 2)
        .slice(0, 2)
        .map(async ({ b, l }) => {
          try {
            const more = await read({
              country: b.group.country,
              product: b.group.product,
              keyword: keywords[b.group.country] ?? '',
              buyer: l.company,
              ...(b.group.country === 'BR' && l.companyId ? { buyerRegistration: l.companyId } : {}),
              signal: AbortSignal.timeout(12000),
            });
            b.links.push(
              ...more.links
                .filter(
                  (r) =>
                    same(r.buyer, l.company) && !same(r.company, b.group.buyer) && !same(r.company, l.company) && r.noticeId !== l.noticeId,
                )
                .slice(0, 10)
                .map((r) => ({ ...r, origin: 'PUBLIC' as const })),
            );
            if (more.partial) b.gaps.push(l.company + ' · 上游采购记录未查全');
            else if (!more.links.length && recheckedLines.has(l.url))
              b.gaps.push(l.company + ' · 本轮公开来源未见其作为买方的同品采购，私营订单仍待核');
          } catch {
            b.gaps.push(l.company + ' · 上游采购记录暂时不可用');
          }
        }),
    );
  }
  // The same buyer can surface in several reports. Reuse matching prior tender keys only as research leads.
  const prior = [...(watch.supply ?? []), ...(watch.history ?? [])];
  if (batch.length && watch.deepSearch && repo.listWorkspaceRecords) {
    const records = await repo.listWorkspaceRecords(p, companyId, 'PROCUREMENT_WATCH').catch(() => {
      gaps.push('历史投标资料暂不可用，保留本轮独立结果。');
      return [];
    });
    for (const row of records) {
      const old = row.data as ProcurementWatch;
      if (!['ACTIVE', 'COMPLETED'].includes(old.status)) continue;
      prior.push(...[...(old.supply ?? []), ...(old.history ?? [])].filter((t) => t.reportId === row.recordKey && !t.stale));
    }
    for (const b of batch) {
      for (const t of prior) {
        if (t.stale || t.country !== b.group.country || !same(t.buyer, b.group.buyer) || !relatedProduct(t.product, b.group.product))
          continue;
        for (const c of t.candidates) {
          if (!c.companyId || c.priority === 'HOLD') continue;
          for (const edge of c.evidence) {
            if (
              !edge.companyId ||
              edge.companyId !== c.companyId ||
              !same(edge.company, c.company) ||
              !same(edge.buyer, b.group.buyer) ||
              !['WINNER', 'BIDDER'].includes(edge.role)
            )
              continue;
            if (!b.closed?.some((n) => same(n.title, edge.title) && n.noticeId === edge.noticeId.replace(/^(IB\d{10})-\d{2}$/, '$1')))
              continue;
            if (b.links.some((r) => r.companyId === edge.companyId && r.noticeId === edge.noticeId && r.role === edge.role)) continue;
            const parsed = award.omit({ registry: true, website: true }).safeParse(edge);
            if (parsed.success) b.links.push({ ...parsed.data, origin: 'REFERENCE', match: 'CATEGORY' });
          }
        }
      }
    }
  }
  const sites = new Map<string, Promise<Awaited<ReturnType<typeof reviewPublicPages>>>>();
  const supply: SupplyTrace[] = [];
  const mail: ProcurementFinding[] = [];
  let remaining = 8;
  for (const [i, b] of batch.entries()) {
    const ranked = routeSuppliers(b.group, b.links, now);
    const hints = new Map(ranked.map((c) => [c, priorCompanySites({ ...watch, supply: prior, history: [] }, b.group, c)]));
    const hasSite = (c: SupplyCandidate) =>
      Boolean(hints.get(c)?.length || c.evidence.some((e) => e.website) || b.suggestedSites?.get(nameKey(c.company))?.size);
    const t: SupplyTrace = {
      ...b.group,
      ...(b.group.demands.every((d) => d.deadline <= today) ? { basis: 'HISTORY' as const } : {}),
      checkedAt: new Date(now).toISOString(),
      sources: b.sources,
      gaps: b.gaps,
      candidates: ranked.slice(0, 20),
    };
    if (ranked.length > 20) t.gaps.push('仅列前 20 家关联企业');
    const check = t.candidates.filter((c) => c.priority !== 'HOLD').sort((a, b) => Number(hasSite(b)) - Number(hasSite(a)));
    if (reader && check.length > remaining) t.gaps.push('本轮重点复核最多 8 家企业的官网');
    const capacity = remaining - (batch.length - i - 1);
    const known = check.filter(hasSite);
    const other = check.slice(known.length);
    const inspect = [...rotate(known, capacity), ...rotate(other, capacity - known.length)].slice(0, capacity);
    if (reader)
      await Promise.all(
        inspect.map(async (c) => {
          try {
            const pages = hints.get(c);
            await inspectCompany(repo, p, companyId, t, c, reader, sites, pages, b.suggestedSites?.get(nameKey(c.company)));
            if (c.identityChecked && c.website) {
              const [sourcing] = await Promise.all([
                inspectSourcing(reader, {
                  website: c.website,
                  company: c.company,
                  country: c.country ?? t.country,
                  product: t.product,
                  keyword: keywords[t.country] ?? '',
                  signal: AbortSignal.timeout(13000),
                }),
                discoverDisclosures(c, t.product, reader, t.gaps).catch(() => {
                  t.gaps.push(c.company + ' · 官网采购授权读取不完整');
                }),
              ]);
              c.sourcing = sourcing;
            }
          } catch {
            t.gaps.push(c.company + ' · 官网或采购栏目未查全');
          }
        }),
      );
    remaining -= inspect.length;
    for (const c of check) {
      if ((c.country ?? t.country) === t.country && c.priority !== 'HOLD') {
        const data = (c.sourcing ??= { signals: [], checked: [], gaps: [] });
        for (const n of live) {
          if (
            n.country !== t.country ||
            !same(n.product, t.product) ||
            !same(n.buyer, c.company) ||
            !n.noticeId ||
            !['TED', 'UK', 'PNCP', 'WORLD_BANK', 'COMPRAS_BR'].includes(n.provider ?? '') ||
            n.stage !== 'deadline' ||
            n.pendingReview ||
            !!n.reviewReasons?.length ||
            (n.buyerWebsite && c.website && domainKey(n.buyerWebsite) !== domainKey(c.website)) ||
            n.bidScope === 'DOMESTIC' ||
            !(n.deadline > today && age(n.checked, now) >= 0 && age(n.checked, now) <= 2) ||
            !https.safeParse(n.url).success
          )
            continue;
          data.signals.push({
            origin: 'NOTICE',
            buyerWebsite: n.websiteChecked ? n.buyerWebsite : undefined,
            kind: 'RFQ',
            scope: 'PRODUCT',
            url: n.url,
            excerpt: n.title,
            checkedAt: t.checkedAt,
            published: n.published,
            deadline: n.deadline,
          });
        }
        for (const l of b.links) {
          if (
            l.origin !== 'PUBLIC' ||
            l.match !== 'PRODUCT' ||
            l.role !== 'WINNER' ||
            !same(l.buyer, c.company) ||
            same(l.company, l.buyer) ||
            !(age(l.date, now) >= 0 && age(l.date, now) <= 1096) ||
            !award.safeParse(l).success ||
            data.signals.some((s) => s.url === l.url && s.origin === 'CONTRACT')
          )
            continue;
          data.signals.push({
            origin: 'CONTRACT',
            kind: 'OUTSOURCE',
            scope: 'PRODUCT',
            url: l.url,
            excerpt: l.title,
            checkedAt: t.checkedAt,
            published: l.date,
          });
        }
      }
      for (const e of c.evidence) {
        if (
          !e.registry?.email ||
          !c.country ||
          e.origin !== 'PUBLIC' ||
          !e.registry.excerpt.toLowerCase().includes(e.registry.email.toLowerCase()) ||
          c.findings.some((f) => f.email === e.registry?.email)
        )
          continue;
        const f: ProcurementFinding = {
          kind: 'PUBLIC_INBOX',
          email: e.registry.email,
          countryCode: c.country,
          role: '企业登记联络 · 用途待核实',
          sourceUrl: e.registry.url,
          anchorUrl: e.url,
          sourceExcerpt: e.registry.excerpt,
          checkedAt: t.checkedAt,
        };
        mail.push(f);
        c.findings.push(f);
        if (!c.identityChecked && c.priority !== 'HOLD') c.next = '登记邮箱用途待核。先核对采购部门、原厂授权和下一批备选供应商准入时间';
      }
    }
    supply.push(t);
  }
  await checkMailDomains(mail);
  const previous = watch.supply ?? [];
  for (const old of previous) {
    if (age(old.checkedAt, now) >= 7) continue;
    const active = supply.find((s) => !s.stale && traceKey(s) === traceKey(old));
    const withdrawn = old.candidates.filter(
      (c) =>
        !active?.candidates.some(
          (other) =>
            (other.country ?? old.country) === (c.country ?? old.country) &&
            (other.companyId && c.companyId ? other.companyId === c.companyId : same(other.company, c.company)),
        ),
    );
    if (withdrawn.length && (!active || active.gaps.length) && supply.length < 12)
      supply.push({ ...old, stale: true, candidates: withdrawn });
  }
  return { supply, gaps };
}

export const TENDER_TRACE_DAYS = 14;
export function traceExpired(trace: SupplyTrace, now: number): boolean {
  const historical = trace.basis === 'HISTORY';
  const today = new Date(now).toISOString().slice(0, 10);
  return (
    !!trace.stale ||
    !(age(trace.checkedAt, now) >= 0 && age(trace.checkedAt, now) <= (historical ? 7 : TENDER_TRACE_DAYS)) ||
    (!historical && !trace.demands.some((d) => d.deadline > today))
  );
}
// 买方证据跨报告版本沿用：产品族痕迹借同国家已确认系列目标判断我方就绪。
export function sellerProductFor(
  trace: SupplyTrace,
  targets: { product: string; country: string }[],
  facts: Claim[],
): { product: string; market: boolean } {
  const inCountry = targets.filter((t) => t.country === trace.country);
  if (inCountry.some((t) => norm(t.product) === norm(trace.product))) return { product: trace.product, market: true };
  const series = inCountry.filter((t) => familyOf(trace.product, t.product)).map((t) => t.product);
  const product = series.find((p) => sellerScope(facts, p, true).ready) ?? series[0];
  return product ? { product, market: true } : { product: trace.product, market: false };
}
// Evaluate policy and actual replies at read time. Never persist a live CRM permission in a historical snapshot.
export async function supplyView(repo: Repository, p: Principal, companyId: string, traces: SupplyTrace[]) {
  if (!traces.length) return [];
  const now = Date.now(),
    today = new Date(now).toISOString().slice(0, 10);
  const [customers, channels, conversations, policies, facts, targetRows] = await Promise.all([
    repo.listCustomers(p, companyId),
    repo.listCompanyChannels(p, companyId),
    repo.listConversations(p, companyId),
    contactPolicies(repo, p, companyId),
    loadBusinessClaims(repo, p, companyId, undefined, 'working'),
    repo.listWorkspaceRecords(p, companyId, 'TARGET_MARKET'),
  ]);
  const activeTargets = targetRows
    .filter((r) => r.data['state'] === 'ACTIVE')
    .map((r) => ({ product: String(r.data['product'] ?? ''), country: String(r.data['countryCode'] ?? '') }));
  const scoped = customers.filter(
    (c) =>
      c.tenantId === p.tenantId &&
      c.companyId === companyId &&
      c.profile['dataStatus'] !== 'CURATED_DEMO' &&
      c.profile['sourceType'] !== 'EXERCISE' &&
      !domainKey(c.domain).endsWith('.invalid'),
  );
  const inbox = conversations.filter((r) => r.tenantId === p.tenantId && r.companyId === companyId);
  const history = await repo.listRecentConversationMessages(
    p,
    inbox.map((r) => r.id),
    24,
  );
  const emailOwners = new Map<string, Set<string>>();
  const bounced = new Set<string>();
  for (const conv of inbox)
    for (const m of history.get(conv.id)?.messages ?? []) {
      if (
        m.tenantId === p.tenantId &&
        m.companyId === companyId &&
        m.channelType === 'EMAIL' &&
        m.channelId &&
        m.direction === 'INBOUND' &&
        (isSyncedMail(m) || m.origin === 'MANUAL_IMPORT') &&
        Date.parse(m.occurredAt) <= now &&
        isMailboxBounce(m.originalText)
      )
        bounced.add(m.channelId);
    }
  const rejected = new Set<string>();
  for (const ch of channels) {
    if (ch.companyId !== companyId || ch.tenantId !== p.tenantId || ch.type !== 'EMAIL') continue;
    const address = ch.address.trim().toLowerCase();
    if (bounced.has(ch.id)) rejected.add(address);
    if (!emailOwners.has(address)) emailOwners.set(address, new Set());
    emailOwners.get(address)!.add(ch.customerId);
  }
  const memo = new Map<string, Awaited<ReturnType<typeof discoveryFeedback>>>();
  const result = structuredClone(traces);
  for (const trace of result) {
    const historical = trace.basis === 'HISTORY';
    const expired = traceExpired(trace, now);
    trace.stale = !!expired;
    const key = trace.product + '|' + trace.country;
    if (!memo.has(key)) memo.set(key, await discoveryFeedback(repo, p, companyId, { product: trace.product, countries: [trace.country] }));
    const rules = memo.get(key)!;
    const target = expired
      ? null
      : await matchingTarget(repo, p, companyId, { reportId: trace.reportId, product: trace.product, countries: [trace.country] }).catch(
          () => null,
        );
    const allowedSupplier = (name: string, website?: string) => {
      const country = trace.country;
      const id = buyerIdentity(country, name);
      const site = domainKey(website);
      if (rules.excludedBuyers.has(id) || rules.badContacts.has(id) || (site && rules.excludedDomains.has(site))) return false;
      const accounts = scoped.filter(
        (a) => a.countryCode === country && (same(a.legalName, name) || (site && domainKey(a.domain) === site)),
      );
      return (
        accounts.length <= 1 &&
        accounts.every(
          (a) =>
            !policies.blocked.has(a.id) &&
            ['ACTIVE', 'READY_FOR_OUTREACH', 'NURTURING'].includes(a.status) &&
            !rules.excludedDomains.has(domainKey(a.domain)) &&
            (!site || !a.domain || domainKey(a.domain) === site) &&
            !rules.strategy.some((s) => s.countryCode === country && s.excludeBuyerTypes.some((t) => buyerTypeMatches(a.buyerType, t))),
        )
      );
    };
    filterTrade(trace, now, allowedSupplier);
    const seller = expired ? { product: trace.product, market: false } : sellerProductFor(trace, activeTargets, facts);
    const offer = sellerScope(facts, seller.product, !!target || seller.market);
    for (const c of trace.candidates) {
      delete c.commercialEntry;
      delete c.sourcingReview;
      delete c.buyerLink;
      delete c.decisionChain;
      if (c.website && isDealerListing(c.website)) {
        c.identityChecked = false;
        delete c.website;
        c.priority = 'HOLD';
        c.reason = '经销商名录不能证明官网归属';
      }
      const country = c.country ?? trace.country;
      const matches = scoped.filter((r) => r.countryCode === country && same(r.legalName, c.company));
      c.priorConversation = matches.some((m) => inbox.some((i) => i.customerId === m.id && !!i.lastMessageAt));
      const crm = matches[0],
        domain = domainKey(c.website);
      if (historical && matches.length === 1) c.knownVia = 'CUSTOMER';
      if (c.purchases) c.purchases.cycle = historyOf(c.purchases.rows, c.company, country, [], now).cycle;
      const identity = buyerIdentity(country, c.company);
      const excludedByRule =
        rules.excludedBuyers.has(identity) ||
        rules.badContacts.has(identity) ||
        rules.excludedDomains.has(domain) ||
        (!!crm &&
          (rules.strategy.some((s) => s.countryCode === country && s.excludeBuyerTypes.some((t) => buyerTypeMatches(crm.buyerType, t))) ||
            policies.blocked.has(crm.id)));
      if (excludedByRule) c.excludedByRule = true;
      else delete c.excludedByRule;
      const blocked =
        expired ||
        c.priority === 'HOLD' ||
        country !== trace.country ||
        matches.length > 1 ||
        excludedByRule ||
        (crm &&
          (!['ACTIVE', 'READY_FOR_OUTREACH', 'NURTURING'].includes(crm.status) ||
            (domain && domainKey(crm.domain) && domainKey(crm.domain) !== domain)));
      const ctx = {
        market: !!target || seller.market,
        ready: offer.ready,
        directInquiry: false,
        customerFit: !target?.buyerSegments.length || (!!crm && target.buyerSegments.some((s) => buyerTypeMatches(crm.buyerType, s))),
      };
      for (const person of c.assurance ?? [])
        if (person.verification && !(age(person.verification.checkedAt, now) >= 0 && age(person.verification.checkedAt, now) <= 30))
          delete person.verification;
      c.replyConfirmed = false;
      if (c.directory)
        c.directory = c.directory.filter(
          (person) =>
            c.identityChecked &&
            !blocked &&
            domain &&
            person.email.split('@')[1] === domain &&
            age(person.checkedAt, now) >= 0 &&
            age(person.checkedAt, now) <= 30,
        );
      c.directoryReviews = c.directoryReviews?.filter(
        (r) => c.directory?.some((a) => a.email === r.email) && age(r.checkedAt, now) >= 0 && age(r.checkedAt, now) <= 30,
      );
      for (const r of c.directoryReviews ?? [])
        if (r.verification && !(age(r.verification.checkedAt, now) >= 0 && age(r.verification.checkedAt, now) <= 30)) delete r.verification;
      for (const r of c.purchases?.rows ?? [])
        if (
          r.projectContact &&
          (blocked ||
            !c.identityChecked ||
            !domain ||
            r.origin !== 'PUBLIC' ||
            r.kind !== 'CONTRACT' ||
            r.country !== country ||
            !same(r.buyer, c.company) ||
            domainKey(r.website) !== domain ||
            r.projectContact.email.split('@')[1] !== domain ||
            r.projectContact.mx !== 'FOUND' ||
            age(r.date, now) > 180 ||
            age(r.lastObserved ?? '', now) > 7 ||
            !r.lastObserved)
        )
          delete r.projectContact;
      if (blocked) {
        delete c.upstream;
        delete c.supplierResearch;
        c.next = expired
          ? '先复查公告和企业资料'
          : historical && c.priority === 'HOLD'
            ? c.next
            : country !== trace.country
              ? '供应商在其他市场，需另行确认范围'
              : '核对主体、排除要求或暂停原因';
        c.priority = 'HOLD';
        c.review = sourcingReview(c, { ...ctx, holdReason: c.next }, now);
        delete c.directory;
        delete c.directoryReviews;
        delete c.teamChecks;
        delete c.supplierPages;
        delete c.researchRoutes;
        delete c.registryOfficers;
        delete c.companyDesk;
        delete c.receiptSamples;
        delete c.buyerDisclosures;
        delete c.publicPreview;
        delete c.researchStaff;
        delete c.researchLiaisons;
        c.opportunity = supplierOpportunity(c, now);
        c.assurance = [];
        c.findings = [];
        for (const e of c.evidence) delete e.registry;
        continue;
      }
      let holdReason: string | undefined;
      let confirmedAddress: string | undefined;
      let replyEvidence: import('./buyer-proof.js').BuyerReply | undefined;
      if (crm && domain && c.identityChecked && domain === domainKey(crm.domain)) {
        const messages = inbox.filter((r) => r.customerId === crm.id).flatMap((r) => history.get(r.id)?.messages ?? []);
        c.assurance = assessContactMail(c, { customerId: crm.id, companyId, tenantId: p.tenantId, channels, messages }, now);
        const latest = messages.filter((m) => m.direction === 'INBOUND').sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
        const advice = responseStrategy(latest);
        if (advice && advice.action !== 'reply') holdReason = advice.next;
        for (const ch of channels) {
          const address = ch.address.trim().toLowerCase();
          if (
            ch.customerId !== crm.id ||
            ch.companyId !== companyId ||
            ch.tenantId !== p.tenantId ||
            channels.some((other) => other.customerId !== ch.customerId && other.address.trim().toLowerCase() === address) ||
            !c.findings.some(
              (f) =>
                f.kind === 'PERSON_EMAIL' &&
                f.mx === 'FOUND' &&
                currentPurchasingHead(f, today) &&
                f.email?.toLowerCase() === address &&
                domainKey(f.sourceUrl) === domain &&
                domainKey(f.anchorUrl) === domain,
            )
          )
            continue;
          const recipient = c.assurance.find((a) => a.email?.toLowerCase() === address);
          if (
            recipient &&
            recipient.mail === 'DOMAIN' &&
            recipient.job !== 'CONFLICT' &&
            recipient.verification?.status !== 'INVALID' &&
            recipient.verification?.status !== 'RISKY' &&
            channels.filter((other) => other.type === 'EMAIL' && other.address.trim().toLowerCase() === address).length === 1
          ) {
            const at = await deliveryReport(repo, p, companyId, crm.id, ch.id, address, messages, now).catch(() => undefined);
            if (at) recipient.reasons.push(at.slice(0, 10) + ' · 最近一封有同址服务器送达回执，尚未确认本人阅读或决策权限。');
          }
          if (!c.assurance.some((a) => a.mail === 'REPLIED' && a.email?.toLowerCase() === address)) continue;
          const reply = verifiedInbound(ch, messages, now);
          if (!reply || reply.id !== latest?.id || holdReason) continue;
          c.replyConfirmed = true;
          confirmedAddress = address;
          replyEvidence = { address, product: trace.product, message: reply };
          ctx.directInquiry =
            age(reply.occurredAt, now) <= 30 &&
            !messages.some((m) => m.direction === 'OUTBOUND' && Date.parse(m.occurredAt) >= Date.parse(reply.occurredAt)) &&
            productInquiry(reply.originalText, trace.product);
        }
      }
      if (c.directoryReviews?.some((r) => r.status === 'CONFLICT' && c.assurance?.some((a) => a.email === r.email))) {
        holdReason = '官网与目录任职信息有冲突，先核实负责人';
        c.replyConfirmed = false;
      }
      const unsafe = c.assurance?.find((a) => a.job === 'CONFLICT' || a.mail === 'BOUNCED' || a.verification?.status === 'INVALID');
      if (unsafe) {
        holdReason =
          unsafe.verification?.status === 'INVALID'
            ? '该地址未通过可投递性核验，先核对替代渠道'
            : unsafe.mail === 'BOUNCED'
              ? '有退信记录，核对地址后再处理'
              : '存在离任或职责冲突，需核实新任负责人';
        for (const person of c.assurance ?? [])
          if (person.verification && !(age(person.verification.checkedAt, now) >= 0 && age(person.verification.checkedAt, now) <= 30))
            delete person.verification;
        c.replyConfirmed = false;
      }
      c.review = sourcingReview(c, { ...ctx, holdReason }, now);
      if (historical && c.review.fit === 'REVIEW' && c.review.demand !== 'CURRENT') c.review.next = c.next;
      c.next = c.review.next;
      if (c.review.fit === 'HOLD') {
        for (const r of c.purchases?.rows ?? []) delete r.projectContact;
        delete c.supplierPages;
        delete c.researchRoutes;
        delete c.registryOfficers;
        delete c.companyDesk;
        delete c.publicPreview;
        delete c.researchStaff;
        delete c.researchLiaisons;
        delete c.directoryReviews;
        delete c.teamChecks;
        delete c.directory;
        c.priority = 'HOLD';
        c.assurance = c.assurance?.map(({ email: _, ...a }) => a);
        c.findings = [];
        for (const e of c.evidence) delete e.registry;
      }
      c.opportunity = supplierOpportunity(c, now);
      c.buyerLink = linkBuyer(c, country, now, confirmedAddress);
      const allowedAddress = (email: string) => {
        const owners = emailOwners.get(email);
        return (
          !rejected.has(email) &&
          (!owners || (owners.size === 1 && !!crm && owners.has(crm.id))) &&
          !c.directoryReviews?.some((r) => r.email === email && (r.status === 'CONFLICT' || r.verification?.status === 'INVALID'))
        );
      };
      c.findings = c.findings.filter(
        (f) => !['COMPANY_EMAIL', 'PUBLIC_INBOX'].includes(f.kind) || !f.email || allowedAddress(f.email.trim().toLowerCase()),
      );
      if (c.buyerLink) {
        for (const person of c.buyerLink.people) {
          if (!person.email || allowedAddress(person.email)) continue;
          delete person.email;
          person.mail = 'RISK';
          c.buyerLink.note = '存在退信、地址归属冲突或无效记录，请先复核';
        }
        if (!c.buyerLink.people.some((person) => person.mail === 'REPLIED')) c.buyerLink.contactable = false;
        if (c.buyerLink.team) c.buyerLink.team = c.buyerLink.team.filter((m) => allowedAddress(m.email));
      }
      if (c.companyDesk && rules.excludedDomains.has(c.companyDesk.email.split('@')[1] ?? '')) delete c.companyDesk;
      projectSuppliers(trace, c, now, allowedSupplier, (email, subject, source) => {
        if (rejected.has(email) || email.split('@')[1] !== domainKey(source)) return false;
        const owners = emailOwners.get(email);
        if (!owners) return true;
        return (
          owners.size === 1 &&
          scoped.some(
            (a) => a.countryCode === country && owners.has(a.id) && same(a.legalName, subject) && domainKey(a.domain) === domainKey(source),
          )
        );
      });
      c.decisionChain = decisionChain(c, country, allowedAddress, now, replyEvidence);
      // Verify only the exact address in the selected company's synchronized conversation.
      const staff = [...(c.upstream ?? []).flatMap((g) => g.research.flatMap((s) => s.staff ?? [])), ...(c.decisionChain?.staff ?? [])];
      for (const card of staff) {
        delete card.receiptAt;
        const email = card.email;
        if (!email || !emailOwners.has(email)) continue;
        const matching = channels.filter(
          (ch) =>
            ch.tenantId === p.tenantId && ch.companyId === companyId && ch.type === 'EMAIL' && ch.address.trim().toLowerCase() === email,
        );
        if (matching.length !== 1) {
          delete card.email;
          continue;
        }
        const ch = matching[0]!;
        const msgs = inbox.filter((conv) => conv.customerId === ch.customerId).flatMap((conv) => history.get(conv.id)?.messages ?? []);
        const reply = verifiedInbound(ch, msgs, now);
        if (!reply) continue;
        const advice = responseStrategy(reply);
        if (advice && advice.action !== 'reply') {
          delete card.email;
          continue;
        }
        const link = await linkedReply(repo, p, companyId, email, reply, history.get(reply.conversationId)?.messages ?? [], now).catch(
          () => undefined,
        );
        if (link?.recipientMatched) card.receiptAt = link.at;
      }
      if (replyEvidence && c.decisionChain && c.buyerLink?.people.some((a) => a.mail === 'REPLIED' && a.email === replyEvidence?.address)) {
        const { message, address } = replyEvidence;
        c.decisionChain.replyLink = await linkedReply(
          repo,
          p,
          companyId,
          address,
          message,
          history.get(message.conversationId)?.messages ?? [],
          now,
        ).catch(() => undefined);
      }
      if (c.buyerLink && c.decisionChain?.authority?.scope === 'DENIED') {
        c.buyerLink.contactable = false;
        c.buyerLink.note = '对方明确不负责最终审批，先核实实际签批人';
      }
      delete c.registryOfficers;
      delete c.companyDesk;
      reviewProof(c, trace.product, now, replyEvidence);
      if (historical && c.priority !== 'HOLD') c.sourcingReview = assessBuyer(c.company, c, ctx.ready, now);
      c.commercialEntry = commercialEntry(c, { ...offer, customerFit: ctx.customerFit }, now, trace.channelWindows);
      delete c.receiptSamples;
      delete c.buyerDisclosures;
      delete c.publicPreview;
      delete c.researchStaff;
      delete c.researchLiaisons;
      delete c.researchRoutes;
      if (c.teamChecks)
        c.teamChecks = c.teamChecks.filter((m) => c.buyerLink?.team?.some((person) => person.verification === m.verification));
      if (c.opportunity && ['ALTERNATE', 'RENEWAL'].includes(c.opportunity.stage) && c.review.fit === 'REVIEW') {
        c.next = c.opportunity.next;
        c.review.next = c.next;
      }
    }
    assessImports(trace, offer.ready, now);
    const contactRank = (row: SupplyCandidate) =>
      row.review?.fit === 'REPLIED'
        ? 4
        : row.review?.fit === 'POTENTIAL'
          ? 3
          : row.replyConfirmed
            ? 2
            : row.findings.some((f) => currentPurchasingHead(f))
              ? 1
              : 0;
    // Break ties only within the same research stage. No lead changes stage or gains contact rights.
    const researchRank = (c: SupplyCandidate) =>
      c.commercialEntry?.kind === 'INQUIRY'
        ? 4
        : c.commercialEntry?.kind === 'AWARD'
          ? 3
          : c.commercialEntry?.kind === 'BID'
            ? (c.commercialEntry.projects ?? 0) > 1 || c.purchases?.rows.length
              ? 2
              : 1
            : 0;
    const activity = (c: SupplyCandidate) => c.decisionChain?.activity.find((a) => a.related)?.months.length ?? 0;
    trace.candidates.sort(
      (a, b) =>
        Number(a.priority === 'HOLD') - Number(b.priority === 'HOLD') ||
        Number(!!b.buyerLink?.contactable) - Number(!!a.buyerLink?.contactable) ||
        Number(contactRank(b) >= 3) - Number(contactRank(a) >= 3) ||
        byPriority(a) - byPriority(b) ||
        contactRank(b) - contactRank(a) ||
        researchRank(b) - researchRank(a) ||
        activity(b) - activity(a),
    );
  }
  return result;
}

export async function supplyDiscoveryEvidence(
  repo: Repository,
  p: Principal,
  companyId: string,
  reportId: string,
  country: string,
  product: string,
): Promise<PublicResearchEvidence[]> {
  const row = (await repo.listWorkspaceRecords(p, companyId, 'PROCUREMENT_WATCH', reportId)).find((r) => r.recordKey === reportId);
  const watch = row?.data as ProcurementWatch | undefined;
  const traces = [...(watch?.supply ?? []), ...(watch?.history ?? [])];
  const live = await supplyView(
    repo,
    p,
    companyId,
    traces.filter((t) => t.reportId === reportId && t.country === country && t.product === product),
  );
  const buyers = live
    .filter((t) => t.basis === 'HISTORY' && !t.stale && ['ACTIVE', 'COMPLETED'].includes(watch?.status ?? ''))
    .flatMap((t) =>
      t.candidates.flatMap((c) => {
        if (c.priority === 'HOLD' || c.country !== country) return [];
        const r = c.purchases?.rows.find(
          (r) => r.origin === 'PUBLIC' && r.scope === 'PRODUCT' && age(r.date, Date.now()) <= 1096 && age(r.date, Date.now()) >= 0,
        );
        return r
          ? [
              {
                type: 'BUYER_HISTORY',
                countryCode: country,
                title: r.buyer + ' · ' + r.kind,
                url: r.url,
                publishedAt: r.date,
                excerpt: [r.ref, r.product, r.supplier].join(' · ').slice(0, 500),
              },
            ]
          : [];
      }),
    )
    .slice(0, 4);
  return live
    .filter((t) => !t.basis)
    .flatMap((t) =>
      t.candidates.flatMap((c) => {
        if (c.priority === 'HOLD' || c.country !== country) return [];
        const e = c.evidence.find((e) => e.origin === 'PUBLIC' && (e.match === 'PRODUCT' || e.path === 'PROJECT'));
        return e
          ? [
              {
                type: 'SUPPLY_HISTORY',
                countryCode: country,
                title: c.company + ' · ' + e.title,
                url: e.url,
                publishedAt: e.date,
                excerpt: e.excerpt,
              },
            ]
          : [];
      }),
    )
    .slice(0, 8)
    .concat(buyers);
}
export function supplyDiff(previous: SupplyTrace[], next: SupplyTrace[]): ProcurementWatch['changes'] {
  const changes: ProcurementWatch['changes'] = [];
  for (const t of next) {
    if (t.stale) continue;
    const prev = previous.find((x) => !x.stale && traceKey(x) === traceKey(t));
    const prevRefs = new Set(prev?.buyerPurchases?.rows.map((r) => r.ref));
    const added = t.buyerPurchases?.rows.filter((r) => r.kind === 'CONTRACT' && r.origin === 'PUBLIC' && !prevRefs.has(r.ref));
    if (added?.length)
      changes.push({
        kind: 'SUPPLY',
        country: t.country,
        title: t.buyer,
        url: added[0]!.url,
        date: t.checkedAt.slice(0, 10),
        note: '采购方新增 ' + added.length + ' 份签约记录，请核实具体品项。',
      });
    const signature = (c: SupplyCandidate) =>
      JSON.stringify([
        c.companyId,
        c.company,
        c.identityChecked,
        c.priority,
        (c.assurance ?? []).map((a) => [a.name, a.job, a.mail, a.verification?.status].join('|')).sort(),
        (c.purchases?.rows ?? []).map((r) => [r.kind, r.ref, r.date, r.product, r.amount, r.currency, r.supplier].join('|')).sort(),
        (c.sourcing?.signals ?? []).map((s) => [s.origin, s.kind, s.scope, s.url, s.deadline, s.published, s.excerpt].join('|')).sort(),
        c.evidence.map((e) => [e.url, e.role, e.origin].join('|')).sort(),
        c.findings.map((f) => [f.kind, f.name, f.role, f.email, f.mx, f.authority, f.tenure].join('|')).sort(),
      ]);
    const old = new Set(prev?.candidates.map(signature));
    const n = t.candidates.filter((c) => !old.has(signature(c))).length;
    const source = t.demands[0]?.url ?? t.candidates[0]?.evidence[0]?.url;
    if (n && source)
      changes.push({
        kind: 'SUPPLY',
        country: t.country,
        title: t.buyer,
        url: source,
        date: t.checkedAt.slice(0, 10),
        note: n + ' 家关联企业有新增依据或联系变化，需核实外采需求。',
      });
  }
  return changes;
}
