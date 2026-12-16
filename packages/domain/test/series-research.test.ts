import { describe, it, expect } from 'vitest';
import { expandSeriesRoutes, verifiedSeries, seriesClaimProduct } from '../src/gateways/series-research.js';
import { gradeRole } from '../src/research/procurement-authority.js';
const family = '财务服务',
  excerpt = '提供基础版、企业版财务服务。';
const names = ['基础版', '企业版'].map((label) => ({ family, label, excerpt, product: label + family, sourceId: 'src' }));
const row = (product: string, channel: string) => ({
  product,
  channel,
  relationship: 'BUYER',
  priority: 'A',
  targets: ['运营商'],
  roles: ['采购员'],
  cooperation: '联合交付',
  rationale: '对外采购',
  verify: '核对合同',
});
describe('series evidence isolation', () => {
  it('retains the original source and rejects invented variants, duplicate aliases and unknown families', () => {
    const series = verifiedSeries(
      {
        coreProducts: [{ nameZh: family, nameEn: '', specifications: [], standards: [] }],
        productSeries: [
          ...names,
          ...names,
          { ...names[0]!, family: '物流' },
          { ...names[1]!, product: '教育版财务服务', label: '教育版' },
          { ...names[0]!, product: '基础版金融', sourceId: 'wrong' },
        ],
      },
      [{ id: 'src', passages: [{ content: excerpt }] }],
    );
    expect(series).toEqual(names);
  });
  it('keeps complete series when another call fails and does not move customers between products', async () => {
    const x = await expandSeriesRoutes({ idealBuyers: [] }, names, async (_, data) => {
      const { product } = data as { product: string };
      if (product === names[1]!.product) throw Error('timeout');
      return {
        buyerRoutes: [
          row(product, '分销'),
          row(product, '分销'),
          row(names[1]!.product, '总包'),
          row(product, '工厂'),
          row(product, '银行'),
          row(product, '顾问'),
        ],
      };
    });
    expect(x.buyerRoutes).toHaveLength(4);
    expect(x.seriesCoverage.map((x) => x.coverage)).toEqual(['EXPANDED', 'PENDING']);
  });
  it('distinguishes current procurement directories from former and project-only roles', () => {
    expect(gradeRole('Trưởng phòng mua sắm', '', true).authority).toBe('PURCHASING_HEAD');
    expect(gradeRole('Gerente de compras e suprimentos', 'ex gerente', true).tenure).toBe('HISTORICAL');
    expect(gradeRole('مدير إدارة المشتريات', '', true, true).purpose).toBe('PROJECT_ONLY');
  });
});

it('narrows a family claim only when both the quote and claim unambiguously specify one series', () => {
  const c = { product: family, claimText: '企业版财务服务覆盖多账套', evidenceExcerpt: '企业版财务服务覆盖多账套' };
  expect(seriesClaimProduct(names, c)).toBe('企业版财务服务');
  expect(seriesClaimProduct(names, { ...c, evidenceExcerpt: excerpt })).toBe(family);
  expect(seriesClaimProduct(names, { ...c, claimText: '基础版财务服务覆盖多账套' })).toBe(family);
});
