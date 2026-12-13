/**
 * 跨行业「给 AI 用的产品作业说明书」（PRODUCT_AI_SPEC）回归测试：
 * 1. 硬件制造业产品自动联动价目表（HS/底价/MOQ）与核准事实生成基线；
 * 2. 软件/专业服务企业自动识别 SOFTWARE_SERVICE，不强求 HS 税号；
 * 3. 用户手工修订并锁定的负向排除词、禁说红线与动态规格在重新编译后完整保留；
 * 4. 说明书自动注入对话 System Prompt，并支持 prompt-preview 透明预览。
 */
import { describe, expect, it } from 'vitest';
import type { ChatProvider, ChatRequest, ChatResponse } from '@firefly/harness';
import { createTestApp, registerUser, auth } from './helpers/app.js';

describe('给 AI 用的跨行业产品作业说明书（PRODUCT_AI_SPEC）', () => {
  it('支持制造品与软件服务跨行业自适应、用户锁改保护及 System Prompt 注入', async () => {
    const seenRequests: ChatRequest[] = [];
    const provider: ChatProvider = {
      async chat(request: ChatRequest): Promise<ChatResponse> {
        seenRequests.push(request);
        return { content: '已按产品 AI 说明书口径核对完成。', toolCalls: [] };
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

    // 1) 制造类企业 + 资料 + 核准产品/用途/规格事实 + 底价表
    const mfg = await fixture.repository.createCompany(principal, {
      legalName: '川渝电力装备有限公司',
      displayName: '川渝电力',
      industry: '输配电设备制造',
    });
    const mfgText = '钢化玻璃绝缘子 U120B，额定机电破坏负荷 120kN，符合 IEC 60383，用于 110kV-500kV 高压输电线路。';
    const source = await fixture.repository.createSource(
      principal,
      {
        companyId: mfg.id,
        kind: 'product_catalog',
        title: 'U120B 绝缘子技术手册.pdf',
        mimeType: 'application/pdf',
        sha256: 'test-sha-mfg-u120b',
        extractedText: mfgText,
      },
      [mfgText],
    );
    const { claims } = await fixture.repository.createProfile(principal, {
      companyId: mfg.id,
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
      profile: {
        coreProducts: [{ nameZh: '钢化玻璃绝缘子 U120B' }],
        idealBuyers: [{ segment: '110kV 电网 EPC 总包' }],
      },
      claims: [
        {
          category: 'PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '钢化玻璃绝缘子 U120B',
          evidenceSourceId: source.id,
          evidenceExcerpt: '钢化玻璃绝缘子 U120B',
          confidence: 0.95,
        },
        {
          category: 'APPLICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '用于海外 110kV-500kV 高压输电线路建设与电网运维',
          evidenceSourceId: source.id,
          evidenceExcerpt: '用于 110kV-500kV 高压输电线路',
          confidence: 0.95,
        },
        {
          category: 'SPEC',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '额定机电破坏负荷：120kN，执行标准 IEC 60383',
          evidenceSourceId: source.id,
          evidenceExcerpt: '额定机电破坏负荷 120kN，符合 IEC 60383',
          confidence: 0.95,
        },
      ],
    });
    for (const c of claims) {
      await fixture.repository.decideClaim(principal, c.id, 'APPROVED', undefined, mfg.id);
    }
    expect(claims).toHaveLength(3);

    const priceRes = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${mfg.id}/price-catalog`,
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
            defaultMarginPct: '20',
          },
        ],
      },
    });
    expect(priceRes.statusCode).toBe(200);

    // 读取基线 AI 产品说明书
    const listRes = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${mfg.id}/product-specs`,
      headers: auth(user.token),
    });
    expect(listRes.statusCode).toBe(200);
    const baseline = listRes.json().specs[0];
    expect(baseline.productName).toBe('钢化玻璃绝缘子 U120B');
    expect(baseline.offeringMode).toBe('STANDARD_GOODS');
    expect(baseline.searchPack.hsCodes).toContain('85461000');
    expect(baseline.readiness.canAutoQuote).toBe(true);
    expect(baseline.aiPromptPreview).toContain('产品 AI 作业说明书');

    // 手工修订：加入负向排除词、禁说红线与锁定行业规格
    const putRes = await fixture.app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${mfg.id}/product-specs`,
      headers: auth(user.token),
      payload: {
        productName: '钢化玻璃绝缘子 U120B',
        searchPack: {
          englishNames: ['Tempered Glass Insulator U120B'],
          negativeKeywords: ['玻璃杯', '建筑幕墙玻璃', '家装玻璃'],
        },
        buyerIcp: {
          disqualifiers: ['无高压电网资质的日用消费品贸易商'],
        },
        proofAndRedlines: {
          redlines: ['暂不具备 UL 认证，严禁对北美客户承诺 UL'],
        },
        dynamicSpecs: [
          {
            id: 'lock-1',
            group: '电气性能',
            label: '最小爬电距离',
            value: '320mm（IEC 60383）',
            aiUsage: ['TECH_REPLY', 'BUYER_MATCH'],
            verifiable: true,
            locked: true,
          },
        ],
      },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().spec.searchPack.negativeKeywords).toContain('玻璃杯');
    expect(putRes.json().spec.proofAndRedlines.redlines).toContain('暂不具备 UL 认证，严禁对北美客户承诺 UL');

    // 重新编译：验证用户锁定的排除词、红线与动态参数完整保留不被冲掉
    const compileRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${mfg.id}/product-specs/compile`,
      headers: auth(user.token),
      payload: { productName: '钢化玻璃绝缘子 U120B' },
    });
    expect(compileRes.statusCode).toBe(200);
    const recompiled = compileRes.json().spec;
    expect(recompiled.searchPack.negativeKeywords).toContain('玻璃杯');
    expect(recompiled.proofAndRedlines.redlines).toContain('暂不具备 UL 认证，严禁对北美客户承诺 UL');
    expect(recompiled.dynamicSpecs.some((d: { label: string; locked?: boolean }) => d.label === '最小爬电距离' && d.locked)).toBe(true);

    // 验证 System Prompt 自动注入了给 AI 用的产品说明书（含防偏词与红线）
    const threadRes = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: mfg.id, kind: 'main', reuse: true },
    });
    const threadId = threadRes.json().thread.id as string;
    const msgRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${threadId}/messages`,
      headers: auth(user.token),
      payload: { content: '帮我核对一下 U120B 对北美客户的口径' },
    });
    await fixture.app.runtime.waitForRun(msgRes.json().run.id as string, { timeoutMs: 3000 });
    const sysPrompt = seenRequests.at(-1)?.messages[0]?.content ?? '';
    expect(sysPrompt).toContain('给 AI 用的产品作业说明书');
    expect(sysPrompt).toContain('排除词：玻璃杯');
    expect(sysPrompt).toContain('暂不具备 UL 认证');

    // 2) 软件/服务类企业：自动识别 SOFTWARE_SERVICE，不要求 HS 税号
    const saas = await fixture.repository.createCompany(principal, {
      legalName: '云智工业软件有限公司',
      displayName: '云智软件',
      industry: '工业 SaaS 软件服务',
    });
    const saasText = '工业设备预测性维护 SaaS 平台，提供 REST API 与私有化部署技术服务，面向离散制造工厂。';
    const saasSrc = await fixture.repository.createSource(
      principal,
      {
        companyId: saas.id,
        kind: 'profile',
        title: 'MES 云平台介绍.md',
        mimeType: 'text/markdown',
        sha256: 'test-sha-saas-mes',
        extractedText: saasText,
      },
      [saasText],
    );
    const { claims: saasClaims } = await fixture.repository.createProfile(principal, {
      companyId: saas.id,
      modelProvider: 'test',
      modelName: 'test',
      modelMode: 'live',
      profile: { coreProducts: [{ nameZh: '预测性维护 SaaS 平台' }] },
      claims: [
        {
          category: 'PRODUCT',
          product: '预测性维护 SaaS 平台',
          claimText: '预测性维护 SaaS 平台',
          evidenceSourceId: saasSrc.id,
          evidenceExcerpt: '预测性维护 SaaS 平台',
          confidence: 0.95,
        },
      ],
    });
    for (const c of saasClaims) {
      await fixture.repository.decideClaim(principal, c.id, 'APPROVED', undefined, saas.id);
    }
    const saasList = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${saas.id}/product-specs`,
      headers: auth(user.token),
    });
    expect(saasList.statusCode).toBe(200);
    const saasSpec = saasList.json().specs[0];
    expect(saasSpec.offeringMode).toBe('SOFTWARE_SERVICE');
    expect(saasSpec.aiPromptPreview).not.toContain('HS 税号');

    await fixture.app.close();
  });
});
