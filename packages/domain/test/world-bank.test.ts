import { expect, it } from 'vitest';
import { createPublicProcurement } from '../src/intelligence/public-procurement.js';
import { inspectWorldBank } from '../src/intelligence/world-bank.js';

const now = () => Date.parse('2026-12-12T00:00:00Z');
const notice = {
  id: 'OP00478072',
  project_ctry_name: 'Mozambique',
  noticedate: '01-Dec-2026',
  submission_deadline_date: '12-Jan-2027',
  notice_type: 'Request for Bids',
  notice_status: 'Published',
  contact_name: 'Ana Silva',
  contact_email: 'ana.silva@utility.org',
  contact_organization: 'Utility Ltd',
  bid_description: 'Supply of Insulators',
  notice_text: 'Supply of porcelain insulators. Contact email procurement.office@utility.org.',
};
const scope = { countryCode: 'MZ', product: '钢化玻璃绝缘子' };
it('保留同类物料和标书咨询入口，按国家、项目、截止时间、取消与规格判断', async () => {
  const rows = [
    notice,
    notice,
    { ...notice, id: 'OP00478073', project_ctry_name: 'Brazil' },
    { ...notice, id: 'OP00478074', noticedate: '01-Jan-2027' },
    { ...notice, id: 'OP00478075', notice_status: 'Cancelled' },
    { ...notice, id: 'OP00478076', submission_deadline_date: '01-Dec-2026' },
    { ...notice, id: 'OP00478077', contact_name: '', bid_description: 'Supply of 120 kN tempered glass insulators', notice_text: '' },
  ];
  const read: typeof fetch = async () => Response.json({ total: 41, procnotices: rows });
  const result = await inspectWorldBank(
    scope,
    read,
    now,
    (s) => (s.includes('glass') ? 'PRODUCT' : null),
    async () => {},
  );
  expect(result.status).toBe('PARTIAL');
  expect(result.notices.map((n) => [n.stage, n.relevance, n.projectContacts?.length])).toEqual([
    ['NOTICE', 'CATEGORY', 2],
    ['CANCELLED', 'CATEGORY', undefined],
    ['CLOSED', 'CATEGORY', undefined],
    ['NOTICE', 'PRODUCT', undefined],
  ]);
  expect(result.notices[0]?.projectContacts?.[0]).toMatchObject({
    kind: 'PERSON_EMAIL',
    purpose: 'PROJECT_ONLY',
    email: 'ana.silva@utility.org',
  });
  expect(result.notices[0]?.projectContacts?.[1]?.role).toBe('招标咨询，限本项目');
  const reader = createPublicProcurement(
    async () => Response.json({ procnotices: rows.map((r) => ({ ...r, notice_text: '', contact_email: '' })) }),
    now,
  );
  expect((await reader.inspectProjects(scope)).notices.at(-1)?.relevance).toBe('PRODUCT');
  expect((await reader.inspectProjects({ ...scope, product: '钢化玻璃绝缘子 160kN' })).notices.at(-1)?.relevance).toBe('CATEGORY');
});
it('投标人名称与排除条款不作为采购需求，故障与空结果分开', async () => {
  const row = {
    ...notice,
    bid_description: 'Supply of generators',
    notice_text: 'Evaluated bid price ACME Pumps. Supply excluding pumps.',
  };
  const reader = createPublicProcurement(async () => Response.json({ procnotices: [row] }), now);
  expect((await reader.inspectProjects({ ...scope, product: 'pumps' })).status).toBe('EMPTY');
  expect((await createPublicProcurement(async () => new Response(null, { status: 503 }), now).inspectProjects(scope)).status).toBe(
    'UNAVAILABLE',
  );
});
