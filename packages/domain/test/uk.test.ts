import { expect, it } from 'vitest';
import { inspectUK } from '../src/intelligence/uk.js';

const now = () => Date.parse('2026-06-01T11:00:00Z');
const scope = { countryCode: 'GB', product: 'Industrial pumps' };
const buyer = { name: 'Example Council', id: 'GB-FTS-234' };
const party = {
  ...buyer,
  roles: ['buyer'],
  address: { countryName: 'United Kingdom' },
  contactPoint: { name: 'Alex Smith', email: 'alex.smith@example.org' },
};
const other = { name: 'Review Body', id: 'GB-FTS-567', roles: ['reviewBody'], contactPoint: { email: 'procurement@example.net' } };
const tender = { title: 'Supply of industrial pumps', status: 'active', tenderPeriod: { endDate: '2026-06-14T23:30:00Z' } };
const notice = {
  id: '001234-2026',
  ocid: 'ocds-h6vhtk-00f123',
  date: '2026-05-16T23:35:00Z',
  tag: ['tender'],
  tender,
  buyer,
  parties: [other, party],
};
const relevance = (s: string) => (/industrial pumps/i.test(s) ? ('PRODUCT' as const) : null);
const inspect = (releases: unknown[], more = false) =>
  inspectUK(
    scope,
    async (input, init) => {
      if (String(input) === 'https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages/' + notice.ocid)
        return Response.json({ releases });
      expect(String(input)).toBe('https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages?stages=tender&limit=100');
      expect(init?.redirect).toBe('error');
      return Response.json({ releases, links: more ? { next: 'https://untrusted.example/?cursor=1' } : {} });
    },
    now,
    relevance,
    async () => {},
  );

it('英国官方公告按当地日期和买方身份取证，买方项目联络人不能升级为采购决策人', async () => {
  const result = await inspect([notice, notice], true);
  expect(result.status).toBe('PARTIAL');
  expect(result.notices).toHaveLength(1);
  expect(result.notices[0]).toMatchObject({
    provider: 'UK',
    countryCode: 'GB',
    buyerName: 'Example Council',
    sourceUrl: 'https://www.find-tender.service.gov.uk/Notice/001234-2026',
    publishedAt: '2026-05-17',
    stage: 'NOTICE',
    submissionDeadline: '2026-06-15',
    relevance: 'PRODUCT',
    projectContacts: [{ kind: 'PERSON_EMAIL', email: 'alex.smith@example.org', purpose: 'PROJECT_ONLY', authority: 'PROJECT_CONTACT' }],
  });
  expect(result.notices[0]?.contact).toBeUndefined();
});

it('最新采购结果撤销了原公告，或跨阶段核对失败时，不保留投标入口', async () => {
  const latest = {
    ...notice,
    id: '001235-2026',
    date: '2026-05-19T00:00:00Z',
    tag: ['award', 'contract'],
    tender: { ...tender, status: 'cancelled' },
    awards: [{ status: 'unsuccessful' }],
  };
  for (const result of [Response.json({ releases: [latest, notice] }), new Response(null, { status: 503 })]) {
    const out = await inspectUK(
      scope,
      async (input) => (String(input).endsWith(notice.ocid) ? result : Response.json({ releases: [notice] })),
      now,
      relevance,
      async () => {},
    );
    expect(out.notices[0]?.stage).toBe(result.ok ? 'CANCELLED' : 'UNKNOWN');
    expect(out.notices[0]?.projectContacts).toBeUndefined();
    if (!result.ok) expect(out.issue).toBe('HTTP');
  }
});

it('项目人名和采购公邮拆分，不猜测个人地址或采纳不相干的账户', async () => {
  const withEmail = (email: string) =>
    inspect([{ ...notice, parties: [other, { ...party, contactPoint: { name: 'Alex Smith', email } }] }]);
  const shared = await withEmail('procurement@example.org');
  const findings = shared.notices[0]?.projectContacts;
  expect(findings?.map((f) => [f.kind, f.name, f.email, f.purpose])).toEqual([
    ['PERSON', 'Alex Smith', undefined, 'PROJECT_ONLY'],
    ['ROLE_EMAIL', undefined, 'procurement@example.org', 'PROJECT_ONLY'],
  ]);
  for (const email of ['alex.jones@example.org', 'noreply@example.org', 'procurement.support@example.org']) {
    expect((await withEmail(email)).notices[0]?.projectContacts?.map((f) => f.kind)).toEqual(['PERSON']);
  }
});

it('同一项目撤销覆盖原招标，英国时间截止日当天不忽略具体时间，未知期限不提供联系入口', async () => {
  const latest = { ...notice, id: '001235-2026', date: '2026-05-23T12:00:00Z', tag: ['tenderCancellation'] };
  const closed = {
    ...notice,
    id: '001236-2026',
    ocid: 'ocds-h6vhtk-00f124',
    tender: { ...tender, tenderPeriod: { endDate: '2026-06-01T11:59:00+01:00' } },
  };
  const unknown = { ...notice, id: '001237-2026', ocid: 'ocds-h6vhtk-00f125', tender: { ...tender, tenderPeriod: undefined } };
  const planning = { ...notice, id: '001238-2026', ocid: 'ocds-h6vhtk-00f126', tag: ['planning'] };
  const result = await inspect([latest, notice, closed, unknown, planning]);
  expect(result.notices.map((n) => [n.stage, n.projectContacts])).toEqual([
    ['CANCELLED', undefined],
    ['CLOSED', undefined],
    ['UNKNOWN', undefined],
    ['UNKNOWN', undefined],
  ]);
});

it('检查标包需求，分类目录仅给同品类证据，忽略供应商名称、排除项、外地买方与未来公告', async () => {
  const unrelated = { ...tender, title: 'Water system', description: 'Supply excluding industrial pumps.' };
  const invalid = [
    { ...notice, tender: unrelated, description: 'Industrial pumps' },
    { ...notice, parties: [other] },
    { ...notice, parties: [{ ...party, roles: ['supplier'] }] },
    { ...notice, parties: [{ ...party, address: { countryName: 'Italy' } }] },
    { ...notice, date: '2026-08-11T00:00:00Z' },
  ];
  for (const row of invalid) expect((await inspect([row])).status).toBe('EMPTY');
  const lots = { ...notice, tender: { ...unrelated, lots: [{ title: 'Industrial pumps' }] } };
  expect((await inspect([lots])).notices[0]?.relevance).toBe('PRODUCT');
  const classified = {
    ...notice,
    tender: {
      ...unrelated,
      description: '',
      items: [
        {
          additionalClassifications: [{ scheme: 'CPV', id: '42122000', description: 'Industrial pumps' }],
        },
      ],
    },
  };
  expect((await inspect([classified])).notices[0]?.relevance).toBe('CATEGORY');
});

it('来源、编号与接口结构异常不解释为没有需求', async () => {
  expect(await inspect([{ ...notice, id: '../999999-2026' }])).toMatchObject({ status: 'UNAVAILABLE', issue: 'FORMAT' });
  expect(await inspectUK(scope, async () => new Response(null, { status: 503 }), now, relevance)).toMatchObject({
    status: 'UNAVAILABLE',
    issue: 'HTTP',
  });
  expect(await inspectUK(scope, async () => Response.json({}), now, relevance)).toMatchObject({ status: 'UNAVAILABLE', issue: 'FORMAT' });
  expect(
    await inspectUK(
      { ...scope, countryCode: 'US' },
      async () => {
        throw Error();
      },
      now,
      relevance,
    ),
  ).toMatchObject({ status: 'UNSUPPORTED_COUNTRY' });
});

it('公告明确只能走平台、或同项目存在未解析更新时，不给出直接邮箱', async () => {
  const restricted = await inspect([
    { ...notice, description: 'All clarification requests must be submitted through Public Contracts Scotland.' },
  ]);
  expect(restricted.notices[0]?.stage).toBe('NOTICE');
  expect(restricted.notices[0]?.projectContacts).toBeUndefined();
  const partial = await inspect([notice, { ocid: notice.ocid, tag: ['tenderUpdate'] }]);
  expect(partial).toMatchObject({ status: 'PARTIAL', issue: 'FORMAT', notices: [{ stage: 'UNKNOWN' }] });
  expect(partial.notices[0]?.projectContacts).toBeUndefined();
});

it('采购需求词不能由跨段背景拼凑，保留品类线索且允许单复数变化', async () => {
  const { createPublicProcurement } = await import('../src/intelligence/public-procurement.js');
  const read = async (description: string) => {
    const data = { ...notice, tender: { ...tender, title: 'Regional programme', description } };
    const trade = createPublicProcurement(
      async () => Response.json({ releases: [data] }),
      now,
      async () => {},
    );
    return (await trade.inspect({ countryCode: 'GB', product: 'transport services' })).notices[0]?.relevance;
  };
  expect(await read('Services must comply with Department for Transport requirements')).toBe('CATEGORY');
  expect(await read('We require a transport service for staff')).toBe('PRODUCT');
});
