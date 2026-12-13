/**
 * 崩溃恢复语义测试：
 * 1. 审批挂起后「重启」（新 runtime 实例、同一 store），审批到达仍能恢复并完成——
 *    证明恢复路径不依赖任何内存状态，完全由事件流重建；
 * 2. 并发 postMessage 不会产生重复 run。
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeChatProvider } from '../src/fake-chat-provider.js';
import { AgentRuntime } from '../src/runtime.js';
import { MemoryHarnessStore } from '../src/store.js';
import { createDemoTools } from '../src/demo-tools.js';
import { buildSystemPrompt } from '../src/system-prompt.js';
import { collectEvents, deferred, makeRuntime, ScriptedChatProvider } from './helpers.js';

function makeRuntimeOn(store: MemoryHarnessStore): { runtime: AgentRuntime<unknown>; provider: FakeChatProvider } {
  const provider = new FakeChatProvider();
  const runtime = new AgentRuntime<unknown>({
    store,
    provider,
    tools: createDemoTools(),
    toolContext: undefined,
    systemPrompt: buildSystemPrompt(),
  });
  return { runtime, provider };
}

describe('崩溃恢复：审批等待跨重启存活', () => {
  it('挂起后换新 runtime 实例（模拟重启），审批恢复仍完整走完后半程', async () => {
    const store = new MemoryHarnessStore();
    const first = makeRuntimeOn(store);
    const thread = await first.runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(first.runtime, thread.id);

    const { run } = await first.runtime.postMessage(thread.id, '帮我做一下市场研究');
    await first.runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });

    const approvalRequest = events.find((e) => e.type === 'approval.request');
    if (approvalRequest?.type !== 'approval.request') throw new Error('缺少审批请求');

    // 模拟服务重启：丢弃第一个 runtime（其内存循环、订阅全部消失），
    // 在同一 store 上装配全新实例——审批记录与事件流都在 store 中。
    const second = makeRuntimeOn(store);
    const eventsAfterRestart = collectEvents(second.runtime, thread.id);

    await second.runtime.resolveApproval(approvalRequest.approvalId, { decision: 'approved' });
    const finished = await second.runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    // 后半程完整：工具执行成功、终稿产出、SSE 在新实例上推送
    const all = await store.listEvents(thread.id);
    const result = all.find((e) => e.type === 'tool_result');
    expect(result?.payload['ok']).toBe(true);
    expect(eventsAfterRestart.some((e) => e.type === 'tool.end')).toBe(true);
    expect(eventsAfterRestart.some((e) => e.type === 'message.complete')).toBe(true);
    const lastRunStatus = eventsAfterRestart.filter((e) => e.type === 'run.status').at(-1);
    expect(lastRunStatus).toMatchObject({ status: 'completed' });

    // 重建的消息序列满足配对约束（间接验证：模型调用未因格式错误失败）
    expect(second.provider.calls.length).toBeGreaterThanOrEqual(1);
  });
});

describe('并发防护', () => {
  it('并发 postMessage 只为线程创建一个 run，其余并入 steer', async () => {
    // 门控 provider：第一次调用阻塞，保证三条消息到达时 run 确定处于活跃状态
    const gate = deferred<void>();
    const provider = new ScriptedChatProvider(async (_req, index) => {
      if (index === 0) {
        await gate.promise;
      }
      return { content: '好的。', toolCalls: [] };
    });
    const { runtime, store } = makeRuntime({ provider, tools: [] });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const results = await Promise.all([
      runtime.postMessage(thread.id, '今天该做什么'),
      runtime.postMessage(thread.id, '补充：语气尽量正式'),
      runtime.postMessage(thread.id, '再补充：回答尽量简洁'),
    ]);

    const startedCount = results.filter((r) => !r.steered).length;
    expect(startedCount).toBe(1);
    const runIds = new Set(results.map((r) => r.run.id));
    expect(runIds.size).toBe(1);

    // 两个消息降级为 steer 事件
    const all = await store.listEvents(thread.id);
    expect(all.filter((e) => e.type === 'user_message')).toHaveLength(1);
    expect(all.filter((e) => e.type === 'steer')).toHaveLength(2);

    // 放行后：第一个 run 完成；未消费的 steer 由自动续跑接续处理，最终全部 run 完结
    gate.resolve();
    const runId = results[0]?.run.id;
    expect(runId).toBeDefined();
    if (runId) {
      const finished = await runtime.waitForRun(runId, { timeoutMs: 5000 });
      expect(finished.status).toBe('completed');
    }
    // 等待所有 run 到达终态（自动续跑链结束）
    for (let i = 0; i < 400; i += 1) {
      const active = await store.findRunsByStatus(['running', 'waiting_approval', 'waiting_input']);
      if (active.length === 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await store.findRunsByStatus(['running', 'waiting_approval', 'waiting_input'])).toHaveLength(0);
  });
});

it('后台结果领取途中崩溃可以续跑，取消的任务不会被重新唤醒', async () => {
  const store = new MemoryHarnessStore();
  let now = Date.now();
  const cancelled: string[] = [];
  const provider = new ScriptedChatProvider((request) =>
    request.messages.some((message) => message.role === 'tool')
      ? { content: '后台任务结果已收到。', toolCalls: [] }
      : { content: null, toolCalls: [{ id: 'deferred-call', name: 'background_work', args: {} }] },
  );
  const setup = () =>
    new AgentRuntime({
      store,
      provider,
      toolContext: undefined,
      systemPrompt: '',
      now: () => new Date(now),
      runningTimeoutMs: 100,
      tools: [
        {
          name: 'background_work',
          description: '后台工具',
          inputSchema: z.object({}),
          riskLevel: 'read',
          approval: 'never',
          execute: async () => ({ output: null, summary: '后台工具已开始', deferredRef: 'workflow-ref' }),
        },
      ],
      resolveDeferredTool: async () => ({ status: 'completed', output: { count: 1 }, summary: '后台工具已完成' }),
      cancelDeferredTool: async (_thread, ref) => {
        cancelled.push(ref);
      },
    });
  const first = setup();
  const thread = await first.createThread({ userId: 'test-user' });
  const { run } = await first.postMessage(thread.id, '开始后台任务');
  expect((await first.waitForRun(run.id, { until: ['waiting_tool', 'failed'] })).status).toBe('waiting_tool');
  await store.updateRun(run.id, { status: 'running' }, 'waiting_tool');
  const restarted = setup();
  await restarted.resumeDeferredTools();
  expect((await store.getRun(run.id))?.status).toBe('running');
  now += 200;
  await restarted.resumeDeferredTools();
  expect((await restarted.waitForRun(run.id)).status).toBe('completed');
  expect((await store.listEvents(thread.id)).filter((event) => event.type === 'tool_result')).toHaveLength(1);

  const other = await restarted.createThread({ userId: 'test-user' });
  const second = await restarted.postMessage(other.id, '启动后取消');
  expect((await restarted.waitForRun(second.run.id, { until: ['waiting_tool', 'failed'] })).status).toBe('waiting_tool');
  await restarted.cancel(other.id);
  await restarted.resumeDeferredTools();
  expect(cancelled).toEqual(['workflow-ref']);
  expect((await store.getRun(second.run.id))?.status).toBe('cancelled');
});
