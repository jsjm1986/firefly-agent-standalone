/** 0.3 澄清族谱合并提问：同族 ≥2 型号齐缺用途时一次族级提问，不再逐型号轰炸。 */
import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { pendingProfileQuestion } from '../src/workflows/profile-clarification.js';
import { randomUUID } from 'node:crypto';
import type { Principal } from '../src/db/types.js';

const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'owner@test.example', role: 'OWNER' };

async function seedFamilyScenario() {
  const repository = new MemoryRepository();
  const company = await repository.createCompany(principal, {
    legalName: '族谱测试三轮制造有限公司',
    displayName: '族谱测试',
    countryCode: 'CN',
  } as never);
  const source = await repository.createSource(
    principal,
    {
      companyId: company.id,
      kind: 'catalog',
      title: '产品手册',
      extractedText: '供应蜀战1.2m Shuzhan 1.2m\n供应蜀驰1.6m Shuchi 1.6m',
      sha256: 'x',
    } as never,
    [],
  );
  const fact = (product: string, category: string, text: string) => ({
    category,
    claimText: text,
    product,
    confidence: 0.9,
    sensitive: false,
    evidenceSourceId: source.id,
    evidenceExcerpt: text,
  });
  await repository.createProfile(principal, {
    companyId: company.id,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    profile: {
      companySummary: { zh: '测试' },
      coreProducts: [{ nameZh: '电动正三轮摩托车' }],
      productSeries: [
        { product: '蜀战1.2m', family: '电动正三轮摩托车', label: '蜀战', excerpt: '供应蜀战1.2m Shuzhan 1.2m', sourceId: source.id },
        { product: '蜀驰1.6m', family: '电动正三轮摩托车', label: '蜀驰', excerpt: '供应蜀驰1.6m Shuchi 1.6m', sourceId: source.id },
      ],
    },
    claims: [fact('蜀战1.2m', 'core_product', '供应蜀战1.2m Shuzhan 1.2m'), fact('蜀驰1.6m', 'core_product', '供应蜀驰1.6m Shuchi 1.6m')],
  } as never);
  return { repository, company };
}

describe('澄清族谱合并提问（0.3）', () => {
  it('同族两型号齐缺用途——合并为一问，挂载族级产品', async () => {
    const { repository, company } = await seedFamilyScenario();
    const question = await pendingProfileQuestion(repository, principal, company.id);
    expect(question).toBeTruthy();
    expect(question!.field).toBe('application');
    expect(question!.product).toBe('电动正三轮摩托车');
    expect(question!.question).toContain('蜀战1.2m');
    expect(question!.question).toContain('蜀驰1.6m');
  });
  it('族级用途一次挂载后——不再追问任何型号', async () => {
    const { repository, company } = await seedFamilyScenario();
    // 模拟业主回答族级问题后的提取结果：用途挂在族上
    const profile = await repository.getLatestProfile(principal, company.id);
    const source = (await repository.listSources(principal, company.id))[0]!;
    await repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: profile!.profile,
      claims: [
        {
          category: 'application',
          claimText: '用于乡镇物流配送与农资运输',
          product: '电动正三轮摩托车',
          confidence: 0.95,
          sensitive: false,
          evidenceSourceId: source.id,
          evidenceExcerpt: '用于乡镇物流配送与农资运输',
        },
      ],
    } as never);
    const question = await pendingProfileQuestion(repository, principal, company.id);
    // 族谱继承生效——蜀战/蜀驰均就绪，无用途追问
    expect(question?.field === 'application' && question.product !== '电动正三轮摩托车' ? 'FAIL' : 'OK').toBe('OK');
  });
});
