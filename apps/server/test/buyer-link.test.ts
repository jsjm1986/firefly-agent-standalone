import { it, expect } from 'vitest';
import type { ProcurementWatch, SupplyCandidate, ProcurementClue, SupplyTrace, PurchaseRecord } from '@firefly/shared';
import { eligibleAddresses } from '@firefly/shared';
import { verifyAddresses } from '../src/workflows/mailbox-check.js';
import { bindTeamChecks, linkBuyer, connectNoticePeople } from '../src/workflows/buyer-link.js';
import { historyDiff, buyerSiteInput, groupBuyers, checkBuyerSites } from '../src/workflows/historical-buyers.js';
import { historyOf } from '../src/workflows/purchase-history.js';
const checkedAt = new Date().toISOString(),
  deadline = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
const website = 'https://atlas.ca/team',
  email = 'maya.ross@atlas.ca',
  person = { name: 'Maya Ross', role: 'Head of Procurement', email, checkedAt };
const c = {
  company: 'Atlas Inc',
  country: 'CA',
  website,
  priority: 'CHECK',
  identityChecked: true,
  review: { demand: 'CURRENT', fit: 'POTENTIAL' },
  replyConfirmed: true,
  assurance: [{ ...person, job: 'LISTED', mail: 'REPLIED', urls: [website] }],
  findings: [
    {
      ...person,
      kind: 'PERSON_EMAIL',
      authority: 'PURCHASING_HEAD',
      tenure: 'CURRENT_DIRECTORY',
      sourceUrl: website,
      anchorUrl: website,
      countryCode: 'CA',
      mx: 'FOUND',
    },
  ],
  sourcing: { signals: [{ origin: 'WEBSITE', url: website, kind: 'RFQ', deadline, checkedAt, scope: 'PRODUCT' }] },
} as unknown as SupplyCandidate;
it('只对同一负责人、同一近期确认地址及在期产品需求建立完整关联', () => {
  const read = (candidate: SupplyCandidate, address = email) => linkBuyer(candidate, 'CA', Date.now(), address);
  expect(read(c)?.contactable).toBe(true);
  expect(read(c, 'other@atlas.ca')?.contactable).toBe(false);
  expect(read({ ...c, website: 'https://elsewhere.ca' })?.people).toEqual([]);
  expect(read({ ...c, priority: 'HOLD' })).toBeUndefined();
  expect(read({ ...c, country: 'GB' })).toBeUndefined();
  const old = structuredClone(c);
  old.sourcing!.signals[0]!.deadline = checkedAt.slice(0, 10);
  expect(read(old)?.contactable).toBe(false);
  const conflict = structuredClone(c);
  conflict.findings.push({ ...c.findings[0]!, name: 'John Ross' });
  expect(read(conflict)?.people[0]?.mail).toBe('RISK');
});
it('公告不得跨市场报告、产品、国家、官网，或在存在歧义和待核事项时借用负责人', () => {
  const scope = { country: 'CA', reportId: 'r', product: 'software' };
  const t = { ...scope, checkedAt, candidates: [c] } as SupplyTrace;
  const apply = (patch: Partial<ProcurementClue>, traces = [t]) => {
    const n = {
      ...scope,
      buyer: 'ATLAS INC.',
      provider: 'TED',
      url: 'https://ted.europa.eu/notice',
      noticeId: '123',
      stage: 'deadline',
      buyerWebsite: website,
      deadline,
      checked: checkedAt,
      ...patch,
    } as ProcurementClue;
    connectNoticePeople([n], traces);
    return n.details?.length ?? 0;
  };
  expect(apply({})).toBe(1);
  for (const patch of [
    { country: 'US' },
    { reportId: 'x' },
    { buyerWebsite: 'https://other.ca' },
    { product: 'materials' },
    { reviewReasons: ['unknown'] },
    { deadline: checkedAt.slice(0, 10) },
  ])
    expect(apply(patch)).toBe(0);
  expect(apply({}, [t, t])).toBe(0);
});
const row: PurchaseRecord = {
  country: 'CA',
  origin: 'PUBLIC',
  scope: 'CATEGORY',
  kind: 'SHIPMENT',
  buyer: 'Atlas Inc',
  supplier: '',
  period: 'YEAR',
  date: '2024',
  ref: 'CID-2024-841330-x',
  product: 'Pumps',
  hsCode: '841330',
  url: 'https://ised-isde.canada.ca/app/ixb/cid-bdic/productReport.html?hsCode=841330',
};
it('年度名录不算出运日和复购周期，拒绝伪造来源', () => {
  const h = historyOf([row, { ...row, url: website, ref: 'bad' }, { ...row, amount: 8, ref: 'bad2' }], row.buyer, row.country, []);
  expect(h.rows).toEqual([row]);
  expect(h.cycle).toBeUndefined();
});
it('只允许公开 HTTPS 企业页面，英国以外不能传 HMRC 编号', () => {
  const site = { country: 'CA', company: c.company, website };
  expect(buyerSiteInput.safeParse(site).success).toBe(true);
  for (const url of ['http://atlas.ca', 'https://127.0.0.1', 'https://x.internal/', 'https://user:pass@atlas.ca/'])
    expect(buyerSiteInput.safeParse({ ...site, website: url }).success).toBe(false);
  expect(buyerSiteInput.safeParse({ ...site, ukTraderId: '12' }).success).toBe(false);
});

it('名录超出上限时仍先核实同租户的真实客户，冲突域名不能关联', async () => {
  const rows = Array.from({ length: 65 }, (_, i) => ({ ...row, buyer: 'Atlas Inc ' + i, ref: 'CID-2024-841330-' + i }));
  const trace = groupBuyers(
    { checkedAt, country: 'CA', rows, gaps: [] },
    { product: 'Pumps', reportId: 'report' } as ProcurementWatch,
    [],
    [],
    true,
  );
  const crm = {
    companyId: 'w',
    tenantId: 't',
    countryCode: 'CA',
    profile: {},
    status: 'ACTIVE',
    legalName: 'Atlas Inc 64',
    domain: 'atlas.ca',
  };
  const repo = {
    listCustomers: async () => [crm, { ...crm, domain: 'other.ca' }, { ...crm, legalName: 'Atlas Inc 63', tenantId: 'different' }],
    searchDiscoveryLeads: async () => [],
  };
  await checkBuyerSites(repo as never, { tenantId: 't' } as never, 'w', [trace], {
    fetch: async () => {
      throw Error();
    },
  });
  expect(trace.candidates).toHaveLength(60);
  expect(trace.candidates[0]).toMatchObject({ company: 'Atlas Inc 64', priority: 'HOLD', purchases: { rows: [{ date: '2024' }] } });
  expect(trace.candidates.some((c) => c.company === 'Atlas Inc 63')).toBe(false);
});

const siteRepo = { listCustomers: async () => [], searchDiscoveryLeads: async () => [] };
async function rotate(rows: PurchaseRecord[], round: number, queue: Record<string, number>, previous: SupplyTrace[] = [], pins = 0) {
  const trace = groupBuyers(
    { checkedAt, country: 'CA', rows, gaps: [] },
    { product: 'Pumps', reportId: 'report' } as ProcurementWatch,
    [],
    [],
    true,
  );
  const visits: string[] = [];
  await checkBuyerSites(
    siteRepo as never,
    { tenantId: 't' } as never,
    'w',
    [trace],
    {
      fetch: async () => {
        throw Error();
      },
    },
    {
      queue,
      round,
      previous,
      sites: rows.slice(0, pins).map((r, i) => ({ company: r.buyer, country: 'CA', website: 'https://atlas' + i + '.ca/' })),
      live: [],
      keywords: {},
      lookup: async ({ company }) => {
        visits.push(company);
        return { urls: [] };
      },
    },
  );
  return { visits, trace };
}
it('跨轮换序、重载和看板上限后仍能遍历全部买方，重现记录不重复提醒', async () => {
  const rows = Array.from({ length: 68 }, (_, i) => ({ ...row, buyer: 'Atlas Inc ' + i, ref: 'CID-2024-841330-' + i }));
  let queue = {};
  const names = new Set<string>(),
    seen = new Set<string>();
  for (let i = 0; i < 17; i++) {
    const { trace, visits } = await rotate(rows.reverse(), i, queue);
    expect(trace.candidates).toHaveLength(60);
    expect(trace.siteProgress).toEqual({ total: 68, selected: 4, attempted: (i + 1) * 4, verified: 0 });
    visits.forEach((v) => names.add(v));
    queue = JSON.parse(JSON.stringify(queue));
    historyDiff([], [trace], seen);
    expect(historyDiff([], [trace], seen)).toHaveLength(0);
  }
  expect(names.size).toBe(68);
  expect(Object.keys(queue).every((k) => /^[0-9a-f]{32}$/.test(k))).toBe(true);
  const pinned = await rotate(rows, 0, {}, [], 4);
  expect(pinned.visits).toHaveLength(1);
});
it('加拿大只沿用同一年度同一地址的核实结果', async () => {
  const sample = { ...row, sourceName: 'ISED · Toronto · Ontario · M4C 1B5' };
  const queue = {};
  const { trace } = await rotate([sample], 0, queue);
  Object.assign(trace.candidates[0]!, { identityChecked: true, website, siteCheckedAt: checkedAt });
  const previous = trace.candidates[0]!;
  previous.supplierPages = [
    { label: '采购条款', url: 'https://atlas.ca/terms', checkedAt },
    { label: '其他主体', url: 'https://other.ca/terms', checkedAt },
  ];
  previous.sourcing = {
    checked: [website],
    gaps: [],
    signals: [
      { origin: 'WEBSITE', kind: 'RFQ', url: website, checkedAt, deadline, excerpt: 'Pumps', scope: 'PRODUCT' },
      { origin: 'NOTICE', kind: 'RFQ', url: website, checkedAt, deadline, excerpt: 'Pumps', scope: 'PRODUCT' },
      {
        origin: 'WEBSITE',
        kind: 'RFQ',
        url: website,
        checkedAt: new Date(Date.now() - 3 * 86400000).toISOString(),
        deadline,
        excerpt: 'Pumps',
        scope: 'PRODUCT',
      },
    ],
  };
  const all = [sample, ...Array.from({ length: 4 }, (_, i) => ({ ...sample, buyer: 'B Corp ' + i, ref: 'B-' + i }))];
  const next = await rotate(all, 1, { ...queue }, [trace]);
  expect(next.trace.candidates[0]?.identityChecked).toBe(true);
  expect(next.trace.candidates[0]?.supplierPages).toEqual([previous.supplierPages[0]]);
  expect(next.trace.candidates[0]?.sourcing?.signals).toEqual([previous.sourcing.signals[0]]);
  const moved = await rotate([{ ...sample, sourceName: 'ISED · Toronto · Ontario · M4C 2D5' }, ...all.slice(1)], 1, { ...queue }, [trace]);
  expect(moved.trace.candidates[0]?.identityChecked).toBe(false);
});
it('仅授权同一官网具名采购团队成员进行技术核验，拒绝冒名、项目地址、过期、跨域或风险地址', async () => {
  const member = {
    ...c,
    assurance: [],
    findings: [{ ...c.findings[0]!, authority: 'PROCUREMENT_ROLE' as const, role: 'Purchasing Manager' }],
  };
  const trace = { country: 'CA', reportId: 'r', product: 'Pumps', checkedAt, candidates: [member] } as SupplyTrace;
  const addresses = (t: SupplyTrace) => {
    const buyer = t.candidates[0]!;
    buyer.buyerLink = linkBuyer(buyer, t.country);
    return [...eligibleAddresses([t])];
  };
  expect(addresses(trace)).toEqual([email]);
  const verified = await verifyAddresses([trace], [email, 'else@atlas.ca'], async () => ({
    provider: 'Hunter',
    checkedAt,
    status: 'VALID',
  }));
  expect([...verified.keys()]).toEqual([email]);
  const next = structuredClone(trace);
  bindTeamChecks([next], [trace], verified);
  const review = linkBuyer(next.candidates[0]!, 'CA')!;
  expect(review.team?.[0]?.verification?.status).toBe('VALID');
  expect(review.people).toEqual([]);
  expect(review.contactable).toBe(false);
  for (const patch of [
    { purpose: 'PROJECT' },
    { checkedAt: new Date(Date.now() - 8 * 86400000).toISOString() },
    { sourceUrl: 'https://foreign.ca' },
    { mx: 'UNKNOWN' },
    { countryCode: 'US' },
  ]) {
    const invalid = structuredClone(trace);
    Object.assign(invalid.candidates[0]!.findings[0]!, patch);
    expect(addresses(invalid)).toEqual([]);
  }
  const changed = structuredClone(trace);
  changed.candidates[0]!.findings[0]!.name = 'Other User';
  bindTeamChecks([changed], [next], verified);
  expect(changed.candidates[0]!.teamChecks).toBeUndefined();
  next.candidates[0]!.teamChecks![0]!.verification.status = 'RISKY';
  expect(addresses(next)).toEqual([]);
});
it('企业框架协议不推算下单周期', () => {
  const agreements = Array.from({ length: 5 }, (_, i) => ({
    ...row,
    kind: 'CONTRACT' as const,
    contractBasis: 'AGREEMENT' as const,
    period: undefined,
    supplier: 'Supplier',
    scope: 'PRODUCT' as const,
    ref: 'SEC-' + i,
    date: new Date(Date.now() - (i + 1) * 30 * 86400000).toISOString().slice(0, 10),
  }));
  const history = historyOf(agreements, row.buyer, row.country, []);
  expect(history.rows).toHaveLength(5);
  expect(history.cycle).toBeUndefined();
});
