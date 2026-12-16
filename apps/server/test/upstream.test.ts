import { it, expect, vi } from 'vitest';
import type { SupplyTrace, SupplyCandidate, PurchaseRecord } from '@firefly/shared';
import {
  upstreamChanges,
  projectSuppliers,
  readBills,
  inspectUpstream,
  upstreamSource,
  filterTrade,
  tradeMatches,
} from '../src/workflows/upstream.js';
import { listedStaff } from '../src/workflows/procurement-directory.js';
const now = Date.now(),
  at = new Date(now).toISOString(),
  day = at.slice(0, 10);
const supplier = 'Cloud Systems Ltd',
  url = 'https://www.importinfo.com/cloud-systems-ltd';
const input = upstreamSource.parse({ supplier, subject: supplier, kind: 'US_MANIFEST', country: 'US', url });
const head =
  'Run Date Master BOL House BOL Voyage # Bill Type Carrier Code IMO # Vessel Name Arrival Date US Port Foreign Port Place of Receipt Quantity Weight Type of Service Shipper Consignee Notify Party Commodity';
const line = [
  day,
  'COSU123456',
  'BOL12345',
  '1',
  'House Bill',
  'Y',
  '11',
  'Boat',
  day,
  'Boston',
  'Lyon',
  'Lyon',
  '40 CTN',
  '349 KG',
  'Port',
  'Network Ltd',
  supplier,
  'Agent',
  'NETWORK SWITCHES',
];
const page = (rows = [line], header = head) => ({
  canonicalUrl: url,
  title: supplier + ' | U.S. Import Activity',
  text: header + '\n\n' + rows.map((a) => a.join('\n ')).join('\n\n'),
  warnings: [],
});
const order: PurchaseRecord = {
  kind: 'CONTRACT',
  scope: 'CATEGORY',
  country: 'US',
  buyer: 'County',
  buyerId: 'BX',
  date: day,
  origin: 'PUBLIC',
  supplier,
  ref: 'B:1',
  product: 'network services',
  url: 'https://data.example.org/orders',
  orderLine: { number: 'B', line: '1' },
};
const makeTrace = () =>
  ({
    country: 'US',
    basis: 'HISTORY',
    reportId: 'r',
    product: order.product,
    checkedAt: at,
    candidates: [
      { companyId: 'BX', company: order.buyer, country: 'US', priority: 'CHECK', purchases: { rows: [order] } } as SupplyCandidate,
    ],
  }) as SupplyTrace;
const show = (t: SupplyTrace) =>
  projectSuppliers(
    t,
    t.candidates[0]!,
    now + 5000,
    () => true,
    () => true,
  );
it('keeps only a named consignee and distinguishes master and house references', () => {
  const rows = readBills(page([line, line, line.with(2, 'OTHER123'), line.with(1, 'NOTIFY1').with(16, 'Agent').with(17, supplier)]), input);
  expect(rows).toHaveLength(2);
  expect(rows[0]?.shipper).toBe('Network Ltd');
  expect(readBills(page([line, line.with(18, 'OTHER')]), input)).toEqual([]);
  expect(readBills(page([line.with(8, '2099-12-31'), line.with(1, 'OTHER123').with(16, 'Cloud Systems Ltd South')]), input)).toEqual([]);
  expect(readBills({ ...page(), canonicalUrl: url + '-2' }, input)).toEqual([]);
  expect(readBills(page([line.slice(1)]), input)).toEqual([]);
  expect(readBills(page([line], head.replace('Notify Party', 'Agent')), input)).toEqual([]);
});
it('parses a structured house bill only when the status and destination are explicit', () => {
  const p = page([]);
  p.text +=
    '\nSample Bill of Lading\n\nActual Arrival Date\n' +
    day +
    '\n\nRun Date\n' +
    day +
    '\n\nBill Type\nHouse Bill\n\nMaster BOL #\nCOSU123456\n\nHouse BOL #\nBOL12345\n\nPort of Unlading\nBOSTON\n\nRecord Status\nNew Record\n\nCommodity Description\nSwitches\n\nShipper Name\nNetwork Ltd\n\nConsignee Name\n' +
    supplier +
    '\n\nCountry Code\nUS';
  expect(readBills(p, input)).toHaveLength(1);
  expect(readBills({ ...p, text: p.text.replace('New Record', 'Amended') }, input)).toEqual([]);
});
it('handles the shorter explicit header on shipper pages without treating them as customer orders', async () => {
  const raw = makeTrace(),
    reader = { fetch: vi.fn(async () => page([line.toSpliced(11, 1)], head.replace(' Place of Receipt', ''))) };
  const source = upstreamSource.parse({ ...input, kind: 'US_TRADE', supplier: 'Network Ltd', url });
  const src = { ...reader, fetch: async () => ({ ...(await reader.fetch()), title: 'Network Ltd | U.S. Import Activity' }) };
  expect(await inspectUpstream([raw], [], [source], src, { US: 'network switches' })).toEqual([]);
  expect(raw.importLeads?.[0]?.subject).toBe(supplier);
  expect(raw.candidates[0]?.purchases?.rows).toEqual([order]);
  const item = raw.importLeads![0]!;
  expect(tradeMatches(item.bills, 'switchboard')).toEqual([]);
  raw.importLeads!.push(item);
  filterTrade(raw, Date.now(), () => true);
  expect(raw.importLeads).toHaveLength(1);
  raw.importLeads!.push({ ...item, subject: 'Conflicting Entity' });
  filterTrade(raw, Date.now(), () => true);
  expect(raw.importLeads).toBeUndefined();
});
it('restricts sources to explicitly selected public pages', () => {
  for (const patch of [
    { country: 'GB' },
    { url: url + '?token=a' },
    { url: 'http://www.importinfo.com/cloud' },
    { url: 'https://www.importinfo.com.evil.com/cloud' },
    { kind: 'DIRECTORY', url: 'https://127.0.0.1/team' },
  ])
    expect(upstreamSource.safeParse({ ...input, ...patch }).success).toBe(false);
});
it('counts distinct orders, rejects documents, unrelated IDs and stale or held sources', () => {
  const t = makeTrace(),
    c = t.candidates[0]!;
  c.purchases!.rows.push(
    order,
    { ...order, ref: '2', orderLine: { number: 'B', line: '2' } },
    { ...order, ref: '3', buyerId: 'ZZ' },
    { ...order, ref: '4', origin: 'DOCUMENT' },
    { ...order, ref: '5', lastObserved: '2021-01-01' },
  );
  show(t);
  expect(c.upstream?.[0]).toMatchObject({ orders: 1, lines: 2 });
  projectSuppliers(
    t,
    c,
    now,
    () => false,
    () => true,
  );
  expect(c.upstream).toBeUndefined();
  c.priority = 'HOLD';
  show(t);
  expect(c.upstream).toBeUndefined();
});
it('only reads approved, matched suppliers, shares reads and removes expired research', async () => {
  const t = makeTrace(),
    v = structuredClone(t),
    reader = { fetch: vi.fn(async () => page()) };
  show(v);
  await inspectUpstream([t], [v], [{ ...input, supplier: 'Other' }], reader);
  expect(reader.fetch).not.toHaveBeenCalled();
  await inspectUpstream([t], [v], [input], reader);
  expect(reader.fetch).toHaveBeenCalledTimes(1);
  show(t);
  expect(t.candidates[0]!.upstream?.[0]?.research[0]?.match).toBe('NAME_ONLY');
  expect(t.candidates[0]!.supplierResearch).toBeUndefined();
  expect(t.candidates[0]!.purchases!.rows.length).toBe(1);
  await inspectUpstream([t], [v], [input], {
    fetch: async () => {
      throw Error('offline');
    },
  });
  show(t);
  expect(t.candidates[0]!.upstream?.[0]?.research).toEqual([]);
});
const website = 'https://cloudsystems.com/meet-the-team';
const card = {
  canonicalUrl: website,
  title: 'Meet the team',
  text: 'Cloud Systems Ltd\nJane M. Smith\nVice President - Supply Chain\njane.smith@cloudsystems.com',
  warnings: [],
};
it('keeps category titles and public email separate from signing authority, rejects ex-employees', () => {
  const list = (text: string) => listedStaff({ ...card, text }, new URL(website), supplier);
  expect(list(card.text)[0]).toMatchObject({ name: 'Jane M. Smith', email: 'jane.smith@cloudsystems.com', method: 'PUBLISHED' });
  expect(list('Former staff\n' + card.text)).toEqual([]);
  expect(list(card.text.replace('jane.smith', 'procurement'))[0]?.email).toBeUndefined();
  expect(list(card.text.replace('Vice President - Supply Chain', 'Category Manager'))).toHaveLength(1);
});
it('does not expose emails across conflicting owners, subsidiary names or a stale recipient stamp', () => {
  for (const subject of [supplier, 'Cloud Systems International']) {
    const t = makeTrace(),
      c = t.candidates[0]!;
    c.supplierResearch = [
      {
        subject,
        supplier,
        source: website,
        checkedAt: at,
        staff: [{ ...listedStaff(card, new URL(website), supplier)[0]!, mx: 'FOUND', receiptAt: at }],
      },
    ];
    projectSuppliers(
      t,
      c,
      Date.now(),
      () => true,
      () => subject !== supplier,
    );
    const person = c.upstream![0]!.research[0]!.staff![0]!;
    expect(person.email).toBeUndefined();
    expect(person.receiptAt).toBeUndefined();
  }
});
it('confines company overviews on hiring sites to a bounded management section and never exports its mail', async () => {
  const source = upstreamSource.parse({
    supplier,
    subject: supplier,
    kind: 'DIRECTORY',
    country: 'US',
    url: 'https://jobs.cloudsystems.com/us/about-us',
  });
  const text =
    'Leadership\nAlex Palmer\nChief Executive Officer\nJane M. Smith\nVice President - Supply Chain\njane.smith@cloudsystems.com\nOur Divisions\nBill Brown\nPurchasing Manager';
  const p = { ...card, canonicalUrl: source.url, text, title: 'Explore Career Opportunities at ' + supplier };
  const t = makeTrace(),
    v = structuredClone(t);
  show(v);
  const reader = { fetch: vi.fn(async () => p) };
  expect(await inspectUpstream([t], [v], [source], reader)).toEqual([]);
  expect(t.candidates[0]!.supplierResearch?.[0]?.staff?.map((r) => [r.name, r.email])).toEqual([['Jane M. Smith', undefined]]);
  expect(reader.fetch).toHaveBeenCalledTimes(3);
  expect(listedStaff({ ...p, text: text.replace('Leadership', 'Hiring') }, new URL(p.canonicalUrl), supplier)).toEqual([]);
  expect(listedStaff({ ...p, text: text.replace('Jane', 'Vacancy\nJane') }, new URL(p.canonicalUrl), supplier)).toEqual([]);
});
it('counts a new shipment once across shared downstream relationships and refreshes', () => {
  const t = makeTrace(),
    seen = new Set<string>();
  t.importLeads = [{ supplier, subject: supplier, checkedAt: at, source: url, bills: readBills(page(), input) }];
  expect(upstreamChanges([t, t], seen)).toHaveLength(1);
  expect(upstreamChanges([t], seen)).toEqual([]);
  t.importLeads[0]!.bills[0]!.house = 'ALT123456';
  expect(upstreamChanges([t], seen)).toHaveLength(1);
  filterTrade(t, now, () => false);
  expect(t.importLeads).toBeUndefined();
});
