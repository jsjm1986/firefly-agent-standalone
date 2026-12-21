/**
 * F4 方法论行为锁：官网公开电话/Zalo 提取（minePublicPhones）。
 *
 * 故障原型：越南等电话文化市场 B2B 联络以 Zalo/电话为主，原提取器只挖邮箱，
 * 导致「官网明明公开着电话却零联系方式」。精度优先纪律：宁可漏不可错——
 * 税号/年份/占位串必须被拒绝。
 */
import { describe, expect, it } from 'vitest';
import { minePublicPhones } from '../src/intelligence/buyer-authority.js';

describe('minePublicPhones 官网公开电话/Zalo 提取', () => {
  it('提取国际格式电话（+前缀带分隔符）', () => {
    const phones = minePublicPhones('Contact us at +84 903 123 456 or +84-28-3915-4567 for inquiries.');
    expect(phones).toContain('+84903123456');
    expect(phones.some((p) => p.includes('3915'))).toBe(true);
  });

  it('提取越南本地手机（0[3579] 起 10 位，含分隔变体）', () => {
    const phones = minePublicPhones('Hotline: 0903 123 456 / 0912-345-678. Zalo: 0987 654 321');
    expect(phones).toContain('0903123456');
    expect(phones).toContain('0912345678');
    expect(phones).toContain('0987654321');
  });

  it('Zalo 链接数字串即电话本体', () => {
    const phones = minePublicPhones('Chat via https://zalo.me/0903123456 or zalo.me/+84903123456');
    expect(phones).toContain('0903123456');
    expect(phones).toContain('+84903123456');
  });

  it('拒绝噪声：税号/年份/过短串/占位串', () => {
    // 越南税号 MST 10 位但不是 0[3579] 开头手机格式；年份 2024；同数字占位
    const phones = minePublicPhones('MST: 0101234567. Since 2024. Call 00000000. Test 1234567890');
    expect(phones).toEqual([]);
  });

  it('拒绝非手机格式越南固话无区号裸串（8 位以下）', () => {
    const phones = minePublicPhones('ext 123456 internal');
    expect(phones).toEqual([]);
  });

  it('去重且封顶 4 个', () => {
    const text = Array.from({ length: 8 }, (_, i) => `+84 903 000 00${i}`).join(' / ') + ' +84 903 000 000';
    const phones = minePublicPhones(text);
    expect(phones.length).toBeLessThanOrEqual(4);
    expect(new Set(phones).size).toBe(phones.length);
  });
});
