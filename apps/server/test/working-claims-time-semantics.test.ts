/**
 * 批次 A-3：事实时间与撤销语义（执行方案 4.1/5.2）。
 *
 * 故障原型：「同一事实先批准、再驳回，内部研究仍可能读取旧批准值」——用户纠正无效。
 * 机制：workingClaims 的 priority 重排让 APPROVED 无条件优先，无视版本时间——
 * 同一文本存在 旧APPROVED+新REJECTED 两个版本时，驳回被旧批准覆盖。
 *
 * 方案纪律：同一事实按时间及审批历史确定当前有效状态；
 * 已撤回、驳回、过期的版本不能因旧批准记录重新生效。
 */
import { describe, expect, it } from 'vitest';
import { workingClaims } from '../src/db/profile-facts.js';
import type { Claim } from '../src/db/types.js';

function claim(over: Partial<Claim> & { id: string; status: string }): Claim {
  return {
    tenantId: 't',
    companyId: 'c',
    profileVersionId: 'v1',
    category: 'core_product',
    claimText: '蜀战1.2m载货电动三轮车额定载质量500kg',
    product: '蜀战1.2m',
    confidence: 0.9,
    sensitive: false,
    createdAt: '2026-01-01T00:00:00Z',
    ...over,
  } as Claim;
}

describe('批次 A-3：workingClaims 时间与撤销语义', () => {
  it('核心缺陷：先批准再驳回——新驳回必须否决旧批准（用户纠正有效）', () => {
    // history 输入约定：按画像版本新到旧排序——v2 在前
    const older = claim({ id: 'c1', status: 'APPROVED', profileVersionId: 'v1' });
    const newer = claim({ id: 'c2', status: 'REJECTED', profileVersionId: 'v2' });
    const result = workingClaims([newer, older]);
    expect(result.find((c) => c.id === 'c1')).toBeUndefined();
    expect(result.length).toBe(0);
  });

  it('反向时间：先驳回再批准——新批准生效（终态按时间非按状态偏置）', () => {
    const older = claim({ id: 'c1', status: 'REJECTED', profileVersionId: 'v1' });
    const newer = claim({ id: 'c2', status: 'APPROVED', profileVersionId: 'v2' });
    const result = workingClaims([newer, older]);
    expect(result.length).toBe(1);
    expect(result[0]?.id).toBe('c2');
  });

  it('未决不覆盖终态：旧批准+新草稿并存时批准值有效（继承语义保持）', () => {
    const older = claim({ id: 'c1', status: 'APPROVED', profileVersionId: 'v1' });
    const newer = claim({ id: 'c2', status: 'DRAFT', profileVersionId: 'v2' });
    const result = workingClaims([newer, older]);
    expect(result.length).toBe(1);
    expect(result[0]?.id).toBe('c1');
  });

  it('无终态时最新未决生效（信任模型倒置：内部推理不被摄入确认阻塞）', () => {
    const draft = claim({ id: 'c1', status: 'DRAFT', profileVersionId: 'v1' });
    const result = workingClaims([draft]);
    expect(result.length).toBe(1);
    expect(result[0]?.status).toBe('DRAFT');
  });

  it('跨事实独立：甲事实被驳回不影响乙事实批准值', () => {
    const aOld = claim({ id: 'a1', status: 'APPROVED', profileVersionId: 'v1' });
    const aNew = claim({ id: 'a2', status: 'REJECTED', profileVersionId: 'v2' });
    const b = claim({ id: 'b1', status: 'APPROVED', claimText: '年产能15万辆', product: undefined, category: 'capability' });
    const result = workingClaims([aNew, b, aOld]);
    expect(result.length).toBe(1);
    expect(result[0]?.id).toBe('b1');
  });
});
