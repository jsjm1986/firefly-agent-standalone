/**
 * 全链路业务闭环 + 半自动/全自动分级自治回归测试：
 * 1. 跨档案冲突自动体检（敏感事实打架 / 区域冲突 / 单客条款差异 / 合规红线）；
 * 2. 全自动就绪度门控（POST /autopilot/mode 未达标 409 拦截 -> 补齐并定调后 200 解锁）；
 * 3. 批示包驳回反哺飞轮（驳回理由自动沉淀到单客红线 BUYER_AI_BRIEF + 通用企业记忆 COMPANY_MEMORY）；
 * 4. 外贸能力评估产能限速（recommendedDailySendCap 硬约束 dashboard.effectiveDailyCap）；
 * 5. 招采检索硬注入（CPV + 当地词）+ 买家发现确定性硬剔除（negativeKeywords / excludedBuyerTypes）；
 * 6. 中后段工作流（opportunity_assess / content_generate / review_generate）全量注入 AI 执行指令。
 */
import { describe, expect, it } from 'vitest';
import { FakeModelGateway } from '@firefly/domain';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { saveCompanyMemoryItem } from '../src/workflows/company-memory.js';
import { saveMarketSelection } from '../src/workflows/market-selection.js';
import { createWorkflowDefinitions } from '../src/workflows/definitions.js';
import { MemoryWorkflowRunner } from '../src/workflows/runner.js';

describe('全链路业务利用闭环与半自动/全自动自治门控', () => {
  it('跨档案冲突检测、全自动 409/200 门控、驳回反哺飞轮与评估产能限速', async () => {
    const fixture = await createTestApp(
      {},
      {
        smtpTransport: {
          verify: async () => {},
          send: async () => {
            throw new Error('test only');
          },
        },
      },
    );
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };

    // 1. 建立企业、资料、画像事实（含 1 条标为 sensitive 的 IEC 60383 事实）
    const company = await fixture.repository.createCompany(principal, {
      legalName: '蓉电智造测试科技有限公司',
      displayName: '蓉电智造',
      industry: '输配电设备制造',
    });
    const srcText = '主营钢化玻璃绝缘子 U120B（120kN，HS 854610），用于 110kV-500kV 高压输电线路，具备 IEC 60383 型式试验报告。';
    const source = await fixture.repository.createSource(
      principal,
      {
        companyId: company.id,
        kind: 'product_catalog',
        title: '产品与认证手册.pdf',
        mimeType: 'application/pdf',
        sha256: 'sha-autonomy-closure-1',
        extractedText: srcText,
      },
      [srcText],
    );
    const { claims } = await fixture.repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
      profile: { coreProducts: [{ nameZh: '钢化玻璃绝缘子 U120B' }] },
      claims: [
        {
          category: 'PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '钢化玻璃绝缘子 U120B，120kN 标准悬式绝缘子',
          evidenceSourceId: source.id,
          evidenceExcerpt: '钢化玻璃绝缘子 U120B',
          confidence: 0.95,
          sensitive: false,
        },
        {
          category: 'APPLICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '用于 110kV-500kV 高压输电线路',
          evidenceSourceId: source.id,
          evidenceExcerpt: '用于 110kV-500kV 高压输电线路',
          confidence: 0.95,
          sensitive: false,
        },
        {
          category: 'CERTIFICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '产品具备 IEC 60383 型式试验报告',
          evidenceSourceId: source.id,
          evidenceExcerpt: '具备 IEC 60383 型式试验报告',
          confidence: 0.92,
          sensitive: true,
        },
      ],
    });
    for (const c of claims) {
      await fixture.repository.decideClaim(principal, c.id, 'APPROVED', '测试核准');
    }
    const certClaim = claims[2]!;

    // 2. 配置高就绪度产品 AI 说明书（其中对外引用了 IEC 60383 -> 故意制造敏感事实打架！）
    const specPutRes = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/product-specs`,
      headers: auth(user.token),
      payload: {
        productName: '钢化玻璃绝缘子 U120B',
        industryLabel: '输配电设备制造',
        aiDefinition: '120kN 钢化玻璃悬式绝缘子，面向电网与 EPC 总包商，符合 IEC 60383 标准。',
        searchPack: {
          englishNames: ['Toughened Glass Insulator U120B'],
          localAliases: ['Penebat Kaca U120B'],
          hsCodes: ['854610'],
          cpvCodes: ['31682210'],
          positiveKeywords: ['120kN glass disc insulator'],
          negativeKeywords: ['ceramic', 'polymer'],
        },
        buyerIcp: {
          applications: ['110kV-500kV 高压输电线路'],
          targetBuyerRoles: ['国家电网采购部', 'EPC 总包商'],
          buyingSignals: ['grid expansion tender'],
          disqualifiers: ['个人零售', '小型五金店'],
        },
        dynamicSpecs: [
          {
            id: 'spec-load',
            group: '机电性能',
            label: '额定机电破坏负荷',
            value: '120 kN',
            verifiable: true,
            aiUsage: ['TECH_REPLY', 'QUOTATION'],
          },
          {
            id: 'spec-std',
            group: '国际标准',
            label: '执行标准',
            value: 'IEC 60383',
            verifiable: true,
            aiUsage: ['TECH_REPLY', 'MARKET_SEARCH'],
          },
        ],
        proofAndRedlines: {
          verifiedProofs: [{ label: 'IEC 60383 型式试验', detail: '支持 120kN 型号对外引用' }],
          redlines: ['不承诺未持有的 UL 认证'],
        },
      },
    });
    expect(specPutRes.statusCode).toBe(200);

    // 3. 建立市场报告 + 选定马来西亚 + 写入冲突记忆 + 评估护栏（合规红线 + 越南优先 + 限速 12 封/天）
    const { analysis: report } = await fixture.repository.createMarketAnalysis(principal, {
      companyId: company.id,
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
      scope: { product: '钢化玻璃绝缘子 U120B', hsCode: '854610', countries: ['MY'] },
      analysis: { priorityCountries: [{ countryCode: 'MY', countryNameZh: '马来西亚' }] },
      evidence: [],
    });
    await saveMarketSelection(fixture.repository, principal, company.id, report, {
      countryCodes: ['MY'],
      state: 'ACTIVE',
      hsCode: '854610',
    });

    await saveCompanyMemoryItem(fixture.repository, principal, company.id, {
      content: '现阶段暂不做越南市场，报价统一报 FOB 上海港。',
      source: 'user',
    });

    const dirPut = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/trade-assessment/directives`,
      headers: auth(user.token),
      payload: {
        complianceGate: {
          redlineActive: true,
          enforceApprovalMode: true,
          note: '出口管制归类尚未核清，暂禁止全自动直发',
        },
        marketSteering: {
          priorityRegions: ['马来西亚', '越南'],
          rationale: '东南亚优先',
        },
        capacityThrottle: {
          level: 'CONSERVATIVE',
          recommendedDailySendCap: 12,
          note: '产能偏紧，每日最多开发 12 封',
        },
      },
    });
    expect(dirPut.statusCode).toBe(200);

    // 建立一个客户并在单客档案中覆盖为 CIF（与全局 FOB 形成中危提示）
    const intake = await fixture.repository.createCustomerIntake(
      principal,
      company.id,
      [
        {
          legalName: 'VoltGrid Power Sdn Bhd',
          countryCode: 'MY',
          domain: 'voltgrid.com.my',
          buyerType: 'EPC 总包商',
        },
      ],
      false,
    );
    const customer = (await fixture.repository.getCustomer(principal, intake[0]!.customerId!))!;
    const briefPut = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/customers/${customer.id}/ai-brief`,
      headers: auth(user.token),
      payload: {
        pricingOverride: { incoterm: 'CIF', currency: 'USD', targetMarginPct: '22', paymentTerms: '', specialNote: '' },
      },
    });
    expect(briefPut.statusCode).toBe(200);

    // 4. 校验跨档案冲突自动体检（应命中全部 4 类冲突！）
    const conflictRes = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/ai-dossiers/conflicts`,
      headers: auth(user.token),
    });
    expect(conflictRes.statusCode).toBe(200);
    const conflictCodes = (conflictRes.json().conflicts as Array<{ code: string }>).map((c) => c.code);
    expect(conflictCodes).toContain('COMPLIANCE_REDLINE_ACTIVE');
    expect(conflictCodes).toContain('SENSITIVE_FACT_CONFLICT');
    expect(conflictCodes).toContain('REGION_PREFERENCE_CONFLICT');
    expect(conflictCodes).toContain('BUYER_TERM_CONFLICT');

    // 5. 未配邮箱且存在高危冲突时：切换 FULL_AUTOPILOT 必须 409 拦截，切 SUPERVISED_BATCH 返回 200
    const blockedRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/mode`,
      headers: auth(user.token),
      payload: { mode: 'FULL_AUTOPILOT' },
    });
    expect(blockedRes.statusCode).toBe(409);
    expect(blockedRes.json().error.code).toBe('FULL_AUTO_NOT_READY');

    const semiRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/mode`,
      headers: auth(user.token),
      payload: { mode: 'SUPERVISED_BATCH', enabled: true },
    });
    expect(semiRes.statusCode).toBe(200);
    expect(semiRes.json().policy.autonomyLevel).toBe('L1_DRAFT_REVIEW');

    // 校验评估产能限速（设定 policy.dailySendCap = 50 且关预热，但评估护栏限速 12 -> dashboard.effectiveDailyCap 必须为 12！）
    await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/autopilot/policy`,
      headers: auth(user.token),
      payload: { enabled: true, mode: 'SUPERVISED_BATCH', dailySendCap: 50, warmupEnabled: false },
    });
    const dashBefore = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/autopilot/dashboard`,
      headers: auth(user.token),
    });
    expect(dashBefore.statusCode).toBe(200);
    expect(dashBefore.json().assessmentDailyCap).toBe(12);
    expect(dashBefore.json().effectiveDailyCap).toBe(12);
    expect(dashBefore.json().autonomyReadiness.eligibleForFullAuto).toBe(false);

    // 6. 解除 3 项硬门槛阻塞：配置 SMTP 邮箱 + 释放 IEC 60383 sensitive=false + 解除合规红线
    const mailPut = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/smtp-mailbox`,
      headers: auth(user.token),
      payload: {
        displayName: 'Rongdian Export',
        senderEmail: 'sales@rongdian-test.com',
        smtpHost: 'smtp.rongdian-test.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'sales@rongdian-test.com',
        smtpPassword: 'secret-password-123',
        enabled: true,
      },
    });
    expect(mailPut.statusCode).toBe(200);
    const tested = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/companies/' + company.id + '/smtp-mailbox/test',
      headers: auth(user.token),
      payload: {},
    });
    expect(tested.statusCode).toBe(200);

    await fixture.app.inject({
      method: 'PATCH',
      url: `/api/v1/companies/${company.id}/claims/${certClaim.id}`,
      headers: auth(user.token),
      payload: { sensitive: false, locked: true },
    });

    await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/trade-assessment/directives`,
      headers: auth(user.token),
      payload: {
        complianceGate: {
          redlineActive: false,
          enforceApprovalMode: false,
          note: '已完成归类核清，常规开发允许全自动推进',
        },
      },
    });

    // 硬门槛就绪但 L3 仍须显式授权（BE-06 文档纪律）：未授权 409，授权后 200 解锁
    const unauthRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/mode`,
      headers: auth(user.token),
      payload: { mode: 'FULL_AUTOPILOT' },
    });
    expect(unauthRes.statusCode).toBe(409);
    expect(unauthRes.json().error.code).toBe('FULL_AUTO_REQUIRES_AUTHORIZATION');

    const unlockedRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/mode`,
      headers: auth(user.token),
      payload: { mode: 'FULL_AUTOPILOT', authorizeFullAuto: true },
    });
    expect(unlockedRes.statusCode).toBe(200);
    expect(unlockedRes.json().policy.autonomyLevel).toBe('L3_FULL_AUTO');
    expect(unlockedRes.json().policy.fullAutoAuthorizedAt).toBeTruthy();
    expect(unlockedRes.json().autonomyReadiness.eligibleForFullAuto).toBe(true);

    // 7. 批示包驳回反哺学习飞轮：写入一条 PENDING 批示项并带理由驳回 -> 自动沉淀到单客红线 + 通用长期记忆
    const channel = await fixture.repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: customer.id,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'procurement@voltgrid.com.my',
      verificationStatus: 'VERIFIED',
    });
    const draft = await fixture.repository.createOutreachDraft(principal, {
      companyId: company.id,
      customerId: customer.id,
      channelId: channel.id,
      targetLanguage: 'English',
      subject: 'U120B Insulator Offer',
      localizedText: 'Hello VoltGrid, here is our FOB offer.',
      chineseText: '你好 VoltGrid，附上 FOB 报价。',
      evidenceClaimIds: [claims[0]!.id],
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
    });
    await fixture.repository.updateWorkspaceRecord(principal, company.id, 'AUTOPILOT_BATCH', 'apr-reject-learn-1', {
      id: 'apr-reject-learn-1',
      kind: 'OUTREACH_FIRST',
      riskTier: 'L2_BATCH',
      status: 'PENDING',
      customerId: customer.id,
      customerName: customer.legalName,
      countryCode: 'MY',
      channelId: channel.id,
      toEmail: 'procurement@voltgrid.com.my',
      draftId: draft.id,
      draftKind: 'outreach',
      subject: 'U120B Insulator Offer',
      chineseSummary: '首次开发信',
      reason: '半自动待批示',
      attachmentSourceIds: [],
      createdAt: new Date().toISOString(),
      revision: 1,
    });

    const rejectRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/approvals/decide`,
      headers: auth(user.token),
      payload: {
        ids: ['apr-reject-learn-1'],
        decision: 'REJECT',
        reason: '以后首封开发信严禁直接报底价，且这个客户不要提 FOB 价',
      },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.json().result.rejected).toBe(1);
    expect(rejectRes.json().result.learnedCount).toBe(1);

    // 验证单客红线与企业长期记忆双双沉淀成功
    const briefAfter = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customers/${customer.id}/ai-brief`,
      headers: auth(user.token),
    });
    expect(briefAfter.json().brief.riskRedlines.some((r: string) => r.includes('不要提 FOB'))).toBe(true);
    expect(briefAfter.json().brief.userEditedFields).toContain('riskRedlines');

    const memAfter = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/memory`,
      headers: auth(user.token),
    });
    expect(memAfter.json().items.some((m: { content: string }) => m.content.includes('严禁直接报底价'))).toBe(true);
  });

  it('招采检索硬注入 CPV/当地词、买家发现确定性硬剔除、中后段 3 大工作流注入 AI 指令', async () => {
    const seenProcurementInputs: Array<Record<string, unknown>> = [];
    let seenAssessProfile: Record<string, unknown> | null = null;
    let seenContentProfile: Record<string, unknown> | null = null;
    let seenReviewInput: Record<string, unknown> | null = null;

    class CapturingGateway extends FakeModelGateway {
      override async discoverBuyers(input: Parameters<FakeModelGateway['discoverBuyers']>[0]) {
        const base = await super.discoverBuyers(input);
        return {
          ...base,
          leads: [
            {
              countryCode: 'MY',
              legalName: 'Tenaga Grid EPC Sdn Bhd',
              domain: 'tenaga-epc.com.my',
              buyerType: 'EPC 总包商',
              dedupeKey: 'my:tenaga-epc.com.my',
              rationale: '马来西亚高压输电总包商',
              fitScore: 92,
              contacts: [],
              profile: { sourceQuality: { identity: 'SOURCE_CHECKED', procurement: 'RECENT' } },
            },
            {
              countryCode: 'MY',
              legalName: 'KL Polymer Ceramic Retail Shop',
              domain: 'kl-ceramic-retail.com.my',
              buyerType: '个人零售',
              dedupeKey: 'my:kl-ceramic-retail.com.my',
              rationale: '被负向词与无效买家类型命中的干扰线索',
              fitScore: 60,
              contacts: [],
              profile: { sourceQuality: { identity: 'SOURCE_CHECKED', procurement: 'RECENT' } },
            },
          ],
        } as never;
      }

      override async assessOpportunity(input: Parameters<FakeModelGateway['assessOpportunity']>[0]) {
        seenAssessProfile = (input as unknown as { profile?: Record<string, unknown> }).profile ?? null;
        return super.assessOpportunity(input);
      }

      override async generateContent(input: Parameters<FakeModelGateway['generateContent']>[0]) {
        seenContentProfile = (input as unknown as { profile?: Record<string, unknown> }).profile ?? null;
        return super.generateContent(input);
      }

      override async analyzeReview(input: Parameters<FakeModelGateway['analyzeReview']>[0]) {
        seenReviewInput = input as unknown as Record<string, unknown>;
        return super.analyzeReview(input);
      }
    }

    const gateway = new CapturingGateway();
    const fixture = await createTestApp(
      {},
      {
        modelGateway: gateway,
        publicProcurement: {
          search: async (input) => {
            seenProcurementInputs.push(input as unknown as Record<string, unknown>);
            return [];
          },
          inspect: async (input) => {
            seenProcurementInputs.push(input as unknown as Record<string, unknown>);
            return { countryCode: input.countryCode, provider: 'TED', status: 'EMPTY', notices: [] };
          },
        },
      },
    );
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };

    const company = await fixture.repository.createCompany(principal, {
      legalName: '川电高压测试厂',
      displayName: '川电高压',
      industry: '输配电设备制造',
    });
    const srcText = '主营钢化玻璃绝缘子 U120B，用于 110kV 高压电网线路。';
    const source = await fixture.repository.createSource(
      principal,
      {
        companyId: company.id,
        kind: 'product_catalog',
        title: '技术手册.pdf',
        mimeType: 'application/pdf',
        sha256: 'sha-hard-filter-1',
        extractedText: srcText,
      },
      [srcText],
    );
    const { claims } = await fixture.repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
      profile: { coreProducts: [{ nameZh: '钢化玻璃绝缘子 U120B' }] },
      claims: [
        {
          category: 'PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '钢化玻璃绝缘子 U120B',
          evidenceSourceId: source.id,
          evidenceExcerpt: '钢化玻璃绝缘子 U120B',
          confidence: 0.95,
          sensitive: false,
        },
        {
          category: 'APPLICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '用于 110kV 高压电网线路',
          evidenceSourceId: source.id,
          evidenceExcerpt: '用于 110kV 高压电网线路',
          confidence: 0.95,
          sensitive: false,
        },
      ],
    });
    for (const c of claims) await fixture.repository.decideClaim(principal, c.id, 'APPROVED', '核准');

    // 写入含 CPV + 负向词 + 无效买家类型的分国打法（人工锁定，视为可直注当地招采关键词）
    const pbRes = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/markets/playbooks`,
      headers: auth(user.token),
      payload: {
        productName: '钢化玻璃绝缘子 U120B',
        countryCode: 'MY',
        searchDirectives: {
          localKeywords: ['penebat kaca voltan tinggi'],
          hsCodes: ['854610'],
          cpvCodes: ['31682210'],
          negativeKeywords: ['ceramic', 'polymer'],
          targetBuyerRoles: ['EPC 总包商'],
          excludedBuyerTypes: ['个人零售'],
        },
      },
    });
    expect(pbRes.statusCode).toBe(200);

    // 同样写入欧盟 DE 市场打法，方便验证 TED 招采接口收到 CPV 31682210 + 德语词
    const pbDeRes = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/markets/playbooks`,
      headers: auth(user.token),
      payload: {
        productName: '钢化玻璃绝缘子 U120B',
        countryCode: 'DE',
        searchDirectives: {
          localKeywords: ['Hochspannungs-Glasisolator'],
          hsCodes: ['854610'],
          cpvCodes: ['31682210'],
          negativeKeywords: ['ceramic'],
          targetBuyerRoles: ['电网运营商'],
          excludedBuyerTypes: ['个人零售'],
        },
      },
    });
    expect(pbDeRes.statusCode).toBe(200);

    const defs = createWorkflowDefinitions({
      repository: fixture.repository,
      modelGateway: gateway,
      publicProcurement: {
        search: async (input) => {
          seenProcurementInputs.push(input as unknown as Record<string, unknown>);
          return [];
        },
        inspect: async (input) => {
          seenProcurementInputs.push(input as unknown as Record<string, unknown>);
          return { countryCode: input.countryCode, provider: 'TED', status: 'EMPTY', notices: [] };
        },
      },
    });
    const runner = new MemoryWorkflowRunner();
    for (const def of defs) runner.register(def);
    const waitRun = async (runId: string) => {
      for (let i = 0; i < 80; i++) {
        const snap = await runner.queryRun(runId);
        if (snap.status !== 'queued' && snap.status !== 'running') return snap;
        await new Promise((r) => setTimeout(r, 15));
      }
      return runner.queryRun(runId);
    };

    // 1) 运行 market_research（DE）：验证 lookupProcurement 收到 CPV=31682210 与德语关键词
    const mktRun = await runner.startWorkflow(
      'market_research',
      { companyId: company.id, userId: principal.userId, scope: { product: '钢化玻璃绝缘子 U120B', countries: ['DE'] } },
      { tenantId: principal.tenantId },
    );
    const mktSnap = await waitRun(mktRun.runId);
    expect(mktSnap.status).toBe('completed');
    expect(
      seenProcurementInputs.some(
        (p) => p['countryCode'] === 'DE' && p['cpvCode'] === '31682210' && p['procurementKeyword'] === 'Hochspannungs-Glasisolator',
      ),
    ).toBe(true);

    // 2) 运行 buyer_discovery（MY）：验证 KL Polymer Ceramic Retail Shop 被确定性硬剔除，仅保留 Tenaga Grid EPC Sdn Bhd
    const { analysis: myReport } = await fixture.repository.createMarketAnalysis(principal, {
      companyId: company.id,
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
      scope: { product: '钢化玻璃绝缘子 U120B', hsCode: '854610', countries: ['MY'] },
      analysis: { priorityCountries: [{ countryCode: 'MY', countryNameZh: '马来西亚' }] },
      evidence: [],
    });
    const { records } = await saveMarketSelection(fixture.repository, principal, company.id, myReport, {
      countryCodes: ['MY'],
      state: 'ACTIVE',
      hsCode: '854610',
    });
    const discRun = await runner.startWorkflow(
      'buyer_discovery',
      {
        companyId: company.id,
        userId: principal.userId,
        targetMarketId: records[0]!.id,
        targetCount: 5,
      },
      { tenantId: principal.tenantId },
    );
    const discSnap = await waitRun(discRun.runId);
    expect(discSnap.status).toBe('completed');
    const leads = ((discSnap.output as { leads?: Array<{ legalName: string }> })?.leads ?? []).map((l) => l.legalName);
    expect(leads).toContain('Tenaga Grid EPC Sdn Bhd');
    expect(leads).not.toContain('KL Polymer Ceramic Retail Shop');

    // 3) 运行 opportunity_assess / content_generate / review_generate：验证 3 个中后段工作流全部收到 AI 指令
    const custIntake = await fixture.repository.createCustomerIntake(
      principal,
      company.id,
      [
        {
          legalName: 'Tenaga Grid EPC Sdn Bhd',
          countryCode: 'MY',
          domain: 'tenaga-epc.com.my',
          buyerType: 'EPC 总包商',
        },
      ],
      false,
    );
    const customer = (await fixture.repository.getCustomer(principal, custIntake[0]!.customerId!))!;
    const channel = await fixture.repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: customer.id,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'buyer@tenaga-epc.com.my',
      verificationStatus: 'VERIFIED',
    });
    const conv = await fixture.repository.ensureConversation(principal, company.id, customer.id);
    await fixture.repository.createConversationMessage(principal, {
      companyId: company.id,
      conversationId: conv.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      direction: 'INBOUND',
      origin: 'MANUAL',
      originalText: 'We need 2000 pcs U120B glass insulators CIF Port Klang.',
      occurredAt: new Date().toISOString(),
    });

    const oppRun = await runner.startWorkflow(
      'opportunity_assess',
      { companyId: company.id, userId: principal.userId, customerId: customer.id, create: false },
      { tenantId: principal.tenantId },
    );
    expect((await waitRun(oppRun.runId)).status).toBe('completed');
    expect((seenAssessProfile?.['profile'] as Record<string, unknown> | undefined)?.['aiExecutionDirectives']).toBeTruthy();

    const asset = await fixture.repository.createContentAsset(principal, {
      companyId: company.id,
      type: 'IMAGE',
      title: 'U120B 产线实拍.jpg',
      storageKey: 'assets/u120b.jpg',
      rightsConfirmed: true,
      publicApproved: true,
    } as never);
    const contentRun = await runner.startWorkflow(
      'content_generate',
      {
        companyId: company.id,
        userId: principal.userId,
        format: 'IMAGE',
        platform: 'LINKEDIN',
        audience: 'Grid EPC Engineers',
        targetLanguage: 'English',
        assetIds: [asset.id],
      },
      { tenantId: principal.tenantId },
    );
    expect((await waitRun(contentRun.runId)).status).toBe('completed');
    expect((seenContentProfile?.['profile'] as Record<string, unknown> | undefined)?.['aiExecutionDirectives']).toBeTruthy();

    const reviewRun = await runner.startWorkflow(
      'review_generate',
      { companyId: company.id, userId: principal.userId },
      { tenantId: principal.tenantId },
    );
    expect((await waitRun(reviewRun.runId)).status).toBe('completed');
    expect(seenReviewInput?.['aiDirectives']).toBeTruthy();
  });
});
