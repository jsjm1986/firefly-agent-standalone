/**
 * 保护机制测试：maxSteps 上限、取消、崩溃恢复。
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolDefinition } from '@firefly/shared';
import { MemoryHarnessStore } from '../src/store.js';
import { AgentRuntime } from '../src/runtime.js';
import { buildSystemPrompt } from '../src/system-prompt.js';
import { collectEvents, deferred, makeRuntime, ScriptedChatProvider } from './helpers.js';

const echoReadTool: ToolDefinition<unknown> = {
  name: 'echo_read',
  description: '测试读工具',
  inputSchema: z.object({}),
  riskLevel: 'read',
  approval: 'never',
  async execute() {
    return { output: {}, summary: 'echo 完成' };
  },
};

describe('maxSteps 保护', () => {
  it('模型无限要求工具调用时在 maxSteps 后终止并给出中文提示', async () => {
    // 每次调用都返回同一个 read 工具调用 → 永不终稿
    const provider = new ScriptedChatProvider(() => ({
      content: '继续。',
      toolCalls: [{ id: `c-${Math.random()}`, name: 'echo_read', args: {} }],
    }));
    const { runtime, store } = makeRuntime({ provider, tools: [echoReadTool], maxSteps: 3 });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '开始');
    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('failed');
    expect(finished.error).toContain('最大步数');

    // 模型调用恰好 3 次
    expect(provider.calls.length).toBe(3);

    // 中文终止提示作为 agent 消息入流
    const all = await store.listEvents(thread.id);
    const agentMessages = all.filter((e) => e.type === 'agent_message');
    const notice = agentMessages.at(-1);
    expect(String(notice?.payload['content'])).toContain('拆小');

    // error 事件与 SSE
    const errorEvents = all.filter((e) => e.type === 'error' && e.payload['code'] === 'MAX_STEPS_EXCEEDED');
    expect(errorEvents).toHaveLength(1);
    expect(events.some((e) => e.type === 'error')).toBe(true);
    const lastRunStatus = events.filter((e) => e.type === 'run.status').at(-1);
    expect(lastRunStatus).toMatchObject({ status: 'failed' });
  });
});

describe('取消', () => {
  it('运行中取消：run 标记 cancelled 且不再产出终稿', async () => {
    const gate = deferred<void>();
    const provider = new ScriptedChatProvider(async () => {
      await gate.promise;
      return { content: '不应出现', toolCalls: [] };
    });
    const { runtime } = makeRuntime({ provider, tools: [] });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const { run } = await runtime.postMessage(thread.id, '测试');
    // 确认模型调用在途后取消
    for (let i = 0; i < 200 && provider.calls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await runtime.cancel(thread.id);

    const cancelled = await runtime.waitForRun(run.id);
    expect(cancelled.status).toBe('cancelled');

    // 释放 provider：循环应在检查点退出，不应有终稿 agent_message
    gate.resolve();
    await new Promise((r) => setTimeout(r, 100));
    const all = await runtime.listEvents(thread.id);
    expect(all.filter((e) => e.type === 'agent_message')).toHaveLength(0);

    // 无活动 run 时再取消报冲突
    await expect(runtime.cancel(thread.id)).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('崩溃恢复', () => {
  it('running 超时的 run 标记 failed（中文原因），waiting_approval 保持等待', async () => {
    // 可控时钟
    let nowMs = Date.parse('2025-01-01T00:00:00.000Z');
    const store = new MemoryHarnessStore();
    const runtime = new AgentRuntime<unknown>({
      store,
      provider: new ScriptedChatProvider(() => ({ content: 'x', toolCalls: [] })),
      tools: [],
      toolContext: undefined,
      systemPrompt: buildSystemPrompt(),
      runningTimeoutMs: 10 * 60_000,
      now: () => new Date(nowMs),
    });

    const thread = await runtime.createThread({ userId: 'test-user' });
    // 手工构造两个 run：一个 running（10 分钟前更新），一个 waiting_approval
    const old = new Date(nowMs - 11 * 60_000).toISOString();
    await store.createRun({
      id: 'run-stuck',
      threadId: thread.id,
      status: 'running',
      steps: 2,
      maxSteps: 12,
      startedAt: old,
      updatedAt: old,
    });
    await store.createRun({
      id: 'run-waiting',
      threadId: thread.id,
      status: 'waiting_approval',
      steps: 1,
      maxSteps: 12,
      startedAt: old,
      updatedAt: old,
    });

    const result = await runtime.recoverInterruptedRuns();
    expect(result.failed).toBe(1);

    const stuck = await runtime.getRun('run-stuck');
    expect(stuck?.status).toBe('failed');
    expect(stuck?.error).toContain('中断');

    const waiting = await runtime.getRun('run-waiting');
    expect(waiting?.status).toBe('waiting_approval');

    // error 事件已写入
    const all = await store.listEvents(thread.id);
    expect(all.some((e) => e.type === 'error' && e.payload['code'] === 'RUN_INTERRUPTED')).toBe(true);

    // 未超时的 running 不受影响
    nowMs = Date.parse('2025-01-01T00:00:00.000Z');
    const recent = new Date(nowMs - 1000).toISOString();
    await store.createRun({
      id: 'run-fresh',
      threadId: thread.id,
      status: 'running',
      steps: 0,
      maxSteps: 12,
      startedAt: recent,
      updatedAt: recent,
    });
    const second = await runtime.recoverInterruptedRuns();
    expect(second.failed).toBe(0);
    expect((await runtime.getRun('run-fresh'))?.status).toBe('running');
  });
});
