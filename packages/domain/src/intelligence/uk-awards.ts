import type { PurchaseRecord } from '@firefly/shared';
import { buyerSite } from './notice-review.js';
import { z } from 'zod';
import { getDomain } from 'tldts';
import { directory } from '../market/market-scope.js';
import type { AwardQuery, AwardLink, AwardReader } from './award-types.js';

// UK Cabinet Office Find a Tender, OCDS 1.1.5 / Open Government Licence 3.0.
// Search the authoritative award feed locally; only a validated notice ID leaves the workspace.
const endpoint = 'https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages';
const feed = endpoint + '?stages=award&limit=100';
const noticeId = /^\d{6}-\d{4}$/;
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/London' });
const text = (s?: string) => s?.trim().replace(/\s+/g, ' ') ?? '';
const words = (s?: string) =>
  text(s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const who = z.object({ id: z.string().min(1), name: z.string().trim().min(1) });
const website = z.object({ url: z.string().optional() });
const party = who.extend({
  roles: z.array(z.string()),
  identifier: z.object({ id: z.string().optional() }).optional(),
  address: z.object({ countryName: z.string().optional(), country: z.string().optional() }).optional(),
  details: website.optional(),
  contactPoint: website.extend({ email: z.string().optional(), name: z.string().optional() }).optional(),
});
const cpv = z.object({ scheme: z.string(), id: z.string(), description: z.string().optional() });
const item = z.object({
  id: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  classification: cpv.optional(),
  additionalClassifications: z.array(cpv).optional(),
  relatedLot: z.string().optional(),
});
const award = item.extend({
  id: z.string().min(1),
  status: z.string(),
  date: z.string().optional(),
  relatedLots: z.array(z.string()).optional(),
  suppliers: z.array(who).optional(),
  items: z.array(item).optional(),
});
const release = z.object({
  id: z.string().regex(noticeId),
  ocid: z.string().regex(/^ocds-h6vhtk-[\da-f]{6}$/),
  tag: z.array(z.string()),
  date: z.iso.datetime({ offset: true }),
  buyer: who,
  parties: z.array(party),
  tender: item.extend({
    status: z.string().optional(),
    title: z.string().trim().min(1),
    lots: z.array(item).optional(),
    items: z.array(item).optional(),
  }),
  awards: z.array(award).optional(),
  contracts: z
    .array(
      z.object({
        id: z.string().optional(),
        awardID: z.string(),
        status: z.string(),
        dateSigned: z.string().optional(),
        period: z.object({ endDate: z.string().optional() }).optional(),
        value: z.object({ amount: z.number().optional(), currency: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});
type Release = z.infer<typeof release>;
type Party = z.infer<typeof party>;
type Item = z.infer<typeof item>;

function country(p: Party) {
  const name = text(p.address?.countryName || p.address?.country);
  if (/^(?:United Kingdom|GB|GBR|UK)$/i.test(name)) return 'GB';
  return directory.find((d) => d.code === name || d.en.toLowerCase() === name.toLowerCase())?.code;
}

function site(raw?: string) {
  if (!raw || raw.length > 480) return;
  try {
    const url = new URL(raw);
    const domain = getDomain(url.hostname, { allowPrivateDomains: true });
    if (
      !domain ||
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      /(?:^|\.)(?:find-tender\.service\.gov\.uk|contractsfinder\.service\.gov\.uk|publiccontractsscotland\.gov\.uk|linkedin\.com|facebook\.com|gov\.uk|local|internal|invalid)$/i.test(
        url.hostname,
      )
    )
      return;
    return { url: url.href, domain };
  } catch {
    return;
  }
}

function supplierWebsite(supplier: Party, parties: Party[]) {
  // Never borrow a buyer's homepage or portal, even when copied into supplier details.
  const own = site(supplier.details?.url) ?? site(supplier.contactPoint?.url);
  if (
    own &&
    !/e-?tender|procurementportal|procontract|tendersdirect|\.bravosolution\.|\.in-tend\./i.test(own.url) &&
    !parties.some((p) => p.id !== supplier.id && [p.details?.url, p.contactPoint?.url].some((url) => site(url)?.domain === own.domain))
  )
    return own.url;
}

function validParty(row: Release, ref: z.infer<typeof who>, role: 'supplier' | 'buyer') {
  const parties = row.parties.filter((p) => p.id === ref.id);
  const p = parties[0];
  return parties.length === 1 && p && p.roles.includes(role) && words(p.name) === words(ref.name) ? p : undefined;
}

const codes = (part: Item) =>
  [part.classification, ...(part.additionalClassifications ?? [])].filter((c) => c?.scheme === 'CPV' && /^\d{8}$/.test(c.id));
const includes = (line: string, term: string) => !!term && (' ' + words(line) + ' ').includes(' ' + term + ' ');

function matcher(input: AwardQuery, original?: Release) {
  const product = words(input.product);
  const keyword = words(input.keyword);
  const term = /[a-z]/.test(product) && !/\p{Script=Han}/u.test(product) ? product : keyword;
  const parts = term.split(' ');
  const acronym = parts.length >= 3 && parts.length <= 6 ? parts.map((w) => w[0]).join('') : '';
  const evidence = [original?.tender.title, original?.tender.description].join(' ');
  const sourceCode = includes(evidence, term) || includes(evidence, keyword) ? original?.tender.classification : undefined;
  const code = sourceCode?.scheme === 'CPV' && /^\d{8}$/.test(sourceCode.id) ? sourceCode.id : /^\d{8}$/.test(keyword) ? keyword : '';
  return (row: Release, a: z.infer<typeof award>) => {
    const same = words(row.buyer.name) === words(input.buyer);
    const lots = row.tender.lots ?? [];
    const multiple =
      lots.length > 1 ||
      new Set(row.awards?.flatMap((v) => v.relatedLots ?? [])).size > 1 ||
      new Set(row.tender.items?.map((v) => v.relatedLot).filter(Boolean)).size > 1;
    const isLinked = (id?: string) => !multiple || (!!id && a.relatedLots?.includes(id));
    // Award evidence must concern the winning lot, not a different lot in the same notice.
    const linked = [
      a,
      ...(a.items ?? []),
      ...lots.filter((l) => isLinked(l.id)),
      ...(row.tender.items ?? []).filter((i) => isLinked(i.relatedLot)),
    ];
    if (!multiple) linked.push(row.tender);
    const related = linked.flatMap(codes).find((c) => c && code && c.id === code);
    let category = same && related ? 'CPV ' + related.id + ' ' + text(related.description) : '';
    for (const part of linked) {
      const lines = [part.title, ...(part.description ?? '').slice(0, 32000).split(/[\r\n]|(?<=[.!?;])\s+/u)];
      for (const raw of lines) {
        const line = text(raw);
        if (
          !line ||
          /@|\b(?:excluding|excluded|except for|not required|not included|previous experience|unsuccessful bidders?)\b/i.test(line)
        )
          continue;
        for (let i = 0; i < line.length; i += 320) {
          const excerpt = line.slice(i, i + 480);
          const generic = /^(?:equipment|materials?|products?|services?|supplies|machinery|works|parts?|components?|\d+)$/i.test(term);
          if (
            (!generic && includes(excerpt, term)) ||
            (acronym && related && excerpt.includes(acronym.toUpperCase()) && includes(excerpt, acronym))
          ) {
            return { match: 'PRODUCT' as const, excerpt };
          }
          if (same && !category && (includes(excerpt, keyword) || (generic && includes(excerpt, term)))) category = excerpt;
        }
      }
    }
    return category ? { match: 'CATEGORY' as const, excerpt: category } : null;
  };
}

function suppliers(row: Release, match: ReturnType<typeof matcher>): AwardLink[] {
  const buyer = validParty(row, row.buyer, 'buyer');
  if (
    !buyer ||
    country(buyer) !== 'GB' ||
    !row.tag.some((t) => ['award', 'contract', 'awardUpdate', 'contractUpdate'].includes(t)) ||
    ['cancelled', 'withdrawn', 'unsuccessful'].includes(row.tender.status ?? '')
  )
    return [];
  const links: AwardLink[] = [];
  for (const a of row.awards ?? []) {
    if (a.status !== 'active') continue;
    const contracts = row.contracts?.filter((c) => c.awardID === a.id) ?? [];
    const signed = contracts.find((c) => ['active', 'terminated', 'complete'].includes(c.status));
    if (row.contracts?.length && !signed) continue;
    const date = signed?.dateSigned || a.date || row.date;
    const stamp = z.iso.date().safeParse(date).success
      ? date
      : z.iso.datetime({ offset: true }).safeParse(date).success
        ? day.format(new Date(date))
        : '';
    if (!stamp || stamp > day.format(new Date(row.date))) continue;
    const evidence = match(row, a);
    if (!evidence) continue;
    for (const ref of a.suppliers ?? []) {
      const p = validParty(row, ref, 'supplier');
      if (
        !p ||
        p.id === buyer.id ||
        words(p.name) === words(buyer.name) ||
        p.roles.includes('buyer') ||
        /@/.test(p.name + buyer.name) ||
        /^(?:redacted|not disclosed|unknown|various|n a|withheld|multiple suppliers|confidential)$/i.test(words(p.name))
      )
        continue;
      const website = supplierWebsite(p, row.parties);
      const companyCountry = country(p);
      const companyId = /^[\w.-]{2,50}$/.test(p.identifier?.id ?? '') ? text(p.identifier?.id) : '';
      links.push({
        company: text(p.name),
        ...(companyId ? { companyId } : {}),
        ...(website ? { website } : {}),
        ...(companyCountry ? { companyCountry } : {}),
        buyer: text(row.buyer.name),
        role: 'WINNER',
        date: stamp,
        noticeId: row.id,
        title: text(row.tender.title).slice(0, 250),
        url: 'https://www.find-tender.service.gov.uk/Notice/' + row.id,
        match: evidence.match,
        excerpt: [text(p.name), companyId, stamp, text(row.buyer.name), evidence.excerpt].filter(Boolean).join(' · ').slice(0, 680),
      });
    }
  }
  return links;
}

function nextPage(raw?: string) {
  if (!raw) return;
  const url = new URL(raw);
  if (
    url.origin + url.pathname !== endpoint ||
    url.username ||
    url.password ||
    url.hash ||
    url.searchParams.get('stages') !== 'award' ||
    url.searchParams.get('limit') !== '100'
  )
    return;
  const cursor = url.searchParams.get('cursor');
  const date = url.searchParams.get('updatedTo');
  if (!cursor || cursor.length > 400 || !date || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(date)) return;
  return feed + '&' + new URLSearchParams({ updatedTo: date, cursor });
}

export const inspectUKAwards: AwardReader = async (input, fetcher = fetch) => {
  if (input.country !== 'GB' || !text(input.buyer) || !(text(input.product) || text(input.keyword))) {
    return { links: [], partial: true, gap: '英国授标记录需提供采购方和产品。' };
  }
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(16_000)]);
  let failed = false;
  const uncertain = new Set<string>();
  const read = async (url: string) => {
    try {
      const res = await fetcher(url, { signal, redirect: 'error' });
      if (!res.ok || Number(res.headers.get('content-length')) > 14_000_000) throw new Error();
      const body = (await res.json()) as { releases: unknown[]; links?: { next?: string } };
      if (!Array.isArray(body?.releases)) throw new Error();
      const releases: Release[] = [];
      for (const raw of body.releases.slice(0, 100)) {
        const parsed = release.safeParse(raw);
        if (!parsed.success) {
          failed = true;
          const key = (raw as { ocid?: unknown } | null)?.ocid;
          if (typeof key === 'string') uncertain.add(key);
          continue;
        }
        if (Date.parse(parsed.data.date) <= Date.now()) releases.push(parsed.data);
      }
      let next: string | undefined;
      try {
        next = nextPage(body.links?.next);
      } catch {
        failed = true;
      }
      if ((body.links?.next && !next) || body.releases.length > 100) failed = true;
      return { releases, next };
    } catch {
      failed = true;
      return { releases: [], next: undefined };
    }
  };
  const history = async () => {
    if (!input.noticeId || !noticeId.test(input.noticeId)) return;
    const original = (await read(endpoint + '/' + input.noticeId)).releases.find(
      (r) => r.id === input.noticeId && words(r.buyer.name) === words(input.buyer),
    );
    if (!original) {
      failed = true;
      return;
    }
    const related = await read(endpoint + '/' + original.ocid);
    return { original, rows: [original, ...related.releases.filter((r) => r.ocid === original.ocid && r.buyer.id === original.buyer.id)] };
  };
  const [record, first] = await Promise.all([history(), read(feed)]);
  const match = matcher(input, record?.original);
  const latest = new Map<string, Release>();
  let page = first;
  let links: AwardLink[] = [];
  for (let i = 0; i < 3; i++) {
    for (const row of [...(record?.rows ?? []), ...page.releases]) {
      if (!row.awards?.length && !row.tag.some((t) => /cancel|termination/i.test(t))) continue;
      const prior = latest.get(row.ocid);
      if (!prior || Date.parse(row.date) > Date.parse(prior.date)) latest.set(row.ocid, row);
    }
    links = [...latest.values()].flatMap((row) => (uncertain.has(row.ocid) ? [] : suppliers(row, match)));
    if (i === 2 || !page.next || signal.aborted || links.some((l) => l.match === 'PRODUCT')) break;
    page = await read(page.next);
  }
  const rank = (l: AwardLink) => (words(input.buyer) === words(l.buyer) ? 2 : 0) + (l.match === 'PRODUCT' ? 1 : 0);
  links.sort((a, b) => rank(b) - rank(a) || b.date.localeCompare(a.date));
  const seen = new Set<string>();
  const unique = links.filter((l) => {
    const key = l.noticeId + '|' + (l.companyId || words(l.company));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const partial = failed || !!page.next || unique.length > 30;
  const sources = [...new Map(unique.slice(0, 30).map((l) => [l.noticeId, { url: endpoint + '/' + l.noticeId, title: l.title }])).values()];
  return {
    links: unique.slice(0, 30),
    sources,
    partial,
    ...(partial ? { gap: failed ? '英国部分授标记录无法核实。' : '仅覆盖近期英国公开授标记录及可核对的原项目，未查遍历史合同。' } : {}),
  };
};

// Two recent public windows, independent of the target. Match locally so a
// company's private product list is never included in the UK feed request.
export function ukContractReader(fetcher: typeof fetch = fetch, now = Date.now) {
  let cache: { until: number; result: Promise<{ rows: Release[]; gaps: string[] }> } | undefined;
  async function load() {
    const gaps = ['英国签约明细仅覆盖最近两组公开记录，未遍历全部历史及后续变更。'];
    const uncertain = new Set<string>();
    const pages = await Promise.all(
      [endpoint + '?limit=100', feed].map(async (url) => {
        try {
          const res = await fetcher(url, { signal: AbortSignal.timeout(12000), redirect: 'error' });
          if (!res.ok || Number(res.headers.get('content-length')) > 14000000) throw Error();
          const raw = await res.text();
          if (raw.length > 14000000) throw Error();
          const body = JSON.parse(raw);
          if (!Array.isArray(body?.releases)) throw Error();
          const rows: Release[] = [];
          for (const part of body.releases.slice(0, 100)) {
            const parsed = release.safeParse(part);
            if (!parsed.success) {
              if (typeof part?.ocid === 'string') uncertain.add(part.ocid);
              continue;
            }
            if (Date.parse(parsed.data.date) <= now()) rows.push(parsed.data);
          }
          return rows;
        } catch {
          gaps.push('英国部分签约明细不可用');
          return [] as Release[];
        }
      }),
    );
    const latest = new Map<string, Release>();
    for (const row of pages.flat()) {
      const old = latest.get(row.ocid);
      if (!old || Date.parse(row.date) > Date.parse(old.date)) latest.set(row.ocid, row);
      else if (old.date === row.date && JSON.stringify(old) !== JSON.stringify(row)) uncertain.add(row.ocid);
    }
    return { rows: [...latest.values()].filter((r) => !uncertain.has(r.ocid)), gaps };
  }
  return async (input: Omit<AwardQuery, 'buyer'>) => {
    const rows: PurchaseRecord[] = [];
    if (input.country !== 'GB' || input.signal.aborted || !(words(input.product) || words(input.keyword))) return { rows, gaps: [] };
    if (!cache || cache.until <= now()) cache = { until: now() + 600000, result: load() };
    const batch = await cache.result;
    if (input.signal.aborted) return { rows, gaps: ['英国签约查询已取消'] };
    for (const r of batch.rows) {
      if (!r.tag.includes('contract') && !r.tag.includes('contractUpdate')) continue;
      if (r.contracts?.length !== 1 || r.awards?.length !== 1) continue;
      const c = r.contracts[0]!,
        a = r.awards[0]!;
      if (
        !c.dateSigned ||
        c.status !== 'active' ||
        a.id !== c.awardID ||
        a.suppliers?.length !== 1 ||
        !c.id ||
        !/^[\w.-]{1,100}$/.test(c.id)
      )
        continue;
      const buyer = validParty(r, r.buyer, 'buyer');
      if (!buyer || buyer.roles.includes('supplier') || !/^GB-[\w.-]{2,120}$/.test(buyer.id)) continue;
      const link = suppliers(r, matcher({ ...input, buyer: buyer.name }))[0];
      if (!link || link.match !== 'PRODUCT') continue;
      const url = buyerSite([buyer.details?.url || buyer.contactPoint?.url]);
      const end = c.period?.endDate?.slice(0, 10);
      const value = c.value;
      const email = buyer.contactPoint?.email?.trim().toLowerCase();
      const contact = text(buyer.contactPoint?.name);
      const projectContact =
        url && email && z.email().safeParse(email).success && email.split('@')[1] === new URL(url).hostname.replace(/^www\./, '')
          ? { email, ...(contact && contact.length < 100 && !/@|https?:|[<>]/i.test(contact) ? { name: contact } : {}) }
          : undefined;
      const term = words(input.product);
      const titleMatch = [r.tender.title, a.title].some((t) => includes(t ?? '', term) || includes(t ?? '', words(input.keyword)));
      const supplier = a.suppliers[0]!;
      rows.push({
        kind: 'CONTRACT',
        origin: 'PUBLIC',
        scope: titleMatch ? 'PRODUCT' : 'CATEGORY',
        country: 'GB',
        date: link.date,
        ref: r.ocid + '-' + c.id,
        buyer: link.buyer,
        buyerId: buyer.id,
        supplier: link.company,
        supplierId: supplier.id,
        product: link.title,
        url: link.url,
        sourceName: 'UK Find a Tender · ' + r.id,
        ...(url &&
        new URL(url).hostname !== 'www.gov.uk' &&
        !r.parties.some(
          (p) =>
            p.id !== buyer.id &&
            [p.details?.url, p.contactPoint?.url].some(
              (raw) => raw && URL.parse(raw)?.hostname.replace(/^www\./, '') === new URL(url).hostname.replace(/^www\./, ''),
            ),
        )
          ? { website: url, projectContact }
          : {}),
        ...(end && z.iso.date().safeParse(end).success && end > link.date ? { contractEnd: end } : {}),
        ...(value?.amount &&
        value.amount > 0 &&
        value.amount <= Number.MAX_SAFE_INTEGER &&
        value.currency &&
        /^[A-Z]{3}$/.test(value.currency)
          ? { amount: value.amount, currency: value.currency }
          : {}),
      });
    }
    return { rows, gaps: batch.gaps };
  };
}
