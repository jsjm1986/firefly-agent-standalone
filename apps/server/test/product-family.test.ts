import { describe, expect, it } from 'vitest';
import { familyOf, relatedProduct } from '../src/workflows/commercial-entry.js';
import { sellerProductFor } from '../src/workflows/supply-chain.js';
import type { Claim } from '../src/db/types.js';
import type { SupplyTrace } from '@firefly/shared';

const fact = (product: string, category: string) =>
  ({
    product,
    category,
    claimText: product,
    evidenceSourceId: 's',
    evidenceExcerpt: product,
    status: 'APPROVED',
    sensitive: false,
  }) as Claim;
const trace = (product: string) => ({ country: 'VN', product }) as SupplyTrace;

describe('产品族与系列', () => {
  it('familyOf 只在族与系列之间成立，兄弟系列不互认', () => {
    expect(familyOf('钢化玻璃绝缘子', '标准型钢化玻璃绝缘子')).toBe(true);
    expect(familyOf('标准型钢化玻璃绝缘子', '钢化玻璃绝缘子')).toBe(false);
    expect(relatedProduct('标准型钢化玻璃绝缘子', '钢化玻璃绝缘子')).toBe(true);
    expect(relatedProduct('标准型钢化玻璃绝缘子', '耐污型钢化玻璃绝缘子')).toBe(false);
    expect(familyOf('valve', 'ball valve')).toBe(true);
    expect(familyOf('pump', 'pumpkin seeds')).toBe(false);
    expect(familyOf('ab', 'abc')).toBe(false);
    expect(familyOf('ab', 'ab')).toBe(true);
  });
  it('sellerProductFor 优先同标签目标，其次已就绪系列', () => {
    const facts = [fact('标准型钢化玻璃绝缘子', 'CORE_PRODUCT'), fact('标准型钢化玻璃绝缘子', 'APPLICATION')];
    expect(sellerProductFor(trace('钢化玻璃绝缘子'), [{ product: '钢化玻璃绝缘子', country: 'VN' }], facts)).toEqual({
      product: '钢化玻璃绝缘子',
      market: true,
    });
    expect(
      sellerProductFor(
        trace('钢化玻璃绝缘子'),
        [
          { product: '耐污型钢化玻璃绝缘子', country: 'VN' },
          { product: '标准型钢化玻璃绝缘子', country: 'VN' },
        ],
        facts,
      ),
    ).toEqual({ product: '标准型钢化玻璃绝缘子', market: true });
    expect(sellerProductFor(trace('钢化玻璃绝缘子'), [{ product: '标准型钢化玻璃绝缘子', country: 'VN' }], [])).toEqual({
      product: '标准型钢化玻璃绝缘子',
      market: true,
    });
    expect(sellerProductFor(trace('钢化玻璃绝缘子'), [], facts)).toEqual({ product: '钢化玻璃绝缘子', market: false });
  });
});
