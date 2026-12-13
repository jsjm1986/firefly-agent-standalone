import { expect, it } from 'vitest';
import { inspectUKAwards } from '../src/intelligence/uk-awards.js';
import type { AwardQuery } from '../src/intelligence/award-types.js';

const buyer = { id: 'GB-FTS-10', name: 'Example Council' };
const supplier = { id: 'GB-FTS-20', name: 'Winners Ltd' };
const loser = { id: 'GB-FTS-30', name: 'Other Ltd' };
const address = { countryName: 'United Kingdom' };
const parties = [
  { ...buyer, roles: ['buyer'], address, details: { url: 'https://buyer.example.org/' } },
  { ...supplier, roles: ['supplier'], address, details: { url: 'https://winners.co.uk/' }, identifier: { id: '00123456' } },
  { ...loser, roles: ['supplier'], address, details: { url: 'https://other.co.uk/' } },
];
const classification = { scheme: 'CPV', id: '35113400', description: 'Protective and safety clothing' };
const tender = { title: 'Supply of industrial pumps', status: 'complete', classification: { scheme: 'CPV', id: '42122000' } };
const award = { id: 'award1', status: 'active', suppliers: [supplier], relatedLots: ['1'] };
const contract = { awardID: award.id, status: 'active', dateSigned: '2025-05-24T23:30:00Z' };
const release = {
  id: '011234-2025',
  ocid: 'ocds-h6vhtk-f01234',
  date: '2025-05-27T21:00:00Z',
  tag: ['award', 'contract'],
  buyer,
  parties,
  tender,
  awards: [award],
  contracts: [contract],
};
const source = 'https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages';
const feed = source + '?stages=award&limit=100';
const query: AwardQuery = {
  country: 'GB',
  buyer: buyer.name,
  product: 'Industrial pumps',
  keyword: '',
  signal: new AbortController().signal,
};
const run = (releases: unknown[], patch: Partial<AwardQuery> = {}) =>
  inspectUKAwards({ ...query, ...patch }, async (url, init) => {
    expect(url).toBe(feed);
    expect(init?.redirect).toBe('error');
    return Response.json({ releases });
  });

it('签约时间按英国当地日期计算，仅保留授标供应商自己的企业网址和注册号', async () => {
  const { links } = await run([release, release]);
  expect(links).toHaveLength(1);
  expect(links[0]).toMatchObject({
    role: 'WINNER',
    match: 'PRODUCT',
    company: supplier.name,
    companyCountry: 'GB',
    companyId: '00123456',
    website: 'https://winners.co.uk/',
    buyer: buyer.name,
    date: '2025-05-25',
    noticeId: release.id,
    url: 'https://www.find-tender.service.gov.uk/Notice/' + release.id,
  });
  expect(links[0]?.excerpt).toContain('industrial pumps');
  expect(links[0]?.excerpt).toContain(supplier.name);
});

it('公告未提供供应商网站、共用采购方域名或网址异常时不冒认网站', async () => {
  for (const url of [
    undefined,
    'http://buyer.example.org',
    'https://untrusted@other.co.uk',
    'http://127.0.0.1/',
    'https://www.publiccontractsscotland.gov.uk/',
  ]) {
    const updated = parties.map((p) => (p.id === supplier.id ? { ...p, details: { url } } : p));
    const out = await run([{ ...release, parties: updated }]);
    expect(out.links).toHaveLength(1);
    expect(out.links[0]?.website).toBeUndefined();
  }
});

it('流标、撤回、主体错配、其他市场、尚未签订的失效合同与未来公告不纳入', async () => {
  const rejected = [
    { ...release, awards: [{ ...award, status: 'unsuccessful' }] },
    { ...release, awards: [{ ...award, status: 'pending' }] },
    { ...release, contracts: [{ ...contract, status: 'cancelled' }] },
    { ...release, awards: [{ ...award, suppliers: [{ ...supplier, name: loser.name }] }] },
    { ...release, parties: parties.map((p) => (p.id === supplier.id ? { ...p, roles: ['tenderer'] } : p)) },
    { ...release, parties: parties.map((p) => (p.id === buyer.id ? { ...p, address: { countryName: 'France' } } : p)) },
    { ...release, id: '../example' },
    { ...release, date: '2100-01-01T00:00:00Z' },
  ];
  for (const row of rejected) expect((await run([row])).links).toEqual([]);
  expect(
    (await run([release, { ...release, id: '011235-2025', date: '2025-05-28T01:00:00Z', tag: ['tenderCancellation'], awards: [] }])).links,
  ).toEqual([]);
});

it('同份公告按标包取证，不把其他标包的中标人归到目标产品', async () => {
  const lots = [
    { id: '1', title: 'Industrial pumps' },
    { id: '2', title: 'Electrical cables' },
  ];
  const second = { ...award, id: 'award2', suppliers: [loser], relatedLots: ['2'] };
  const out = await run([{ ...release, tender: { ...tender, lots }, awards: [award, second] }]);
  expect(out.links.map((l) => l.company)).toEqual([supplier.name]);
});

it('原公告与其他项目的精确分类一致时可用产品缩写，保留真实采购方；同类仅限原买方', async () => {
  const reference = {
    ...release,
    id: '011229-2025',
    ocid: 'ocds-h6vhtk-abc012',
    tag: ['tender'],
    tender: { title: 'Personal Protective Equipment', classification },
    awards: [],
    contracts: [],
  };
  const another = { id: 'GB-FTS-80', name: 'Another Council' };
  const result = {
    ...release,
    tender: { ...tender, title: 'Protective kit and PPE', classification },
    buyer: another,
    parties: [{ ...another, address, roles: ['buyer'] }, ...parties.slice(1)],
  };
  const seen: string[] = [];
  const read: typeof fetch = async (url) => {
    seen.push(String(url));
    return Response.json({ releases: url === feed ? [result] : [reference] });
  };
  const params = { ...query, product: 'Personal Protective Equipment', noticeId: reference.id };
  const out = await inspectUKAwards(params, read);
  expect(seen.sort()).toEqual([feed, source + '/' + reference.id, source + '/' + reference.ocid].sort());
  expect(out.links).toMatchObject([{ buyer: another.name, match: 'PRODUCT' }]);
  result.tender.title = 'Protective outerwear';
  expect((await inspectUKAwards(params, read)).links).toEqual([]);
  result.buyer = buyer;
  result.parties = parties;
  expect((await inspectUKAwards(params, read)).links).toMatchObject([{ buyer: buyer.name, match: 'CATEGORY' }]);
});

it('不跟随站外翻页地址，不泄露产品词，接口故障与未找到记录区分', async () => {
  const requests: string[] = [];
  await inspectUKAwards({ ...query, noticeId: '../secret' }, async (url) => {
    requests.push(String(url));
    return Response.json({ releases: [], links: { next: 'https://untrusted.example/?cursor=x' } });
  });
  expect(requests).toEqual([feed]);
  expect((await inspectUKAwards(query, async () => new Response(null, { status: 503 }))).partial).toBe(true);
  expect((await run([])).partial).toBe(false);
});

it('安全翻页保留公告证据，页面间按公告与供应商去重', async () => {
  const next = feed + '&updatedTo=2025-06-01T00:00:00&cursor=xyz';
  const urls: string[] = [];
  const result = await inspectUKAwards(query, async (url) => {
    urls.push(String(url));
    return Response.json(url === feed ? { releases: [], links: { next } } : { releases: [release, release] });
  });
  expect(urls).toEqual([feed, feed + '&updatedTo=2025-06-01T00%3A00%3A00&cursor=xyz']);
  expect(result.links).toHaveLength(1);
  expect(result.sources?.[0]?.url).toBe(source + '/' + release.id);
});

it('同一采购流程存在无法核对的更正时，不沿用原中标人', async () => {
  const result = await run([release, { ocid: release.ocid, tag: ['awardUpdate'] }]);
  expect(result.partial).toBe(true);
  expect(result.links).toEqual([]);
});
