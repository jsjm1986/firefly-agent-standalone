import { createHash } from 'node:crypto';
import { z } from 'zod';
import { publicSubpage, type SafeWebsiteSourceFetcher } from '@firefly/domain';
import type { ProcurementWatch, SupplyTrace, SupplyCandidate, SupplierResearch, SupplierTrail, PublicBill } from '@firefly/shared';
import { researchStaff } from './procurement-directory.js';

const label = z
  .string()
  .trim()
  .min(3)
  .max(190)
  .regex(/^[^<>@\r\n]+$/);
const manifest = z
  .string()
  .max(260)
  .regex(/^https:\/\/www\.importinfo\.com\/[a-z0-9]+(?:-[a-z0-9]+)*$/);
const directory = z
  .url({ protocol: /^https$/ })
  .max(540)
  .refine((raw) => {
    const url = URL.parse(raw);
    return (
      !!url &&
      !!publicSubpage(raw, url) &&
      !url.hash &&
      /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) &&
      !/\.(invalid|internal|local|test|example|localhost)$/i.test(url.hostname) &&
      /staff|team|about|management|procurement|purchasing|directory|leadership|people|contact|团队/iu.test(url.pathname)
    );
  });
export const upstreamSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('US_TRADE'), country: z.literal('US'), supplier: label, subject: label, url: manifest }).strict(),
  z.object({ kind: z.literal('US_MANIFEST'), country: z.literal('US'), supplier: label, subject: label, url: manifest }).strict(),
  z
    .object({ kind: z.literal('DIRECTORY'), country: z.string().regex(/^[A-Z]{2}$/), supplier: label, subject: label, url: directory })
    .strict(),
]);
type Source = z.infer<typeof upstreamSource>;
type Reader = Pick<SafeWebsiteSourceFetcher, 'fetch'>;
type Page = Awaited<ReturnType<Reader['fetch']>>;
const key = (value: string) => value.normalize('NFKC').toUpperCase().replace(/\s+/gu, ' ').trim();
const day = 86400000;
const fresh = (value: string, now: number) => Date.parse(value) <= now && Date.parse(value) >= now - 7 * day;
const identifier = /^[A-Z0-9]{6,32}$/;
const header =
  'Run Date Master BOL House BOL Voyage # Bill Type Carrier Code IMO # Vessel Name Arrival Date US Port Foreign Port Place of Receipt Quantity Weight Type of Service Shipper Consignee Notify Party Commodity';

// Blank cells are significant. Never scan free text for nearby companies, addresses or product names.
export function readBills(page: Pick<Page, 'canonicalUrl' | 'title' | 'text' | 'warnings'>, source: Source, now = Date.now()) {
  if (
    source.kind === 'DIRECTORY' ||
    !manifest.safeParse(source.url).success ||
    page.canonicalUrl !== source.url ||
    page.warnings?.length ||
    key(page.title) !== key((source.kind === 'US_TRADE' ? source.supplier : source.subject) + ' | U.S. Import Activity')
  )
    return [];
  const [table, sample] = page.text.replace(/\r/g, '').split('Sample Bill of Lading');
  const text = table?.slice(table.indexOf('Run Date')) ?? '';
  const heading = text.replace(/\s+/g, ' ');
  const compact = heading.startsWith(header.replace(' Place of Receipt', ''));
  if (!compact && !heading.startsWith(header)) return [];
  const bills = new Map<string, PublicBill | null>();
  const add = (master = '', house = '', arrival = '', shipper = '', consignee = '', commodity = '', run = '') => {
    if (!identifier.test(master) || (house && !identifier.test(house))) return;
    const id = master + '/' + house;
    if (
      !z.iso.date().safeParse(arrival).success ||
      !z.iso.date().safeParse(run).success ||
      arrival > run ||
      Date.parse(run) > now ||
      Date.parse(arrival) < now - 730 * day ||
      key(consignee) !== key(source.subject) ||
      (source.kind === 'US_TRADE' && key(source.supplier) !== key(consignee) && key(source.supplier) !== key(shipper)) ||
      /^(?:to order|order of|same as|unknown|not available|[\W_]+$)/iu.test(consignee) ||
      commodity.length < 3 ||
      /@|https?:|[<>]|\b(?:email|telephone|phone|fax)\b/i.test(commodity)
    ) {
      bills.set(id, null);
      return;
    }
    const bill: PublicBill = {
      master,
      house: house || undefined,
      arrival,
      commodity: commodity.slice(0, 200),
      shipper: label.safeParse(shipper).success && key(shipper) !== key(consignee) ? shipper : undefined,
    };
    const prior = bills.get(id);
    bills.set(id, prior === undefined || JSON.stringify(prior) === JSON.stringify(bill) ? bill : null);
  };
  for (const line of text.split('\n\n')) {
    const v = line.split('\n').map((s) => s.trim());
    if (compact && v.length === 18) v.splice(11, 0, '');
    else if (compact) continue;
    if (
      v.length !== 19 ||
      !v[9] ||
      !v[10] ||
      !['House Bill', 'In-bond Automated', 'Regular Bill', 'Master Bill'].includes(v[4]!) ||
      (v[4] === 'House Bill' && !v[2])
    )
      continue;
    add(v[1], v[2], v[8], v[15], v[16], v[18], v[0]);
  }
  if (sample) {
    const parts = sample
      .split('#1 --')[0]!
      .split('\n\n')
      .map((t) =>
        t
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      );
    const field = (k: string) => {
      const matches = parts.filter((p) => p[0] === k);
      return matches.length === 1 && matches[0]?.length === 2 ? matches[0][1] : '';
    };
    const consignee = sample.split('Consignee Name');
    if (
      field('Record Status') === 'New Record' &&
      field('Bill Type') === 'House Bill' &&
      field('House BOL #') &&
      consignee.length === 2 &&
      /Country Code\s+US\b/.test(consignee[1]!.split('#1 --')[0]!) &&
      field('Port of Unlading')
    )
      add(
        field('Master BOL #'),
        field('House BOL #'),
        field('Actual Arrival Date'),
        field('Shipper Name'),
        field('Consignee Name'),
        field('Commodity Description'),
        field('Run Date'),
      );
  }
  return [...bills.values()]
    .filter((b): b is PublicBill => !!b)
    .sort((a, b) => b.arrival.localeCompare(a.arrival))
    .slice(0, 12);
}

export function projectSuppliers(
  t: SupplyTrace,
  c: SupplyCandidate,
  now: number,
  allowed: (name: string, domain?: string) => boolean,
  allowEmail: (email: string, subject: string, source: string) => boolean,
) {
  delete c.upstream;
  const research = c.supplierResearch ?? [];
  delete c.supplierResearch;
  if (t.basis !== 'HISTORY' || t.stale || c.priority === 'HOLD' || !fresh(t.checkedAt, now)) return;
  const groups = new Map<string, { trail: SupplierTrail; orders: Set<string>; refs: Set<string> }>();
  for (const r of c.purchases?.rows ?? []) {
    if (
      !r.supplier ||
      key(r.supplier) === key(c.company) ||
      !allowed(r.supplier) ||
      !label.safeParse(r.supplier).success ||
      r.country !== t.country ||
      key(r.buyer) !== key(c.company) ||
      r.buyerId !== c.companyId ||
      !r.buyerId ||
      r.period ||
      r.contractBasis ||
      r.laterDisclosure ||
      r.kind !== 'CONTRACT' ||
      r.origin !== 'PUBLIC' ||
      !r.orderLine ||
      !r.ref ||
      !r.orderLine.number ||
      !fresh(r.lastObserved ?? t.checkedAt, now) ||
      !z.iso.date().safeParse(r.date).success ||
      Date.parse(r.date) > now ||
      Date.parse(r.date) < now - 1096 * day ||
      !/^https:\/\//.test(r.url)
    )
      continue;
    const name = key(r.supplier);
    const group = groups.get(name) ?? {
      orders: new Set<string>(),
      refs: new Set<string>(),
      trail: { supplier: r.supplier, orders: 0, lines: 0, lastDate: '', example: { ref: '', product: '', url: '' }, research: [] },
    };
    if (group.refs.has(r.ref)) continue;
    group.refs.add(r.ref);
    group.orders.add(JSON.stringify([r.orderLine.unitCode, r.orderLine.number]));
    const trail = group.trail;
    trail.orders = group.orders.size;
    trail.lines = group.refs.size;
    if (trail.lastDate < r.date) {
      trail.lastDate = r.date;
      trail.example = { ref: r.ref, url: r.url, product: r.product };
    }
    groups.set(name, group);
  }
  for (const s of research) {
    const group = groups.get(key(s.supplier));
    if (!group || !fresh(s.checkedAt, now) || !allowed(s.subject, s.staff ? s.source : undefined) || key(s.subject) === key(c.company))
      continue;
    const match = key(s.subject) === key(group.trail.supplier) ? 'NAME_ONLY' : 'UNCONFIRMED';
    if (s.bills?.length && manifest.safeParse(s.source).success && t.country === 'US')
      group.trail.research.push({ ...s, match, staff: undefined });
    else if (s.staff?.length && directory.safeParse(s.source).success)
      group.trail.research.push({
        ...s,
        match,
        bills: undefined,
        staff: s.staff
          .filter((r) => r.source === s.source && fresh(r.checkedAt, now))
          .map((r) => {
            const { receiptAt: _, ...card } = r;
            if (
              !r.email ||
              (match === 'NAME_ONLY' &&
                r.mx === 'FOUND' &&
                r.method &&
                !['INVALID', 'RISKY'].includes(r.verification?.status ?? '') &&
                allowEmail(r.email, s.subject, s.source))
            )
              return card;
            return { name: r.name, role: r.role, checkedAt: r.checkedAt, source: r.source };
          }),
      });
  }
  if (groups.size)
    c.upstream = [...groups.values()]
      .map((g) => g.trail)
      .sort((a, b) => b.research.length - a.research.length || b.orders - a.orders || b.lastDate.localeCompare(a.lastDate));
}

export function tradeMatches(bills: PublicBill[], keyword: string) {
  const term = keyword.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9 &-]{2,64}$/.test(term) || !/[a-z]/.test(term)) return [];
  const stem = term.replace(/([a-z]{3,})s$/, (word) => (/(ss|us|is)$/i.test(word) ? word : word.slice(0, -1)));
  const item = new RegExp('(?:^|[^a-z0-9])' + stem.replace(/ +/g, '[ -]+') + 's?(?:$|[^a-z0-9])', 'i');
  // The head noun matters. "pump parts" is evidence for parts only, whereas
  // "pumps and spare parts" remains an ambiguous mixed consignment.
  const accessory = new RegExp(
    item.source.replace('(?:$|[^a-z0-9])', '') +
      '[ -]+(?:accessor(?:y|ies)|parts?|spares?|packaging|catalogues?|manuals?|samples?)(?:$|[^a-z0-9])',
    'i',
  );
  return bills.filter(
    (b) =>
      item.test(b.commodity) &&
      !accessory.test(b.commodity) &&
      !/\b(?:empty containers?|samples? only|not for sale|no commercial value|returned goods)\b/i.test(b.commodity),
  );
}
export function filterTrade(t: SupplyTrace, now: number, allowed: (name: string) => boolean) {
  delete t.importReviews;
  if (!t.importLeads) return;
  const seen = new Map<string, string>();
  for (const a of t.importLeads)
    for (const b of a.bills) {
      const id = b.master + '/' + (b.house ?? '');
      const signature = JSON.stringify([key(a.subject), b.arrival, b.shipper, b.commodity]);
      seen.set(id, seen.has(id) && seen.get(id) !== signature ? 'conflict' : signature);
    }
  const clean: NonNullable<SupplyTrace['importLeads']> = [];
  if (t.basis === 'HISTORY' && !t.stale && t.country === 'US' && fresh(t.checkedAt, now))
    for (const a of t.importLeads) {
      if (!allowed(a.subject) || !allowed(a.supplier) || !fresh(a.checkedAt, now) || !manifest.safeParse(a.source).success) continue;
      const bills = a.bills.filter((b) => {
        const id = b.master + '/' + (b.house ?? '');
        const when = Date.parse(b.observedAt ?? a.checkedAt);
        if (!(when <= now && when >= now - 180 * day && Date.parse(b.arrival) <= when && Date.parse(b.arrival) >= now - 730 * day))
          return false;
        if (!seen.has(id) || seen.get(id) === 'conflict' || (b.shipper && !allowed(b.shipper))) return false;
        seen.delete(id);
        return true;
      });
      if (bills.length)
        clean.push({
          supplier: a.supplier,
          subject: a.subject,
          source: a.source,
          checkedAt: a.checkedAt,
          retained: a.retained,
          keyword: a.keyword,
          bills,
        });
    }
  if (clean.length) t.importLeads = clean;
  else delete t.importLeads;
}

// Count a bill once per report, including when two downstream buyers have the same supplier.
// Only alert on a later observation, never imply that the date of discovery is the purchase date.
export function upstreamChanges(traces: SupplyTrace[], seen: Set<string>): ProcurementWatch['changes'] {
  const changes: ProcurementWatch['changes'] = [];
  for (const t of traces) {
    if (t.stale || t.basis !== 'HISTORY') continue;
    for (const a of t.importReviews ?? []) {
      if (
        !a.sellerReady ||
        a.previous === a.shipments ||
        a.route !== 'RESEARCH' ||
        !a.reviewAt ||
        a.reviewAt > t.checkedAt.slice(0, 10) ||
        !a.lanes.some((l) => l.reviewAt === a.reviewAt)
      )
        continue;
      const origin = t.importLeads?.find((b) => b.subject === a.subject);
      if (!origin) continue;
      const id =
        'receipt:' +
        createHash('sha256')
          .update(JSON.stringify([t.reportId, t.country, a.subject, a.reviewAt]))
          .digest('hex');
      if (!seen.has(id))
        changes.push({
          country: t.country,
          date: a.reviewAt,
          title: '到港记录进入复核期',
          kind: 'SUPPLY',
          url: origin.source,
          note: '先核实分批履约、库存与备选资格，未确认复购。',
        });
      seen.add(id);
    }
    const sources = [...(t.importLeads ?? []), ...t.candidates.flatMap((c) => c.upstream?.flatMap((g) => g.research) ?? [])];
    for (const a of sources) {
      if ('retained' in a && a.retained) continue;
      let added = 0;
      for (const b of a.bills ?? []) {
        const id =
          'bol:' +
          createHash('sha256')
            .update(JSON.stringify([t.reportId, t.country, key(a.subject), b.master, b.house]))
            .digest('hex');
        if (!seen.has(id) && (!b.observedAt || b.observedAt === a.checkedAt)) added++;
        seen.delete(id);
        seen.add(id);
      }
      if (added)
        changes.push({
          country: t.country,
          date: t.checkedAt.slice(0, 10),
          title: '发现公开收货记录',
          kind: 'SUPPLY',
          url: a.source,
          note: '新见 ' + added + ' 条公开海运样本，请核实收货主体和规格。未确认在采。',
        });
    }
  }
  return changes;
}
export async function inspectUpstream(
  raw: SupplyTrace[],
  visible: SupplyTrace[],
  sources: Source[],
  reader?: Reader,
  keywords: Record<string, string> = {},
  previous: SupplyTrace[] = [],
) {
  for (const t of raw) delete t.importLeads;
  for (const t of raw) for (const c of t.candidates) delete c.supplierResearch;
  const gaps: string[] = [];
  if (!sources.length) return gaps;
  if (!reader) return ['本轮未配置上游公开页面读取服务'];
  const signal = AbortSignal.timeout(12500);
  const cache = new Map<string, Promise<Omit<SupplierResearch, 'supplier'> | undefined>>();
  const pages = new Map<string, Promise<Page>>();
  async function read(s: Source): Promise<Omit<SupplierResearch, 'supplier'> | undefined> {
    if (!pages.has(s.url)) pages.set(s.url, reader!.fetch(s.url, signal));
    const page = await pages.get(s.url)!;
    if (page.canonicalUrl !== s.url || page.warnings?.length) return;
    const data = { subject: s.subject, source: s.url, checkedAt: new Date().toISOString() };
    if (s.kind !== 'DIRECTORY') {
      const parsed = readBills(page, s);
      const bills = s.kind === 'US_TRADE' ? tradeMatches(parsed, keywords[s.country] ?? '') : parsed;
      if (bills.length) return { ...data, bills };
    } else {
      const names = key(page.title + '\n' + page.text).replace(/[^\p{L}\p{N}]+/gu, ' ');
      const legal = key(s.subject)
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
      if (!legal || !(' ' + names + ' ').includes(' ' + legal + ' ')) return;
      const candidate = { company: s.subject, country: s.country, website: s.url, identityChecked: true } as SupplyCandidate;
      await researchStaff(candidate, {
        fetch: async (...args) => {
          const current = await reader!.fetch(...args);
          const body = key(current.title + '\n' + current.text).replace(/[^\p{L}\p{N}]+/gu, ' ');
          if (!(' ' + body + ' ').includes(' ' + legal + ' ')) throw Error('subject');
          return current;
        },
      });
      if (candidate.researchStaff?.length) return { ...data, staff: candidate.researchStaff };
    }
  }
  await Promise.all(
    sources.slice(0, 8).map(async (s) => {
      if (s.kind === 'US_TRADE') {
        const trace = raw.find((t) => t.country === s.country && t.basis === 'HISTORY' && !t.stale);
        if (!trace) return;
        const result = await read(s).catch(() => undefined);
        const keyword = keywords[s.country] ?? '';
        const prior = previous
          .find(
            (t) =>
              !t.stale && t.basis === 'HISTORY' && t.product === trace.product && t.country === s.country && t.reportId === trace.reportId,
          )
          ?.importLeads?.find((a) => a.source === s.url && a.subject === s.subject && a.supplier === s.supplier && a.keyword === keyword);
        if (!result?.bills?.length) {
          const current = await pages.get(s.url)?.catch(() => undefined);
          const old =
            prior && fresh(prior.checkedAt, Date.now())
              ? tradeMatches(prior.bills, keyword).filter((b) => !current?.text.includes(b.master))
              : [];
          if (prior && old.length) (trace.importLeads ??= []).push({ ...prior, bills: old, retained: true });
          gaps.push(
            s.subject +
              (old.length
                ? ' · 本轮没有重现品类记录，仅保留七天内的历史页，未更新核验时间'
                : ' · 未能交叉核对进口品名及收货方，无法判断是否采购'),
          );
          return;
        }
        const bills = result.bills.map((b) => ({ ...b, observedAt: result.checkedAt }));
        // Preserve the original observation date when a sample scrolls off a live page.
        // Never renew a missing page, a different query, or a corrected bill.
        if (prior) {
          const page = await pages.get(s.url)!;
          const time = Date.parse(result.checkedAt);
          for (const b of tradeMatches(prior.bills, keyword)) {
            const stamp = Date.parse(b.observedAt ?? prior.checkedAt);
            if (
              stamp > time ||
              !(stamp >= time - 180 * day) ||
              !(Date.parse(b.arrival) >= time - 730 * day) ||
              page.text.includes(b.master)
            )
              continue;
            bills.push({ ...b, observedAt: b.observedAt ?? prior.checkedAt });
          }
        }
        (trace.importLeads ??= []).push({
          ...result,
          keyword,
          bills: bills.sort((a, b) => b.arrival.localeCompare(a.arrival)).slice(0, 48),
          supplier: s.supplier,
        });
        return;
      }
      const targets: SupplyCandidate[] = [];
      for (const t of visible)
        if (t.country === s.country && !t.stale)
          for (const c of t.candidates) {
            if (!c.upstream?.some((g) => key(g.supplier) === key(s.supplier))) continue;
            const target = raw
              .find((o) => o.reportId === t.reportId && o.country === t.country && o.product === t.product && o.basis === 'HISTORY')
              ?.candidates.find((o) => o.companyId === c.companyId && o.company === c.company);
            if (target) targets.push(target);
          }
      if (!targets.length) {
        gaps.push('未匹配本轮可查供货原名，已跳过上游页面');
        return;
      }
      const id = JSON.stringify([s.kind, s.subject, s.url]);
      if (!cache.has(id))
        cache.set(
          id,
          read(s).catch(() => undefined),
        );
      const result = await cache.get(id);
      if (!result) {
        gaps.push(
          s.supplier +
            ' · ' +
            (s.kind === 'US_MANIFEST' ? '未读到可核对的收货提单' : '未读到稳定的同主体采购岗位') +
            '，不能据此判断无采购',
        );
        return;
      }
      for (const c of targets) (c.supplierResearch ??= []).push({ ...result, supplier: s.supplier });
    }),
  );
  return [...new Set(gaps)];
}
