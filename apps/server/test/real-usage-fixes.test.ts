import { describe, expect, it, vi } from 'vitest';
import {
  computeTradeCapabilityAssessment,
  deepEnrichFrontierProspect,
  executeFrontierExplorationRound,
  initializeDiscoveryFrontier,
  type DeepSeekWebTools,
} from '@firefly/domain';
import { AgentRuntime, ChatProviderError, FallbackChatProvider, MemoryHarnessStore } from '@firefly/harness';
import { z } from 'zod';
import { inheritedReview } from '../src/db/profile-facts.js';
import type { Claim } from '../src/db/types.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { createServerTools } from '../src/tools/index.js';
import { updateGlobalMarketPortfolio } from '../src/workflows/global-market-portfolio.js';
import { reconcileQuestions, researchState } from '../src/workflows/business-state.js';
import { profileReadiness } from '../src/workflows/profile-readiness.js';
import { buildTradeAssessmentReportHtml } from '../src/routes/trade-assessment-report.js';
import { getPriceCatalog, savePriceCatalog } from '../src/workflows/autopilot.js';
import { saveSmtpMailbox } from '../src/mail/smtp-imap.js';
import { saveCompanyBank } from '../src/lib/company-bank.js';
import { marketResearchScope } from '../src/workflows/market-selection.js';
import { documentChecklistBlock } from '../src/tools/ui-blocks.js';
import { loadEnv } from '../src/env.js';
import type { Principal } from '@firefly/shared';

const testEnv = loadEnv({
  ...process.env,
  NODE_ENV: 'test',
  STORAGE_BACKEND: 'memory',
  JWT_SECRET: 'real-usage-fixes-test-secret-32-chars',
  REDIS_URL: '',
  POSTGRES_URL: '',
  DATABASE_URL: '',
});

const principal: Principal = {
  tenantId: '11111111-1111-4111-8111-111111111888',
  userId: '22222222-2222-4222-8222-222222222888',
  email: 'owner@realusage.test',
  role: 'OWNER',
};

describe('真实使用场景 6 项核心修复回归测试', () => {
  it('1. profile_add_note 兼容 SchemaForm 表单提交格式去空格/列表符，但仍拦截编造内容', async () => {
    const repo = new MemoryRepository();
    const company = await repo.createCompany(principal, {
      displayName: '安玻实测',
      legalName: '安玻电力实测有限公司',
      industry: '输配电设备制造',
    });
    const tools = createServerTools();
    const addNote = tools.find((t) => t.name === 'profile_add_note')!;
    const formMsg = [
      '我已完成「六个产品系列分别用在哪里？」表单确认，提交内容如下：',
      '- 标准型钢化玻璃绝缘子 用途：110kV–500kV 交流输电线路悬垂串与耐张串',
      '- 主要卖给谁（可多选）：importer',
      '请基于以上已确认信息继续推进下一步工作。',
    ].join('\n');

    const ctx = {
      repository: repo,
      principal,
      companyId: company.id,
      threadId: 'thread-1',
      env: testEnv,
      latestUserText: async () => formMsg,
      workflowRunner: {
        startWorkflow: vi.fn(async () => ({ runId: 'run-1', status: 'running' })),
      } as never,
    };

    // 省略空格与列表符应正常通过（此前连挂 4 次的真实场景）
    const okRes = await addNote.prepareApproval!(ctx, {
      text: '标准型钢化玻璃绝缘子用途：110kV–500kV 交流输电线路悬垂串与耐张串',
    });
    expect(okRes.args).toMatchObject({ companyId: company.id });

    // 凭空编造的事实仍必须被拒绝
    await expect(
      addNote.prepareApproval!(ctx, {
        text: '我公司已通过美国 FDA 与欧盟 MDR 医疗器械认证',
      }),
    ).rejects.toMatchObject({ code: 'NOTE_CHANGED' });
  });

  it('2. inheritedReview 在模型微调措辞重建画像 V4 时自动继承同源已核准事实，新事实保持 DRAFT', () => {
    const priorApproved: Claim = {
      id: 'c-v3-1',
      tenantId: principal.tenantId,
      companyId: 'co-1',
      profileVersionId: 'pv-3',
      category: 'CORE_PRODUCT',
      product: '标准型钢化玻璃绝缘子',
      claimText: '公司主营产品包含标准型钢化玻璃绝缘子',
      confidence: 0.9,
      status: 'APPROVED',
      evidenceSourceId: 'src-brochure-1',
      evidenceExcerpt: '标准型钢化玻璃绝缘子广泛应用于高电压输电线路。',
      sensitive: false,
      locked: false,
      createdAt: '2026-12-12T00:00:00Z',
    };

    // V4 由 DeepSeek 重抽，措辞略有变化且 category 在中英文间切换，但来源文件与原文摘录一致 -> 自动继承 APPROVED
    const inherited = inheritedReview([priorApproved], {
      category: '主营产品',
      product: '标准型钢化玻璃绝缘子',
      claimText: '主营标准型钢化玻璃绝缘子',
      confidence: 0.88,
      evidenceSourceId: 'src-brochure-1',
      evidenceExcerpt: '标准型钢化玻璃绝缘子广泛应用于高电压输电线路。',
      sensitive: false,
    });
    expect(inherited?.status).toBe('APPROVED');

    // 新增澄清来源的新事实（不同 sourceId）-> 不继承，保持 DRAFT 等复核
    const fresh = inheritedReview([priorApproved], {
      category: 'APPLICATION',
      product: '标准型钢化玻璃绝缘子',
      claimText: '用于 110kV-500kV 交流输电线路悬垂串与耐张串',
      confidence: 0.9,
      evidenceSourceId: 'src-clarify-new',
      evidenceExcerpt: '主要用途：110kV-500kV 交流输电线路悬垂串与耐张串',
      sensitive: false,
    });
    expect(fresh).toBeUndefined();
  });

  it('3. target_market_list 同步返回全球目标市场组合，避免对话误判为 0 目标市场', async () => {
    const repo = new MemoryRepository();
    const company = await repo.createCompany(principal, {
      displayName: '安玻实测',
      legalName: '安玻电力实测有限公司',
      industry: '输配电设备制造',
    });
    await updateGlobalMarketPortfolio(repo, principal, company.id, {
      rolloutMode: 'GLOBAL_AUTO',
      addCountries: ['SA'],
    });
    const tools = createServerTools();
    const listTool = tools.find((t) => t.name === 'target_market_list')!;
    const res = await listTool.execute(
      {
        repository: repo,
        principal,
        companyId: company.id,
        env: testEnv,
        workflowRunner: {} as never,
      },
      {},
    );
    expect(res.summary).toContain('沙特阿拉伯');
    expect(res.summary).toContain('frontier_explore_next');
    expect((res.output as { globalPortfolio?: { activeCountries: unknown[] } }).globalPortfolio?.activeCountries).toHaveLength(1);
  });

  it('4. 潜客清洗拒绝阿语 SEO 标题与裸域名，首轮撞重自动换切口翻新，深挖从联系页与联网反查挖出邮箱', async () => {
    const planInput = {
      companyName: '安玻电力',
      productName: '钢化玻璃绝缘子',
      countryCode: 'SA',
      englishNames: ['glass insulator'],
      positiveKeywords: ['overhead line insulator'],
    };
    const frontier = initializeDiscoveryFrontier(planInput, { seenDomains: ['already-seen.sa'] });
    const searchCalls: string[] = [];
    const dsTools: DeepSeekWebTools = {
      searchWeb: vi.fn(async ({ query }) => {
        searchCalls.push(query);
        if (searchCalls.length === 1) {
          // 第一次全部撞重，触发自动换切口补查
          return [{ title: 'Old Co', url: 'https://already-seen.sa/', snippet: 'old', summary: 'old', siteName: 'Old Co' }];
        }
        if (query.includes('"@unitedforce.sa"')) {
          return [
            {
              title: 'United Force Saudi Procurement',
              url: 'https://unitedforce.sa/tender-guide',
              snippet: 'Send vendor RFQ to procurement@unitedforce.sa or sales@unitedforce.sa',
              summary: 'Official contact procurement@unitedforce.sa',
            },
          ];
        }
        return [
          {
            title: 'عوازل قضبان التوصيل في المملكة العربية السعودية - United Force Trading Co.',
            url: 'https://unitedforce.sa/products/insulators',
            snippet: 'Electrical grid distributor in Riyadh',
            summary: 'Electrical distributor',
          },
          {
            title: 'Home',
            url: 'https://alfozan.com.sa/',
            snippet: 'Al Fozan Electrical materials',
            summary: 'Electrical materials trading',
          },
        ];
      }),
      fetchUrl: vi.fn(async (url) => {
        if (url.includes('contact')) {
          return { title: 'Contact Us', content: 'Reach us at info [at] unitedforce [dot] sa, hr@unitedforce.sa or a@unitedforce.sa' };
        }
        return {
          title: 'United Force Trading Co.',
          content: 'Leading power grid distributor in Saudi Arabia. Visit https://unitedforce.sa/en/contact-us for inquiries.',
        };
      }),
    };

    const round = await executeFrontierExplorationRound(frontier, [], planInput, {
      sliceCount: 1,
      deepseekWebTools: dsTools,
      skipNetworkProbe: true,
    });
    expect(searchCalls.length).toBeGreaterThanOrEqual(2);
    expect(round.newProspects.some((p) => p.legalName === 'United Force Trading Co.')).toBe(true);
    expect(round.newProspects.some((p) => p.legalName === 'Alfozan')).toBe(true);
    expect(round.newProspects.every((p) => !p.legalName.includes('عوازل قضبان'))).toBe(true);

    const uf = round.newProspects.find((p) => p.domain === 'unitedforce.sa')!;
    const enriched = await deepEnrichFrontierProspect(uf, {
      productName: '钢化玻璃绝缘子',
      deepseekWebTools: dsTools,
      fetchFn: (async () => new Response('', { status: 404 })) as typeof fetch,
      dnsResolver: {
        resolveMx: async () => [{ exchange: 'mail.unitedforce.sa', priority: 10 }],
        resolveTxt: async () => [],
      },
      websiteReader: { fetch: async () => null },
    });
    expect(enriched.discoveredEmails).toEqual(expect.arrayContaining(['procurement@unitedforce.sa', 'info@unitedforce.sa']));
    expect(enriched.discoveredEmails).not.toContain('hr@unitedforce.sa');
    expect(enriched.discoveredEmails).not.toContain('a@unitedforce.sa');
    // 采购/销售专属邮箱排在 info@ 前面
    expect(enriched.discoveredEmails?.[0]).toBe('procurement@unitedforce.sa');
  });

  it('5. FallbackChatProvider 连续额度耗尽指数拉长冷却时间并在恢复后归零', async () => {
    let clock = 1_000_000;
    let fail = true;
    const notices: Array<{ cooldownUntil: string }> = [];
    const primary = {
      chat: vi.fn(async () => {
        if (fail) {
          throw new ChatProviderError('OpenAI', 'OpenAI 账户余额不足', {
            retryable: false,
            upstreamStatus: 429,
            quotaExhausted: true,
          });
        }
        return { content: 'openai-ok', toolCalls: [] };
      }),
    };
    const fallback = {
      chat: vi.fn(async () => ({ content: 'deepseek-ok', toolCalls: [] })),
    };
    const provider = new FallbackChatProvider({
      primary,
      fallback,
      cooldownMs: 10 * 60_000, // 10 min
      now: () => clock,
      onFallback: (n) => notices.push({ cooldownUntil: n.cooldownUntil }),
    });

    // 第 1 次失败 -> 冷却 10 分钟
    await provider.chat({ messages: [], tools: [] });
    expect(Date.parse(notices[0]!.cooldownUntil) - clock).toBe(10 * 60_000);

    // 11 分钟后探测再次失败 -> 升级为 60 分钟（6x）
    clock += 11 * 60_000;
    await provider.chat({ messages: [], tools: [] });
    expect(Date.parse(notices[1]!.cooldownUntil) - clock).toBe(60 * 60_000);

    // 61 分钟后探测仍失败 -> 升级为 6 小时上限
    clock += 61 * 60_000;
    await provider.chat({ messages: [], tools: [] });
    expect(Date.parse(notices[2]!.cooldownUntil) - clock).toBe(6 * 3_600_000);

    // 恢复后计数清零
    clock += 6 * 3_600_000 + 1000;
    fail = false;
    const recovered = await provider.chat({ messages: [], tools: [] });
    expect(recovered.content).toBe('openai-ok');
  });

  it('6. 同工具连续失败 ≥2 次自动熔断阻止死循环 + 孤儿 waiting_approval 自动清理放行新消息', async () => {
    const store = new MemoryHarnessStore();
    let execCount = 0;
    const flakyTool = {
      name: 'flaky_write',
      description: '总是失败的工具',
      inputSchema: z.object({}),
      riskLevel: 'read' as const,
      approval: 'never' as const,
      async execute() {
        execCount += 1;
        throw new Error('模拟持久失败');
      },
    };
    let turn = 0;
    const provider = {
      chat: vi.fn(async (req: { messages: Array<{ role: string; content?: string | null }> }) => {
        turn += 1;
        const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool');
        if (lastTool?.content?.includes('系统已熔断')) {
          return { content: '已收到熔断提示，停止重试并向你说明情况。', toolCalls: [] };
        }
        return { content: null, toolCalls: [{ id: `call-${turn}`, name: 'flaky_write', args: {} }] };
      }),
    };
    const runtime = new AgentRuntime({
      store,
      provider,
      tools: [flakyTool],
      toolContext: async () => ({}),
      systemPrompt: async () => 'sys',
      maxSteps: 10,
    });
    const thread = await runtime.createThread({ userId: 'u-1' });
    const { run } = await runtime.postMessage(thread.id, '执行测试');
    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');
    // 仅真实执行了 2 次，第 3 次被熔断器拦截，未触发 MAX_STEPS_EXCEEDED
    expect(execCount).toBe(2);

    // 模拟崩溃残留的孤儿 waiting_approval（无对应 pending approval）
    const now = new Date().toISOString();
    await store.createRun({
      id: 'orphan-run-1',
      threadId: thread.id,
      status: 'waiting_approval',
      steps: 1,
      maxSteps: 10,
      pendingApprovalId: 'missing-approval-id',
      startedAt: now,
      updatedAt: now,
    });
    const nextPost = await runtime.postMessage(thread.id, '继续下一步');
    // 不得被吞为 steer 卡死，应自动清理孤儿 run 并启动新 run
    expect(nextPost.steered).toBe(false);
    expect(nextPost.run.id).not.toBe('orphan-run-1');
    const orphanAfter = await store.getRun('orphan-run-1');
    expect(orphanAfter?.status).toBe('failed');
  });

  it('7. researchState 同步全球目标市场组合（marketReady=true）且兼容「产品规格与标准」「核心用途」就绪判定', async () => {
    const repo = new MemoryRepository();
    const company = await repo.createCompany(principal, {
      displayName: '瑞达实测',
      legalName: '瑞达新能源实测有限公司',
      industry: '装备制造',
    });
    await updateGlobalMarketPortfolio(repo, principal, company.id, {
      rolloutMode: 'GLOBAL_AUTO',
      addCountries: ['AU'],
    });
    const st = await researchState(repo, principal, company.id);
    expect(st.progress.marketReady).toBe(true);

    const ready = profileReadiness(
      [
        {
          id: 'c1',
          category: '产品规格与标准',
          product: 'RUIDA-L215 储能柜',
          claimText: '215kWh 液冷储能柜',
          evidenceSourceId: 's1',
          evidenceExcerpt: '215kWh 液冷储能柜',
        } as Claim,
        {
          id: 'c2',
          category: '核心用途',
          product: 'RUIDA-L215 储能柜',
          claimText: '用于工商业园区削峰填谷与微电网备电',
          evidenceSourceId: 's1',
          evidenceExcerpt: '用于工商业园区削峰填谷',
        } as Claim,
      ],
      'RUIDA-L215 储能柜',
    );
    expect(ready).toMatchObject({ hasProduct: true, hasUse: true });
  });

  it('8. trade_document_create / trade_document_list 对话直出 PI 单证并返回 PDF 链接', async () => {
    const repo = new MemoryRepository();
    const company = await repo.createCompany(principal, {
      displayName: '泰科流体',
      legalName: '无锡泰科流体控制设备有限公司',
      industry: '装备制造',
    });
    const { version: quote } = await repo.createQuoteVersion({
      tenantId: principal.tenantId,
      companyId: company.id,
      actorId: principal.userId,
      idempotencyKey: 'quote-key-1',
      requestHash: 'hash-1',
      candidate: {
        id: '33333333-3333-4333-8333-333333333331',
        createdAt: '2026-12-14T10:00:00Z',
        product: 'DN100 不锈钢球阀',
        quantity: 20,
        incoterm: 'CIF',
        currency: 'USD',
        input: { product: 'DN100 不锈钢球阀', quantity: 20, incoterm: 'CIF', currency: 'USD' },
        breakdown: { unitPrice: '450.00', totalAmount: '9000.00', marginPct: '22.0' },
        warnings: [],
        assumptions: [],
      },
    });
    const tools = createServerTools();
    const createDoc = tools.find((t) => t.name === 'trade_document_create')!;
    const listDoc = tools.find((t) => t.name === 'trade_document_list')!;
    const ctx = {
      repository: repo,
      principal,
      companyId: company.id,
      env: testEnv,
      workflowRunner: {} as never,
    };

    const created = await createDoc.execute(ctx, {
      type: 'PI',
      orderRef: 'PO-2026-88',
      bank: 'Bank of China Suzhou Branch',
    });
    const out = created.output as { document: { id: string; type: string }; pdfUrl: string };
    expect(out.document.type).toBe('PI');
    expect(out.pdfUrl).toContain(`/quotations/${quote.id}/documents/${out.document.id}/pdf`);

    const listed = await listDoc.execute(ctx, {});
    expect((listed.output as { items: unknown[] }).items).toHaveLength(1);
  });

  it('9. 外贸能力评估按企业地域自动切换全国通用口径（非川企不出现成都海关/川商发，川企保留四川版）', () => {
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
    const suzhou = computeTradeCapabilityAssessment({
      id: 'assess-sz',
      version: 1,
      assessedAt: '2026-12-14T10:00:00Z',
      modelProvider: 'deterministic',
      modelName: 'test',
      context: {
        ...baseCtx,
        company: { id: 'co-sz', legalName: '苏州瑞达新能源储能科技有限公司', displayName: '瑞达储能', industry: '储能设备制造' },
      },
    });
    expect(suzhou.regionScope).toBe('NATIONAL');
    const serializedSuzhou = JSON.stringify(suzhou);
    expect(serializedSuzhou).not.toContain('成都海关');
    expect(serializedSuzhou).not.toContain('四川省商务厅');
    expect(serializedSuzhou).not.toContain('川商发');
    expect(serializedSuzhou).not.toContain('川行天下');
    const suzhouHtml = buildTradeAssessmentReportHtml(suzhou);
    expect(suzhouHtml).toContain('全国通用六力模型');
    expect(suzhouHtml).not.toContain('川商发〔2025〕16号');

    const sichuan = computeTradeCapabilityAssessment({
      id: 'assess-sc',
      version: 1,
      assessedAt: '2026-12-14T10:00:00Z',
      modelProvider: 'deterministic',
      modelName: 'test',
      context: {
        ...baseCtx,
        company: { id: 'co-sc', legalName: '四川安玻电力科技有限公司', displayName: '安玻电力', industry: '输配电设备' },
      },
    });
    expect(sichuan.regionScope).toBe('SICHUAN');
    expect(JSON.stringify(sichuan.policyMatches)).toContain('川商发〔2025〕16号');
  });

  it('10. price_catalog_upsert 未提供箱规时不编造 20kg/0.06m³，标记 packagingConfirmed=false', async () => {
    const repo = new MemoryRepository();
    const company = await repo.createCompany(principal, {
      displayName: '瑞达储能',
      legalName: '苏州瑞达新能源储能科技有限公司',
      industry: '装备制造',
    });
    const tools = createServerTools();
    const upsert = tools.find((t) => t.name === 'price_catalog_upsert')!;
    const res = await upsert.execute(
      {
        repository: repo,
        principal,
        companyId: company.id,
        env: testEnv,
        workflowRunner: {} as never,
      },
      {
        productName: 'RUIDA-L215 215kWh 液冷储能柜',
        currency: 'USD',
        unit: 'set',
        exwUnitPrice: '32000',
        moq: 2,
      },
    );
    expect(res.summary).toContain('待补充');
    const saved = await getPriceCatalog(repo, principal, company.id);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ defaultMarginPct: '', loadingPort: '', paymentTerms: '', leadTime: '' });
    expect(saved[0]!.packagingConfirmed).toBe(false);
    expect(saved[0]!.packageGrossKg).toBe('');
    expect(saved[0]!.packageCbm).toBe('');
    expect(saved[0]!.unitsPerPackage).toBe(1);
  });

  it('11. reconcileQuestions 自动释放重复残留的旧 OPEN PROFILE_GAP 并取消对应待答 run', async () => {
    const repo = new MemoryRepository();
    const company = await repo.createCompany(principal, {
      displayName: '安玻实测',
      legalName: '安玻电力实测有限公司',
      industry: '输配电设备',
    });
    await repo.updateWorkspaceRecord(principal, company.id, 'PROFILE_GAP', 'gap-old', {
      status: 'OPEN',
      field: 'application',
      product: '标准型钢化玻璃绝缘子',
      revision: 1,
      runId: 'run-old',
      createdAt: '2026-12-10T01:00:00Z',
    });
    await repo.updateWorkspaceRecord(principal, company.id, 'PROFILE_GAP', 'gap-new', {
      status: 'OPEN',
      field: 'application',
      product: '标准型钢化玻璃绝缘子',
      revision: 1,
      runId: 'run-new',
      createdAt: '2026-12-12T01:00:00Z',
    });
    const cancelled: string[] = [];
    const runner = {
      queryRun: vi.fn(async (id: string) => ({ id, tenantId: principal.tenantId, status: 'waiting' })),
      cancelRun: vi.fn(async (id: string) => {
        cancelled.push(id);
        return true;
      }),
    } as never;

    await reconcileQuestions(repo, principal, company.id, runner);
    expect(cancelled).toEqual(['run-old']);
    const after = await repo.listWorkspaceRecords(principal, company.id, 'PROFILE_GAP');
    const byKey = new Map(after.map((r) => [r.recordKey, r.data['status']]));
    expect(byKey.get('gap-old')).toBe('RELEASED');
    expect(byKey.get('gap-new')).toBe('OPEN');
  });

  it('12. 对话报价单证链接指向 /quotation/:id（无 /trade 死链）、结构化直算正式报价并带真实 PDF 附件发信', async () => {
    const repo = new MemoryRepository();
    const company = await repo.createCompany(principal, {
      displayName: '泰科流体',
      legalName: '无锡泰科流体控制设备有限公司',
      industry: '装备制造',
    });
    const intake = await repo.createCustomerIntake(
      principal,
      company.id,
      [{ legalName: 'Nordic Valve GmbH', countryCode: 'DE', domain: 'nordicvalve.de' }],
      false,
    );
    const customerId = intake[0]!.customerId!;
    await repo.updateCustomer(principal, customerId, { status: 'READY_FOR_OUTREACH' });
    for (const task of await repo.listCustomerTasks(principal, customerId)) await repo.decideCustomerTask(principal, task.id, 'DONE');
    await repo.createCustomerChannel(principal, {
      companyId: company.id,
      customerId,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'buyer@nordicvalve.de',
      displayName: 'Procurement',
      verificationStatus: 'VERIFIED',
    });
    await savePriceCatalog(repo, principal, company.id, [
      {
        id: 'v-dn50',
        productName: 'API 608 Ball Valve DN50',
        hsCode: '848180',
        currency: 'USD',
        unit: 'pcs',
        exwUnitPrice: '100',
        defaultMarginPct: '20',
        moq: 10,
        leadTime: '20 days',
        paymentTerms: '30% T/T deposit',
        unitsPerPackage: 1,
        packageGrossKg: '',
        packageNetKg: '',
        packageCbm: '',
        packagingConfirmed: false,
        loadingPort: 'Shanghai',
        attachmentSourceIds: [],
      },
    ]);
    await saveSmtpMailbox(repo, testEnv, principal, company.id, {
      displayName: 'Taike Export',
      senderEmail: 'sales@taike.test',
      smtpHost: 'smtp.taike.test',
      smtpPort: 465,
      smtpSecure: true,
      smtpUser: 'sales@taike.test',
      smtpPassword: 'secret-password',
      enabled: true,
    });
    await saveCompanyBank(repo, principal, company.id, {
      beneficiary: 'Wuxi Taike Fluid Control Co., Ltd.',
      bankName: 'Bank of China Wuxi Branch',
      swift: 'BKCHCNBJ',
      account: '5566778899',
    });

    const sentPayloads: Array<{ to: string; subject: string; attachments?: Array<{ filename: string; content: Buffer }> }> = [];
    const tools = createServerTools();
    const quoteTool = tools.find((t) => t.name === 'quote_create_or_update')!;
    const sendQuoteTool = tools.find((t) => t.name === 'quote_send_email')!;
    const ctx = {
      repository: repo,
      principal,
      companyId: company.id,
      env: testEnv,
      workflowRunner: {} as never,
      autopilotDeps: {
        repository: repo,
        env: testEnv,
        smtpTransport: {
          verify: async () => undefined,
          send: async (req: { to: string; subject: string; attachments?: Array<{ filename: string; content: Buffer }> }) => {
            sentPayloads.push(req);
            return { messageId: 'msg-pdf-001' };
          },
        },
      } as never,
    };

    const before = await repo.listQuoteVersions(principal.tenantId, company.id);
    for (const goods of [
      [{ description: '其他型号', quantity: 12, unitCost: 18, unit: 'pcs' }],
      [
        { description: 'API 608 Ball Valve DN50', quantity: 20 },
        { description: '相似品', quantity: 20, unitCost: 88, unit: '箱' },
      ],
      [{ description: 'API 608 Ball Valve DN50', quantity: 20, unit: '箱' }],
      [{ description: 'API 608 Ball Valve DN50', quantity: 1 }],
    ])
      await expect(quoteTool.execute(ctx, { customerName: 'Nordic Valve', term: 'EXW', goods })).rejects.toMatchObject({
        code: 'QUOTE_TERMS_REQUIRED',
      });
    expect(await repo.listQuoteVersions(principal.tenantId, company.id)).toHaveLength(before.length);
    // 对话直接用扁平结构化参数创建正式 EXW 报价（自动读取底价表 100 USD / 20% 毛利 -> 单价 125，总价 2500.00 USD）
    await expect(
      quoteTool.execute(ctx, {
        customerName: 'Nordic Valve',
        term: 'EXW',
        goods: [{ description: 'API 608 Ball Valve DN50', quantity: 20 }],
      }),
    ).rejects.toMatchObject({ code: 'QUOTE_TERMS_REQUIRED', message: expect.stringContaining('工厂交货地点') });
    const qRes = await quoteTool.execute(ctx, {
      customerName: 'Nordic Valve',
      term: 'EXW',
      loadingPort: 'Factory A, Suzhou',
      goods: [{ description: 'API 608 Ball Valve DN50', quantity: 20 }],
    });
    const version = (qRes.output as { version: { id: string; result: { computedTotal: string } } }).version;
    expect(version.result.computedTotal).toBe('2500.00');

    // 验证 DocumentChecklist 链接不再是 /trade 死链
    const checklist = documentChecklistBlock(version as never, []);
    const docs = (checklist.props as { documents: Array<{ url?: string }> }).documents;
    expect(docs[0]?.url).toContain(`/quotation/${version.id}`);
    expect(docs.every((d) => !String(d.url ?? '').startsWith('/trade'))).toBe(true);

    // 对话直接发出正式报价与 PDF 附件
    const sendRes = await sendQuoteTool.execute(ctx, { documentType: 'PI' });
    expect((sendRes.output as { attachedPdfFilename: string }).attachedPdfFilename).toMatch(/^PI-V1-.*\.pdf$/);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.attachments).toHaveLength(1);
    expect(sentPayloads[0]!.attachments![0]!.content.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('13. HS 码 8 位/带点自动归一 6 位 + 工具 JSON 字符串参数容错 + 全部注册工具均生成合法 OpenAI object schema', async () => {
    const parsedScope = marketResearchScope.parse({ hsCode: '8546.10.00' });
    expect(parsedScope.hsCode).toBe('854610');
    const emptyScope = marketResearchScope.parse({ hsCode: '  ' });
    expect(emptyScope.hsCode).toBeUndefined();

    // 校验所有 server 工具转换成 OpenAI JSON Schema 时均为对象结构（含 oneOf/allOf 对象变体，经 runtime 归一化为 type: object）
    const tools = createServerTools();
    for (const tool of tools) {
      const schema = z.toJSONSchema(tool.inputSchema, { io: 'input' }) as Record<string, unknown>;
      const ok =
        schema['type'] === 'object' || Array.isArray(schema['allOf']) || Array.isArray(schema['oneOf']) || Array.isArray(schema['anyOf']);
      expect(ok, `Tool ${tool.name} schema invalid: ${JSON.stringify(schema)}`).toBe(true);
    }

    // 校验 AgentRuntime 自动解包字符串化的 JSON 工具参数（模拟 present_interactive_ui 偶发传字符串）
    const store = new MemoryHarnessStore();
    const uiTool = tools.find((t) => t.name === 'present_interactive_ui')!;
    let step = 0;
    const provider = {
      chat: vi.fn(async () => {
        step += 1;
        if (step === 1) {
          return {
            content: null,
            toolCalls: [
              {
                id: 'call-str-1',
                name: 'present_interactive_ui',
                args: JSON.stringify({
                  summary: '测试卡片',
                  blocks: [{ component: 'Notice', props: { level: 'info', content: '字符串 JSON 自动解包成功' } }],
                }) as unknown as Record<string, unknown>,
              },
            ],
          };
        }
        return { content: '卡片已展示', toolCalls: [] };
      }),
    };
    const runtime = new AgentRuntime({
      store,
      provider,
      tools: [uiTool],
      toolContext: async () => ({}) as never,
      systemPrompt: async () => 'sys',
    });
    const thread = await runtime.createThread({ userId: 'u-1' });
    const { run } = await runtime.postMessage(thread.id, '展示卡片');
    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');
    const events = await store.listEvents(thread.id);
    const toolRes = events.find((e) => e.type === 'tool_result');
    expect((toolRes?.payload as { ok?: boolean })?.ok).toBe(true);
  });
});
