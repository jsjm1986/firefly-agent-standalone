import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import type { Principal, Repository } from '../src/db/types.js';

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>): Principal => ({
  ...user.principal,
  role: user.principal.role as Principal['role'],
});

async function seedReport(repository: Repository, principal: Principal, companyId: string) {
  const profileResult = await repository.createProfile(principal, {
    companyId,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'simulated',
    profile: {
      companySummary: { zh: '测试企业摘要' },
      companyIdentity: { businessNature: '工业制造企业' },
      coreProducts: [{ nameZh: '钢化玻璃绝缘子' }],
    },
    claims: [
      { category: 'core_product', claimText: '主营钢化玻璃绝缘子', confidence: 0.9, sensitive: false },
      { category: 'export', claimText: '具备出口资质', confidence: 0.8, sensitive: false },
    ],
  } as never);
  // 批准一条 claim，验证 approvedAtRead 计数
  await repository.decideClaim(principal, profileResult.claims[0]!.id, 'APPROVED');
  const created = await repository.createMarketAnalysis(principal, {
    companyId,
    profileVersionId: profileResult.profile.id,
    modelProvider: 'fake',
    modelName: 'deterministic-demo-v1',
    modelMode: 'simulated',
    scope: { product: '钢化玻璃绝缘子', strategy: 'ICP', regions: ['全球'], buyerSegments: ['电网公司'] },
    analysis: {
      executiveSummary: '测试执行摘要：西班牙与巴西为优先市场。',
      priorityCountries: [
        {
          countryCode: 'ES',
          countryNameZh: '西班牙',
          score: 88,
          rationale: '电网升级场景匹配。',
          demandSignals: ['电网升级信号'],
          entryRequirements: ['核验当地标准'],
          risks: ['模拟风险'],
        },
        {
          countryCode: 'BR',
          countryNameZh: '巴西',
          score: 84,
          rationale: '输电建设场景匹配。',
          demandSignals: ['输电项目信号'],
          entryRequirements: ['核验认证要求'],
          risks: ['时效性待核验'],
        },
      ],
      buyerSegments: [{ segment: '电网公司与输配电运营商', roles: ['采购', '技术'], buyingScenarios: ['电网升级'] }],
      acquisitionPlan: [{ market: '西班牙', targetCount: 40, channels: ['Email', 'LinkedIn'], firstAction: '先验证企业级需求信号' }],
      limitations: ['当前为模拟数据'],
    },
    evidence: [
      {
        evidenceType: 'SIMULATION_NOTICE',
        claim: '演示证据',
        sourceUrl: 'https://example.invalid/evidence',
        sourceTitle: '萤火AI模拟数据标识',
        publishedAt: null,
        sourceTier: 'SECONDARY',
        confidence: 0,
      },
    ],
  });
  return { profileResult, created };
}

describe('市场分析版本列表/详情/导出', () => {
  it('版本列表只含旧维度字段；详情含 analysis/evidence/profileBasis/approvedAtRead', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '市场测试制造有限公司', displayName: '市场测试' });
    const { created } = await seedReport(repository, principal, company.id);

    const list = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/market-analyses`, headers: auth(user.token) });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);
    const row = list.json().items[0];
    expect(Object.keys(row).sort()).toEqual(['createdAt', 'id', 'modelMode', 'profileVersionId', 'scope', 'version']);
    expect(row.version).toBe(1);
    expect(row.scope.product).toBe('钢化玻璃绝缘子');

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/market-analyses/${created.analysis.id}`,
      headers: auth(user.token),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().analysis.id).toBe(created.analysis.id);
    expect(detail.json().evidence).toHaveLength(1);
    expect(detail.json().evidence[0].sourceTitle).toBe('萤火AI模拟数据标识');
    expect(detail.json().profileBasis.version).toBe(1);
    expect(detail.json().approvedAtRead).toBe(1);

    // 跨租户 404；未知版本 404；未知企业 404
    const other = await registerUser(app, 'other@example.com');
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/market-analyses`, headers: auth(other.token) })).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/companies/${company.id}/market-analyses/${created.analysis.id}`,
          headers: auth(other.token),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/companies/${company.id}/market-analyses/11111111-1111-4111-8111-111111111111`,
          headers: auth(user.token),
        })
      ).statusCode,
    ).toBe(404);
    await app.close();
  });

  it('export 返回可打印中文 HTML：封面/国别/证据/结论齐备，支持五种类型', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '市场测试制造有限公司', displayName: '市场测试' });
    const { created } = await seedReport(repository, principal, company.id);

    const exported = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/market-analyses/${created.analysis.id}/export`,
      headers: auth(user.token),
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-type']).toContain('text/html');
    expect(exported.headers['cache-control']).toContain('no-store');
    const html = exported.body;
    expect(html).toContain('全球市场综合分析报告');
    expect(html).toContain('市场测试');
    expect(html).toContain('报告 V1');
    expect(html).toContain('测试执行摘要：西班牙与巴西为优先市场。');
    // 国别数据
    expect(html).toContain('西班牙');
    expect(html).toContain('电网升级信号');
    // 企业能力边界（画像基线）
    expect(html).toContain('工业制造企业');
    expect(html).toContain('钢化玻璃绝缘子');
    // 结论/限制与打印控制
    expect(html).toContain('当前为模拟数据');
    expect(html).toContain('window.print()');
    expect(html).toContain('lang="zh-CN"');

    const competitive = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/market-analyses/${created.analysis.id}/export?type=COMPETITIVE_POSITIONING`,
      headers: auth(user.token),
    });
    expect(competitive.statusCode).toBe(200);
    expect(competitive.body).toContain('竞争格局与差异化定位报告');
    expect(competitive.body).toContain('证据附录');
    expect(competitive.body).toContain('萤火AI模拟数据标识');

    for (const type of ['COUNTRY_PRIORITY', 'BUYER_ICP', 'MARKET_ENTRY']) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/v1/companies/${company.id}/market-analyses/${created.analysis.id}/export?type=${type}`,
        headers: auth(user.token),
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('<html lang="zh-CN">');
    }

    const badType = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/market-analyses/${created.analysis.id}/export?type=NOPE`,
      headers: auth(user.token),
    });
    expect(badType.statusCode).toBe(400);
    const missing = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/market-analyses/11111111-1111-4111-8111-111111111111/export`,
      headers: auth(user.token),
    });
    expect(missing.statusCode).toBe(404);
    const other = await registerUser(app, 'other@example.com');
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/companies/${company.id}/market-analyses/${created.analysis.id}/export`,
          headers: auth(other.token),
        })
      ).statusCode,
    ).toBe(404);
    await app.close();
  });

  it('HTML 转义：企业名/摘要中的尖括号与引号不注入标记', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: 'x<script>alert(1)</script>', displayName: '<b>bold</b>' });
    const { created } = await seedReport(repository, principal, company.id);
    const exported = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/market-analyses/${created.analysis.id}/export`,
      headers: auth(user.token),
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.body).not.toContain('<script>alert(1)</script>');
    expect(exported.body).not.toContain('<b>bold</b>');
    expect(exported.body).toContain('&lt;b&gt;bold&lt;/b&gt;');
    await app.close();
  });
});
