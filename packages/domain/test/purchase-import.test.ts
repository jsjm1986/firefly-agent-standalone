import { expect, it, vi, afterEach, beforeEach } from 'vitest';
import { parsePurchaseImport } from '../src/intelligence/purchase-import.js';

const scope = { country: 'VN', product: 'Industrial pump A1', keyword: 'pump', hsCode: '841370' };
const base = {
  country: 'VN',
  date: '2026-06-11',
  buyer: 'North Harbour Machinery',
  supplier: 'Ocean Works Pte',
  product: 'Supply of Industrial pump A1',
  kind: 'CONTRACT',
  ref: 'CON-91',
  url: 'https://trade.gov.vn/contracts/CON-91',
};
const parse = (...data: unknown[]) => parsePurchaseImport(JSON.stringify(data), scope);
const head = '记录类型,采购方国家,日期,买方,卖方,产品名称,单据编号,来源链接,买方登记号,卖方登记号,HS编码,金额,币种';
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-12T03:00:00Z'));
});
afterEach(() => vi.useRealTimers());

it('中文 CSV 解析 BOM、双引号、换行、含逗号的名称和金额，保存注册号的前导零', () => {
  const row =
    '合同,越南,2026/6/11,"Harbour, ""East"" Ltd",Ocean Works,"Supply of\nIndustrial pump A1",CON-91,' +
    base.url +
    ',000991,003712,8413.70,"1,234.50",usd';
  const result = parsePurchaseImport('\uFEFF' + head + '\r\n' + row, scope);
  expect(result.gaps).toEqual([]);
  expect(result.rows).toEqual([
    {
      ...base,
      buyer: 'Harbour, "East" Ltd',
      supplier: 'Ocean Works',
      hsCode: '841370',
      amount: 1234.5,
      currency: 'USD',
      buyerId: '000991',
      supplierId: '003712',
      origin: 'DOCUMENT',
      scope: 'PRODUCT',
    },
  ]);
});

it('TSV 按提单号与实际出运日期识别运输，采购方国家不从发货地猜测', () => {
  const text =
    ['Importer Country', 'Shipment Date', 'Consignee', 'Shipper', 'Goods Description', 'B/L No.', 'Source URL'].join('\t') +
    '\n' +
    ['Viet Nam', base.date, base.buyer, base.supplier, base.product, 'BL007', base.url].join('\t');
  expect(parsePurchaseImport(text, scope).rows).toMatchObject([
    { kind: 'SHIPMENT', ref: 'BL007', country: 'VN', buyer: base.buyer, supplier: base.supplier },
  ]);
  expect(parsePurchaseImport(text.replace('Importer Country', 'Exporter Country'), scope).rows).toEqual([]);
  expect(parsePurchaseImport(text.replace('Shipment Date', 'Contract date'), scope).rows).toEqual([]);
});

it('已提取 Excel 逐工作表独立取列，省略空白造成错位时丢弃整行', () => {
  const header = '合同编号 | 签约日期 | 买方 | 卖方 | 进口国 | 标的 | 原文链接';
  const row = ['C-17', '45658', base.buyer, base.supplier, 'VN', base.product, base.url].join(' | ');
  const text = [
    '[工作表] 一',
    header,
    row,
    row.replace(base.supplier + ' | ', ''),
    '[工作表] 演示',
    header,
    row.replace('C-17', 'C-18'),
    '[工作表] 二',
    header,
    row.replace('C-17', 'C-19'),
  ].join('\n');
  const out = parsePurchaseImport(text, scope);
  expect(out.rows.map((r) => r.ref)).toEqual(['C-17', 'C-19']);
  expect(out.rows[0]?.date).toBe('2025-01-01');
  expect(out.gaps.join()).toContain('列数');
});

it('完全品名、型号边界、单独关键词与 HS 六位品类分开，不允许输入指定来源等级', () => {
  const result = parse(
    { ...base, origin: 'PUBLIC', scope: 'PRODUCT' },
    { ...base, product: 'Industrial pump A10', ref: 'C-02' },
    { ...base, product: 'Other goods', hsCode: '84137090', ref: 'C-03' },
    { ...base, product: 'Pumping station', ref: 'C-04' },
    { ...base, product: 'Other item', hsCode: '841371', ref: 'C-05' },
  );
  expect(result.rows.map((r) => [r.ref, r.scope, r.origin])).toEqual([
    ['CON-91', 'PRODUCT', 'DOCUMENT'],
    ['C-02', 'CATEGORY', 'DOCUMENT'],
    ['C-03', 'CATEGORY', 'DOCUMENT'],
  ]);
});

it('拒绝示例、撤单、未生效、日期无效、方向错误、单位或身份冲突与异常金额', () => {
  for (const patch of [
    { date: '2026-02-30' },
    { date: '2026-12-13' },
    { date: '01/02/2026' },
    { buyerId: 'VN-010', supplierId: 'VN010' },
    { direction: 'EXPORT' },
    { kind: 'AWARD' },
    { supplier: base.buyer },
    { supplier: '' },
    { country: 'BR' },
    { status: 'CANCELLED' },
    { demo: true },
    { ref: 'demo-01' },
    { ref: '=DANGEROUS()' },
    { amount: 1 },
    { amount: -10, currency: 'USD' },
    { amount: '10,5', currency: 'USD' },
    { amount: 50, currency: 'XYZ' },
    { product: 'Excluding industrial pump A1' },
    { buyerName: 'A second buyer' },
  ]) {
    expect(parse({ ...base, ...patch }).rows, JSON.stringify(patch)).toEqual([]);
  }
});

it('只允许公开 HTTPS 明细链接，拒绝私网、凭据和签名链接', () => {
  for (const url of [
    'http://trade.gov.vn/contract',
    'https://localhost/order/1',
    'https://192.168.1.1/order',
    'https://example.org/order/1',
    'https://trade.gov.vn/',
    'https://user:pw@trade.gov.vn/order/1',
    'https://trade.gov.vn/orders?apiKey=abc',
    'https://trade.gov.vn/orders?%74oken=abc',
  ]) {
    expect(parse({ ...base, url }).rows, url).toEqual([]);
  }
});

it('同一单据重复去重，冲突整单排除，其他单据不受影响，解析错误不返回半份结果', () => {
  const out = parse(base, base, { ...base, ref: 'C-02' }, { ...base, ref: 'C-02', buyer: 'Other Holding Company' });
  expect(out.rows.map((r) => r.ref)).toEqual([base.ref]);
  expect(out.gaps.join()).toContain('冲突');
  expect(parsePurchaseImport(head + '\n"unclosed', scope).rows).toEqual([]);
  expect(parsePurchaseImport('{wrong}', scope).rows).toEqual([]);
  expect(parsePurchaseImport(JSON.stringify({ records: [base] }), scope).rows).toHaveLength(1);
});

it('JSON 禁止重复属性、模拟数据外层标记和会丢精度的登记号', () => {
  const source = JSON.stringify(base).replace('"buyer":', '"buyer":"Different Ltd","buyer":');
  expect(parsePurchaseImport(source, scope).rows).toEqual([]);
  expect(parsePurchaseImport(JSON.stringify({ demo: true, records: [base] }), scope).rows).toEqual([]);
  expect(parse({ ...base, buyerId: 1e18 }).rows).toEqual([]);
  expect(parse({ ...base, hsCode: '123456' }).rows).toEqual([]);
});

it('跨行业产品中的测试、合成等普通词不作为模拟记录标记', () => {
  const product = 'Synthetic test equipment';
  expect(parsePurchaseImport(JSON.stringify({ ...base, product }), { country: 'VN', product, keyword: '' }).rows).toMatchObject([
    { scope: 'PRODUCT' },
  ]);
});
