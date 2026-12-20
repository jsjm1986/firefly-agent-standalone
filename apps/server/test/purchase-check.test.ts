import { it, expect } from 'vitest';
import { purchaseAgenda, trailSchema, type Trail } from '../src/workflows/purchase-trails.js';
import { purchaseCheck, type DatedCandidate } from '../src/workflows/purchase-check.js';
const day = '2026-12-16';
const purchase = trailSchema.parse({
  kind: 'AWARD',
  country: 'DE',
  product: '云服务',
  buyer: 'Cloud AG',
  buyerId: '1001',
  supplier: 'Integrator',
  ref: 'PO-123',
  date: '2026-09-10',
  detail: '服务合同招标',
  url: 'https://example.org/tender',
});
const condition = trailSchema.parse({
  ...purchase,
  kind: 'CONDITION',
  date: day,
  ref: 'C17',
  project: purchase.ref,
  gate: 'PRIOR_CONSENT',
  supplier: undefined,
  detail: '分包须经事先批准',
});
const forBuyer = (rows: Trail[], name = purchase.buyer, c: DatedCandidate[] = []) =>
  purchaseCheck(purchaseAgenda(rows, day).find((r) => r.name === name)!, c, day);
it('only assigns requirements to an awardee for the same project and owner', () => {
  expect(forBuyer([purchase, condition], 'Integrator').access).toContain('事先同意');
  for (const different of [
    { buyerId: '2002' },
    { buyer: 'Other' },
    { product: '运输' },
    { country: 'DK' },
    { project: 'PO-456' },
    { date: '2026-10-10' },
  ])
    expect(forBuyer([purchase, { ...condition, ...different }], 'Integrator').access).not.toContain('事先同意');
  expect(forBuyer([purchase, { ...condition, gate: 'EXCLUSIVE' }, condition]).access).toContain('暂停');
});
it('uses signed contract expiry without fabricating a cycle from awards or broker activity', () => {
  const contract = { ...purchase, kind: 'CONTRACT' as const, seriesConfirmed: true, contractEnd: '2027-03-01' };
  expect(forBuyer([contract]).reviewAt).toBe('2027-01-15');
  expect(forBuyer([contract, { ...contract, contractEnd: '2027-03-10' }]).timing).not.toContain('合同到期');
  expect(trailSchema.safeParse({ ...purchase, contractEnd: '2027-03-01' }).success).toBe(false);
  expect(forBuyer([purchase]).timing).toContain('0 个');
});
it('retains the earlier related filing date and distinguishes staff roles', () => {
  const notice = { ...purchase, kind: 'NOTICE' as const, supplier: undefined, date: day, deadline: '2026-12-20', ref: 'PO-200' };
  const later = { ...notice, buyer: 'Integrator', buyerId: undefined, ref: 'PO-500', deadline: '2027-01-30' };
  const role = { ...later, kind: 'PROJECT_ROLE' as const };
  const result = forBuyer([purchase, notice, later, role], 'Integrator');
  expect(result.timing).toContain('2026-12-20');
  expect(result.sourcing).toContain('历史供货方');
  expect(result.contact).toContain('不可');
  expect(result.status).toBe('RESEARCH');
});
it('only sends an internally matched, fresh and unrestricted decision chain for human review', () => {
  const person = {
    name: 'Alex Chen',
    role: 'Head of Procurement',
    email: 'alex@example.org',
    authority: 'PURCHASING_HEAD',
    tenure: 'CURRENT_DIRECTORY',
    kind: 'PERSON_EMAIL',
    checkedAt: day,
  };
  const c = {
    identityChecked: true,
    review: { demand: 'CURRENT' },
    opportunity: { stage: 'OPEN' },
    company: purchase.buyer,
    findings: [person],
    decisionChain: {
      audit: { approval: true, matched: true, demand: true, recipient: true },
      replyLink: { at: day, recipientMatched: true },
    },
    sourcingReview: { sellerReady: true },
    buyerLink: { contactable: true, people: [{ ...person, mail: 'REPLIED' }] },
    buyerDisclosures: [
      {
        kind: 'SIGNER',
        person: person.name,
        product: purchase.product,
        buyer: purchase.buyer,
        from: '2026-12-01',
        until: '2027-01-01',
        checkedAt: day,
      },
    ],
  };
  const check = (patch: object = {}, checked = day, rows = [purchase]) =>
    forBuyer(rows, purchase.buyer, [{ c: { ...c, ...patch }, checked } as unknown as DatedCandidate]).status;
  expect(check()).toBe('REVIEW');
  const projected = {
    buyerDisclosures: undefined,
    decisionChain: { ...c.decisionChain, audit: { ...c.decisionChain.audit, signer: c.buyerDisclosures[0] } },
  };
  expect(check(projected)).toBe('REVIEW');
  expect(
    check({
      ...projected,
      decisionChain: {
        ...projected.decisionChain,
        audit: { ...projected.decisionChain.audit, signer: { ...c.buyerDisclosures[0], email: 'other@example.org' } },
      },
    }),
  ).toBe('RESEARCH');
  for (const patch of [
    { identityChecked: false },
    { buyerDisclosures: [] },
    { assurance: [{ mail: 'BOUNCED' }] },
    { findings: [{ ...person, purpose: 'PROJECT_ONLY' }] },
    { findings: [{ ...person, email: 'other@example.org' }] },
  ])
    expect(check(patch)).toBe('RESEARCH');
  expect(check({}, '2026-12-01')).toBe('RESEARCH');
  expect(check({}, day, [purchase, condition])).toBe('RESEARCH');
});
