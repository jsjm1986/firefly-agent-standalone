/**
 * 全链路测试：FakeChatProvider + 内存 store。
 * 发消息 → 工具循环（并行两个 read 调用）→ 中文终稿。
 */
import { describe, expect, it } from 'vitest';
import { FakeChatProvider } from '../src/fake-chat-provider.js';
import { collectEvents, makeRuntime } from './helpers.js';

describe('run 全链路（fake provider + 内存 store）', () => {
  it('「今天该做什么」触发并行工具调用并产出中文终稿', async () => {
    const provider = new FakeChatProvider();
    const { runtime, store } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run, steered, messageId } = await runtime.postMessage(thread.id, '今天该做什么？');
    expect(steered).toBe(false);
    expect(events[0]).toEqual({ type: 'message.accepted', content: '今天该做什么？', steer: false, messageId });

    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    // provider 被调用恰好两次：第一次发起工具调用，第二次在结果回灌后产出终稿
    expect(provider.calls.length).toBe(2);
    const firstResponse = provider.calls[0];
    expect(firstResponse?.tools.some((t) => t.name === 'workspace_get_overview')).toBe(true);

    // 事件流完整性：user_message → run_status → agent_message → tool_call×2 → tool_result×2 → agent_message → completed
    const all = await store.listEvents(thread.id);
    const types = all.map((e) => e.type);
    expect(types[0]).toBe('user_message');
    expect(types.filter((t) => t === 'tool_call')).toHaveLength(2);
    expect(types.filter((t) => t === 'tool_result')).toHaveLength(2);
    expect(types.filter((t) => t === 'agent_message').length).toBeGreaterThanOrEqual(2);
    expect(types.filter((t) => t === 'run_status')).toContain('run_status');

    // 两个工具均被调用且结果 ok
    const toolResults = all.filter((e) => e.type === 'tool_result');
    const toolNames = toolResults.map((e) => e.payload['tool']).sort();
    expect(toolNames).toEqual(['customer_get_queue', 'workspace_get_overview']);
    for (const result of toolResults) {
      expect(result.payload['ok']).toBe(true);
    }

    // UI 块入流：MetricRow 与 CustomerTable 各一
    const uiBlocks = all.filter((e) => e.type === 'ui_block');
    const components = uiBlocks.map((e) => (e.payload['block'] as { component: string }).component).sort();
    expect(components).toEqual(['CustomerTable', 'MetricRow']);

    // SSE 推送：run.status running → tool.start×2 → tool.end×2 → ui.block×2 → message.complete → run.status completed
    const sseTypes = events.map((e) => e.type);
    expect(sseTypes.filter((t) => t === 'tool.start')).toHaveLength(2);
    expect(sseTypes.filter((t) => t === 'tool.end')).toHaveLength(2);
    expect(sseTypes.filter((t) => t === 'ui.block')).toHaveLength(2);
    expect(sseTypes.filter((t) => t === 'message.complete').length).toBeGreaterThanOrEqual(1);

    const runStatusEvents = events.filter((e) => e.type === 'run.status');
    expect(runStatusEvents[0]).toMatchObject({ status: 'running', runId: run.id });
    expect(runStatusEvents[runStatusEvents.length - 1]).toMatchObject({ status: 'completed', runId: run.id });

    // 终稿为中文总结，含工具 summary 要点
    const finalMessage = events.filter((e) => e.type === 'message.complete').at(-1);
    expect(finalMessage).toBeDefined();
    if (finalMessage?.type === 'message.complete') {
      expect(finalMessage.content).toContain('已为你完成');
      expect(finalMessage.content).toContain('工作台概览');
    }
  });

  it('模型调用请求注入线程上下文与惰性工具上下文（fake 默认解析用）', async () => {
    const provider = new FakeChatProvider();
    const toolContext = { marker: 'workspace-context' };
    const { runtime } = makeRuntime({ provider, toolContext });
    const thread = await runtime.createThread({ userId: 'test-user', tenantId: 'tenant-ctx' });

    const { run } = await runtime.postMessage(thread.id, '你好');
    await runtime.waitForRun(run.id);

    const invocation = provider.calls[0]?.invocation;
    expect(invocation?.thread.id).toBe(thread.id);
    expect(invocation?.thread.tenantId).toBe('tenant-ctx');
    await expect(invocation?.resolveToolContext()).resolves.toEqual(toolContext);
  });

  it('未匹配关键词时给出中文引导文本且不调用工具', async () => {
    const provider = new FakeChatProvider();
    const { runtime, store } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const { run } = await runtime.postMessage(thread.id, '你好呀');
    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    const all = await store.listEvents(thread.id);
    expect(all.filter((e) => e.type === 'tool_call')).toHaveLength(0);
    const finalAgentMessages = all.filter((e) => e.type === 'agent_message');
    const last = finalAgentMessages.at(-1);
    expect(String(last?.payload['content'])).toContain('萤火 AI');
  });

  it('read 级工具直接执行不产生审批', async () => {
    const provider = new FakeChatProvider();
    const { runtime, store } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const { run } = await runtime.postMessage(thread.id, '帮我看看今天要跟进谁');
    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    const all = await store.listEvents(thread.id);
    expect(all.filter((e) => e.type === 'approval_request')).toHaveLength(0);
    const toolNames = all.filter((e) => e.type === 'tool_result').map((e) => e.payload['tool']);
    expect(toolNames).toContain('followup_list');
  });

  it('线程携带发起人 userId 并在 store 读写间保持', async () => {
    const provider = new FakeChatProvider();
    const { runtime, store } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'member-a', tenantId: 'tenant-1', title: '归属测试' });
    expect(thread.userId).toBe('member-a');

    const persisted = await store.getThread(thread.id);
    expect(persisted?.userId).toBe('member-a');
    expect(persisted?.tenantId).toBe('tenant-1');

    const listed = await runtime.listThreads({ tenantId: 'tenant-1' });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.userId).toBe('member-a');
  });

  it('缺少发起人 userId 时拒绝创建线程（中文校验错误）', async () => {
    const provider = new FakeChatProvider();
    const { runtime } = makeRuntime({ provider });
    await expect(runtime.createThread({ userId: '' })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    await expect(runtime.createThread({ userId: '   ' })).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
  });
});
