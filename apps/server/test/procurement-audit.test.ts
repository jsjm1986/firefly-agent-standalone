import { it, expect, vi } from 'vitest';
import type { Principal, PurchaseRecord, SupplyCandidate, BuyerDisclosure } from '@firefly/shared';
import { isDealerListing } from '@firefly/domain';
import { parseRawImapMessage } from '../src/mail/smtp-imap.js';
import { discoverDisclosures, disclosure, inspectDisclosures, reviewProof } from '../src/workflows/procurement-audit.js';
import { buyerSiteInput } from '../src/workflows/historical-buyers.js';
import { historyOf } from '../src/workflows/purchase-history.js';
import { candidatePurchases } from '../src/workflows/supplier-opportunity.js';
import { linkedReply, recordRecipient, recordThreadHeader } from '../src/mail/thread-proof.js';
import type { Repository, ConversationMessage } from '../src/db/types.js';
const at = '2026-12-15T10:00:00Z',
  now = Date.parse(at),
  today = at.slice(0, 10),
  buyer = 'Atlas Services Ltd',
  product = 'Cloud hosting',
  website = 'https://atlas-group.com/',
  url = website + 'approval',
  email = 'alice@atlas-group.com';
const text = [
  'Delegation of Authority',
  'Buyer: ' + buyer,
  'Service: Cloud hosting',
  'Final approver: Alice Lane',
  'RFQ reference: Q-293',
  'Valid from: 2026-12-01',
  'Valid until: 2026-12-31',
  'Approval limit: GBP 7000',
].join('\n');
const contract = [
  '已签署合同',
  '采购人：' + buyer,
  '采购标的：Cloud hosting',
  '供应商：River Inc',
  '签订日期：2026-03-10',
  '合同编号：A-102',
  '合同金额：GBP 6000',
].join('\n');
const parse = (s: string) => disclosure(s, url, buyer, product, now);
const grant = parse(text)!;
const agreement = { ...parse(contract)!, url: website + 'contracts/102' };
const row: PurchaseRecord = {
  kind: 'CONTRACT',
  origin: 'PUBLIC',
  country: 'GB',
  product,
  scope: 'PRODUCT',
  ref: 'A-102',
  supplier: 'River Inc',
  buyer,
  date: '2026-03-10',
  currency: 'GBP',
  amount: 6000,
  url: 'https://independent.co.uk/102',
};
const make = (docs: BuyerDisclosure[] = [grant, agreement]) =>
  ({
    company: buyer,
    country: 'GB',
    website,
    priority: 'CHECK',
    identityChecked: true,
    buyerDisclosures: docs,
    findings: [],
    evidence: [],
    reason: '',
    next: '',
    sourcing: {
      signals: [
        {
          kind: 'RFQ',
          origin: 'WEBSITE',
          url: website + 'rfq',
          scope: 'PRODUCT',
          checkedAt: at,
          deadline: '2026-12-24',
          excerpt: 'Cloud hosting. RFQ reference: Q-293',
        },
      ],
    },
    buyerLink: {
      contactable: true,
      evidence: 'RFQ',
      evidenceUrl: website + 'rfq',
      people: [{ name: 'Alice Lane', role: 'Procurement Manager', mail: 'REPLIED', email, sourceUrl: website }],
    },
    review: { demand: 'CURRENT' },
    opportunity: { stage: 'OPEN' },
    decisionChain: {
      replyLink: { at, inbound: 'in', outbound: 'out', recipientMatched: true },
      transactions: [{ ...row, party: row.supplier, status: 'RECORD' }],
    },
  }) as unknown as SupplyCandidate;
it('matches only a complete dated delegation and independent exact contract, not a title or a second project', () => {
  expect(grant).toMatchObject({ kind: 'SIGNER', project: 'Q-293' });
  expect(agreement).toMatchObject({ kind: 'CONTRACT', amount: 6000 });
  const c = make();
  reviewProof(c, product, now);
  expect(c.decisionChain?.audit).toMatchObject({ matched: true, transaction: true, approval: true, recipient: true });
  for (const changed of [
    text + '\nRevoked',
    text + '\nBuyer: Other Ltd',
    text.replace('2026-12-31', '2026-12-14'),
    text.replace(buyer, 'Atlas'),
    text.replace('Final approver', 'Director'),
    text.replace('GBP', ''),
    text.replace(product, 'Hosting'),
    text + '\n需共同审批',
    contract + '\nDraft',
    contract.replace('River Inc', buyer),
  ])
    expect(parse(changed)).toBeUndefined();
});
it('只沿官网采购目录查授权，核对项目和签批人邮箱', async () => {
  const c = make([]),
    today = new Date().toISOString().slice(0, 10);
  const body = [
    'Autorização de compra',
    'Comprador: ' + buyer,
    'Serviço: ' + product,
    'Aprovador final da compra: Alice Lane',
    'E-mail do aprovador: ' + email,
    'Referência da cotação: Q-293',
    'Válido a partir de: 2026-01-01',
    'Válido até: 2036-12-31',
    'Limite de aprovação: GBP 7000',
  ].join('\n');
  const fetch = vi.fn(async (u: string) => ({
    title: 'OK',
    canonicalUrl: u,
    warnings: [],
    text: u === url ? body : '',
    links:
      u === website
        ? [
            { label: 'Procurement', url: website + 'supply' },
            { label: 'Procurement', url: 'https://other.invalid/' },
          ]
        : [{ label: 'Autorização de compra', url }],
  }));
  await discoverDisclosures(c, product, { fetch }, []);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(c.buyerDisclosures?.[0]).toMatchObject({ kind: 'SIGNER', project: 'Q-293', email, checkedAt: expect.stringContaining(today) });
  c.buyerDisclosures = [parse(body)!];
  reviewProof(c, product, now);
  expect(c.decisionChain?.audit?.signer).toMatchObject({ project: 'Q-293', email });
  c.buyerDisclosures = [parse(body.replace(email, 'bob@atlas-group.com'))!];
  reviewProof(c, product, now);
  expect(c.decisionChain?.audit?.matched).toBe(false);
  expect(parse(body + '\nRevogado')).toBeUndefined();
});
it('回执区分送达、延迟、退信和机器代答', () => {
  const id = '59b64aab-42b7-411f-b051-76008dd24ab0@seller.com';
  const raw = [
    'From: postmaster@atlas-group.com',
    'Content-Type: multipart/report; boundary=abc',
    'In-Reply-To: <' + id + '>',
    '',
    '--abc',
    'Content-Type: message/delivery-status',
    '',
    'Final-Recipient: rfc822; ' + email,
    'Action: delivered',
    'Status: 2.0.0',
    '',
    '--abc--',
  ].join('\r\n');
  const ok = parseRawImapMessage(1, raw);
  expect(ok?.deliveryReport).toEqual({ recipient: email, reference: id, action: 'delivered' });
  expect(ok?.isBounce).toBeUndefined();
  expect(parseRawImapMessage(1, raw.replace('delivered', 'delayed').replace('2.0.0', '4.0.0'))?.deliveryReport?.action).toBe('delayed');
  expect(parseRawImapMessage(1, raw.replace('delivered', 'failed').replace('2.0.0', '5.1.1'))?.isBounce).toBe(true);
  const auto = parseRawImapMessage(
    2,
    'From: ' + email + '\nIn-Reply-To: <' + id + '>\nAuto-Submitted: auto-replied\n\nPlease send a quote.',
  );
  expect(auto?.automated).toBe(true);
  expect(auto?.inReplyTo).toBeUndefined();
});
it('经销商黄页不能充当采购方官网，另一项目回信不能证明本次授权', () => {
  expect(isDealerListing('https://manufacturer.biz/pt-pt/revenda/atlas')).toBe(true);
  expect(isDealerListing('https://atlas-group.com/procurement')).toBe(false);
  for (const originalText of ['RFQ number: Q-994', 'Tôi không có quyền phê duyệt.', 'Não tenho autoridade para aprovar.']) {
    const c = make();
    reviewProof(c, product, now, { address: email, product, message: { id: 'in', originalText, occurredAt: at } as ConversationMessage });
    expect(c.decisionChain?.audit?.matched).toBe(false);
    expect(c.decisionChain?.audit?.signer).toBeUndefined();
  }
});
it('keeps new buyers eligible for review, fails closed for stale, disputed, unmatched and unlinked proof', () => {
  const assess = (c: SupplyCandidate) => {
    reviewProof(c, product, now);
    return c.decisionChain?.audit;
  };
  expect(assess(make([grant]))).toMatchObject({ matched: true, transaction: false });
  for (const docs of [
    [grant, grant],
    [parse(text.replace('Q-293', 'Q-29'))!],
    [parse(text.replace('Alice Lane', 'John Doe'))!],
    [{ ...grant, checkedAt: '2026-12-11' }],
  ]) {
    expect(assess(make(docs))?.matched).toBe(false);
  }
  const c = make();
  delete c.decisionChain!.replyLink!.recipientMatched;
  expect(assess(c)?.matched).toBe(false);
  c.decisionChain!.replyLink!.recipientMatched = true;
  c.decisionChain!.authority = { scope: 'DENIED', name: 'Alice Lane', sourceId: 'in', at };
  expect(assess(c)?.matched).toBe(false);
  const d = make();
  d.decisionChain!.transactions![0]!.amount = 5900;
  expect(assess(d)?.transaction).toBe(false);
  d.decisionChain!.transactions![0]!.amount = 6000;
  d.decisionChain!.transactions![0]!.url = 'https://other.atlas-group.com/document';
  expect(assess(d)?.transaction).toBe(false);
});
it('requires the project reference in a private request, excluding quoted history', () => {
  const c = make();

  c.buyerLink!.evidence = 'INQUIRY';
  const check = (originalText: string) => {
    reviewProof(c, product, now, { address: email, product, message: { originalText, id: 'in', occurredAt: at } as ConversationMessage });
    return c.decisionChain?.audit?.matched;
  };
  expect(check('Please quote Cloud hosting.\nRFQ reference: Q-293')).toBe(true);
  expect(check('Please quote Cloud hosting.\n> RFQ reference: Q-293')).toBe(false);
  expect(check('Subject: RFQ reference: Q-293\nPlease quote Cloud hosting.')).toBe(false);
  expect(check('RFQ reference: Q-293\nRFQ reference: OTHER\nPlease quote Cloud hosting.')).toBe(false);
});
it('rejects conflicting trusted lines across providers without losing unrelated lines or merging documents', () => {
  const run = (r: PurchaseRecord[]) => historyOf(r, buyer, 'GB', [], now);
  for (const patch of [
    { date: '2026-03-09' },
    { supplier: 'Rival' },
    { amount: 456 },
    { currency: 'USD' },
    { quantity: 3, unit: 'months' },
  ]) {
    const rows: PurchaseRecord[] = [
      { ...row, quantity: 1, unit: 'months' },
      { ...row, origin: 'LICENSED', quantity: 1, unit: 'months', ...patch },
    ];
    expect(run(rows).rows).toHaveLength(0);
    expect(candidatePurchases({ ...make(), purchases: { rows, gaps: [], checkedAt: at } }, today)).toHaveLength(0);
  }
  expect(run([row, { ...row, product: 'Backup', amount: 500 }, { ...row, origin: 'DOCUMENT', amount: 50 }]).rows).toHaveLength(3);
});
it('uses only the identified buyer site and fails closed on a redirect or duplicate records', async () => {
  const fetch = vi.fn(async () => ({ canonicalUrl: url, title: 'Authority', text, warnings: [] as string[] }));
  const c = make([]);
  const gaps: string[] = [];
  await inspectDisclosures(c, product, { fetch }, [url, url, 'https://other.com/a'], gaps);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(c.buyerDisclosures).toHaveLength(1);
  const d = make([]);
  fetch.mockResolvedValueOnce({ canonicalUrl: website + 'other', title: 'Authority', text, warnings: [] });
  await inspectDisclosures(d, product, { fetch }, [url], gaps);
  expect(d.buyerDisclosures).toEqual([]);
});
it('scopes pinned links and dated trade samples to a named consignee, dates and HS codes', () => {
  const site = { country: 'GB', company: buyer, website };
  const r = { consignee: buyer, source: 'https://history.org/trader', date: '2025-11-03', observedOn: '2025-11-24', hsCode: '123456' };
  const parse = (patch = {}) => buyerSiteInput.safeParse({ ...site, proofPages: [url], receiptSamples: [r], ...patch }).success;
  expect(parse()).toBe(true);
  expect(parse({ proofPages: ['https://other.com/delegation'] })).toBe(false);
  for (const patch of [{ consignee: 'Other' }, { date: '2026-01-01' }, { hsCode: '123' }])
    expect(parse({ receiptSamples: [{ ...r, ...patch }] })).toBe(false);
});
it('requires an exact original envelope recipient and quarantines forwarded reference matches', async () => {
  const p = { tenantId: 'tenant' } as Principal;
  const records: unknown[] = [];
  const repo = {
    updateWorkspaceRecord: async (_: Principal, companyId: string, kind: string, recordKey: string, data: unknown) =>
      records.push({ companyId, tenantId: p.tenantId, kind, recordKey, data }),
    listWorkspaceRecords: async () => records,
  } as unknown as Repository;
  const id = '59b64aab-42b7-411f-b051-76008dd24ab0@seller.com';
  const m = {
    tenantId: p.tenantId,
    companyId: 'seller',
    id: 'in',
    customerId: 'buyer',
    channelId: 'mail',
    conversationId: 'conv',
    channelType: 'EMAIL',
    origin: 'IMAP_SYNC',
    direction: 'INBOUND',
    externalReference: 'imap:ref@atlas-group.com',
    occurredAt: at,
    originalText: 'Please quote hosting.',
  } as ConversationMessage;
  const out = {
    ...m,
    id: 'out',
    origin: 'SMTP_API',
    direction: 'OUTBOUND',
    occurredAt: '2026-12-10',
    externalReference: 'smtp:' + id,
  } as ConversationMessage;
  const check = () => linkedReply(repo, p, 'seller', email, m, [out], now);
  await recordThreadHeader(repo, p, m, email, id);
  expect((await check())?.recipientMatched).toBeUndefined();
  await recordRecipient(repo, p, 'seller', id, 'other@atlas-group.com');
  expect(await check()).toBeUndefined();
  records.pop();
  await recordRecipient(repo, p, 'seller', id, email.toUpperCase());
  expect((await check())?.recipientMatched).toBe(true);
  expect(JSON.stringify(records)).not.toContain(email);
});

it('compares dated shipment references and units without mistaking shipper for a signed supplier', () => {
  const ship = parse(
    [
      'Shipment confirmation',
      'Buyer: ' + buyer,
      'Product: ' + product,
      'Shipment reference: SH-127',
      'Shipment date: 2026-03-10',
      'Shipper: River Inc',
      'Quantity shipped: 12 boxes',
    ].join('\n'),
  )!;
  expect(ship).toMatchObject({ kind: 'SHIPMENT', quantity: 12 });
  const c = make([ship]);
  const t = c.decisionChain!.transactions![0]!;
  Object.assign(t, { ref: 'SH-127', kind: 'SHIPMENT', quantity: 12, unit: 'boxes' });
  reviewProof(c, product, now);
  expect(c.decisionChain?.audit?.transaction).toBe(true);
  t.unit = 'kg';
  reviewProof(c, product, now);
  expect(c.decisionChain?.audit?.transaction).toBe(false);
});
