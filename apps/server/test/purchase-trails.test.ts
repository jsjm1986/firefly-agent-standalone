import { it, expect } from 'vitest';
import { purchaseAgenda, trailSchema, leadTrails } from '../src/workflows/purchase-trails.js';
import type { LeadCompany } from '../src/db/types.js';
const today = '2026-12-16',
  trade = trailSchema.parse({
    country: 'DE',
    product: '仓储服务',
    buyer: 'Warehouse GmbH',
    supplier: 'Third Party',
    ref: 'ORD-003',
    kind: 'AWARD',
    url: 'https://example.org/orders',
    date: '2026-12-01',
    detail: '仓储分包',
  });
const notice = trailSchema.parse({
  ...trade,
  ref: 'NEW-PROJECT',
  kind: 'NOTICE',
  date: today,
  supplier: undefined,
  deadline: '2026-12-25',
});
it('distinguishes supply from purchasing and binds upcoming projects to buyer, product and market', () => {
  const rows = purchaseAgenda([trade, notice], today);
  expect(rows.find((r) => r.name === trade.supplier)).toMatchObject({
    at: '2026-12-18',
    deadline: notice.deadline,
    role: expect.stringContaining('历史供货方'),
  });
  for (const patch of [
    { ref: trade.ref },
    { date: '2026-12-10' },
    { country: 'AU' },
    { product: '运输服务' },
    { buyer: 'Other' },
    { deadline: today },
  ])
    expect(purchaseAgenda([trade, { ...notice, ...patch }], today).find((r) => r.name === trade.supplier)?.deadline).toBeUndefined();
});
it('only independently dated, same-scope trade events predict a review window', () => {
  const events = ['2026-10-01', '2026-10-31', '2026-11-30'].map((date, i) => ({
    ...trade,
    ref: 'ORD-' + i,
    date,
    kind: 'CONTRACT' as const,
    seriesConfirmed: true,
  }));
  const cycle = (rows: typeof events) => purchaseAgenda(rows, today).find((a) => a.name === trade.buyer)?.cycle;
  expect(cycle(events)?.intervalDays).toBe(30);
  expect(cycle(events.map((r, i) => ({ ...r, supplierId: String(i) })))).toBeUndefined();
  expect(cycle(events.map((r, i) => ({ ...r, hsCode: String(i) })))).toBeUndefined();
  expect(cycle([events[0]!, events[1]!, events[1]!])).toBeUndefined();
  expect(cycle(events.map((t) => ({ ...t, seriesConfirmed: false })))).toBeUndefined();
  expect(
    purchaseAgenda(
      events.map((t) => ({ ...t, kind: 'PREVIEW' })),
      today,
    )[0]?.cycle,
  ).toBeUndefined();
});
it('does not count a project contact or a directory on another domain as the buyer head', () => {
  const url = 'https://company.es/team';
  const base = {
    kind: 'PERSON',
    authority: 'PURCHASING_HEAD',
    tenure: 'CURRENT_DIRECTORY',
    sourceUrl: url,
    anchorUrl: url,
    sourceExcerpt: 'Ana Demo, Director de Compras',
    checkedAt: today + 'T01:00:00Z',
    name: 'Ana Demo',
    role: 'Director de Compras',
    countryCode: 'ES',
  };
  const lookup = (patch: object) =>
    leadTrails(
      [
        {
          countryCode: 'ES',
          legalName: 'Company',
          domain: 'company.es',
          profile: { procurementResearch: [{ ...base, ...patch }] },
          evidence: [{ evidenceType: 'ENTITY_IDENTITY', sourceUrl: url, verifiedAt: base.checkedAt }],
        } as unknown as LeadCompany,
      ],
      '物流服务',
      today,
    );
  expect(lookup({})[0]?.kind).toBe('DIRECTORY');
  expect(lookup({ purpose: 'PROJECT_ONLY' })).toHaveLength(0);
  expect(lookup({ sourceUrl: 'https://other.es/team' })).toHaveLength(0);
});
it('brings forward checks on longer deadlines and rejects contradictory dates on one contract', () => {
  const watch = purchaseAgenda([{ ...notice, deadline: '2027-01-20' }], today)[0]!;
  expect(watch.at).toBe('2026-12-18');
  const dates = ['2026-10-01', '2026-10-31', '2026-11-30'];
  expect(
    purchaseAgenda(
      dates.map((date) => ({ ...trade, date, kind: 'CONTRACT', seriesConfirmed: true })),
      today,
    ).every((r) => !r.cycle),
  ).toBe(true);
});
