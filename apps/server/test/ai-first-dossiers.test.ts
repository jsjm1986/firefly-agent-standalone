/**
 * 全链路「优先 AI 使用 · 其次人工审核与锁改」回归测试：
 * 验证企业画像契约 + 单条事实锁改、企业经营记忆防覆盖与编辑、
 * 全球市场分国打法、潜在客户单客 AI 档案（含多产品绑定与报价 AI 预填）、
 * 外贸能力评估执行护栏（合规闸门与 8 题同步记忆）以及全链路 System Prompt / 工作流注入。
 */
import { describe, expect, it } from 'vitest';
import type { ChatProvider, ChatRequest, ChatResponse } from '@firefly/harness';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { buildMarketSearchAiContext, buildOutreachReplyAiContext } from '../src/workflows/ai-execution-context.js';
import { saveCompanyMemoryItem } from '../src/workflows/company-memory.js';
import { claimsForCustomer } from '../src/db/profile-facts.js';
import { approvedResearchTerms } from '../src/workflows/procurement-evidence.js';

describe('全链路 AI-First 作业档案体系与锁改闭环', () => {
  it('画像契约与单条事实锁改、记忆防覆盖、分国打法、单客档案与评估护栏全链路生效', async () => {
    const seenRequests: ChatRequest[] = [];
    const provider: ChatProvider = {
      async chat(request: ChatRequest): Promise<ChatResponse> {
        seenRequests.push(request);
        return { content: '已按全链路 AI 作业档案口径执行。', toolCalls: [] };
      },
    };
    const fixture = await createTestApp({}, { chatProvider: provider });
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };

    // 1. 准备多产品企业 + 资料 + 画像事实 + 底价表
    const company = await fixture.repository.createCompany(principal, {
      legalName: '蜀电高压装备科技有限公司',
      displayName: '蜀电高压',
      industry: '输配电设备制造',
    });
    const srcText = '主营钢化玻璃绝缘子 U120B（120kN，HS 85461000）与复合绝缘子 FXBW4，用于 110kV-500kV 高压输电线路。';
    const source = await fixture.repository.createSource(
      principal,
      {
        companyId: company.id,
        kind: 'product_catalog',
        title: '产品与技术手册.pdf',
        mimeType: 'application/pdf',
        sha256: 'sha-ai-first-suite-1',
        extractedText: srcText,
      },
      [srcText],
    );

    const { claims } = await fixture.repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
      profile: {
        coreProducts: [{ nameZh: '钢化玻璃绝缘子 U120B' }, { nameZh: '复合绝缘子 FXBW4' }],
      },
      claims: [
        {
          category: 'PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '钢化玻璃绝缘子 U120B，120kN 标准型',
          evidenceSourceId: source.id,
          evidenceExcerpt: '钢化玻璃绝缘子 U120B',
          confidence: 0.95,
          sensitive: true,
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
          category: 'PRODUCT',
          product: '复合绝缘子 FXBW4',
          claimText: '复合绝缘子 FXBW4',
          evidenceSourceId: source.id,
          evidenceExcerpt: '复合绝缘子 FXBW4',
          confidence: 0.92,
          sensitive: false,
        },
      ],
    });
    const u120bClaim = claims[0]!;

    // 2. 单条事实在线修订：释放 sensitive=false + 改写表述 + 核准 + 锁定
    const patchClaimRes = await fixture.app.inject({
      method: 'PATCH',
      url: `/api/v1/companies/${company.id}/claims/${u120bClaim.id}`,
      headers: auth(user.token),
      payload: {
        claimText: '钢化玻璃绝缘子 U120B（120kN 标准型，符合 IEC 60383 型式试验）',
        sensitive: false,
        locked: true,
        status: 'APPROVED',
      },
    });
    expect(patchClaimRes.statusCode).toBe(200);
    expect(patchClaimRes.json().claim.locked).toBe(true);
    expect(patchClaimRes.json().claim.sensitive).toBe(false);

    // 核准另外两条事实并通过 quick-confirm 写入公开检索词（验证 term/text 兼容修复）
    const qcRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/profile/quick-confirm`,
      headers: auth(user.token),
      payload: {
        approveClaimIds: [claims[1]!.id, claims[2]!.id],
        publicSearchTerms: [{ claimId: u120bClaim.id, term: 'Toughened Glass Insulator U120B' }],
      },
    });
    expect(qcRes.statusCode).toBe(200);
    const allFactsNow = await fixture.repository.listCompanyClaims(principal, company.id);
    const terms = await approvedResearchTerms(fixture.repository, principal, company.id, allFactsNow, '钢化玻璃绝缘子 U120B');
    expect(terms.map((t) => t.text)).toContain('Toughened Glass Insulator U120B');

    // 验证重跑画像（新版本遗漏该事实）不会丢失人工锁定的已核准事实
    const reProfile = await fixture.repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
      profile: { coreProducts: [{ nameZh: '钢化玻璃绝缘子 U120B' }] },
      claims: [
        {
          category: 'APPLICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '用于 110kV-500kV 高压输电线路',
          evidenceSourceId: source.id,
          evidenceExcerpt: '用于 110kV-500kV 高压输电线路',
          confidence: 0.95,
          sensitive: false,
        },
      ],
    });
    expect(reProfile.claims.some((c) => c.locked && c.claimText.includes('IEC 60383 型式试验'))).toBe(true);

    // 3. 企业画像 AI 契约修订与锁改
    const contractPut = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/profile/ai-contract`,
      headers: auth(user.token),
      payload: {
        excludedBuyerSegments: ['无电网资质的日用消费品贸易商'],
        forbiddenClaims: ['严禁对外宣称拥有北美 UL 认证'],
      },
    });
    expect(contractPut.statusCode).toBe(200);
    expect(contractPut.json().contract.aiPromptPreview).toContain('严禁对外宣称拥有北美 UL 认证');

    // 4. 企业经营记忆：人工规则不可被更长的 flush/dream 覆盖，且支持 PUT 编辑与 promptInfo 预览
    const memAdd = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/memory`,
      headers: auth(user.token),
      payload: { category: 'pricing_terms', content: '报价统一用 FOB 上海，不接受 OA 90 天账期。' },
    });
    expect(memAdd.statusCode).toBe(201);
    const memId = memAdd.json().item.id as string;

    // 模拟 flush 尝试塞入一条更长的近似重复文本
    await saveCompanyMemoryItem(fixture.repository, principal, company.id, {
      category: 'pricing_terms',
      content: '报价统一用 FOB 上海，不接受 OA 90 天账期，这是自动压缩顺带提炼的一段更长说明文字。',
      source: 'flush',
    });
    const memGet = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/memory`,
      headers: auth(user.token),
    });
    expect(memGet.statusCode).toBe(200);
    expect(memGet.json().items.find((i: { id: string }) => i.id === memId)?.content).toBe('报价统一用 FOB 上海，不接受 OA 90 天账期。');
    expect(memGet.json().promptInfo.maxChars).toBe(3600);

    const memPut = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/memory/${memId}`,
      headers: auth(user.token),
      payload: { content: '所有出口报价统一 FOB 上海，严禁承诺 OA 90 天赊销。' },
    });
    expect(memPut.statusCode).toBe(200);
    expect(memPut.json().item.content).toContain('严禁承诺 OA 90 天赊销');

    // 5. 产品底价表 + 产品 AI 说明书（验证删除排除词后重编不会复活）
    await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/price-catalog`,
      headers: auth(user.token),
      payload: {
        items: [
          {
            id: 'sku-u120b',
            productName: '钢化玻璃绝缘子 U120B',
            hsCode: '85461000',
            exwUnitPrice: '12.5',
            currency: 'USD',
            unit: '件',
            moq: 500,
            leadTime: '25 天',
            defaultMarginPct: '18',
          },
        ],
      },
    });
    await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/product-specs`,
      headers: auth(user.token),
      payload: {
        productName: '钢化玻璃绝缘子 U120B',
        searchPack: { negativeKeywords: ['玻璃杯', '幕墙玻璃'] },
      },
    });
    // 用户删掉「幕墙玻璃」只留「玻璃杯」
    await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/product-specs`,
      headers: auth(user.token),
      payload: {
        productName: '钢化玻璃绝缘子 U120B',
        searchPack: { negativeKeywords: ['玻璃杯'] },
      },
    });
    const recompiledSpec = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/product-specs/compile`,
      headers: auth(user.token),
      payload: { productName: '钢化玻璃绝缘子 U120B' },
    });
    expect(recompiledSpec.json().spec.searchPack.negativeKeywords).toEqual(['玻璃杯']);

    // 6. 全球市场分国 AI 作业打法（锁定巴西葡语 + 权重 95 + 排除词 + FOB EUR）
    const pbPut = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/markets/playbooks`,
      headers: auth(user.token),
      payload: {
        productName: '钢化玻璃绝缘子 U120B',
        countryCode: 'BR',
        priorityTier: 'P0_FOCUS',
        priorityWeight: 95,
        outreachLanguage: 'Portuguese',
        channelOrder: ['WHATSAPP', 'EMAIL'],
        entryStrategy: '聚焦巴西 230kV 输电 EPC 总包与电网备件直供',
        searchDirectives: {
          localKeywords: ['isolador de vidro temperado 120kN'],
          negativeKeywords: ['vidro arquitetônico'],
          excludedBuyerTypes: ['家装建材店'],
        },
        commercialGuardrails: {
          defaultIncoterm: 'FOB',
          defaultCurrency: 'EUR',
          paymentTerms: '40% T/T deposit',
          certDisclaimer: '仅提供 IEC 60383 型式试验报告，暂未办理巴西本地入网证',
        },
        forbiddenClaims: ['严禁向巴西客户承诺已取得 ANEEL 本地注册'],
      },
    });
    expect(pbPut.statusCode).toBe(200);
    expect(pbPut.json().playbook.aiPromptPreview).toContain('Portuguese');
    const searchCtx = await buildMarketSearchAiContext(fixture.repository, principal, company.id, {
      productName: '钢化玻璃绝缘子 U120B',
      countryCodes: ['BR'],
    });
    expect(searchCtx.negativeKeywords).toContain('vidro arquitetônico');
    expect(searchCtx.negativeKeywords).toContain('玻璃杯');
    expect(searchCtx.aiDirectivesText).toContain('聚焦巴西 230kV 输电 EPC');

    // 7. 潜在客户单客 AI 作业档案（多产品企业手工客户绑定产品 + VIP 批示 + 单客报价覆盖）
    const intake = await fixture.repository.createCustomerIntake(
      principal,
      company.id,
      [
        {
          legalName: 'Energia Brasil Transmissao Ltda',
          countryCode: 'BR',
          domain: 'energiabrasil.example.br',
          buyerType: '电力 EPC 总包商',
        },
      ],
      false,
    );
    const customer = (await fixture.repository.getCustomer(principal, intake[0]!.customerId!))!;
    // 未绑定产品前，多产品企业手工客户拿不到单品事实
    const claimsBeforeBind = claimsForCustomer(await fixture.repository.listCompanyClaims(principal, company.id), customer);
    expect(claimsBeforeBind.some((c) => c.product === '钢化玻璃绝缘子 U120B')).toBe(false);

    const briefPut = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/customers/${customer.id}/ai-brief`,
      headers: auth(user.token),
      payload: {
        fitVerdict: 'HIGH',
        linkedProducts: ['钢化玻璃绝缘子 U120B'],
        autonomyTier: 'APPROVAL_REQUIRED',
        preferredLanguage: 'Portuguese',
        humanReviewNotes: '巴西重点电网总包，首单可安排 5 片免费试样',
        riskRedlines: ['不要提欧美客户案例'],
        pricingOverride: {
          incoterm: 'CIF',
          currency: 'EUR',
          targetMarginPct: '22',
          paymentTerms: '50% T/T deposit, 50% before shipment',
          specialNote: '老客户引荐专项价',
        },
      },
    });
    expect(briefPut.statusCode).toBe(200);
    expect(briefPut.json().brief.aiPromptPreview).toContain('巴西重点电网总包');

    // 绑定产品后，claimsForCustomer 立即恢复命中 U120B 核准事实
    const refreshedCustomer = (await fixture.repository.getCustomer(principal, customer.id))!;
    const claimsAfterBind = claimsForCustomer(await fixture.repository.listCompanyClaims(principal, company.id), refreshedCustomer);
    expect(claimsAfterBind.some((c) => c.product === '钢化玻璃绝缘子 U120B')).toBe(true);

    // 验证全链路下游上下文组装（含强制批示与单客报价覆盖）
    const outreachCtx = await buildOutreachReplyAiContext(fixture.repository, principal, company.id, customer.id);
    expect(outreachCtx.forceApprovalMode).toBe(true);
    expect(outreachCtx.overrideLanguage).toBe('Portuguese');
    expect(outreachCtx.quoteOverrides.term).toBe('CIF');
    expect(outreachCtx.quoteOverrides.currency).toBe('EUR');
    expect(outreachCtx.quoteOverrides.marginPct).toBe('22');
    expect(JSON.stringify(outreachCtx.directivesPayload)).toContain('巴西重点电网总包');
    expect(JSON.stringify(outreachCtx.directivesPayload)).toContain('严禁向巴西客户承诺已取得 ANEEL 本地注册');

    // 验证报价 AI 预填接口应用单客 CIF/EUR/22% 覆盖
    const empty = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/customers/${customer.id}/quote-prefill`,
      headers: auth(user.token),
      payload: {},
    });
    expect(empty.json().error.code).toBe('RFQ_REQUIRED');
    const conv = await fixture.repository.ensureConversation(principal, company.id, customer.id);
    const addr = await fixture.repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: customer.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'CONTACT',
      address: 'buyer@example.com',
      displayName: 'Buyer',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    await fixture.repository.createConversationMessage(principal, {
      companyId: company.id,
      customerId: customer.id,
      conversationId: conv.id,
      channelId: addr.id,
      channelType: 'EMAIL',
      direction: 'INBOUND',
      origin: 'MANUAL_IMPORT',
      originalText: 'Please quote 600 pcs of 钢化玻璃绝缘子 U120B',
      chineseText: '请报价',
      occurredAt: new Date().toISOString(),
    });
    const prefillRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/customers/${customer.id}/quote-prefill`,
      headers: auth(user.token),
      payload: {},
    });
    expect(prefillRes.statusCode).toBe(200);
    expect(prefillRes.json().prefill.term).toBe('CIF');
    expect(prefillRes.json().prefill.currency).toBe('EUR');
    expect(prefillRes.json().prefill.input.pricing.rate).toBe('22');

    // 8. 外贸能力评估执行护栏 + 8 题补充一键同步记忆
    const dirPut = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/trade-assessment/directives`,
      headers: auth(user.token),
      payload: {
        complianceGate: {
          redlineActive: true,
          enforceApprovalMode: true,
          note: '高压敏感项目须人工复核合规许可',
        },
        commercialGuardrails: {
          paymentFloor: '最低 40% T/T 定金，严禁 OA',
        },
      },
    });
    expect(dirPut.statusCode).toBe(200);
    expect(dirPut.json().directives.aiPromptPreview).toContain('高压敏感项目须人工复核合规许可');

    await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/trade-assessment/supplement`,
      headers: auth(user.token),
      payload: {
        financeRiskReadiness: 'TIGHT',
        capacitySpare: 'AMPLE_FLEXIBLE',
        certificationsNote: '已具备 ISO 9001 与 IEC 60383 型式试验报告',
      },
    });
    const syncMemRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/trade-assessment/sync-memory`,
      headers: auth(user.token),
      payload: {},
    });
    expect(syncMemRes.statusCode).toBe(200);
    expect(syncMemRes.json().syncedCount).toBeGreaterThanOrEqual(3);

    // 9. 验证主对话 System Prompt 完整注入 5 大 AI 作业档案
    const threadRes = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'main', reuse: true },
    });
    const threadId = threadRes.json().thread.id as string;
    const msgRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${threadId}/messages`,
      headers: auth(user.token),
      payload: { content: '核对一下巴西市场的打法和红线' },
    });
    await fixture.app.runtime.waitForRun(msgRes.json().run.id as string, { timeoutMs: 3000 });
    const sysPrompt = seenRequests.at(-1)?.messages[0]?.content ?? '';
    expect(sysPrompt).toContain('企业画像 AI 作业契约');
    expect(sysPrompt).toContain('严禁对外宣称拥有北美 UL 认证');
    expect(sysPrompt).toContain('给 AI 用的产品作业说明书');
    expect(sysPrompt).toContain('全球市场分国 AI 作业打法');
    expect(sysPrompt).toContain('外贸能力评估 AI 执行护栏');
    expect(sysPrompt).toContain('高压敏感项目须人工复核合规许可');

    await fixture.app.close();
  });
});
