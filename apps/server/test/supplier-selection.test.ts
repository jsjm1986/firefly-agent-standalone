import { it, expect } from 'vitest';
import { purchaseAgenda, trailSchema, supplyTrails } from '../src/workflows/purchase-trails.js';
import { purchaseCheck, candidateConditions } from '../src/workflows/purchase-check.js';
const today = '2026-12-20',
  country = 'MX',
  product = 'translation services',
  buyer = 'Agency',
  url = 'https://office.example/terms';
const base = { country, product, buyer, url, date: today };
const offer = (detail: string, ref = 'A1') => trailSchema.parse({ ...base, ref, detail, kind: 'CONDITION', gate: 'QUALIFICATION' });
const notice = trailSchema.parse({ ...base, kind: 'NOTICE', ref: 'P1', detail: product, deadline: '2027-01-12' });
const review = (...terms: ReturnType<typeof offer>[]) => purchaseCheck(purchaseAgenda([notice, ...terms], today)[0]!, [], today);
it('brings forward an internal review and never moves selection to the bid deadline', () => {
  const r = review(offer('Supplier selection deadline: 2026-12-23'));
  expect(r.reviewAt).toBe(today);
  expect(r.timing).toContain('2026-12-23');
  expect(r.outreachStrategy?.followUpMilestones[0]?.stage).toContain('内部');
  expect(review(offer('选厂截止：2026-12-19')).next).toContain('下次入围');
  expect(review(offer('选厂截止：2026-12-23'), offer('选厂截止：2026-12-22', 'A2')).access).toContain('冲突');
  expect(review(offer('Supplier selection deadline: 2027-02-01')).timing).toContain('待澄清');
});
it('related owner, historical project and supplier policies remain distinct', () => {
  const old = trailSchema.parse({ ...base, kind: 'AWARD', ref: 'P0', supplier: 'Bidder', date: '2026-09-10', detail: product });
  const prior = { ...offer('exclusive brand'), project: 'P0', gate: 'EXCLUSIVE' as const };
  const related = { ...offer('We accept second suppliers'), project: 'P1', gate: 'ALTERNATIVES' as const };
  const a = purchaseAgenda([notice, old, prior, related], today).find((x) => x.name === 'Bidder')!;
  const r = purchaseCheck(a, [], today);
  expect(r.access).not.toContain('暂停');
  expect(r.access).not.toContain('征集');
  expect(r.sources[0]?.note).toContain('关联业主');
  expect(r.next).toContain('参标');
});
it('reconstructs only linked supply projects and does not infer a review from a document', () => {
  const c = {
    company: 'Bidder',
    companyId: 'A1',
    country,
    evidence: [
      {
        buyer,
        company: 'Bidder',
        companyId: 'A1',
        role: 'WINNER',
        path: 'BUYER',
        origin: 'DOCUMENT',
        url,
        title: product,
        date: '2026-09-10',
        noticeId: 'P0',
      },
    ],
  };
  const t = {
    country,
    product,
    buyer,
    reportId: 'r',
    checkedAt: today,
    candidates: [c],
    demands: [{ url, noticeId: 'P1', deadline: notice.deadline }],
  };
  const n = {
    ...notice,
    reportId: 'r',
    title: product,
    excerpt: 'End-user reference required',
    checked: today,
    pendingReview: true,
    stage: 'context',
    noticeId: 'P1',
  };
  const rows = supplyTrails(t as never, [n, { ...n, reportId: 'other' }] as never, today);
  expect(rows.map((r) => r.kind)).toEqual(['AWARD', 'NOTICE', 'CONDITION']);
  expect(rows.every((r) => r.researchOnly)).toBe(true);
  const a = purchaseAgenda(rows, today).find((x) => x.name === 'Bidder')!;
  expect(purchaseCheck(a, [], today).status).toBe('RESEARCH');
  expect(supplyTrails({ ...t, stale: true } as never, [n] as never, today)).toEqual([]);
});
it('keeps an internal route when second sourcing is explicitly closed', () => {
  const c = {
    company: buyer,
    identityChecked: true,
    sourcing: {
      signals: [
        {
          kind: 'SUPPLIER_ENTRY',
          scope: 'PRODUCT',
          url,
          checkedAt: today,
          origin: 'WEBSITE',
          excerpt: 'We do not accept second suppliers.',
        },
      ],
    },
  };
  const terms = candidateConditions(c as never, country, product, today);
  expect(review(...terms).access).toContain('暂停');
});
