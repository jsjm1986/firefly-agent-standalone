import { buyerSite, procurementChecks } from './notice-review.js';
import { z } from 'zod';
import type { ProcurementFinding } from '@firefly/shared';
import { checkMailDomains, quotedEmails, sharedMailbox } from '../research/procurement-research.js';
import type { ProcurementLookup, ProcurementNotice, ProcurementScope } from './public-procurement.js';

// Cabinet Office, Find a Tender (Open Government Licence v3.0). The public feed
// filters by stage, not by product. Keep seller terms local and disclose truncation.
const endpoint = 'https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages';
const feed = endpoint + '?stages=tender&limit=100';
const clean = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '');
const ukDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/London' });
const day = (value: string) =>
  z.iso.date().safeParse(value).success
    ? value
    : z.iso.datetime({ offset: true }).safeParse(value).success
      ? ukDay.format(new Date(value))
      : '';
const classification = z.object({ scheme: z.string(), id: z.string(), description: z.string().optional() });
const item = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  classification: classification.optional(),
  additionalClassifications: z.array(classification).optional(),
});
const point = z.object({ name: z.string().optional(), email: z.string().optional() });
const release = z.object({
  id: z.string().regex(/^\d{6}-\d{4}$/),
  ocid: z.string().regex(/^ocds-h6vhtk-[\da-f]{6}$/),
  date: z.iso.datetime({ offset: true }),
  tag: z.array(z.string()),
  description: z.string().optional(),
  buyer: z.object({ id: z.string().min(1), name: z.string().trim().min(1) }),
  parties: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      roles: z.array(z.string()),
      address: z.object({ countryName: z.string().optional(), country: z.string().optional() }).optional(),
      contactPoint: point.nullish(),
      details: z.object({ url: z.unknown() }).nullish().catch(undefined),
    }),
  ),
  tender: item.extend({
    status: z.string(),
    title: z.string().trim().min(1),
    tenderPeriod: z.object({ endDate: z.string().optional() }).optional(),
    lots: z.array(item).optional(),
    items: z.array(item).optional(),
  }),
});
type Release = z.infer<typeof release>;

function portalOnly(row: Release) {
  // A listed contact does not override mandatory clarification channels.
  const text = clean([row.description, row.tender.description].join(' '));
  return /\b(?:do not (?:contact|email)|no direct contact)\b|\b(?:clarifications?|communications?|enquiries|questions?|queries)\b[^.]{0,100}\b(?:must|only|solely|exclusively)\b[^.]{0,100}\b(?:portal|platform|public contracts scotland|messaging|e-?tendering)\b/i.test(
    text,
  );
}

function matchTender(tender: Release['tender'], cpv: string, relevance: (line: string) => ProcurementNotice['relevance'] | null) {
  let related = '';
  for (const part of [tender, ...(tender.lots ?? []), ...(tender.items ?? [])]) {
    // Only tender text and line items establish demand. Ignore party names, review instructions and awards.
    const lines = [part.title, ...(part.description ?? '').slice(0, 40_000).split(/[\r\n]|(?<=[.!?;])\s+/u)];
    for (const value of lines) {
      const line = clean(value);
      if (!line || /\b(?:excluding|excluded|not required|not included|except for|previous experience)\b/i.test(line)) continue;
      for (let i = 0; i < line.length; i += 540) {
        const excerpt = line.slice(i, i + 680);
        const rank = relevance(excerpt);
        if (rank === 'PRODUCT') return { sourceExcerpt: excerpt, relevance: rank };
        if (rank === 'CATEGORY' && !related) related = excerpt;
      }
    }
    for (const c of [part.classification, ...(part.additionalClassifications ?? [])]) {
      if (c?.scheme !== 'CPV' || !/^\d{8}$/.test(c.id)) continue;
      const description = clean(c.description);
      if (!related && (c.id === cpv || (description && relevance(description)))) {
        related = ('CPV ' + c.id + ' ' + description).trim().slice(0, 680);
      }
    }
  }
  return related ? { sourceExcerpt: related, relevance: 'CATEGORY' as const } : null;
}

function contacts(contact: z.infer<typeof point>, sourceUrl: string, checkedAt: string, deadline: string): ProcurementFinding[] {
  const base = {
    sourceUrl,
    anchorUrl: sourceUrl,
    checkedAt,
    deadline,
    countryCode: 'GB',
    purpose: 'PROJECT_ONLY' as const,
    authority: 'PROJECT_CONTACT' as const,
    role: '公告指定联络人',
  };
  const name = clean(contact.name);
  const email = clean(contact.email).toLowerCase();
  const valid = !!email && quotedEmails(email)[0] === email;
  const person =
    /^\p{Lu}[\p{L}'’-]{1,30}(?: \p{Lu}[\p{L}'’-]{1,30}){1,4}$/u.test(name) &&
    !/team|office|support|procurement|tender|supplier|purchas|council|department|services|enquir|manager|contact|commercial|authority|helpdesk|limited|\bltd\b/iu.test(
      name,
    );
  const findings: ProcurementFinding[] = [];
  if (person) {
    const local = email.split('@')[0]!.replace(/[._-]/g, '');
    const words = name
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{M}|['’-]/gu, '')
      .split(' ');
    const personal =
      valid &&
      !sharedMailbox(email) &&
      words[0]!.length >= 2 &&
      words.at(-1)!.length >= 2 &&
      [words.join(''), words[0]! + words.at(-1), words.at(-1)! + words[0]].includes(local);
    findings.push(
      personal
        ? { ...base, kind: 'PERSON_EMAIL', name, email, sourceExcerpt: name + ' · ' + email }
        : { ...base, kind: 'PERSON', name, sourceExcerpt: name },
    );
  }
  if (
    valid &&
    /^(?:procure|purchas|tenders?|sourcing|bids?\b|buying|commercial)/i.test(email) &&
    !/helpdesk|support|complaint|privacy|noreply|invoice|payment/i.test(email)
  ) {
    findings.push({ ...base, kind: 'ROLE_EMAIL', email, role: '招标咨询，限本项目', sourceExcerpt: email });
  }
  return findings;
}

export async function inspectUK(
  scope: ProcurementScope,
  fetcher: typeof fetch,
  now: () => number,
  relevance: (line: string) => ProcurementNotice['relevance'] | null,
  mx: typeof checkMailDomains = checkMailDomains,
): Promise<ProcurementLookup> {
  const cpv = /^\d{8}$/.test(scope.cpvCode ?? '')
    ? scope.cpvCode!
    : /绝缘子|insulator|isolador|aislador/i.test(scope.product)
      ? '44111511'
      : '';
  const query = clean(scope.procurementKeyword) || cpv || clean(scope.product);
  const base = { countryCode: scope.countryCode, provider: 'UK' as const, query, notices: [] as ProcurementNotice[] };
  if (scope.countryCode !== 'GB') return { ...base, status: 'UNSUPPORTED_COUNTRY' };
  if (!query || (!cpv && !/[a-z]/i.test(query))) return { ...base, status: 'KEYWORD_REQUIRED' };
  const signal = AbortSignal.timeout(13_000);
  try {
    const response = await fetcher(feed, { signal, redirect: 'error' });
    if (!response.ok) return { ...base, status: 'UNAVAILABLE', issue: 'HTTP' };
    if (Number(response.headers.get('content-length')) > 12_000_000) return { ...base, status: 'UNAVAILABLE', issue: 'FORMAT' };
    const payload = (await response.json()) as { releases: unknown[]; links?: { next?: string } };
    if (!Array.isArray(payload?.releases)) return { ...base, status: 'UNAVAILABLE', issue: 'FORMAT' };
    const time = now();
    const checkedAt = new Date(time).toISOString();
    const latest = new Map<string, Release>();
    const uncertain = new Set<string>();
    let malformed = false;
    for (const raw of payload.releases.slice(0, 100)) {
      const parsed = release.safeParse(raw);
      if (!parsed.success) {
        malformed = true;
        // An incomplete amendment may invalidate an earlier release in this batch.
        const key = clean((raw as { ocid?: unknown } | null)?.ocid);
        if (key) uncertain.add(key);
        continue;
      }
      const row = parsed.data;
      const published = Date.parse(row.date);
      if (published > time || time - published > 3 * 365 * 86400000) continue;
      const prior = latest.get(row.ocid);
      if (!prior || published > Date.parse(prior.date) || (published === Date.parse(prior.date) && row.tag.includes('tenderCancellation')))
        latest.set(row.ocid, row);
    }
    const pending: Array<{ notice: ProcurementNotice; row: Release }> = [];
    for (const row of latest.values()) {
      const { buyer, tender, tag, id } = row;
      const parties = row.parties.filter((p) => p.id === buyer.id);
      const party = parties[0];
      if (
        !party ||
        parties.length !== 1 ||
        !party.roles.includes('buyer') ||
        clean(party.name) !== clean(buyer.name) ||
        !/^(United Kingdom|GB|GBR|UK)$/i.test(clean(party.address?.countryName || party.address?.country))
      )
        continue;
      const match = matchTender(tender, cpv, relevance);
      if (!match) continue;
      const end = clean(tender.tenderPeriod?.endDate);
      const deadline = day(end);
      const publishedAt = day(row.date);
      const expired = deadline && (end.length === 10 ? deadline < ukDay.format(time) : Date.parse(end) <= time);
      const stage =
        tag.includes('tenderCancellation') || ['cancelled', 'withdrawn'].includes(tender.status)
          ? 'CANCELLED'
          : tag.some((t) => /^(award|contract)/.test(t))
            ? 'RESULT'
            : uncertain.has(row.ocid) || !tag.some((t) => ['tender', 'tenderUpdate', 'tenderAmendment'].includes(t))
              ? 'UNKNOWN'
              : expired || ['complete', 'unsuccessful', 'closed'].includes(tender.status)
                ? 'CLOSED'
                : tender.status === 'active' && deadline && deadline >= publishedAt
                  ? 'NOTICE'
                  : 'UNKNOWN';
      const sourceUrl = 'https://www.find-tender.service.gov.uk/Notice/' + id;
      const site = buyerSite([party.details?.url]);
      const reasons = procurementChecks(clean([tender.title, tender.description, match.sourceExcerpt].join(' ')));
      const portal = portalOnly(row);
      if (portal) reasons.push('公告限定平台沟通，请通过指定入口咨询');
      const findings =
        stage === 'NOTICE' && party.contactPoint && !portal ? contacts(party.contactPoint, sourceUrl, checkedAt, deadline) : [];
      const notice: ProcurementNotice = {
        provider: 'UK',
        countryCode: 'GB',
        id,
        sourceUrl,
        publishedAt,
        checkedAt,
        stage,
        title: clean(tender.title).slice(0, 200),
        buyerName: clean(buyer.name).slice(0, 240),
        ...(site ? { buyerWebsite: site } : {}),
        ...(reasons.length ? { reviewReasons: reasons } : {}),
        ...match,
        ...(deadline ? { submissionDeadline: deadline } : {}),
        ...(findings.length ? { projectContacts: findings } : {}),
      };
      base.notices.push(notice);
      if (stage === 'NOTICE') pending.push({ notice, row });
    }
    // The tender-only feed omits withdrawals published as unsuccessful awards.
    // Keep the original notice URL as the watch key. Never expose a stale contact.
    let issue: ProcurementLookup['issue'];
    await Promise.all(
      pending.map(async ({ notice, row }, index) => {
        try {
          if (index >= 6) return void (notice.stage = 'UNKNOWN');
          const response = await fetcher(endpoint + '/' + row.ocid, { signal, redirect: 'error' });
          if (!response.ok) {
            issue = 'HTTP';
            notice.stage = 'UNKNOWN';
            return;
          }
          if (Number(response.headers.get('content-length')) > 12_000_000) throw new SyntaxError();
          const data = (await response.json()) as { releases: unknown[]; links?: { next?: string } };
          if (!Array.isArray(data?.releases) || data.links?.next) throw new SyntaxError();
          const history = data.releases.map((raw) => release.parse(raw));
          if (
            !history.some((r) => r.id === row.id) ||
            history.some((r) => r.ocid !== row.ocid || r.buyer.id !== row.buyer.id || Date.parse(r.date) > time)
          )
            throw new SyntaxError();
          const next = history
            .filter((r) => r.id !== row.id && Date.parse(r.date) >= Date.parse(row.date))
            .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
          if (!next) return;
          if (next.tag.includes('tenderCancellation') || ['cancelled', 'withdrawn'].includes(next.tender.status))
            notice.stage = 'CANCELLED';
          else if (next.tag.some((t) => /^(award|contract)/.test(t))) notice.stage = 'RESULT';
          else notice.stage = 'UNKNOWN';
        } catch (error) {
          issue = signal.aborted ? 'TIMEOUT' : error instanceof SyntaxError || error instanceof z.ZodError ? 'FORMAT' : 'CONNECTION';
          notice.stage = 'UNKNOWN';
        } finally {
          if (notice.stage !== 'NOTICE') delete notice.projectContacts;
        }
      }),
    );
    await mx(base.notices.flatMap((n) => n.projectContacts ?? []));
    if (malformed) return { ...base, status: latest.size ? 'PARTIAL' : 'UNAVAILABLE', issue: 'FORMAT' };
    if (issue) return { ...base, status: 'PARTIAL', issue };
    if (pending.some(({ notice }) => notice.stage === 'UNKNOWN')) return { ...base, status: 'PARTIAL' };
    return { ...base, status: payload.links?.next || payload.releases.length > 100 ? 'PARTIAL' : base.notices.length ? 'FOUND' : 'EMPTY' };
  } catch (err) {
    return { ...base, status: 'UNAVAILABLE', issue: signal.aborted ? 'TIMEOUT' : err instanceof SyntaxError ? 'FORMAT' : 'CONNECTION' };
  }
}
