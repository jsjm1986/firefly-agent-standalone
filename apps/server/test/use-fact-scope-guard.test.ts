/**
 * 批次 A-4：用途适用范围守卫（执行方案 5.2/批次 A 完成标志）。
 *
 * 故障原型：「5 款车型已可内部研究，但载人系列也继承了指定车型的载货用途」——
 * 扩展方向时会找错买家。机制：用途事实 product 空缺（提取未归属）时走
 * 「企业通用级」回落向所有产品扩散——多产品线企业中载货用途误继承到载人/冷链系列。
 *
 * 方案纪律：只有原文明示全系列通用，才可自动继承到新型号；明确列举型号即绑定该集合（5.2 原文）。
 * product 空缺=适用范围未指明，多产品线企业不自动扩散（诚实缺口优于错误继承）；
 * 单产品线企业无歧义保持扩散；product 为通用标记（全系列/企业通用）即明示通用。
 */
import { describe, expect, it } from 'vitest';
import { useFactsForProduct } from '../src/workflows/profile-readiness.js';
import type { Claim } from '../src/db/types.js';

function claim(over: Partial<Claim>): Claim {
  return {
    id: Math.random().toString(36).slice(2),
    tenantId: 't',
    companyId: 'c',
    profileVersionId: 'v1',
    category: 'core_product',
    claimText: '',
    confidence: 0.9,
    sensitive: false,
    status: 'APPROVED',
    createdAt: '2026-01-01T00:00:00Z',
    evidenceSourceId: 's1',
    evidenceExcerpt: '原文摘录超过十二字符的锚定',
    ...over,
  } as Claim;
}

// 多产品线企业事实底座：载货/载人/冷链三系列各有 core_product 事实
const multiProductBase: Claim[] = [
  claim({ id: 'p1', category: 'core_product', product: '载货系列', claimText: '载货系列为小型中型载货电动三轮车' }),
  claim({ id: 'p2', category: 'core_product', product: '载人系列', claimText: '载人系列含老年代步车与全封闭客运三轮' }),
  claim({ id: 'p3', category: 'core_product', product: '冷链系列', claimText: '冷链系列为带冷藏厢体的电动三轮' }),
];

describe('批次 A-4：用途适用范围守卫', () => {
  it('实证记录：空缺用途扩散系设计内兜底——机械拦截被生产面板实证误伤撤回，显式 scope 建模归批次 C', () => {
    const facts = [
      ...multiProductBase,
      // 提取未归属的用途事实——文本是载货场景但 product 空缺（1.3② 前存量形态）
      claim({ id: 'u1', category: 'application', claimText: '适用于城乡配送与农资运输等短途载货场景', product: undefined }),
    ];
    // 现状语义：扩散发生（设计内兜底）——一刀切拦截实证灾难（利普芯 34 产品就绪归零）；
    // 「载人误继承载货」的正确解是提取期 scope 编码（批次 C），非消费端机械猜测
    const uses = useFactsForProduct(facts, '载人系列', '载人系列');
    expect(uses.find((c) => c.id === 'u1')).toBeDefined();
  });

  it('文本提及守卫在位：空缺用途点名其他产品线时不向该产品扩散', () => {
    const facts = [
      ...multiProductBase,
      claim({ id: 'u5', category: 'application', claimText: '载货系列适用于城乡配送与农资运输场景', product: undefined }),
    ];
    // 文本提及「载货系列」——向载货系列查询时命中，向载人系列查询时被 mentionsOtherKnownProduct 拦截
    const cargoUses = useFactsForProduct(facts, '载货系列', '载货系列');
    expect(cargoUses.find((c) => c.id === 'u5')).toBeDefined();
    const passengerUses = useFactsForProduct(facts, '载人系列', '载人系列');
    expect(passengerUses.find((c) => c.id === 'u5')).toBeUndefined();
  });

  it('明示通用仍继承：product 为「全系列」通用标记的用途在多产品线企业扩散', () => {
    const facts = [
      ...multiProductBase,
      claim({ id: 'u2', category: 'application', claimText: '全系车型均可按目标市场路况气候定制配置', product: '全系列' }),
    ];
    const uses = useFactsForProduct(facts, '载人系列', '载人系列');
    expect(uses.find((c) => c.id === 'u2')).toBeDefined();
  });

  it('单产品线企业无歧义：product 空缺用途保持扩散（不因保守守卫误伤）', () => {
    const facts = [
      claim({ id: 'p1', category: 'core_product', product: '钢化玻璃绝缘子', claimText: '钢化玻璃绝缘子 U120B 主营产品' }),
      claim({ id: 'u3', category: 'application', claimText: '适用于高压输电线路绝缘场景', product: undefined }),
    ];
    const uses = useFactsForProduct(facts, '钢化玻璃绝缘子 U120B');
    expect(uses.find((c) => c.id === 'u3')).toBeDefined();
  });

  it('族继承不受影响：product 归属正确的系列级用途向族内型号继承', () => {
    const facts = [
      ...multiProductBase,
      claim({ id: 'u4', category: 'application', claimText: '载货系列适用于城乡配送与农资运输', product: '载货系列' }),
    ];
    // 蜀战1.2m 属载货系列族——family 传入「载货系列」
    const uses = useFactsForProduct(facts, '蜀战1.2m', '载货系列');
    expect(uses.find((c) => c.id === 'u4')).toBeDefined();
    // 载人系列查询不继承载货系列用途
    const passengerUses = useFactsForProduct(facts, '载人系列', '载人系列');
    expect(passengerUses.find((c) => c.id === 'u4')).toBeUndefined();
  });

  it('方案 5.2 明列绑定：文本明确列举五款车型即绑定这五款——未列举产品不继承（蜀宇生产实样）', () => {
    // 蜀宇生产实样：product 归属企业总称，文本明确列举五款载货型号
    const facts = [
      claim({ id: 'p0', category: 'core_product', product: '蜀宇牌电动正三轮摩托车', claimText: '蜀宇牌电动正三轮摩托车为主营产品' }),
      claim({ id: 'p1', category: 'core_product', product: '老年代步车', claimText: '老年代步车为载人休闲车型' }),
      claim({
        id: 'u6',
        category: 'application',
        product: '蜀宇牌电动正三轮摩托车',
        claimText: '在供 5 款车型（蜀战1.2m、蜀凯1.6m增程版、蜀峰2.0m折叠、蜀驰1.6m、蜀途1.6m）主要用途为载货运输（城乡短途货运、配送）',
      }),
    ];
    const knownProducts = ['蜀宇牌电动正三轮摩托车', '老年代步车', '蜀战1.2m', '蜀凯1.6m增程版', '蜀峰2.0m折叠', '蜀驰1.6m', '蜀途1.6m'];
    // 明列内的蜀战1.2m——继承（它是五款之一，载货用途适用）
    const listed = useFactsForProduct(facts, '蜀战1.2m', '蜀宇牌电动正三轮摩托车', knownProducts);
    expect(listed.find((c) => c.id === 'u6')).toBeDefined();
    // 未列举的老年代步车——不继承（载货用途不向载人车型越界）
    const unlisted = useFactsForProduct(facts, '老年代步车', '蜀宇牌电动正三轮摩托车', knownProducts);
    expect(unlisted.find((c) => c.id === 'u6')).toBeUndefined();
  });

  it('无列举文本时词表扩全不误伤：族继承与通用级扩散保持', () => {
    const facts = [
      claim({ id: 'p0', category: 'core_product', product: '载货系列', claimText: '载货系列主营' }),
      claim({ id: 'u7', category: 'application', product: '载货系列', claimText: '适用于城乡配送与农资运输场景' }),
    ];
    const uses = useFactsForProduct(facts, '蜀战1.2m', '载货系列', ['载货系列', '蜀战1.2m', '载人系列']);
    expect(uses.find((c) => c.id === 'u7')).toBeDefined();
  });
});
