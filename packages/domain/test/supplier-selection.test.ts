import { it, expect } from 'vitest';
import { supplierSelectionTerms as read } from '../src/intelligence/supplier-selection.js';
import { inspectSourcing } from '../src/research/sourcing-signals.js';
it('keeps acceptance of equivalents and document dates separate from nomination', () => {
  expect(read('Equivalent brands accepted. Delivery: 2027-01-30. Bid deadline 2026-12-28.')).toMatchObject({
    status: 'UNKNOWN',
    lockDate: undefined,
  });
  expect(read('Xác nhận của đơn vị sử dụng cuối cùng ký từ 01/12/2023')).toMatchObject({ reference: true, lockDate: undefined });
  expect(read('原厂锁定日期：2027年1月3日')).toMatchObject({ lockDate: '2027-01-03' });
  expect(read('Manufacturer nomination deadline: 2027-02-29')).toMatchObject({ ambiguous: true, lockDate: undefined });
  expect(read('Brand lock date: 2026-12-20. Brand lock date: 2026-12-21')).toMatchObject({ ambiguous: true, lockDate: undefined });
  expect(read('Supplier selection deadline: 02/03/2027')).toMatchObject({ ambiguous: true, lockDate: undefined });
});
it('distinguishes supplier invitations from permission to change manufacturers', () => {
  expect(read('We invite backup suppliers for packing materials. Manufacturer change requires prior written approval.')).toMatchObject({
    status: 'INVITED',
    conditional: true,
  });
  expect(read('We do not accept alternative suppliers.')).toMatchObject({ status: 'CLOSED' });
  expect(read('我们接受第二供应商。暂不接受第二供应商。').status).toBe('CONFLICT');
  expect(read('We accept alternative suppliers only if approved').status).toBe('UNKNOWN');
  expect(read('Aceitamos fornecedores alternativos').status).toBe('INVITED');
  expect(read('Chúng tôi chấp nhận nhà cung cấp thứ hai').status).toBe('INVITED');
});
it('reads product-level vendor policy from a procurement page, without manufacturing an RFQ', async () => {
  const website = 'https://example.vn/';
  const product = 'translation services';
  const r = await inspectSourcing(
    {
      fetch: async () => ({
        canonicalUrl: website,
        title: 'Procurement',
        text: 'We accept second suppliers for translation services. We accept second suppliers for spare parts.',
        warnings: [],
      }),
    },
    { website, company: 'Example Co', country: 'VN', product, keyword: product, signal: AbortSignal.timeout(1000) },
  );
  expect(r.signals).toHaveLength(1);
  expect(r.signals[0]).toMatchObject({ kind: 'SUPPLIER_ENTRY', scope: 'PRODUCT' });
});
