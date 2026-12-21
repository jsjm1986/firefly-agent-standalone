/** 1.3① 澄清价值排序：方向级问题（合作模式）——就绪可研究后首问，答过即不再问。 */
import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { pendingProfileQuestion } from '../src/workflows/profile-clarification.js';
import { randomUUID } from 'node:crypto';
import type { Principal } from '../src/db/types.js';

const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'owner@test.example', role: 'OWNER' };

async function seed(opts: { withUse: boolean }) {
  const repository = new MemoryRepository();
  const company = await repository.createCompany(principal, {
    legalName: '方向测试三轮制造有限公司',
    displayName: '方向测试',
    countryCode: 'CN',
  } as never);
  const source = await repository.createSource(
    principal,
    { companyId: company.id, kind: 'catalog', title: '产品手册', extractedText: '供应蜀战1.2m', sha256: 'x' } as never,
    [],
  );
  const claims = [
    {
      category: 'core_product',
      claimText: '供应蜀战1.2m Shuzhan 1.2m',
      product: '蜀战1.2m',
      confidence: 0.9,
      sensitive: false,
      evidenceSourceId: source.id,
      evidenceExcerpt: '供应蜀战1.2m Shuzhan 1.2m',
    },
    ...(opts.withUse
      ? [
          {
            category: 'application',
            claimText: '蜀战1.2m用于乡镇物流配送与冷链作业',
            product: '蜀战1.2m',
            confidence: 0.9,
            sensitive: false,
            evidenceSourceId: source.id,
            evidenceExcerpt: '蜀战1.2m用于乡镇物流配送与冷链作业',
          },
        ]
      : []),
  ];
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
    claims,
  } as never);
  return { repository, company };
}

describe('澄清价值排序——方向级问题（1.3①）', () => {
  it('产品就绪可研究后：首问为合作模式选择题（direction 优先于一切字段级）', async () => {
    const { repository, company } = await seed({ withUse: true });
    const question = await pendingProfileQuestion(repository, principal, company.id);
    expect(question).toBeTruthy();
    expect(question!.field).toBe('direction');
    // 选择题形态：选项枚举在问句中
    expect(question!.question).toContain('整车');
    expect(question!.question).toContain('OEM');
    // impact 说明答案改变什么业务行为
    expect(question!.impact).toContain('买方');
  });

  it('产品无用途事实（不可研究）：方向级不问——先补 enabling 缺口', async () => {
    const { repository, company } = await seed({ withUse: false });
    const question = await pendingProfileQuestion(repository, principal, company.id);
    expect(question).toBeTruthy();
    expect(question!.field).not.toBe('direction');
  });

  it('合作模式已答（REVIEW_REQUIRED）：永不重问——下一问让位字段级或null', async () => {
    const { repository, company } = await seed({ withUse: true });
    // 模拟已答：写入方向记录 REVIEW_REQUIRED
    await repository.writeWorkspaceRevision(principal, company.id, 'PROFILE_GAP', 'direction:cooperation-mode', 0, {
      key: 'direction:cooperation-mode',
      field: 'direction',
      status: 'REVIEW_REQUIRED',
      answerText: '我们做整车出口，也接受OEM代工',
    } as never);
    const question = await pendingProfileQuestion(repository, principal, company.id);
    expect(question?.field ?? null).not.toBe('direction');
  });

  it('合作模式不适用（NOT_APPLICABLE）：同样永不重问', async () => {
    const { repository, company } = await seed({ withUse: true });
    await repository.writeWorkspaceRevision(principal, company.id, 'PROFILE_GAP', 'direction:cooperation-mode', 0, {
      key: 'direction:cooperation-mode',
      field: 'direction',
      status: 'NOT_APPLICABLE',
    } as never);
    const question = await pendingProfileQuestion(repository, principal, company.id);
    expect(question?.field ?? null).not.toBe('direction');
  });
});
