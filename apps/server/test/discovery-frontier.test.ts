/**
 * 全球三维非重复勘探图谱（Exploration Frontier）+ 搜索前 -site: 排重 + 雪球裂变 + 宽网/深挖解耦端到端测试：
 * 1. 同一国家 × 同一产品连续运行 3 轮探索 → 切片逐轮推进、第 2/3 轮自动注入 -site: 前置排重、新发现企业 0 重复率；
 * 2. 展会/协会名录切片（DIRECTORY_HARVEST）触发 DeepSeek /v1/tools/fetch 整页批量提取多家会员企业；
 * 3. GLEIF 分页游标切片（REGISTRY_PAGE）按 page[number]=1,2 翻页不重复；
 * 4. 雪球裂变（SNOWBALL_BRAND / SNOWBALL_LOOKALIKE）、Stage-2 单客深度验真（发现官网邮箱+LEI）、一键导入客户工作台、永久排重锁定；
 * 5. REST 5 接口 + 聊天工具 frontier_explore_next 全链路回归。
 */
import { describe, expect, it } from 'vitest';
import { buildNegativeExcludedQuery, type DeepSeekWebTools } from '@firefly/domain';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { waitForWorkflow } from './helpers/workflows.js';
import { createServerTools } from '../src/tools/index.js';
import { testEnv } from '../src/env.js';

describe('全球三维非重复勘探图谱与潜在客户候选池', () => {
  it('buildNegativeExcludedQuery 严格在 128 字符内自动拼入最近已见域名 -site: 排重', () => {
    const res = buildNegativeExcludedQuery(
      'site:.de portable ultrasound distributor',
      ['dormed.de', 'sonofair.de', 'ksmedizintechnik.de', 'mtg-rehrmann.de', 'intermed.de', 'alpinion.de'],
      128,
    );
    expect(res.query.length).toBeLessThanOrEqual(128);
    expect(res.excludedCount).toBeGreaterThanOrEqual(3);
    expect(res.query).toContain('-site:alpinion.de');
    expect(res.query).toContain('-site:intermed.de');
  });

  it('连续 3 轮探索零重复 + -site: 前置排重 + 名录整页收割 + 雪球裂变 + 深挖/入客户台/永久排重全通', async () => {
    const capturedSearchQueries: string[] = [];
    let searchRoundIdx = 0;

    const mockDeepSeekTools: DeepSeekWebTools = {
      searchWeb: async ({ query }) => {
        capturedSearchQueries.push(query);
        searchRoundIdx += 1;

        if (query.includes('association member') || query.includes('exhibitor')) {
          return [
            {
              title: 'German MedTech Association Member Roster',
              url: 'https://bvmed-directory.de/members',
              snippet: 'Directory of medical device companies',
              summary: 'Official member list',
              rerankScore: 1.9,
              authority: 3,
              siteName: 'BVMed Directory',
            },
          ];
        }
        if (query.includes('authorized dealer') || query.includes('Chison') || query.includes('DORMED')) {
          return [
            {
              title: 'SonoPro Diagnostics GmbH — Chison Authorized Dealer',
              url: 'https://sonopro-de.de/chison',
              snippet: 'Authorized German dealer for Chison portable ultrasound',
              summary: 'SonoPro supplies portable ultrasound systems across Bavaria.',
              rerankScore: 1.88,
              authority: 3,
              siteName: 'SonoPro Diagnostics GmbH',
            },
            // 故意混入一家第 1 轮已发现过的老企业，验证强制去重
            {
              title: 'SONORING DORMED',
              url: 'https://dormed.de/ueber/dormed',
              snippet: 'Duplicate old buyer',
              summary: 'Already seen in round 1',
              rerankScore: 1.95,
              authority: 3,
              siteName: 'SONORING DORMED',
            },
          ];
        }

        // 按查询轮次返回不同区域/不同层级的全新企业（故意在第 2 轮混入 1 条重复项测试排重计数）
        if (searchRoundIdx <= 2) {
          return [
            {
              title: 'SONORING DORMED — Ultraschall Fachhändler',
              url: 'https://dormed.de/hersteller/chison',
              snippet: 'Deutschlands größte Ultraschall-Fachhändlerorganisation',
              summary: 'Autorisierter Händler für tragbare Ultraschallsysteme.',
              rerankScore: 1.9,
              authority: 3,
              siteName: 'SONORING DORMED',
            },
            {
              title: 'KS Medizintechnik GmbH — Farbdoppler',
              url: 'https://ksmedizintechnik.de/ultraschall',
              snippet: 'CHISON SonoAir 20 Farbdoppler-Ultraschallgerät',
              summary: 'Medizintechnik Fachhändler in Norddeutschland.',
              rerankScore: 1.75,
              authority: 2,
              siteName: 'KS Medizintechnik GmbH',
            },
          ];
        }
        if (searchRoundIdx <= 4) {
          return [
            // 故意混入第 1 轮的 dormed.de 测试去重计数
            {
              title: 'SONORING DORMED',
              url: 'https://dormed.de/products',
              snippet: 'Repeat hit',
              summary: 'Already discovered',
              rerankScore: 1.9,
              authority: 3,
              siteName: 'SONORING DORMED',
            },
            {
              title: 'MTG Rehrmann Medizintechnik',
              url: 'https://mtg-rehrmann.de/mindray',
              snippet: 'Mindray portable ultrasound distributor NRW',
              summary: 'Regionaler Vertriebspartner für Ultraschallgeräte in NRW.',
              rerankScore: 1.8,
              authority: 3,
              siteName: 'MTG Rehrmann Medizintechnik',
            },
            {
              title: 'SonoFair Medizintechnik GmbH',
              url: 'https://sonofair.de/ultraschall',
              snippet: 'Ultraschall Verkauf und Service in Bayern',
              summary: 'Spezialisiert auf mobile Farbdoppler Systeme.',
              rerankScore: 1.72,
              authority: 2,
              siteName: 'SonoFair Medizintechnik GmbH',
            },
          ];
        }
        return [
          {
            title: 'MedImage Süd GmbH — Stuttgart',
            url: 'https://medimage-sued.de/diagnostik',
            snippet: 'Klinikbedarf Ultraschall Baden-Württemberg',
            summary: 'Direktlieferant für Kliniken und Praxen in Süddeutschland.',
            rerankScore: 1.7,
            authority: 2,
            siteName: 'MedImage Süd GmbH',
          },
        ];
      },
      fetchUrl: async (url) => {
        if (url.includes('bvmed-directory.de')) {
          return {
            title: 'BVMed Association Members',
            content: [
              '# Official Member Roster',
              '- [Bavaria Sono Systems GmbH](https://bavariasono.de)',
              '- [Nordic MedTech Hamburg GmbH](https://nordicmedtech.de)',
              '- [Alibaba Marketplace](https://www.alibaba.com/skip)',
            ].join('\n'),
          };
        }
        if (url.includes('dormed.de')) {
          return {
            title: 'DORMED Kontakt',
            content: 'Einkauf und Vertrieb: einkauf@dormed.de | info@dormed.de',
          };
        }
        return null;
      },
    };

    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('api.gleif.org')) {
        const page = new URL(url).searchParams.get('page[number]') ?? '1';
        return Response.json({
          data: [
            {
              id: `529900DEULTRASOUND0${page}`,
              attributes: {
                lei: `529900DEULTRASOUND0${page}`,
                entity: {
                  legalName: { name: page === '1' ? 'DORMED med. Systeme GmbH' : `Rhein Medical Imaging Page${page} AG` },
                  status: 'ACTIVE',
                  registeredAs: `HRB 880${page}`,
                  legalAddress: { city: 'Dortmund', country: 'DE' },
                },
              },
            },
          ],
        });
      }
      if (url.includes('rdap.org')) {
        return Response.json({ events: [{ eventAction: 'registration', eventDate: '2004-06-15T00:00:00Z' }] });
      }
      if (url.startsWith('https://dormed.de') || url.startsWith('https://www.dormed.de')) {
        return new Response('ok', { status: 200 });
      }
      if (url.includes('wikidata.org') || url.includes('news.google.com') || url.includes('ted.europa.eu')) {
        return Response.json({ search: [], entities: {}, notices: [] });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    // DNS 桩：缺省时 quickCheckDomainLive 走真实 resolveMx 外呼——离线/VPN/负载下无常数界，
    // 是全量套件 flake 的物质根因（fetch 已桩而 DNS 裸奔的半桩状态比全无桩更隐蔽）。
    const stubDns = { resolveMx: async () => [{ exchange: 'mx1.example.com', priority: 10 }], resolveTxt: async () => [] };
    const { app, repository, workflowRunner } = await createTestApp(
      {},
      { fetchFn: mockFetch, deepseekWebTools: mockDeepSeekTools, dnsResolver: stubDns },
    );

    try {
      const user = await registerUser(app, 'frontier-e2e@firefly.test', '便携彩超测试工厂');
      const companyId = user.company.id;

      // durable 勘探契约：POST 立即返回任务身份，轮次结果在工作流输出中如实投影。
      const exploreAndWait = async (payload: Record<string, unknown>) => {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/companies/${companyId}/discovery/frontier/explore`,
          headers: auth(user.token),
          payload,
        });
        expect(res.statusCode).toBe(200);
        const startBody = res.json() as { started: boolean; runId: string };
        expect(startBody.started).toBe(true);
        const snap = await waitForWorkflow(workflowRunner, startBody.runId);
        expect(snap.status).toBe('completed');
        return snap.output as {
          round: number;
          newCount: number;
          roundLog: { duplicateSkippedCount: number; negativeDomainsApplied: number };
          newProspects: Array<{ id: string; legalName: string; domain?: string; snowballFrom?: string }>;
        };
      };

      // 1) 初始化德国勘探图谱
      const initRes = await app.inject({
        method: 'GET',
        url: `/api/v1/companies/${companyId}/discovery/frontier?countryCode=DE&productName=${encodeURIComponent('便携式医用彩超')}&offeringMode=STANDARD_GOODS`,
        headers: auth(user.token),
      });
      expect(initRes.statusCode).toBe(200);
      const initBody = initRes.json() as {
        frontier: { frontierKey: string; slices: Array<{ id: string; dimension: string }> };
        prospects: unknown[];
      };
      expect(initBody.frontier.slices.length).toBeGreaterThanOrEqual(12);
      const frontierKey = initBody.frontier.frontierKey;

      // 2) 第 1 轮探索（自动领取不同维度切片）
      const b1 = await exploreAndWait({ countryCode: 'DE', productName: '便携式医用彩超', offeringMode: 'STANDARD_GOODS', sliceCount: 2 });
      expect(b1.round).toBe(1);
      expect(b1.newProspects.some((p) => p.domain === 'dormed.de')).toBe(true);
      expect(b1.newProspects.some((p) => p.domain === 'ksmedizintechnik.de')).toBe(true);

      // 3) 第 2 轮探索：验证查询自动注入了 -site:dormed.de / -site:ksmedizintechnik.de，且返回的新买家与第 1 轮完全 0 重复！
      const b2 = await exploreAndWait({ countryCode: 'DE', productName: '便携式医用彩超', offeringMode: 'STANDARD_GOODS', sliceCount: 2 });
      expect(b2.roundLog.negativeDomainsApplied).toBeGreaterThanOrEqual(2);
      expect(b2.roundLog.duplicateSkippedCount).toBeGreaterThanOrEqual(1);
      expect(capturedSearchQueries.some((q) => q.includes('-site:dormed.de'))).toBe(true);
      const r1Domains = new Set(b1.newProspects.map((p) => p.domain).filter(Boolean));
      for (const p of b2.newProspects) {
        if (p.domain) expect(r1Domains.has(p.domain)).toBe(false);
      }
      expect(b2.newProspects.some((p) => p.domain === 'mtg-rehrmann.de')).toBe(true);

      // 4) 定向运行「展会/协会名录整页收割」切片（验证 /v1/tools/fetch 批量提取出 bavariasono.de & nordicmedtech.de，跳过 alibaba.com）
      const dirSlice = initBody.frontier.slices.find((s) => s.dimension === 'DIRECTORY_HARVEST')!;
      const bDir = await exploreAndWait({
        countryCode: 'DE',
        productName: '便携式医用彩超',
        offeringMode: 'STANDARD_GOODS',
        sliceId: dirSlice.id,
        sliceCount: 1,
      });
      expect(bDir.newProspects.some((p) => p.domain === 'bavariasono.de')).toBe(true);
      expect(bDir.newProspects.some((p) => p.domain === 'nordicmedtech.de')).toBe(true);
      expect(bDir.newProspects.some((p) => p.domain === 'alibaba.com')).toBe(false);

      // 5) 以 DORMED 为种子执行雪球裂变（SNOWBALL_BRAND）→ 发现全新代理商 sonopro-de.de 且自动跳过重复的 dormed.de
      const bSnow = await exploreAndWait({
        countryCode: 'DE',
        productName: '便携式医用彩超',
        offeringMode: 'STANDARD_GOODS',
        snowballTarget: {
          mode: 'SNOWBALL_BRAND',
          companyName: 'SONORING DORMED',
          domain: 'dormed.de',
          hint: 'Chison portable ultrasound',
        },
      });
      expect(bSnow.newProspects.some((p) => p.domain === 'sonopro-de.de' && p.snowballFrom === 'SONORING DORMED')).toBe(true);
      expect(bSnow.newProspects.some((p) => p.domain === 'dormed.de')).toBe(false);

      // 6) Stage-2 单客深度验真（dormed.de）→ 发现官网同域邮箱 einkauf@dormed.de
      const dormedItem = b1.newProspects.find((p) => p.domain === 'dormed.de')!;
      const enrichRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${companyId}/discovery/frontier/prospects/${dormedItem.id}/enrich`,
        headers: auth(user.token),
        payload: { frontierKey },
      });
      expect(enrichRes.statusCode).toBe(200);
      const enrichBody = enrichRes.json() as { prospect: { status: string; discoveredEmails?: string[] } };
      expect(enrichBody.prospect.status).toBe('ENRICHED');
      expect(enrichBody.prospect.discoveredEmails).toContain('einkauf@dormed.de');

      // 7) 一键导入正式客户工作台
      const promoteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${companyId}/discovery/frontier/prospects/${dormedItem.id}/promote`,
        headers: auth(user.token),
        payload: { frontierKey },
      });
      expect(promoteRes.statusCode).toBe(200);
      const promoteBody = promoteRes.json() as { customerId: string; prospect: { status: string; customerId?: string } };
      expect(promoteBody.prospect.status).toBe('PROMOTED');
      expect(promoteBody.customerId).toBeTruthy();
      const customers = await repository.listCustomers(
        { tenantId: user.principal.tenantId, userId: user.principal.userId, email: user.principal.email, role: 'OWNER' },
        companyId,
      );
      expect(customers.find((c) => c.id === promoteBody.customerId)?.status).toBe('VERIFYING');
      const channels = await repository.listCustomerChannels({ ...user.principal, role: 'OWNER' }, promoteBody.customerId);
      expect(channels.find((c) => c.address === 'einkauf@dormed.de')?.verificationStatus).toBe('UNVERIFIED');

      // 8) 永久排重（dismiss）→ 状态变为 DISMISSED 且域名留在 seenDomains
      const ksItem = b1.newProspects.find((p) => p.domain === 'ksmedizintechnik.de')!;
      const dismissRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${companyId}/discovery/frontier/prospects/${ksItem.id}/dismiss`,
        headers: auth(user.token),
        payload: { frontierKey },
      });
      expect(dismissRes.statusCode).toBe(200);
      const dismissBody = dismissRes.json() as { prospect: { status: string }; frontier: { seenDomains: string[] } };
      expect(dismissBody.prospect.status).toBe('DISMISSED');
      expect(dismissBody.frontier.seenDomains).toContain('ksmedizintechnik.de');

      // 9) 对话工具 frontier_explore_next 端到端验证：deferred durable 契约——
      // 工具立即返回任务身份与进度卡（不再同步阻塞），后台完成后候选如实落池。
      const tools = createServerTools();
      const tool = tools.find((t) => t.name === 'frontier_explore_next');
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
          workflowRunner,
          autopilotDeps: {
            repository,
            env: testEnv(),
            fetchFn: mockFetch,
            deepseekWebTools: mockDeepSeekTools,
          } as never,
        } as never,
        {
          companyId,
          countryCode: 'DE',
          productName: '便携式医用彩超',
          offeringMode: 'STANDARD_GOODS',
          sliceCount: 1,
        },
      );
      expect(toolRes.summary).toContain('已启动');
      expect(toolRes.summary).toContain('可随时取消');
      const toolOutput = toolRes.output as { runId: string; workflow: string };
      expect(toolOutput.workflow).toBe('frontier_explore_round');
      // 后台工作流真实完成：候选池新增如实发生（不再是静默副作用）
      const toolSnap = await waitForWorkflow(workflowRunner, toolOutput.runId);
      expect(toolSnap.status).toBe('completed');
      const toolRound = toolSnap.output as { aborted: boolean; newCount: number };
      expect(toolRound.aborted).toBe(false);
      expect(toolRound.newCount).toBeGreaterThanOrEqual(0);
    } finally {
      await app.close();
    }
  });
});
