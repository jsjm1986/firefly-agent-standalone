import { expect, it } from 'vitest';
import type { SupplyCandidate, SourcingSignal } from '@firefly/shared';
import { productInquiry, sourcingReview } from '../src/workflows/sourcing-review.js';

const checkedAt = '2026-12-12',
  now = Date.parse(checkedAt),
  url = 'https://buyer.co.uk/';
const signal: SourcingSignal = { kind: 'RFQ', scope: 'PRODUCT', checkedAt, url, excerpt: 'Seeking auditors', deadline: '2026-12-20' };
const buyer = (...signals: SourcingSignal[]): SupplyCandidate => ({
  company: 'Harbour',
  country: 'GB',
  website: url,
  identityChecked: true,
  next: '',
  reason: '',
  evidence: [],
  priority: 'CHECK',
  sourcing: { signals, checked: [url], gaps: [] },
  findings: [
    {
      name: 'Alex',
      kind: 'PERSON_EMAIL',
      role: 'Procurement director',
      mx: 'FOUND',
      authority: 'PURCHASING_HEAD',
      tenure: 'CURRENT_DIRECTORY',
      email: 'alex@buyer.co.uk',
      sourceUrl: url,
      anchorUrl: url,
      checkedAt,
      sourceExcerpt: 'Alex procurement',
      countryCode: 'GB',
    },
  ],
});
const ctx = { market: true, ready: true, customerFit: true, directInquiry: false };

it('只有企业自己的产品询价和供需双方都满足核对条件才提示初步匹配', () => {
  expect(sourcingReview(buyer(signal), ctx, now)).toMatchObject({ fit: 'POTENTIAL', demand: 'CURRENT' });
  for (const patch of [{ market: false }, { ready: false }, { customerFit: false }])
    expect(sourcingReview(buyer(signal), { ...ctx, ...patch }, now).fit).toBe('REVIEW');
  expect(sourcingReview({ ...buyer(signal), findings: [] }, ctx, now).fit).toBe('REVIEW');
  expect(sourcingReview({ ...buyer(signal), identityChecked: false }, ctx, now).demand).toBe('UNKNOWN');
  expect(sourcingReview(buyer(signal), { ...ctx, holdReason: '等下季度' }, now).fit).toBe('HOLD');
});
it('自产、过时、企业级原料、待定时间、供应商注册、历史授标与真实在采分开', () => {
  for (const patch of [
    { kind: 'IN_HOUSE' },
    { kind: 'SUPPLIER_ENTRY' },
    { scope: 'COMPANY' },
    { kind: 'IMPORT', scope: 'COMPANY', published: checkedAt },
    { deadline: checkedAt },
    { deadline: undefined },
    { checkedAt: '2026-12-01' },
    { checkedAt: '2026-12-13' },
  ])
    expect(sourcingReview(buyer({ ...signal, ...patch } as SourcingSignal), ctx, now).demand).toBe('UNKNOWN');
  expect(sourcingReview(buyer({ ...signal, kind: 'OUTSOURCE', origin: 'CONTRACT', published: checkedAt }), ctx, now)).toMatchObject({
    demand: 'HISTORY',
    fit: 'REVIEW',
  });
  expect(sourcingReview(buyer(signal, { ...signal, kind: 'NO_PURCHASE' }), ctx, now)).toMatchObject({ demand: 'CONFLICT', fit: 'HOLD' });
});
it('回复和同产品明确询价分开，拒绝、引文、转发及相似词均不认定', () => {
  const reply = { ...buyer(), replyConfirmed: true };
  expect(sourcingReview(reply, ctx, now).fit).toBe('REVIEW');
  expect(sourcingReview(reply, { ...ctx, directInquiry: true }, now).fit).toBe('REPLIED');
  expect(productInquiry('Please quote for translation services.', 'translation services')).toBe(true);
  expect(productInquiry('请给玻璃瓶报价', '玻璃瓶')).toBe(true);
  for (const line of [
    'Thanks\n> Please quote pump',
    'Please quote another product. We offer pump',
    'Please quote pumpjack',
    'No need to send a quote for pump',
    'Auto-reply: Please quote pump',
    'Please quote for parts excluding pump',
  ])
    expect(productInquiry(line, 'pump')).toBe(false);
});
