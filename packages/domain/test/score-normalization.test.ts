import { describe, expect, it } from 'vitest';
import { normalizeHundredScore, discoveryGenerationSchema } from '../src/schemas/market.js';

describe('LLM 百分制评分归一化（量纲腐蚀根治）', () => {
  it('小数分制放大百倍：0.86 → 86（TNB 沉底事故的根因形态）', () => {
    expect(normalizeHundredScore(0.86)).toBeCloseTo(86);
    expect(normalizeHundredScore(0.78)).toBeCloseTo(78);
    expect(normalizeHundredScore(0.5)).toBeCloseTo(50);
  });

  it('百分制原值不动：86 保持 86', () => {
    expect(normalizeHundredScore(86)).toBe(86);
    expect(normalizeHundredScore(92)).toBe(92);
    expect(normalizeHundredScore(30)).toBe(30);
  });

  it('零值保持零——「无信号」语义不被误放大', () => {
    expect(normalizeHundredScore(0)).toBe(0);
  });

  it('恰好 1 视为小数分制满分——1 分差评在发现管线无存活语义', () => {
    expect(normalizeHundredScore(1)).toBe(100);
  });

  it('越界钳制与非法输入防御', () => {
    expect(normalizeHundredScore(120)).toBe(100);
    expect(normalizeHundredScore(-5)).toBe(0);
    expect(normalizeHundredScore(Number.NaN)).toBe(0);
  });

  it('discoveryGenerationSchema 混合量纲同批归一——腐蚀批次复刻锁定', () => {
    const lead = {
      legalName: 'Test Buyer',
      domain: 'buyer.example',
      countryCode: 'MY',
      buyerType: '电网公司',
      profile: {
        businessSummary: '',
        legalIdentity: { registeredName: '', groupRelationship: '', scaleSignals: [] },
        supplyChainRole: '',
        productsAndServices: [],
        operatingMarkets: [],
        fitAnalysis: { matchedProducts: [], applicationScenarios: [], valueHypotheses: [], gaps: [] },
        projectAndPurchaseSignals: [],
        procurementRequirements: [],
        currentSuppliersAndBrands: [],
        decisionChain: [],
        contactStrategy: { priorityRoles: [], channelOrder: [], openingAngles: [], cautions: [] },
        risks: [],
        nextIntelligenceTasks: [],
        intelligenceItems: [],
      },
      evidence: [],
      contacts: [],
    };
    const parsed = discoveryGenerationSchema.parse({
      leads: [
        { ...lead, legalName: 'Fraction One', fitScore: 0.86, intentScore: 0.5, reachabilityScore: 0 },
        { ...lead, legalName: 'Hundred One', fitScore: 92, intentScore: 68, reachabilityScore: 45 },
      ],
    });
    expect(parsed.leads[0]!.fitScore).toBeCloseTo(86);
    expect(parsed.leads[0]!.intentScore).toBeCloseTo(50);
    expect(parsed.leads[0]!.reachabilityScore).toBe(0);
    expect(parsed.leads[1]!.fitScore).toBe(92);
    expect(parsed.leads[1]!.intentScore).toBe(68);
    expect(parsed.leads[1]!.reachabilityScore).toBe(45);
  });
});
