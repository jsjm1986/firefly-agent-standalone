/** 署名读时投射纯函数锁：注册事实以现值覆盖快照，快照其余部分分文不动。 */
import { describe, expect, it } from 'vitest';
import { resolveSellerName, withLiveSellerName } from '../src/lib/seller-name.js';

describe('seller 署名读时投射', () => {
  it('resolveSellerName 优先级：foreignTradeName > name > legalName > null', () => {
    expect(resolveSellerName({ foreignTradeName: 'Foreign Co.', name: '显示名', legalName: '中文注册名' })).toBe('Foreign Co.');
    expect(resolveSellerName({ foreignTradeName: null, name: '显示名', legalName: '中文注册名' })).toBe('显示名');
    expect(resolveSellerName({ legalName: '中文注册名' })).toBe('中文注册名');
    expect(resolveSellerName({})).toBeNull();
  });

  it('withLiveSellerName 覆盖 seller.name 且版本其余字段零触碰', () => {
    const version = {
      id: 'v1',
      revision: 9,
      seller: { name: '四川安玻电力科技有限公司' },
      customer: { name: 'Buyer' },
      input: { currency: 'CNY', term: 'EXW' },
    };
    const projected = withLiveSellerName(version, { foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' });
    expect(projected.seller.name).toBe('Sichuan Anbo Electric Power Technology Co., Ltd.');
    expect(projected.revision).toBe(9);
    expect(projected.input).toEqual({ currency: 'CNY', term: 'EXW' });
    // 原快照对象分文不动（不可变教义——投射产出新对象而非改写）
    expect(version.seller.name).toBe('四川安玻电力科技有限公司');
  });

  it('foreignTradeName 缺席/空白/与企业记录为 null 时快照原样返回', () => {
    const version = { seller: { name: '中文注册名' } };
    expect(withLiveSellerName(version, { foreignTradeName: null }).seller.name).toBe('中文注册名');
    expect(withLiveSellerName(version, { foreignTradeName: '   ' }).seller.name).toBe('中文注册名');
    expect(withLiveSellerName(version, null).seller.name).toBe('中文注册名');
  });

  it('已同名时不产生新对象（幂等退化）', () => {
    const version = { seller: { name: 'Same Co.' } };
    expect(withLiveSellerName(version, { foreignTradeName: 'Same Co.' })).toBe(version);
  });
});
