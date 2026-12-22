import { describe, expect, it } from 'vitest';
import { buildFamilyMap, canonicalProductKey, matchCanonicalProduct, resolveClaimProduct } from '../src/db/product-identity.js';

// 蜀宇生产实证碎片形态（2026-12 生产库 claims 实拍）
const SHUYU_SERIES = ['蜀战1.2m', '蜀凯1.6m增程版', '蜀峰2.0m折叠', '蜀驰1.6m', '蜀途1.6m', '蜀宇大坦克', '蜀峰系列'];

describe('canonicalProductKey', () => {
  it('NFKC、小写、去除全部空白', () => {
    expect(canonicalProductKey('蜀战 1.2m')).toBe(canonicalProductKey('蜀战1.2m'));
    expect(canonicalProductKey('蜀凯 1.6m 增程版')).toBe(canonicalProductKey('蜀凯1.6m增程版'));
    expect(canonicalProductKey('ShuZhan 1.2M')).toBe(canonicalProductKey('shuzhan1.2m'));
  });
});

describe('matchCanonicalProduct 归一阶梯', () => {
  it('结构型后缀变体归并——三伞/三伞型同一物（安玻电力产品目录腐蚀实证）', () => {
    // 事故形态：同一产品两次资料整理措辞差一个「型」字，腐蚀出双条目双待办
    expect(canonicalProductKey('三伞型钢化玻璃绝缘子')).toBe(canonicalProductKey('三伞钢化玻璃绝缘子'));
    expect(canonicalProductKey('双伞型钢化玻璃绝缘子')).toBe(canonicalProductKey('双伞钢化玻璃绝缘子'));
    expect(matchCanonicalProduct('三伞钢化玻璃绝缘子', ['三伞型钢化玻璃绝缘子'])).toBe('三伞型钢化玻璃绝缘子');
    // 保护「型号」词不剥离；不同产品不因剥离而误并
    expect(canonicalProductKey('ZS-35型号')).toBe(canonicalProductKey('ZS-35型号'));
    expect(canonicalProductKey('三伞型钢化玻璃绝缘子')).not.toBe(canonicalProductKey('双伞型钢化玻璃绝缘子'));
  });

  it('精确归一命中', () => {
    expect(matchCanonicalProduct('蜀战1.2m', SHUYU_SERIES)).toBe('蜀战1.2m');
  });
  it('空白变体归并到规范形态', () => {
    expect(matchCanonicalProduct('蜀战 1.2m', SHUYU_SERIES)).toBe('蜀战1.2m');
    expect(matchCanonicalProduct('蜀凯 1.6m 增程版', SHUYU_SERIES)).toBe('蜀凯1.6m增程版');
  });
  it('双语拼接变体归并——中文规范名+拉丁音译后缀', () => {
    expect(matchCanonicalProduct('蜀战1.2m Shuzhan 1.2m', SHUYU_SERIES)).toBe('蜀战1.2m');
    expect(matchCanonicalProduct('蜀峰2.0m折叠 ShuFeng 2.0m Foldable', SHUYU_SERIES)).toBe('蜀峰2.0m折叠');
    expect(matchCanonicalProduct('蜀凯 1.6m 增程版 ShuKai 1.6m Hybrid', SHUYU_SERIES)).toBe('蜀凯1.6m增程版');
    expect(matchCanonicalProduct('蜀驰 1.6m Shuchi 1.6m', SHUYU_SERIES)).toBe('蜀驰1.6m');
    expect(matchCanonicalProduct('蜀途 1.6m Shutu 1.6', SHUYU_SERIES)).toBe('蜀途1.6m');
  });
  it('CJK 后缀不并——定制版/改进型是合法不同变体', () => {
    expect(matchCanonicalProduct('蜀战1.2m定制版', SHUYU_SERIES)).toBeUndefined();
    expect(matchCanonicalProduct('蜀战1.2m 增程版', SHUYU_SERIES)).toBeUndefined();
  });
  it('型号变体码不并——飞亚生产实证：-18A/-18E 是不同变体非音译', () => {
    expect(matchCanonicalProduct('EA888-18A', ['EA888'])).toBeUndefined();
    expect(matchCanonicalProduct('EA888-18E', ['EA888'])).toBeUndefined();
    expect(matchCanonicalProduct('耐热树脂改性剂ZC-NR', ['耐热树脂改性剂ZC'])).toBeUndefined();
  });
  it('括注缩写归并——(BMI) 是同一物的英文缩写括注', () => {
    expect(matchCanonicalProduct('双马来酰亚胺(BMI)', ['双马来酰亚胺'])).toBe('双马来酰亚胺');
  });
  it('无匹配保守原样——不制造错误合并', () => {
    expect(matchCanonicalProduct('OEM/ODM 整车定制服务', SHUYU_SERIES)).toBeUndefined();
    expect(matchCanonicalProduct('载货系列', SHUYU_SERIES)).toBeUndefined();
    expect(matchCanonicalProduct('SY1200DZH-6Y', SHUYU_SERIES)).toBeUndefined();
  });
  it('最长匹配优先——短前缀名不吞长型号', () => {
    expect(matchCanonicalProduct('蜀峰2.0m折叠 ShuFeng 2.0m Foldable', ['蜀峰2.0m', '蜀峰2.0m折叠'])).toBe('蜀峰2.0m折叠');
  });
  it('型号数字差异不并——1.2m 与 1.6m 是不同车型', () => {
    expect(matchCanonicalProduct('蜀战1.6m', ['蜀战1.2m'])).toBeUndefined();
  });
});

describe('resolveClaimProduct 候选优先级', () => {
  it('series 验证形态优先于既存产品字符串', () => {
    expect(resolveClaimProduct('蜀战 1.2m', ['蜀战1.2m'], ['蜀战 1.2m'])).toBe('蜀战1.2m');
  });
  it('series 无匹配时归并到既存一致形态', () => {
    expect(resolveClaimProduct('载货 系列', [], ['载货系列'])).toBe('载货系列');
  });
  it('双边无匹配原样保留', () => {
    expect(resolveClaimProduct('全新产品线', ['蜀战1.2m'], ['载货系列'])).toBe('全新产品线');
  });
});

describe('buildFamilyMap 族谱', () => {
  it('series product 映射到 family', () => {
    const series = [
      { product: '蜀战1.2m', family: '蜀宇牌电动正三轮摩托车', label: '蜀战' },
      { product: '蜀峰2.0m折叠', family: '蜀宇牌电动正三轮摩托车', label: '蜀峰' },
    ];
    const map = buildFamilyMap(series);
    expect(map.get(canonicalProductKey('蜀战1.2m'))).toBe('蜀宇牌电动正三轮摩托车');
    expect(map.get(canonicalProductKey('蜀峰2.0m折叠'))).toBe('蜀宇牌电动正三轮摩托车');
  });
  it('family 与 product 同名时不自指', () => {
    const series = [{ product: '蜀宇牌电动正三轮摩托车', family: '蜀宇牌电动正三轮摩托车', label: 'x' }];
    expect(buildFamilyMap(series).size).toBe(0);
  });
});

describe('用途族谱继承（useFactsForProduct）', () => {
  it('族级用途被型号继承——用途一次挂载全部继承', async () => {
    const { useFactsForProduct } = await import('../src/workflows/profile-readiness.js');
    const familyUse = {
      product: '蜀宇牌电动正三轮摩托车',
      category: 'APPLICATION',
      claimText: '用于乡镇物流配送与农资运输',
      evidenceSourceId: 's1',
      evidenceExcerpt: '用于乡镇物流配送与农资运输',
      status: 'APPROVED',
      sensitive: false,
    };
    const facts = [familyUse] as never[];
    // 无族谱参数时：型号不继承（现状语义）
    expect(useFactsForProduct(facts, '蜀战1.2m').length).toBe(0);
    // 族谱参数传入后：继承生效
    expect(useFactsForProduct(facts, '蜀战1.2m', '蜀宇牌电动正三轮摩托车').length).toBe(1);
  });
  it('直接命中优先——型号已有直接用途时不回落族级', async () => {
    const { useFactsForProduct } = await import('../src/workflows/profile-readiness.js');
    const direct = {
      product: '蜀峰2.0m折叠',
      category: 'APPLICATION',
      claimText: '用于出口整车销售',
      evidenceSourceId: 's1',
      evidenceExcerpt: '用于出口整车销售',
      status: 'APPROVED',
      sensitive: false,
    };
    const familyUse = { ...direct, product: '蜀宇牌电动正三轮摩托车', claimText: '用于乡镇物流', evidenceExcerpt: '用于乡镇物流' };
    const facts = [direct, familyUse] as never[];
    const hits = useFactsForProduct(facts, '蜀峰2.0m折叠', '蜀宇牌电动正三轮摩托车');
    expect(hits.length).toBe(1);
    expect((hits[0] as { claimText: string }).claimText).toBe('用于出口整车销售');
  });
  it('兄弟型号不互相继承——蜀战的族继承不沾染蜀峰专属用途', async () => {
    const { useFactsForProduct } = await import('../src/workflows/profile-readiness.js');
    const siblingUse = {
      product: '蜀峰2.0m折叠',
      category: 'APPLICATION',
      claimText: '用于出口整车销售',
      evidenceSourceId: 's1',
      evidenceExcerpt: '用于出口整车销售',
      status: 'APPROVED',
      sensitive: false,
    };
    const facts = [siblingUse] as never[];
    expect(useFactsForProduct(facts, '蜀战1.2m', '蜀宇牌电动正三轮摩托车').length).toBe(0);
  });
});
