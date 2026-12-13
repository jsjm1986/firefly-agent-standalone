/**
 * 企业外贸能力诊断评估（四川贸产融合政企定制版 · 六力模型）全链路测试：
 * 1. 行业权重守恒（全行业六维权重和 = 100）与自动行业归类；
 * 2. 线上初诊（V1）→ 8 题补充快答升级完整诊断（V2）→ 合规红线一票封顶（V3）；
 * 3. /workspace/brief 摘要集成、软联动提示、正式 A4 HTML/SVG 报告导出与跨租户 404 隔离；
 * 4. 对话端触发外贸能力评估并校验全部返回块严格通过 AI2UI 注册表 schema 校验。
 */
import { describe, expect, it } from 'vitest';
import { SICHUAN_INDUSTRY_PROFILES, validateUiBlock } from '@firefly/shared';
import { computeTradeCapabilityAssessment, inferSichuanIndustry } from '@firefly/domain';
import { ChatProviderError, FallbackChatProvider, type ChatProvider } from '@firefly/harness';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { normalizeLlmAssessmentOverlay, runTradeCapabilityAssessment } from '../src/workflows/trade-assessment.js';
import { auth, registerUser } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;
const principalOf = (user: RegisteredUser): Principal => ({ ...user.principal, role: user.principal.role as Principal['role'] });

describe('企业外贸能力诊断评估（四川六力模型）', () => {
  it('四川六大优势产业及通用制造权重和恒为 100，且可准确自动归类行业', () => {
    for (const profile of Object.values(SICHUAN_INDUSTRY_PROFILES)) {
      const sum = Object.values(profile.weights).reduce((acc, w) => acc + w, 0);
      expect(sum, `${profile.code} weight sum`).toBe(100);
    }

    const baseCtx = {
      sources: [],
      profile: null,
      claims: [],
      marketReports: [],
      priceCatalogCount: 0,
      priceCatalogHasHsCode: false,
      priceCatalogCurrencies: [],
      priceCatalogMinMoq: null,
      mailReady: false,
      autopilotEnabled: false,
      customerCount: 0,
      orderCount: 0,
      memberCount: 1,
      supplement: null,
    };
    expect(
      inferSichuanIndustry({
        ...baseCtx,
        company: { id: '1', legalName: '安玻电力设备', displayName: '安玻电力', industry: '输配电绝缘子' },
      }),
    ).toBe('EQUIPMENT_MFG');
    expect(
      inferSichuanIndustry({
        ...baseCtx,
        company: { id: '2', legalName: '蜀川锂电材料有限公司', displayName: '蜀川新材', industry: '锂电池正极材料' },
      }),
    ).toBe('ADVANCED_MATERIALS');
    expect(
      inferSichuanIndustry({
        ...baseCtx,
        company: { id: '3', legalName: '川茶食品出口公司', displayName: '川茶食品', industry: '特色农产品食品' },
      }),
    ).toBe('FOOD_TEXTILE');
    expect(
      inferSichuanIndustry({
        ...baseCtx,
        company: { id: '4', legalName: '蓉城医疗器械有限公司', displayName: '蓉城医疗', industry: '医疗器械 FDA' },
      }),
    ).toBe('BIOMEDICAL');
  });

  it('全链路闭环：初诊 V1 → 补答升级 V2 → 合规红线封顶 V3 → 导出《一企一档》HTML/SVG → 对话 AI2UI 校验 → 跨租户隔离', async () => {
    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv(),
      repository,
      seedAnboDemo: false,
    });

    const owner = await registerUser(app, 'assess-owner@sichuan.test');
    const outsider = await registerUser(app, 'assess-other@sichuan.test');
    const p = principalOf(owner);

    const company = await repository.createCompany(p, {
      legalName: '四川安玻高压绝缘子制造有限公司',
      displayName: '四川安玻',
      industry: '输配电装备制造',
    });

    const srcText =
      '四川安玻专业研发制造钢化玻璃绝缘子 U120B 与 U160B，用于 110kV-500kV 高压输电线路。拥有省级企业技术中心与 18 项发明专利，通过 ISO 9001 与 IEC 60383 型式试验报告，支持 OEM 定制生产，标准交期 25 天。产品手册提供 English catalog & datasheet。';
    const src = await repository.createSource(
      p,
      {
        companyId: company.id,
        kind: 'brochure',
        title: 'U120B 英文产品手册与试验报告.pdf',
        mimeType: 'application/pdf',
        sha256: 'e'.repeat(64),
        extractedText: srcText,
      },
      [srcText],
    );
    const { claims } = await repository.createProfile(p, {
      companyId: company.id,
      profile: { summary: '高压输配电绝缘子制造商' },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      claims: [
        {
          category: 'CORE_PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '主营钢化玻璃绝缘子 U120B',
          confidence: 0.96,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '专业研发制造钢化玻璃绝缘子 U120B 与 U160B',
        },
        {
          category: 'CERTIFICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '已通过 ISO 9001 与 IEC 60383 型式试验报告',
          confidence: 0.95,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '通过 ISO 9001 与 IEC 60383 型式试验报告',
        },
      ],
    });
    for (const c of claims) await repository.decideClaim(p, c.id, 'APPROVED');

    // 录入含 HS 编码与美元币种的基础价目表
    await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/price-catalog`,
      headers: auth(owner.token),
      payload: {
        items: [
          {
            id: 'u120b',
            productName: '钢化玻璃绝缘子 U120B',
            hsCode: '854610',
            currency: 'USD',
            unit: 'pcs',
            exwUnitPrice: '12',
            defaultMarginPct: '20',
            moq: 300,
            leadTime: '25 days',
            paymentTerms: '30% T/T deposit',
            unitsPerPackage: 10,
            packageGrossKg: '22',
            packageNetKg: '20',
            packageCbm: '0.05',
            loadingPort: 'Shanghai',
          },
        ],
      },
    });

    // 1. 首次运行：线上初诊 V1
    const runV1 = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/trade-assessment/run`,
      headers: auth(owner.token),
      payload: {},
    });
    expect(runV1.statusCode, runV1.body).toBe(200);
    const v1 = runV1.json().assessment;
    expect(v1.version).toBe(1);
    expect(v1.mode).toBe('INITIAL_AUTO');
    expect(v1.industry).toBe('EQUIPMENT_MFG');
    expect(v1.dimensions).toHaveLength(6);
    expect(v1.dimensions.reduce((s: number, d: { indicators: unknown[] }) => s + d.indicators.length, 0)).toBe(24);
    expect(v1.bottlenecks.length).toBeGreaterThanOrEqual(1);
    expect(v1.bottlenecks.length).toBeLessThanOrEqual(3);
    expect(v1.policyMatches.some((m: { policyName: string }) => m.policyName.includes('川商发〔2025〕16号'))).toBe(true);
    expect(v1.roadmap12Months).toHaveLength(4);
    expect(v1.supplementQuestionsPending.length).toBeGreaterThan(0);

    // 验证 /workspace/brief 自动携带评估摘要供右侧「外贸进度本」展示
    const briefRes = await app.inject({
      method: 'GET',
      url: `/api/v1/workspace/brief?companyId=${company.id}`,
      headers: auth(owner.token),
    });
    expect(briefRes.statusCode).toBe(200);
    expect(briefRes.json().assessment).toMatchObject({
      id: v1.id,
      version: 1,
      totalScore: v1.totalScore,
      grade: v1.grade,
    });

    // 2. 提交 8 题补充快答并立即升级重算 V2
    const supRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/trade-assessment/supplement`,
      headers: auth(owner.token),
      payload: {
        rerun: true,
        industry: 'EQUIPMENT_MFG',
        annualExportBand: 'BETWEEN_1M_20M',
        enterpriseHonors: ['ABOVE_SCALE', 'NATIONAL_LITTLE_GIANT', 'HIGH_TECH'],
        customsAndLicense: 'BOTH_READY',
        tradeTeamSetup: 'DEDICATED_TEAM',
        leadershipCommitment: 'STRONG',
        capacitySpare: 'AMPLE_FLEXIBLE',
        financeRiskReadiness: 'STRONG_INSURED',
        exportControlRisk: 'NONE',
        certificationsNote: 'ISO 9001, IEC 60383, KEMA 报告齐备',
      },
    });
    expect(supRes.statusCode, supRes.body).toBe(200);
    const v2 = supRes.json().assessment;
    expect(v2.version).toBe(2);
    expect(v2.mode).toBe('COMPLETE_WITH_SUPPLEMENT');
    expect(v2.cultivationTier).toBe('GROWTH_BACKBONE');
    expect(v2.dataCoveragePct).toBeGreaterThan(v1.dataCoveragePct);
    expect(v2.totalScore).toBeGreaterThan(v1.totalScore);
    expect(v2.grade).toBe('A');
    expect(supRes.json().versions).toHaveLength(2);

    // 3. 导出《一企一档》正式 A4 HTML/SVG 报告
    const exportRes = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/trade-assessment/${v2.id}/export`,
      headers: auth(owner.token),
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.headers['content-type']).toContain('text/html');
    expect(exportRes.body).toContain('<svg');
    expect(exportRes.body).toContain('四川安玻');
    expect(exportRes.body).toContain('川商发〔2025〕16号');
    expect(exportRes.body).toContain('打印 / 导出 PDF');

    // 4. 触发合规红线（两用物项/出口管制）→ V3 即使总分高也必须强制封顶不超过 C 类
    const redlineRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/trade-assessment/supplement`,
      headers: auth(owner.token),
      payload: {
        rerun: true,
        exportControlRisk: 'CONTROLLED',
      },
    });
    expect(redlineRes.statusCode).toBe(200);
    const v3 = redlineRes.json().assessment;
    expect(v3.version).toBe(3);
    expect(v3.redlineTriggered).toBe(true);
    expect(['C', 'D']).toContain(v3.grade);
    expect(v3.bottlenecks.some((b: { code: string }) => b.code === 'T8')).toBe(true);
    expect(v3.softLinkage.marketHint).toContain('红线');

    // 5. 对话触发外贸能力评估 → 全部产出 UI 块严格通过 AI2UI schema 校验
    const threadRes = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(owner.token),
      payload: { companyId: company.id, title: '外贸能力评估对话测试' },
    });
    const threadId = threadRes.json().thread.id as string;
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${threadId}/messages`,
      headers: auth(owner.token),
      payload: { content: '帮我做一次企业外贸能力评估' },
    });
    expect(msgRes.statusCode).toBe(202);
    const run = await app.runtime.waitForRun(msgRes.json().run.id, { timeoutMs: 8000 });
    expect(run.status).toBe('completed');
    const eventsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/threads/${threadId}/events`,
      headers: auth(owner.token),
    });
    const events = eventsRes.json().events as Array<{ type: string; payload: Record<string, unknown> }>;
    const uiBlocks = events.filter((e) => e.type === 'ui_block').map((e) => e.payload['block']);
    expect(uiBlocks.length).toBeGreaterThanOrEqual(4);
    for (const block of uiBlocks) {
      const check = validateUiBlock(block);
      expect(check.ok, JSON.stringify(check)).toBe(true);
    }

    // 6. 跨租户隔离：外部租户访问评估接口与报告导出一律 404
    const crossGet = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/trade-assessment`,
      headers: auth(outsider.token),
    });
    expect(crossGet.statusCode).toBe(404);
    const crossExport = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/trade-assessment/${v2.id}/export`,
      headers: auth(outsider.token),
    });
    expect(crossExport.statusCode).toBe(404);

    await app.close();
  });

  it('回归校验：否定句「不涉及两用物项」不误触红线、缺省字段不虚报 T6/T8、国别码转中文且容错解析 LLM 容灾结果', async () => {
    // 1. 否定句不误触发红线 + 资料缺省不误标 T6/T8 + 原生 ISO 代码转中文
    const report = computeTradeCapabilityAssessment({
      id: 'reg-1',
      version: 1,
      assessedAt: new Date().toISOString(),
      modelProvider: 'deterministic',
      modelName: 'test',
      context: {
        company: { id: 'c-1', legalName: '华川精密电力有限公司', displayName: '华川精密', industry: '输配电设备' },
        sources: [
          {
            id: 's-1',
            title: '产品手册.txt',
            kind: 'brochure',
            extractedText:
              '华川精密主营钢化玻璃绝缘子 U120B，通过 ISO 9001 与 IEC 60383 认证，适用于高压输电线路。普通电力设备不涉及两用物项或出口管制。计划拓展巴西、越南市场。',
          },
        ],
        profile: { summary: '高压绝缘子制造商' },
        claims: [
          {
            id: 'cl-1',
            category: 'CORE_PRODUCT',
            product: '钢化玻璃绝缘子 U120B',
            claimText: '主营钢化玻璃绝缘子 U120B',
            status: 'APPROVED',
            sensitive: false,
          },
        ],
        marketReports: [{ countries: ['BR', 'VN'], product: '钢化玻璃绝缘子 U120B', summary: '巴西和越南电网扩容需求旺盛' }],
        priceCatalogCount: 1,
        priceCatalogHasHsCode: true,
        priceCatalogCurrencies: ['USD'],
        priceCatalogMinMoq: 200,
        mailReady: true,
        autopilotEnabled: true,
        customerCount: 0,
        orderCount: 0,
        memberCount: 2,
        supplement: {
          exportControlRisk: 'NONE',
          extraNote: '普通电力设备，明确不涉及两用物项',
        },
      },
      // 模拟 LLM 误把否定句判成红线：必须被明确勾选的 exportControlRisk === 'NONE' 拦截
      llmOverlay: {
        redlineTriggered: true,
        redlineReason: '误读否定句',
        indicators: [],
      },
    });

    expect(report.redlineTriggered).toBe(false);
    expect(report.redlineReason).toBeNull();
    expect(report.bottlenecks.some((b) => b.code === 'T8')).toBe(false);
    expect(report.bottlenecks.some((b) => b.code === 'T6')).toBe(false);
    // 无真实出口实绩时，仅市场报告提及巴西/越南不得把 ME1 虚高为 72
    const me1 = report.dimensions.flatMap((d) => d.indicators).find((i) => i.code === 'ME1');
    expect(me1!.score).toBeLessThan(60);
    // 国别码必须格式化为中文全称
    expect(report.targetMarketAdvice.map((m) => m.regionOrCountry)).toEqual(['巴西（BR）', '越南（VN）']);

    // 2. LLM 容错解析：超长 rationale、null potencyNote、小写 status、超 4 条市场建议都能稳健解析而非整包丢弃
    const normalized = normalizeLlmAssessmentOverlay({
      industry: 'equipment_mfg',
      potencyNote: null,
      capabilityNote: '能力良好'.repeat(120),
      indicators: [
        {
          code: 'pt1',
          score: '88',
          status: 'evidence',
          evidenceExcerpt: '摘录'.repeat(200),
          rationale: '理由'.repeat(200),
        },
        { code: 'INVALID_CODE', score: 99, status: 'EVIDENCE', rationale: 'ignored' },
      ],
      targetMarketAdvice: [
        { regionOrCountry: 'BR', fitReason: '电网升级', entryRequirement: 'IEC 60383' },
        { regionOrCountry: 'VN', fitReason: '基建扩容', entryRequirement: 'ISO 9001' },
        { regionOrCountry: 'MY', fitReason: '电力投资', entryRequirement: 'SIRIM' },
        { regionOrCountry: 'ID', fitReason: '岛屿电网', entryRequirement: 'SNI' },
        { regionOrCountry: 'TH', fitReason: '第5条应截断', entryRequirement: 'TISI' },
      ],
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.industry).toBe('EQUIPMENT_MFG');
    expect(normalized!.indicators).toHaveLength(1);
    expect(normalized!.indicators[0]).toMatchObject({ code: 'PT1', score: 88, status: 'EVIDENCE' });
    expect(normalized!.indicators[0]!.rationale.length).toBeLessThanOrEqual(300);
    expect(normalized!.targetMarketAdvice).toHaveLength(4);

    // 3. 当 OpenAI 额度耗尽切到 DeepSeek 容灾时，评估报告必须真实记录 modelProvider='deepseek' 与 modelName='deepseek-chat'
    const primaryQuotaOut: ChatProvider = {
      async chat() {
        throw new ChatProviderError('openai', 'insufficient_quota', {
          retryable: false,
          upstreamStatus: 429,
          quotaExhausted: true,
        });
      },
    };
    const fallbackDeepSeek: ChatProvider = {
      async chat() {
        return {
          content: JSON.stringify({
            industry: 'EQUIPMENT_MFG',
            redlineTriggered: false,
            indicators: [{ code: 'PT1', score: 86, status: 'EVIDENCE', rationale: 'DeepSeek 证据分析通过' }],
          }),
          toolCalls: [],
        };
      },
    };
    const fallbackProvider = new FallbackChatProvider({
      primary: primaryQuotaOut,
      fallback: fallbackDeepSeek,
      primaryLabel: 'OpenAI',
      fallbackLabel: 'DeepSeek',
    });

    const repo = new MemoryRepository();
    const p: Principal = { userId: 'u-1', tenantId: 't-1', role: 'OWNER', email: 't@test.local' };
    const comp = await repo.createCompany(p, { legalName: '容灾实测电力公司', displayName: '容灾实测', industry: '电力设备' });
    const res = await runTradeCapabilityAssessment(
      {
        env: testEnv({ MODEL_PROVIDER: 'hybrid', OPENAI_MODEL: 'gpt-6-luna', DEEPSEEK_MODEL: 'deepseek-chat' }),
        repository: repo,
        chatProvider: fallbackProvider,
      },
      p,
      comp.id,
    );
    expect(res.assessment.modelProvider).toBe('deepseek');
    expect(res.assessment.modelName).toBe('deepseek-chat');
  });
});
