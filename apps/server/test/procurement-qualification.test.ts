import { it, expect } from 'vitest';
import type { ProcurementClue, ProcurementFinding } from '@firefly/shared';
import type { ConversationMessage, CustomerChannel } from '../src/db/types.js';
import { assessNotice, verifiedResponse } from '../src/workflows/procurement-qualification.js';

const today = '2026-12-12',
  stamp = today + 'T01:00:00.000Z',
  now = Date.parse(stamp);
const sourceUrl = 'https://buyer.example/procurement/team';
const head: ProcurementFinding = {
  kind: 'PERSON_EMAIL',
  name: 'June Smith',
  role: 'Head of Procurement',
  email: 'june.smith@buyer.example',
  countryCode: 'GB',
  authority: 'PURCHASING_HEAD',
  tenure: 'CURRENT_DIRECTORY',
  sourceUrl,
  anchorUrl: sourceUrl,
  checkedAt: stamp,
  sourceExcerpt: 'June Smith · Head of Procurement · june.smith@buyer.example',
  mx: 'FOUND',
};
const notice: ProcurementClue = {
  reportId: 'report',
  buyer: 'Buyer',
  product: 'Pumps',
  url: 'https://buyer.example/bids',
  provider: 'UK',
  title: 'Supply of pumps',
  country: 'GB',
  stage: 'deadline',
  deadline: '2027-01-01',
  published: '2026-12-04',
  checked: today,
  note: '近期核对',
  excerpt: 'Supply of pumps',
  details: [head, { ...head, kind: 'PERSON' }],
};
const email = head.email!;
const channel: CustomerChannel = {
  id: 'a',
  tenantId: 'tenant',
  companyId: 'company',
  customerId: 'buyer',
  contactId: null,
  type: 'EMAIL',
  scope: 'CONTACT',
  address: email,
  displayName: 'June',
  verificationStatus: 'VERIFIED',
  sourceUrl,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: stamp,
};
const message: ConversationMessage = {
  id: 'm',
  tenantId: 'tenant',
  companyId: 'company',
  customerId: 'buyer',
  conversationId: 'c',
  channelId: 'a',
  channelType: 'EMAIL',
  direction: 'INBOUND',
  origin: 'ZOHO_API_SYNC',
  originalText: 'Please quote for 12 pumps.',
  chineseText: '询价',
  externalReference: 'zoho:234',
  occurredAt: stamp,
  createdAt: stamp,
  createdBy: 'owner',
};

it('公开岗位和域名不能证明邮箱有效，同一名采购负责人去重，按市场、时效和资格判断', () => {
  const ok = new Set([email]);
  expect(assessNotice(notice, true, new Set(), today)).toMatchObject({ currentHeads: 1, matchedReply: false, qualified: false });
  expect(assessNotice(notice, true, ok, today).qualified).toBe(true);
  expect(assessNotice(notice, false, ok, today).qualified).toBe(false);
  expect(assessNotice(notice, true, ok, today, true).qualified).toBe(false);
  for (const change of [
    { bidScope: 'DOMESTIC' },
    { provider: 'VIETNAM' },
    { stage: 'context' },
    { deadline: today },
    { checked: '2026-12-01' },
  ] as const)
    expect(assessNotice({ ...notice, ...change }, true, ok, today).qualified).toBe(false);
  for (const change of [
    { tenure: 'HISTORICAL' },
    { authority: 'PROJECT_CONTACT' },
    { purpose: 'PROJECT_ONLY' },
    { mx: 'NONE' },
    { countryCode: 'BR' },
    { kind: 'ROLE_EMAIL' },
    { checkedAt: '2026-01-01T00:00:00Z' },
  ] as const)
    expect(assessNotice({ ...notice, details: [{ ...head, ...change }] }, true, ok, today).qualified).toBe(false);
});
it('仅近期同客户同一经确认渠道的同步来信可证明往来，退信和退订不计', () => {
  expect(verifiedResponse(channel, [message], now)).toBe(true);
  for (const change of [
    { channelId: 'other' },
    { companyId: 'other' },
    { customerId: 'other' },
    { tenantId: 'other' },
    { direction: 'OUTBOUND' },
    { origin: 'MANUAL_IMPORT' },
    { externalReference: null },
    { occurredAt: '2026-01-03T00:00:00Z' },
    { originalText: 'Unsubscribe' },
    { originalText: 'Out of office' },
    { originalText: 'Address not found' },
  ])
    expect(verifiedResponse(channel, [{ ...message, ...change }], now)).toBe(false);
  expect(verifiedResponse({ ...channel, verificationStatus: 'UNVERIFIED' }, [message], now)).toBe(false);
});
