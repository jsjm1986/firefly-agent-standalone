// @vitest-environment jsdom
/**
 * addresses() 展示侧噪声守卫行为锁（12-29 获客实测病灶）：
 * - 掩码串 xxxxxxxx@（官网防抓遮蔽）永不呈报为可触达渠道
 * - 格式文档 first.last@ 字面 token 剔除；簇共现时 f.last/last 裸 token 一并剔除
 * - 真人邮箱（xavier@/xy@/mark.baake@）不误伤
 */
import { describe, expect, it } from 'vitest';
import { addresses, isNoiseEmailPlaceholder } from './Studio';

type Buyerish = Parameters<typeof addresses>[0];
type Snapshotish = Parameters<typeof addresses>[1];

function buyerWith(emails: string[]): Buyerish {
  return {
    id: 'b1',
    contacts: emails.map((email) => ({ fullName: '测试', email })),
  } as unknown as Buyerish;
}

const emptySnapshot = { channels: [] } as unknown as Snapshotish;

describe('isNoiseEmailPlaceholder', () => {
  it('掩码串与格式文档字面 token 命中', () => {
    for (const em of ['xxxxxxxx@acme.com', 'xxxxx@acme.com', 'first.last@acme.com', 'last.first@acme.com', 'firstlast@acme.com']) {
      expect(isNoiseEmailPlaceholder(em), em).toBe(true);
    }
  });
  it('真人与 x 开头真名不误伤', () => {
    for (const em of ['xavier@acme.com', 'xy@acme.com', 'sales@acme.com', 'mark.baake@acme.com', 'f.last@acme.com']) {
      expect(isNoiseEmailPlaceholder(em), em).toBe(false);
    }
  });
});

describe('addresses() 噪声过滤', () => {
  it('掩码邮箱不进可触达清单', () => {
    const out = addresses(buyerWith(['xxxxxxxx@acme.com', 'sales@acme.com']), emptySnapshot);
    expect(out.filter((v) => v.type === 'EMAIL').map((v) => v.address)).toEqual(['sales@acme.com']);
  });

  it('格式文档簇：first.last 实锤同页 f.last/last 一并剔除', () => {
    const out = addresses(buyerWith(['first.last@acme.com', 'f.last@acme.com', 'last@acme.com', 'perezc@acme.com']), emptySnapshot);
    expect(out.filter((v) => v.type === 'EMAIL').map((v) => v.address)).toEqual(['perezc@acme.com']);
  });

  it('无簇实锤时裸 last 保留——真姓氏误伤代价高于漏判', () => {
    const out = addresses(buyerWith(['last@acme.com', 'perezc@acme.com']), emptySnapshot);
    expect(
      out
        .filter((v) => v.type === 'EMAIL')
        .map((v) => v.address)
        .sort(),
    ).toEqual(['last@acme.com', 'perezc@acme.com']);
  });
});
