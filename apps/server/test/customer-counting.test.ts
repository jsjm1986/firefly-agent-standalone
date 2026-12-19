import { describe, expect, it } from 'vitest';
import { countCountableCustomers, isCountableCustomer, isExerciseCustomer } from '../src/db/customer-counting';

describe('客户池统一计数口径（BE-13）', () => {
  it('普通客户计入', () => {
    expect(isCountableCustomer({ status: 'ACTIVE', profile: {} })).toBe(true);
    expect(isCountableCustomer({ status: 'NURTURING', profile: { sourceType: 'OWN' } })).toBe(true);
  });

  it('DISQUALIFIED 不计入', () => {
    expect(isCountableCustomer({ status: 'DISQUALIFIED', profile: {} })).toBe(false);
  });

  it('演练客户不计入：sourceType EXERCISE 与 dataStatus CURATED_DEMO 两种标记', () => {
    expect(isExerciseCustomer({ profile: { sourceType: 'EXERCISE' } })).toBe(true);
    expect(isExerciseCustomer({ profile: { dataStatus: 'CURATED_DEMO' } })).toBe(true);
    expect(isCountableCustomer({ status: 'ACTIVE', profile: { sourceType: 'EXERCISE' } })).toBe(false);
    expect(isCountableCustomer({ status: 'ACTIVE', profile: { dataStatus: 'CURATED_DEMO' } })).toBe(false);
  });

  it('0 vs 4 分歧场景：4 行客户（1 停用 + 1 演练 + 2 有效）统一计 2', () => {
    const rows = [
      { status: 'ACTIVE', profile: {} },
      { status: 'NURTURING', profile: { sourceType: 'OWN' } },
      { status: 'DISQUALIFIED', profile: {} },
      { status: 'ACTIVE', profile: { dataStatus: 'CURATED_DEMO' } },
    ];
    expect(countCountableCustomers(rows)).toBe(2);
  });

  it('profile 缺失或异常时按非演练处理（宁计勿漏）', () => {
    expect(isCountableCustomer({ status: 'ACTIVE' })).toBe(true);
    expect(isCountableCustomer({ status: 'ACTIVE', profile: null })).toBe(true);
  });
});
