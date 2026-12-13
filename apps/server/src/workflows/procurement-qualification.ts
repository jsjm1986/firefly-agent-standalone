import { buyerTypeMatches } from '@firefly/domain';
import {
  currentPurchasingHead,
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
import { inboundText } from './response-strategy.js';
import { reviewLead } from './source-review.js';
import type { WebsiteSourceFetcherLike } from '../routes/sources.js';

type Detail = NonNullable<ProcurementClue['qualification']>;
const dayMs = 86400000;
const canonical = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const ownDirectory = (domain: string, f: ProcurementFinding) => domainKey(f.sourceUrl) === domain && domainKey(f.anchorUrl) === domain;

// Only re-read previously attributed official sites. A contact at the portal or a different
// member of the same group cannot establish who buys for this legal entity.
export async function refreshPurchasingTeams(
  repo: Repository,
  p: Principal,
  companyId: string,
  signals: ProcurementClue[],
  reader: WebsiteSourceFetcherLike,
) {
  const active = signals.filter((n) => n.buyer && (n.stage === 'deadline' || n.pendingReview));
  const key = (n: ProcurementClue) => [n.country, n.product, canonical(n.buyer)].join('|');
  const distinct = [...new Map(active.map((n) => [key(n), n])).values()];
  const gaps: string[] = [];
  if (distinct.length > 4) gaps.push('本轮仅深入复查前 4 家采购单位的官网');
  await Promise.all(
    distinct.slice(0, 4).map(async (n) => {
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
      if (!scoped.length) return;
      if (new Set(scoped.map((m) => domainKey(m.lead.domain))).size !== 1) {
        gaps.push(n.buyer + ' · 同名主体官网有冲突');
        return;
      }
      const lead = scoped[0]!.lead;
      const domain = domainKey(lead.domain);
      const reviewed = await reviewLead(reader, lead).catch(() => null);
      if (
        !reviewed ||
        !domain ||
        !reviewed.evidence.some((e) => e.evidenceType === 'ENTITY_IDENTITY' && e.verifiedAt && domainKey(e.sourceUrl) === domain)
      ) {
        gaps.push(n.buyer + ' · 未能复核官网主体和现任岗位');
        return;
      }
      const roles = readProcurementFindings(reviewed.profile['procurementResearch']).filter(
        (f) => f.countryCode === n.country && !f.purpose && ownDirectory(domain, f) && f.tenure === 'CURRENT_DIRECTORY',
      );
      for (const item of active.filter((a) => key(a) === key(n))) item.details = [...(item.details ?? []), ...roles];
    }),
  );
  return gaps;
}

export function verifiedResponse(channel: CustomerChannel, messages: ConversationMessage[], now: number) {
  return !!verifiedInbound(channel, messages, now);
}
export function verifiedInbound(channel: CustomerChannel, messages: ConversationMessage[], now: number) {
  if (channel.type !== 'EMAIL' || !confirmedOutreachChannel(channel) || channel.address.toLowerCase().endsWith('.invalid')) return false;
  const latest = messages
    .filter(
      (m) =>
        m.direction === 'INBOUND' &&
        m.channelType === 'EMAIL' &&
        m.channelId === channel.id &&
        m.customerId === channel.customerId &&
        m.companyId === channel.companyId &&
        m.tenantId === channel.tenantId,
    )
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
  if (!latest || latest.origin !== 'ZOHO_API_SYNC' || !/^zoho:\S+/.test(latest.externalReference ?? '')) return false;
  const stamp = Date.parse(latest.occurredAt);
  return (
    stamp <= now && stamp >= now - 90 * dayMs && stamp >= Date.parse(channel.createdAt) && !!inboundText(latest.originalText) && latest
  );
}

export function assessNotice(n: ProcurementClue, activeMarket: boolean, confirmed: Set<string>, today: string, restricted = false): Detail {
  const roles = (n.details ?? []).filter((f) => f.countryCode === n.country && currentPurchasingHead(f, today));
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
  const replied = roles.some((f) => f.kind === 'PERSON_EMAIL' && f.mx === 'FOUND' && f.email && confirmed.has(f.email.toLowerCase()));
  const age = Date.parse(today) - Date.parse(n.checked);
  const next = restricted
    ? '该客户已暂停、排除或尚待复核，暂不开发'
    : n.stage === 'closed'
      ? '已截止，仅研究采购周期'
      : n.bidScope === 'DOMESTIC'
        ? '核验当地投标资格及合作伙伴，查技术清单'
        : n.stage !== 'deadline' || n.provider === 'VIETNAM' || !n.buyer || !(n.deadline > today)
          ? '核对官方公告、具体规格和有效截止日'
          : !(age >= 0 && age <= 2 * dayMs)
            ? '超过两天未复查，先确认公告仍有效'
            : !activeMarket
              ? '核实企业产品并确认目标市场'
              : !heads.size
                ? '补查买方官网的现任采购负责人和职责范围'
                : !replied
                  ? '缺少负责人本人近期有效来信，先核对渠道归属'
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
          !n.details?.some((f) => currentPurchasingHead(f, today) && f.email?.toLowerCase() === address && ownDirectory(domain, f))
        )
          continue;
        if (channels.some((c) => c.customerId !== ch.customerId && c.address.trim().toLowerCase() === address)) continue;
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
