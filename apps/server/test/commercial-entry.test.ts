import { it, expect } from 'vitest';
import type { SupplyTrace, SupplyCandidate, PurchaseRecord, ProcurementClue } from '@firefly/shared';
import { commercialEntry, sellerScope, channelWindows } from '../src/workflows/commercial-entry.js';
import { supplierOpportunity } from '../src/workflows/supplier-opportunity.js';
import { attachProjectHistory } from '../src/workflows/historical-buyers.js';
import { watchDiff } from '../src/workflows/procurement-watch.js';
import type { Claim } from '../src/db/types.js';
const now = Date.now(),
  date = (offset: number) => new Date(now + offset * 86400000).toISOString().slice(0, 10),
  today = date(0);
const company = 'North Services',
  buyer = 'City Utility',
  url = 'https://city.example.org/tender';
const make = (): SupplyCandidate => ({
  identityChecked: true,
  website: url,
  company,
  country: 'IE',
  companyId: '42',
  reason: '',
  next: '',
  evidence: [],
  findings: [],
  priority: 'CHECK',
});
const scope = { ready: true, market: true, blockers: [], variants: [], customerFit: true };
const offer = (c: SupplyCandidate) => {
  c.opportunity = supplierOpportunity(c, now);
  return commercialEntry(c, scope, now);
};
const record = (days: number): PurchaseRecord => ({
  origin: 'PUBLIC',
  buyer: company,
  buyerId: '42',
  supplier: 'Cloud Co',
  product: 'Backup',
  ref: String(days),
  country: 'IE',
  url,
  date: date(days),
  kind: 'CONTRACT',
  scope: 'PRODUCT',
});
const subject = (rows: PurchaseRecord[]) => ({ ...make(), purchases: { rows, gaps: [], checkedAt: today } });
const trace = (): SupplyTrace => ({
  product: 'Backup',
  country: 'IE',
  buyer: '',
  basis: 'HISTORY',
  reportId: 'a',
  checkedAt: today,
  sources: [],
  gaps: [],
  candidates: [],
  demands: [],
});
const n: ProcurementClue = {
  noticeId: 'x',
  country: 'IE',
  product: 'Backup',
  buyer,
  url,
  reportId: 'a',
  checked: today,
  published: date(-5),
  stage: 'context',
  deadline: date(12),
  bidScope: 'DOMESTIC',
  pendingReview: true,
  title: 'IT',
  note: '',
  excerpt: 'Backup',
};
const bidder = () => {
  const c = make();
  c.evidence = ['IB2500000001-00', 'IB2500000001-01', 'IB2600000012-00'].map((noticeId, i) => ({
    company,
    companyId: '42',
    companyCountry: 'IE',
    role: 'BIDDER',
    origin: 'PUBLIC',
    buyer,
    title: 'Backup',
    noticeId,
    date: date(i === 2 ? -20 : -370),
    url,
    excerpt: 'Backup',
    match: 'CATEGORY',
    path: 'BUYER',
  }));
  return c;
};
it('keeps variants as a clarification only and does not expose sensitive variants', () => {
  const facts = ['基础版数据清洗服务', '私有版数据清洗服务'].flatMap((product, i) =>
    ['CORE_PRODUCT', 'APPLICATION'].map(
      (category) =>
        ({
          product,
          category,
          claimText: '用于电商数据处理',
          evidenceSourceId: 's',
          evidenceExcerpt: '用于电商数据处理',
          sensitive: !!i,
        }) as Claim,
    ),
  );
  expect(sellerScope(facts, '数据清洗服务', false)).toMatchObject({ ready: false, variants: ['基础版数据清洗服务'] });
});
it('contract dates override generic alternate supplier assumptions and never imply orders', () => {
  const c = subject([{ ...record(-210), contractEnd: date(27) }]);
  expect(offer(c)).toMatchObject({ kind: 'CONTRACT', reviewAt: date(-3), qualified: false });
  expect(offer(subject([{ ...record(-210), contractEnd: date(27), scope: 'CATEGORY' }]))?.kind).toBe('VERIFY');
  expect(offer(subject([record(-25)]))?.kind).toBe('ALTERNATE');
});
it('keeps split deliveries, stale agreements and recurring services separate', () => {
  const rows = [-87, -57, -27].map(record);
  expect(offer(subject(rows))?.kind).toBe('REPLENISH');
  expect(offer(subject(rows.map((r) => ({ ...r, contractBasis: 'AGREEMENT' }))))?.kind).toBe('VERIFY');
  expect(offer(subject(rows.map((r) => ({ ...r, date: today }))))?.kind).toBe('ALTERNATE');
});
it('repeated bids use different projects, preserve the original date and exclude revisions', () => {
  const c = bidder();
  expect(offer(c)).toMatchObject({ kind: 'BID', reviewAt: date(1), projects: 2, qualified: false });
  c.evidence[2]!.role = 'WINNER';
  expect(offer(c)).toMatchObject({ kind: 'AWARD', reviewAt: date(10) });
  c.evidence[2]!.companyId = '88';
  expect(offer(c)?.kind).toBe('VERIFY');
});
it('a second domestic project schedules research without assigning a participant or combining reports', () => {
  const windows = channelWindows(
    trace(),
    [
      n,
      n,
      { ...n, reportId: 'b', noticeId: 'y' },
      { ...n, country: 'PL', noticeId: 'z' },
      { ...n, deadline: today },
      { ...n, product: 'Proxy', noticeId: 'k' },
      { ...n, checked: date(-3), noticeId: 'l' },
    ],
    today,
  );
  expect(windows).toHaveLength(1);
  const c = bidder();
  expect(commercialEntry(c, scope, now, windows)).toMatchObject({ deadline: date(12), reviewAt: date(-2), qualified: false, projects: 2 });
  expect(commercialEntry(c, scope, now, [{ ...windows[0]!, buyer: 'Other' }])?.windows).toBeUndefined();
  expect(commercialEntry(c, scope, now + 3 * 86400000, windows)?.windows).toBeUndefined();
});
it('domestic procurement prompts once per threshold and never converts to direct outreach', () => {
  expect(watchDiff([n], [n], today, date(-3))).toHaveLength(1);
  expect(watchDiff([n], [n], today, date(-1))).toHaveLength(0);
  expect(watchDiff([n], [{ ...n, pendingReview: false }], today, date(-3))).toHaveLength(0);
});
it('market, role, customer and contact restrictions dominate evidence', () => {
  const c = bidder();
  c.priorConversation = true;
  expect(offer(c)?.kind).toBe('RETURN');
  c.priority = 'HOLD';
  expect(offer(c)).toBeUndefined();
  const q = make();
  q.review = { fit: 'REPLIED', demand: 'CURRENT', missing: [], reasons: [], next: '' };
  q.replyConfirmed = true;
  q.buyerLink = { evidence: 'INQUIRY', people: [], months: 0, years: 0, note: '', contactable: true };
  q.decisionChain = {
    audit: { matched: true, demand: true, approval: true, recipient: true, transaction: false, gaps: [] },
    relationships: [],
    activity: [],
    routes: [],
    liaisons: [],
    questions: [],
  };
  expect(offer(q)?.qualified).toBe(true);
  for (const extra of [{ market: false }, { ready: false }, { customerFit: false }, { blockers: ['未确认'] }])
    expect(commercialEntry(q, { ...scope, ...extra }, now)?.qualified).toBe(false);
  q.decisionChain.authority = { name: 'N', scope: 'DENIED', at: today, sourceId: 'x' };
  expect(offer(q)?.qualified).toBe(false);
});
it('archive-only project records survive without a live RFQ and cannot supply an identity or contact permission', () => {
  const doc = {
    url: 'https://dauthau.asia/ketquamothau/backup-IB2600000012-00.html',
    text:
      'Mã TBMT IB2600000012-00 Trạng thái Hoàn thành mở thầu Tên gói thầu Backup Chủ đầu tư City Utility Loại Hàng hóa Mở thầu vào 14:00 ' +
      date(-20).split('-').reverse().join('/') +
      ' Thông tin nhà thầu tham dự #1 CÔNG TY TNHH CLOUD Mã định danh (theo MSC mới) vn0101010101',
  };
  const t = trace();
  t.country = 'VN';
  attachProjectHistory(t, 'Backup', [doc, doc]);
  expect(t.candidates).toHaveLength(1);
  expect(t.candidates[0]).toMatchObject({
    identityChecked: false,
    priority: 'CHECK',
    findings: [],
    evidence: [{ origin: 'DOCUMENT', role: 'BIDDER' }],
  });
  expect(offer(t.candidates[0]!)?.qualified).toBe(false);
  const other = trace();
  other.country = 'VN';
  other.product = 'Logistics';
  attachProjectHistory(other, 'Logistics', [doc]);
  expect(other.candidates).toHaveLength(0);
});
