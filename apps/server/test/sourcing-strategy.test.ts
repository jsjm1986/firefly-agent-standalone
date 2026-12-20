import { expect, it } from 'vitest';
import { purchaseAgenda, trailSchema, type Trail } from '../src/workflows/purchase-trails.js';
import { purchaseCheck } from '../src/workflows/purchase-check.js';

const today = '2026-12-17';
const base = { country: 'MX', product: '工业阀门', url: 'https://example.org/notice' };
const notice = trailSchema.parse({
  ...base,
  kind: 'NOTICE',
  buyer: 'Utility SA',
  ref: 'T-2',
  date: today,
  deadline: '2026-12-28',
  domestic: true,
  bundledPackage: true,
  volumeSummary: 'VK-200 6,000 件',
  detail: '阀门及配件成套采购，当地招标',
});
const pastAward = trailSchema.parse({
  ...base,
  kind: 'AWARD',
  buyer: 'Utility SA',
  supplier: 'Integrador SA',
  supplierId: 'RFC1',
  ref: 'T-1',
  date: '2026-06-01',
  detail: '历史中标',
});
const entry = (patch: Partial<Trail>) =>
  trailSchema.parse({
    ...base,
    kind: 'ENTRY',
    buyer: 'Integrador SA',
    ref: 'E-' + (patch.contactEmail ?? patch.contactPhone ?? 'x'),
    date: today,
    detail: '官网联系页',
    url: 'https://integrador.mx/contacto',
    ...patch,
  });
const exec = trailSchema.parse({
  ...base,
  kind: 'DIRECTORY',
  buyer: 'Integrador SA',
  ref: 'D-1',
  date: today,
  detail: '官网管理层',
  url: 'https://integrador.mx/nosotros',
  contactName: 'Ana Ruiz',
  contactRole: 'Director General',
  contactTier: 'EXECUTIVE',
});
const check = (rows: Trail[], name: string) => purchaseCheck(purchaseAgenda(rows, today).find((a) => a.name === name)!, [], today);

it('ranks a past winner with an open same-owner tender and verified corporate mail as A / actionable, never REVIEW', () => {
  const r = check([notice, pastAward, exec, entry({ contactEmail: 'ventas@integrador.mx', mxStatus: 'FOUND' })], 'Integrador SA');
  expect(r.buyerArchetype).toBe('TIER1_BIDDER_WINNER');
  expect(r.opportunityStage).toBe('ACTIONABLE_OUTREACH');
  expect(r.priorityTier).toBe('A');
  expect(r.status).toBe('RESEARCH');
  expect(r.demandSummary?.estimatedVolume).toContain('6,000');
  expect(r.decisionMakers?.[0]?.authorityStatus).toContain('待核');
  expect(r.outreachStrategy?.followUpMilestones.length).toBeGreaterThan(2);
  expect(r.verifiedChannels?.[0]?.permittedForOutreach).toBe(true);
});

it('keeps tender owners and project-only channels out of outreach', () => {
  const owner = check([notice, pastAward], 'Utility SA');
  expect(owner.buyerArchetype).toBe('TENDER_OWNER');
  expect(owner.opportunityStage).not.toBe('ACTIONABLE_OUTREACH');
  const restricted = check(
    [notice, pastAward, entry({ kind: 'PROJECT_ROLE', contactEmail: 'licita@integrador.mx', channelScope: 'PROJECT_RESTRICTED' })],
    'Integrador SA',
  );
  expect(restricted.verifiedChannels?.every((c) => !c.permittedForOutreach)).toBe(true);
  expect(restricted.opportunityStage).toBe('ACTIVE_INVESTIGATION');
});

it('downgrades on exclusive restrictions', () => {
  const excl = trailSchema.parse({
    ...base,
    kind: 'CONDITION',
    gate: 'EXCLUSIVE',
    buyer: 'Integrador SA',
    ref: 'C-1',
    date: today,
    detail: '独家代理',
  });
  const r = check([notice, pastAward, excl, entry({ contactEmail: 'ventas@integrador.mx', mxStatus: 'FOUND' })], 'Integrador SA');
  expect(r.priorityTier).toBe('C');
  expect(r.opportunityStage).not.toBe('ACTIONABLE_OUTREACH');
});

it('separates other buyers, stale notices and unconfirmed listings from a customer window', () => {
  const mail = entry({ contactEmail: 'compras@integrador.mx', mxStatus: 'FOUND' });
  const listing = entry({ kind: 'PREVIEW' });
  const c = check([notice, mail, listing], 'Integrador SA');
  expect(c.demandSummary).toBeUndefined();
  expect(c.opportunityStage).not.toBe('ACTIONABLE_OUTREACH');
  expect(c.priorityScore).toBeLessThan(30);
  const c2 = check([notice, mail, pastAward, { ...notice, ref: 'T-3', buyer: 'Other', volumeSummary: '900万件' }], 'Integrador SA');
  expect(c2.demandSummary?.linkedMarketNoticeRefs).toEqual(['T-2']);
  const stale = check([{ ...notice, date: '2026-10-10' }], 'Utility SA');
  expect(stale.demandSummary).toBeUndefined();
});

it('retains registry, third-party and legacy contacts as research even if MX exists', () => {
  for (const patch of [
    { contactEmail: 'sales@yahoo.com', channelScope: 'NAMED_EMAIL' as const },
    { contactEmail: 'buyer@other.example' },
    { contactEmail: 'buyer@integrador.mx', date: '2025-11-11' },
    { contactEmail: 'buyer@integrador.mx', mxStatus: 'MISSING' as const },
    { detail: 'Contact procurement@integrador.mx or +52 1234567890' },
    { contactEmail: 'a@integrador.mx', kind: 'PROJECT_ROLE' as const, channelScope: 'DEPARTMENT_EMAIL' as const },
  ]) {
    const c = check([notice, pastAward, entry({ mxStatus: 'FOUND', ...patch })], 'Integrador SA');
    expect(c.verifiedChannels?.length).toBeGreaterThan(0);
    expect(c.verifiedChannels?.some((ch) => ch.permittedForOutreach)).toBe(false);
    expect(c.outreachStrategy?.firstTouchOutline).toContain('暂不发信');
    expect(c.opportunityStage).toBe('ACTIVE_INVESTIGATION');
  }
});
it('does not convert a past award or a procurement-only channel into a current invitation', () => {
  const contact = entry({ contactEmail: 'sales@integrador.mx', mxStatus: 'FOUND' });
  expect(check([pastAward, contact], 'Integrador SA').opportunityStage).not.toBe('ACTIONABLE_OUTREACH');
  const c = check([pastAward, notice, contact, { ...contact, kind: 'PROJECT_ROLE', ref: 'P1' }], 'Integrador SA');
  expect(c.verifiedChannels?.every((v) => !v.permittedForOutreach)).toBe(true);
});
