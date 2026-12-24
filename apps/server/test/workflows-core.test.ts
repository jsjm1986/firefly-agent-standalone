import { verifyFixture } from './verified-fixture.js';
import { profileReadiness } from '../src/workflows/profile-readiness.js';
import type { Claim } from '../src/db/types.js';
import { alignMarketProduct, saveMarketSelection } from '../src/workflows/market-selection.js';
/**
 * 七个核心业务工作流测试：profile_analysis / market_research / buyer_discovery /
 * outreach_generate / conversation_reply / followup_refresh / opportunity_assess。
 *
 * 每个工作流覆盖：快乐路径（步骤执行 + repository 落库断言 + 审计）、关键守卫中文错误、
 * 幂等/重放（followup_refresh 重复执行不重复产出 OPEN 计划）。
 *
 * 契约现状：全部工作流已按 ModelGateway 契约传参，裸 FakeModelGateway 直跑——
 * 契约桥接（contract-bridge）已拆除删除，本文件即「工作流 → 网关」契约形状的锁定层。
 */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buyerTypeMatches, FakeModelGateway } from '@firefly/domain';
import {
  createWorkflowFixture,
  rebuildFixtureWithGateway,
  runWorkflow,
  seedCollectedCustomer,
  seedCompanyWithProfile,
  seedConversationWithMessages,
  seedEmailChannel,
  seedParsedSource,
  type WorkflowFixture,
} from './helpers/workflows.js';
import type { ConversationReplyInput } from '@firefly/domain';

const auditAction = async (fixture: WorkflowFixture, action: string) =>
  (await fixture.repository.listAudit(fixture.principal, 50)).find((row) => row.action === action);

/** 种子：企业 + 已批准画像 + 采集客户 + EMAIL 渠道 + 入站会话。 */
async function seedCustomerJourney(
  fixture: WorkflowFixture,
  options: { inboundText?: string; inboundOriginal?: string; countryCode?: string } = {},
) {
  const { company, claims } = await seedCompanyWithProfile(fixture);
  const customer = await seedCollectedCustomer(fixture, company.id, { countryCode: options.countryCode ?? 'ES' });
  await verifyFixture(fixture.repository, fixture.principal, customer.id);
  const channel = await seedEmailChannel(fixture, company.id, customer);
  const { conversation, messages } = await seedConversationWithMessages(fixture, company.id, customer, channel, [
    {
      direction: 'INBOUND',
      originalText: options.inboundOriginal ?? 'Please share type-test reports for our 220kV project.',
      chineseText: options.inboundText ?? '请提供我们220kV项目的型式试验报告。',
    },
  ]);
  return { company, claims, customer, channel, conversation, messages };
}

/**
 * 种子：企业 + 已批准画像 + READY_FOR_OUTREACH 客户 + 已核验 EMAIL 渠道，无会话。
 * 满足首触门槛（对齐旧 outreach.js）：客户就绪/已激活、无既有往来、渠道已确认。
 */
async function seedOutreachReadyCustomer(fixture: WorkflowFixture, options: { countryCode?: string } = {}) {
  const { company, claims } = await seedCompanyWithProfile(fixture);
  const seeded = await seedCollectedCustomer(fixture, company.id, { countryCode: options.countryCode ?? 'ES' });
  const customer = (await verifyFixture(fixture.repository, fixture.principal, seeded.id)) ?? seeded;
  const channel = await seedEmailChannel(fixture, company.id, customer);
  return { company, claims, customer, channel };
}

describe('跨行业的产品和买家范围', () => {
  it('产品限制、生产能力及应用本身不能代表销售该产品，否定用途不能通过用途复核', () => {
    const product = '循环泵';
    const claim = (category: string, text = '循环泵用于工业冷却系统供水') =>
      ({
        category,
        product,
        claimText: text,
        evidenceSourceId: 'test',
        evidenceExcerpt: text,
      }) as Claim;
    const pending = ['PRODUCT_LIMITATION', '产品限制', 'PRODUCTION_CAPACITY', 'PRODUCT_APPLICATION'].map((item) => claim(item));
    expect(profileReadiness(pending, product)).toMatchObject({ hasProduct: false, hasUse: true });
    expect(profileReadiness([claim('核心产品'), claim('产品应用', '本产品不适用于含强腐蚀性液体的管路')], product)).toMatchObject({
      hasProduct: true,
      hasUse: false,
    });
    expect(profileReadiness([claim('CORE_SERVICE'), claim('SERVICE_APPLICATION')], product)).toMatchObject({
      hasProduct: true,
      hasUse: true,
    });
  });

  it('用途缺口、仅有限制的原文和未核实的推测均不能替代用途', () => {
    const product = '循环泵';
    const ready = (claimText: string, evidenceExcerpt = claimText) =>
      profileReadiness([{ category: 'APPLICATION', product, claimText, evidenceSourceId: 'test', evidenceExcerpt } as Claim], product)
        .hasUse;
    for (const text of [
      '所提供资料未明确列出可核实的具体产品用途或应用场景。',
      '循环泵用途待确认',
      '客户未提供用途',
      '本产品不得用于饮用水',
      '应用场景：暂无。',
      'Application not specified.',
      'Not suitable for drinking water.',
      'Intended use: TBD',
      'The supplier has a catalogue. No verified application is listed.',
    ])
      expect(ready(text), text).toBe(false);
    expect(ready('用于工业冷却', '用途待补充')).toBe(false);
    expect(ready('尚未确认用途', '适用于循环供水')).toBe(false);
    expect(ready('适用于循环供水，不适用于含腐蚀性液体的管路')).toBe(true);
    expect(ready('Used for industrial cooling but not for drinking water.')).toBe(true);
    expect(ready('工业冷却')).toBe(true);
  });

  it('技术服务允许用简短场景回答，待核实的服务用途不能放行', () => {
    const product = '软件本地化服务';
    const ready = (text: string) =>
      profileReadiness(
        [
          {
            category: 'SERVICE_APPLICATION',
            product,
            claimText: text,
            evidenceSourceId: 'test',
            evidenceExcerpt: text,
          } as Claim,
        ],
        product,
      ).hasUse;
    expect(ready('用户界面和帮助文档翻译')).toBe(true);
    expect(ready('Localization of software interfaces')).toBe(true);
    expect(ready('服务场景待客户确认')).toBe(false);
    expect(ready('Use case to be confirmed.')).toBe(false);
  });

  it('企业级通用用途主张（product 为空）与品类前缀用途主张可满足子型号就绪度，且不串扰其他独立产品线', () => {
    const u120 = {
      id: 'c1',
      category: 'CORE_PRODUCT',
      product: '钢化玻璃绝缘子 U120B',
      claimText: '主营钢化玻璃绝缘子 U120B（120kN）',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: 'U120B 120kN 钢化玻璃绝缘子',
    } as Claim;
    const u160 = {
      id: 'c2',
      category: 'CORE_PRODUCT',
      product: '钢化玻璃绝缘子 U160BP',
      claimText: '主营耐污型钢化玻璃绝缘子 U160BP（160kN）',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: 'U160BP 160kN 耐污型钢化玻璃绝缘子',
    } as Claim;
    const companyUse = {
      id: 'c3',
      category: 'APPLICATION',
      product: null,
      claimText: '产品主要用于海外110kV–500kV高压输电线路新建及国家电网运维替换',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: '用于110kV–500kV高压输电线路',
    } as unknown as Claim;

    expect(profileReadiness([u120, u160, companyUse], '钢化玻璃绝缘子 U120B')).toMatchObject({ hasProduct: true, hasUse: true });
    expect(profileReadiness([u120, u160, companyUse], '钢化玻璃绝缘子 U160BP')).toMatchObject({ hasProduct: true, hasUse: true });

    // 品类前缀用途主张（如 product = 「钢化玻璃绝缘子」非独立核心产品）可覆盖具体型号
    const familyUse = {
      ...companyUse,
      id: 'c4',
      product: '钢化玻璃绝缘子',
    } as Claim;
    expect(profileReadiness([u120, u160, familyUse], '钢化玻璃绝缘子 U120B')).toMatchObject({ hasProduct: true, hasUse: true });

    // 多产品隔离：当企业通用用途主张明确仅指向另一独立产品（空气压缩机）时，不得串扰到「循环泵」
    const pump = {
      id: 'p1',
      category: 'CORE_PRODUCT',
      product: '循环泵',
      claimText: '主营工业循环泵',
      evidenceSourceId: 'src-2',
      evidenceExcerpt: '主营工业循环泵',
    } as Claim;
    const compressor = {
      id: 'p2',
      category: 'CORE_PRODUCT',
      product: '空气压缩机',
      claimText: '主营螺杆式空气压缩机',
      evidenceSourceId: 'src-2',
      evidenceExcerpt: '主营螺杆式空气压缩机',
    } as Claim;
    const compressorOnlyUse = {
      id: 'p3',
      category: 'APPLICATION',
      product: null,
      claimText: '空气压缩机主要用于矿山井下通风与气动钻机供气',
      evidenceSourceId: 'src-2',
      evidenceExcerpt: '空气压缩机主要用于矿山井下通风',
    } as unknown as Claim;
    expect(profileReadiness([pump, compressor, compressorOnlyUse], '空气压缩机')).toMatchObject({ hasProduct: true, hasUse: true });
    expect(profileReadiness([pump, compressor, compressorOnlyUse], '循环泵')).toMatchObject({ hasProduct: true, hasUse: false });
  });

  // 实证来源：遂宁批次 dev 端到端——真实模型把企业级用途归为「应用市场」，
  // 词表缺该变体导致企业确认后不计数，一字补齐全产品一轮就绪。
  it('中文类目变体（应用市场/适用场景等）的用途主张同样计入就绪度', () => {
    const product = {
      id: 'v1',
      category: 'CORE_PRODUCT',
      product: 'MZ21型过流保护类热敏电阻器',
      claimText: '供应MZ21型过流保护类热敏电阻器',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: '供应MZ21型过流保护类热敏电阻器',
    } as Claim;
    for (const cat of ['应用市场', '适用场景', '下游应用', '使用范围', 'APPLICATION_MARKET']) {
      const use = {
        id: 'v2',
        category: cat,
        product: null,
        claimText: '产品广泛应用于新能源汽车、智能家电、通讯、照明及电源等领域',
        evidenceSourceId: 'src-1',
        evidenceExcerpt: '产品广泛应用于新能源汽车、智能家电、通讯、照明及电源等领域',
      } as unknown as Claim;
      expect(profileReadiness([product, use], 'MZ21型过流保护类热敏电阻器'), cat).toMatchObject({ hasProduct: true, hasUse: true });
    }
    // 反例：非用途类目不得混入——「目标市场」是市场事实不是用途事实
    const market = {
      id: 'v3',
      category: '目标市场',
      product: null,
      claimText: '产品广泛应用于新能源汽车、智能家电、通讯、照明及电源等领域',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: '产品广泛应用于新能源汽车等领域',
    } as unknown as Claim;
    expect(profileReadiness([product, market], 'MZ21型过流保护类热敏电阻器').hasUse).toBe(false);
  });

  // 实证来源：中文产品名以品类词收尾是常态（XX热敏电阻器），
  // 仅前缀归集会漏掉整条后缀式命名线；词尾归集须防超短泛称过度匹配。
  it('后缀式品类用途主张覆盖具体型号，且不串扰异类、不放行超短泛称', () => {
    const mz21 = {
      id: 's1',
      category: 'CORE_PRODUCT',
      product: 'MZ21型过流保护类热敏电阻器',
      claimText: '供应MZ21型过流保护类热敏电阻器',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: '供应MZ21型过流保护类热敏电阻器',
    } as Claim;
    const ntc = {
      id: 's2',
      category: 'CORE_PRODUCT',
      product: '负温度系数热敏电阻',
      claimText: '供应负温度系数热敏电阻',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: '供应负温度系数热敏电阻',
    } as Claim;
    const capacitor = {
      id: 's3',
      category: 'CORE_PRODUCT',
      product: '陶瓷贴片电容',
      claimText: '供应陶瓷贴片电容',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: '供应陶瓷贴片电容',
    } as Claim;
    const familyUse = {
      id: 's4',
      category: 'APPLICATION',
      product: '热敏电阻',
      claimText: '热敏电阻主要用于开关电源、充电器和电机控制器的过流保护',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: '热敏电阻主要用于开关电源的过流保护',
    } as unknown as Claim;
    // 品类词收尾（含「器」后缀）与直接词尾两种形态都归集
    expect(profileReadiness([mz21, ntc, capacitor, familyUse], 'MZ21型过流保护类热敏电阻器')).toMatchObject({ hasUse: true });
    expect(profileReadiness([mz21, ntc, capacitor, familyUse], '负温度系数热敏电阻')).toMatchObject({ hasUse: true });
    // 异类不串扰
    expect(profileReadiness([mz21, ntc, capacitor, familyUse], '陶瓷贴片电容')).toMatchObject({ hasUse: false });
    // 超短泛称（电阻，2 字）不做词尾归集，防过度匹配
    const shortUse = { ...familyUse, id: 's5', product: '电阻' } as Claim;
    expect(profileReadiness([mz21, ntc, capacitor, shortUse], 'MZ21型过流保护类热敏电阻器').hasUse).toBe(false);
    // 品类本身是独立主营产品时，仍按原守卫不作品类归集
    const familyProduct = {
      id: 's6',
      category: 'CORE_PRODUCT',
      product: '热敏电阻',
      claimText: '供应热敏电阻',
      evidenceSourceId: 'src-1',
      evidenceExcerpt: '供应热敏电阻',
    } as Claim;
    expect(profileReadiness([mz21, ntc, capacitor, familyProduct, familyUse], 'MZ21型过流保护类热敏电阻器').hasUse).toBe(false);
  });

  it('审批前以本方核准原名拆出用途，不合并不同产品', () => {
    const names = ['软件本地化服务', '技术写作'];
    const input = { product: '软件本地化服务：用户界面翻译', countries: ['DE'], applications: ['语言测试'] };
    expect(alignMarketProduct(input, names)).toEqual({ product: names[0], countries: ['DE'], applications: ['语言测试', '用户界面翻译'] });
    expect(alignMarketProduct({ product: '软件本地化服务：技术写作' }, names).product).toBe('软件本地化服务：技术写作');
    expect(alignMarketProduct({ product: '定制软件' }, names).product).toBe('定制软件');
    expect(alignMarketProduct({}, names).product).toBeUndefined();
  });

  it('按多个完整采购角色归类，不按片段猜测行业', () => {
    expect(buyerTypeMatches('工业冷却工程集成商 / 工程渠道伙伴', '工业冷却工程集成商')).toBe(true);
    expect(buyerTypeMatches('企业软件开发商；云ERP产品的本地化买方', '企业软件开发商')).toBe(true);
    expect(buyerTypeMatches('企业软件开发商（订阅服务）', '企业软件开发商')).toBe(true);
    expect(buyerTypeMatches('企业软件开发商的服务商', '企业软件开发商')).toBe(false);
  });
});

describe('profile_analysis 工作流', () => {
  it('快乐路径：资料→画像版本 1 + 事实主张落库 + 审计', async () => {
    const fixture = createWorkflowFixture();
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '桥接测试制造有限公司',
      displayName: '桥接测试',
      countryCode: 'CN',
    } as never);
    await seedParsedSource(fixture, company.id);

    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'call-model', 'validate-persist']);

    const output = run.output as {
      profile: { id: string; version: number; status: string; modelProvider: string; modelMode: string };
      claims: Array<{ status: string; claimText: string }>;
    };
    expect(output.profile.version).toBe(1);
    expect(output.profile.status).toBe('PENDING');
    expect(output.profile.modelProvider).toBe('firefly');
    expect(output.claims.length).toBeGreaterThanOrEqual(2);
    expect(output.claims.every((claim) => claim.status === 'PENDING')).toBe(true);

    // repository 侧复核：最新画像与 claims 真实落库。
    const latest = await fixture.repository.getLatestProfile(fixture.principal, company.id);
    expect(latest?.id).toBe(output.profile.id);
    const claims = await fixture.repository.listClaims(fixture.principal, output.profile.id);
    expect(claims.length).toBe(output.claims.length);
    expect(claims.some((claim) => claim.claimText.includes('绝缘子'))).toBe(true);

    const audit = await auditAction(fixture, 'WORKFLOW_PROFILE_ANALYSIS');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(output.profile.id);
    expect(String(audit?.requestId)).toContain(':validate-persist:');
  });

  it('重复执行版本递增（v1→v2），画像分析语义就是产生新版本', async () => {
    const fixture = createWorkflowFixture();
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '版本测试制造有限公司',
      displayName: '版本测试',
      countryCode: 'CN',
    } as never);
    await seedParsedSource(fixture, company.id);

    const first = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    const second = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(first.status).toBe('completed');
    expect(second.status).toBe('completed');
    expect((second.output as { profile: { version: number } }).profile.version).toBe(
      (first.output as { profile: { version: number } }).profile.version + 1,
    );
    const latest = await fixture.repository.getLatestProfile(fixture.principal, company.id);
    expect(latest?.version).toBe(2);
  });

  it('批次 C 差异标注：重复摄入输出变化摘要——继承/新增分别计数（方案 5.2 明确标注变化）', async () => {
    const fixture = createWorkflowFixture();
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '差异测试制造有限公司',
      displayName: '差异测试',
      countryCode: 'CN',
    } as never);
    await seedParsedSource(fixture, company.id);
    const first = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(first.status).toBe('completed');
    // 首轮全部新增
    const firstDiff = (first.output as { diff?: { added: number; inherited: number } }).diff;
    expect(firstDiff).toBeTruthy();
    expect(firstDiff!.added).toBeGreaterThan(0);
    expect(firstDiff!.inherited).toBe(0);
    // 用户批准部分事实后重复上传（相同资料）——方案验收「重复上传不重审」：
    // 已批准事实的人工决定继承在案，差异摘要明确标注批准保留了多少
    const firstClaims = (first.output as { claims: Array<{ id: string }> }).claims;
    for (const claim of firstClaims.slice(0, 2)) await fixture.repository.decideClaim(fixture.principal, claim.id, 'APPROVED');
    const second = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(second.status).toBe('completed');
    const secondDiff = (second.output as { diff?: { added: number; inherited: number } }).diff;
    expect(secondDiff).toBeTruthy();
    expect(secondDiff!.inherited).toBeGreaterThan(0);
    // 继承的事实保持 APPROVED——不重审
    const secondClaims = (second.output as { claims: Array<{ inheritedFrom?: string; status: string }> }).claims;
    const inheritedRows = secondClaims.filter((claim) => claim.inheritedFrom);
    expect(inheritedRows.length).toBeGreaterThan(0);
    expect(inheritedRows.some((claim) => claim.status === 'APPROVED')).toBe(true);
  });

  it('企业不存在 → 404 中文错误，不进模型步骤', async () => {
    const fixture = createWorkflowFixture();
    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: randomUUID() });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('企业不存在');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('无已解析资料 → SOURCE_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture();
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '无资料制造有限公司',
      displayName: '无资料',
      countryCode: 'CN',
    } as never);
    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('请先上传并解析企业资料');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('简短的手填产品行可作为原文，部分匹配的其他产品仍缺少依据', async () => {
    class ShortProductGateway extends FakeModelGateway {
      override async generateEnterpriseProfile(input: Parameters<FakeModelGateway['generateEnterpriseProfile']>[0]) {
        const result = await super.generateEnterpriseProfile(input);
        const sourceId = input.sources[0]!.id as string;
        return {
          ...result,
          claims: ['工业泵', '泵'].map((product) => ({
            category: 'CORE_PRODUCT',
            product,
            claimText: `产品为${product}`,
            confidence: 0.99,
            sensitive: false,
            evidenceSourceId: sourceId,
            evidenceExcerpt: product,
          })),
        };
      }
    }
    const fixture = createWorkflowFixture({}, new ShortProductGateway());
    const company = await fixture.repository.createCompany(fixture.principal, { legalName: '产品验收企业', displayName: '产品验收' });
    await seedParsedSource(fixture, company.id, '企业名称：产品验收企业\n主营产品：工业泵');
    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect(run.output).toMatchObject({
      claims: [{ product: '工业泵', evidenceExcerpt: '主营产品：工业泵', evidenceOrdinal: 0 }, { product: '泵' }],
    });
    const [_, short] = (run.output as { claims: Array<Record<string, unknown>> }).claims;
    expect(short).not.toHaveProperty('evidenceExcerpt');
  });

  it('chunks 排除：case-index/客户研究/项目与报价 三类私有资料文本块不进画像模型输入（新系统修正项）', async () => {
    // 捕获网关拿到的 sourceText：只有排除后 source 的 chunks 可进入。
    let capturedSourceText: string | null = null;
    let capturedSourceIds: string[] = [];
    class CapturingGateway extends FakeModelGateway {
      override async generateEnterpriseProfile(input: Parameters<FakeModelGateway['generateEnterpriseProfile']>[0]) {
        capturedSourceText = (input as unknown as { sourceText: string }).sourceText;
        capturedSourceIds = (input.sources ?? []).map((source) => source.id as string);
        return super.generateEnterpriseProfile(input);
      }
    }
    const fixture = createWorkflowFixture({}, new CapturingGateway());
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '私有资料制造有限公司',
      displayName: '私有资料',
      countryCode: 'CN',
    } as never);
    const eligible = await seedParsedSource(fixture, company.id, '主营玻璃绝缘子公开产品资料');
    // 三类私有资料：即使带有 chunks（文本块），也不得进入画像模型输入。
    for (const [index, kind] of ['case-index', '客户研究', '项目与报价'].entries()) {
      await fixture.repository.createSource(
        fixture.principal,
        {
          companyId: company.id,
          kind,
          title: `私有资料${index}`,
          mimeType: 'application/pdf',
          sha256: `private-${index}-${randomUUID()}`.padEnd(64, 'p').slice(0, 64),
          extractedText: `PRIVATE_CONTENT_${index} 私有报价成本与客户机密`,
        } as never,
        [`PRIVATE_CONTENT_${index} 私有报价成本与客户机密`],
      );
    }

    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect(capturedSourceText).toBeTruthy();
    // 公开资料内容保留；三类私有内容全部排除（修复前 chunks 全量拼接，私有内容进模型）。
    expect(capturedSourceText!).toContain('主营玻璃绝缘子公开产品资料');
    expect(capturedSourceText!).not.toContain('PRIVATE_CONTENT');
    expect(capturedSourceIds).toEqual([eligible.id]);
  });
});

describe('market_research 工作流', () => {
  it('快乐路径：市场分析 v1 + 证据落库 + 审计（原始 FakeModelGateway 可跑通）', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);

    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'check-approved-claims', 'call-model', 'validate-persist']);

    const output = run.output as {
      analysis: { id: string; version: number; profileVersionId: string; modelProvider: string };
      evidence: Array<{ claim: string; sourceUrl: string }>;
    };
    expect(output.analysis.version).toBe(1);
    expect(output.analysis.modelProvider).toBe('firefly');
    expect(output.evidence.length).toBe(1);
    expect(output.evidence[0]!.sourceUrl).toContain('https://');

    const latest = await fixture.repository.getLatestMarketAnalysis(fixture.principal, company.id);
    expect(latest?.id).toBe(output.analysis.id);
    const evidence = await fixture.repository.listMarketEvidence(fixture.principal, output.analysis.id);
    expect(evidence.length).toBe(1);

    const audit = await auditAction(fixture, 'WORKFLOW_MARKET_RESEARCH');
    expect(audit).toBeTruthy();
    expect(String(audit?.requestId)).toContain(':validate-persist:');
  });

  it('证据范围语义：无国家标记的报告级证据在受限 scope 下保留（修复前被误过滤为空）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    // fake 证据无 countryCode —— 属报告级/全球证据，对齐旧 market.js 语义必须保留，
    // 不得按国家白名单过滤（冒烟回归：受限 scope 下 evidence=[] 即本 bug）。
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id, scope: { countries: ['ES'] } });
    expect(run.status).toBe('completed');
    const output = run.output as { analysis: { scope: Record<string, unknown> }; evidence: unknown[] };
    expect(output.analysis.scope).toMatchObject({ countries: ['ES'], factFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(output.evidence.length).toBe(1);
  });

  it('市场研究将对话传入的国家名称和代码收敛为同一个范围，冲突时不扩大研究范围', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'market_research', {
      companyId: company.id,
      scope: {
        countries: ['Brazil', '巴西'],
        countryCodes: ['br'],
      },
    });
    expect(run.status).toBe('completed');
    expect(run.output).toMatchObject({ analysis: { scope: { countries: ['BR'] } } });
    const aliasOnly = await runWorkflow(fixture, 'market_research', { companyId: company.id, scope: { countryCodes: ['BR'] } });
    expect(aliasOnly.output).toMatchObject({ analysis: { scope: { countries: ['BR'] } } });
    const conflict = await runWorkflow(fixture, 'market_research', {
      companyId: company.id,
      scope: {
        countries: ['巴西'],
        countryCodes: ['ES'],
      },
    });
    expect(conflict.status).toBe('failed');
    expect(conflict.error).toContain('同一次研究指定了不同的国家范围');
  });

  it('证据范围语义：带国家标记的证据按 scope 过滤——超范围剔除、范围内与无标记保留', async () => {
    class CountryEvidenceGateway extends FakeModelGateway {
      override async generateMarketAnalysis(input: Parameters<FakeModelGateway['generateMarketAnalysis']>[0]) {
        const result = await super.generateMarketAnalysis(input);
        return {
          ...result,
          evidence: [
            {
              evidenceType: 'MARKET_SIGNAL',
              claim: '西班牙电网升级招标信号',
              sourceUrl: 'https://example.invalid/es-signal',
              sourceTitle: 'ES 信号',
              publishedAt: null,
              sourceTier: 'PRIMARY',
              confidence: 0.8,
              countryCode: 'ES',
            },
            {
              evidenceType: 'MARKET_SIGNAL',
              claim: '美国电网招标信号（超范围）',
              sourceUrl: 'https://example.invalid/us-signal',
              sourceTitle: 'US 信号',
              publishedAt: null,
              sourceTier: 'PRIMARY',
              confidence: 0.8,
              countryCode: 'US',
            },
            {
              evidenceType: 'MARKET_SIGNAL',
              claim: '全球绝缘子需求总览（报告级，无国家标记）',
              sourceUrl: 'https://example.invalid/global-overview',
              sourceTitle: '全球总览',
              publishedAt: null,
              sourceTier: 'SECONDARY',
              confidence: 0.6,
            },
          ],
        } as never;
      }
    }
    const fixture = createWorkflowFixture({}, new CountryEvidenceGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id, scope: { countries: ['ES', 'BR'] } });
    expect(run.status).toBe('completed');
    const output = run.output as { evidence: Array<{ claim: string }> };
    const claims = output.evidence.map((item) => item.claim);
    expect(claims).toContain('西班牙电网升级招标信号');
    expect(claims).toContain('全球绝缘子需求总览（报告级，无国家标记）');
    expect(claims).not.toContain('美国电网招标信号（超范围）');
    expect(output.evidence.length).toBe(2);
  });

  it('archive 拒绝：非安玻租户 sourceMode=archive 未显式 provider → SOURCE_NOT_AVAILABLE 中文错误（修复前静默降级为模拟报告）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id, scope: { sourceMode: 'archive' } });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('该数据源尚未开放此类市场研究');
    // 许可判断在 load-context 内、模型调用之前：失败不产生任何下游副作用。
    expect(run.completedSteps).not.toContain('call-model');
    expect(await fixture.repository.getLatestMarketAnalysis(fixture.principal, company.id)).toBeNull();
  });

  it('archive 拒绝：非安玻租户显式 provider=workspace 同样拦截（原有语义不回退）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'market_research', {
      companyId: company.id,
      scope: { sourceMode: 'archive', providerId: 'workspace' },
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('该数据源尚未开放此类市场研究');
  });

  it('archive 正向：安玻空间 sourceMode=archive 走归档分支，标注 archived-public 溯源', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    // 安玻空间判定：公开演练租户 + 企业法定名「四川安玻电力科技有限公司」。
    fixture.principal.tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '四川安玻电力科技有限公司',
      displayName: '安玻',
      countryCode: 'CN',
    } as never);
    const created = await fixture.repository.createProfile(fixture.principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: {},
      claims: [{ category: 'core_product', claimText: '主营玻璃绝缘子', confidence: 0.9, sensitive: false }],
    } as never);
    await fixture.repository.decideClaim(fixture.principal, created.claims[0]!.id, 'APPROVED');

    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id, scope: { sourceMode: 'archive' } });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toContain('archive-data');
    expect(run.completedSteps).not.toContain('call-model');
    const output = run.output as { analysis: { modelProvider: string; modelMode: string; scope: Record<string, unknown> } };
    expect(output.analysis.modelProvider).toBe('archive');
    expect(output.analysis.modelMode).toBe('archived-public');
    expect(output.analysis.scope['providerId']).toBe('workspace');
  });

  it('live 正向：非安玻租户显式 live 研究不受影响（许可判断不误伤）', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id, scope: { sourceMode: 'live' } });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toContain('call-model');
  });

  it('联网缺少出处时，可用已指定税号切换至官方统计并保留来源', async () => {
    const pendingSource = 'https://source.example/requirements';
    class NoPublicCitations extends FakeModelGateway {
      override async generateMarketAnalysis(input: Parameters<FakeModelGateway['generateMarketAnalysis']>[0]) {
        const result = await super.generateMarketAnalysis(input);
        return {
          ...result,
          analysis: { ...result.analysis, priorityCountries: [], sourceStatus: 'TO_CONFIRM' },
          evidence: [
            {
              countryCode: 'BR',
              evidenceType: 'MARKET_ENTRY',
              claim: '相关资格条款待核对',
              sourceTitle: '采购入口',
              sourceUrl: pendingSource,
              publishedAt: null,
              sourceTier: 'SECONDARY',
              confidence: 0.49,
            },
          ],
        };
      }
    }
    const source = 'https://comtradeapi.un.org/public/v1/preview/C/A/HS';
    const fixture = createWorkflowFixture(
      {
        tradeIntelligence: {
          async officialMarket(scope) {
            expect(scope).toMatchObject({ hsCode: '854610', countries: ['BR'] });
            return {
              analysis: {
                tradeIntelligence: {
                  hsCode: '854610',
                  year: 2025,
                  checkedAt: new Date().toISOString(),
                  fallback: false,
                  reporters: 1,
                  sources: [],
                },
                priorityCountries: [{ countryCode: 'BR', amount: 200 }],
                executiveSummary: '年度进口统计',
                buyerSegments: [],
                acquisitionPlan: [],
                limitations: [],
              },
              evidence: [
                {
                  countryCode: 'BR',
                  evidenceType: 'OFFICIAL_STATISTICS',
                  claim: '年度进口统计',
                  sourceTitle: 'UN Comtrade',
                  sourceUrl: source,
                  publishedAt: null,
                  sourceTier: 'PRIMARY',
                  confidence: 1,
                },
              ],
            };
          },
        },
      },
      new NoPublicCitations(),
    );
    const { company } = await seedCompanyWithProfile(fixture);
    const result = await runWorkflow(fixture, 'market_research', {
      companyId: company.id,
      scope: {
        sourceMode: 'live',
        product: '钢化玻璃绝缘子',
        hsCode: '854610',
        countries: ['BR'],
      },
    });
    expect(result.status).toBe('completed');
    expect(result.output).toMatchObject({
      analysis: { modelMode: 'official-statistics', scope: { sourceMode: 'official', fallbackFrom: 'live' } },
      evidence: [
        { sourceUrl: pendingSource, countryCode: 'BR' },
        { sourceUrl: source, countryCode: 'BR' },
      ],
    });
  });

  it('未手动传 HS 税号时，自动从基础价目表带入 6 位 HS 并在联网受限时无缝兜底至联合国官方统计（可选中目标国）', async () => {
    class EmptyLiveSearch extends FakeModelGateway {
      override async generateMarketAnalysis(input: Parameters<FakeModelGateway['generateMarketAnalysis']>[0]) {
        const result = await super.generateMarketAnalysis(input);
        return {
          ...result,
          analysis: { ...result.analysis, priorityCountries: [], sourceStatus: 'TO_CONFIRM' },
          evidence: [],
        };
      }
    }
    const officialUrl = 'https://comtradeapi.un.org/public/v1/preview/C/A/HS';
    const fixture = createWorkflowFixture(
      {
        tradeIntelligence: {
          async officialMarket(scope) {
            expect(scope).toMatchObject({ hsCode: '854610', countries: ['VN', 'MY'] });
            return {
              analysis: {
                tradeIntelligence: {
                  hsCode: '854610',
                  year: 2024,
                  checkedAt: new Date().toISOString(),
                  fallback: false,
                  reporters: 2,
                  sources: [],
                },
                priorityCountries: [
                  { countryCode: 'VN', amount: 18500000, score: 84 },
                  { countryCode: 'MY', amount: 12300000, score: 78 },
                ],
                executiveSummary: 'UN Comtrade 年度进口统计',
                buyerSegments: [],
                acquisitionPlan: [],
                limitations: [],
              },
              evidence: [
                {
                  countryCode: 'VN',
                  evidenceType: 'OFFICIAL_STATISTICS',
                  claim: '越南 2024 年 HS 854610 进口额 1850 万美元',
                  sourceTitle: 'UN Comtrade',
                  sourceUrl: officialUrl,
                  publishedAt: null,
                  sourceTier: 'PRIMARY',
                  confidence: 1,
                },
                {
                  countryCode: 'MY',
                  evidenceType: 'OFFICIAL_STATISTICS',
                  claim: '马来西亚 2024 年 HS 854610 进口额 1230 万美元',
                  sourceTitle: 'UN Comtrade',
                  sourceUrl: officialUrl,
                  publishedAt: null,
                  sourceTier: 'PRIMARY',
                  confidence: 1,
                },
              ],
            };
          },
        },
      },
      new EmptyLiveSearch(),
    );
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '价目表税号联动测试有限公司',
      displayName: '税号联动测试',
      countryCode: 'CN',
    });
    const src = await seedParsedSource(fixture, company.id, '主营钢化玻璃绝缘子，用于110kV-500kV高压输电线路。');
    const createdProfile = await fixture.repository.createProfile(fixture.principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: { companySummary: { zh: '高压绝缘子制造商' } },
      claims: [
        {
          category: 'CORE_PRODUCT',
          product: '钢化玻璃绝缘子',
          claimText: '主营钢化玻璃绝缘子',
          confidence: 0.96,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '主营钢化玻璃绝缘子',
        },
        {
          category: 'APPLICATION',
          product: null,
          claimText: '用于110kV-500kV高压输电线路',
          confidence: 0.94,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '用于110kV-500kV高压输电线路',
        },
      ],
    } as never);
    for (const c of createdProfile.claims) await fixture.repository.decideClaim(fixture.principal, c.id, 'APPROVED');
    // 在基础价目表保存 8 位 HS 编码（85461000），验证自动归一为 6 位 854610
    await fixture.repository.updateWorkspaceRecord(fixture.principal, company.id, 'PRICE_CATALOG', 'items', {
      items: [
        {
          id: 'cat-1',
          productName: '钢化玻璃绝缘子',
          hsCode: '85461000',
          currency: 'USD',
          unit: 'pcs',
          exwUnitPrice: '12',
          defaultMarginPct: '20',
          moq: 500,
          leadTime: '25 days',
          paymentTerms: '30% T/T',
          unitsPerPackage: 10,
          packageGrossKg: '22',
          packageNetKg: '20',
          packageCbm: '0.05',
          loadingPort: 'Shanghai',
          attachmentSourceIds: [],
        },
      ],
    });

    const result = await runWorkflow(fixture, 'market_research', {
      companyId: company.id,
      scope: { sourceMode: 'live', product: '钢化玻璃绝缘子', countries: ['VN', 'MY'] },
    });
    expect(result.status).toBe('completed');
    const report = (result.output as { analysis: import('../src/db/types.js').MarketAnalysis }).analysis;
    expect(report.modelMode).toBe('official-statistics');
    expect(report.scope['hsCode']).toBe('854610');

    // 验证产出报告可直接选定越南与马来西亚，不再被 MARKET_SOURCE_REQUIRED 阻塞
    const saved = await saveMarketSelection(fixture.repository, fixture.principal, company.id, report, {
      countryCodes: ['VN', 'MY'],
      state: 'ACTIVE',
    });
    expect(saved.countryCodes).toEqual(['VN', 'MY']);
  });

  it('重复研究生成新版本（v1→v2）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    await runWorkflow(fixture, 'market_research', { companyId: company.id });
    const second = await runWorkflow(fixture, 'market_research', { companyId: company.id });
    expect((second.output as { analysis: { version: number } }).analysis.version).toBe(2);
  });

  it('无画像 → PROFILE_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture();
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '无画像制造有限公司',
      displayName: '无画像',
      countryCode: 'CN',
    } as never);
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('请先生成企业画像，再进行全球市场研究');
  });

  it('批次 C 分层确认：DRAFT 状态但有可识别产品——市场预研可直接生成（无需逐条审批）', async () => {
    // 方案 5.1：理解及市场预研只需「有可识别的产品、服务或供货能力」——
    // 强制逐条批准才能预研系首次使用负担的结构性根源，分层确认后 DRAFT 事实即可支撑内部研究。
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture, { approveClaims: false });
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toContain('call-model');
  });

  it('批次 C 端到端：薄目录（有产品无用途）→预研直接生成且诚实标注 EXPLORATORY——目录输入能给出方向', async () => {
    // 方案批次 C 完成标志「目录输入能给出方向，无需逐条审批即可预研」的端到端实证：
    // 薄目录企业（只有型号列表）——DRAFT 产品事实即可预研，报告产出方向但诚实标注
    // EXPLORATORY（探索性）+缺失清单，不冒充 READY。
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { repository, principal } = fixture;
    const company = await repository.createCompany(principal, {
      legalName: '薄目录测试制造有限公司',
      displayName: '薄目录测试',
      countryCode: 'CN',
    });
    await repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: { companySummary: { zh: '薄目录画像' } },
      claims: [
        { category: 'core_product', claimText: '主营产品为 SY-200 型电动装载机', confidence: 0.9, sensitive: false, product: 'SY-200' },
      ],
    } as never);
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id });
    expect(run.status).toBe('completed');
    // 报告落库且诚实标注探索性——方向给出但缺失明示
    const analyses = await repository.listMarketAnalyses(principal, company.id);
    expect(analyses.length).toBeGreaterThan(0);
    const readiness = (analyses[0]!.scope as { informationReadiness?: { state: string; missing: string[] } }).informationReadiness;
    expect(readiness?.state).toBe('EXPLORATORY');
    expect(readiness?.missing).toContain('已确认的应用场景');
  });

  it('批次 C 分层确认：完全无可识别产品或供货能力——仍拒绝并指引补充资料', async () => {
    // 闸口未消失而是分层：连一条产品/能力事实都没有时，预研无意义——诚实拒绝。
    const fixture = createWorkflowFixture();
    const { repository, principal } = fixture;
    const company = await repository.createCompany(principal, {
      legalName: '空壳测试有限公司',
      displayName: '空壳测试',
      countryCode: 'CN',
    });
    await repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: { companySummary: { zh: '空画像' } },
      claims: [],
    } as never);
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id });
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/可识别|产品|供货能力/);
    expect(run.completedSteps).not.toContain('call-model');
  });
});

describe('buyer_discovery 工作流', () => {
  async function seedMarket(fixture: WorkflowFixture, companyId: string, country = 'ES') {
    return seedScopedMarket(fixture, companyId, [country], country);
  }

  it('快乐路径：获客 job + 线索落库 + 审计（原始 FakeModelGateway 可跑通）', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    await seedMarket(fixture, company.id);

    const run = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id, targetCount: 2 });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'call-model', 'validate-persist']);

    const output = run.output as {
      job: { id: string; mode: string; targetCount: number; resultCount: number; status: string; marketAnalysisId: string };
      leads: Array<{ id: string; dedupeKey: string; countryCode: string }>;
    };
    expect(output.job.mode).toBe('ICP');
    expect(output.job.targetCount).toBe(2);
    expect(output.job.resultCount).toBe(1);
    expect(output.job.status).toBe('COMPLETED');
    expect(output.leads.length).toBe(1);
    expect(output.leads.every((lead) => lead.dedupeKey.length > 0)).toBe(true);

    const leads = await fixture.repository.listDiscoveryLeads(fixture.principal, output.job.id);
    expect(leads.length).toBe(1);
    // fake 线索证据随线索落库
    const evidence = await fixture.repository.getLeadEvidence(fixture.principal, leads[0]!.id);
    expect(evidence.length).toBeGreaterThan(0);

    const audit = await auditAction(fixture, 'WORKFLOW_BUYER_DISCOVERY');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(output.job.id);
  });

  it('targetCount=1 时只产出 1 条线索', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    await seedMarket(fixture, company.id);
    const run = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id, targetCount: 1 });
    expect(run.status).toBe('completed');
    expect((run.output as { leads: unknown[] }).leads.length).toBe(1);
  });

  it('无画像 → PROFILE_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture();
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '无画像制造有限公司',
      displayName: '无画像',
      countryCode: 'CN',
    } as never);
    const run = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('请先生成企业画像，再执行精准获客');
  });

  it('有画像无市场选择 → TARGET_MARKET_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('请先在市场报告中选定产品和国家');
    expect(run.completedSteps).not.toContain('call-model');
  });

  /** 市场报告范围限定 ES/BR 的种子变体。 */
  async function seedScopedMarket(fixture: WorkflowFixture, companyId: string, countries: string[], selected?: string) {
    const profile = await fixture.repository.getLatestProfile(fixture.principal, companyId);
    const report = await fixture.repository.createMarketAnalysis(fixture.principal, {
      companyId,
      profileVersionId: profile!.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
      scope: { countries, product: '玻璃绝缘子' },
      analysis: {},
      evidence: [],
    });
    const selection = selected
      ? await saveMarketSelection(fixture.repository, fixture.principal, companyId, report.analysis, {
          countryCodes: [selected],
          state: 'ACTIVE',
        })
      : undefined;
    return { ...report, target: selection?.records[0] };
  }

  it('国家范围守卫：criteria.countries 超报告范围 → COUNTRY_OUTSIDE_REPORT 中文拦截（工具契约路径）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const { target } = await seedScopedMarket(fixture, company.id, ['ES', 'BR'], 'ES');
    // 工具契约（tools/index.ts discovery_start）把国家放在 criteria.countries ——
    // 修复前守卫只读顶层 input.countries，本路径完全绕过拦截。
    const run = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      targetCount: 2,
      targetMarketId: target!.id,
      criteria: { countries: ['US'] },
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('所选国家超出研究版本或已选目标的范围');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('国家范围守卫：顶层 countries 超范围同样拦截（原路径不回退）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const { target } = await seedScopedMarket(fixture, company.id, ['ES', 'BR'], 'ES');
    const run = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      targetCount: 2,
      targetMarketId: target!.id,
      countries: ['US'],
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('所选国家超出研究版本或已选目标的范围');
  });

  it('国家范围守卫：criteria.countries 在报告范围内正常完成', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const { target } = await seedScopedMarket(fixture, company.id, ['ES', 'BR'], 'ES');
    const run = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      targetCount: 3,
      targetMarketId: target!.id,
      criteria: { countries: ['ES'] },
    });
    expect(run.status).toBe('completed');
    const output = run.output as { job: { criteria: Record<string, unknown> }; leads: Array<{ countryCode: string }> };
    // criteria 合并保留请求国家；产出线索不超出报告范围（fake 的 PT 线索被过滤）。
    expect(output.job.criteria['countries']).toEqual(['ES']);
    expect(output.leads.length).toBeGreaterThan(0);
    expect(output.leads.every((lead) => lead.countryCode === 'ES')).toBe(true);
  });

  it('archive 拒绝：非安玻租户 sourceMode=archive 未显式 provider → SOURCE_NOT_AVAILABLE', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    await seedMarket(fixture, company.id);
    const run = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id, targetCount: 2, sourceMode: 'archive' });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('该数据源尚未开放企业检索');
    // 数据源拒绝须发生在任何产出与持久化之前——失败点位置保护（配额步骤退役后的诚实继任断言）
    expect(run.completedSteps).not.toContain('archive-persist');
    expect(run.completedSteps).not.toContain('call-model');
    expect(run.completedSteps).not.toContain('validate-persist');
  });

  it('archive 正向：安玻空间默认走归档证据分支，标注 archived-public 且不调实时模型', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    fixture.principal.tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '四川安玻电力科技有限公司',
      displayName: '安玻',
      countryCode: 'CN',
    } as never);
    const created = await fixture.repository.createProfile(fixture.principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: {},
      claims: [{ category: 'core_product', claimText: '主营玻璃绝缘子', confidence: 0.9, sensitive: false }],
    } as never);
    await fixture.repository.decideClaim(fixture.principal, created.claims[0]!.id, 'APPROVED');
    await seedMarket(fixture, company.id, 'ZA');

    const run = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id, targetCount: 2 });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toContain('archive-persist');
    // 归档证据分支不调实时模型——archived-public 语义的核心承诺
    expect(run.completedSteps).not.toContain('call-model');
    const output = run.output as { job: { modelMode: string; resultCount: number } };
    expect(output.job.modelMode).toBe('archived-public');
    expect(output.job.resultCount).toBeGreaterThan(0);
  });

  it('reportId/analysisId 指定历史研究版本时不再回退 latest，targetMarketId 需匹配 ACTIVE 目标', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const first = await seedScopedMarket(fixture, company.id, ['ES'], 'ES');
    const second = await seedScopedMarket(fixture, company.id, ['BR']);
    expect(second.analysis.version).toBe(2);

    const run = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      reportId: first.analysis.id,
      targetCount: 2,
      criteria: { countries: ['ES'] },
    });
    expect(run.status).toBe('completed');
    expect((run.output as { job: { marketAnalysisId: string } }).job.marketAnalysisId).toBe(first.analysis.id);

    const target = first.target!;
    const targeted = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      analysisId: first.analysis.id,
      targetMarketId: target.id,
      targetCount: 1,
      countries: ['ES'],
    });
    expect(targeted.status).toBe('completed');
    expect((targeted.output as { job: { criteria: Record<string, unknown> } }).job.criteria['targetMarketId']).toBe(target.id);

    await fixture.repository.updateWorkspaceRecord(fixture.principal, company.id, 'TARGET_MARKET', target.recordKey, {
      state: 'PAUSED',
    } as never);
    const paused = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      analysisId: first.analysis.id,
      targetMarketId: target.id,
      targetCount: 1,
      countries: ['ES'],
    });
    expect(paused.status).toBe('failed');
    expect(paused.error).toContain('目标市场或研究版本已变更');
  });
});

describe('outreach_generate 工作流', () => {
  it('快乐路径：EMAIL 草稿落库，引用已批准事实，中文主稿 + 本地化稿齐全', async () => {
    const fixture = createWorkflowFixture();
    const { company, claims, customer, channel } = await seedOutreachReadyCustomer(fixture);

    const run = await runWorkflow(fixture, 'outreach_generate', {
      companyId: company.id,
      customerId: customer.id,
      channelId: channel.id,
      targetLanguage: 'English',
    });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'call-model', 'validate-persist']);

    const output = run.output as {
      draft: {
        id: string;
        channelType: string;
        targetLanguage: string;
        subject: string | null;
        chineseText: string;
        localizedText: string;
        status: string;
        version: number;
        rationale: string[];
        warnings: string[];
        modelProvider: string;
      };
    };
    expect(output.draft.status).toBe('DRAFT');
    expect(output.draft.version).toBe(1);
    expect(output.draft.channelType).toBe('EMAIL');
    expect(output.draft.targetLanguage).toBe('English');
    expect(output.draft.subject).toBeTruthy();
    // fake 引用第一条已批准事实主张（seedCompanyWithProfile 的第一条）。
    expect(output.draft.chineseText).toContain(claims[0]!.claimText);
    expect(output.draft.localizedText).toContain('[英文模拟同步稿]');
    expect(output.draft.rationale.length).toBe(3);
    expect(output.draft.warnings.length).toBeGreaterThan(0);
    expect(output.draft.modelProvider).toBe('firefly');

    const drafts = await fixture.repository.listOutreachDrafts(fixture.principal, customer.id);
    expect(drafts.length).toBe(1);
    expect(drafts[0]!.id).toBe(output.draft.id);

    const audit = await auditAction(fixture, 'WORKFLOW_OUTREACH_GENERATE');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(output.draft.id);
  });

  it('缺省语言按客户国家推断：西班牙客户 → 西班牙语本地化稿', async () => {
    const fixture = createWorkflowFixture();
    const { company, customer, channel } = await seedOutreachReadyCustomer(fixture, { countryCode: 'ES' });
    const run = await runWorkflow(fixture, 'outreach_generate', { companyId: company.id, customerId: customer.id, channelId: channel.id });
    expect(run.status).toBe('completed');
    const output = run.output as { draft: { targetLanguage: string; localizedText: string } };
    expect(output.draft.targetLanguage).toBe('Spanish');
    expect(output.draft.localizedText).toContain('[西班牙语模拟同步稿]');
  });

  it('客户不存在 → CUSTOMER_NOT_FOUND（原始 FakeModelGateway，守卫先于模型）', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'outreach_generate', {
      companyId: company.id,
      customerId: randomUUID(),
      channelId: randomUUID(),
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('客户不存在');
  });

  it('渠道不存在 → CHANNEL_NOT_FOUND', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedOutreachReadyCustomer(fixture);
    const run = await runWorkflow(fixture, 'outreach_generate', {
      companyId: company.id,
      customerId: customer.id,
      channelId: randomUUID(),
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('联系渠道不存在');
  });

  it('无画像 → PROFILE_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer, channel } = await seedOutreachReadyCustomer(fixture);
    // 白盒移除画像行，模拟「有客户有渠道但画像缺失」。
    for (const [id] of fixture.repository.profiles) fixture.repository.profiles.delete(id);
    const run = await runWorkflow(fixture, 'outreach_generate', { companyId: company.id, customerId: customer.id, channelId: channel.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('请先生成企业画像，再生成触达草稿');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('无已批准事实主张 → APPROVED_CLAIM_REQUIRED，不进模型步骤', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const seeded = await seedCompanyWithProfile(fixture, { approveClaims: false });
    const collected = await seedCollectedCustomer(fixture, seeded.company.id);
    const customer = (await verifyFixture(fixture.repository, fixture.principal, collected.id)) ?? collected;
    const channel = await seedEmailChannel(fixture, seeded.company.id, customer);
    const run = await runWorkflow(fixture, 'outreach_generate', {
      companyId: seeded.company.id,
      customerId: customer.id,
      channelId: channel.id,
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('至少需要一条已批准企业事实才能生成触达内容');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('已排除客户 → CUSTOMER_DISQUALIFIED 中文错误', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer, channel } = await seedCustomerJourney(fixture);
    await fixture.repository.updateCustomer(fixture.principal, customer.id, { status: 'DISQUALIFIED' });
    const run = await runWorkflow(fixture, 'outreach_generate', { companyId: company.id, customerId: customer.id, channelId: channel.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('该客户已被排除，不能生成触达草稿');
  });
});

describe('conversation_reply 工作流', () => {
  it('快乐路径：回复草稿落库，communicationSummary/缺失信息/下一步齐备', async () => {
    const fixture = createWorkflowFixture();
    const { company, customer, channel, conversation } = await seedCustomerJourney(fixture);

    const run = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: conversation.id });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'call-model', 'validate-persist']);

    const output = run.output as {
      draft: {
        id: string;
        customerId: string;
        channelId: string;
        channelType: string;
        communicationSummary: string;
        missingInformation: string[];
        recommendedNextAction: string;
        chineseText: string;
        localizedText: string;
        status: string;
        modelProvider: string;
      };
    };
    expect(output.draft.status).toBe('DRAFT');
    expect(output.draft.customerId).toBe(customer.id);
    // 未指定渠道时回落到最近入站消息的渠道。
    expect(output.draft.channelId).toBe(channel.id);
    expect(output.draft.channelType).toBe('EMAIL');
    expect(output.draft.communicationSummary.length).toBeGreaterThan(0);
    expect(output.draft.communicationSummary).toContain('客户');
    expect(output.draft.missingInformation.length).toBeGreaterThan(0);
    expect(output.draft.recommendedNextAction.length).toBeGreaterThan(0);
    expect(output.draft.chineseText.length).toBeGreaterThan(0);
    expect(output.draft.localizedText.length).toBeGreaterThan(0);

    const drafts = await fixture.repository.listReplyDrafts(fixture.principal, conversation.id);
    expect(drafts.length).toBe(1);

    const audit = await auditAction(fixture, 'WORKFLOW_CONVERSATION_REPLY');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(output.draft.id);
  });

  it('拟稿期间收到新消息 → NEW_MESSAGE 中文冲突，不落库草稿', async () => {
    // 竞态注入：定制网关在模型调用期间向同一会话写入新入站消息，
    // validate-persist 重读消息列表时最后一条已变化，必须拒绝落库。
    const seeding = createWorkflowFixture();
    const { company, customer, channel, conversation } = await seedCustomerJourney(seeding);

    class RacingGateway extends FakeModelGateway {
      override async generateConversationReply(input: ConversationReplyInput) {
        await seeding.repository.createConversationMessage(seeding.principal, {
          companyId: company.id,
          conversationId: conversation.id,
          customerId: customer.id,
          channelId: channel.id,
          channelType: 'EMAIL',
          direction: 'INBOUND',
          origin: 'MANUAL_IMPORT',
          originalText: 'One more question about quantity.',
          chineseText: '再问一下数量。',
          externalReference: null,
          occurredAt: new Date(Date.now() + 3_600_000).toISOString(),
        } as never);
        return super.generateConversationReply(input);
      }
    }
    // 关键：工作流定义在注册时捕获 repository 闭包，必须在同一 repository 上重建装配。
    const fixture = rebuildFixtureWithGateway(seeding, new RacingGateway());

    const run = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: conversation.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('拟稿期间收到新消息');
    const drafts = await seeding.repository.listReplyDrafts(seeding.principal, conversation.id);
    expect(drafts.length).toBe(0);
  });

  it('会话不存在 → CONVERSATION_NOT_FOUND', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: randomUUID() });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('会话不存在');
  });

  it('会话无任何消息 → MESSAGE_REQUIRED 中文错误，不进模型步骤', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const customer = await seedCollectedCustomer(fixture, company.id);
    await verifyFixture(fixture.repository, fixture.principal, customer.id);
    const channel = await seedEmailChannel(fixture, company.id, customer);
    const { conversation } = await seedConversationWithMessages(fixture, company.id, customer, channel, []);
    const run = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: conversation.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('当前会话还没有往来消息，不能生成回复草稿');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('会话仅有外发消息时仍可生成回复草稿（旧系统语义：只要求存在真实消息，不要求入站）', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const customer = await seedCollectedCustomer(fixture, company.id);
    await verifyFixture(fixture.repository, fixture.principal, customer.id);
    const channel = await seedEmailChannel(fixture, company.id, customer);
    const { conversation } = await seedConversationWithMessages(fixture, company.id, customer, channel, [
      { direction: 'OUTBOUND', originalText: 'We supply glass insulators.', chineseText: '我们供应玻璃绝缘子。' },
    ]);
    const run = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: conversation.id });
    expect(run.status).toBe('completed');
    const drafts = await fixture.repository.listReplyDrafts(fixture.principal, conversation.id);
    expect(drafts.length).toBe(1);
  });

  it('会话存在但无画像 → PROFILE_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, conversation } = await seedCustomerJourney(fixture);
    // 白盒移除画像行，模拟「会话存在但画像缺失」（守卫顺序：会话 → 客户 → 画像）。
    for (const [id] of fixture.repository.profiles) fixture.repository.profiles.delete(id);
    const run = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: conversation.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('请先生成企业画像，再生成回复草稿');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('purpose 透传锁：履约去信意图逐字抵达模型网关输入', async () => {
    // ad-hoc 履约去信（催款/发货通知）的结构化通道：purpose 是运营意图进入拟稿上下文的唯一载体，
    // 若在传递链上丢失，模型只能凭会话语境即兴——回到「聊天文本代写」的旧断点。
    const seeding = createWorkflowFixture();
    const { company, conversation } = await seedCustomerJourney(seeding);
    let captured: ConversationReplyInput | null = null;
    class CaptureGateway extends FakeModelGateway {
      override async generateConversationReply(input: ConversationReplyInput) {
        captured = input;
        return super.generateConversationReply(input);
      }
    }
    const fixture = rebuildFixtureWithGateway(seeding, new CaptureGateway());
    const purpose = '催收尾款：订单 SO-2026-011 尾款 41510.40 美元，PI 约定发货后 30 天付清，现已逾期';
    const run = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: conversation.id, purpose });
    expect(run.status).toBe('completed');
    expect(captured).not.toBeNull();
    expect(captured!.purpose).toBe(purpose);
  });

  it('purpose 排斥复用锁：带去信目的必出新稿，无目的仍复用待审旧稿', async () => {
    // 复用语义双闸：purpose 代表新意图——若复用旧稿，催款函会被昨日的一般回复顶包；
    // 反之无目的重复调用必须复用，防止草稿堆积。两道闸任一失效都是复核队列事故。
    const fixture = createWorkflowFixture();
    const { company, conversation } = await seedCustomerJourney(fixture);

    const first = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: conversation.id });
    expect(first.status).toBe('completed');
    const firstDraftId = (first.output as { draft: { id: string } }).draft.id;

    // 带去信目的：哪怕 reuseCurrent=true 也不得复用——意图已变。
    const purposeful = await runWorkflow(fixture, 'conversation_reply', {
      companyId: company.id,
      conversationId: conversation.id,
      reuseCurrent: true,
      purpose: '发货通知：首批 1000 件已于今日装船，提单号 HLCU123456',
    });
    expect(purposeful.status).toBe('completed');
    const purposefulOut = purposeful.output as { draft: { id: string }; reused: boolean };
    expect(purposefulOut.draft.id).not.toBe(firstDraftId);
    expect(purposefulOut.reused).toBe(false);

    // 无目的重复调用：复用最新待审稿，不堆积重复草稿。
    const reuse = await runWorkflow(fixture, 'conversation_reply', {
      companyId: company.id,
      conversationId: conversation.id,
      reuseCurrent: true,
    });
    expect(reuse.status).toBe('completed');
    expect((reuse.output as { reused: boolean }).reused).toBe(true);

    const drafts = await fixture.repository.listReplyDrafts(fixture.principal, conversation.id);
    expect(drafts.length).toBe(2);
  });
});

describe('followup_refresh 工作流', () => {
  it('快乐路径：每个有消息的会话生成 OPEN 跟进计划，排期来自确定性回退', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const customerA = await seedCollectedCustomer(fixture, company.id, { legalName: 'Alpha Grid', domain: 'alpha-grid.example' });
    const channelA = await seedEmailChannel(fixture, company.id, customerA);
    await seedConversationWithMessages(fixture, company.id, customerA, channelA, [
      { direction: 'INBOUND', originalText: 'Please send reports.', chineseText: '请发送报告。' },
    ]);
    const customerB = await seedCollectedCustomer(fixture, company.id, { legalName: 'Beta Lines', domain: 'beta-lines.example' });
    const channelB = await seedEmailChannel(fixture, company.id, customerB);
    await seedConversationWithMessages(fixture, company.id, customerB, channelB, [
      { direction: 'OUTBOUND', originalText: 'Introduction.', chineseText: '首次介绍。' },
      { direction: 'INBOUND', originalText: 'We are evaluating.', chineseText: '我们在评估。' },
    ]);

    const run = await runWorkflow(fixture, 'followup_refresh', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'refresh-all']);

    const output = run.output as {
      plans: Array<{
        id: string;
        customerId: string;
        status: string;
        reason: string;
        priority: string;
        dueAt: string;
        communicationSummary: string;
        modelProvider: string;
      }>;
      count: number;
    };
    expect(output.count).toBe(2);
    expect(output.plans.length).toBe(2);
    // fake 输出无 reason/priority/dueAt → 回退 deriveFollowUpSchedule；两会话最后都是入站 → NEEDS_REPLY → REPLY_ACTION/HIGH。
    for (const plan of output.plans) {
      expect(plan.status).toBe('OPEN');
      expect(plan.reason).toBe('REPLY_ACTION');
      expect(plan.priority).toBe('HIGH');
      expect(plan.dueAt).toBeTruthy();
      expect(plan.communicationSummary).toContain('已记录');
      expect(plan.modelProvider).toBe('firefly');
    }

    const stored = await fixture.repository.listFollowUpPlans(fixture.principal, company.id, 'OPEN');
    expect(stored.length).toBe(2);

    const audit = await auditAction(fixture, 'WORKFLOW_FOLLOWUP_REFRESH');
    expect(audit).toBeTruthy();
    expect(String(audit?.requestId)).toContain(':refresh-all:');
  });

  it('幂等/重放：重复刷新不重复堆积 OPEN 计划（旧计划被替换取消）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const customer = await seedCollectedCustomer(fixture, company.id);
    await verifyFixture(fixture.repository, fixture.principal, customer.id);
    const channel = await seedEmailChannel(fixture, company.id, customer);
    await seedConversationWithMessages(fixture, company.id, customer, channel, [
      { direction: 'INBOUND', originalText: 'Please send reports.', chineseText: '请发送报告。' },
    ]);

    const first = await runWorkflow(fixture, 'followup_refresh', { companyId: company.id });
    expect(first.status).toBe('completed');
    const second = await runWorkflow(fixture, 'followup_refresh', { companyId: company.id });
    expect(second.status).toBe('completed');

    const open = await fixture.repository.listFollowUpPlans(fixture.principal, company.id, 'OPEN');
    expect(open.length).toBe(1);
    // 第二轮生成新计划并取消第一轮（replace 语义：总数 = 1 OPEN + 1 CANCELLED）。
    const all = await fixture.repository.listFollowUpPlans(fixture.principal, company.id);
    expect(all.length).toBe(2);
    expect(all.filter((plan) => plan.status === 'CANCELLED').length).toBe(1);
    const firstPlanId = (first.output as { plans: Array<{ id: string }> }).plans[0]!.id;
    const secondPlanId = (second.output as { plans: Array<{ id: string }> }).plans[0]!.id;
    expect(open[0]!.id).toBe(secondPlanId);
    expect(open[0]!.id).not.toBe(firstPlanId);
  });

  it('无会话时正常完成，count=0', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'followup_refresh', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect((run.output as { count: number }).count).toBe(0);
  });

  it('无消息的会话仍生成确定性排期的跟进计划（旧系统语义：refresh 遍历全部会话，不按消息过滤）', async () => {
    const fixture = createWorkflowFixture();
    const { company } = await seedCompanyWithProfile(fixture);
    const customer = await seedCollectedCustomer(fixture, company.id);
    await fixture.repository.ensureConversation(fixture.principal, company.id, customer.id);
    const run = await runWorkflow(fixture, 'followup_refresh', { companyId: company.id });
    expect(run.status).toBe('completed');
    const output = run.output as { plans: Array<{ reason: string; priority: string; dueAt: string }>; count: number };
    expect(output.count).toBe(1);
    // 新会话默认 WAITING_CUSTOMER → deriveFollowUpSchedule 确定性回退 WAITING_TIMEOUT/MEDIUM。
    expect(output.plans[0]!.reason).toBe('WAITING_TIMEOUT');
    expect(output.plans[0]!.priority).toBe('MEDIUM');
    expect(output.plans[0]!.dueAt).toBeTruthy();
  });
});

describe('opportunity_assess 工作流', () => {
  it('快乐路径 create=false：只评估不落库商机', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedCustomerJourney(fixture);

    const run = await runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: customer.id, create: false });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toEqual(['load-context', 'call-model', 'persist-if-create']);

    const output = run.output as { assessment: { eligible: boolean; demandEvidence: string }; opportunity: null };
    expect(output.assessment.eligible).toBe(true);
    expect(output.opportunity).toBeNull();
    const opportunities = await fixture.repository.listOpportunities(fixture.principal, company.id);
    expect(opportunities.length).toBe(0);
  });

  /** 人工确认入参（对齐旧 opportunities.js createBody 必填项）：创建商机必须随人工确认一并提交。 */
  const humanCreateInput = () => ({
    demandConfirmed: true,
    customerWillingNextStep: true,
    customerNextStep: '客户确认项目数量与电压等级并指定技术评估人',
    sellerNextStep: '我方提供型式试验资料索引并完成内部技术适配核验',
    nextStepAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
  });

  it('快乐路径 create=true：商机按契约字段落库 + 模型建议逐条生成类型化任务 + 审计', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedCustomerJourney(fixture);
    const createInput = humanCreateInput();

    const run = await runWorkflow(fixture, 'opportunity_assess', {
      companyId: company.id,
      customerId: customer.id,
      create: true,
      ...createInput,
    });
    expect(run.status).toBe('completed');

    const output = run.output as {
      assessment: { eligible: boolean; suggestedTitle: string };
      opportunity: {
        id: string;
        customerId: string;
        status: string;
        stage: string;
        title: string;
        demandSummary: string;
        nextStepAt: string;
        ownerUserId: string;
        demandConfirmed: boolean;
        customerWillingNextStep: boolean;
        customerNextStep: string;
        sellerNextStep: string;
        modelProvider: string;
      };
      tasks: Array<{ type: string; title: string; dueAt: string; assigneeUserId: string }>;
    };
    expect(output.opportunity).toBeTruthy();
    expect(output.opportunity.customerId).toBe(customer.id);
    expect(output.opportunity.status).toBe('ACTIVE');
    expect(output.opportunity.stage).toBe('NEED_CLARIFICATION');
    // 标题读契约字段 suggestedTitle（fake 输出「客户名 · 技术资料与项目适配」），修复前读不存在的 row.title 回落为默认拼接。
    expect(output.opportunity.title).toBe(output.assessment.suggestedTitle);
    expect(output.opportunity.title).toContain(customer.legalName);
    // 人工必填三件套原样落库，不读模型建议。
    expect(output.opportunity.customerNextStep).toBe(createInput.customerNextStep);
    expect(output.opportunity.sellerNextStep).toBe(createInput.sellerNextStep);
    expect(output.opportunity.nextStepAt).toBe(createInput.nextStepAt);
    // 两布尔为人工确认语义，创建时恒 true（模型契约无此字段）。
    expect(output.opportunity.demandConfirmed).toBe(true);
    expect(output.opportunity.customerWillingNextStep).toBe(true);
    // owner 恢复旧语义：会话负责人（种子会话由 fixture.principal 创建）。
    expect(output.opportunity.ownerUserId).toBe(fixture.principal.userId);

    const opportunities = await fixture.repository.listOpportunities(fixture.principal, company.id);
    expect(opportunities.length).toBe(1);
    // 协同任务按模型建议逐条创建（fake 建议 TECHNICAL_REVIEW + DECISION_CHAIN_ENRICH），
    // 不再是单个硬编码 COMMERCIAL_REVIEW；经办人为操作者，截止时间为人工必填 nextStepAt。
    const tasks = await fixture.repository.listOpportunityTasks(fixture.principal, output.opportunity.id);
    expect(tasks.length).toBe(2);
    expect(tasks.map((task) => task.type).sort()).toEqual(['DECISION_CHAIN_ENRICH', 'TECHNICAL_REVIEW']);
    for (const task of tasks) {
      expect(task.status).toBe('TODO');
      expect(task.title.length).toBeGreaterThan(0);
      expect(task.assigneeUserId).toBe(fixture.principal.userId);
      expect(task.dueAt).toBe(createInput.nextStepAt);
    }
    expect(output.tasks.length).toBe(2);

    const audit = await auditAction(fixture, 'WORKFLOW_OPPORTUNITY_CREATE');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(output.opportunity.id);
  });

  it('create=true 全字段：owner 取会话负责人而非操作者，人工 title/demandSummary 优先', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer, conversation } = await seedCustomerJourney(fixture);
    // 白盒改会话负责人为另一用户：owner 必须取 conversation.ownerUserId（旧语义），
    // 修复前错误地用 input.userId（操作者），此处二者必须可区分。
    const otherOwner = randomUUID();
    const stored = fixture.repository.conversations.get(conversation.id)!;
    fixture.repository.conversations.set(conversation.id, { ...stored, ownerUserId: otherOwner });
    const createInput = {
      ...humanCreateInput(),
      title: '人工指定：220kV 项目绝缘子商机',
      demandSummary: '人工改写：客户需要 220kV 项目型式试验资料与报价窗口',
    };

    const run = await runWorkflow(fixture, 'opportunity_assess', {
      companyId: company.id,
      customerId: customer.id,
      create: true,
      ...createInput,
    });
    expect(run.status).toBe('completed');
    const output = run.output as { opportunity: { title: string; demandSummary: string; ownerUserId: string } };
    expect(output.opportunity.ownerUserId).toBe(otherOwner);
    expect(output.opportunity.ownerUserId).not.toBe(fixture.principal.userId);
    expect(output.opportunity.title).toBe(createInput.title);
    expect(output.opportunity.demandSummary).toBe(createInput.demandSummary);
  });

  it('create=true 缺人工确认入参 → 启动时入参校验拒绝（旧 z.literal(true)/必填语义），不进任何步骤', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedCustomerJourney(fixture);
    // 全部缺失
    await expect(
      runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: customer.id, create: true }),
    ).rejects.toThrow('入参校验失败');
    // demandConfirmed=false（非 literal true）
    await expect(
      runWorkflow(fixture, 'opportunity_assess', {
        companyId: company.id,
        customerId: customer.id,
        create: true,
        demandConfirmed: false,
        customerWillingNextStep: true,
        customerNextStep: '客户确认数量',
        sellerNextStep: '我方提供资料',
        nextStepAt: new Date().toISOString(),
      }),
    ).rejects.toThrow('创建商机前必须由人工确认客户存在真实需求');
    // 缺 nextStepAt
    await expect(
      runWorkflow(fixture, 'opportunity_assess', {
        companyId: company.id,
        customerId: customer.id,
        create: true,
        demandConfirmed: true,
        customerWillingNextStep: true,
        customerNextStep: '客户确认数量',
        sellerNextStep: '我方提供资料',
      }),
    ).rejects.toThrow('创建商机必须填写下一步时间');
    // 校验在启动时拒绝：不产生任何运行记录与计费副作用。
    expect((await fixture.repository.listOpportunities(fixture.principal, company.id)).length).toBe(0);
  });

  it('create=false 纯评估不要求人工确认入参', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedCustomerJourney(fixture);
    const run = await runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: customer.id, create: false });
    expect(run.status).toBe('completed');
  });

  it('create=true 但需求不具体 → OPPORTUNITY_GATE_NOT_MET 中文错误，不落库', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedCustomerJourney(fixture, {
      inboundText: '好的，谢谢你们的介绍。',
      inboundOriginal: 'OK, thanks for the introduction.',
    });
    const run = await runWorkflow(fixture, 'opportunity_assess', {
      companyId: company.id,
      customerId: customer.id,
      create: true,
      ...humanCreateInput(),
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('真实需求或客户下一步意愿尚未达到商机门槛');
    const opportunities = await fixture.repository.listOpportunities(fixture.principal, company.id);
    expect(opportunities.length).toBe(0);
  });

  it('create=false 时资格不足不抛错（纯评估语义），返回 eligible=false', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedCustomerJourney(fixture, {
      inboundText: '好的，谢谢你们的介绍。',
      inboundOriginal: 'OK, thanks for the introduction.',
    });
    const run = await runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: customer.id, create: false });
    expect(run.status).toBe('completed');
    expect((run.output as { assessment: { eligible: boolean } }).assessment.eligible).toBe(false);
  });

  it('客户不存在 → CUSTOMER_NOT_FOUND', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: randomUUID() });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('客户不存在');
  });

  it('无画像 → PROFILE_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedCustomerJourney(fixture);
    // 白盒移除画像行，模拟「有客户有会话但画像缺失」。
    for (const [id] of fixture.repository.profiles) fixture.repository.profiles.delete(id);
    const run = await runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: customer.id });
    expect(run.status).toBe('failed');
    // 守卫文案逐行移植旧 opportunities.js assess。
    expect(run.error).toContain('请先完成企业画像');
    expect(run.completedSteps).not.toContain('call-model');
  });

  it('无会话 → CONVERSATION_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const customer = await seedCollectedCustomer(fixture, company.id);
    const run = await runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: customer.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('商机必须来自真实客户会话');
  });

  it('会话无入站证据 → INBOUND_EVIDENCE_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const customer = await seedCollectedCustomer(fixture, company.id);
    await verifyFixture(fixture.repository, fixture.principal, customer.id);
    const channel = await seedEmailChannel(fixture, company.id, customer);
    await seedConversationWithMessages(fixture, company.id, customer, channel, [
      { direction: 'OUTBOUND', originalText: 'Introduction.', chineseText: '首次介绍。' },
    ]);
    const run = await runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: customer.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('至少需要一条客户真实回复才能评估商机');
  });

  it('无已批准事实主张 → APPROVED_CLAIM_REQUIRED 中文错误', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer } = await seedCustomerJourney(fixture);
    // 白盒撤回批准：全部 claims 置回 PENDING。
    for (const [id, claim] of fixture.repository.claims) fixture.repository.claims.set(id, { ...claim, status: 'PENDING' });
    const run = await runWorkflow(fixture, 'opportunity_assess', { companyId: company.id, customerId: customer.id });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('至少需要一条已批准企业事实');
    expect(run.completedSteps).not.toContain('call-model');
  });
});

/**
 * 契约对齐回归（src 暴露层大修复后的正向锁定）：
 * outreach_generate / conversation_reply / followup_refresh 曾把契约字段传错
 * （approvedClaims→claims、channel→channels、缺 deterministicContext），修复后
 * 以下用例用**原始 FakeModelGateway**（无任何桥接）直跑真实工作流定义并断言完成，
 * 等于锁定「工作流 → 网关」的契约形状不回退。
 */
describe('契约对齐回归：原始 FakeModelGateway 直跑（无桥接）', () => {
  it('outreach_generate：approvedClaims/channel/company 按契约传入，直跑完成并落库', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, customer, channel } = await seedOutreachReadyCustomer(fixture);
    const run = await runWorkflow(fixture, 'outreach_generate', { companyId: company.id, customerId: customer.id, channelId: channel.id });
    expect(run.status).toBe('completed');
    expect(await fixture.repository.listOutreachDrafts(fixture.principal, customer.id)).toHaveLength(1);
  });

  it('conversation_reply：channel/targetLanguage 按契约传入，直跑完成并落库', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, conversation } = await seedCustomerJourney(fixture);
    const run = await runWorkflow(fixture, 'conversation_reply', { companyId: company.id, conversationId: conversation.id });
    expect(run.status).toBe('completed');
    expect(await fixture.repository.listReplyDrafts(fixture.principal, conversation.id)).toHaveLength(1);
  });

  it('followup_refresh：deterministicContext 按契约传入，直跑完成并落库', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const customer = await seedCollectedCustomer(fixture, company.id);
    await verifyFixture(fixture.repository, fixture.principal, customer.id);
    const channel = await seedEmailChannel(fixture, company.id, customer);
    await seedConversationWithMessages(fixture, company.id, customer, channel, [
      { direction: 'INBOUND', originalText: 'Please send reports.', chineseText: '请发送报告。' },
    ]);
    const run = await runWorkflow(fixture, 'followup_refresh', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect((run.output as { count: number }).count).toBe(1);
    expect(await fixture.repository.listFollowUpPlans(fixture.principal, company.id, 'OPEN')).toHaveLength(1);
  });
});

describe('契约对齐回归：profile_analysis sourceText（原 src bug 已修复）', () => {
  it('profile_analysis：sourceText 按契约传递，fake 网关直跑完成并落库', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '回归测试制造有限公司',
      displayName: '回归测试',
      countryCode: 'CN',
    } as never);
    await seedParsedSource(fixture, company.id);
    const run = await runWorkflow(fixture, 'profile_analysis', { companyId: company.id });
    expect(run.status).toBe('completed');
    expect(run.completedSteps).toContain('validate-persist');
    expect(await fixture.repository.getLatestProfile(fixture.principal, company.id)).not.toBeNull();
  });
});

/**
 * R3 获客范围继承回归（对照旧 market.js L64-66/L75-79/L160-178）：
 * criteria 继承报告 product/hsCode/regions/countries/buyerSegments 与交集裁剪、
 * archive 产品白名单、live 结果 priorityCountries 过滤。
 */
describe('R3 范围继承与裁剪回归', () => {
  /** 安玻空间种子：公开演练租户 + 法定名 + 已批准画像。 */
  async function seedAnboSpace(fixture: WorkflowFixture) {
    fixture.principal.tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const company = await fixture.repository.createCompany(fixture.principal, {
      legalName: '四川安玻电力科技有限公司',
      displayName: '安玻',
      countryCode: 'CN',
    } as never);
    const created = await fixture.repository.createProfile(fixture.principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: {},
      claims: [{ category: 'core_product', claimText: '主营玻璃绝缘子', confidence: 0.9, sensitive: false }],
    } as never);
    await fixture.repository.decideClaim(fixture.principal, created.claims[0]!.id, 'APPROVED');
    return { company, profile: created.profile };
  }

  async function seedMarketWithScope(
    fixture: WorkflowFixture,
    companyId: string,
    profileVersionId: string,
    scope: Record<string, unknown>,
    country = 'ES',
  ) {
    const { analysis } = await fixture.repository.createMarketAnalysis(fixture.principal, {
      companyId,
      profileVersionId,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'simulated',
      scope: { product: '玻璃绝缘子', countries: [country], ...scope },
      analysis: {},
      evidence: [],
    } as never);
    const { records } = await saveMarketSelection(fixture.repository, fixture.principal, companyId, analysis, {
      countryCodes: [country],
      state: 'ACTIVE',
    });
    return records[0]!;
  }

  it('live 市场研究：priorityCountries 按 scope 裁剪（fake 的 BR/SA 在 countries=[ES] 下必须剔除）', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedCompanyWithProfile(fixture);
    const run = await runWorkflow(fixture, 'market_research', { companyId: company.id, scope: { countries: ['ES'] } });
    expect(run.status).toBe('completed');
    const output = run.output as { analysis: { analysis: { priorityCountries: Array<{ countryCode: string }> } } };
    const stored = await fixture.repository.getLatestMarketAnalysis(fixture.principal, company.id);
    const priority = (stored!.analysis as { priorityCountries: Array<{ countryCode: string }> }).priorityCountries;
    expect(priority.length).toBe(1);
    expect(priority[0]!.countryCode).toBe('ES');
    void output;
  });

  it('buyer_discovery criteria 继承：报告 product/hsCode/regions/buyerSegments 未显式给出时全部继承', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, profile } = await seedCompanyWithProfile(fixture);
    await seedMarketWithScope(fixture, company.id, profile.id, {
      product: '钢化玻璃绝缘子',
      hsCode: '854610',
      regions: ['欧洲'],
      countries: ['ES', 'BR'],
      buyerSegments: ['输电EPC'],
    });
    const run = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id, targetCount: 2 });
    expect(run.status).toBe('completed');
    const criteria = (run.output as { job: { criteria: Record<string, unknown> } }).job.criteria;
    expect(criteria['product']).toBe('钢化玻璃绝缘子');
    expect(criteria['hsCode']).toBe('854610');
    expect(criteria['regions']).toEqual(['欧洲']);
    expect(criteria['buyerSegments']).toEqual(['输电EPC']);
    // 国家范围为 regions ∩ countries 交集（旧 countriesInScope 语义）：欧洲 × [ES,BR] 只留下 ES。
    expect(criteria['countries']).toEqual(['ES']);
    expect(criteria['providerId']).toBeTruthy();
  });

  it('buyer_discovery 交集裁剪：显式 countries=[ES] 时 live 线索只保留 ES（BR/PT 剔除）', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, profile } = await seedCompanyWithProfile(fixture);
    await seedMarketWithScope(fixture, company.id, profile.id, { countries: ['ES', 'BR'] });
    const run = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id, targetCount: 3, criteria: { countries: ['ES'] } });
    expect(run.status).toBe('completed');
    const output = run.output as { job: { criteria: Record<string, unknown> }; leads: Array<{ countryCode: string }> };
    // criteria.countries 覆盖回显式请求值（旧 L172 语义）；线索按交集裁剪——修复前 BR 线索漏入。
    expect(output.job.criteria['countries']).toEqual(['ES']);
    expect(output.leads.length).toBeGreaterThan(0);
    expect(output.leads.every((lead) => lead.countryCode === 'ES')).toBe(true);
  });

  it('归档匹配仅使用已选客群，允许选定客群的结果为空', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, profile } = await seedAnboSpace(fixture);
    const emptyTarget = await seedMarketWithScope(
      fixture,
      company.id,
      profile.id,
      {
        hsCode: '854610',
        buyerSegments: ['绝不存在的买方类型zzz'],
      },
      'ZA',
    );
    const empty = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id, targetMarketId: emptyTarget.id });
    expect(empty.status).toBe('completed');
    expect((empty.output as { job: { resultCount: number } }).job.resultCount).toBe(0);
    const target = await seedMarketWithScope(
      fixture,
      company.id,
      profile.id,
      {
        hsCode: '854610',
        buyerSegments: ['EPC'],
      },
      'ZA',
    );
    const hit = await runWorkflow(fixture, 'buyer_discovery', { companyId: company.id, targetMarketId: target.id });
    expect(hit.status).toBe('completed');
    expect(hit.output).toMatchObject({
      job: {
        resultCount: expect.any(Number),
        criteria: { buyerSegments: ['EPC'], product: '玻璃绝缘子', hsCode: '854610' },
      },
    });
    const other = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      targetMarketId: target.id,
      criteria: { buyerSegments: ['运营商'] },
    });
    expect(other.status).toBe('failed');
    // 覆盖范围拒绝须发生在持久化之前——失败点位置保护
    expect(other.completedSteps).not.toContain('validate-persist');
    expect(other.completedSteps).not.toContain('archive-persist');
  });

  it('归档买家来源拒绝所选产品或税号超出覆盖范围', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company, profile } = await seedAnboSpace(fixture);
    const bearing = await seedMarketWithScope(fixture, company.id, profile.id, { product: '滚动轴承', hsCode: '854610' });
    const wrongProduct = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      targetMarketId: bearing.id,
      sourceMode: 'archive',
    });
    expect(wrongProduct.status).toBe('failed');
    expect(wrongProduct.error).toContain('已有买家资料适用于玻璃制绝缘子');
    expect(wrongProduct.completedSteps).not.toContain('validate-persist');
    expect(wrongProduct.completedSteps).not.toContain('archive-persist');
    const otherHs = await seedMarketWithScope(fixture, company.id, profile.id, { hsCode: '123456' });
    const hsRun = await runWorkflow(fixture, 'buyer_discovery', {
      companyId: company.id,
      targetMarketId: otherHs.id,
      sourceMode: 'archive',
    });
    expect(hsRun.status).toBe('failed');
    expect(hsRun.error).toContain('已有买家资料适用于玻璃制绝缘子');
  });

  it('market_research archive 产品白名单：非绝缘子产品 → 422 ARCHIVE_PRODUCT（旧 L65）', async () => {
    const fixture = createWorkflowFixture({}, new FakeModelGateway());
    const { company } = await seedAnboSpace(fixture);
    const run = await runWorkflow(fixture, 'market_research', {
      companyId: company.id,
      scope: { sourceMode: 'archive', product: '滚动轴承' },
    });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('历史资料覆盖玻璃制绝缘子');
    const composite = await runWorkflow(fixture, 'market_research', {
      companyId: company.id,
      scope: { sourceMode: 'archive', product: '复合绝缘子' },
    });
    expect(composite.status).toBe('failed');
    expect(composite.error).toContain('历史资料覆盖玻璃制绝缘子');
    // 绝缘子产品正常放行（白名单不误伤）。
    const ok = await runWorkflow(fixture, 'market_research', {
      companyId: company.id,
      scope: { sourceMode: 'archive', product: '玻璃制绝缘子' },
    });
    expect(ok.status).toBe('completed');
  });
});
