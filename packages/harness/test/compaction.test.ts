import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatProvider, ChatRequest, ChatResponse } from '../src/chat-provider.js';
import { AgentRuntime, reconstructMessagesWithCheckpoint, slimOlderToolResults } from '../src/runtime.js';
import { MemoryHarnessStore } from '../src/store.js';
import type { ThreadEvent } from '../src/types.js';

function ev(seq: number, type: ThreadEvent['type'], payload: Record<string, unknown>): ThreadEvent {
  return {
    id: `ev-${seq}`,
    threadId: 't-1',
    seq,
    type,
    payload,
    createdAt: '2026-12-13T05:00:00.000Z',
  };
}

describe('上下文瘦身与前情压缩（Dot 单对话引擎）', () => {
  it('slimOlderToolResults 保留最近 4 轮工具原文，压缩更早回合的大体积 JSON 返回且不破坏配对', () => {
    const bigPayload = JSON.stringify({
      ok: true,
      summary: '已读取 12 条市场研究明细',
      output: { rows: Array.from({ length: 40 }, (_, i) => ({ country: `C${i}`, detail: 'x'.repeat(40) })) },
    });
    const messages: ChatMessage[] = [];
    for (let turn = 1; turn <= 6; turn += 1) {
      messages.push({ role: 'user', content: `第 ${turn} 轮提问` });
      messages.push({ role: 'assistant', content: null, toolCalls: [{ id: `c-${turn}`, name: 'market_get_latest', args: {} }] });
      messages.push({ role: 'tool', toolCallId: `c-${turn}`, content: bigPayload });
      messages.push({ role: 'assistant', content: `第 ${turn} 轮回复` });
    }

    const slimmed = slimOlderToolResults(messages, 4, 480);
    expect(slimmed).toHaveLength(messages.length);
    const toolMsgs = slimmed.filter((m) => m.role === 'tool');
    // 第 1、2 轮被瘦身，仍保持合法 JSON 且保留 summary 与 toolCallId
    expect(toolMsgs[0]?.toolCallId).toBe('c-1');
    expect(toolMsgs[0]?.content?.length ?? 0).toBeLessThan(300);
    expect(JSON.parse(toolMsgs[0]!.content!)).toMatchObject({ ok: true, summary: '已读取 12 条市场研究明细', compactedToolOutput: true });
    expect(toolMsgs[1]?.content?.length ?? 0).toBeLessThan(300);
    // 第 3~6 轮保持原样不瘦身
    expect(toolMsgs[2]?.content).toBe(bigPayload);
    expect(toolMsgs[5]?.content).toBe(bigPayload);
  });

  it('reconstructMessagesWithCheckpoint 仅重建最新 checkpoint 之后的活跃消息', () => {
    const events: ThreadEvent[] = [
      ev(1, 'user_message', { messageId: 'm1', content: '我们先看马来西亚市场' }),
      ev(2, 'agent_message', { messageId: 'a1', content: '好的，已完成马来西亚分析。', inputWatermark: 1 }),
      ev(3, 'context_checkpoint', {
        coveredThroughSeq: 2,
        summary: '- 已确认优先开发马来西亚高压输电市场',
        compactedTurns: 1,
        mode: 'manual',
      }),
      ev(4, 'user_message', { messageId: 'm2', content: '帮我匹配当地 EPC 买家' }),
    ];

    const result = reconstructMessagesWithCheckpoint(events);
    expect(result.checkpoint).not.toBeNull();
    expect(result.checkpoint?.coveredThroughSeq).toBe(2);
    expect(result.checkpoint?.summary).toContain('马来西亚');
    expect(result.messages).toEqual([{ role: 'user', content: '帮我匹配当地 EPC 买家' }]);
  });

  it('manual compactThread 落盘 context_checkpoint 并在后续回合注入 systemPrompt', async () => {
    const store = new MemoryHarnessStore();
    const seenRequests: ChatRequest[] = [];
    const provider: ChatProvider = {
      async chat(request: ChatRequest): Promise<ChatResponse> {
        seenRequests.push(request);
        return { content: `收到第 ${seenRequests.length} 轮指令`, toolCalls: [] };
      },
    };
    const runtime = new AgentRuntime({
      store,
      provider,
      tools: [],
      toolContext: {},
      systemPrompt: '你是外贸总管',
    });

    const thread = await runtime.createThread({ userId: 'u-1', kind: 'main', title: '外贸主对话' });
    const receivedEvents: string[] = [];
    runtime.subscribe(thread.id, (e) => receivedEvents.push(e.type));

    const first = await runtime.postMessage(thread.id, '我们主攻马来西亚钢化玻璃绝缘子 EPC 客户');
    await runtime.waitForRun(first.run.id);

    const compact = await runtime.compactThread(thread.id, { mode: 'manual', topicLabel: '选市场' });
    expect(compact.compacted).toBe(true);
    expect(compact.checkpoint?.mode).toBe('manual');
    expect(compact.checkpoint?.compactedTurns).toBe(1);
    expect(receivedEvents).toContain('context.compacted');

    const second = await runtime.postMessage(thread.id, '下一步给他们发什么开发信？');
    await runtime.waitForRun(second.run.id);

    const lastReq = seenRequests[seenRequests.length - 1]!;
    expect(lastReq.messages[0]?.role).toBe('system');
    expect(lastReq.messages[0]?.content).toContain('本对话已整理的前情记忆');
    expect(lastReq.messages[0]?.content).toContain('马来西亚钢化玻璃绝缘子');
    // 已压缩的第一轮不应再次出现在活跃 messages 中
    expect(lastReq.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(lastReq.messages.find((m) => m.role === 'user')?.content).toBe('下一步给他们发什么开发信？');
  });

  it('超过消息阈值时自动触发无感前情压缩，并保留最近 N 轮完整对话', async () => {
    const store = new MemoryHarnessStore();
    const seenRequests: ChatRequest[] = [];
    const provider: ChatProvider = {
      async chat(request: ChatRequest): Promise<ChatResponse> {
        seenRequests.push(request);
        return { content: '已记录该轮沟通要点。', toolCalls: [] };
      },
    };
    const compactionProvider: ChatProvider = {
      async chat(): Promise<ChatResponse> {
        return { content: '1. 已确认进展：完成前几轮市场筛选。\n2. 偏好：优先东南亚电力客户。', toolCalls: [] };
      },
    };
    const runtime = new AgentRuntime({
      store,
      provider,
      compactionProvider,
      tools: [],
      toolContext: {},
      systemPrompt: '你是外贸总管',
      compactionTriggerMessages: 10,
      compactionKeepRecentTurns: 2,
    });

    const thread = await runtime.createThread({ userId: 'u-1', kind: 'main' });
    for (let i = 1; i <= 6; i += 1) {
      const posted = await runtime.postMessage(thread.id, `第 ${i} 轮讨论：围绕东南亚电力市场推进`);
      await runtime.waitForRun(posted.run.id);
    }

    const events = await runtime.listEvents(thread.id);
    const checkpoints = events.filter((e) => e.type === 'context_checkpoint');
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(checkpoints[0]?.payload['mode']).toBe('auto');
    expect(String(checkpoints[0]?.payload['summary'])).toContain('东南亚电力客户');

    const lastReq = seenRequests[seenRequests.length - 1]!;
    expect(lastReq.messages[0]?.content).toContain('东南亚电力客户');
    // 自动压缩后，送入模型的最近用户消息远少于 6 轮
    expect(lastReq.messages.filter((m) => m.role === 'user').length).toBeLessThanOrEqual(3);
  });
});
