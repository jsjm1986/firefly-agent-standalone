/** 批次 C 增强层·推测用途澄清变形（方案 5.1/5.3）——
 *  推测在案时用途问题从开放式转确认式：「推测用途 X（依据 Y）——对吗？」
 *  用户负担从「组织一段描述」降为「确认/修改/稍后」三选一。 */
import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { pendingProfileQuestion } from '../src/workflows/profile-clarification.js';
import { HYPOTHESIZED_USE_KIND, serializeHypotheses } from '../src/workflows/use-hypotheses.js';
import { randomUUID } from 'node:crypto';
import type { Principal } from '../src/db/types.js';

const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'owner@test.example', role: 'OWNER' };

async function seedThinCatalog() {
  const repository = new MemoryRepository();
  const company = await repository.createCompany(principal, {
    legalName: '薄目录三轮制造有限公司',
    displayName: '薄目录',
    countryCode: 'CN',
  } as never);
  const source = await repository.createSource(
    principal,
    { companyId: company.id, kind: 'catalog', title: '产品手册', extractedText: '供应蜀战1.2m', sha256: 'x' } as never,
    [],
  );
  await repository.createProfile(principal, {
    companyId: company.id,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    profile: {
      companySummary: { zh: '测试' },
      coreProducts: [{ nameZh: '电动正三轮摩托车' }],
      productSeries: [{ product: '蜀战1.2m', family: '电动正三轮摩托车', label: '蜀战', excerpt: '供应蜀战1.2m', sourceId: source.id }],
    },
    claims: [
      {
        category: 'core_product',
        claimText: '供应蜀战1.2m',
        product: '蜀战1.2m',
        confidence: 0.9,
        sensitive: false,
        evidenceSourceId: source.id,
        evidenceExcerpt: '供应蜀战1.2m',
      },
    ],
  } as never);
  return { repository, company, source };
}

describe('推测用途澄清变形（方案 5.1/5.3）', () => {
  it('无推测时——保持开放式问法（不回归）', async () => {
    const { repository, company } = await seedThinCatalog();
    const question = await pendingProfileQuestion(repository, principal, company.id);
    expect(question).toBeTruthy();
    expect(question!.question).toContain('主要用于什么场景');
    expect(question!.question).not.toContain('推测用途');
  });

  it('推测在案——问题变形确认式：推测文本+依据+确认路径', async () => {
    const { repository, company } = await seedThinCatalog();
    // 持久化推测（独立隔离层）
    await repository.updateWorkspaceRecord(
      principal,
      company.id,
      HYPOTHESIZED_USE_KIND,
      'latest',
      serializeHypotheses([
        { product: '蜀战1.2m', hypothesizedUse: '城乡配送与农资运输', basis: '1.2m 货厢属轻型货运段位', confidence: 'speculative' },
      ]) as never,
    );
    const question = await pendingProfileQuestion(repository, principal, company.id);
    expect(question).toBeTruthy();
    // 确认式变形三要素：推测用途文本+推测标注+依据
    expect(question!.question).toContain('城乡配送与农资运输');
    expect(question!.question).toContain('推测');
    expect(question!.question).toContain('1.2m 货厢属轻型货运段位');
    // 确认路径指引——用户可低成本回复
    expect(question!.question).toMatch(/正确|确认|修改|稍后/);
  });

  it('推测永不入 facts——readiness 不消费推测（红线：不自动点燃就绪）', async () => {
    const { repository, company } = await seedThinCatalog();
    await repository.updateWorkspaceRecord(
      principal,
      company.id,
      HYPOTHESIZED_USE_KIND,
      'latest',
      serializeHypotheses([{ product: '蜀战1.2m', hypothesizedUse: '城乡配送', basis: 'x', confidence: 'speculative' }]) as never,
    );
    // claims 层零感染——loadBusinessClaims 读不到 HYPOTHESIZED_USE
    const { loadBusinessClaims } = await import('../src/db/profile-facts.js');
    const claims = await loadBusinessClaims(repository, principal, company.id, undefined, 'working');
    expect(claims.every((c) => !c.claimText?.includes('城乡配送'))).toBe(true);
  });
});
