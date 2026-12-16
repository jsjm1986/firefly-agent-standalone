/**
 * 潜在客户多源权威情报与定期/即时保鲜回归测试：
 * 1. T1（GLEIF LEI + 控股母公司 + Wikidata + 欧盟 TED 招采反查）+ T2（RDAP 域龄 + DNS MX/SPF/DMARC + 官网关键路径深抓）+ T4（公开新闻 RSS）；
 * 2. 权威分计算、新增渠道自动落库、自动反哺 BUYER_AI_BRIEF.hookPoints（且绝不覆盖人工锁改字段）；
 * 3. 注销企业 / 无 MX 域名高危风险自动识别并强制触发 buildOutreachReplyAiContext.forceApprovalMode；
 * 4. 分层新鲜度判定（VIP 7天 / ACTIVE 14天 / DORMANT 30天）与过期批量刷新排序；
 * 5. 数据源矩阵接口与 REST 刷新接口全通。
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { testEnv } from '../src/env.js';
import {
  computeFreshness,
  getBuyerIntelligence,
  refreshBuyerIntelligence,
  refreshStaleCustomersBatch,
} from '../src/workflows/buyer-intelligence.js';
import { buildOutreachReplyAiContext } from '../src/workflows/ai-execution-context.js';
import { updateBuyerAiBrief } from '../src/workflows/buyer-ai-brief.js';

function makeMockFetch(mode: 'healthy' | 'inactive_no_mx'): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    if (url.includes('api.gleif.org/api/v1/lei-records') && url.includes('parent-lei')) {
      return jsonRes({
        data: { attributes: { entity: { legalName: { name: 'NordGrid Energy Holding AG' } } } },
      });
    }
    if (url.includes('api.gleif.org/api/v1/lei-records')) {
      return jsonRes({
        data: [
          {
            id: '529900T8BM49AURSDO55',
            attributes: {
              lei: '529900T8BM49AURSDO55',
              entity: {
                legalName: { name: 'NordGrid Transmission GmbH' },
                status: mode === 'inactive_no_mx' ? 'INACTIVE' : 'ACTIVE',
                jurisdiction: 'DE',
                registeredAs: 'HRB 123456',
                registeredAt: { id: 'RA000242' },
                legalAddress: { addressLines: ['Netzstrasse 10'], city: 'Berlin', postalCode: '10115', country: 'DE' },
              },
            },
            relationships: {
              'ultimate-parent': {
                links: { 'lei-record': 'https://api.gleif.org/api/v1/lei-records/parent-lei' },
              },
            },
          },
        ],
      });
    }
    if (url.includes('wikidata.org/w/api.php') && url.includes('wbsearchentities')) {
      return jsonRes({
        search: [{ id: 'Q999111', label: 'NordGrid Transmission', description: 'German power transmission company' }],
      });
    }
    if (url.includes('wikidata.org/w/api.php') && url.includes('wbgetentities')) {
      return jsonRes({
        entities: {
          Q999111: {
            id: 'Q999111',
            descriptions: { en: { value: 'German high-voltage grid company' } },
            claims: {
              P856: [{ mainsnak: { datavalue: { value: 'https://nordgrid.example.de' } } }],
              P571: [{ mainsnak: { datavalue: { value: { time: '+1998-01-01T00:00:00Z' } } } }],
              P1128: [{ mainsnak: { datavalue: { value: { amount: '+4200' } } } }],
            },
          },
        },
      });
    }
    if (url.includes('api.ted.europa.eu/v3/notices/search')) {
      return jsonRes({
        notices: [
          {
            'publication-number': '2026-112233',
            'notice-title': { eng: 'Supply of 220kV Toughened Glass Insulators for North Corridor' },
            'publication-date': '2026-12-01',
            'deadline-receipt-tender-date-lot': '2027-01-15',
          },
        ],
      });
    }
    if (url.includes('rdap.org/domain/')) {
      return jsonRes({
        events: [{ eventAction: 'registration', eventDate: '2005-03-14T00:00:00Z' }],
        entities: [{ roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'DENIC eG']]] }],
      });
    }
    if (url.includes('news.google.com/rss/search')) {
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><rss><channel><item><title>NordGrid Transmission launches 380kV grid expansion project - Reuters</title><link>https://reuters.com/nordgrid-380kv</link><pubDate>Thu, 10 Dec 2026 08:00:00 GMT</pubDate><source url="https://reuters.com">Reuters</source></item></channel></rss>`,
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }
    if (url.includes('efts.sec.gov')) {
      return jsonRes({ hits: { hits: [] } });
    }
    // HTTPS head/get probe
    if (url.startsWith('https://nordgrid.example.de')) {
      return new Response('ok', { status: mode === 'inactive_no_mx' ? 503 : 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('潜在客户多源权威情报与定期/即时保鲜闭环', () => {
  it('T1-T4 聚合核验、自动反哺 AI 档案（保护锁改）、渠道补全与风险强制人工审批', async () => {
    const fixture = await createTestApp();
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };

    const company = await fixture.repository.createCompany(principal, {
      legalName: '华电绝缘子实业有限公司',
      displayName: '华电绝缘子',
      industry: '输配电设备制造',
    });
    const intake = await fixture.repository.createCustomerIntake(
      principal,
      company.id,
      [
        {
          legalName: 'NordGrid Transmission GmbH',
          countryCode: 'DE',
          buyerType: '电网运营商',
        },
      ],
      false,
    );
    const customerId = intake[0]!.customerId!;

    // 1. 验证数据源状态矩阵接口
    const srcRes = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/intelligence/sources`,
      headers: auth(user.token),
    });
    expect(srcRes.statusCode).toBe(200);
    const sources = srcRes.json().sources as Array<{ key: string; configured: boolean; requiresKey: boolean }>;
    expect(sources.find((s) => s.key === 'gleif_lei')?.configured).toBe(true);
    expect(sources.find((s) => s.key === 'rdap_dns')?.configured).toBe(true);
    expect(sources.find((s) => s.key === 'uk_companies_house')?.requiresKey).toBe(true);

    // 2. 首次健康刷新（不带初始域名，检验 T1 Wikidata 补全官网 + T1 GLEIF/TED + T2 RDAP/MX/官网深抓 + T4 新闻）
    const healthyDeps = {
      repository: fixture.repository,
      env: testEnv(),
      fetchFn: makeMockFetch('healthy'),
      dnsResolver: {
        resolveMx: async () => [{ exchange: 'nordgrid-de.mail.protection.outlook.com', priority: 10 }],
        resolveTxt: async (host: string) =>
          host.startsWith('_dmarc.') ? [['v=DMARC1; p=quarantine']] : [['v=spf1 include:spf.protection.outlook.com -all']],
      },
      websiteReader: {
        async fetch(url: string) {
          if (url.includes('/suppliers')) {
            return {
              title: 'NordGrid Supplier Registration & Tender Portal',
              canonicalUrl: 'https://nordgrid.example.de/suppliers',
              text: 'For insulator tenders please contact procurement@nordgrid.example.de or visit https://www.linkedin.com/company/nordgrid-transmission',
              warnings: [],
              links: [],
            };
          }
          return {
            title: 'NordGrid Transmission Official Site',
            canonicalUrl: 'https://nordgrid.example.de/',
            text: 'Welcome to NordGrid Transmission GmbH Berlin.',
            warnings: [],
            links: [{ url: 'https://nordgrid.example.de/suppliers', label: 'Suppliers & Procurement Portal' }],
          };
        },
      },
    };

    const res1 = await refreshBuyerIntelligence(healthyDeps, principal, company.id, customerId, { trigger: 'manual' });
    expect(res1.dossier.authorityScore).toBeGreaterThanOrEqual(85);
    expect(res1.dossier.highestTier).toBe('T1_OFFICIAL');
    expect(res1.dossier.entity.lei).toBe('529900T8BM49AURSDO55');
    expect(res1.dossier.entity.ultimateParent).toBe('NordGrid Energy Holding AG');
    expect(res1.dossier.domain).toBe('nordgrid.example.de');
    expect(res1.dossier.domainHealth?.mailProvider).toBe('Microsoft 365 / Outlook');
    expect(res1.dossier.domainHealth?.domainAgeYears).toBeGreaterThan(15);
    expect(res1.dossier.supplierPortals.length).toBe(1);
    expect(res1.dossier.procurementSignals.some((p) => p.id === 'ted:2026-112233')).toBe(true);
    expect(res1.dossier.recentNews.some((n) => n.title.includes('380kV grid expansion'))).toBe(true);
    expect(res1.addedChannels).toBeGreaterThanOrEqual(2); // procurement@ + linkedin

    // 校验已自动补全权威 WEBSITE 渠道与新发现的采购邮箱渠道
    const channels = await fixture.repository.listCustomerChannels(principal, customerId);
    expect(
      channels.some((c) => c.type === 'WEBSITE' && c.address === 'https://nordgrid.example.de' && c.verificationStatus === 'VERIFIED'),
    ).toBe(true);
    expect(
      channels.some((c) => c.type === 'EMAIL' && c.address === 'procurement@nordgrid.example.de' && c.verificationStatus === 'UNVERIFIED'),
    ).toBe(true);

    // 同一公开地址后来获得商业库核验时保留原始渠道 ID。
    const before = channels.find((c) => c.address === 'procurement@nordgrid.example.de')!;
    await refreshBuyerIntelligence(
      {
        ...healthyDeps,
        enrichmentClient: {
          async enrichDomain() {
            return [
              {
                email: before.address,
                verified: true,
                source: 'HUNTER' as const,
                fullName: 'Procurement',
                jobTitle: 'Purchasing',
                isRoleEmail: true,
              },
            ];
          },
        },
      },
      principal,
      company.id,
      customerId,
      { trigger: 'manual' },
    );
    expect(
      (await fixture.repository.listCustomerChannels(principal, customerId)).filter((c) => c.address === before.address),
    ).toMatchObject([{ id: before.id, verificationStatus: 'VERIFIED' }]);

    // 校验已自动反哺 BUYER_AI_BRIEF.hookPoints 与 buildOutreachReplyAiContext
    const aiCtx1 = await buildOutreachReplyAiContext(fixture.repository, principal, company.id, customerId);
    expect(aiCtx1.buyerBrief.hookPoints.some((h) => h.includes('220kV Toughened Glass Insulators'))).toBe(true);
    expect(aiCtx1.directivesPayload['authoritativeBuyerIntelligence']).toBeTruthy();
    expect(aiCtx1.forceApprovalMode).toBe(false);

    // 3. 人工锁定 hookPoints 后再次刷新：绝不覆盖人工锁定的 hookPoints！
    await updateBuyerAiBrief(fixture.repository, principal, company.id, customerId, {
      hookPoints: ['[老板锁定] 仅谈 U160BP 防污型样本'],
    });

    // 模拟下次刷新检出企业注销 + 无 MX 域名 -> 必须触发风险预警 & 强制人工批示！
    const riskyDeps = {
      ...healthyDeps,
      fetchFn: makeMockFetch('inactive_no_mx'),
      dnsResolver: {
        resolveMx: async () => [],
        resolveTxt: async () => [],
      },
    };
    const res2 = await refreshBuyerIntelligence(riskyDeps, principal, company.id, customerId, { trigger: 'scheduled' });
    expect(res2.dossier.entity.entityStatus).toBe('INACTIVE');
    expect(res2.dossier.authorityScore).toBeLessThanOrEqual(25);
    expect(res2.changes.some((c) => c.kind === 'ENTITY_INACTIVE_RISK' && c.severity === 'HIGH')).toBe(true);
    expect(res2.changes.some((c) => c.kind === 'DOMAIN_RISK' && c.severity === 'HIGH')).toBe(true);

    const aiCtx2 = await buildOutreachReplyAiContext(fixture.repository, principal, company.id, customerId);
    expect(aiCtx2.buyerBrief.hookPoints).toEqual(['[老板锁定] 仅谈 U160BP 防污型样本']);
    expect(aiCtx2.forceApprovalMode).toBe(true);
    expect(aiCtx2.forceApprovalReason).toContain('状态异常/注销');
  });

  it('分层新鲜度计算（7/14/30 天）与过期批量刷新优先级排序', async () => {
    const now = Date.parse('2026-12-13T12:00:00Z');
    expect(computeFreshness(null, 7, now).freshnessStatus).toBe('NEVER_CHECKED');
    expect(computeFreshness('2026-12-12T12:00:00Z', 7, now).freshnessStatus).toBe('FRESH');
    expect(computeFreshness('2026-12-07T12:00:00Z', 7, now).freshnessStatus).toBe('AGING');
    expect(computeFreshness('2026-12-05T12:00:00Z', 7, now).freshnessStatus).toBe('STALE');

    const fixture = await createTestApp();
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };
    const company = await fixture.repository.createCompany(principal, {
      legalName: '川电测试集团',
      displayName: '川电测试',
      industry: '输配电设备制造',
    });

    const rows = await fixture.repository.createCustomerIntake(
      principal,
      company.id,
      [
        { legalName: 'Dormant Buyer Co', countryCode: 'MY', buyerType: '贸易商' },
        { legalName: 'VIP Grid Operator GmbH', countryCode: 'DE', buyerType: '电网运营商' },
      ],
      false,
    );
    const dormantId = rows[0]!.customerId!;
    const vipId = rows[1]!.customerId!;
    await fixture.repository.updateCustomer(principal, dormantId, { status: 'NURTURING' });
    await fixture.repository.updateCustomer(principal, vipId, { status: 'ACTIVE' });

    // 批量刷新限额=1 时，VIP（7天层）必须排在休眠客户（30天层）之前优先刷新！
    const batch = await refreshStaleCustomersBatch(
      {
        repository: fixture.repository,
        env: testEnv(),
        fetchFn: makeMockFetch('healthy'),
        dnsResolver: { resolveMx: async () => [], resolveTxt: async () => [] },
      },
      principal,
      company.id,
      { onlyStale: true, limit: 1, trigger: 'scheduled', dailyCap: 5 },
    );
    expect(batch.refreshed).toBe(1);
    expect(batch.results[0]!.customerId).toBe(vipId);

    const vipIntel = await getBuyerIntelligence(fixture.repository, principal, company.id, vipId);
    const dormantIntel = await getBuyerIntelligence(fixture.repository, principal, company.id, dormantId);
    expect(vipIntel.cadenceTier).toBe('VIP');
    expect(vipIntel.refreshCadenceDays).toBe(7);
    expect(vipIntel.freshnessStatus).toBe('FRESH');
    expect(dormantIntel.cadenceTier).toBe('DORMANT');
    expect(dormantIntel.refreshCadenceDays).toBe(30);
    expect(dormantIntel.freshnessStatus).toBe('NEVER_CHECKED');
  });
});
