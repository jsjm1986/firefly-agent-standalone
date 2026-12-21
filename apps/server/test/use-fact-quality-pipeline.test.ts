/** 重言式质量闸端到端验证：零信息用途事实经 validate-persist 落库时机械切除，合法用途无损。 */
import { describe, expect, it } from 'vitest';
import { FakeModelGateway } from '@firefly/domain';
import { createWorkflowFixture, runWorkflow, seedParsedSource } from './helpers/workflows.js';

class TautologyGateway extends FakeModelGateway {
  override async generateEnterpriseProfile(input: Parameters<FakeModelGateway['generateEnterpriseProfile']>[0]) {
    const base = await super.generateEnterpriseProfile(input);
    const sourceId = input.sources[0]?.id;
    return {
      ...base,
      claims: [
        // 联恺案生产实样——零信息重言式，落库即须切除
        {
          category: 'application',
          claimText: 'Energy Management（能源管理）用于能源管理场景。',
          product: '能源管理',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: 'Energy Management（能源管理）用于能源管理场景。',
        },
        // 合法用途——实质场景信息，必须无损落库
        {
          category: 'application',
          claimText: '蜀战1.2m用于乡镇物流配送与冷链作业',
          product: '蜀战1.2m',
          confidence: 0.9,
          sensitive: false,
          evidenceSourceId: sourceId,
          evidenceExcerpt: '蜀战1.2m用于乡镇物流配送与冷链作业',
        },
      ],
    } as never;
  }
}

describe('profile_analysis 重言式质量闸（联恺案防线）', () => {
  it('零信息用途事实落库即切除，合法用途无损', async () => {
    const fixture = createWorkflowFixture({}, new TautologyGateway());
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '重言测试照明有限公司',
      displayName: '重言测试',
      countryCode: 'CN',
    } as never);
    await seedParsedSource(fixture, company.id);

    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(run.status).toBe('completed');

    const output = run.output as { claims: Array<{ claimText: string }> };
    // 重言式不得出现
    expect(output.claims.some((c) => c.claimText.includes('能源管理场景'))).toBe(false);
    // 合法用途无损
    expect(output.claims.some((c) => c.claimText.includes('乡镇物流配送'))).toBe(true);
  });
});
