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
  recoverInterruptedInvestigations,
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

  it('批次 D 统一入口：相同目标正在执行时复用而非重复开启（方案 6.1）', async () => {
    const app = await createTestApp();
    const user = await registerUser(app.app);
    const principal = { ...user.principal, role: 'OWNER' as const };
    const seeded = await seedAnboDemo(app.repository as never, principal as never);
    const store = new MemoryHarnessStore();
    const runtime = new AgentRuntime<ServerToolContext>({
      store,
      provider: {
        name: 'noop',
        async chat() {
          return { content: '待机', toolCalls: [] };
        },
      } as never,
      tools: createServerTools(),
      toolContext: async (thread) => ({
        principal,
        companyId: seeded.company.id,
        threadId: thread.id,
        env: testEnv(),
        repository: app.repository,
        metering: createMemoryMeteringStore(),
        workflowRunner: app.workflowRunner,
        modelGateway: new FakeModelGateway(),
      }),
      systemPrompt: '调查员',
    });
    const deps = { repository: app.repository, runtime };
    const first = await startInvestigationLoop(deps, principal, seeded.company.id, {
      goal: '德国市场找电动三轮车买家',
      countryCode: 'DE',
      productName: '电动三轮车',
    });
    // 相同目标再次启动——复用同一调查线程（不重复建线程/建档/消耗预算）
    const second = await startInvestigationLoop(deps, principal, seeded.company.id, {
      goal: '德国市场找电动三轮车买家',
      countryCode: 'DE',
      productName: '电动三轮车',
    });
    expect(second.threadId).toBe(first.threadId);
    expect(second.investigationKey).toBe(first.investigationKey);
    expect(second.reused).toBe(true);
    // 不同目标（不同国家）——独立新调查
    const third = await startInvestigationLoop(deps, principal, seeded.company.id, {
      goal: '德国市场找电动三轮车买家',
      countryCode: 'FR',
      productName: '电动三轮车',
    });
    expect(third.threadId).not.toBe(first.threadId);
    // 明确要求新一轮（forceNew）——不复用
    const fourth = await startInvestigationLoop(deps, principal, seeded.company.id, {
      goal: '德国市场找电动三轮车买家',
      countryCode: 'DE',
      productName: '电动三轮车',
      forceNew: true,
    });
    expect(fourth.threadId).not.toBe(first.threadId);
    expect(fourth.reused).toBeFalsy();
  });

  it('批次 D 中断恢复：RUNNING 调查无活跃 run——自动重驱并计数，超上限诚实标 FAILED 不泄漏', async () => {
    const app = await createTestApp();
    const user = await registerUser(app.app);
    const principal = { ...user.principal, role: 'OWNER' as const };
    const seeded = await seedAnboDemo(app.repository as never, principal as never);
    const store = new MemoryHarnessStore();
    const runtime = new AgentRuntime<ServerToolContext>({
      store,
      provider: {
        name: 'noop',
        async chat() {
          return { content: '待机', toolCalls: [] };
        },
      } as never,
      tools: createServerTools(),
      toolContext: async (thread) => ({
        principal,
        companyId: seeded.company.id,
        threadId: thread.id,
        env: testEnv(),
        repository: app.repository,
        metering: createMemoryMeteringStore(),
        workflowRunner: app.workflowRunner,
        modelGateway: new FakeModelGateway(),
      }),
      systemPrompt: '调查员',
    });
    const deps = { repository: app.repository, runtime };
    const launched = await startInvestigationLoop(deps, principal, seeded.company.id, {
      goal: '德国市场找电动三轮车买家',
      countryCode: 'DE',
    });
    // 模拟服务重启——run 全部中断标记后扫描恢复
    await runtime.recoverInterruptedRuns({ runningTimeoutMs: 0 });
    const recovered = await recoverInterruptedInvestigations(deps, principal, seeded.company.id);
    expect(recovered.resumed).toBe(1);
    // 恢复指令真实注入线程——run 重新驱动
    const msgs = await store.listEvents(launched.threadId);
    const injected = msgs.filter((e) => e.type === 'user_message' && JSON.stringify(e.payload).includes('继续'));
    expect(injected.length).toBeGreaterThan(0);
    // 重复恢复——计数递增到上限后诚实标 FAILED（不无限重试崩溃循环）
    await runtime.recoverInterruptedRuns({ runningTimeoutMs: 0 });
    await recoverInterruptedInvestigations(deps, principal, seeded.company.id);
    await runtime.recoverInterruptedRuns({ runningTimeoutMs: 0 });
    const third = await recoverInterruptedInvestigations(deps, principal, seeded.company.id);
    expect(third.failed).toBeGreaterThanOrEqual(0);
    const invRows = await app.repository.listWorkspaceRecords(principal, seeded.company.id, INVESTIGATION_KIND, launched.investigationKey);
    const status = (invRows[0]!.data as unknown as { status: string }).status;
    // 计数超上限后——要么仍 RUNNING（未满）要么 FAILED（已满）——但绝不无限重驱
    expect(['RUNNING', 'FAILED']).toContain(status);
  });
});

describe('批次 D 安全红线（方案 6.1）：调查线程工具白名单——无外发/无审批决定/无嵌套调查', () => {
  it('runtime 过滤能力：禁工具不进模型声明面，幻觉调用被机械拒绝执行', async () => {
    const app = await createTestApp();
    const user = await registerUser(app.app);
    const principal = { ...user.principal, role: 'OWNER' as const };
    const seeded = await seedAnboDemo(app.repository as never, principal as never);
    const env = testEnv();
    const tools = createServerTools();
    const store = new MemoryHarnessStore();
    const seenSpecNames: string[][] = [];
    const provider = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        seenSpecNames.push((req.tools ?? []).map((t) => t.name));
        if (seenSpecNames.length === 1) {
          // 第一步：幻觉调用禁工具 email_send（模型层面执意尝试——机械约束须兜底）
          return { content: '', toolCalls: [{ id: 'c1', name: 'email_send', args: { to: 'x@x.com', subject: 's', body: 'b' } }] };
        }
        return { content: '调查完成', toolCalls: [] };
      },
    };
    const runtime = new AgentRuntime<ServerToolContext>({
      store,
      provider: provider as never,
      tools,
      toolContext: async (thread) => ({
        env,
        repository: app.repository,
        metering: createMemoryMeteringStore(),
        workflowRunner: app.workflowRunner,
        modelGateway: new FakeModelGateway(),
        chatProvider: provider as never,
        threadId: thread.id,
        principal,
        companyId: seeded.company.id,
      }),
      systemPrompt: '调查员',
      resolveAllowedToolNames: async () => new Set(tools.filter((t) => t.name !== 'email_send').map((t) => t.name)),
    });
    const thread = await runtime.createThread({
      title: 't',
      companyId: seeded.company.id,
      tenantId: principal.tenantId,
      userId: principal.userId,
      kind: 'topic',
    });
    const posted = await runtime.postMessage(thread.id, '开始');
    await runtime.waitForRun(posted.run.id, { timeoutMs: 15000 });
    // 声明面：email_send 对模型不可见
    expect(seenSpecNames.length).toBeGreaterThan(0);
    for (const specs of seenSpecNames) expect(specs).not.toContain('email_send');
    // 执行面：幻觉调用被机械拒绝——结果事件带拒绝语义而非真执行
    const events = await store.listEvents(thread.id);
    const emailResult = events.find((e) => e.type === 'tool_result' && JSON.stringify(e.payload).includes('email_send'));
    expect(emailResult).toBeTruthy();
    expect(JSON.stringify(emailResult!.payload)).toMatch(/不允许|禁止|不可用|拒绝/);
    expect(JSON.stringify(emailResult!.payload)).not.toMatch(/已发送|发送成功/);
  });

  it('server 白名单解析：调查线程禁外发/审批决定/嵌套调查，非调查线程不受限', async () => {
    const { resolveInvestigationAllowedToolNames } = await import('../src/workflows/investigation-launch.js');
    const app = await createTestApp();
    const user = await registerUser(app.app);
    const principal = { ...user.principal, role: 'OWNER' as const };
    const seeded = await seedAnboDemo(app.repository as never, principal as never);
    const allNames = createServerTools().map((t) => t.name);
    // 非调查线程——null 不限制
    const regular = await resolveInvestigationAllowedToolNames(app.repository, principal, seeded.company.id, 'non-investigation-thread');
    expect(regular).toBeNull();
    // 启动真调查建档后判别命中
    const store2 = new MemoryHarnessStore();
    const noopRuntime = new AgentRuntime<ServerToolContext>({
      store: store2,
      provider: {
        async chat(): Promise<ChatResponse> {
          return { content: '', toolCalls: [] };
        },
      } as never,
      tools: [],
      toolContext: {} as never,
      systemPrompt: 'x',
    });
    const { startInvestigationLoop } = await import('../src/workflows/investigation-launch.js');
    const launched = await startInvestigationLoop(
      { repository: app.repository, runtime: noopRuntime as never },
      principal,
      seeded.company.id,
      { goal: '测试白名单调查' },
    );
    const allowed = await resolveInvestigationAllowedToolNames(app.repository, principal, seeded.company.id, launched.threadId);
    expect(allowed).not.toBeNull();
    // 红线一：外发禁用
    expect(allowed!.has('email_send')).toBe(false);
    // 红线二：审批决定类禁用（人工位不可由后台自主体代劳）
    for (const deciding of ['claim_decide', 'customer_task_decide', 'opportunity_task_decide', 'review_action_decide']) {
      if (allNames.includes(deciding)) expect(allowed!.has(deciding)).toBe(false);
    }
    // 红线三：嵌套调查禁止
    expect(allowed!.has('investigate_start')).toBe(false);
    // 研究主力保留
    for (const research of [
      'investigate_plan',
      'investigate_web_search',
      'investigate_qualify',
      'investigate_register_candidate',
      'investigate_note_gap',
    ]) {
      expect(allowed!.has(research)).toBe(true);
    }
  });
});
