import { expect, it, vi } from 'vitest';
import { departmentCards, registrationWarning } from '@firefly/domain';
import type { SupplyTrace, PurchaseRecord, SupplyCandidate } from '@firefly/shared';
import { decisionChain, researchRoutes, relatedCodes } from '../src/workflows/buyer-decision-chain.js';
import { expandTrader } from '../src/workflows/historical-buyers.js';
import { historyOf } from '../src/workflows/purchase-history.js';
import { linkBuyer } from '../src/workflows/buyer-link.js';
import { supplierOpportunity } from '../src/workflows/supplier-opportunity.js';

const now = new Date(),
  at = now.toISOString(),
  website = 'https://atlas.co.uk/',
  contact = website + 'contactus.php';
function month(ago: number, n = 1): PurchaseRecord {
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ago, 1)).toISOString().slice(0, 7);
  const hsCode = String(12345600 + n);
  return {
    country: 'GB',
    origin: 'PUBLIC',
    kind: 'SHIPMENT',
    scope: 'CATEGORY',
    period: 'MONTH',
    date,
    buyerId: 'HMRC-12',
    ref: 'HMRC-12-' + hsCode + '-' + date.replace('-', ''),
    buyer: 'Atlas Ltd',
    supplier: '',
    hsCode,
    product: n === 1 ? 'Office printers (excl. ink)' : 'Film (excluding office printers)',
    url: 'https://api.uktradeinfo.com/Import?$top=120',
    lastObserved: at,
  };
}
function buyer(rows: PurchaseRecord[] = [month(1)]): SupplyCandidate {
  return {
    company: 'Atlas Ltd',
    country: 'GB',
    website,
    companyId: 'HMRC-12',
    identityChecked: true,
    priority: 'CHECK',
    findings: [],
    evidence: [],
    reason: '',
    next: '',
    purchases: historyOf(rows, 'Atlas Ltd', 'GB', []),
    historyStatus: 'CATEGORY',
  };
}
const trace = { country: 'GB', checkedAt: at } as SupplyTrace;
const chain = (c: SupplyCandidate) => decisionChain(c, 'GB', () => true);
const page = { title: 'Contacts', canonicalUrl: contact, text: 'Supply Chain\nEva Jensen\nejensen@atlas.co.uk' };
it('accepts a published department card only as a referral, never as an outreach decision', () => {
  const c = buyer();
  const cards = departmentCards(page, website, 'GB');
  expect(cards).toHaveLength(1);
  c.researchLiaisons = cards.map((f) => ({ ...f, mx: 'FOUND' }));
  c.researchRoutes = [{ label: '公司联络页', url: contact, checkedAt: at }];
  expect(chain(c)?.liaisons[0]?.name).toBe('Eva Jensen');
  expect(linkBuyer(c, 'GB')).toMatchObject({ contactable: false, people: [] });
  expect(decisionChain(c, 'GB', () => false)?.liaisons).toHaveLength(0);
  expect(decisionChain(c, 'GB', () => true, Date.now() + 8 * 86400000)?.liaisons).toHaveLength(0);
  expect(decisionChain(c, 'DE', () => true)).toBeUndefined();
  expect(chain({ ...c, priority: 'HOLD' })).toBeUndefined();
});
it('rejects expired, unrelated, shared and ambiguous addresses in staff directories', () => {
  for (const text of [
    'Former staff\n' + page.text,
    page.text + '\nother@atlas.co.uk',
    page.text.replace('ejensen', 'service'),
    page.text.replace('atlas', 'other'),
    page.text.replace('Supply Chain', 'Sales'),
    page.text.replace('ejensen', 'emiller'),
  ]) {
    expect(departmentCards({ ...page, text }, website, 'GB')).toEqual([]);
  }
  expect(departmentCards({ ...page, canonicalUrl: website + 'news/contact' }, website, 'GB')).toEqual([]);
});
it('does not follow a submission URL, an external redirect or another legal entity', async () => {
  const c = buyer();
  const fetch = vi.fn(async (url: string) => ({
    title: url.endsWith('brands') ? 'Brands of Rival Ltd' : 'Contact',
    canonicalUrl: url.endsWith('brands') ? url : 'https://other.co.uk/contact',
    text: 'Contact information and address '.repeat(5),
  }));
  const home = {
    ...page,
    canonicalUrl: website,
    links: ['brands', 'contact', 'login/leadership', 'https://other.co.uk/management-team'].map((url) => ({ url, label: url })),
  };
  await researchRoutes(home as never, new URL(website), { fetch } as never, AbortSignal.timeout(1000), c);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(c.researchRoutes).toEqual([]);
});
it('expands only the verified public trader, deduplicates months and separates product vocabulary', async () => {
  const c = buyer();
  const read = vi.fn(async () => ({
    rows: [
      month(1),
      month(2),
      month(3),
      month(3, 2),
      month(0),
      { ...month(4), buyer: 'Other Ltd' },
      { ...month(5), buyerId: 'HMRC-99' },
      month(6, 3),
    ],
    gaps: [],
  }));
  await expandTrader(c, trace, c.purchases!.rows, '123456', read);
  expect(c.purchases!.rows).toHaveLength(5);
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ company: 'Atlas Ltd', ukTraderId: '12', hsCode: '123456' }));
  c.relatedCodes = relatedCodes(c, 'office printer');
  expect(c.relatedCodes).toEqual(['12345601']);
  expect(chain(c)?.activity[0]?.months).toHaveLength(3);
  expect(c.purchases?.cycle).toBeUndefined();
  expect(supplierOpportunity(c)?.stage).toBe('RECHECK');
});
it('skips uploads and suspended buyers, keeps existing records if the public detail feed fails', async () => {
  const c = buyer();
  const read = vi.fn(async () => {
    throw Error();
  });
  await expandTrader(c, trace, [{ ...month(1), origin: 'DOCUMENT' }], '123456', read);
  await expandTrader({ ...c, priority: 'HOLD' }, trace, [month(1)], '123456', read);
  await expandTrader({ ...c, identityChecked: false }, trace, [month(1)], '123456', read);
  expect(read).not.toHaveBeenCalled();
  await expandTrader(c, trace, [month(1)], '123456', read);
  expect(c.purchases!.rows).toEqual([month(1)]);
  expect(c.purchases!.gaps.join()).toContain('定向');
});
it('keeps a service agreement visible beside over 40 monthly observations, excludes awards and catalogue names', () => {
  const months = Array.from({ length: 78 }, (_, i) => month((i % 10) + 1, 1 + Math.floor(i / 10)));
  const contract: PurchaseRecord = {
    ...month(11),
    ref: 'SLA-1',
    period: undefined,
    kind: 'CONTRACT',
    scope: 'PRODUCT',
    product: 'Cloud computing services',
    supplier: 'Cloud Co',
    date: month(11).date + '-12',
    url: website + 'agreement',
  };
  const c = buyer([...months, contract, { ...contract, ref: 'AW-1', kind: 'AWARD', supplier: 'Other Co' }]);
  c.opportunity = supplierOpportunity(c);
  expect(c.purchases?.rows).toHaveLength(80);
  expect(chain(c)?.relationships).toEqual([expect.objectContaining({ party: 'Cloud Co', kind: 'CONTRACT' })]);
});
it('does not mix retained, future, annual or duplicate monthly observations into the activity count', () => {
  const c = buyer([
    month(13),
    month(1),
    month(1),
    { ...month(2), lastObserved: new Date(Date.now() - 9 * 86400000).toISOString() },
    month(-1),
  ]);
  expect(chain(c)?.activity[0]?.months).toEqual([month(1).date]);
  const annual = buyer();
  annual.purchases!.rows = [{ ...month(1), period: 'YEAR', date: '2024' }];
  expect(chain(annual)?.activity).toEqual([]);
});

it('keeps old pause notices visible without assuming the registration window has reopened', () => {
  expect(registrationWarning('Supplier registrations are currently paused until September 5, 2025.')).toBe(true);
  expect(registrationWarning('Vendor onboarding is by invitation only.')).toBe(true);
  expect(registrationWarning('暂不接受新供应商注册')).toBe(true);
  expect(registrationWarning('Registration is open. The central office is closed on Sundays.')).toBe(false);
});
