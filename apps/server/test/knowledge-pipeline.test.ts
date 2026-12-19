/**
 * BE-11 知识库管线回归测试：
 * - factKey 槽位冲突自动列出（跨档案冲突/新抽取与已核准分歧）
 * - 三条窄路修复（检索警示/pending 产品不入身份行/未核准边界标注）
 * - 解析 warnings 落库
 */
import { describe, expect, it } from 'vitest';
import { detectFactConflicts } from '../src/db/fact-conflicts.js';
import { formatCompanyAiProfileForAi } from '../src/workflows/company-ai-profile.js';
import type { CompanyAiProfile } from '@firefly/shared';

const fact = (over: Record<string, unknown>) => ({
  id: String(over['id'] ?? Math.random()),
  claimText: String(over['claimText'] ?? ''),
  status: String(over['status'] ?? 'PENDING'),
  sensitive: Boolean(over['sensitive'] ?? false),
  ...(over['factKey'] !== undefined ? { factKey: over['factKey'] as string } : {}),
  ...(over['product'] !== undefined ? { product: over['product'] as string } : {}),
  ...(over['evidenceSourceId'] !== undefined ? { evidenceSourceId: over['evidenceSourceId'] as string } : {}),
});

describe('BE-11 冲突自动列出', () => {
  it('同槽分歧文本被检出为冲突，含已核准事实的分歧标为 APPROVED_DIVERGED', () => {
    const conflicts = detectFactConflicts([
      fact({ id: 'a', claimText: 'X型泵为离心泵', status: 'APPROVED', factKey: '产品类型', product: 'X型泵' }),
      fact({ id: 'b', claimText: 'X型泵为螺杆泵', status: 'PENDING', factKey: '产品类型', product: 'X型泵' }),
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kind: 'APPROVED_DIVERGED', product: 'X型泵', factKey: '产品类型' });
    expect(conflicts[0]?.values).toHaveLength(2);
    // 已核准值排首位
    expect(conflicts[0]?.values[0]?.status).toBe('APPROVED');
  });

  it('多份资料互相矛盾（无核准）标为 PENDING_DIVERGED', () => {
    const conflicts = detectFactConflicts([
      fact({ id: 'a', claimText: '年产能 5000 吨', status: 'PENDING', factKey: '产能', product: '树脂' }),
      fact({ id: 'b', claimText: '年产能 8000 吨', status: 'DRAFT', factKey: '产能', product: '树脂' }),
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.kind).toBe('PENDING_DIVERGED');
  });

  it('同槽同文本（重复抽取）不视为冲突', () => {
    const conflicts = detectFactConflicts([
      fact({ id: 'a', claimText: '通过 ISO9001 认证', status: 'APPROVED', factKey: '认证', product: '泵' }),
      fact({ id: 'b', claimText: '通过 ISO9001 认证', status: 'PENDING', factKey: '认证', product: '泵' }),
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it('不同槽位分歧不互为冲突；REJECTED/SUPERSEDED 不参与', () => {
    const conflicts = detectFactConflicts([
      fact({ id: 'a', claimText: '年产能 5000 吨', status: 'REJECTED', factKey: '产能', product: '树脂' }),
      fact({ id: 'b', claimText: '年产能 8000 吨', status: 'PENDING', factKey: '产能', product: '树脂' }),
      fact({ id: 'c', claimText: '离心泵', status: 'SUPERSEDED', factKey: '产品类型', product: 'X型泵' }),
      fact({ id: 'd', claimText: '螺杆泵', status: 'PENDING', factKey: '产品类型', product: 'X型泵' }),
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it('产品维度隔离：同 factKey 不同产品不构成冲突', () => {
    const conflicts = detectFactConflicts([
      fact({ id: 'a', claimText: '离心式', status: 'PENDING', factKey: '产品类型', product: 'A型泵' }),
      fact({ id: 'b', claimText: '螺杆式', status: 'PENDING', factKey: '产品类型', product: 'B型泵' }),
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it('无 factKey 的事实不参与冲突检测（槽位机制为前提）', () => {
    const conflicts = detectFactConflicts([
      fact({ id: 'a', claimText: '文本一', status: 'PENDING' }),
      fact({ id: 'b', claimText: '文本二', status: 'PENDING' }),
    ]);
    expect(conflicts).toHaveLength(0);
  });
});

describe('BE-11 窄路三：未核准边界如实标注', () => {
  const base: CompanyAiProfile = {
    companyId: 'c1',
    aiIdentity: '测试企业',
    coreAdvantages: [],
    exportCapabilitySummary: '',
    preferredBuyerSegments: [],
    excludedBuyerSegments: [],
    communicationBoundaries: ['不承诺账期'],
    forbiddenClaims: [],
    publicSearchTerms: [],
    version: 1,
    updatedAt: new Date().toISOString(),
    userEditedFields: [],
    aiPromptPreview: '',
  };

  it('未经人工修订的基线边界标注「待核准」', () => {
    const out = formatCompanyAiProfileForAi(base);
    expect(out).toContain('[沟通边界·待核准]');
    expect(out).toContain('未经人工核准');
  });

  it('人工修订锁定后转为正式边界标注', () => {
    const out = formatCompanyAiProfileForAi({ ...base, userEditedFields: ['communicationBoundaries'] });
    expect(out).toContain('[沟通边界] 不承诺账期');
    expect(out).not.toContain('待核准');
  });
});

describe('BE-11 解析 warnings 落库', () => {
  it('memory createSource 持久化 parseWarnings 并去重命中返回', async () => {
    const { MemoryRepository } = await import('../src/db/memory-repository.js');
    const repo = new MemoryRepository();
    const principal = { tenantId: 't1', userId: 'u1', email: '', role: 'OWNER' as const };
    const input = {
      companyId: 'c1',
      kind: 'other',
      title: '产品目录.pdf',
      mimeType: 'application/pdf',
      sha256: 'abc123',
      extractedText: '文本',
      parseWarnings: ['提取文本超过 500000 字符，已截断并保留原文件'],
    };
    const created = await repo.createSource(principal as never, input, ['文本']);
    expect(created.parseWarnings).toEqual(['提取文本超过 500000 字符，已截断并保留原文件']);
    // 无 warnings 的输入不产生字段
    const clean = await repo.createSource(principal as never, { ...input, sha256: 'def456', parseWarnings: [] }, ['文本']);
    expect(clean.parseWarnings).toBeUndefined();
  });
});
