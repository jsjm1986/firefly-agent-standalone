import { describe, expect, it } from 'vitest';
import { duplicateOfDecided } from '../src/db/profile-facts.js';
import type { Claim, CreateClaimInput } from '../src/db/types.js';

let seq = 0;
const canon = (claimText: string, status = 'APPROVED', extra: Partial<Claim> = {}): Claim => ({
  id: `canon-${++seq}`,
  tenantId: 't1',
  companyId: 'c1',
  profileVersionId: 'pv-old',
  category: 'capability',
  claimText,
  confidence: 0.9,
  sensitive: false,
  status,
  createdAt: '2026-12-01T00:00:00Z',
  ...extra,
});

const draft = (claimText: string, extra: Partial<CreateClaimInput> = {}): CreateClaimInput => ({
  category: 'capability',
  claimText,
  confidence: 0.8,
  sensitive: false,
  ...extra,
});

describe('duplicateOfDecided 变体判重（审批漩涡根治）', () => {
  it('实证案例：月产能措辞变体命中既有核准事实', () => {
    const prior = [canon('CNC 精密加工零件的月产能为 5 万件。')];
    // 实测漩涡中的两条变体（不同 factKey/不同措辞）
    expect(duplicateOfDecided(prior, draft('月产能 5 万件。'))?.id).toBe(prior[0]!.id);
    expect(duplicateOfDecided(prior, draft('CNC 精密加工零件月产能 5 万件。'))?.id).toBe(prior[0]!.id);
  });

  it('实证案例：市场意向变体命中', () => {
    const prior = [canon('企业现阶段计划开发德国和美国市场。')];
    expect(duplicateOfDecided(prior, draft('计划开发德国和美国市场。'))).toBeDefined();
  });

  it('数字不同绝不误判：5 万件 vs 8 万件', () => {
    const prior = [canon('CNC 精密加工零件的月产能为 5 万件。')];
    expect(duplicateOfDecided(prior, draft('月产能 8 万件。'))).toBeUndefined();
  });

  it('携带新信息放行：括号补充两班制属新事实', () => {
    const prior = [canon('CNC 精密加工零件的月产能为 5 万件。')];
    expect(duplicateOfDecided(prior, draft('月产能 5 万件（两班制）。'))).toBeUndefined();
  });

  it('跨产品不误判：精密轴公差不吸收壳体件公差事实', () => {
    const prior = [canon('壳体件典型尺寸在 300×200×100mm 以内，加工精度为 ±0.02mm。')];
    expect(duplicateOfDecided(prior, draft('精密轴加工精度 ±0.02mm。'))).toBeUndefined();
  });

  it('REJECTED 正本同样抑制复现——用户已否决的事实不再反复上浮', () => {
    const prior = [canon('企业拥有自营进出口权。', 'REJECTED')];
    expect(duplicateOfDecided(prior, draft('拥有自营进出口权。'))).toBeDefined();
  });

  it('极短通用句不判重——避免被任意长文本吸收', () => {
    const prior = [canon('公司已通过 ISO 9001 认证，适用于公司质量管理体系，且从事精密加工制造。')];
    expect(duplicateOfDecided(prior, draft('通过认证。'))).toBeUndefined();
  });

  it('DRAFT/PENDING 状态的既有事实不作为判重正本', () => {
    const prior = [canon('CNC 精密加工零件的月产能为 5 万件。', 'DRAFT')];
    expect(duplicateOfDecided(prior, draft('月产能 5 万件。'))).toBeUndefined();
  });

  it('数字 token 集合须一致：单侧有数字即不判重', () => {
    const prior = [canon('企业计划开发德国和美国市场。')];
    expect(duplicateOfDecided(prior, draft('计划开发德国美国 2 个市场。'))).toBeUndefined();
  });

  it('标点与大小写差异不影响判重', () => {
    const prior = [canon('已通过 ISO 9001 质量管理体系认证。')];
    expect(duplicateOfDecided(prior, draft('已通过iso9001质量管理体系认证'))).toBeDefined();
  });
});
