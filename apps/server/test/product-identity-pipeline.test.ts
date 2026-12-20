/** 0.3 提取管道归一整合测试：碎片化 product 归属经 validate-persist 落库时已归并到 series 规范形态。 */
import { describe, expect, it } from 'vitest';
import { FakeModelGateway } from '@firefly/domain';
import { createWorkflowFixture, runWorkflow, seedParsedSource } from './helpers/workflows.js';

class FragmentedGateway extends FakeModelGateway {
  override async generateEnterpriseProfile(input: Parameters<FakeModelGateway['generateEnterpriseProfile']>[0]) {
    const base = await super.generateEnterpriseProfile(input);
    const sourceId = input.sources[0]?.id;
    return {
      ...base,
      profile: {
        ...base.profile,
        coreProducts: [{ nameZh: '蜀宇牌电动正三轮摩托车', nameEn: 'trikes', specifications: [], standards: [] }],
        productSeries: [
          { product: '蜀战1.2m', family: '蜀宇牌电动正三轮摩托车', label: '蜀战', excerpt: '供应蜀战1.2m Shuzhan 1.2m', sourceId },
          {
            product: '蜀峰2.0m折叠',
            family: '蜀宇牌电动正三轮摩托车',
            label: '蜀峰',
            excerpt: '供应蜀峰2.0m折叠 ShuFeng 2.0m Foldable',
            sourceId,
          },
        ],
      },
      claims: [
        // 三种碎片形态：双语拼接 / 空白变体 / 规范形——落库后必须归一为同一 product
        {
          category: 'core_product',
          claimText: '供应蜀战1.2m Shuzhan 1.2m',
          product: '蜀战1.2m Shuzhan 1.2m',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: '供应蜀战1.2m Shuzhan 1.2m',
        },
        {
          category: 'core_product',
          claimText: '蜀战 1.2m 载货型',
          product: '蜀战 1.2m',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: '蜀战 1.2m 载货型',
        },
        {
          category: 'application',
          claimText: '蜀战1.2m用于乡镇物流配送',
          product: '蜀战1.2m',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: '蜀战1.2m用于乡镇物流配送',
        },
        // 型号变体码不得并入（飞亚实证反模式）
        {
          category: 'core_product',
          claimText: 'EA888-18A 改进型上市',
          product: 'EA888-18A',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: 'EA888-18A 改进型上市',
        },
      ],
    } as never;
  }
}

describe('profile_analysis 产品指称归一（0.3）', () => {
  it('空白/双语变体落库即归并 series 规范形态，型号变体码保守原样', async () => {
    const fixture = createWorkflowFixture({}, new FragmentedGateway());
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '归一测试三轮制造有限公司',
      displayName: '归一测试',
      countryCode: 'CN',
    } as never);
    await seedParsedSource(fixture, company.id);

    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(run.status).toBe('completed');

    const output = run.output as { claims: Array<{ product?: string; claimText: string }> };
    const products = output.claims.map((c) => c.product);
    // 三种形态全部归并为 series 规范形
    const shuzhan = output.claims.filter((c) => c.claimText.includes('蜀战'));
    expect(shuzhan.length).toBe(3);
    expect(shuzhan.every((c) => c.product === '蜀战1.2m')).toBe(true);
    // 型号变体码保守原样——未被吞并
    expect(products).toContain('EA888-18A');
  });
});
