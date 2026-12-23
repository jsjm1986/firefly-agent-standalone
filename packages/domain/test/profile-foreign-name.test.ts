import { describe, expect, it } from 'vitest';
import { enterpriseProfileSchema } from '../src/schemas/profile.js';
import { renderCopy } from '../src/outreach/copy-context.js';

/**
 * companyIdentity.foreignTradeName 槽位契约锁。
 * 老画像无此字段必须安全解析；畸形值不得拖垮整个画像（与 buyerRoutes 同族降级纪律）。
 */
const baseIdentity = {
  businessNature: '制造企业',
  developmentStage: '起步期',
  headquarters: '中国四川',
  facilities: [],
  businessScope: [],
};

const minimalProfile = (identity: Record<string, unknown>) => ({
  companySummary: { zh: '中文摘要', en: 'English summary' },
  companyIdentity: identity,
  coreProducts: [],
  manufacturingCapability: { processes: [], equipment: [], capacityStatements: [], qualityControls: [], researchAndDevelopment: [] },
  certifications: [],
  exportCapability: { markets: [], experience: [], deliveryModels: [], tradeTerms: [], paymentTerms: [] },
  commercialProfile: { pricingPrinciples: [], leadTimePrinciples: [], minimumOrder: '按订单', customization: [], boundaries: [] },
  projectCases: [],
  competitivePosition: { strengths: [], weaknesses: [], differentiators: [] },
  idealBuyers: [],
  idealCustomerProfile: {
    industries: [],
    organizationTypes: [],
    applicationScenarios: [],
    decisionRoles: [],
    purchaseTriggers: [],
    disqualifiers: [],
  },
  overseasReadiness: { score: 50, strengths: [], gaps: [], nextActions: [] },
  valuePropositions: [],
  proofAssets: [],
  communicationBoundaries: [],
  knowledgeGaps: [],
  intelligenceItems: [],
});

describe('companyIdentity.foreignTradeName 槽位', () => {
  it('老画像无 foreignTradeName 字段安全解析为 undefined', () => {
    const parsed = enterpriseProfileSchema.parse(minimalProfile(baseIdentity));
    expect(parsed.companyIdentity.foreignTradeName).toBeUndefined();
  });

  it('合法 foreignTradeName 逐字保留', () => {
    const parsed = enterpriseProfileSchema.parse(
      minimalProfile({ ...baseIdentity, foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' }),
    );
    expect(parsed.companyIdentity.foreignTradeName).toBe('Sichuan Anbo Electric Power Technology Co., Ltd.');
  });

  it('畸形 foreignTradeName（过短/非字符串）降级不拖垮画像', () => {
    const tooShort = enterpriseProfileSchema.parse(minimalProfile({ ...baseIdentity, foreignTradeName: 'A' }));
    expect(tooShort.companyIdentity.foreignTradeName).toBeUndefined();
    expect(tooShort.companyIdentity.businessNature).toBe('制造企业');
    const nonString = enterpriseProfileSchema.parse(minimalProfile({ ...baseIdentity, foreignTradeName: 42 }));
    expect(nonString.companyIdentity.foreignTradeName).toBeUndefined();
  });
});

describe('renderCopy 占位符双语替换', () => {
  const draftInput = (profile: unknown) =>
    ({
      company: { legalName: '四川安玻电力科技有限公司' },
      customer: { legalName: 'Công ty Truyền tải điện 1' },
      profile,
    }) as never;
  const draft = {
    subject: null,
    chineseText: '{{SELLER}}主营钢化玻璃绝缘子。',
    localizedText: '{{SELLER}} sản xuất cách điện.',
    warnings: [] as string[],
  };

  it('画像含 foreignTradeName：中文稿代中文名、目标语言稿代外文名', () => {
    const r = renderCopy(
      { ...draft },
      draftInput({ profile: { companyIdentity: { foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' } } }),
    );
    expect(r.chineseText).toBe('四川安玻电力科技有限公司主营钢化玻璃绝缘子。');
    expect(r.localizedText).toBe('Sichuan Anbo Electric Power Technology Co., Ltd. sản xuất cách điện.');
  });

  it('画像缺槽位：目标语言稿退回中文注册名（宁可中文绝不音译）', () => {
    const r = renderCopy({ ...draft }, draftInput({ profile: { companyIdentity: {} } }));
    expect(r.localizedText).toBe('四川安玻电力科技有限公司 sản xuất cách điện.');
  });

  it('无画像输入不崩溃（老调用安全降级）', () => {
    const r = renderCopy({ ...draft }, draftInput(undefined));
    expect(r.localizedText).toBe('四川安玻电力科技有限公司 sản xuất cách điện.');
  });

  it('目标语言稿含外文名时不触发公司名称警示', () => {
    const r = renderCopy(
      { ...draft, chineseText: '四川安玻电力科技有限公司主营。' },
      draftInput({ profile: { companyIdentity: { foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' } } }),
    );
    expect(r.warnings.find((w) => w.includes('公司名称'))).toBeUndefined();
  });

  it('纵深防御：模型直写中文名进目标语言稿时确定性替换为外文名', () => {
    const r = renderCopy(
      {
        subject: null,
        chineseText: '四川安玻电力科技有限公司主营。',
        localizedText: '四川安玻电力科技有限公司 sản xuất cách điện. Trân trọng, 四川安玻电力科技有限公司',
        warnings: [] as string[],
      },
      {
        company: { legalName: '四川安玻电力科技有限公司' },
        customer: { legalName: 'Buyer' },
        targetLanguage: 'Vietnamese',
        profile: { profile: { companyIdentity: { foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' } } },
      } as never,
    );
    expect(r.localizedText).toBe(
      'Sichuan Anbo Electric Power Technology Co., Ltd. sản xuất cách điện. Trân trọng, Sichuan Anbo Electric Power Technology Co., Ltd.',
    );
  });

  it('目标语言为中文时不替换（华人买家场景中文名本就正确）', () => {
    const r = renderCopy({ subject: null, chineseText: 'x', localizedText: '四川安玻电力科技有限公司 主營。', warnings: [] as string[] }, {
      company: { legalName: '四川安玻电力科技有限公司' },
      customer: { legalName: 'Buyer' },
      targetLanguage: '繁体中文',
      profile: { profile: { companyIdentity: { foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' } } },
    } as never);
    expect(r.localizedText).toBe('四川安玻电力科技有限公司 主營。');
  });

  it('企业主体记录 foreignTradeName 优先于画像槽位（注册孪生为权威源）', () => {
    const r = renderCopy({ subject: null, chineseText: 'x', localizedText: '{{SELLER}} text', warnings: [] as string[] }, {
      company: { legalName: '四川安玻电力科技有限公司', foreignTradeName: 'Sichuan Anbo Electric Power Technology Co., Ltd.' },
      customer: { legalName: 'Buyer' },
      targetLanguage: 'Vietnamese',
      profile: { profile: { companyIdentity: { foreignTradeName: 'AI Extracted Wrong Name Ltd.' } } },
    } as never);
    expect(r.localizedText).toBe('Sichuan Anbo Electric Power Technology Co., Ltd. text');
  });

  it('主体记录缺位时画像槽位后备生效', () => {
    const r = renderCopy({ subject: null, chineseText: 'x', localizedText: '{{SELLER}} text', warnings: [] as string[] }, {
      company: { legalName: '四川安玻电力科技有限公司' },
      customer: { legalName: 'Buyer' },
      targetLanguage: 'Vietnamese',
      profile: { profile: { companyIdentity: { foreignTradeName: 'Profile Fallback Name Ltd.' } } },
    } as never);
    expect(r.localizedText).toBe('Profile Fallback Name Ltd. text');
  });
});
