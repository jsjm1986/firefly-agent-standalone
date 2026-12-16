import { inspectSourcing } from '@firefly/domain';
import { it, expect } from 'vitest';
import { buyerStage, supplySummary, type PublicBill, type SupplyCandidate, type SupplyTrace, type PurchaseRecord } from '@firefly/shared';
import { assessBuyer, assessImports } from '../src/workflows/buyer-assessment.js';
import { comparableCycle } from '../src/workflows/purchase-history.js';
import { inspectUpstream, tradeMatches, upstreamChanges, upstreamSource } from '../src/workflows/upstream.js';

const now = Date.now(),
  at = new Date(now).toISOString();
const ago = (days: number) => new Date(now - 86400000 * days).toISOString().slice(0, 10);
const firm = 'Example Services Ltd',
  site = 'https://office.example.org/',
  source = 'https://www.importinfo.com/example-services-ltd';
const subject = (): SupplyCandidate => ({
  company: firm,
  identityChecked: true,
  website: site,
  siteCheckedAt: at,
  priority: 'CHECK',
  findings: [],
  evidence: [],
  reason: '',
  next: '',
});
const dates = [115, 85, 55, 25].map(ago);
const records = dates.map((arrival, i) => ({
  arrival,
  shipper: 'Green Industries',
  commodity: 'glass panels',
  master: 'SHIP000' + i,
  observedAt: at,
}));
const make = (bills: PublicBill[] = records): SupplyTrace => ({
  basis: 'HISTORY',
  reportId: 'R',
  country: 'US',
  product: 'Glass Panels',
  buyer: '',
  candidates: [subject()],
  demands: [],
  checkedAt: at,
  gaps: [],
  sources: [],
  importLeads: [{ subject: firm, supplier: firm, checkedAt: at, source, bills, keyword: 'glass panels' }],
});
it('does not pool unrelated suppliers, product variants, amendments or documents into a service renewal', () => {
  const rows = dates.map(
    (date, i): PurchaseRecord => ({
      origin: 'PUBLIC',
      kind: 'CONTRACT',
      scope: 'PRODUCT',
      product: 'Cloud backup',
      ref: 'PO' + i,
      date,
      buyer: firm,
      country: 'IE',
      supplier: 'Cloud Co',
      url: site,
    }),
  );
  expect(comparableCycle(rows, now)?.intervalDays).toBe(30);
  for (const patch of [
    { supplier: 'Other Co' },
    { kind: 'SHIPMENT' as const },
    { product: 'Cloud migration' },
    { origin: 'DOCUMENT' as const },
    { laterDisclosure: { filed: ago(1), url: site } },
  ])
    expect(
      comparableCycle(
        rows.map((r, i) => (i % 2 ? { ...r, ...patch } : r)),
        now,
      ),
    ).toBeUndefined();
});
it('distinguishes components and returns from product imports without hardcoding an industry', () => {
  for (const item of [
    'glass panels accessory',
    'glass panel parts',
    'GLASS PANELS SAMPLES',
    'glass panels no commercial value',
    'returned goods glass panels',
  ]) {
    expect(tradeMatches([{ ...records[0]!, commodity: item }], 'glass panels')).toHaveLength(0);
  }
  expect(tradeMatches([{ ...records[0]!, commodity: 'GLASS PANEL PARTS' }], 'glass panel parts')).toHaveLength(1);
});
it('uses repeated same-day bills as one arrival day and displays gaps without predicting an order', () => {
  const t = make([records[0]!, { ...records[0]!, master: 'OTHER12' }, records[1]!]);
  assessImports(t, true, now);
  expect(t.importReviews?.[0]).toMatchObject({ shipments: 3, dates: dates.slice(0, 2), route: 'RESEARCH', lanes: [{ gapDays: 30 }] });
  expect(t.importReviews?.[0]?.reviewAt).toBeUndefined();
  expect(t.candidates[0]?.opportunity).toBeUndefined();
});
it('schedules a single internal check only after stable comparable arrivals and never after expiry', () => {
  const t = make();
  assessImports(t, true, now);
  expect(t.importReviews![0]!.lanes[0]?.intervalDays).toBe(30);
  const seen = new Set<string>();
  const changes = upstreamChanges([t], seen);
  expect(changes.some((s) => s.title.includes('复核期'))).toBe(true);
  expect(upstreamChanges([t], seen)).toEqual([]);
  assessImports(t, true, now + 60 * 86400000);
  expect(t.importReviews![0]!.reviewAt).toBeUndefined();
});
it('rejects forwarding agents, mixed cargo, split bills and unstable dates for cadence', () => {
  for (const patch of [
    { shipper: 'Blue Logistics' },
    { commodity: 'panels and fittings' },
    { master: records[0]!.master },
    { arrival: ago(3) },
  ]) {
    const t = make(records.map((b, i) => (i === 3 ? { ...b, ...patch } : b)));
    assessImports(t, true, now);
    expect(t.importReviews![0]!.reviewAt).toBeUndefined();
  }
});
it('preserves the original timestamp after an outage, rejects a different report and does not alert on an old sample', async () => {
  const src = upstreamSource.parse({ subject: firm, supplier: firm, url: source, kind: 'US_TRADE', country: 'US' });
  const t = make(),
    prev = make(),
    reader = {
      fetch: async () => {
        throw Error('offline');
      },
    };
  await inspectUpstream([t], [], [src], reader, { US: 'glass panels' }, [prev]);
  assessImports(t, true, now);
  expect(t.importLeads![0]).toMatchObject({ checkedAt: at, retained: true });
  expect(t.importReviews![0]).toMatchObject({ previous: 4 });
  expect(t.importReviews![0]!.reviewAt).toBeUndefined();
  expect(upstreamChanges([t], new Set())).toEqual([]);
  for (const p of [
    { ...prev, reportId: 'Other' },
    { ...prev, product: 'Other' },
    { ...prev, importLeads: [{ ...prev.importLeads![0]!, checkedAt: ago(9) }] },
  ]) {
    await inspectUpstream([t], [], [src], reader, { US: 'glass panels' }, [p]);
    expect(t.importLeads).toBeUndefined();
  }
});
it('a verified registration route or technical email is insufficient for a purchase or a reply', () => {
  const c = subject();
  c.sourcing = {
    signals: [{ kind: 'SUPPLIER_ENTRY', checkedAt: at, origin: 'WEBSITE', scope: 'COMPANY', url: site, excerpt: 'New suppliers' }],
    gaps: [],
    checked: [site],
  };
  c.decisionChain = {
    staff: [
      {
        name: 'Jane Doe',
        source: site,
        checkedAt: at,
        role: 'Category Buyer',
        email: 'jane.doe@office.example.org',
        verification: { provider: 'Hunter', status: 'VALID', checkedAt: at },
      },
    ],
    relationships: [],
    activity: [],
    routes: [],
    liaisons: [],
    questions: [],
  };
  expect(assessBuyer(firm, c, true, now)).toMatchObject({
    route: 'ENTRY',
    evidence: { listed: 1, technical: 1, replied: 0, approval: false, current: false },
  });
  c.sourcing.signals[0]!.registrationWarning = true;
  expect(assessBuyer(firm, c, true, now).route).toBe('PAUSE');
  c.priority = 'HOLD';
  expect(assessBuyer(firm, c, true, now).evidence.listed).toBe(0);
});
it('keeps research outside the seller portfolio out of recommendations and separates name conflicts', () => {
  const t = make(),
    c = t.candidates[0]!;
  c.review = { fit: 'POTENTIAL', demand: 'CURRENT', missing: [], reasons: [], next: '' };
  c.sourcingReview = assessBuyer(firm, c, false, now);
  expect(buyerStage(c)).toBe('HOLD');
  expect(supplySummary([t]).potential).toBe(0);
  t.candidates.push({ ...subject(), companyId: 'conflict' });
  assessImports(t, true, now);
  expect(t.importReviews).toBeUndefined();
});

it('recognizes an owned registration invitation without converting another party’s portal to an RFQ', async () => {
  const url = site + 'suppliers/registration';
  const read = (text: string) =>
    inspectSourcing(
      {
        fetch: async (raw) => ({
          canonicalUrl: raw,
          title: 'Vendor Registration System',
          warnings: [],
          text: raw === url ? text : 'Home',
          links: [],
        }),
      },
      { company: firm, website: url, country: 'IE', product: 'Cloud backup', keyword: 'cloud backup', signal: AbortSignal.timeout(1000) },
    );
  const message =
    firm + ' (ES) would like to give an opportunity for vendors and manufacturers to register within ES approved vendors list.';
  expect((await read(message)).signals.map((s) => s.kind)).toEqual(['SUPPLIER_ENTRY']);
  expect((await read(message.replace(firm, 'A different buyer'))).signals).toEqual([]);
  expect((await read(message.replace('vendors and', 'vendors only and'))).signals).toEqual([]);
});
