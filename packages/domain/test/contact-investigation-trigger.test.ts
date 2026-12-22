/**
 * 升级通道触发器纯判定锁：shouldAutoSpawnContactInvestigation 四闸——
 * 一生一次（contactInvestigationAt 已标即不再触发）/ DISMISSED 排除 /
 * 深抓零联系方式产出 / matchScore 达标。任一闸不过即不得消耗专项调查预算。
 */
import { describe, expect, it } from 'vitest';
import { shouldAutoSpawnContactInvestigation, CONTACT_INVESTIGATION_MIN_SCORE } from '../src/index.js';

describe('升级通道触发器纯判定', () => {
  const base = {
    matchScore: CONTACT_INVESTIGATION_MIN_SCORE + 10,
    status: 'ENRICHED',
    discoveredEmails: [] as string[],
    discoveredPhones: [] as string[],
  };

  it('零联系方式+高分+未触发过 → 触发', () => {
    expect(shouldAutoSpawnContactInvestigation(base)).toBe(true);
  });

  it('已触发过（contactInvestigationAt 在）→ 一生一次不再触发', () => {
    expect(shouldAutoSpawnContactInvestigation({ ...base, contactInvestigationAt: '2026-01-01T00:00:00Z' })).toBe(false);
  });

  it('深抓已有邮箱产出 → 不触发（无需调查）', () => {
    expect(shouldAutoSpawnContactInvestigation({ ...base, discoveredEmails: ['a@b.co'] })).toBe(false);
  });

  it('深抓已有电话产出 → 不触发', () => {
    expect(shouldAutoSpawnContactInvestigation({ ...base, discoveredPhones: ['+84123456789'] })).toBe(false);
  });

  it('DISMISSED 永久排除 → 不触发', () => {
    expect(shouldAutoSpawnContactInvestigation({ ...base, status: 'DISMISSED' })).toBe(false);
  });

  it('matchScore 低于阈值 → 不消耗调查预算', () => {
    expect(shouldAutoSpawnContactInvestigation({ ...base, matchScore: CONTACT_INVESTIGATION_MIN_SCORE - 1 })).toBe(false);
    expect(shouldAutoSpawnContactInvestigation({ ...base, matchScore: CONTACT_INVESTIGATION_MIN_SCORE })).toBe(true);
  });
});
