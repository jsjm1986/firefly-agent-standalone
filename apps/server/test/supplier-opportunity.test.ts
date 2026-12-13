import { expect, it } from 'vitest';
import type { PurchaseRecord, SourcingSignal, SupplyCandidate } from '@firefly/shared';
import { supplierOpportunity } from '../src/workflows/supplier-opportunity.js';

const checkedAt = '2026-12-12T12:00:00Z',
  now = Date.parse(checkedAt);
const url = 'https://buyer.example/notice';
const contract: PurchaseRecord = {
  country: 'GB',
  buyer: 'Works',
  supplier: 'A Ltd',
  ref: 'AB1',
  date: '2026-11-20',
  kind: 'CONTRACT',
  origin: 'PUBLIC',
  scope: 'PRODUCT',
  product: 'Consulting',
  url,
};
const rfq: SourcingSignal = { url, kind: 'RFQ', scope: 'PRODUCT', excerpt: 'Consulting', checkedAt, deadline: '2026-12-19' };
const buyer = (rows: PurchaseRecord[] = [], signals: SourcingSignal[] = []): SupplyCandidate => ({
  company: 'Works',
  country: 'GB',
  identityChecked: true,
  findings: [],
  priority: 'CHECK',
  reason: '',
  next: '',
  evidence: [],
  purchases: { rows, gaps: [], checkedAt },
  sourcing: { signals, gaps: [], checked: [url] },
});
const read = (rows: PurchaseRecord[]) => supplierOpportunity(buyer(rows), now);
const recurring: PurchaseRecord[] = ['2026-09-21', '2026-10-21', '2026-11-20'].map((date, i) => ({ ...contract, date, ref: 'A' + i }));

it('缺少证据、日期异常、主体不符、买卖双方相同或单据日期冲突，不给出采购推断', () => {
  expect(read([])).toBeUndefined();
  for (const patch of [
    { date: '2026-12-13' },
    { date: '2026-02-30' },
    { buyer: 'Other' },
    { supplier: 'WORKS' },
    { country: 'US' },
    { supplierId: 'ID', buyerId: 'ID' },
  ])
    expect(read([{ ...contract, ...patch }])).toBeUndefined();
  expect(read([contract, { ...contract, date: '2026-11-23', origin: 'LICENSED' }])).toBeUndefined();
});

it('授标、品类、月度汇总、补录、未知供货方和陈旧记录仅提示核对，不列为实际供货方', () => {
  const cases: [Partial<PurchaseRecord>, string][] = [
    [{ kind: 'AWARD' }, '授标'],
    [{ scope: 'CATEGORY' }, '品类'],
    [{ period: 'MONTH', date: '2026-11', kind: 'SHIPMENT', scope: 'CATEGORY' }, '月份'],
    [{ origin: 'DOCUMENT' }, '补录'],
    [{ supplier: '' }, '缺少'],
    [{ supplier: '[REDACTED]' }, '缺少'],
    [{ date: '2022-01-01' }, '三年'],
  ];
  for (const [patch, why] of cases)
    expect(read([{ ...contract, ...patch }])).toMatchObject({
      stage: 'RECHECK',
      suppliers: [],
      why: expect.stringContaining(why),
      refs: ['AB1'],
    });
});

it('授权和公开的同产品交易可供核查备选资格，补录和授标不混入供货方', () => {
  const rows: PurchaseRecord[] = [
    contract,
    { ...contract, ref: 'L1', supplier: 'B', origin: 'LICENSED' },
    { ...contract, ref: 'C1', supplier: 'C', origin: 'DOCUMENT' },
    { ...contract, ref: 'D1', supplier: 'D', kind: 'AWARD' },
  ];
  expect(read(rows)).toMatchObject({
    stage: 'ALTERNATE',
    suppliers: ['A Ltd', 'B'],
    refs: ['AB1', 'L1'],
    why: expect.stringContaining('同日'),
  });
  rows[1]!.date = '2026-11-21';
  expect(read(rows)?.why).toContain('尚不能确认更换');
});

it('同日分批、补录和签约出运交叉均不补足复核周期', () => {
  const first = recurring[0]!;
  expect(read(recurring.map((r) => ({ ...r, date: first.date })))).toMatchObject({ stage: 'ALTERNATE', reviewAt: undefined });
  for (const patch of [{ origin: 'DOCUMENT' }, { kind: 'SHIPMENT' }, { kind: 'AWARD' }, { scope: 'CATEGORY' }] as const)
    expect(read([{ ...first, ...patch }, ...recurring.slice(1)])?.stage).toBe('ALTERNATE');
});

it('只按同类型的独立交易日期安排复核，过期后不循环外推，出运提示核对分批交付', () => {
  const rows = recurring.map((r) => ({ ...r, origin: 'LICENSED' as const, kind: 'SHIPMENT' as const }));
  expect(read(rows)).toMatchObject({ stage: 'RENEWAL', reviewAt: '2026-12-09', why: expect.stringContaining('分批履约') });
  expect(read(recurring)).toMatchObject({ stage: 'RENEWAL', next: expect.stringContaining('合同期限') });
  expect(supplierOpportunity(buyer(rows), Date.parse('2026-12-03'))).toMatchObject({ stage: 'ALTERNATE', reviewAt: '2026-12-09' });
  expect(supplierOpportunity(buyer(rows), Date.parse('2027-02-01'))?.reviewAt).toBeUndefined();
});

it('有近期可信来信先看对话，明确同产品直接询价才进入在期处理', () => {
  const c = { ...buyer(recurring), replyConfirmed: true };
  expect(supplierOpportunity(c, now)).toMatchObject({ stage: 'RECHECK', next: expect.stringContaining('最近一轮') });
  c.review = { demand: 'CURRENT', fit: 'REPLIED', next: '', missing: [], reasons: [] };
  expect(supplierOpportunity(c, now)).toMatchObject({ stage: 'OPEN', why: expect.stringContaining('向我方询价') });
});

it('核对当前询价时排除过期、主体未核官网、非本品和未来信息，官方公告保留来源', () => {
  const c = { ...buyer([], [rfq]), identityChecked: false };
  expect(supplierOpportunity(c, now)).toBeUndefined();
  for (const patch of [
    { scope: 'COMPANY' },
    { deadline: '2026-12-12' },
    { deadline: '2026-13-01' },
    { checkedAt: '2026-12-01' },
    { published: '2026-12-13' },
    { kind: 'SUPPLIER_ENTRY' },
  ] as const)
    expect(supplierOpportunity(buyer([], [{ ...rfq, ...patch }]), now)).toBeUndefined();
  c.sourcing!.signals[0] = { ...rfq, origin: 'NOTICE' };
  expect(supplierOpportunity(c, now)).toMatchObject({ stage: 'OPEN', refs: [url] });
});

it('暂缓、否定信号与客户反馈限制优先于询价、交易和可复核周期', () => {
  const c = buyer(recurring, [rfq]);
  expect(supplierOpportunity({ ...c, priority: 'HOLD' }, now)).toMatchObject({ stage: 'HOLD', suppliers: [], refs: [] });
  expect(
    supplierOpportunity(
      { ...c, assurance: [{ job: 'LISTED', mail: 'BOUNCED', checkedAt, urls: [], reasons: [], name: 'Kim', role: '采购经理' }] },
      now,
    )?.stage,
  ).toBe('HOLD');
  c.review = { demand: 'CURRENT', fit: 'HOLD', next: '等下季度', missing: [], reasons: [] };
  expect(supplierOpportunity(c, now)).toMatchObject({ stage: 'HOLD', next: '等下季度' });
  expect(supplierOpportunity(buyer([], [rfq, { ...rfq, kind: 'NO_PURCHASE' }]), now)?.stage).toBe('HOLD');
});
