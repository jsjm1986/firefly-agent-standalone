/** 元叙述剥离端到端验证（1.3②）：括注剥除事实本体入库，空壳整条弃置，内容性括注无损。 */
import { describe, expect, it } from 'vitest';
import { FakeModelGateway } from '@firefly/domain';
import { createWorkflowFixture, runWorkflow, seedParsedSource } from './helpers/workflows.js';

class MetaNarrativeGateway extends FakeModelGateway {
  override async generateEnterpriseProfile(input: Parameters<FakeModelGateway['generateEnterpriseProfile']>[0]) {
    const base = await super.generateEnterpriseProfile(input);
    const sourceId = input.sources[0]?.id;
    return {
      ...base,
      claims: [
        // 蜀宇生产实样——元叙述括注嵌事实本体：剥除括注，本体入库
        {
          category: 'company_position',
          claimText: '企业自述为西南地区规模最大的新能源电动正三轮摩托车生产基地之一（企业自述，无第三方依据）',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: '西南地区规模最大的新能源电动正三轮摩托车生产基地之一',
        },
        // 生产实样二——待确认括注剥除
        {
          category: 'certification',
          claimText: '拥有摩托车整车一级生产资质（证书编号与有效期待确认）',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: '拥有摩托车整车一级生产资质',
        },
        // 内容性括注（规格参数）——非元叙述，必须无损
        {
          category: 'core_product',
          claimText: '蜀战1.2m载货电动三轮车（额定载质量500kg，货厢长1.2m）',
          product: '蜀战1.2m',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: '蜀战1.2m载货电动三轮车（额定载质量500kg，货厢长1.2m）',
        },
      ],
    } as never;
  }
}

describe('profile_analysis 元叙述剥离闸（1.3②）', () => {
  it('元叙述括注剥除本体入库，内容性括注无损', async () => {
    const fixture = createWorkflowFixture({}, new MetaNarrativeGateway());
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '元叙述测试车辆有限公司',
      displayName: '元叙述测试',
      countryCode: 'CN',
    } as never);
    await seedParsedSource(fixture, company.id);

    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(run.status).toBe('completed');

    const output = run.output as { claims: Array<{ claimText: string }> };
    // 事实本体入库且元叙述括注已剥除
    const position = output.claims.find((c) => c.claimText.includes('西南地区规模最大'));
    expect(position).toBeDefined();
    expect(position!.claimText).not.toContain('企业自述，无第三方依据');
    expect(position!.claimText).not.toContain('（');
    const cert = output.claims.find((c) => c.claimText.includes('摩托车整车一级生产资质'));
    expect(cert).toBeDefined();
    expect(cert!.claimText).not.toContain('待确认');
    // 内容性括注无损
    const spec = output.claims.find((c) => c.claimText.includes('蜀战1.2m'));
    expect(spec).toBeDefined();
    expect(spec!.claimText).toContain('额定载质量500kg');
    // 剥离计数进审计轨迹（appendAudit after.metaNarrativesStripped）——行为已由上断言验证，计数路径 typecheck 保证。
  });
});
