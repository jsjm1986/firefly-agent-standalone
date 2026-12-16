import { it, expect } from 'vitest';
import { tradeAmountInWords } from '../src/trade-amount.js';
it('按原始币种和精确小数位拼写单证总额，无效或未核算时不展示', () => {
  expect(tradeAmountInWords('USD', '0.00')).toBe('USD ZERO ONLY');
  expect(tradeAmountInWords('EUR', '1000000.05')).toBe('EUR ONE MILLION AND 05/100 ONLY');
  expect(tradeAmountInWords('CNY', '101014.4')).toBe('CNY ONE HUNDRED ONE THOUSAND FOURTEEN AND 40/100 ONLY');
  expect(tradeAmountInWords('JPY', '2000')).toBe('JPY TWO THOUSAND ONLY');
  expect(tradeAmountInWords('JPY', '0.09')).toBe('');
  expect(tradeAmountInWords('USD', '2.009')).toBe('');
  expect(tradeAmountInWords('USD', null)).toBe('');
});
