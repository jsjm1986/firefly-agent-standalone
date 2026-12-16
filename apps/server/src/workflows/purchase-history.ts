import { tradeConflicts } from './procurement-audit.js';
import { z } from 'zod';
import type { CustomsMarket, PurchaseCycle, PurchaseHistory, PurchaseRecord, SupplyTrace } from '@firefly/shared';
import type { TradeOrder } from '../routes/trade-orders.js';
import type { ProcurementReader } from './procurement-evidence.js';

const day = 86400000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const norm = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const text = z.string().trim().min(2).max(350);
const publicLink = z
  .url({ protocol: /^https$/ })
  .max(1000)
  .refine((s) => {
    const url = URL.parse(s);
    return (
      !!url &&
      !url.port &&
      !url.username &&
      !url.password &&
      /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) &&
      !/\.(internal|local|localhost|invalid)$/i.test(url.hostname) &&
      !/token|password|signature|secret|credential|api[_-]?key/i.test(url.search)
    );
  });
const record = z.object({
  country: z.string().regex(/^[A-Z]{2}$/),
  kind: z.enum(['SHIPMENT', 'CONTRACT', 'AWARD']),
  ref: text,
  date: z.iso.date(),
  buyer: text,
  supplier: z.string().trim().max(350),
  product: z.string().trim().min(2).max(1200),
  url: publicLink,
  hsCode: z
    .string()
    .regex(/^\d{6,12}$/)
    .optional(),
  quantity: z.number().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  unit: z
    .string()
    .regex(/^[\p{L}][\p{L}\d ./·²³-]{0,29}$/u)
    .optional(),
  amount: z.number().finite().positive().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  scope: z.enum(['PRODUCT', 'CATEGORY']),
  origin: z.enum(['PUBLIC', 'DOCUMENT', 'LICENSED']),
});
export const purchaseSource = record
  .omit({ origin: true, scope: true })
  .extend({
    companyId: text,
    identityUrl: publicLink.optional(),
    sourceName: text.optional(),
  })
  .strict()
  .refine(
    (r) =>
      r.date <= iso(Date.now()) &&
      !!r.currency === (r.amount !== undefined) &&
      !!r.unit === (r.quantity !== undefined) &&
      (!r.sourceName || !!r.identityUrl) &&
      (!r.supplier || norm(r.supplier) !== norm(r.buyer)),
    '请核对交易日期、金额币种、企业别名依据和买卖方向',
  );
export type PurchaseSource = z.infer<typeof purchaseSource>;

// Never mix orders with shipment dates. Collapse same-day batches and do not extrapolate multiple missed periods.
/** Review dates are internal research reminders, never new RFQs or consent. */
export function contractWindows(rows: PurchaseRecord[], today: string) {
  return rows
    .flatMap((r) => {
      if (
        r.kind !== 'CONTRACT' ||
        r.origin === 'DOCUMENT' ||
        r.period ||
        r.scope !== 'PRODUCT' ||
        !r.supplier ||
        !r.contractEnd ||
        !z.iso.date().safeParse(r.contractEnd).success ||
        !z.iso.date().safeParse(r.date).success ||
        r.contractEnd <= r.date ||
        r.date > today ||
        r.contractEnd < today
      )
        return [];
      const end = r.contractEnd;
      const steps = [90, 30, 7].map((days) => ({ days, at: iso(Date.parse(end) - days * day) })).filter((s) => s.at >= r.date);
      const step = steps.findLast((s) => s.at <= today) ?? steps[0];
      if (!step) return [];
      return [{ row: r, end, ...step, due: step.at <= today }];
    })
    .sort((a, b) => a.end.localeCompare(b.end));
}

export function purchaseCycle(kind: PurchaseCycle['kind'], dates: string[], now = Date.now()): PurchaseCycle | undefined {
  const distinct = [
    ...new Set(dates.filter((d) => z.iso.date().safeParse(d).success && Date.parse(d) <= now && Date.parse(d) >= now - 5 * 366 * day)),
  ]
    .sort()
    .slice(-6);
  if (distinct.length < 3) return;
  const times = distinct.map(Date.parse);
  const gaps = times
    .slice(1)
    .map((t, i) => (t - times[i]!) / day)
    .sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  const intervalDays = Math.round((gaps[mid]! + gaps[Math.floor((gaps.length - 1) / 2)]!) / 2);
  if (intervalDays < 14 || intervalDays > 550 || gaps.some((n) => Math.abs(n - intervalDays) > intervalDays * 0.25)) return;
  const target = times.at(-1)! + intervalDays * day;
  const width = Math.ceil(intervalDays * 0.15);
  const earliest = iso(target - width * day),
    latest = iso(target + width * day);
  const reviewAt = iso(target - (width + Math.min(45, Math.ceil(intervalDays * 0.2))) * day);
  return {
    kind,
    dates: distinct,
    intervalDays,
    earliest,
    latest,
    reviewAt,
    state: iso(now) > latest ? 'EXPIRED' : iso(now) >= reviewAt ? 'REVIEW' : 'UPCOMING',
    why:
      distinct.length +
      ' 个独立' +
      (kind === 'CONTRACT' ? '签约' : '出运') +
      '日期，间隔中位数 ' +
      intervalDays +
      ' 天。仅用于安排内部复核。',
  };
}

// Interleaved lots, framework agreements and unrelated service lines must not
// produce a synthetic renewal date. Keep the two event types independent.
export function comparableCycle(rows: PurchaseRecord[], now: number) {
  const groups = new Map<string, { kind: PurchaseCycle['kind']; dates: Set<string> }>();
  for (const r of rows) {
    if (
      r.kind === 'AWARD' ||
      r.contractBasis ||
      r.laterDisclosure ||
      r.period ||
      r.origin === 'DOCUMENT' ||
      r.scope !== 'PRODUCT' ||
      !r.supplier ||
      !r.product
    )
      continue;
    const exact = (v: string) => v.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
    const id = JSON.stringify([r.country, r.buyerId, exact(r.buyer), r.kind, r.supplierId, exact(r.supplier), exact(r.product), r.hsCode]);
    const g = groups.get(id) ?? { kind: r.kind, dates: new Set<string>() };
    g.dates.add(r.date);
    groups.set(id, g);
  }
  return [...groups.values()]
    .flatMap((g) => {
      const cycle = purchaseCycle(g.kind, [...g.dates], now);
      return cycle && cycle.state !== 'EXPIRED' ? [cycle] : [];
    })
    .sort((a, b) => a.reviewAt.localeCompare(b.reviewAt))[0];
}

export function orderCycles(orders: TradeOrder[], now = Date.now()) {
  const groups = new Map<string, { customerId: string; product: string; dates: string[] }>();
  for (const order of orders) {
    if (!order.shipped) continue;
    const final = order.entries.find((e) => e.type === 'SHIPMENT' && e.final);
    if (!final || Date.parse(final.occurredOn) > now) continue;
    for (const line of order.goods) {
      const product = line.description.trim();
      if (!norm(product)) continue;
      const key = order.customerId + '|' + norm(product);
      const group = groups.get(key) ?? { customerId: order.customerId, product, dates: [] };
      group.dates.push(final.occurredOn);
      groups.set(key, group);
    }
  }
  return [...groups.values()].flatMap(({ customerId, product, dates }) => {
    const cycle = purchaseCycle('SHIPMENT', dates, now);
    return cycle ? [{ customerId, product, cycle }] : [];
  });
}

export function historyOf(rows: PurchaseRecord[], buyer: string, country: string, gaps: string[], now = Date.now()): PurchaseHistory {
  const eligible: PurchaseRecord[] = [];
  const unique = new Map<string, PurchaseRecord>(),
    conflicts = new Set<string>();
  for (const row of rows) {
    const monthly =
      row.period === 'MONTH' &&
      row.kind === 'SHIPMENT' &&
      row.origin === 'PUBLIC' &&
      row.scope === 'CATEGORY' &&
      /^\d{4}-\d{2}$/.test(row.date) &&
      row.date < iso(now).slice(0, 7);
    const annual =
      row.period === 'YEAR' &&
      row.kind === 'SHIPMENT' &&
      row.origin === 'PUBLIC' &&
      row.scope === 'CATEGORY' &&
      row.country === 'CA' &&
      /^20\d\d$/.test(row.date) &&
      row.date < iso(now).slice(0, 4) &&
      !row.supplier &&
      !row.supplierId &&
      row.amount === undefined &&
      !row.currency &&
      /^\d{6}$/.test(row.hsCode ?? '') &&
      row.url === 'https://ised-isde.canada.ca/app/ixb/cid-bdic/productReport.html?hsCode=' + row.hsCode;
    if (
      (row.period && !monthly && !annual) ||
      !record.safeParse(annual ? { ...row, date: row.date + '-01-01' } : monthly ? { ...row, date: row.date + '-01' } : row).success ||
      row.country !== country ||
      !norm(row.buyer) ||
      norm(row.buyer) !== norm(buyer) ||
      norm(row.supplier) === norm(buyer) ||
      row.date > iso(now) ||
      !!row.unit !== (row.quantity !== undefined) ||
      (!!row.period && row.quantity !== undefined) ||
      !!row.currency !== (row.amount !== undefined)
    )
      continue;
    eligible.push(row);
  }
  const rejected = tradeConflicts(eligible);
  if (rejected.size) gaps = [...gaps, '同一单据存在冲突，已排除'];
  for (const row of eligible) {
    if (rejected.has(row)) continue;
    const id = [row.kind, row.origin, norm(row.ref), norm(row.supplier), norm(row.product)].join('|');
    const prior = unique.get(id);
    if (
      prior &&
      (prior.date !== row.date ||
        prior.contractEnd !== row.contractEnd ||
        prior.quantity !== row.quantity ||
        prior.unit !== row.unit ||
        prior.amount !== row.amount ||
        prior.currency !== row.currency)
    )
      conflicts.add(id);
    else unique.set(id, row);
  }
  for (const conflict of conflicts) unique.delete(conflict);
  // Do not let high-frequency monthly directory rows displace contracts or truncate a trader's published year.
  const sorted = [...unique.values()].sort((a, b) => b.date.localeCompare(a.date));
  let monthly = 0,
    orderLines = 0,
    other = 0;
  const clean = sorted.filter((r) => (r.period === 'MONTH' ? ++monthly <= 120 : r.orderLine ? ++orderLines <= 120 : ++other <= 40));
  if (clean.length < sorted.length) gaps = [...gaps, '仅保留最近 120 条月度名录、120 条采购单行及 40 条其他记录，历史覆盖可能不完整'];
  return {
    rows: clean,
    checkedAt: new Date(now).toISOString(),
    cycle: comparableCycle(clean, now),
    gaps: [...new Set([...gaps, ...(conflicts.size ? ['同一单据存在冲突，已排除'] : [])])],
  };
}

// A rolling publication feed stops returning earlier purchases after a few days.
// Retain dated evidence for cadence only. Revisions replace the original reference.
function keepHistory(old: PurchaseHistory | undefined, latest: PurchaseRecord[]) {
  const seen = new Set(latest.map((r) => r.ref));
  return (
    old?.rows.filter(
      (r) => r.origin === 'PUBLIC' && r.kind !== 'AWARD' && !seen.has(r.ref) && Date.now() - Date.parse(r.date) <= 5 * 366 * day,
    ) ?? []
  );
}

type Readers = Pick<ProcurementReader, 'inspectBuyerTransactions' | 'inspectCustomsMarket'>;
export async function customsSnapshot(
  reader: Readers | undefined,
  countries: string[],
  hsCode: string,
  prior: CustomsMarket[],
  round: number,
) {
  if (!reader?.inspectCustomsMarket || !/^\d{6}$/.test(hsCode)) return [];
  const selected = Array.from({ length: Math.min(4, countries.length) }, (_, i) => countries[(round * 4 + i) % countries.length]!);
  return Promise.all(
    countries.map(async (country) => {
      const old = prior.find((c) => c.country === country && c.hsCode === hsCode);
      const fallback = (reason: string) => ({
        country,
        hsCode,
        checkedAt: old?.checkedAt ?? new Date().toISOString(),
        series: old?.series ?? [],
        gaps: [reason + (old?.series.length ? '，保留上次结果' : '')],
      });
      if (!selected.includes(country)) return fallback('本轮未轮到该市场');
      if (old?.series.length && Date.now() - Date.parse(old.checkedAt) < 86400000 && Date.parse(old.checkedAt) <= Date.now()) return old;
      try {
        const data = await reader.inspectCustomsMarket!({ country, hsCode, signal: AbortSignal.timeout(18000) });
        if (data.country !== country || data.hsCode !== hsCode || (!data.series.length && old?.series.length))
          return fallback('进口数据本轮未复现');
        return data;
      } catch {
        return fallback('进口统计接口暂不可用');
      }
    }),
  );
}

export async function traceTransactions(
  traces: SupplyTrace[],
  reader: Readers | undefined,
  keywords: Record<string, string>,
  references: PurchaseSource[],
  round: number,
  registrations: Map<string, string>,
  prior: SupplyTrace[],
) {
  const live = traces.filter((t) => !t.stale);
  const cache = new Map<string, Promise<{ rows: PurchaseRecord[]; gaps: string[] }>>();
  const inspect = async (t: SupplyTrace, company: string, companyId?: string) => {
    if (!reader?.inspectBuyerTransactions) return { rows: [], gaps: [] };
    // Backfill a separate publication window following a real award on each monitor round.
    const today = iso(Date.now());
    const dates = [
      ...new Set(
        t.candidates.flatMap((c) =>
          c.evidence
            .filter(
              (e) =>
                e.origin === 'PUBLIC' &&
                e.role === 'WINNER' &&
                norm(e.buyer) === norm(company) &&
                z.iso.date().safeParse(e.date).success &&
                e.date <= iso(Date.now() - 14 * day),
            )
            .map((e) => e.date),
        ),
      ),
    ]
      .sort()
      .reverse();
    const turn = Math.max(0, Math.floor(round) - 1);
    const anchor = dates[turn % dates.length];
    const end = anchor ? iso(Date.parse(anchor) + (13 + 14 * (Math.floor(turn / dates.length) % 6)) * day) : undefined;
    const historyEnd = end && end < today ? (end > iso(Date.now() - 14 * day) ? iso(Date.now() - 14 * day) : end) : undefined;
    const key = [t.country, t.product, norm(company), companyId].join('|');
    if (!cache.has(key))
      cache.set(
        key,
        reader
          .inspectBuyerTransactions({
            country: t.country,
            product: t.product,
            company,
            companyId,
            keyword: keywords[t.country] ?? '',
            ...(historyEnd && t.country === 'BR' ? { historyEnd } : {}),
            signal: AbortSignal.timeout(20000),
          })
          .catch(() => ({ rows: [], gaps: ['采购交易来源暂不可用'] })),
      );
    return cache.get(key)!;
  };
  const candidates = live.flatMap((t) =>
    t.candidates.filter((c) => c.priority !== 'HOLD' && (c.country ?? t.country) === t.country).map((c) => ({ c, t })),
  );
  const selected = new Set(
    Array.from({ length: Math.min(4, candidates.length) }, (_, i) => candidates[(round * 4 + i) % candidates.length]!.c),
  );
  await Promise.all([
    ...live.map(async (t) => {
      const result = await inspect(t, t.buyer, registrations.get(t.country + '|' + t.buyer));
      const awards = t.candidates.flatMap((c) =>
        c.evidence
          .filter((e) => e.role === 'WINNER' && norm(e.buyer) === norm(t.buyer))
          .map((e) => ({
            kind: 'AWARD' as const,
            origin: e.origin === 'PUBLIC' ? ('PUBLIC' as const) : ('DOCUMENT' as const),
            date: e.date,
            buyer: t.buyer,
            supplier: e.company,
            ref: e.noticeId,
            scope: e.match,
            product: e.title,
            url: e.url,
            country: t.country,
          })),
      );
      const old = prior.find(
        (s) => s.reportId === t.reportId && s.country === t.country && s.product === t.product && s.buyer === t.buyer,
      )?.buyerPurchases;
      t.buyerPurchases = historyOf([...result.rows, ...awards, ...keepHistory(old, result.rows)], t.buyer, t.country, result.gaps);
    }),
    ...candidates.map(async ({ t, c }) => {
      const result = selected.has(c) ? await inspect(t, c.company, c.companyId) : { rows: [], gaps: ['本轮未轮到该企业的合同查询'] };
      const docs = references
        .filter((r) => r.country === t.country && r.companyId === c.companyId && norm(r.buyer) === norm(c.company))
        .map((r) => ({ ...r, scope: 'CATEGORY' as const, origin: 'DOCUMENT' as const }));
      const upstream = t.candidates.flatMap((other) =>
        other.evidence
          .filter((e) => e.role === 'WINNER' && e.origin === 'PUBLIC' && e.path === 'UPSTREAM' && norm(e.buyer) === norm(c.company))
          .map((e) => ({
            kind: 'AWARD' as const,
            origin: 'PUBLIC' as const,
            date: e.date,
            buyer: e.buyer,
            supplier: e.company,
            ref: e.noticeId,
            scope: e.match,
            product: e.title,
            url: e.url,
            country: t.country,
          })),
      );
      const old = prior
        .find((s) => !s.stale && s.reportId === t.reportId && s.country === t.country && s.product === t.product && s.buyer === t.buyer)
        ?.candidates.find((other) => other.company === c.company && other.companyId === c.companyId)?.purchases;
      const retained = keepHistory(old, result.rows);
      c.purchases = historyOf([...result.rows, ...docs, ...upstream, ...retained], c.company, t.country, result.gaps);
      if (retained.length && old) {
        if (!result.rows.length) c.purchases.checkedAt = old.checkedAt;
        c.purchases.gaps.push('包含往期已核实的交易，历史记录不证明仍在采');
      }
    }),
  ]);
}
