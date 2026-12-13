/**
 * 跨行业 × 全球任意国家潜在客户发现引擎全链路回归测试：
 * 1. 5 大业务形态 × 5 大洲（德医疗 / 墨汽配OEM / 沙高压电网 / 日茶饮消费品 / 美工业AI SaaS）动态通道与本地语种规划；
 * 2. 并行全球权威种子拉取（GLEIF LEI 按国×行业 + Wikidata + SEC EDGAR + Google News RSS），含金融基金噪音剔除与 negativeKeywords 过滤；
 * 3. 发现即验真（verifyDiscoveryLeadsWithAuthority）：T1 LEI + MX + www. 回退 HTTPS 存活核验与优先级排序；
 * 4. 单客官网探测（probeBuyerAuthoritativeSources）裸域失败自动回退 https://www.{domain} 并在官网深抓复用；
 * 5. 世界银行 & 欧盟 TED 跨行业中文映射与多词匹配泛化；
 * 6. REST API (`POST /intelligence/global-discovery-plan`) 与聊天工具 (`global_buyer_discovery_scan`) 端到端验证。
 */
import { describe, expect, it } from 'vitest';
import {
  OpenAiModelGateway,
  buildGlobalDiscoveryPlan,
  createDeepSeekWebTools,
  createPublicProcurement,
  harvestGlobalBuyerSeeds,
  probeBuyerAuthoritativeSources,
  verifyDiscoveryLeadsWithAuthority,
  type BuyerWebsiteReader,
  type DeepSeekWebTools,
} from '@firefly/domain';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { createServerTools } from '../src/tools/index.js';
import { testEnv } from '../src/env.js';

function makeGlobalMockFetch(): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    if (url.includes('api.gleif.org/api/v1/lei-records')) {
      return jsonRes({
        data: [
          {
            id: '529900MEDGERMANY0001',
            attributes: {
              lei: '529900MEDGERMANY0001',
              entity: {
                legalName: { name: 'KARL STORZ SE & Co. KG' },
                status: 'ACTIVE',
                jurisdiction: 'DE',
                registeredAs: 'HRA 720512',
                legalAddress: { city: 'Tuttlingen', country: 'DE' },
              },
            },
          },
          {
            id: '529900NOISEFUND00002',
            attributes: {
              lei: '529900NOISEFUND00002',
              entity: {
                legalName: { name: 'DEUTSCHE MEDICAL EQUITY FUND SICAV' },
                status: 'ACTIVE',
                jurisdiction: 'DE',
                legalAddress: { city: 'Frankfurt', country: 'DE' },
              },
            },
          },
          {
            id: '529900NEGKEYWORD0003',
            attributes: {
              lei: '529900NEGKEYWORD0003',
              entity: {
                legalName: { name: 'Veterinary Pet Diagnostics GmbH' },
                status: 'ACTIVE',
                jurisdiction: 'DE',
                legalAddress: { city: 'Munich', country: 'DE' },
              },
            },
          },
        ],
      });
    }

    if (url.includes('wikidata.org/w/api.php') && url.includes('list=search')) {
      return jsonRes({
        query: {
          search: [{ title: 'Q651234' }],
        },
      });
    }
    if (url.includes('wikidata.org/w/api.php') && url.includes('wbsearchentities')) {
      return jsonRes({
        search: [
          {
            id: 'Q651234',
            label: 'Draegerwerk AG',
            description: 'German medical and safety technology manufacturer',
          },
        ],
      });
    }
    if (url.includes('wikidata.org/w/api.php') && url.includes('wbgetentities')) {
      return jsonRes({
        entities: {
          Q651234: {
            id: 'Q651234',
            labels: { en: { value: 'Draegerwerk AG' } },
            descriptions: { en: { value: 'German medical and safety technology manufacturer' } },
            claims: {
              P856: [{ mainsnak: { datavalue: { value: 'https://www.draeger.com/' } } }],
              P1128: [{ mainsnak: { datavalue: { value: { amount: '+16000' } } } }],
            },
          },
        },
      });
    }

    if (url.includes('efts.sec.gov/LATEST/search-index')) {
      return jsonRes({
        hits: {
          hits: [
            {
              _source: {
                display_names: ['COGNEX CORP (CGNX) (CIK 0000851205)'],
                ciks: ['0000851205'],
                file_date: '2026-02-20',
                form: '10-K',
              },
            },
          ],
        },
      });
    }

    if (url.includes('news.google.com/rss/search')) {
      const xml = `<?xml version="1.0" encoding="UTF-8"?><rss><channel>
        <item>
          <title>German hospital group expands surgical monitoring procurement - MedTech Europe</title>
          <link>https://medtech.example.de/news/hospital-procurement-2026</link>
          <pubDate>Tue, 08 Dec 2026 09:00:00 GMT</pubDate>
          <source>MedTech Europe</source>
        </item>
      </channel></rss>`;
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }

    // 模拟真实大企业场景：裸域 https://tnb.com.my 拒绝连接，必须回退 https://www.tnb.com.my/
    if (url === 'https://tnb.com.my' || url === 'https://tnb.com.my/') {
      throw new TypeError('connect ECONNREFUSED tnb.com.my');
    }
    if (url.startsWith('https://www.tnb.com.my')) {
      return new Response('<html><title>Tenaga Nasional Berhad</title></html>', { status: 200 });
    }
    if (url.startsWith('https://karlstorz.com') || url.startsWith('https://www.karlstorz.com')) {
      return new Response('ok', { status: 200 });
    }
    if (url.startsWith('https://rdap.org/domain/')) {
      return jsonRes({
        events: [{ eventAction: 'registration', eventDate: '1997-04-02T00:00:00Z' }],
      });
    }

    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('跨行业 × 全球各国精准找客与发现即验真引擎', () => {
  it('按 5 大行业形态 × 5 大洲国家动态路由通道、本地语种与检索词（零单一行业硬编码残留）', () => {
    const deMedical = buildGlobalDiscoveryPlan({
      productName: '医用超声影像监护仪',
      offeringMode: 'STANDARD_GOODS',
      industryLabel: '医疗器械与诊断设备',
      countryCode: 'DE',
      negativeKeywords: ['veterinary', 'pet'],
    });
    expect(deMedical.languageCode).toBe('de');
    expect(deMedical.languageName).toBe('Deutsch');
    expect(deMedical.usePublicProcurement).toBe(true);
    expect(deMedical.recommendedChannels.some((c) => c.key === 'local_distributor_web')).toBe(true);
    expect(deMedical.localizedQueries.some((q) => /Großhändler|Fachhandel|Medizin|Germany/i.test(q))).toBe(true);
    expect(deMedical.localizedQueries.some((q) => q.includes('-"veterinary"'))).toBe(true);

    const mxOem = buildGlobalDiscoveryPlan({
      productName: '汽车精密冲压结构件',
      offeringMode: 'CUSTOM_OEM',
      industryLabel: '汽车零部件 OEM 定制',
      countryCode: 'MX',
    });
    expect(mxOem.languageCode).toBe('es');
    expect(mxOem.usePublicProcurement).toBe(false);
    expect(mxOem.recommendedChannels.some((c) => c.key === 'oem_manufacturer_web')).toBe(true);
    expect(mxOem.recommendedChannels.some((c) => c.key === 'public_procurement_portals')).toBe(false);

    const saEpc = buildGlobalDiscoveryPlan({
      productName: '高压开关柜成套设备',
      offeringMode: 'ENGINEERING_PROJECT',
      industryLabel: '输配电工程成套',
      countryCode: 'SA',
    });
    expect(saEpc.languageCode).toBe('ar');
    expect(saEpc.usePublicProcurement).toBe(true);
    expect(saEpc.recommendedChannels[0]?.key).toBe('public_procurement_portals');
    expect(saEpc.recommendedChannels.some((c) => c.key === 'epc_supplier_portals')).toBe(true);

    const jpConsumer = buildGlobalDiscoveryPlan({
      productName: '有机抹茶植物茶饮',
      offeringMode: 'CONSUMER_GOODS',
      industryLabel: '食品与快消茶饮',
      countryCode: 'JP',
    });
    expect(jpConsumer.languageCode).toBe('ja');
    expect(jpConsumer.usePublicProcurement).toBe(false);
    expect(jpConsumer.recommendedChannels.some((c) => c.key === 'local_distributor_web')).toBe(true);
    expect(jpConsumer.localizedQueries.some((q) => /輸入商|卸売|代理店/.test(q))).toBe(true);

    const usSaas = buildGlobalDiscoveryPlan({
      productName: '工业视觉质检 AI SaaS 平台',
      offeringMode: 'SOFTWARE_SERVICE',
      industryLabel: '工业软件与 AI 视觉',
      countryCode: 'US',
    });
    expect(usSaas.languageCode).toBe('en');
    expect(usSaas.usePublicProcurement).toBe(false);
    expect(usSaas.recommendedChannels.some((c) => c.key === 'sec_edgar_industry')).toBe(true);
    expect(usSaas.recommendedChannels.some((c) => c.key === 'enterprise_saas_web')).toBe(true);
  });

  it('并行拉取 GLEIF/Wikidata/SEC/新闻种子，自动剔除金融基金噪音与 negativeKeywords，并对候选买家执行发现期权威验真与重排', async () => {
    const fetchFn = makeGlobalMockFetch();

    const deHarvest = await harvestGlobalBuyerSeeds(
      {
        productName: '医用超声影像监护仪',
        offeringMode: 'STANDARD_GOODS',
        industryLabel: '医疗器械',
        countryCode: 'DE',
        negativeKeywords: ['veterinary'],
      },
      { fetchFn },
    );

    // 保留真实医疗企业，剔除基金 SICAV 与 negativeKeywords 命中的 Veterinary 企业
    expect(deHarvest.seeds.some((s) => s.legalName === 'KARL STORZ SE & Co. KG' && s.lei === '529900MEDGERMANY0001')).toBe(true);
    expect(deHarvest.seeds.some((s) => s.legalName === 'Draegerwerk AG' && s.domain === 'draeger.com')).toBe(true);
    expect(deHarvest.seeds.some((s) => /FUND SICAV/i.test(s.legalName))).toBe(false);
    expect(deHarvest.seeds.some((s) => /Veterinary/i.test(s.legalName))).toBe(false);
    expect(deHarvest.newsSignals.length).toBe(1);
    expect(deHarvest.publicEvidence.length).toBeGreaterThanOrEqual(3);

    // 美国 SaaS 命中 SEC EDGAR
    const usHarvest = await harvestGlobalBuyerSeeds(
      {
        productName: 'Industrial Vision Inspection AI SaaS',
        offeringMode: 'SOFTWARE_SERVICE',
        industryLabel: 'Machine Vision Software',
        countryCode: 'US',
      },
      { fetchFn },
    );
    expect(usHarvest.seeds.some((s) => s.legalName.includes('COGNEX') && s.registrationId === 'CIK 0000851205')).toBe(true);

    // 发现期权威核验 + 排序：ACTIVE T1+MX+HTTPS 排第一，裸域 www. 回退生效，INACTIVE 注销主体排最后
    const verifiedLeads = await verifyDiscoveryLeadsWithAuthority(
      [
        { legalName: 'Dissolved Ghost GmbH', countryCode: 'DE', domain: 'dead.invalid', profile: {} },
        { legalName: 'Tenaga Nasional Berhad', countryCode: 'MY', domain: 'tnb.com.my', profile: {} },
        { legalName: 'Karl Storz SE & Co. KG', countryCode: 'DE', domain: 'karlstorz.com', profile: {} },
      ],
      [
        ...deHarvest.seeds,
        {
          legalName: 'Dissolved Ghost GmbH',
          countryCode: 'DE',
          entityStatus: 'INACTIVE',
          sourceTier: 'T1_OFFICIAL',
          sourceName: 'GLEIF',
          sourceUrl: 'https://search.gleif.org/#/record/DEAD',
          sourceExcerpt: 'Dissolved Ghost GmbH INACTIVE',
        },
      ],
      {
        fetchFn,
        dnsResolver: {
          resolveMx: async (host) => {
            if (host === 'karlstorz.com' || host === 'tnb.com.my') {
              return [{ exchange: `mail.${host}`, priority: 10 }];
            }
            return [];
          },
        },
      },
    );

    expect(verifiedLeads[0]?.legalName).toBe('Karl Storz SE & Co. KG');
    const topAuth = verifiedLeads[0]?.profile['authorityVerification'] as Record<string, unknown>;
    expect(topAuth['highestTier']).toBe('T1_OFFICIAL');
    expect(topAuth['lei']).toBe('529900MEDGERMANY0001');
    expect(topAuth['mxVerified']).toBe(true);
    expect(topAuth['httpAlive']).toBe(true);
    expect(topAuth['authorityScore']).toBe(100);

    // 确认 tnb.com.my 通过 https://www.tnb.com.my 回退探活成功
    const tnbLead = verifiedLeads.find((l) => l.legalName === 'Tenaga Nasional Berhad');
    const tnbAuth = tnbLead?.profile['authorityVerification'] as Record<string, unknown>;
    expect(tnbAuth['httpAlive']).toBe(true);
    expect(String(tnbAuth['resolvedUrl'] ?? '')).toContain('www.tnb.com.my');

    // 注销主体排最末并带风险提示
    expect(verifiedLeads[2]?.legalName).toBe('Dissolved Ghost GmbH');
    const badAuth = verifiedLeads[2]?.profile['authorityVerification'] as Record<string, unknown>;
    expect(badAuth['entityStatus']).toBe('INACTIVE');
    expect((badAuth['riskFlags'] as string[]).some((f) => f.includes('主体异常'))).toBe(true);
  });

  it('单客权威探针裸域失败自动回退 www. 且深抓官网复用存活入口', async () => {
    const fetchFn = makeGlobalMockFetch();
    const visitedUrls: string[] = [];
    const reader: BuyerWebsiteReader = {
      fetch: async (url) => {
        visitedUrls.push(url);
        if (url === 'https://tnb.com.my' || url === 'https://tnb.com.my/') {
          throw new Error('ECONNREFUSED');
        }
        return {
          canonicalUrl: 'https://www.tnb.com.my/',
          title: 'Tenaga Nasional Berhad - Supplier Portal',
          text: 'Contact procurement@tnb.com.my for vendor registration.',
          links: [{ label: 'Procurement & Tenders', url: 'https://www.tnb.com.my/doing-business-with-tnb/procurement' }],
          supplierHelp: [{ email: 'procurement@tnb.com.my', excerpt: 'Vendor portal' }],
        };
      },
    };

    const res = await probeBuyerAuthoritativeSources({
      legalName: 'Tenaga Nasional Berhad',
      countryCode: 'MY',
      domain: 'tnb.com.my',
      fetchFn,
      dnsResolver: {
        resolveMx: async () => [{ exchange: 'tnbmxlb02.tnb.com.my', priority: 10 }],
        resolveTxt: async (host) => (host.startsWith('_dmarc') ? [['v=DMARC1; p=reject']] : [['v=spf1 include:tnb.com.my -all']]),
      },
      websiteReader: reader,
    });

    expect(res.domainHealth?.httpAlive).toBe(true);
    expect(res.domainHealth?.resolvedUrl).toContain('www.tnb.com.my');
    expect(res.domainHealth?.redirectedToDifferentHost).toBe(false);
    expect(res.supplierPortals.length).toBeGreaterThanOrEqual(1);
    expect(res.discoveredContacts.some((c) => c.email === 'procurement@tnb.com.my')).toBe(true);
    expect(visitedUrls[0]).toContain('www.tnb.com.my');
  });

  it('世界银行与欧盟 TED 公开招采支持跨行业中文映射与多词组合匹配', async () => {
    const now = () => Date.parse('2026-12-12T00:00:00Z');
    const capturedUrls: string[] = [];
    const wbReader = createPublicProcurement(
      (async (url: string | URL) => {
        capturedUrls.push(String(url));
        return Response.json({
          total: 1,
          procnotices: [
            {
              id: 'OP00991122',
              project_ctry_name: 'Kenya',
              noticedate: '01-Dec-2026',
              submission_deadline_date: '20-Jan-2027',
              notice_type: 'Request for Bids',
              notice_status: 'Published',
              contact_organization: 'Kenya Ministry of Health',
              bid_description: 'Supply of advanced surgical diagnostic and patient monitoring equipment for regional hospitals',
              notice_text: 'Procurement of surgical and monitoring equipment.',
            },
          ],
        });
      }) as typeof fetch,
      now,
    );
    const wbRes = await wbReader.inspectProjects({
      countryCode: 'KE',
      product: '医用超声影像设备',
      procurementKeyword: 'surgical monitoring equipment',
    });
    expect(wbRes.status).toBe('FOUND');
    expect(wbRes.notices[0]?.buyerName).toBe('Kenya Ministry of Health');

    // 未提供 procurementKeyword 时，中文行业词也能自动映射为英文查询词
    const wbAutoReader = createPublicProcurement(
      (async (url: string | URL) => {
        capturedUrls.push(String(url));
        return Response.json({ total: 0, procnotices: [] });
      }) as typeof fetch,
      now,
    );
    const wbAuto = await wbAutoReader.inspectProjects({ countryCode: 'KE', product: '医疗影像设备' });
    expect(wbAuto.query).toBe('medical equipment');

    // TED 多词相关性匹配（不要求严格连续子串）
    const tedReader = createPublicProcurement(
      (async () =>
        Response.json({
          notices: [
            {
              'publication-number': '700123-2026',
              'publication-date': '2026-11-15',
              'buyer-country': ['DEU'],
              'notice-title': { eng: 'Delivery of industrial centrifugal pressure valve assemblies' },
              'buyer-name': { eng: ['Stadtwerke München GmbH'] },
              'description-proc': { eng: 'Supply of industrial centrifugal pressure valve assemblies for district heating.' },
              'form-type': 'competition',
            },
          ],
        })) as typeof fetch,
      now,
    );
    const tedRes = await tedReader.inspect({
      countryCode: 'DE',
      product: '工业离心阀门',
      procurementKeyword: 'industrial centrifugal valve',
    });
    expect(tedRes.status).toBe('FOUND');
    expect(tedRes.notices[0]?.relevance).toBe('PRODUCT');
  });

  it('REST 路由 POST /intelligence/global-discovery-plan 与聊天工具 global_buyer_discovery_scan 端到端全通', async () => {
    const mockFetch = makeGlobalMockFetch();
    const { app, repository } = await createTestApp({}, { fetchFn: mockFetch });
    try {
      const user = await registerUser(app, 'global-disc@firefly.test', '联影医疗出海测试');
      const company = user.company;

      // 1) 仅策略预览（无需外网）
      const previewRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/intelligence/global-discovery-plan`,
        headers: auth(user.token),
        payload: {
          countryCode: 'JP',
          productName: '有机绿茶浓缩液',
          offeringMode: 'CONSUMER_GOODS',
          industryLabel: '食品饮品',
          runLiveSeedScan: false,
        },
      });
      expect(previewRes.statusCode).toBe(200);
      const previewBody = previewRes.json() as {
        plan: { languageCode: string; usePublicProcurement: boolean; localizedQueries: string[] };
      };
      expect(previewBody.plan.languageCode).toBe('ja');
      expect(previewBody.plan.usePublicProcurement).toBe(false);
      expect(previewBody.plan.localizedQueries.length).toBeGreaterThanOrEqual(2);

      // 2) 开启实时全球权威种子扫描
      const scanRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/intelligence/global-discovery-plan`,
        headers: auth(user.token),
        payload: {
          countryCode: 'DE',
          productName: '医用超声影像设备',
          offeringMode: 'STANDARD_GOODS',
          runLiveSeedScan: true,
        },
      });
      expect(scanRes.statusCode).toBe(200);
      const scanBody = scanRes.json() as {
        plan: { countryCode: string; languageName: string };
        harvest: { seeds: Array<{ legalName: string }>; newsSignals: Array<{ title: string }>; coverage: unknown[] };
      };
      expect(scanBody.plan.countryCode).toBe('DE');
      expect(scanBody.harvest.seeds.some((s) => s.legalName === 'KARL STORZ SE & Co. KG')).toBe(true);
      expect(scanBody.harvest.newsSignals.length).toBe(1);
      expect(scanBody.harvest.coverage.length).toBe(4);

      // 3) 对话工具 global_buyer_discovery_scan 验证（返回合规 AI2UI 块）
      const tools = createServerTools();
      const tool = tools.find((t) => t.name === 'global_buyer_discovery_scan');
      expect(tool).toBeTruthy();
      const toolRes = await tool!.execute(
        {
          principal: {
            tenantId: user.principal.tenantId,
            userId: user.principal.userId,
            email: user.principal.email,
            role: 'OWNER',
          },
          repository,
          env: testEnv(),
          autopilotDeps: {
            repository,
            env: testEnv(),
            fetchFn: mockFetch,
          } as never,
        } as never,
        {
          companyId: company.id,
          countryCode: 'DE',
          productName: '医用超声影像设备',
          offeringMode: 'STANDARD_GOODS',
          runLiveSeedScan: true,
        },
      );
      expect(toolRes.summary).toContain('德国');
      expect(toolRes.ui?.some((b) => b.component === 'MetricRow')).toBe(true);
      expect(toolRes.ui?.some((b) => b.component === 'DataTable')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('精准排噪与语义防抢词：新能源汽车压铸不误撞光伏、AOI软件锁定下游半导体制造、拦截德国UG/基金L.P./租车/平台站并融合DeepSeek全网精准买方', async () => {
    // 1) 新能源汽车铝压铸电池托盘（墨西哥）：绝不能命中 solar/renewable
    const mxEv = buildGlobalDiscoveryPlan({
      productName: '新能源汽车铝压铸电池托盘 CNC OEM 定制件',
      offeringMode: 'CUSTOM_OEM',
      industryLabel: '新能源汽车压铸与精密汽配 OEM',
      countryCode: 'MX',
    });
    expect(mxEv.entitySearchTerms).toContain('automotive');
    expect(mxEv.entitySearchTerms.some((t) => /solar|renewable/i.test(t))).toBe(false);

    // 2) 工业机器视觉 AOI 检测软件（美国）：锁定下游制造买家（semiconductor/electronics），不搜软件同行
    const usAoi = buildGlobalDiscoveryPlan({
      productName: '工业机器视觉 AOI 表面缺陷检测软件',
      offeringMode: 'SOFTWARE_SERVICE',
      industryLabel: '工业视觉质量检测',
      countryCode: 'US',
    });
    expect(usAoi.entitySearchTerms[0]).toBe('semiconductor');
    expect(usAoi.entitySearchTerms.includes('software')).toBe(false);

    // 3) 真实高频噪音实体（德国 UG / Verwaltungs / vanilla fusion / 基金 L.P. / 租车 / 帐篷租赁 / Alibaba 平台站）全部过滤
    const noisyFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('api.gleif.org')) {
        return Response.json({
          data: [
            {
              id: 'LEI-OK-1',
              attributes: {
                lei: 'LEI-OK-1',
                entity: {
                  legalName: { name: 'DORMED med. Systeme GmbH' },
                  status: 'ACTIVE',
                  legalAddress: { city: 'Dortmund', country: 'DE' },
                },
              },
            },
            {
              id: 'LEI-UG',
              attributes: {
                lei: 'LEI-UG',
                entity: {
                  legalName: { name: 'Krammer Alpha UG (haftungsbeschränkt)' },
                  status: 'ACTIVE',
                  legalAddress: { city: 'München', country: 'DE' },
                },
              },
            },
            {
              id: 'LEI-VERW',
              attributes: {
                lei: 'LEI-VERW',
                entity: {
                  legalName: { name: 'sangro Verwaltungs GmbH' },
                  status: 'ACTIVE',
                  legalAddress: { city: 'Erkrath', country: 'DE' },
                },
              },
            },
            {
              id: 'LEI-VANILLA',
              attributes: {
                lei: 'LEI-VANILLA',
                entity: { legalName: { name: 'vanilla fusion GmbH' }, status: 'ACTIVE', legalAddress: { city: 'Berlin', country: 'DE' } },
              },
            },
            {
              id: 'LEI-LP',
              attributes: {
                lei: 'LEI-LP',
                entity: {
                  legalName: { name: 'Haveli Investments Medical Fund I, L.P.' },
                  status: 'ACTIVE',
                  legalAddress: { city: 'Frankfurt', country: 'DE' },
                },
              },
            },
          ],
        });
      }
      if (url.includes('wikidata.org') && url.includes('list=search')) {
        return Response.json({ query: { search: [{ title: 'Q1' }, { title: 'Q2' }] } });
      }
      if (url.includes('wikidata.org') && url.includes('wbgetentities')) {
        return Response.json({
          entities: {
            Q1: {
              id: 'Q1',
              labels: { en: { value: 'PRE POWER' } },
              descriptions: { en: { value: 'general services company: barrier, restroom and tent rental' } },
              claims: { P856: [{ mainsnak: { datavalue: { value: 'https://prepower.pages.dev' } } }] },
            },
            Q2: {
              id: 'Q2',
              labels: { en: { value: 'SonoFair Medizintechnik' } },
              descriptions: { en: { value: 'German medical ultrasound distributor company' } },
              claims: { P856: [{ mainsnak: { datavalue: { value: 'https://www.sonofair.de' } } }] },
            },
          },
        });
      }
      if (url.includes('news.google.com')) {
        return new Response(
          `<rss><channel>
            <item><title>Cannabis Medical Market Expansion in Germany - MJBizDaily</title><link>https://news.example/c</link><pubDate>Tue, 08 Dec 2026 09:00:00 GMT</pubDate><source>MJBizDaily</source></item>
            <item><title>German clinic group buys 40 portable ultrasound scanners - MedTech DE</title><link>https://news.example/u</link><pubDate>Tue, 08 Dec 2026 09:00:00 GMT</pubDate><source>MedTech DE</source></item>
          </channel></rss>`,
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const mockDeepSeekTools: DeepSeekWebTools = {
      planQueryPack: async () => ({
        specificProductTerms: ['portable color doppler ultrasound', 'Ultraschallgerät Medizin'],
        downstreamBuyerEntityTerms: ['ultrasound', 'medical'],
        webSearchQueries: ['site:.de Ultraschall Fachhändler Medizintechnik'],
        newsQuery: 'Germany portable ultrasound clinic procurement',
        excludeTerms: ['cannabis', 'veterinary'],
      }),
      searchWeb: async () => [
        {
          title: 'DORMED med. Systeme – Ihr Ultraschall-Fachhändler',
          url: 'https://dormed.de/ueber/dormed',
          snippet: 'Deutschlands größte Ultraschall-Fachhändlerorganisation',
          summary: 'Seit 1989 liefern wir medizinische Ultraschallgeräte an Kliniken.',
          rerankScore: 1.92,
          authority: 3,
          siteName: 'DORMED med. Systeme',
        },
        {
          title: 'Portable Ultrasound Suppliers on Alibaba',
          url: 'https://www.alibaba.com/showroom/ultrasound.html',
          snippet: 'Wholesale marketplace',
          summary: 'Alibaba marketplace listing',
          rerankScore: 2.0,
          authority: 3,
        },
        {
          title: 'Chinese Manufacturer Website',
          url: 'https://ultrasound-factory.com.cn/products',
          snippet: 'Factory in China',
          summary: 'China supplier',
          rerankScore: 1.8,
          authority: 2,
        },
      ],
      fetchUrl: async () => null,
    };

    const res = await harvestGlobalBuyerSeeds(
      {
        productName: '便携式医用彩色多普勒超声诊断仪',
        offeringMode: 'STANDARD_GOODS',
        industryLabel: '医疗影像器械',
        countryCode: 'DE',
      },
      { fetchFn: noisyFetch, deepseekWebTools: mockDeepSeekTools },
    );

    // 命中 DORMED（带官网 dormed.de 且合并了 GLEIF LEI-OK-1）与 SonoFair，噪音壳/Alibaba/.cn/大麻新闻全部清除
    const dormed = res.seeds.find((s) => s.domain === 'dormed.de');
    expect(dormed).toBeTruthy();
    expect(dormed?.lei).toBe('LEI-OK-1');
    expect(dormed?.sourceTier).toBe('T1_OFFICIAL');
    expect(res.seeds.some((s) => s.domain === 'sonofair.de')).toBe(true);
    expect(res.seeds.some((s) => /Krammer|Verwaltungs|vanilla|Haveli|PRE POWER|Alibaba/i.test(s.legalName))).toBe(false);
    expect(res.seeds.some((s) => (s.domain ?? '').endsWith('.cn'))).toBe(false);
    expect(res.newsSignals.length).toBe(1);
    expect(res.newsSignals[0]?.title).toContain('ultrasound');
    expect(res.coverage.some((c) => c.sourceKey === 'deepseek_web_buyers' && c.status === 'HIT')).toBe(true);
  });

  it('DeepSeek 官方工具封装 (createDeepSeekWebTools) 与网关 deepSeekResearch 使用官方 deepseek_web_search / deepseek_read_url 契约', async () => {
    const calledBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const dsMockFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calledBodies.push({ url, body });
      if (url.endsWith('/tools/search')) {
        return Response.json({
          results: [
            {
              title: 'SONORING DORMED',
              url: 'https://dormed.de/hersteller/chison#1',
              snippet: 'Ultraschall Fachhändler',
              summary: 'Deutschlands größte Ultraschall-Fachhändlerorganisation',
              rerank_score: 1.86,
              authority: 3,
              site_name: 'SONORING DORMED',
            },
          ],
        });
      }
      if (url.endsWith('/tools/fetch')) {
        return Response.json({ title: 'DORMED', content: '# DORMED med. Systeme GmbH\nUltraschall-Fachhändler seit 1989.' });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const tools = createDeepSeekWebTools({ apiKey: 'test-key', baseUrl: 'https://api.deepseek.com/v1', fetchFn: dsMockFetch });
    const searchRes = await tools.searchWeb({ query: 'site:.de Ultraschall Fachhändler', count: 5 });
    expect(searchRes[0]?.url).toBe('https://dormed.de/hersteller/chison');
    expect(searchRes[0]?.rerankScore).toBe(1.86);
    const fetchRes = await tools.fetchUrl('https://dormed.de/hersteller/chison');
    expect(fetchRes?.content).toContain('DORMED med. Systeme GmbH');

    // 验证 OpenAiModelGateway.deepSeekResearch 使用 deepseek_web_search 与 deepseek_read_url（不再发送 OpenAI 的 web_search）
    const gw = new OpenAiModelGateway(
      'test-key',
      'deepseek-flash',
      'deepseek-flash',
      'https://api.deepseek.com/v1',
      'deepseek-flash',
      'deepseek',
      'DeepSeek',
    );
    const capturedCalls: Record<string, unknown>[] = [];
    gw.postResponses = async (body) => {
      capturedCalls.push(body);
      if (capturedCalls.length === 1) {
        return {
          output_text: 'DORMED med. Systeme GmbH https://dormed.de/ueber/dormed',
          output: [
            {
              type: 'web_search_call',
              action: {
                sources: [{ url: 'https://dormed.de/ueber/dormed#1', title: 'DORMED', snippet: 'Ultraschall Fachhändler' }],
              },
            },
          ],
        };
      }
      return { output_text: '{"leads":[]}', output: [] };
    };
    const r = await gw.deepSeekResearch({
      name: 'buyer_discovery',
      schema: { type: 'object' },
      system: 'test',
      user: { criteria: { countries: ['DE'] } },
    });
    expect(capturedCalls[0]?.['tools']).toEqual([{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }]);
    expect(capturedCalls[0]?.['tool_choice']).toBeUndefined();
    expect(r.sourceUrls.has('https://dormed.de/ueber/dormed')).toBe(true);
  });
});
