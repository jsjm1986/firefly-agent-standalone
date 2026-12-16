import { it, expect } from 'vitest';
import type { PurchaseRecord, SupplyTrace, SupplyCandidate } from '@firefly/shared';
import { contractWindows } from '../src/workflows/purchase-history.js';
import { historyDiff } from '../src/workflows/historical-buyers.js';
import { supplierOpportunity } from '../src/workflows/supplier-opportunity.js';
import { watchRequest } from '../src/workflows/procurement-watch.js';
const r: PurchaseRecord = {
  origin: 'PUBLIC',
  country: 'GB',
  buyer: 'Acme',
  supplier: 'XYZ Ltd',
  kind: 'CONTRACT',
  ref: 'Contract1',
  date: '2026-01-01',
  contractEnd: '2027-01-01',
  product: 'software',
  scope: 'PRODUCT',
  url: 'https://procure.gov.uk/1',
};
const candidate = { company: r.buyer, country: r.country, purchases: { rows: [r] }, priority: 'CHECK' } as SupplyCandidate;
const trace = (checkedAt: string) =>
  ({ country: r.country, product: r.product, reportId: 'report', checkedAt, candidates: [candidate] }) as SupplyTrace;
it('明确合同期限分别提前 90、30、7 天安排研究，过期关闭，历史单据不是新需求', () => {
  for (const [at, days] of [
    ['2026-10-03', 90],
    ['2026-12-02', 30],
    ['2026-12-25', 7],
  ] as const) {
    expect(contractWindows([r], at)[0]).toMatchObject({ at, due: true, days });
    expect(supplierOpportunity(candidate, Date.parse(at))).toMatchObject({ stage: 'RENEWAL', reviewAt: at });
  }
  expect(contractWindows([r], '2027-01-02')).toEqual([]);
  expect(
    contractWindows(
      [
        { ...r, origin: 'DOCUMENT' },
        { ...r, kind: 'AWARD' },
        { ...r, scope: 'CATEGORY' },
        { ...r, period: 'YEAR' },
      ],
      '2026-12-02',
    ),
  ).toEqual([]);
});
it('跨过窗口提示一次，暂缓客户不提醒，可选全年监测', () => {
  expect(historyDiff([trace('2026-12-01')], [trace('2026-12-03')])).toHaveLength(1);
  expect(historyDiff([trace('2026-12-03')], [trace('2026-12-04')])).toEqual([]);
  expect(historyDiff([], [{ ...trace('2026-12-04'), candidates: [{ ...candidate, priority: 'HOLD' }] }])).toEqual([]);
  const data = { action: 'start', reportId: crypto.randomUUID(), days: 365 };
  expect(watchRequest.safeParse(data).success).toBe(true);
  expect(watchRequest.safeParse({ ...data, days: 366 }).success).toBe(false);
});
