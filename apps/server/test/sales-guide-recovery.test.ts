import { expect, it } from 'vitest';
import { publicUseProposal } from '../src/workflows/profile-readiness.js';
import { priorCompanySites, traceSupply } from '../src/workflows/supply-chain.js';
import { buyerTimeline } from '../src/workflows/buyer-timeline.js';
import type { Claim } from '../src/db/types.js';
import { pendingProfileQuestion } from '../src/workflows/profile-clarification.js';
it('只建议独立公开版本，保留内部主张及限制条件', async () => {
  const product = '数据分析服务';
  const fact = {
    category: 'PRODUCT',
    product,
    claimText: product,
    evidenceSourceId: 'source',
    evidenceExcerpt: product,
    status: 'APPROVED',
    sensitive: false,
  } as Claim;
  const use = {
    ...fact,
    category: 'APPLICATION',
    sensitive: true,
    claimText: product + '用于500GB数据集的统计分析',
    evidenceExcerpt: product + '用于500GB数据集的统计分析',
  };
  expect(publicUseProposal([fact, use], product)).toBe(product + '用于数据集的统计分析');
  const waiting: Claim[] = [];
  const repository = {
    listCompanyClaims: async () => [fact, use],
    listWorkspaceRecords: async () => [],
    getLatestProfile: async () => ({ id: 'profile', profile: {} }),
    listClaims: async () => waiting,
  };
  const ask = () => pendingProfileQuestion(repository as never, {} as never, 'company', { preferredProduct: product });
  expect(await ask()).toMatchObject({ field: 'application', proposedUse: product + '用于数据集的统计分析' });
  waiting.push({ ...use, sensitive: false, status: 'PENDING' });
  expect((await ask())?.proposedUse).toBeUndefined();
  expect(use.sensitive).toBe(true);
  expect(publicUseProposal([fact, { ...use, claimText: product + '仅用于500GB数据集的分析' }], product)).toBeUndefined();
  expect(publicUseProposal([fact, { ...use, sensitive: false }], product)).toBeUndefined();
});
it('目录仅按同登记号和主体回读，不携带历史权限或站外网址', () => {
  const entity = {
    companyId: '356',
    company: 'Civic Supplies',
    identityChecked: true,
    website: 'https://civic.example.org',
    findings: [
      { kind: 'PERSON', sourceUrl: 'https://civic.example.org/teams' },
      { kind: 'ROLE_EMAIL', sourceUrl: 'https://other.example.org/profile' },
    ],
  };
  const group = { country: 'GB', product: 'services', reportId: 'new' };
  const watch = { history: [{ ...group, reportId: 'old', candidates: [entity] }] };
  expect(priorCompanySites(watch as never, group as never, entity as never)).toEqual([entity.website, entity.findings[0]!.sourceUrl]);
  expect(priorCompanySites(watch as never, group as never, { ...entity, companyId: '357' } as never)).toEqual([]);
});
it('末次截标之后继续查授标，保留为历史供货关系', async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const n = {
    noticeId: 'GB-3',
    country: 'GB',
    buyer: 'Civic Services',
    product: 'IT support',
    reportId: 'rep',
    stage: 'closed',
    deadline: day,
    title: 'IT support',
    url: 'https://uk.example.org/news',
  };
  const read = async ({ buyer }: { buyer: string }) => ({
    links:
      buyer === n.buyer
        ? [
            {
              company: 'Services Ltd',
              buyer,
              companyId: '5768',
              companyCountry: 'GB',
              title: n.title,
              noticeId: n.noticeId,
              role: 'WINNER',
              date: day,
              url: n.url,
              excerpt: 'Civic Services awarded Services Ltd',
              match: 'PRODUCT',
            },
          ]
        : [],
    partial: false,
  });
  const { supply } = await traceSupply({} as never, {} as never, 'org', { deepSearch: true } as never, [n as never], [], {}, read as never);
  expect(supply[0]?.basis).toBe('HISTORY');
  const events = buyerTimeline({ signals: [], supply, checkedAt: new Date().toISOString() } as never)[0]!.events;
  expect(events.some((e) => e.kind === 'AWARD')).toBe(true);
  expect(events.some((e) => e.kind === 'DEMAND')).toBe(false);
});
