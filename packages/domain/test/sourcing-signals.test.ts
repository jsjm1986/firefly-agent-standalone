import { it, expect, describe, vi } from 'vitest';
import { inspectSourcing } from '../src/research/sourcing-signals.js';

const website = 'https://example.vn/';
const input = {
  website,
  company: 'Vina Electric',
  product: '玻璃绝缘子',
  keyword: 'glass insulators',
  country: 'VN',
  signal: new AbortController().signal,
};
const page = (text: string, canonicalUrl = website) => ({ text, canonicalUrl, title: 'Company', warnings: [] });
const check = (text: string, keyword = input.keyword) => inspectSourcing({ fetch: async () => page(text) }, { ...input, keyword });
describe('企业官网采购方向核验', () => {
  it('明确销售的原料与服务同样能识别，并允许带年份的采购路径', async () => {
    for (const product of ['copper raw materials', 'translation services']) {
      const url = website + 'procurement/2030/rfq';
      const result = await inspectSourcing(
        {
          fetch: async (link) =>
            link === website
              ? { ...page('Procurement'), links: [{ url, label: 'RFQ' }] }
              : page('We request quotations for ' + product + '; deadline: 2030-12-15', url),
        },
        { ...input, product, keyword: '' },
      );
      expect(result.signals).toMatchObject([{ url, kind: 'RFQ', scope: 'PRODUCT', deadline: '2030-12-15' }]);
    }
  });
  it.each([
    ['We import glass insulators from qualified overseas suppliers.', 'IMPORT', 'PRODUCT'],
    ['We buy glass insulators from external suppliers.', 'OUTSOURCE', 'PRODUCT'],
    ['We do not buy glass insulators.', 'NO_PURCHASE', 'PRODUCT'],
    ['Vina Electric sở hữu nhà máy sản xuất thiết bị điện.', 'IN_HOUSE', 'COMPANY'],
    ['Chúng tôi trực tiếp nhập khẩu nguyên liệu.', 'IMPORT', 'COMPANY'],
    ['Importamos isoladores de vidro.', 'IMPORT', 'COMPANY'],
    ['我司外购玻璃绝缘子。', 'OUTSOURCE', 'PRODUCT'],
    ['本公司不再采购玻璃绝缘子。', 'NO_PURCHASE', 'PRODUCT'],
    ['Register as a supplier to our company', 'SUPPLIER_ENTRY', 'COMPANY'],
  ])('%s', async (text, kind, scope) => {
    expect((await check(text)).signals).toMatchObject([{ kind, scope, url: website, excerpt: text }]);
  });
  it.each([
    'We sell glass insulators to government agencies.',
    'We won the tender for glass insulators.',
    'We invite bids on behalf of our clients.',
    'Công ty cung cấp vật tư thiết bị điện',
    'Vina Electric tìm kiếm đại lý.',
    'Other Company imports glass insulators.',
    '我们向政府供应玻璃绝缘子。',
    'We do not import glass insulators.',
  ])('排除 %s', async (text) => {
    expect((await check(text)).signals).toEqual([]);
  });
  it('同一条询价核实发布日期、截止日，既往截止不改为当前，不串联下一条日期', async () => {
    const result = await check(
      'We request quotes for glass insulators; published: 01/02/2022; deadline: 28/02/2022\nWe request quotations for cables\nDeadline: 2030-01-01',
    );
    expect(result.signals).toMatchObject([
      { kind: 'RFQ', scope: 'PRODUCT', published: '2022-02-01', deadline: '2022-02-28' },
      { kind: 'RFQ', scope: 'COMPANY' },
    ]);
    expect(result.signals[1]?.deadline).toBeUndefined();
  });
  it('保留同句已发布的历史记录，不把其他产品的拒采扩展至该公司', async () => {
    const result = await check('Published: 2024-02-15 | We import glass insulators.\nWe do not buy paint.');
    expect(result.signals).toMatchObject([{ kind: 'IMPORT', origin: 'WEBSITE', scope: 'PRODUCT', published: '2024-02-15' }]);
  });
  it.each(['deadline: 31/02/2028', 'deadline: 2028-03-01, deadline: 2028-03-02', 'published: 2022-01-15, deadline: 2021-12-01'])(
    '拒绝冲突日期 %s',
    async (stamp) => {
      expect((await check('We request quotes for glass insulators, ' + stamp)).signals).toEqual([]);
    },
  );
  it('至多跟进三个同站链接，原料进口与自产并存；不读取博客、跨域、带凭据页面', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === website)
        return {
          ...page('Vina Electric sở hữu nhà máy sản xuất thiết bị điện.'),
          links: [
            '/about',
            '/procurement',
            '/suppliers',
            '/truy-xuat-nguon-goc-xuat-xu-san-pham/',
            '/blog/rfq',
            'https://other.vn/suppliers',
            '/rfq?token=abc',
          ].map((url) => ({ url, label: '' })),
        };
      if (url.endsWith('suppliers')) throw new Error();
      return page(
        url.includes('truy-xuat')
          ? 'Nguyên liệu chính: Nhập khẩu từ các nhà cung cấp uy tín toàn cầu'
          : 'RFQ: glass insulators, deadline: 2030-01-01',
        url,
      );
    });
    const result = await inspectSourcing({ fetch }, input);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(result.signals).toMatchObject([
      { kind: 'IN_HOUSE' },
      { kind: 'RFQ', scope: 'PRODUCT', deadline: '2030-01-01' },
      { kind: 'IMPORT', scope: 'COMPANY' },
    ]);
    expect(result.checked).toHaveLength(3);
    expect(result.gaps).toHaveLength(1);
  });
  it('从同站文章索引发现原料来源页，地图仅用于定位，最多三次补查且不把进口原料写成进口成品', async () => {
    const trace = website + 'truy-xuat-nguon-goc-xuat-xu-san-pham/';
    const fetch = vi.fn(async (url: string) => {
      if (url === website) return { ...page('Vina Electric sở hữu nhà máy sản xuất thiết bị điện.'), links: [] };
      if (url === website + 'sitemap.xml')
        return page(
          '<sitemapindex><loc>https://other.vn/post-sitemap.xml</loc><loc>' + website + 'post-sitemap.xml</loc></sitemapindex>',
          website + 'sitemap_index.xml',
        );
      if (url === website + 'post-sitemap.xml')
        return page(
          '<urlset><loc>https://other.vn/rfq</loc><loc>' +
            website +
            'supplier?token=secret</loc><loc>' +
            trace +
            '</loc>We buy glass insulators.</urlset>',
          url,
        );
      return page('✔️ Nguyên liệu chính: Nhập khẩu từ các nhà cung cấp uy tín toàn cầu', url);
    });
    const out = await inspectSourcing({ fetch }, input);
    expect(fetch.mock.calls.map(([u]) => u)).toEqual([website, website + 'sitemap.xml', website + 'post-sitemap.xml', trace]);
    expect(out.checked).toEqual([website, trace]);
    expect(out.signals).toMatchObject([{ kind: 'IN_HOUSE' }, { kind: 'IMPORT', scope: 'COMPANY', url: trace }]);
  });
});
