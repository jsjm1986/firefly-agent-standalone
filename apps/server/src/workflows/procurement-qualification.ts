import { type SafeWebsiteSourceFetcher, buyerSite, reviewPublicPages, buyerTypeMatches } from '@firefly/domain';
import {
  currentPurchasingHead,
  noticeMailbox,
  noticeAddresses,
  type MailboxCheck,
  readProcurementFindings,
  type Principal,
  type ProcurementClue,
  type ProcurementFinding,
} from '@firefly/shared';
import type { ConversationMessage, Customer, CustomerChannel, Repository } from '../db/types.js';
import { confirmedOutreachChannel } from '../db/customer-verification.js';
import { contactPolicies } from '../db/contact-policy.js';
import { domainKey } from '../db/customer-intake.js';
import { buyerIdentity, discoveryFeedback } from './buyer-feedback.js';
import { matchingTarget } from './market-selection.js';
import { hasCustomerReply, isMailboxBounce, isSyncedMail } from './response-strategy.js';
import { reviewLead } from './source-review.js';

type Detail = NonNullable<ProcurementClue['qualification']>;
const dayMs = 86400000;
const canonical = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const ownDirectory = (domain: string, f: ProcurementFinding) => domainKey(f.sourceUrl) === domain && domainKey(f.anchorUrl) === domain;

// A directory needs its own identity check. Neither the notice nor its contact email establishes current employment.
export async function refreshPurchasingTeams(
  repo: Repository,
  p: Principal,
  companyId: string,
  signals: ProcurementClue[],
  reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>,
  round = 0,
  preferred: string[] = [],
) {
  const active = signals.filter((n) => n.buyer && (n.stage === 'deadline' || n.pendingReview));
  const key = (n: ProcurementClue) => [n.country, n.product, canonical(n.buyer)].join('|');
  const distinct = [...new Map(active.map((n) => [key(n), n])).values()].sort(
    (a, b) => Number(b.stage === 'deadline') - Number(a.stage === 'deadline') || a.deadline.localeCompare(b.deadline),
  );
  const start = distinct.length > 4 ? ((round * 3) % (distinct.length - 1)) + 1 : 1;
  const cycle = distinct.length <= 4 ? distinct : [...distinct.slice(0, 1), ...distinct.slice(start), ...distinct.slice(1, start)];
  const selected = [...new Set([...cycle.filter((n) => preferred.includes(n.url)), ...cycle])].slice(0, 4);
  const gaps: string[] = [];
  if (distinct.length > 4) gaps.push('每轮优先复查临期项目并轮查其余买方，最多 4 家');
  await Promise.all(
    selected.map(async (n) => {
      const matches = await repo.searchDiscoveryLeads(p, companyId, {
        countryCode: n.country,
        query: n.buyer,
        product: n.product,
        limit: 8,
      });
      const scoped = matches.filter(
        ({ lead, modelMode }) =>
          modelMode === 'live' &&
          lead.tenantId === p.tenantId &&
          canonical(lead.legalName) === canonical(n.buyer) &&
          lead.countryCode === n.country &&
          !!lead.domain &&
          !domainKey(lead.domain).endsWith('.invalid') &&
          lead.profile['dataStatus'] !== 'CURATED_DEMO',
      );
      const group = active.filter((a) => key(a) === key(n));
      const sites = group.flatMap((item) => {
        if (
          !(
            (item.provider === 'TED' && item.url === 'https://ted.europa.eu/en/notice/-/detail/' + item.noticeId) ||
            (item.provider === 'UK' && item.url === 'https://www.find-tender.service.gov.uk/Notice/' + item.noticeId)
          )
        )
          return [];
        const site = buyerSite([item.buyerWebsite]);
        return site ? [site] : [];
      });
      const domains = new Set([...sites.map(domainKey), ...scoped.map((m) => domainKey(m.lead.domain))].filter(Boolean));
      if (domains.size > 1) {
        gaps.push(n.buyer + ' · 同名主体官网有冲突，需核实归属');
        return;
      }
      const domain = [...domains][0];
      if (!domain) {
        gaps.push(n.buyer + ' · 暂无可核实的买方官网');
        return;
      }
      const lead = scoped[0]?.lead;
      const site = sites[0];
      const siteReader: Pick<SafeWebsiteSourceFetcher, 'fetch'> = {
        fetch: async (url, signal, options) => {
          const result = await reader.fetch(url, signal, options);
          if (domainKey(result.canonicalUrl) !== domain) throw Error('买方官网重定向到其他域名');
          return result;
        },
      };
      const fromSite = site
        ? await reviewPublicPages(
            siteReader,
            [
              {
                sourceUrl: site,
                sourceTitle: n.buyer,
                sourceExcerpt: n.buyer,
                claim: '核对公告采购人全称',
                evidenceType: 'ENTITY_IDENTITY',
                countryCode: n.country,
                sourceTier: 'PRIMARY',
                confidence: 0.6,
                publishedAt: null,
              },
            ],
            { domain, legalName: n.buyer, countryCode: n.country, roles: [], useSitemap: true },
          ).catch(() => null)
        : null;
      const nameKey = (s: string) =>
        canonical(s)
          .replace(/[^\p{L}\p{N}]+/gu, ' ')
          .trim();
      const match = (e: { evidenceType: string; verifiedAt?: string | null; sourceUrl: string; sourceExcerpt?: string | null }) =>
        e.evidenceType === 'ENTITY_IDENTITY' &&
        e.verifiedAt &&
        domainKey(e.sourceUrl) === domain &&
        !!nameKey(n.buyer) &&
        (' ' + nameKey(e.sourceExcerpt ?? '') + ' ').includes(' ' + nameKey(n.buyer) + ' ');
      const official = fromSite?.evidence.some(match);
      const saved = lead && !official ? await reviewLead(reader, lead).catch(() => null) : null;
      if (!official && !saved?.evidence.some(match)) {
        gaps.push(n.buyer + ' · 未能复核官网主体和现任岗位');
        return;
      }
      const findings = official ? fromSite!.findings : readProcurementFindings(saved?.profile['procurementResearch']);
      const roles = findings.filter(
        (f) =>
          f.countryCode === n.country &&
          !f.purpose &&
          ownDirectory(domain, f) &&
          ['PERSON', 'PERSON_EMAIL', 'PORTAL', 'ROLE_EMAIL'].includes(f.kind),
      );
      const historical = new Set(findings.filter((f) => f.name && f.tenure === 'HISTORICAL').map((f) => canonical(f.name!)));
      const current = roles.filter((f) => !f.name || f.tenure === 'HISTORICAL' || !historical.has(canonical(f.name)));
      for (const item of group) {
        if (official && item.buyerWebsite === site) item.websiteChecked = true;
        const details = item.details ?? [];
        item.details = [
          ...details,
          ...current.filter(
            (f) =>
              !details.some((old) => old.sourceUrl === f.sourceUrl && old.name === f.name && old.email === f.email && old.role === f.role),
          ),
        ];
      }
    }),
  );
  return gaps;
}

// 核验范围随最新官网、企业政策和邮箱归属变化，审批时和真正提交前各复查一次。
export async function noticeVerificationScope(repo: Repository, p: Principal, companyId: string, signals: ProcurementClue[]) {
  const rows = signals.filter((n) => noticeAddresses(n).length);
  if (!rows.length) return [];
  const [customers, channels, policies, conversations] = await Promise.all([
    repo.listCustomers(p, companyId),
    repo.listCompanyChannels(p, companyId),
    contactPolicies(repo, p, companyId),
    repo.listConversations(p, companyId),
  ]);
  const scoped = (row: { companyId: string; tenantId: string }) => row.companyId === companyId && row.tenantId === p.tenantId;
  const current = conversations.filter(scoped);
  const recent = await repo.listRecentConversationMessages(
    p,
    current.map((c) => c.id),
    24,
  );
  const messages = current.flatMap((c) => recent.get(c.id)?.messages ?? []).filter(scoped);
  const veto = new Set<string>();
  for (const n of rows) {
    const matches = customers.filter((c) => scoped(c) && c.countryCode === n.country && canonical(c.legalName) === canonical(n.buyer));
    const customer = matches[0];
    const domain = domainKey(n.buyerWebsite!);
    const blocked =
      matches.length > 1 ||
      (customer &&
        (domainKey(customer.domain) !== domain ||
          policies.blocked.has(customer.id) ||
          !['ACTIVE', 'READY_FOR_OUTREACH'].includes(customer.status)));
    for (const f of noticeAddresses(n)) {
      const email = f.email!.toLowerCase();
      const hits = channels.filter((c) => scoped(c) && c.type === 'EMAIL' && canonical(c.address) === email);
      if (
        blocked ||
        hits.length > 1 ||
        hits.some(
          (ch) =>
            ch.customerId !== customer?.id ||
            messages.some(
              (m) =>
                m.channelId === ch.id &&
                m.customerId === ch.customerId &&
                m.direction === 'INBOUND' &&
                (isSyncedMail(m) || m.origin === 'MANUAL_IMPORT') &&
                isMailboxBounce(m.originalText),
            ),
        )
      )
        veto.add(email);
    }
  }
  return rows.map((n) => ({ ...n, details: n.details?.filter((f) => !f.email || !veto.has(f.email.toLowerCase())) }));
}

export function attachNoticeChecks(signals: ProcurementClue[], previous: ProcurementClue[], checks: Map<string, MailboxCheck>) {
  for (const n of signals) {
    delete n.mailboxChecks;
    const old = previous.find(
      (o) =>
        o.country === n.country && o.buyer === n.buyer && o.url === n.url && o.buyerWebsite === n.buyerWebsite && o.product === n.product,
    );
    for (const f of noticeAddresses(n)) {
      const email = f.email!.toLowerCase();
      const check = checks.get(email) ?? (old && noticeMailbox(old, f));
      if (!check || !(Date.parse(check.checkedAt) <= Date.now() && Date.now() - Date.parse(check.checkedAt) <= 30 * dayMs)) continue;
      (n.mailboxChecks ??= []).push({ name: f.name!, email, sourceUrl: f.sourceUrl, check });
    }
  }
}

export function verifiedResponse(channel: CustomerChannel, messages: ConversationMessage[], now: number) {
  return !!verifiedInbound(channel, messages, now);
}
export function verifiedInbound(channel: CustomerChannel, messages: ConversationMessage[], now: number) {
  if (channel.type !== 'EMAIL' || !confirmedOutreachChannel(channel) || channel.address.toLowerCase().endsWith('.invalid')) return false;
  const incoming = messages
    .filter(
      (m) =>
        m.direction === 'INBOUND' &&
        m.channelType === 'EMAIL' &&
        m.channelId === channel.id &&
        m.customerId === channel.customerId &&
        m.companyId === channel.companyId &&
        m.tenantId === channel.tenantId,
    )
    .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
  const latest = incoming[0];
  if (
    !latest ||
    !hasCustomerReply(latest, channel.address) ||
    incoming.slice(1).some((m) => Date.parse(m.occurredAt) === Date.parse(latest.occurredAt))
  )
    return false;
  const stamp = Date.parse(latest.occurredAt);
  return stamp <= now && stamp >= now - 90 * dayMs && stamp >= Date.parse(channel.createdAt) && latest;
}

export function assessNotice(n: ProcurementClue, activeMarket: boolean, confirmed: Set<string>, today: string, restricted = false): Detail {
  const all = n.details ?? [];
  const roles = all.filter(
    (f) =>
      f.countryCode === n.country &&
      currentPurchasingHead(f, today) &&
      !all.some((other) => other.name && other.tenure === 'HISTORICAL' && canonical(other.name) === canonical(f.name!)),
  );
  const heads = new Set(roles.map((f) => canonical(f.name!)));
  const published = new Set(
    (n.details ?? [])
      .filter(
        (f) =>
          f.purpose === 'PROJECT_ONLY' &&
          f.mx === 'FOUND' &&
          f.email &&
          f.countryCode === n.country &&
          f.sourceUrl === n.url &&
          f.anchorUrl === n.url,
      )
      .map((f) => f.email!.toLowerCase()),
  );
  const addresses = roles.filter(
    (f) =>
      f.kind === 'PERSON_EMAIL' &&
      f.mx === 'FOUND' &&
      f.email &&
      !all.some(
        (other) =>
          (other.email?.toLowerCase() === f.email?.toLowerCase() &&
            (other.purpose || (other.name && canonical(other.name) !== canonical(f.name!)))) ||
          (other.name &&
            canonical(other.name) === canonical(f.name!) &&
            other.email &&
            other.email.toLowerCase() !== f.email!.toLowerCase()),
      ),
  );
  const status = (f: ProcurementFinding) => noticeMailbox(n, f, Date.now())?.status;
  const replied = addresses.some((f) => status(f) !== 'INVALID' && confirmed.has(f.email!.toLowerCase()));
  const mailNext = !addresses.length
    ? '尚无可归属本人的工作邮箱，先查采购部门名录或请部门转接'
    : addresses.some((f) => status(f) === 'VALID')
      ? '邮箱通过第三方技术检查，未确认实际收件或本人回复'
      : addresses.every((f) => status(f) === 'INVALID')
        ? '负责人地址被判无效，暂停使用并复查官网'
        : addresses.some((f) => status(f) === 'RISKY')
          ? '地址有泛收等风险，先通过官方采购渠道确认'
          : '缺少负责人近期有效来信，可在单次复查中核验具名邮箱';
  const age = Date.parse(today) - Date.parse(n.checked);
  const next = restricted
    ? '该客户已暂停、排除或尚待复核，暂不开发'
    : n.stage === 'closed'
      ? '已截止，仅研究采购周期'
      : n.bidScope === 'DOMESTIC'
        ? '核验当地投标资格及合作伙伴，查技术清单'
        : n.reviewReasons?.length
          ? n.reviewReasons.join('。')
          : n.stage !== 'deadline' || n.provider === 'VIETNAM' || !n.buyer || !(n.deadline > today)
            ? '核对官方公告、具体规格和有效截止日'
            : !(age >= 0 && age <= 2 * dayMs)
              ? '超过两天未复查，先确认公告仍有效'
              : !activeMarket
                ? '核实企业产品并确认目标市场'
                : !heads.size
                  ? '补查买方官网的现任采购负责人和职责范围'
                  : !replied
                    ? mailNext
                    : '';
  return {
    currentHeads: heads.size,
    publishedMailboxes: published.size,
    matchedReply: replied,
    qualified: !next,
    next: next || '已具备跟进依据，请复核项目授权、资格和投标要求',
  };
}

export async function qualifyProcurement(
  repo: Repository,
  p: Principal,
  companyId: string,
  signals: ProcurementClue[],
  customers: Customer[],
  channels: CustomerChannel[],
) {
  const now = Date.now(),
    today = new Date(now).toISOString().slice(0, 10);
  const open = signals.filter((n) => n.stage === 'deadline');
  const summary = { open: open.length, withProjectEmail: 0, withHead: 0, withHeadReply: 0, qualified: 0 };
  for (const n of signals) n.qualification = assessNotice(n, false, new Set(), today);
  if (!open.length) return summary;
  const scoped = customers.filter(
    (c) =>
      c.companyId === companyId &&
      c.tenantId === p.tenantId &&
      !domainKey(c.domain).endsWith('.invalid') &&
      c.profile['dataStatus'] !== 'CURATED_DEMO' &&
      c.profile['sourceType'] !== 'EXERCISE',
  );
  const policies = await contactPolicies(repo, p, companyId);
  const conversations = (await repo.listConversations(p, companyId)).filter((c) => c.companyId === companyId && c.tenantId === p.tenantId);
  const recent = await repo.listRecentConversationMessages(
    p,
    conversations.map((c) => c.id),
    24,
  );
  const bases = new Map<string, string[] | null>();
  const rules = new Map<string, Awaited<ReturnType<typeof discoveryFeedback>>>();
  for (const n of open) {
    const key = JSON.stringify([n.reportId, n.product, n.country]);
    if (!bases.has(key)) {
      const match = await matchingTarget(repo, p, companyId, { reportId: n.reportId, product: n.product, countries: [n.country] }).catch(
        () => null,
      );
      bases.set(key, match?.buyerSegments ?? null);
      if (match) rules.set(key, await discoveryFeedback(repo, p, companyId, { product: n.product, countries: [n.country] }));
    }
    const identity = buyerIdentity(n.country, n.buyer);
    const matches = scoped.filter((c) => c.countryCode === n.country && canonical(c.legalName) === canonical(n.buyer));
    const customer = matches.length === 1 ? matches[0] : undefined;
    const confirmed = new Set<string>();
    const feedback = rules.get(key);
    const segments = bases.get(key);
    const outside = customer && segments?.length && !segments.some((type) => buyerTypeMatches(customer.buyerType, type));
    const blocked =
      !!outside ||
      matches.length > 1 ||
      !!feedback?.excludedBuyers.has(identity) ||
      !!feedback?.badContacts.has(identity) ||
      (!!customer && (policies.blocked.has(customer.id) || !['ACTIVE', 'READY_FOR_OUTREACH'].includes(customer.status)));
    if (
      customer &&
      !blocked &&
      !feedback?.excludedDomains.has(domainKey(customer.domain)) &&
      !feedback?.strategy.some((s) => s.excludeBuyerTypes.some((t) => buyerTypeMatches(customer.buyerType, t)))
    ) {
      const domain = domainKey(customer.domain);
      const messages = conversations.filter((c) => c.customerId === customer.id).flatMap((c) => recent.get(c.id)?.messages ?? []);
      for (const ch of channels.filter((c) => c.companyId === companyId && c.tenantId === p.tenantId && c.customerId === customer.id)) {
        const address = ch.address.trim().toLowerCase();
        if (
          !domain ||
          (n.buyerWebsite && domainKey(n.buyerWebsite) !== domain) ||
          !n.details?.some((f) => currentPurchasingHead(f, today) && f.email?.toLowerCase() === address && ownDirectory(domain, f))
        )
          continue;
        if (
          channels.some(
            (c) =>
              c.tenantId === p.tenantId &&
              c.companyId === companyId &&
              c.type === 'EMAIL' &&
              c.id !== ch.id &&
              c.address.trim().toLowerCase() === address,
          )
        )
          continue;
        if (verifiedResponse(ch, messages, now)) confirmed.add(address);
      }
    }
    const grade = assessNotice(n, !!bases.get(key), confirmed, today, blocked);
    n.qualification = grade;
    if (grade.publishedMailboxes) summary.withProjectEmail++;
    if (grade.currentHeads) summary.withHead++;
    if (grade.matchedReply) summary.withHeadReply++;
    if (grade.qualified) summary.qualified++;
  }
  return summary;
}
