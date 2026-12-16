import { it, expect, vi } from 'vitest';
import type { Principal, ProcurementFinding, SupplyCandidate, PurchaseRecord } from '@firefly/shared';
import { parsePurchaseImport } from '@firefly/domain';
import type { ConversationMessage, Repository } from '../src/db/types.js';
import { linkedReply, recordThreadHeader } from '../src/mail/thread-proof.js';
import { activeDirectors, branchDesk, registerUrl, reportedAuthority } from '../src/workflows/buyer-proof.js';
import { buyerSiteInput } from '../src/workflows/historical-buyers.js';
import { decisionChain } from '../src/workflows/buyer-decision-chain.js';
import { supplierOpportunity } from '../src/workflows/supplier-opportunity.js';

const now = Date.now(),
  at = new Date(now).toISOString(),
  website = 'https://atlas-group.com/';
const address = 'alice@atlas-group.com';
const c: SupplyCandidate = {
  company: 'Atlas UK Ltd',
  website,
  country: 'GB',
  identityChecked: true,
  priority: 'CHECK',
  findings: [],
  evidence: [],
  reason: '',
  next: '',
  replyConfirmed: true,
  buyerLink: {
    months: 0,
    years: 0,
    evidence: 'INQUIRY',
    people: [{ name: 'Alice Morris', role: 'Head of Procurement', email: address, mail: 'REPLIED', sourceUrl: website }],
    contactable: true,
    note: '',
  },
};
const home = { title: 'Atlas', canonicalUrl: website, text: 'Atlas UK Limited\nCompany No. 1234567\nLondon\ninfo@atlas.co.uk' };
const url = registerUrl('01234567');
const source = {
  title: 'ATLAS UK LIMITED people - Find and update company information - GOV.UK',
  canonicalUrl: url,
  text: 'Company number 01234567\nSMITH, Terry\nCorrespondence address\n1 Example Street\nRole\nActive\nDirector\nDAVIS, Joan\nCorrespondence address\nExample Place\nRole\nResigned\nDirector\nRAY, Julie\nCorrespondence address\nExample Place\nRole\nActive\nSecretary',
};
it('requires a single official number and exact legal title and only stores active director names', async () => {
  const fetch = vi.fn(async () => source),
    signal = AbortSignal.timeout(2000);
  const query = (hints: string[]) => activeDirectors(c, home, { fetch } as never, signal, hints);
  expect(await query(['09999999'])).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  const result = await query([]);
  expect(result).toMatchObject({ directors: ['Terry SMITH'], number: '01234567', url });
  expect(JSON.stringify(result)).not.toContain('Example');
  fetch.mockResolvedValueOnce({ ...source, title: 'Other Ltd people - GOV.UK' });
  expect(await query([])).toBeUndefined();
  fetch.mockResolvedValueOnce({ ...source, canonicalUrl: website });
  expect(await query([])).toBeUndefined();
});
it('matches a branch address on two separate pages but never uses it as a decision maker', async () => {
  const contact = { ...home, canonicalUrl: website + 'contact' };
  const check = vi.fn(async (rows: ProcurementFinding[]) => {
    rows[0]!.mx = 'FOUND';
  });
  const desk = await branchDesk(c, home, contact, check);
  expect(desk?.email).toBe('info@atlas.co.uk');
  expect(await branchDesk(c, home, home, check)).toBeUndefined();
  expect(await branchDesk(c, home, { ...contact, text: 'Atlas UK Ltd\nOther GmbH\ninfo@atlas.co.uk' }, check)).toBeUndefined();
  expect(await branchDesk(c, home, { ...contact, text: contact.text.replace('info@', 'jane@') }, check)).toBeUndefined();
  expect(check).toHaveBeenCalledTimes(1);
  const candidate = { ...c, companyDesk: desk, researchRoutes: [{ label: '公司联络页', url: contact.canonicalUrl, checkedAt: at }] };
  expect(decisionChain(candidate, 'GB', () => false)?.desk).toBeUndefined();
  expect(decisionChain(candidate, 'GB', () => true)?.desk).toEqual(desk);
  expect(decisionChain(candidate, 'GB', () => true, now + 8 * 86400000)?.desk).toBeUndefined();
});
const p = { tenantId: 'tenant' } as Principal;
const id = 'c97564e4-a748-4377-9b56-01a1e2b30c5a@seller.org';
const m = {
  id: 'in',
  tenantId: 'tenant',
  companyId: 'seller',
  customerId: 'buyer',
  conversationId: 'conv',
  channelId: 'mail',
  origin: 'IMAP_SYNC',
  channelType: 'EMAIL',
  direction: 'INBOUND',
  externalReference: 'imap:ref@atlas-group.com',
  occurredAt: at,
  originalText: 'I am the final approver for Cloud hosting. Please quote Cloud hosting.',
} as ConversationMessage;
const sent = {
  ...m,
  id: 'sent',
  origin: 'SMTP_API',
  direction: 'OUTBOUND',
  externalReference: 'smtp:' + id,
  occurredAt: new Date(now - 300000).toISOString(),
};
it('only the direct IMAP reply can link to the original SMTP message in the same mailbox and tenant', async () => {
  const records: unknown[] = [];
  const repo = {
    updateWorkspaceRecord: async (_: Principal, companyId: string, kind: string, recordKey: string, data: unknown) =>
      records.push({ companyId, tenantId: p.tenantId, kind, recordKey, data }),
    listWorkspaceRecords: async () => records,
  } as unknown as Repository;
  const read = (history: ConversationMessage[], email = address) => linkedReply(repo, p, 'seller', email, m, history, now);
  await recordThreadHeader(repo, p, { ...m, originalText: 'Out of the office' }, address, id);
  await recordThreadHeader(repo, p, m, address, 'quoted identifiers ' + id);
  expect(records).toHaveLength(0);
  await recordThreadHeader(repo, p, m, address, '<' + id + '>');
  expect(JSON.stringify(records)).not.toContain(address);
  expect(JSON.stringify(records)).not.toContain(id);
  expect(await read([sent])).toEqual({ outbound: 'sent', inbound: 'in', at });
  for (const change of [
    { tenantId: 'other' },
    { companyId: 'other' },
    { customerId: 'other' },
    { conversationId: 'other' },
    { channelId: 'other' },
    { origin: 'MANUAL_IMPORT' },
    { occurredAt: at },
    { externalReference: 'smtp:other' },
  ])
    expect(await read([{ ...sent, ...change }])).toBeUndefined();
  expect(await read([sent, sent])).toBeUndefined();
  expect(await read([sent], 'other@atlas-group.com')).toBeUndefined();
});
it('classifies a narrow self-report or denial, never a title, quoted thread or other product', () => {
  const assess = (originalText: string, product = 'Cloud hosting', extra = {}) =>
    reportedAuthority(c, { address, product, message: { ...m, originalText, ...extra } }, now)?.scope;
  expect(assess(m.originalText)).toBe('SELF_REPORTED');
  expect(assess('我负责最终审批云服务。', '云服务')).toBe('SELF_REPORTED');
  expect(assess('I am not the final approver for Cloud hosting.')).toBe('DENIED');
  expect(assess(m.originalText, 'Data analytics')).toBeUndefined();
  expect(assess(m.originalText, 'Cloud hosting', { origin: 'MANUAL_IMPORT' })).toBeUndefined();
  expect(assess(m.originalText, 'Cloud hosting', { occurredAt: new Date(now - 31 * 86400000).toISOString() })).toBeUndefined();
  for (const x of [
    'Subject: ' + m.originalText + '\nThanks',
    'Thanks.\n> ' + m.originalText,
    'I am the final approver for Cloud hosting?',
    'Director of Purchasing',
    'If nominated. ' + m.originalText,
    m.originalText + ' Subject to board approval.',
  ])
    expect(assess(x)).toBeUndefined();
});
const sample = {
  supplier: 'Atlas Supply Ltd',
  source: 'https://public-trade.org/sample',
  quantity: 4,
  unit: 'UNT',
  product: 'Service kits',
  observedOn: at.slice(0, 10),
};
it('previews never infer shipments, purchases, supplier identities or periods', () => {
  const input = { country: 'GB', website, company: c.company, tradePreview: sample };
  expect(buyerSiteInput.safeParse(input).success).toBe(true);
  for (const change of [
    { quantity: undefined },
    { source: 'http://localhost/private' },
    { corroboration: sample.source + '/1' },
    { supplier: c.company },
    { observedOn: '2999-01-01' },
  ])
    expect(buyerSiteInput.safeParse({ ...input, tradePreview: { ...sample, ...change } }).success).toBe(false);
  const candidate = { ...c, publicPreview: sample, buyerLink: undefined, replyConfirmed: false };
  expect(supplierOpportunity(candidate)).toBeUndefined();
  expect(decisionChain(candidate, 'GB', () => true)).toMatchObject({ preview: sample, transactions: [], activity: [], relationships: [] });
});
it('shows quantities and unit pairs separately from contract totals, unverified documents stay unverified', () => {
  const item = {
    date: at.slice(0, 10),
    ref: 'CN-001',
    country: 'GB',
    kind: 'CONTRACT',
    buyer: c.company,
    supplier: 'North Software Ltd',
    product: 'Cloud hosting',
    quantity: '1,800',
    unit: 'seat-months',
    currency: 'GBP',
    amount: 5400,
    url: website + 'contracts/1',
  };
  const parse = (...rows: unknown[]) =>
    parsePurchaseImport(JSON.stringify(rows), { country: 'GB', product: 'Cloud hosting', keyword: 'hosting' });
  const result = parse(item);
  expect(result.rows[0]).toMatchObject({ quantity: 1800, unit: 'seat-months', amount: 5400 });
  const doc = decisionChain({ ...c, purchases: { ...result, checkedAt: at } }, 'GB', () => true);
  expect(doc?.transactions).toMatchObject([{ ref: 'CN-001', quantity: 1800, unit: 'seat-months', status: 'UNVERIFIED' }]);
  expect(doc?.relationships).toHaveLength(0);
  expect(parse({ ...item, unit: '' }).rows[0]?.quantity).toBeUndefined();
  expect(parse(item, { ...item, quantity: 1700 }).rows).toHaveLength(0);
  const record = { ...result.rows[0]!, origin: 'PUBLIC' } as PurchaseRecord;
  const signed = { ...c, purchases: { rows: [record], checkedAt: at, gaps: [] } };
  expect(decisionChain({ ...signed, opportunity: supplierOpportunity(signed) }, 'GB', () => true)?.transactions?.[0]?.status).toBe(
    'RECORD',
  );
});
