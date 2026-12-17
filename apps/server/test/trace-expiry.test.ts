import { describe, expect, it } from 'vitest';
import { traceExpired } from '../src/workflows/supply-chain.js';
import type { SupplyTrace } from '@firefly/shared';

const now = Date.parse('2026-12-17T00:00:00Z');
const day = 86400000;
const checked = (days: number) => new Date(now - days * day).toISOString();
const trace = (checkedAt: string, extra: Partial<SupplyTrace> = {}) =>
  ({
    country: 'VN',
    product: 'p',
    reportId: 'R',
    checkedAt,
    demands: [{ noticeId: 'n', title: '', url: '', deadline: '2099-01-01' }],
    candidates: [],
    ...extra,
  }) as unknown as SupplyTrace;

describe('采购跟踪时效', () => {
  it('历史类证据 7 天内有效，第 8 天过期', () => {
    expect(traceExpired(trace(checked(7), { basis: 'HISTORY', demands: [] }), now)).toBe(false);
    expect(traceExpired(trace(checked(8), { basis: 'HISTORY', demands: [] }), now)).toBe(true);
  });
  it('招标类在未过截止日且 14 天内有效', () => {
    expect(traceExpired(trace(checked(5)), now)).toBe(false);
    expect(traceExpired(trace(checked(15)), now)).toBe(true);
  });
  it('截止日全过的招标即过期；未来核验时间和人工标记同样过期', () => {
    expect(traceExpired(trace(checked(1), { demands: [{ noticeId: 'n', title: '', url: '', deadline: '2020-01-01' }] }), now)).toBe(true);
    expect(traceExpired(trace(new Date(now + day).toISOString()), now)).toBe(true);
    expect(traceExpired(trace(checked(1), { stale: true }), now)).toBe(true);
  });
});
