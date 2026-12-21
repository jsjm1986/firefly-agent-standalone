/**
 * 统一资格状态推导（执行方案 4.3）测试。
 *
 * 红线验证：
 * - 未研判（无 qualificationId/verdict）不显示百分比——displayScore 必为 null；
 * - UNVERIFIED/锚定作废不显示百分比；
 * - 合作伙伴独立展示不计入直接买方；竞争/上游/无关入长期培育；
 * - 排序分系资格强度，永不解释成成交概率（nextStepHint 不含概率表述）。
 */
import { describe, expect, it } from 'vitest';
import { qualificationStatusOf } from '../src/workflows/qualification-status.js';

describe('统一资格状态（方案 4.3）', () => {
  it('未研判线索：无 qualificationId 的旧数据——不显示百分比', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', matchScore: 97 });
    expect(v.status).toBe('LEAD_PENDING');
    expect(v.displayScore).toBeNull();
    expect(v.labelZh).toBe('待研判线索');
  });

  it('UNVERIFIED 研判：维度全未知——不显示百分比', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: 'UNVERIFIED', matchScore: 0, qualificationId: 'q-1' });
    expect(v.status).toBe('LEAD_PENDING');
    expect(v.displayScore).toBeNull();
  });

  it('适配买方：QUALIFIED_BUYER 带研判 ID——展示资格强度分但不得称成交概率', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: 'QUALIFIED_BUYER', matchScore: 74, qualificationId: 'q-1' });
    expect(v.status).toBe('QUALIFIED_BUYER');
    expect(v.labelZh).toBe('适配买方');
    expect(v.displayScore).toBe(74);
    expect(v.nextStepHint).not.toMatch(/成交概率|概率/);
  });

  it('合作伙伴独立：POTENTIAL_PARTNER 不计入直接买方', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: 'POTENTIAL_PARTNER', matchScore: 55, qualificationId: 'q-1' });
    expect(v.status).toBe('PARTNER');
    expect(v.isDirectBuyer).toBe(false);
  });

  it('竞争/上游/无关入长期培育或暂不匹配——不展示机会分数', () => {
    for (const verdict of ['COMPETITOR', 'UPSTREAM_SUPPLIER', 'IRRELEVANT']) {
      const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: verdict, matchScore: 60, qualificationId: 'q-1' });
      expect(v.status).toBe('LONG_TERM_NURTURE');
      expect(v.displayScore).toBeNull();
      expect(v.isDirectBuyer).toBe(false);
    }
  });

  it('双轨兼容：旧勘探管道 AI 研判候选（无 qualificationId 有 stage）不误伤为待研判', () => {
    // 旧管道 WEBSITE_DEEP_AI 研判+锚定落库系持久化研判证据——语义等价新管道 qualificationId
    const v = qualificationStatusOf({
      legalName: 'X GmbH',
      aiVerdict: 'QUALIFIED_BUYER',
      matchScore: 68,
      aiQualificationStage: 'WEBSITE_DEEP_AI',
    });
    expect(v.status).toBe('QUALIFIED_BUYER');
    expect(v.displayScore).toBe(68);
    // 但 HEURISTIC 阶段（纯搜索启发式）即使误带 verdict 也不算研判——红线守住
    const h = qualificationStatusOf({
      legalName: 'Y GmbH',
      aiVerdict: 'QUALIFIED_BUYER',
      matchScore: 90,
      aiQualificationStage: 'HEURISTIC',
    });
    expect(h.status).toBe('LEAD_PENDING');
    expect(h.displayScore).toBeNull();
  });

  it('适配买方系唯一直接买方态（当前数据形态下）', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: 'QUALIFIED_BUYER', matchScore: 74, qualificationId: 'q-1' });
    expect(v.isDirectBuyer).toBe(true);
  });
});

describe('批次 E 两状态接通：已证实需求/可跟进商机——采购证据与窗口核验派生', () => {
  const qualifiedBase = {
    legalName: 'WeMott GmbH',
    qualificationId: 'q1',
    aiVerdict: 'QUALIFIED_BUYER',
    matchScore: 82,
  };

  it('采购在期+逐字证据+角色明确——派生 PROVEN_DEMAND 已证实需求', () => {
    const v = qualificationStatusOf({
      ...qualifiedBase,
      qualificationDimensions: {
        purchaseTiming: { value: '在期', evidence: 'Ausschreibung für 500 Elektrofahrzeuge, Einreichfrist 15.03.2026' },
        buyerRole: { value: '进口分销采购决策', evidence: 'Importeur und Grosshaendler' },
        entityReal: { value: '是', evidence: 'Impressum' },
      },
    });
    expect(v.status).toBe('PROVEN_DEMAND');
    expect(v.isDirectBuyer).toBe(true);
  });

  it('已结束采购不得算近期商机（方案红线）：purchaseTiming=历史——禁派生 ACTIONABLE/PROVEN', () => {
    const v = qualificationStatusOf({
      ...qualifiedBase,
      qualificationDimensions: {
        purchaseTiming: { value: '历史', evidence: '2023 年招标已结束交付' },
        buyerRole: { value: '采购决策', evidence: 'x' },
        contactability: { value: '已定位', evidence: 'procurement@wemott.de 官网公示' },
      },
    });
    expect(v.status).not.toBe('PROVEN_DEMAND');
    expect(v.status).not.toBe('ACTIONABLE_OPPORTUNITY');
    expect(v.status).toBe('QUALIFIED_BUYER');
  });

  it('在期证据+联系人已定位——派生 ACTIONABLE_OPPORTUNITY 可跟进商机', () => {
    const v = qualificationStatusOf({
      ...qualifiedBase,
      qualificationDimensions: {
        purchaseTiming: { value: '在期', evidence: 'Einreichfrist 15.03.2026' },
        buyerRole: { value: '采购决策', evidence: 'x' },
        contactability: { value: '已定位', evidence: 'Einkauf: Herr Schmidt, schnittstelle@wemott.de' },
      },
    });
    expect(v.status).toBe('ACTIONABLE_OPPORTUNITY');
    expect(v.displayScore).toBe(82);
  });

  it('证据空缺诚实降级：purchaseTiming 未知——停留 QUALIFIED_BUYER 不攀升高状态', () => {
    const v = qualificationStatusOf({
      ...qualifiedBase,
      qualificationDimensions: {
        purchaseTiming: { value: '未知', evidence: '' },
      },
    });
    expect(v.status).toBe('QUALIFIED_BUYER');
  });

  it('无 dimensions 输入（装配未联查）——行为与批次 B 一致不回归', () => {
    const v = qualificationStatusOf(qualifiedBase);
    expect(v.status).toBe('QUALIFIED_BUYER');
  });
});

describe('批次 E 完成标志：每个优先对象都有证据、缺口和下一动作（方案批次 E 验收）', () => {
  const base = {
    legalName: 'WeMott GmbH',
    qualificationId: 'q1',
    aiVerdict: 'QUALIFIED_BUYER',
    matchScore: 82,
  };

  it('证据透出：dimensions 带逐字证据的维度汇入视图 evidence 摘要', () => {
    const v = qualificationStatusOf({
      ...base,
      qualificationDimensions: {
        purchaseTiming: { value: '在期', evidence: 'Einreichfrist 15.03.2026' },
        buyerRole: { value: '采购决策', evidence: 'Importeur' },
      },
    });
    expect(v.evidence).toBeTruthy();
    expect(JSON.stringify(v.evidence)).toContain('Einreichfrist');
  });

  it('缺口透出：未知维度汇入视图 gaps——诚实标注待核', () => {
    const v = qualificationStatusOf({
      ...base,
      qualificationDimensions: {
        purchaseTiming: { value: '在期', evidence: 'Einreichfrist 15.03.2026' },
        contactability: { value: '未定位', evidence: '' },
      },
    });
    expect(Array.isArray(v.gaps)).toBe(true);
    expect(v.gaps!.some((g) => g.includes('contactability') || g.includes('联系'))).toBe(true);
  });

  it('下一动作动态化：联系方式未定位的已证实需求——下一动作指向核实联系人而非泛泛提示', () => {
    const v = qualificationStatusOf({
      ...base,
      qualificationDimensions: {
        purchaseTiming: { value: '在期', evidence: 'Einreichfrist 15.03.2026' },
        contactability: { value: '未定位', evidence: '' },
      },
    });
    expect(v.status).toBe('PROVEN_DEMAND');
    expect(v.nextStepHint).toMatch(/联系|人员|责任人/);
  });

  it('无未知缺口时 gaps 为空或缺省——不编造缺口', () => {
    const v = qualificationStatusOf({
      ...base,
      qualificationDimensions: {
        purchaseTiming: { value: '在期', evidence: 'x' },
        contactability: { value: '已定位', evidence: 'y' },
        entityReal: { value: '是', evidence: 'z' },
        productRelevance: { value: '直接', evidence: 'w' },
      },
    });
    expect(!v.gaps || v.gaps.length === 0).toBe(true);
  });
});
