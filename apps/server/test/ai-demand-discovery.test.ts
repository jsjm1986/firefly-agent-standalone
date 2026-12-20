import { describe, expect, it } from 'vitest';
import { validateUiBlock } from '@firefly/shared';
import type { ChatProvider } from '@firefly/harness';
import type { DeepSeekWebTools } from '@firefly/domain';
import { createServerTools } from '../src/tools/index.js';
import { auth, createTestApp, registerUser } from './helpers/app.js';
import { waitForWorkflow } from './helpers/workflows.js';

function createMockAiDemandProvider(): ChatProvider {
  return {
    name: 'mock-ai-demand',
    async chat(req) {
      const sys = req.messages.find((m) => m.role === 'system')?.content ?? '';
      const usr = req.messages.find((m) => m.role === 'user')?.content ?? '';

      // 1) AI 跨行业推荐出口国
      if (sys.includes('出海选品与需求市场策略顾问')) {
        return {
          content: JSON.stringify({
            companySummary:
              '精密相变蓄冷板制造厂：主打 2-8°C 医药冷链与生鲜保温箱配套，具备小批量快反定制能力，优先切入医药冷链发达且对高性价比蓄冷耗材需求旺盛的市场。',
            recommendedOfferingMode: 'CUSTOM_OEM',
            recommendedMarkets: [
              {
                countryCode: 'DE',
                fitScore: 91,
                entryDifficulty: 'MEDIUM',
                whyThisMarket: '欧洲医药冷链物流中心，GMP 温控运输合规严苛，被动式相变蓄冷箱替代干冰需求大。',
                idealBuyerTypes: ['医药冷链物流运营商', '被动温控包装箱组装厂', '临床试验样本运输商'],
                firstOrderStrategy: '主打 2-8°C / -20°C 定制相变点打样与循环寿命测试，先切入区域温控包装集成商。',
                complianceWatchouts: ['需准备 MSDS 化学品安全说明书与 REACH 无害声明'],
                estimatedCycle: '2–4 个月',
              },
              {
                countryCode: 'MY',
                fitScore: 86,
                entryDifficulty: 'EASY',
                whyThisMarket: '东南亚冷链与生物医药分拨枢纽，热带高温导致蓄冷板消耗频次极高且英语沟通顺畅。',
                idealBuyerTypes: ['本地生鲜冷链配送商', '疫苗与药品分销物流商', '冷藏配送箱经销商'],
                firstOrderStrategy: '提供标准规格现货试单包，直接对接吉隆坡与槟城冷链车队采购。',
                complianceWatchouts: ['确认食品接触或医用级外包装材质说明'],
                estimatedCycle: '1–2 个月',
              },
              {
                countryCode: 'JP',
                fitScore: 82,
                entryDifficulty: 'MEDIUM',
                whyThisMarket: '生鲜宅配与医药冷链极为发达，对轻量化、长效蓄冷板复购稳定。',
                idealBuyerTypes: ['低温宅配物流商', '医用保温箱 OEM 商社'],
                firstOrderStrategy: '突出防漏热封工艺与多温区精准相变曲线。',
                complianceWatchouts: ['准备日文物性表与跌落测试数据'],
                estimatedCycle: '3–5 个月',
              },
            ],
          }),
          toolCalls: [],
        };
      }

      // 2) AI 需求客户蓝图推演（零预设行业）
      if (sys.includes('全球 B2B 产业链需求分析师')) {
        return {
          content: JSON.stringify({
            companyPositioningSummary:
              '专注 2-8°C 与负温相变蓄冷板的源头工厂，支持定制尺寸与相变点，适合配套海外温控包装集成商与冷链物流运营方。',
            demandChainSummary: '医药生物样本与高端生鲜在无源温控运输中需高频采购蓄冷冰板作为核心耗材或保温箱配套件。',
            buyerArchetypes: [
              {
                roleName: '德国医药冷链物流与温控承运商',
                category: 'END_USER',
                buyerTier: '区域及全国专业医药冷链运营商',
                whyTheyBuy: '日常药品与临床样本配送消耗大量 2-8°C 蓄冷板，需要比欧洲本地更低成本的稳定替补货源',
                typicalPainPoint: '欧洲本土蓄冷板单价高、旺季交期长达 8 周',
                outreachAngle: '提供免费 2-8°C 相变曲线样品盒，对标现有欧洲品牌降本 25%',
                nativeSearchQueries: [
                  'Germany pharma cold chain logistics GDP temperature controlled',
                  'Deutschland Pharmalogistik Kühltransport Verpackung',
                ],
              },
              {
                roleName: '无源温控保温箱 OEM 集成商',
                category: 'OEM_INTEGRATOR',
                buyerTier: '中大型冷链包装方案商',
                whyTheyBuy: '生产 VIP 真空绝热保温箱必须成套采购定制尺寸 PCM 蓄冷板组装出货',
                typicalPainPoint: '定制模具与多温区 PCM 配方配合度不足',
                outreachAngle: '支持按箱体尺寸开模定制 15°C / 2-8°C / -20°C 全温区蓄冷板',
                nativeSearchQueries: ['Germany passive thermal packaging pharma shipper OEM'],
              },
            ],
            applicationNiches: [
              {
                label: '临床试验生物样本冷链',
                rationale: '对 72–120 小时稳定控温有刚需，单价承受力高',
                searchQuery: 'Germany clinical trial logistics thermal shipper supplier',
              },
            ],
            directoryQueries: [
              {
                label: '德国冷链与医药物流协会会员名录',
                searchQuery: 'Germany cold chain pharma logistics association members list',
              },
            ],
            competitorAndNoiseSignals: {
              competitorIndicators: ['PCM phase change material manufacturer', '冰袋蓄冷剂生产原厂'],
              upstreamIndicators: ['paraffin wax raw chemical supplier'],
              noiseKeywords: ['wikipedia', 'blog', 'news'],
            },
            gleifEntityTerms: ['pharma logistics', 'cold chain'],
          }),
          toolCalls: [],
        };
      }

      // 3) 宽网批量 AI 需求研判与同行拦截
      if (sys.includes('潜在客户资格审查专家')) {
        const match = usr.match(/=== 待研判候选企业列表 ===\n([\s\S]+)$/);
        const list = match
          ? (JSON.parse(match[1]!) as Array<{ id: string; name: string; domain: string; summary?: string; excerpt?: string }>)
          : [];
        // 合规模型行为模拟：evidenceQuote 逐字摘自输入材料（与生产 prompt 要求一致）
        const verbatimQuote = (item: { summary?: string; excerpt?: string }) => {
          const source = (item.excerpt || item.summary || '').trim();
          return source.length >= 12 ? source.slice(0, 80).trim() : undefined;
        };
        return {
          content: JSON.stringify({
            evaluations: list.map((item) => {
              if (item.domain.includes('pcm-maker')) {
                return {
                  id: item.id,
                  verdict: 'COMPETITOR',
                  matchScore: 15,
                  buyerCategory: '同行制造原厂',
                  demandReason: '德国本土相变蓄冷板生产制造商，与我方直接竞争，必须拦截。',
                };
              }
              if (item.domain.includes('bavaria-sofa')) {
                return {
                  id: item.id,
                  verdict: 'IRRELEVANT',
                  matchScore: 10,
                  buyerCategory: '跨行无关企业',
                  demandReason: '家居沙发设计零售商，与医药冷链相变蓄冷板无采购关系。',
                };
              }
              return {
                id: item.id,
                verdict: 'QUALIFIED_BUYER',
                matchScore: 91,
                buyerCategory: '医药冷链物流运营商',
                demandReason: '德国 GDP 认证医药冷链承运商，日常 2-8°C 药品箱运高频采购相变蓄冷板耗材。',
                ...(verbatimQuote(item) ? { evidenceQuote: verbatimQuote(item)! } : {}),
                outreachAngle: '寄送 2-8°C 72小时恒温测试样板，对标现用德国品牌降本并缩短补货交期。',
              };
            }),
          }),
          toolCalls: [],
        };
      }

      // 4) Stage-2 官网正文深度 AI 核实
      if (sys.includes('B2B 外贸商机审核专家')) {
        // 合规模型行为模拟：从用户消息中的官网摘录段逐字取切片作为 evidenceQuote
        const siteMatch = usr.match(/=== 目标企业官网正文摘录 ===\n([\s\S]+)$/);
        const siteText = (siteMatch?.[1] ?? '').trim();
        const deepQuote = siteText.length >= 12 ? siteText.slice(0, 90).trim() : undefined;
        return {
          content: JSON.stringify({
            verdict: 'QUALIFIED_BUYER',
            matchScore: 95,
            buyerCategory: 'GDP 医药冷链承运商',
            demandReason: '官网明确运营全德 2-8°C 医药冷链与临床样本温控配送车队，年周转超 20 万箱，高度匹配我方定制相变蓄冷板。',
            ...(deepQuote ? { evidenceQuote: deepQuote } : {}),
            outreachAngle: '直接联系 procurement@thermologistik.de，针对其 2-8°C 临床样本箱提供 96 小时相变蓄冷板样品与降本方案。',
          }),
          toolCalls: [],
        };
      }

      // 5) 动态自适应切片扩维
      if (sys.includes('搜索策略优化师')) {
        return {
          content: JSON.stringify({
            slices: [
              {
                dimension: 'APPLICATION',
                label: '生物制药与体外诊断冷链',
                sublabel: '聚焦德国 IVD 诊断试剂配送商，对 2-8°C 蓄冷板需求稳定',
                queryHint: 'site:.de IVD diagnostics reagent cold chain distribution Germany',
              },
            ],
          }),
          toolCalls: [],
        };
      }

      return { content: '{}', toolCalls: [] };
    },
  };
}

describe('全行业 AI 需求推演、同行拦截与跨行业选国闭环', () => {
  it('冷门非预设行业（冷链相变蓄冷板）完成 AI 选国推荐 + AI 需求蓝图 + 批量拦截同行 + 官网深核 + 入客户台继承', async () => {
    const mockDeepSeekTools: DeepSeekWebTools = {
      async searchWeb() {
        return [
          {
            title: 'ThermoLogistik GmbH - GDP Pharma Cold Chain Logistics Germany',
            url: 'https://www.thermologistik.de/pharma-cold-chain',
            snippet: 'Temperature-controlled 2-8C pharmaceutical distribution and passive thermal box rental across Germany.',
            siteName: 'ThermoLogistik GmbH',
            rerankScore: 1.9,
            authority: 3,
          },
          {
            title: 'PCM Maker DE GmbH - Phase Change Material Cold Plate Manufacturer',
            url: 'https://www.pcm-maker.de/products',
            snippet: 'We manufacture phase change material ice packs and eutectic plates in Bavaria for OEM clients.',
            siteName: 'PCM Maker DE GmbH',
            rerankScore: 1.8,
            authority: 3,
          },
          {
            title: 'Bavaria Sofa Studio GmbH - Handcrafted Living Room Furniture',
            url: 'https://www.bavaria-sofa.de/showroom',
            snippet: 'Custom living room sofas and home interior furnishings in Munich.',
            siteName: 'Bavaria Sofa Studio GmbH',
            rerankScore: 1.4,
            authority: 2,
          },
          {
            title: 'Beschlussvorlage: Neue Elektrofahrzeuge für den Bauhof',
            url: 'https://ratsinfo.musterstadt.de/sitzungen/detail/4711',
            snippet: 'Die Gemeindeverwaltung wird beauftragt, Angebote für Elektrotransporter einzuholen.',
            siteName: 'Gemeinde Musterstadt Ratsinformationssystem',
            rerankScore: 2.0,
            authority: 3,
          },
          {
            title: 'Gremienkalender und Beschlüsse der Stadt',
            url: 'https://musterstadt.gremien.info/public/meetings',
            snippet: 'Öffentliche Sitzungen und Beschlussvorlagen der Stadtverwaltung.',
            siteName: 'Stadt Musterstadt Gremienportal',
            rerankScore: 2.0,
            authority: 3,
          },
        ];
      },
      async fetchUrl(url) {
        if (url.includes('thermologistik.de')) {
          return {
            title: 'ThermoLogistik GmbH - GDP Certified Pharma Transport',
            url,
            content:
              'ThermoLogistik GmbH operates GDP certified 2-8°C pharmaceutical cold chain transport and clinical trial shipping boxes across Germany (over 200,000 passive shipments/year). Contact purchasing at procurement@thermologistik.de.',
          };
        }
        return null;
      },
    };

    const mockFetch: typeof fetch = async () =>
      new Response('<html><body>ThermoLogistik GmbH GDP Pharma Logistics</body></html>', { status: 200 });

    const { app, repository, workflowRunner } = await createTestApp(
      {},
      {
        chatProvider: createMockAiDemandProvider(),
        deepseekWebTools: mockDeepSeekTools,
        fetchFn: mockFetch,
        dnsResolver: {
          resolveMx: async () => [{ exchange: 'thermologistik-de.mail.protection.outlook.com', priority: 10 }],
          resolveTxt: async () => [],
        },
      },
    );

    try {
      const user = await registerUser(app, 'pcm-ai-demand@example.com', '川冷相变新材料有限公司');
      const companyId = user.company.id;

      // 1) 跨行业 AI 推荐目标出口国 REST + 对话工具（零海关 HS 依赖）
      const recRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${companyId}/discovery/opportunities/recommend`,
        headers: auth(user.token),
        payload: {
          productName: '冷链相变蓄冷板',
          industryLabel: '特种温控新材料',
          forceRefresh: true,
        },
      });
      expect(recRes.statusCode).toBe(200);
      const recBody = recRes.json();
      expect(recBody.recommendation.generatedBy).toBe('AI');
      expect(recBody.recommendation.recommendedMarkets.map((m: { countryCode: string }) => m.countryCode)).toEqual(['DE', 'MY', 'JP']);

      const tools = new Map(createServerTools().map((t) => [t.name, t] as const));
      const recTool = tools.get('ai_demand_recommend_markets')!;
      const recToolOut = await recTool.execute(
        {
          principal: { ...user.principal, role: 'OWNER' },
          repository,
          env: app.env,
          chatProvider: createMockAiDemandProvider(),
        } as never,
        { companyId, productName: '冷链相变蓄冷板', industryLabel: '特种温控新材料' },
      );
      expect(recToolOut.ui?.[0]?.component).toBe('ComparisonMatrix');
      expect(validateUiBlock(recToolOut.ui?.[0])).toEqual({ ok: true });

      // 2) 第 1 轮 AI 需求推演 + 探索 + 宽网批量 AI 研判拦截同行与媒体
      const expRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${companyId}/discovery/frontier/explore`,
        headers: auth(user.token),
        payload: {
          countryCode: 'DE',
          productName: '冷链相变蓄冷板',
          industryLabel: '特种温控新材料',
          sliceCount: 1,
        },
      });
      expect(expRes.statusCode).toBe(200);
      // durable 勘探契约：接口立即返回任务身份，等待后台工作流完成后校验真实落库状态
      const expStart = expRes.json() as { started: boolean; runId: string };
      expect(expStart.started).toBe(true);
      const expSnap = await waitForWorkflow(workflowRunner, expStart.runId);
      expect(expSnap.status).toBe('completed');
      const expRound = expSnap.output as { newCount: number; filteredOutCount: number };
      // 3 家搜回结果中，同行（pcm-maker.de）与资讯站（coldnews.de）被 AI 精准拦截，仅 1 家真买家入池！
      expect(expRound.newCount).toBe(1);
      expect(expRound.filteredOutCount).toBe(2);
      const stateRes = await app.inject({
        method: 'GET',
        url: `/api/v1/companies/${companyId}/discovery/frontier?countryCode=DE&productName=${encodeURIComponent('冷链相变蓄冷板')}`,
        headers: auth(user.token),
      });
      expect(stateRes.statusCode).toBe(200);
      const expBody = stateRes.json() as {
        frontier: {
          frontierKey: string;
          aiBlueprint?: { generatedBy: string; buyerArchetypes: unknown[] };
          aiFilteredOutCount: number;
          seenDomains: string[];
        };
        prospects: Array<Record<string, unknown>>;
      };
      expect(expBody.frontier.aiBlueprint?.generatedBy).toBe('AI');
      expect(expBody.frontier.aiBlueprint?.buyerArchetypes.length).toBe(2);
      expect(expBody.frontier.aiFilteredOutCount).toBe(2);
      expect(expBody.frontier.seenDomains).toContain('pcm-maker.de');
      expect(expBody.frontier.seenDomains).toContain('bavaria-sofa.de');
      expect(expBody.prospects).toHaveLength(1);
      // 0.4 评分诚实化：市政议事/委员会信息系统是采购决策的发布渠道而非采购主体——
      // 机械前置拦截，不得入候选池、不得消耗 AI 研判额度、不得因高 rerankScore 伪装成优质候选
      expect(expBody.prospects.some((row) => String(row.domain ?? '').includes('ratsinfo'))).toBe(false);
      expect(expBody.prospects.some((row) => String(row.domain ?? '').includes('gremien.info'))).toBe(false);
      expect(expBody.frontier.seenDomains).not.toContain('ratsinfo.musterstadt.de');
      expect(expBody.frontier.seenDomains).not.toContain('musterstadt.gremien.info');

      const qualified = expBody.prospects[0] as {
        id: string;
        legalName: string;
        aiVerdict: string;
        aiQualificationStage: string;
        aiBuyerCategory: string;
        aiDemandReason: string;
        aiOutreachAngle: string;
      };
      expect(qualified.legalName).toBe('ThermoLogistik GmbH');
      expect(qualified.aiVerdict).toBe('QUALIFIED_BUYER');
      expect(qualified.aiQualificationStage).toBe('SNIPPET_AI');
      expect(qualified.aiBuyerCategory).toBe('医药冷链物流运营商');
      expect(qualified.aiDemandReason).toContain('2-8°C');
      expect(qualified.aiOutreachAngle).toContain('样板');

      // 3) Stage-2 深度验真：抓取官网正文并升级为 WEBSITE_DEEP_AI
      const enrichRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${companyId}/discovery/frontier/prospects/${qualified.id}/enrich`,
        headers: auth(user.token),
        payload: { frontierKey: expBody.frontier.frontierKey },
      });
      expect(enrichRes.statusCode).toBe(200);
      const enrichBody = enrichRes.json();
      expect(enrichBody.prospect.aiQualificationStage).toBe('WEBSITE_DEEP_AI');
      expect(enrichBody.prospect.matchScore).toBe(95);
      expect(enrichBody.prospect.discoveredEmails).toContain('procurement@thermologistik.de');

      // 4) 一键导入客户台：AI 需求研判与切入点自动继承进正式客户档案
      const promoteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${companyId}/discovery/frontier/prospects/${qualified.id}/promote`,
        headers: auth(user.token),
        payload: { frontierKey: expBody.frontier.frontierKey },
      });
      expect(promoteRes.statusCode).toBe(200);
      const promoteBody = promoteRes.json();
      const customer = await repository.getCustomer({ ...user.principal, role: 'OWNER' }, promoteBody.customerId);
      expect(customer).toBeTruthy();
      expect(customer?.buyerType).toBe('GDP 医药冷链承运商');
      expect(String(customer?.profile?.['businessSummary'] ?? '')).toContain('AI需求研判：');
      expect(String(customer?.profile?.['businessSummary'] ?? '')).toContain('切入建议：');
      // 0.4 评分诚实化：研判阶段随转化穿透客户档案——BE-06 自动放行闸据此分辨 AI 研判分与启发式噪声分
      expect(customer?.profile?.['aiQualificationStage']).toBe('WEBSITE_DEEP_AI');
    } finally {
      await app.close();
    }
  }, 15_000);
});
