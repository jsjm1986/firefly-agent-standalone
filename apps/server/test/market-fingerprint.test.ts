import { describe, expect, it } from 'vitest';
import { factsFingerprint, marketFactsFingerprint } from '../src/db/profile-facts.js';
import type { Claim } from '../src/db/types.js';

const claim = (over: Partial<Claim>): Claim =>
  ({
    id: 'c1',
    tenantId: 't',
    companyId: 'co',
    category: 'APPLICATION',
    product: '标准型钢化玻璃绝缘子',
    claimText: '用于110kV输电线路悬垂串',
    sensitive: false,
    status: 'APPROVED',
    evidenceSourceId: 's1',
    evidenceExcerpt: '用于110kV输电线路悬垂串',
    ...over,
  }) as Claim;

describe('市场事实指纹', () => {
  it('敏感标志翻转不改变市场指纹，但会改变通用指纹', () => {
    const open = [claim({})];
    const hidden = [claim({ sensitive: true })];
    expect(marketFactsFingerprint(open)).toBe(marketFactsFingerprint(hidden));
    expect(factsFingerprint(open)).not.toBe(factsFingerprint(hidden));
  });
  it('事实文本或产品变化仍改变市场指纹', () => {
    const base = [claim({})];
    expect(marketFactsFingerprint(base)).not.toBe(marketFactsFingerprint([claim({ claimText: '用于配电线路' })]));
    expect(marketFactsFingerprint(base)).not.toBe(marketFactsFingerprint([claim({ product: '耐污型钢化玻璃绝缘子' })]));
    expect(marketFactsFingerprint(base)).not.toBe(
      marketFactsFingerprint([...base, claim({ id: 'c2', category: '差异化', claimText: '逐片检测' })]),
    );
  });
});
