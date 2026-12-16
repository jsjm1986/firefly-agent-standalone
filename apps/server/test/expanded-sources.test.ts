import { it, expect, vi } from 'vitest';
import { eligibleAddresses, type SupplyTrace, type SupplyCandidate } from '@firefly/shared';
import { publicOrders } from '../../../packages/domain/src/intelligence/public-orders.js';
import { publicMailLinks } from '../../../packages/domain/src/source/website-fetcher.js';
import { researchStaff, listedStaff } from '../src/workflows/procurement-directory.js';
import { decisionChain } from '../src/workflows/buyer-decision-chain.js';
import { bindTeamChecks } from '../src/workflows/buyer-link.js';
import { historyOf } from '../src/workflows/purchase-history.js';
const at = new Date().toISOString(),
  today = at.slice(0, 10);
const query = { country: 'US', keyword: 'network services', signal: AbortSignal.timeout(12000) };
const line = {
  po_number: '021',
  line: '1',
  creation_date: today,
  supplier: 'Cloud Host Inc',
  item_description: 'Network services for municipal offices',
  purchase_order_line_amount: '[$]2,490.37',
};
const read = (rows: unknown[]) => publicOrders(query, async (u) => Response.json(String(u).includes('atlanta.') ? rows : []));
it('retains distinct line keys for services, never claims payment, exact requirements or a signed contract', async () => {
  const result = await read([
    line,
    line,
    { ...line, line: '2' },
    { ...line, line: '3', purchase_order_line_amount: '-20' },
    { ...line, line: '4', item_description: 'Network consultancy' },
  ]);
  expect(result.rows).toHaveLength(2);
  expect(result.rows[0]).toMatchObject({ orderLine: { number: '021', line: '1' }, scope: 'CATEGORY', amount: 2490.37, currency: 'USD' });
  expect(new URL(result.rows[0]!.url).searchParams.get('line')).toBe('1');
  const h = historyOf(result.rows, 'City of Atlanta', 'US', []);
  expect(h.rows).toHaveLength(2);
  expect(h.cycle).toBeUndefined();
  expect((await read([line, { ...line, supplier: 'Other Inc' }])).rows).toHaveLength(0);
});
it('does not send freeform terms, company data or unselected markets; one provider failure leaves the others intact', async () => {
  const fetcher = vi.fn(async (u: RequestInfo | URL) =>
    String(u).includes('atlanta.') ? Response.json([line]) : new Response('', { status: 429 }),
  );
  for (const patch of [{ country: 'GB' }, { keyword: "network' OR 1=1" }, { keyword: 'john@company.com' }])
    await publicOrders({ ...query, ...patch }, fetcher);
  expect(fetcher).not.toHaveBeenCalled();
  const a = await publicOrders(query, fetcher);
  expect(a.rows).toHaveLength(1);
  expect(a.gaps.filter((s) => s.includes('接口'))).toHaveLength(2);
});
it('checks purchase line status, quantity, unit, value and regional unit number', async () => {
  const item = {
    record_type: 'D',
    source_doc_type: 'P',
    source_doc_status_description: 'Closed',
    source_document: '1234',
    input_date: today,
    vendor_name_1: 'Tools Ltd',
    item_number: '2',
    item_description: 'Pipe clamps',
    item_quantity_ordered: '4',
    item_unit_of_mea: 'EA',
    item_unit_cost: '2.5',
    item_total_cost: '10',
  };
  const res = await publicOrders({ ...query, keyword: 'pipe clamps' }, async (u) =>
    Response.json(
      String(u).includes('brla.gov')
        ? [
            item,
            { ...item, item_number: '3', item_total_cost: '100' },
            { ...item, item_number: '4', source_doc_status_description: 'Cancelled' },
          ]
        : [],
    ),
  );
  expect(res.rows).toHaveLength(1);
  expect(res.rows[0]).toMatchObject({ quantity: 4, unit: 'EA', amount: 10 });
});
const company = 'Concord Supplies Ltd',
  website = 'https://concord-industries.com/meet-the-team',
  root = new URL(website),
  email = 'alice.lane@concord-industries.com';
const card = {
  canonicalUrl: website,
  title: 'Meet the team',
  warnings: [],
  text: 'Alice Lane |Director of Purchasing | ext. 1',
  publishedMail: publicMailLinks('<p><a href="mailto:' + email + '">Alice Lane</a></p>'),
};
const buyer = () =>
  ({
    company,
    website,
    country: 'GB',
    identityChecked: true,
    priority: 'CHECK',
    findings: [],
    evidence: [],
    reason: '',
    next: '',
  }) as SupplyCandidate;
it('keeps printed managers without inventing addresses, rejects archives and mismatched or hidden mail links', () => {
  expect(listedStaff({ ...card, text: 'Alex Williams\nPurchasing Manager' }, root, company)[0]?.email).toBeUndefined();
  expect(listedStaff(card, root, company)[0]?.method).toBe('MAILTO');
  for (const patch of [
    { title: 'Archived staff' },
    { text: 'Former staff\nAlice Lane\nPurchasing Manager' },
    { canonicalUrl: 'https://other.example.org/team' },
    { text: 'Other Company Ltd\n' + card.text },
  ])
    expect(listedStaff({ ...card, ...patch }, root, company)).toHaveLength(0);
  expect(
    publicMailLinks('<script><a href="mailto:' + email + '">Alice Lane</a></script><a hidden href="mailto:' + email + '">Alice Lane</a>'),
  ).toHaveLength(0);
  const other = [{ label: 'Alice Lane', address: 'alice.lane@elsewhere.org' }];
  expect(listedStaff({ ...card, publishedMail: other }, root, company)[0]?.email).toBeUndefined();
});
it('requires a repeat match and suppresses risky sources without enabling automatic outreach', async () => {
  const c = buyer();
  const fetch = vi.fn(async () => card);
  await researchStaff(c, { fetch }, async (rows) => {
    for (const r of rows) r.mx = 'FOUND';
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  c.decisionChain = decisionChain(c, 'GB', () => true);
  expect(c.decisionChain?.staff?.[0]?.email).toBe(email);
  expect(decisionChain(c, 'GB', () => false)?.staff).toBeUndefined();
  expect(decisionChain(c, 'GB', () => true, Date.now() + 8 * 86400000)?.staff).toBeUndefined();
  const t = { country: 'GB', reportId: 'r', product: 'Textile', basis: 'HISTORY', candidates: [c] } as SupplyTrace;
  expect(eligibleAddresses([t]).has(email)).toBe(true);
  const later = structuredClone(t);
  bindTeamChecks([later], [t], new Map([[email, { status: 'INVALID', provider: 'Hunter', checkedAt: at }]]));
  expect(decisionChain(later.candidates[0]!, 'GB', () => true)?.staff).toBeUndefined();
  fetch.mockResolvedValueOnce(card).mockResolvedValueOnce({ ...card, text: 'Other Person' });
  await researchStaff(c, { fetch });
  expect(c.researchStaff).toBeUndefined();
});
