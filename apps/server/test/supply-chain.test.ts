import { describe, it, expect, vi } from 'vitest';
import { supplySummary, type ProcurementClue, type SupplyTrace, type SupplyEvidence } from '@firefly/shared';
import { chainSource, demandGroups, routeSuppliers, supplyDiff, traceSupply } from '../src/workflows/supply-chain.js';

const today = '2026-12-12',
  now = Date.parse(today);
const group = {
  buyer: 'Public Care Network',
  country: 'GB',
  product: 'translation services',
  reportId: 'test',
  demands: [{ noticeId: 'AB-1', url: 'https://buyer.example/tender', title: 'translation services', deadline: '2027-01-01' }],
};
const a: SupplyEvidence = {
  company: 'Service Co',
  companyCountry: 'GB',
  companyId: '1234',
  origin: 'PUBLIC',
  role: 'WINNER',
  path: 'BUYER',
  buyer: group.buyer,
  url: 'https://record.example/1',
  date: '2026-11-30',
  noticeId: 'OLD-1',
  title: 'Translation',
  excerpt: 'Independent supplier for translation',
  match: 'PRODUCT',
};
const n: ProcurementClue = {
  ...group,
  ...group.demands[0]!,
  stage: 'deadline',
  checked: today,
  published: today,
  note: '',
  excerpt: 'Public Care Network',
};
const trace = (items: SupplyEvidence[]): SupplyTrace => ({
  ...group,
  candidates: routeSuppliers(group, items, now),
  gaps: [],
  sources: [],
  checkedAt: today,
});

describe('从公开需求到供应链企业', () => {
  it('同一买方多标包合并，排除背景、截止与取消，保留跨产品的市场边界', () => {
    const groups = demandGroups(
      [
        n,
        { ...n, url: n.url + '2', noticeId: '2' },
        { ...n, buyer: 'Other', stage: 'context' },
        { ...n, stage: 'closed', buyer: 'Cancelled' },
        { ...n, buyer: 'Old', deadline: today },
        { ...n, reportId: 'else', product: 'training' },
      ],
      today,
    );
    expect(groups).toHaveLength(2);
    expect(groups[0]!.demands).toHaveLength(2);
  });
  it('不能串联同名异号主体、跨市场同号、自己中标自己及外部伪造的岗位', () => {
    const rows = routeSuppliers(
      group,
      [
        a,
        { ...a, companyId: '4567' },
        { ...a, companyCountry: 'US' },
        { ...a, company: group.buyer },
        { ...a, company: 'Forged', date: '2030-10-04' },
      ],
      now,
    );
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.priority === 'HOLD')).toHaveLength(2);
    const { path, origin, ...data } = a;
    const ref = { ...data, country: 'GB', project: 'AB-1' };
    expect(chainSource.safeParse(ref).success).toBe(true);
    for (const extra of [
      { url: 'https://127.0.0.1' },
      { website: 'javascript:bad' },
      { findings: [] },
      { registry: {} },
      { url: 'https://' },
    ])
      expect(chainSource.safeParse({ ...ref, ...extra }).success).toBe(false);
  });
  it('相同登记号及多行品项去重，同类中标或单一外部来源均不证明当期采购', () => {
    const other = { ...a, buyer: 'Elsewhere', noticeId: 'AB-1', match: 'CATEGORY' as const };
    const sameId = { ...other, company: 'Service Co Ltd', url: a.url + '2' };
    const view = trace([other, sameId, other]);
    expect(view.candidates).toHaveLength(1);
    expect(view.candidates[0]).toMatchObject({ priority: 'CHECK', evidence: [{ path: 'RELATED' }, { path: 'RELATED' }] });
    expect(trace([{ ...a, origin: 'REFERENCE' }]).candidates[0]?.priority).toBe('CHECK');
    expect(trace([{ ...a, noticeId: 'AB-1', match: 'CATEGORY' }]).candidates[0]?.priority).toBe('CHECK');
    expect(supplySummary([{ ...view, stale: true }]).companies).toBe(0);
    expect(supplyDiff([view], [view])).toEqual([]);
    expect(supplyDiff([], [view])[0]?.kind).toBe('SUPPLY');
  });
  it('对直接中标企业再查一次上游，只保留它购买的记录，阻断回环并保留接口缺口', async () => {
    const nowDate = Date.now(),
      future = new Date(nowDate + 86400000 * 9).toISOString().slice(0, 10);
    const first = { ...a, date: new Date(nowDate - 86400000).toISOString().slice(0, 10) };
    const read = vi
      .fn()
      .mockResolvedValueOnce({ links: [first] })
      .mockResolvedValueOnce({
        partial: true,
        links: [
          { ...first, company: 'Other Supplier', companyId: '900', buyer: a.company, noticeId: 'C2' },
          { ...first, company: 'Wrong buyer supplier', companyId: '901', buyer: 'Other buyer', noticeId: 'C3' },
          { ...first, company: group.buyer, companyId: '902', buyer: a.company, noticeId: 'C4' },
        ],
      });
    const { supply } = await traceSupply({} as never, {} as never, 'c', {} as never, [{ ...n, deadline: future }], [], {}, read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(supply[0]!.candidates).toHaveLength(2);
    expect(supply[0]!.candidates.find((c) => c.companyId === a.companyId)?.sourcing?.signals).toMatchObject([
      { origin: 'CONTRACT', kind: 'OUTSOURCE' },
    ]);
    expect(supply[0]!.candidates.find((c) => c.companyId === '900')?.sourcing?.signals).toEqual([]);
    expect(supply[0]!.candidates.find((c) => c.companyId === '900')?.evidence[0]).toMatchObject({ path: 'UPSTREAM', via: a.company });
    expect(supply[0]!.gaps.join('')).toContain('上游');
  });
});
it('多包按各自编号检索，查询中断后保留历史企业，旧联系方式不纳入统计', async () => {
  const today = Date.now(),
    future = new Date(today + 9 * 86400000).toISOString().slice(0, 10);
  const demands = [
    { ...n, deadline: future },
    { ...n, noticeId: 'AB-2', url: n.url + '2', deadline: future },
  ];
  const read = vi
    .fn()
    .mockResolvedValueOnce({ links: [] })
    .mockResolvedValueOnce({
      links: [{ ...a, role: 'BIDDER', noticeId: 'AB-2', date: new Date(today - 86400000).toISOString().slice(0, 10) }],
    });
  const first = await traceSupply({} as never, {} as never, 'c', {} as never, demands, [], {}, read);
  expect(read.mock.calls.map((c) => c[0].noticeId)).toEqual(['AB-1', 'AB-2']);
  expect(first.supply[0]?.candidates[0]?.evidence[0]?.path).toBe('PROJECT');
  const gone = await traceSupply({} as never, {} as never, 'c', first as never, demands, [], {}, async () => {
    throw Error('offline');
  });
  expect(gone.supply.some((t) => t.stale && t.candidates.length === 1)).toBe(true);
  expect(supplySummary(gone.supply).companies).toBe(0);
});
it('联网检索只有在开启后才运行，模型提出的未引用网站和无法逐字核对的关系不入表', async () => {
  const future = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10);
  const signal = { ...n, deadline: future };
  const link = {
    company: 'Data Labs',
    buyer: group.buyer,
    country: 'GB',
    project: 'AB-1',
    role: 'SUBCONTRACTOR',
    title: 'Translation service',
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    noticeId: '418',
    url: 'https://contract.example/item',
    excerpt: 'Public Care Network subcontracted Data Labs',
    website: 'https://unlisted.example/',
  };
  const searchSupply = vi.fn(async () => ({
    outputText: JSON.stringify({ links: [link, { ...link, company: 'Fictitious Labs' }] }),
    sourceUrls: new Set([link.url]),
  }));
  const fetch = vi.fn(async () => ({ text: link.excerpt, canonicalUrl: link.url }));
  const scan = (deepSearch: boolean) =>
    traceSupply(
      { searchDiscoveryLeads: async () => [] } as never,
      {} as never,
      'c',
      { deepSearch } as never,
      [signal],
      [],
      {},
      undefined,
      { fetch } as never,
      { searchSupply } as never,
    );
  expect((await scan(false)).supply[0]?.candidates).toEqual([]);
  expect(searchSupply).not.toHaveBeenCalled();
  const view = await scan(true);
  expect(view.supply[0]?.candidates).toHaveLength(1);
  expect(view.supply[0]?.candidates[0]).toMatchObject({ company: 'Data Labs', priority: 'CHECK', identityChecked: false });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rechecks public award lines without opening a fictional tender or joining other items or subsidiaries', async () => {
  const date = new Date().toISOString().slice(0, 10);
  const noticeId = '12345678901234-1-000012/2026';
  const url = 'https://dadosabertos.compras.gov.br/items?idCompraItem=1234567890123456';
  const link = { ...a, match: 'CATEGORY' as const, date, noticeId, url, companyCountry: 'BR', companyId: '43212345678910' };
  const record = {
    kind: 'AWARD',
    origin: 'PUBLIC',
    country: 'BR',
    date,
    ref: noticeId + ' #1',
    buyer: group.buyer,
    buyerId: '12345678901234',
    supplier: link.company,
    supplierId: link.companyId,
    scope: 'PRODUCT',
    awardLine: { itemId: '1234567890123456' },
  };
  const reader = vi.fn(async () => ({
    partial: false,
    links: [link, { ...link, companyId: '43212345678911' }, { ...link, url: url + '7' }, { ...link, company: 'Other supplier' }],
  }));
  const run = (r: unknown) =>
    traceSupply(
      {} as never,
      {} as never,
      'c',
      { reportId: 'test', product: 'translation services', countries: ['BR'], deepSearch: true } as never,
      [],
      [],
      {},
      reader,
      undefined,
      undefined,
      [r as never],
    );
  const data = await run(record);
  expect(data.supply[0]?.demands).toEqual([]);
  expect(data.supply[0]?.basis).toBe('HISTORY');
  expect(data.supply[0]?.candidates).toHaveLength(1);
  expect(data.supply[0]?.candidates[0]?.evidence).toHaveLength(1);
  expect(data.supply[0]?.candidates[0]?.evidence[0]?.path).toBe('BUYER');
  expect(supplyDiff([], data.supply)[0]?.url).toBe(url);
  expect((await run({ ...record, origin: 'DOCUMENT' })).supply).toHaveLength(0);
  expect((await run({ ...record, scope: 'CATEGORY' })).supply).toHaveLength(0);
  expect(reader).toHaveBeenCalledTimes(2);
  expect(reader).toHaveBeenNthCalledWith(1, expect.objectContaining({ noticeId, buyer: group.buyer }));
  expect(reader).toHaveBeenNthCalledWith(2, expect.objectContaining({ buyerRegistration: link.companyId, buyer: link.company }));
});

it('keeps a model domain suggestion off the original award and rechecks the established site separately', async () => {
  const signal = { ...n, deadline: new Date(Date.now() + 86400000 * 5).toISOString().slice(0, 10) };
  const alternative = 'https://unrelated.example/about';
  const known = 'https://verified.example/';
  const link = { ...a, date: new Date(Date.now() - 86400000).toISOString().slice(0, 10) };
  const searchSupply = async () => ({
    outputText: JSON.stringify({
      links: [{ project: signal.noticeId, country: signal.country, company: link.company, website: alternative }],
    }),
    sourceUrls: new Set([alternative]),
  });
  const fetch = vi.fn(async (url: string) => ({ text: '', canonicalUrl: url }));
  const repo = {
    searchDiscoveryLeads: async () => [
      {
        lead: {
          tenantId: 'tenant',
          countryCode: 'GB',
          legalName: link.company,
          domain: 'verified.example',
          profile: {},
          evidence: [{ evidenceType: 'ENTITY_IDENTITY', verifiedAt: '2026-01-01', sourceUrl: known }],
        },
        modelMode: 'live',
      },
    ],
  };
  const out = await traceSupply(
    repo as never,
    { tenantId: 'tenant' } as never,
    'c',
    { deepSearch: true } as never,
    [signal],
    [],
    {},
    async () => ({ links: [link], partial: false }),
    { fetch } as never,
    { searchSupply } as never,
  );
  expect(out.supply[0]?.candidates[0]?.evidence[0]?.website).toBeUndefined();
  expect(out.supply[0]?.gaps.join()).toContain('其他域名待核');
  expect(fetch.mock.calls.some(([url]) => url.startsWith(alternative))).toBe(false);
});
