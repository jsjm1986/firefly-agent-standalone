import { expect, it, vi } from 'vitest';
import type { ProcurementWatch, PurchaseRecord, SupplyTrace } from '@firefly/shared';
import { groupBuyers, historyDiff, readBuyerHistory } from '../src/workflows/historical-buyers.js';
import { lookupDomains } from '../src/workflows/mailbox-check.js';
import { historyOf } from '../src/workflows/purchase-history.js';

const day = (ago: number) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
const state = { countries: ['BR'], reportId: 'report', product: 'pumps' } as ProcurementWatch;
const record: PurchaseRecord = {
  kind: 'CONTRACT',
  ref: 'BRA-1234',
  country: 'BR',
  buyer: 'North Machinery',
  supplier: 'Pumps Ltd',
  buyerId: '01234',
  product: 'pumps',
  date: day(2),
  scope: 'PRODUCT',
  origin: 'PUBLIC',
  url: 'https://example.org/contract',
};
const group = (rows: PurchaseRecord[], supply: SupplyTrace[] = []) =>
  groupBuyers({ country: 'BR', rows, gaps: [], checkedAt: new Date().toISOString() }, state, supply, []);

it('没有在招公告也能识别真实买方，不混入供货方或重复的单据，供应方变化仅提醒一次', () => {
  const a = group([record, record, { ...record, origin: 'DOCUMENT' }]);
  const b = group([record, { ...record, supplier: 'Second Vendor', ref: 'BR-B', date: day(1) }]);
  expect(a.candidates).toHaveLength(1);
  expect(a.candidates[0]?.purchases?.rows).toHaveLength(1);
  expect(a.candidates[0]?.historyStatus).toBe('TRADE');
  expect(historyDiff([a], [b])).toHaveLength(1);
  expect(historyDiff([b], [b])).toHaveLength(0);
  expect(group([record, { ...record, buyerId: '67890' }]).candidates).toHaveLength(0);
  expect(group([record, { ...record, buyer: 'Alias Ltd' }]).candidates).toHaveLength(0);
  expect(group([{ ...record, date: day(1400) }]).candidates[0]?.priority).toBe('HOLD');
});
it('采购周期排除授标、用户摘要和海关月份，拒绝把月份扩充为具体出运日', () => {
  const series = [2, 32, 62].map((n, i) => ({ ...record, date: day(n), ref: 'BR-' + i }));
  expect(group(series).candidates[0]?.purchases?.cycle?.intervalDays).toBe(30);
  expect(group(series.map((r) => ({ ...r, kind: 'AWARD' }))).candidates[0]?.purchases?.cycle).toBeUndefined();
  expect(group(series.map((r) => ({ ...r, origin: 'DOCUMENT' }))).candidates[0]?.purchases?.cycle).toBeUndefined();
  const monthly: PurchaseRecord = {
    ...record,
    period: 'MONTH',
    kind: 'SHIPMENT',
    scope: 'CATEGORY',
    supplier: '',
    date: day(80).slice(0, 7),
  };
  expect(
    historyOf([monthly, { ...monthly, scope: 'PRODUCT' }, { ...monthly, date: day(0).slice(0, 7) }], record.buyer, 'BR', []).rows,
  ).toEqual([monthly]);
});
it('历史来源失效只保留上轮公开证据和时间，资料只在本地按当前企业重读，换税号时去掉旧月份', async () => {
  const old = group([
    record,
    { ...record, buyer: 'Private', buyerId: '345', origin: 'DOCUMENT' },
    { ...record, buyer: 'Monthly', buyerId: '789', hsCode: '851001' },
  ]);
  old.checkedAt = day(12);
  const repo = { listPurchaseDocuments: async () => [] };
  const inspectBuyerTransactions = vi.fn();
  const reader = {
    search: async () => [],
    inspectBuyerTransactions,
    inspectHistoricalBuyers: async () => {
      throw Error();
    },
  };
  const [batch] = await readBuyerHistory(repo as never, {} as never, 'tenant', { ...state, history: [old] }, {}, '841370', reader);
  expect(batch?.rows).toEqual([{ ...record, lastObserved: old.checkedAt }]);
  expect(batch?.checkedAt).toBe(old.checkedAt);
  expect(inspectBuyerTransactions).not.toHaveBeenCalled();
});
it('商业人选查询必须有明确授权、当轮官网和唯一的企业归属，屏蔽同域混用', async () => {
  const t = group([record]);
  const c = t.candidates[0]!;
  const find = vi.fn(async () => ({ rows: [], gaps: [] }));
  await lookupDomains([t], ['north.com'], find);
  Object.assign(c, { identityChecked: true, website: 'https://www.north.com' });
  await lookupDomains([t], [], find);
  await lookupDomains([{ ...t, stale: true }], ['north.com'], find);
  await lookupDomains([{ ...t, candidates: [c, { ...c, companyId: '999' }] }], ['north.com'], find);
  expect(find).not.toHaveBeenCalled();
  await lookupDomains([t], ['north.com', 'north.com', 'other.com'], find);
  expect(find).toHaveBeenCalledExactlyOnceWith('north.com');
});

it('仅从官方记录列出的网站查准入，要求同站标题复核，保持集团与子公司身份分离', async () => {
  const { supplierPages } = await import('../src/workflows/historical-buyers.js');
  const website = 'https://site.com/',
    c = group([{ ...record, website }]).candidates[0]!;
  const fetch = vi.fn(async (url: string) => ({
    canonicalUrl: url,
    title: 'Supplier Registration',
    text: 'document '.repeat(20),
    warnings: [],
    links: [
      { url: 'https://outside.org/', label: 'Vendor Registration' },
      { url: website + 'vendors', label: 'Supplier Registration' },
    ],
  }));
  expect(await supplierPages(c, { fetch })).toMatchObject([{ url: website + 'vendors', label: '供应商登记' }]);
  expect(c.identityChecked).toBe(false);
  expect(await supplierPages(group([{ ...record, website, origin: 'DOCUMENT' }]).candidates[0]!, { fetch })).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('资格预审咨询仅取明示的同域地址，不猜缺失字符，忽略第三方、脚本、营销及多收件人', async () => {
  const { supplierHelp } = await import('../../../packages/domain/src/source/website-fetcher.js');
  const page = new URL('https://www.acme.org/vendor');
  const html = (link: string, visible = '咨询') => '<p>如有疑问</p><li>联系人 <a href="mailto:' + link + '">' + visible + '</a></li>';
  expect(supplierHelp(html('vendor@acme.org', 'vendoracme.org'), page)).toMatchObject([{ email: 'vendor@acme.org' }]);
  expect(supplierHelp(html('vendor@elsewhere.org'), page)).toEqual([]);
  expect(supplierHelp(html('vendor@acme.org', 'other@acme.org'), page)).toEqual([]);
  expect(supplierHelp(html('vendor@acme.org?cc=test@acme.org'), page)).toEqual([]);
  expect(supplierHelp('<script>' + html('vendor@acme.org') + '</script>' + html('sales@acme.org'), page)).toEqual([]);
});
it('采购名录仅同域公开记录匹配后允许用户单独选择核验，冲突或过期撤销', async () => {
  const { eligibleAddresses } = await import('@firefly/shared');
  const t = group([record]),
    c = t.candidates[0]!,
    email = 'anne@north.com',
    checkedAt = new Date().toISOString();
  c.website = 'https://north.com';
  c.identityChecked = true;
  c.directory = [{ email, checkedAt, role: 'Purchasing Manager', source: c.website, name: 'Anne Jones', lastSeen: day(1) }];
  expect(eligibleAddresses([t]).size).toBe(0);
  c.directoryReviews = [{ email, status: 'MATCH', checkedAt, reason: '', urls: [c.website] }];
  expect(eligibleAddresses([t]).has(email)).toBe(true);
  c.directoryReviews[0]!.status = 'CONFLICT';
  expect(eligibleAddresses([t]).size).toBe(0);
  c.directoryReviews[0]!.status = 'MATCH';
  c.directoryReviews[0]!.checkedAt = day(10);
  expect(eligibleAddresses([t]).size).toBe(0);
});

it('核实名录企业后从官网寻找采购条款，排除销售条款、无正文、第三方及未核验主体', async () => {
  const { supplierPages } = await import('../src/workflows/historical-buyers.js');
  const website = 'https://atlas.ca/contact';
  const c = group([record]).candidates[0]!;
  Object.assign(c, { website, identityChecked: true });
  const page = 'https://atlas.ca/purchase-terms-and-conditions/';
  const fetch = vi.fn(async (url: string) => ({
    canonicalUrl: url,
    title: 'Purchase terms and conditions',
    text: 'Terms for our suppliers. '.repeat(8),
    warnings: [],
    links: [
      { url: 'https://elsewhere.ca/purchase-terms', label: 'Purchase terms' },
      { url: 'https://atlas.ca/sales', label: 'Terms of sale' },
      { url: page, label: 'Purchase terms and conditions' },
    ],
  }));
  expect(await supplierPages(c, { fetch })).toMatchObject([{ url: page, origin: 'WEBSITE', label: '采购条款' }]);
  expect(fetch.mock.calls.map((args) => args[0])).toEqual(['https://atlas.ca/', page]);
  expect(await supplierPages({ ...c, identityChecked: false }, { fetch })).toEqual([]);
  expect(await supplierPages(c, { fetch: async (url) => ({ ...(await fetch(url)), text: 'Sale to customers. '.repeat(10) }) })).toEqual([]);
});
