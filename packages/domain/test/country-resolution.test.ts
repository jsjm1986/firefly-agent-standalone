import { describe, expect, it } from 'vitest';
import { resolveCountryCode } from '../src/market/market-scope.js';

/**
 * 国家名解析回归锁——12-25 遍历实证：批量导入承诺「国家可填中文名」，
 * 但六大贸易国口语名（美国/英国/韩国/俄罗斯/荷兰/印尼）在正式名录中
 * 全部无匹配，用户最高频输入必炸 422。
 */
describe('resolveCountryCode', () => {
  it('正式中文名直配', () => {
    expect(resolveCountryCode('德国')).toBe('DE');
    expect(resolveCountryCode('日本')).toBe('JP');
    expect(resolveCountryCode('美利坚合众国')).toBe('US');
  });

  it('口语中文名别名', () => {
    expect(resolveCountryCode('美国')).toBe('US');
    expect(resolveCountryCode('英国')).toBe('GB');
    expect(resolveCountryCode('韩国')).toBe('KR');
    expect(resolveCountryCode('俄罗斯')).toBe('RU');
    expect(resolveCountryCode('荷兰')).toBe('NL');
    expect(resolveCountryCode('印尼')).toBe('ID');
    expect(resolveCountryCode('阿联酋')).toBe('AE');
    expect(resolveCountryCode('澳洲')).toBe('AU');
  });

  it('英文短名与代码', () => {
    expect(resolveCountryCode('USA')).toBe('US');
    expect(resolveCountryCode('uk')).toBe('GB');
    expect(resolveCountryCode('DE')).toBe('DE');
    expect(resolveCountryCode('Germany')).toBe('DE');
    expect(resolveCountryCode('South Korea')).toBe('KR');
  });

  it('未知输入返回 undefined 而非误配', () => {
    expect(resolveCountryCode('亚特兰蒂斯')).toBeUndefined();
    expect(resolveCountryCode('')).toBeUndefined();
    // 正式名录全等优先：UM 的中文正式名恰是「美国本土外小岛屿」，全等输入合法命中
    expect(resolveCountryCode('美国本土外小岛屿')).toBe('UM');
    // 但「美国」决不得误配到 UM——必须落 US
    expect(resolveCountryCode('美国')).toBe('US');
  });
});
