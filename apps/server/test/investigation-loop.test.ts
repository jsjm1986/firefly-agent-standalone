/**
 * Harness 后台调查循环端到端测试（重构计划 1.2 验收）。
 *
 * 验证循环全链：启动器建线程/建档/发令 → 调查员人格 system prompt 装配 →
 * agent 自主计划-搜索-抓取-研判-登记-声明缺口-收尾 → 状态 COMPLETED。
 * 步数预算按线程解析（调查 50 vs 常规 20）；锚定纪律在循环中同样强制。
 */
import { describe, expect, it, vi } from 'vitest';
import { AgentRuntime, MemoryHarnessStore, type ChatRequest, type ChatResponse } from '@firefly/harness';
import { FakeModelGateway, seedAnboDemo } from '@firefly/domain';
import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { INVESTIGATION_KIND } from '../src/tools/investigate.js';
import {
  buildInvestigationSystemPrompt,
  loadInvestigationForThread,
  startInvestigationLoop,
} from '../src/workflows/investigation-launch.js';
import { createMemoryMeteringStore } from '../src/model/metering.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { testEnv } from '../src/env.js';
import { createTestApp, registerUser } from './helpers/app.js';

const MATERIAL =
  'WeMott GmbH ist ein deutscher Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge. ' +
  'Das Unternehmen vertreibt Lastendreiräder an Kommunen und Logistikbetriebe in ganz Deutschland.';

const QUALIFY_JSON = JSON.stringify({
  verdict: 'QUALIFIED_BUYER',
  dimensions: {
    entityReal: { value: '是', evidence: 'Importeur und Grosshaendler' },
    productRelevance: { value: '直接', evidence: 'elektrische Nutzfahrzeuge' },
  },
  matchScore: 82,
  demandReason: '德国电动商用车进口商，产品直接对口',
  evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
  outreachAngle: '以载货三轮补齐其城市配送线',
});

function fakeWebTools() {
  return {
    async searchWeb() {
      return [
        {
          title: 'WeMott GmbH – Elektro-Nutzfahrzeuge Importeur',
          url: 'https://wemott.example.de/',
          snippet: MATERIAL,
          summary: MATERIAL,
          rerankScore: 0.9,
          authority: 5,
        },
      ];
    },
    async fetchUrl(url: string) {
      if (url.includes('wemott')) return { title: 'WeMott GmbH', content: MATERIAL.repeat(3) };
      return null;
    },
  };
}

/** 剧本化调查员 provider：按已完成的工具调用推进调查剧本；嵌套研判调用按系统提示分辨。 */
function investigatorScriptProvider(captured: { systemPrompts: string[] }) {
  let call = 0;
  return {
    name: 'scripted-investigator',
    async chat(req: ChatRequest): Promise<ChatResponse> {
      call += 1;
      const system = req.messages.find((m) => m.role === 'system');
      // 嵌套资格研判调用（investigate_qualify 内部）
      if (system?.content.includes('资格研判专家')) {
        return { content: QUALIFY_JSON, toolCalls: [] };
      }
      if (system) captured.systemPrompts.push(system.content);
      const toolNames = req.messages.filter((m) => m.role === 'tool').map(() => true).length;
      const emit = (name: string, args: unknown): ChatResponse => ({
        content: null,
        toolCalls: [{ id: `c-${call}`, name, args }],
      });
      // 按工具结果回灌数量推进剧本
      if (toolNames === 0)
        return emit('investigate_plan', {
          investigationKey: 'SELF',
          hypotheses: [{ statement: '德国电动商用车进口商是直接买方', rationale: '三轮配送需求在城市物流旺盛', status: 'OPEN' }],
          directions: [{ label: '进口经销商方向', rationale: '进口商网络覆盖城市物流', priority: 1 }],
        });
      if (toolNames === 1)
        return emit('investigate_web_search', { investigationKey: 'SELF', query: 'elektrische Nutzfahrzeuge Importeur', count: 5 });
      if (toolNames === 2) return emit('investigate_fetch_page', { investigationKey: 'SELF', url: 'https://wemott.example.de/' });
      if (toolNames === 3)
        return emit('investigate_qualify', {
          investigationKey: 'SELF',
          candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de', countryCode: 'DE' },
        });
      if (toolNames === 4) {
        // 批次 B 合法流程：qualificationId 取自上一步研判工具的持久化回执
        const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool');
        const qualPayload = JSON.parse((lastTool as { content: string }).content) as { output?: { qualificationId?: string } };
        return emit('investigate_register_candidate', {
          investigationKey: 'SELF',
          candidate: {
            legalName: 'WeMott GmbH',
            countryCode: 'DE',
            domain: 'wemott.example.de',
            summary: '德国电动商用车进口商，服务市政与物流',
            sourceName: '官网',
            sourceUrl: 'https://wemott.example.de/',
            evidenceQuote: 'Importeur und Grosshaendler fuer elektrische Nutzfahrzeuge',
            qualificationId: qualPayload.output?.qualificationId ?? 'missing-qid',
          },
        });
      }
      if (toolNames === 5)
        return emit('investigate_note_gap', {
          investigationKey: 'SELF',
          statement: '进口商付费海关数据不可访问',
          reason: 'Panjiva 许可未配置',
        });
      if (toolNames === 6)
        return emit('investigate_sufficiency', {
          investigationKey: 'SELF',
          checklist: {
            directionsCoverage: '进口经销商方向完成检索深挖，1 候选入池',
            evidenceQuality: '候选带官网一手逐字锚定',
            gapsDeclared: true,
            deathRecorded: true,
          },
          summary: '德国经销商方向调查充分',
        });
      return { content: '调查完成：1 候选入池，1 缺口声明。', toolCalls: [] };
    },
  };
}

describe('Harness 后台调查循环（1.2）', () => {
  it('端到端：启动→调查员人格→自主循环→登记→收尾 COMPLETED，步数按线程解析', async () => {
    const app = await createTestApp();
    const user = await registerUser(app.app);
    const principal = { ...user.principal, role: 'OWNER' as const };
    const seeded = await seedAnboDemo(app.repository as never, principal as never);
    const env = testEnv();

    const captured = { systemPrompts: [] as string[] };
    const provider = investigatorScriptProvider(captured);
    // 剧本中的 investigationKey 占位符 SELF——启动后替换为真实键（线程 id）
    const origChat = provider.chat.bind(provider);
    let realKey = '';
    provider.chat = async (req: ChatRequest): Promise<ChatResponse> => {
      const res = await origChat(req);
      if (realKey) {
        for (const tc of res.toolCalls) {
          if (tc.args && typeof tc.args === 'object' && (tc.args as Record<string, unknown>)['investigationKey'] === 'SELF')
            (tc.args as Record<string, unknown>)['investigationKey'] = realKey;
        }
      }
      return res;
    };

    const store = new MemoryHarnessStore();
    const ctxBase: Omit<ServerToolContext, 'principal' | 'companyId'> & {} = {
      env,
      repository: app.repository,
      metering: createMemoryMeteringStore(),
      workflowRunner: app.workflowRunner,
      modelGateway: new FakeModelGateway(),
      chatProvider: provider as never,
      deepseekWebTools: fakeWebTools() as never,
      threadId: 'investigation-thread-placeholder',
    };
    const tools = createServerTools();
    const runtime = new AgentRuntime<ServerToolContext>({
      store,
      provider: provider as never,
      tools,
      toolContext: async (thread) => ({
        ...ctxBase,
        principal,
        companyId: seeded.company.id,
        threadId: thread.id,
      }),
      systemPrompt: async (thread) => {
        const inv = await loadInvestigationForThread(app.repository, principal, seeded.company.id, thread.id).catch(() => null);
        if (!inv) return '常规对话人格';
        return buildInvestigationSystemPrompt({
          companyName: '安玻测试企业',
          goal: inv.goal,
          investigationKey: thread.id,
          statusLine: `范围：${inv.scope.countryCode ?? ''}。已登记候选 ${inv.counters.candidatesRegistered}。`,
        });
      },
      maxSteps: async (thread) => {
        const inv = await loadInvestigationForThread(app.repository, principal, seeded.company.id, thread.id).catch(() => null);
        return inv ? env.AGENT_INVESTIGATION_MAX_STEPS : env.AGENT_MAX_STEPS;
      },
    });

    // 启动调查循环
    const launched = await startInvestigationLoop({ repository: app.repository, runtime }, principal, seeded.company.id, {
      goal: '德国市场找电动三轮车买家',
      countryCode: 'DE',
      productName: '电动三轮车',
    });
    realKey = launched.investigationKey;
    expect(launched.investigationKey).toBe(launched.threadId);

    const finished = await runtime.waitForRun(launched.runId);
    expect(finished.status).toBe('completed');
    // 步数预算按线程解析为调查配额
    expect(finished.maxSteps).toBe(env.AGENT_INVESTIGATION_MAX_STEPS);
    expect(finished.maxSteps).toBeGreaterThan(env.AGENT_MAX_STEPS);

    // 调查员人格装配验证：首步 system prompt 含调查纪律
    expect(captured.systemPrompts.length).toBeGreaterThan(0);
    expect(captured.systemPrompts[0]).toContain('外贸 B2B 调查员');
    expect(captured.systemPrompts[0]).toContain('证据铁律');
    expect(captured.systemPrompts[0]).toContain('德国市场找电动三轮车买家');

    // 终态：调查记录 COMPLETED，充分性落库
    const rows = await app.repository.listWorkspaceRecords(principal, seeded.company.id, INVESTIGATION_KIND, launched.investigationKey);
    const data = rows[0]!.data as unknown as {
      status: string;
      sufficiency: { summary: string } | null;
      counters: { candidatesRegistered: number; searches: number; fetches: number; qualifyCalls: number };
      gaps: unknown[];
    };
    expect(data.status).toBe('COMPLETED');
    expect(data.sufficiency?.summary).toContain('调查充分');
    expect(data.counters.candidatesRegistered).toBe(1);
    expect(data.counters.qualifyCalls).toBe(1);
    expect(data.gaps.length).toBe(1);

    // 候选入池：逐字锚定+stage 推导（官网深读）
    const pool = await app.repository.listWorkspaceRecords(principal, seeded.company.id, 'PROSPECT_POOL', 'DE::电动三轮车');
    const items = (
      pool[0]!.data as { items: { legalName: string; aiQualificationStage: string; aiEvidenceQuote: string; matchScore: number }[] }
    ).items;
    expect(items.length).toBe(1);
    expect(items[0]!.legalName).toBe('WeMott GmbH');
    expect(items[0]!.aiQualificationStage).toBe('WEBSITE_DEEP_AI');
    expect(items[0]!.matchScore).toBe(82);
  });

  it('常规线程步数预算维持原上限（对照）', async () => {
    const app = await createTestApp();
    const user = await registerUser(app.app);
    const principal = { ...user.principal, role: 'OWNER' as const };
    const seeded = await seedAnboDemo(app.repository as never, principal as never);
    const env = testEnv();
    const store = new MemoryHarnessStore();
    const provider = {
      chat: vi.fn(async () => ({ content: '好的。', toolCalls: [] })),
    };
    const runtime = new AgentRuntime<ServerToolContext>({
      store,
      provider: provider as never,
      tools: [],
      toolContext: async () => ({
        principal,
        companyId: seeded.company.id,
        env,
        repository: app.repository,
        metering: createMemoryMeteringStore(),
        workflowRunner: app.workflowRunner,
        modelGateway: new FakeModelGateway(),
      }),
      systemPrompt: '常规',
      maxSteps: async (thread) => {
        const inv = await loadInvestigationForThread(app.repository, principal, seeded.company.id, thread.id).catch(() => null);
        return inv ? env.AGENT_INVESTIGATION_MAX_STEPS : env.AGENT_MAX_STEPS;
      },
    });
    const thread = await runtime.createThread({ userId: principal.userId, companyId: seeded.company.id, tenantId: principal.tenantId });
    const { run } = await runtime.postMessage(thread.id, '你好');
    const finished = await runtime.waitForRun(run.id);
    expect(finished.maxSteps).toBe(env.AGENT_MAX_STEPS);
  });

  it('锚定纪律在循环中强制：剧本编造引文时登记被拒，候选不入池', async () => {
    const app = await createTestApp();
    const user = await registerUser(app.app);
    const principal = { ...user.principal, role: 'OWNER' as const };
    const seeded = await seedAnboDemo(app.repository as never, principal as never);
    const env = testEnv();
    // 剧本：抓取后直接登记——但引文系编造
    let call = 0;
    const badProvider = {
      name: 'bad-investigator',
      async chat(req: ChatRequest): Promise<ChatResponse> {
        call += 1;
        const toolCount = req.messages.filter((m) => m.role === 'tool').length;
        const emit = (name: string, args: unknown): ChatResponse => ({ content: null, toolCalls: [{ id: `b-${call}`, name, args }] });
        if (toolCount === 0) return emit('investigate_fetch_page', { investigationKey: 'SELF', url: 'https://wemott.example.de/' });
        if (toolCount === 1)
          return emit('investigate_qualify', {
            investigationKey: 'SELF',
            candidate: { legalName: 'WeMott GmbH', domain: 'wemott.example.de', countryCode: 'DE' },
          });
        if (toolCount === 2) {
          // 批次 B 合法流程：先取研判 ID——再以编造引文登记，验证锚定闸在资格闸通过后仍独立执法
          const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool');
          const qualPayload = JSON.parse((lastTool as { content: string }).content) as { output?: { qualificationId?: string } };
          return emit('investigate_register_candidate', {
            investigationKey: 'SELF',
            candidate: {
              legalName: 'WeMott GmbH',
              countryCode: 'DE',
              domain: 'wemott.example.de',
              summary: '德国进口商',
              sourceName: '官网',
              sourceUrl: 'https://wemott.example.de/',
              evidenceQuote: '凭空编造不存在的引文字符串',
              qualificationId: qualPayload.output?.qualificationId ?? 'missing-qid',
            },
          });
        }
        return { content: '结束', toolCalls: [] };
      },
    };
    let realKey = '';
    const origChat = badProvider.chat.bind(badProvider);
    badProvider.chat = async (req: ChatRequest): Promise<ChatResponse> => {
      const res = await origChat(req);
      if (realKey)
        for (const tc of res.toolCalls)
          if (tc.args && typeof tc.args === 'object' && (tc.args as Record<string, unknown>)['investigationKey'] === 'SELF')
            (tc.args as Record<string, unknown>)['investigationKey'] = realKey;
      return res;
    };
    const store = new MemoryHarnessStore();
    const runtime = new AgentRuntime<ServerToolContext>({
      store,
      provider: badProvider as never,
      tools: createServerTools(),
      toolContext: async (thread) => ({
        principal,
        companyId: seeded.company.id,
        threadId: thread.id,
        env,
        repository: app.repository,
        metering: createMemoryMeteringStore(),
        workflowRunner: app.workflowRunner,
        modelGateway: new FakeModelGateway(),
        deepseekWebTools: fakeWebTools() as never,
      }),
      systemPrompt: '调查员',
    });
    const launched = await startInvestigationLoop({ repository: app.repository, runtime }, principal, seeded.company.id, {
      goal: '德国市场调查',
      countryCode: 'DE',
    });
    realKey = launched.investigationKey;
    await runtime.waitForRun(launched.runId);
    // 编造引文登记被拒——pool 为空或不存在
    const pool = await app.repository.listWorkspaceRecords(principal, seeded.company.id, 'PROSPECT_POOL', 'DE::通用');
    const items = pool.length ? ((pool[0]!.data as { items?: unknown[] }).items ?? []) : [];
    expect(items.length).toBe(0);
    // 工具错误已回灌模型（transcript 含拒绝信息）
    const events = await store.listEvents(launched.threadId);
    const toolResults = events.filter((e) => e.type === 'tool_result' && e.payload['ok'] === false);
    expect(toolResults.length).toBeGreaterThan(0);
    expect(JSON.stringify(toolResults[0]!.payload)).toMatch(/逐字切片/);
  });
});
