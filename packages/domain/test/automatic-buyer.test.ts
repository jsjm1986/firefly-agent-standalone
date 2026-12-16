import { it, expect, vi } from 'vitest';
import { siteLookup } from '../src/intelligence/buyer-sites.js';
import { ukContractReader } from '../src/intelligence/uk-awards.js';

const scope = { country: 'GB', company: 'Atlas Research', signal: new AbortController().signal, deep: false };
const org = {
  status: 'active',
  locations: [{ geonames_details: { country_code: 'GB' } }],
  names: [{ types: ['label'], value: scope.company }],
  domains: ['atlas.co.uk'],
  links: [{ type: 'website', value: 'https://www.atlas.co.uk/' }],
};
it('官网候选必须匹配国家与全名，同名冲突不猜测，默认不联网补查', async () => {
  const searchWeb = vi.fn(async () => []);
  const run = (items: unknown[]) => siteLookup(async () => Response.json({ items }), { searchWeb })(scope);
  expect((await run([org])).urls).toEqual(['https://www.atlas.co.uk/']);
  expect((await run([org, org])).urls).toEqual([]);
  expect((await run([{ ...org, locations: [{ geonames_details: { country_code: 'DE' } }] }])).urls).toEqual([]);
  expect(searchWeb).not.toHaveBeenCalled();
});
it('只采同站公开团队页，旧资料、异域与登录页不作为官网目录', async () => {
  const searchWeb = vi.fn(async () =>
    [
      'https://atlas.co.uk/procurement/team',
      'https://other.org/procurement',
      'https://atlas.co.uk/team/old.pdf',
      'https://atlas.co.uk/procurement/login',
    ].map((url) => ({ url, title: 'Procurement staff', snippet: '', summary: '', authority: 0, rerankScore: 1 })),
  );
  const lookup = siteLookup(async () => Response.json({ items: [org] }), { searchWeb });
  expect((await lookup({ ...scope, deep: true })).urls).toEqual(['https://www.atlas.co.uk/', 'https://atlas.co.uk/procurement/team']);
});
const buyer = { id: 'GB-ABC-45', name: 'Atlas Research' },
  supplier = { id: 'GB-S-20', name: 'Jane Technologies Ltd' };
const signed = {
  id: '000001-2025',
  ocid: 'ocds-h6vhtk-abc123',
  tag: ['award', 'contract'],
  date: '2025-09-02T12:00:00Z',
  buyer,
  parties: [
    {
      ...buyer,
      roles: ['buyer'],
      address: { country: 'GB' },
      details: { url: 'https://atlas.co.uk' },
      contactPoint: { name: 'Pam Ray', email: 'pam@atlas.co.uk' },
    },
    { ...supplier, roles: ['supplier'], address: { country: 'GB' } },
  ],
  tender: { title: 'Accounting Software' },
  awards: [{ id: 'a', status: 'active', suppliers: [supplier] }],
  contracts: [
    {
      id: 'c',
      awardID: 'a',
      status: 'active',
      dateSigned: '2025-09-01',
      period: { endDate: '2027-04-02T00:00:00Z' },
      value: { amount: 36000, currency: 'GBP' },
    },
  ],
};
const request = { ...scope, product: 'software', keyword: 'software' };
it('从签约原文反查买卖方、日期、金额与咨询渠道，重复发布不重复计单，不向公开服务发送产品或买方', async () => {
  const f = vi.fn(async (u: RequestInfo | URL) => {
    expect(String(u)).not.toMatch(/atlas|software/i);
    return Response.json({ releases: [signed] });
  });
  const read = ukContractReader(f);
  expect((await read(request)).rows).toEqual([
    expect.objectContaining({
      buyer: buyer.name,
      supplier: supplier.name,
      kind: 'CONTRACT',
      date: '2025-09-01',
      amount: 36000,
      contractEnd: '2027-04-02',
      projectContact: { name: 'Pam Ray', email: 'pam@atlas.co.uk' },
    }),
  ]);
  expect((await read({ ...request, product: 'glass', keyword: 'glass' })).rows).toEqual([]);
  expect(f).toHaveBeenCalledTimes(2);
});
it('排除未签、已撤、多人联合或项目号不一致的记录，描述提到产品仅作为品类参考', async () => {
  const get = async (...releases: unknown[]) => (await ukContractReader(async () => Response.json({ releases }))(request)).rows;
  for (const patch of [{ dateSigned: undefined }, { status: 'cancelled' }, { awardID: 'wrong' }, { dateSigned: '2025-09-03' }])
    expect(await get({ ...signed, contracts: [{ ...signed.contracts[0], ...patch }] })).toEqual([]);
  expect(await get({ ...signed, awards: [{ ...signed.awards[0], suppliers: [supplier, supplier] }] })).toEqual([]);
  expect(await get(signed, { ...signed, date: '2025-09-03T00:00:00Z', tag: ['contractTermination'] })).toEqual([]);
  expect((await get({ ...signed, tender: { title: 'Consulting', description: 'Includes software.' } }))[0]?.scope).toBe('CATEGORY');
});

it('长名录里的采购总监与认证后缀、分行座机和邮箱保持同卡，不能挪用其他人的邮箱', async () => {
  const { linkedContactFindings } = await import('../src/research/procurement-research.js');
  const url = 'https://atlas.co.uk/procurement/contacts/';
  const check = (name: string) =>
    linkedContactFindings(
      {
        canonicalUrl: url,
        title: 'Procurement contacts',
        text:
          'Alex Terry\nProcurement Manager\n'.repeat(14) +
          'Maya Ross MCIPS, Chartered Procurement and Supply Professional\nDirector of Procurement\n0117 42 82690\n' +
          name +
          '@atlas.co.uk',
      },
      url,
      'GB',
      true,
    );
  expect(
    check('maya.ross').some((f) => f.name === 'Maya Ross' && f.email === 'maya.ross@atlas.co.uk' && f.authority === 'PURCHASING_HEAD'),
  ).toBe(true);
  expect(check('alex.terry').some((f) => f.name === 'Maya Ross' && f.email)).toBe(false);
});

it('只归属同卡采购经理邮箱，不提升为采购负责人', async () => {
  const { linkedContactFindings } = await import('../src/research/procurement-research.js');
  const url = 'https://atlas.co.uk/procurement/contacts/';
  const team = linkedContactFindings(
    {
      canonicalUrl: url,
      title: 'Procurement contacts',
      text: 'Maya Ross MCIPS\nSenior Procurement Manager\n0117 42 82690 maya.ross@atlas.co.uk',
    },
    url,
    'GB',
    true,
  );
  expect(team.find((f) => f.kind === 'PERSON_EMAIL')).toMatchObject({
    name: 'Maya Ross',
    authority: 'PROCUREMENT_ROLE',
    email: 'maya.ross@atlas.co.uk',
  });
});

it('第二次同站搜索获得的采购团队页优先于普通介绍页，不占用官网主体入口', async () => {
  const urls = ['https://atlasresearch.com/contact', 'https://atlasresearch.com/team', 'https://atlasresearch.com/procurement/team'];
  const searchWeb = vi.fn(async ({ query }: { query: string }) =>
    (query.startsWith('site:') ? urls.slice(2) : urls.slice(0, 2)).map((url) => ({
      url,
      title: 'Atlas Research team',
      snippet: '',
      summary: '',
      authority: 0,
      rerankScore: 1,
    })),
  );
  const lookup = siteLookup(async () => Response.json({ items: [], search: [] }), { searchWeb });
  expect((await lookup({ ...scope, deep: true })).urls).toEqual(['https://atlasresearch.com/', urls[2], urls[0]]);
});
