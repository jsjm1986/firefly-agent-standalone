/**
 * steer（inbox）测试：
 * 1. 审批挂起期间的插话在恢复后被消费（确定性路径）；
 * 2. 模型调用进行中的插话触发自动续跑（auto-continue）。
 */
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/chat-provider.js';
import { FakeChatProvider } from '../src/fake-chat-provider.js';
import { collectEvents, deferred, makeRuntime, ScriptedChatProvider } from './helpers.js';

describe('steer 消费', () => {
  it('审批挂起期间的插话在批准恢复后进入模型上下文', async () => {
    const provider = new FakeChatProvider();
    const { runtime } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '帮我做市场研究');
    await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });

    // 挂起期间插话：顺手看看跟进
    const steerResult = await runtime.steer(thread.id, '顺便看看跟进');
    expect(steerResult.steered).toBe(true);
    expect(events).toContainEqual({ type: 'message.accepted', content: '顺便看看跟进', steer: true, messageId: steerResult.messageId });
    expect(steerResult.run.id).toBe(run.id);

    // 批准恢复
    const approvalRequest = events.find((e) => e.type === 'approval.request');
    if (approvalRequest?.type !== 'approval.request') throw new Error('缺少审批请求');
    await runtime.resolveApproval(approvalRequest.approvalId, { decision: 'approved' });

    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    // 找到恢复后的第一次模型调用：其 messages 必须包含插话，且位置在工具结果之后
    const resumedCall = provider.calls.find(
      (call) =>
        call.messages.some((m) => m.role === 'tool') && call.messages.some((m) => m.role === 'user' && m.content.includes('顺便看看跟进')),
    );
    expect(resumedCall).toBeDefined();
    if (!resumedCall) return;

    const toolIndex = resumedCall.messages.findIndex((m) => m.role === 'tool');
    const steerIndex = resumedCall.messages.findIndex((m) => m.role === 'user' && m.content.includes('顺便看看跟进'));
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(steerIndex).toBeGreaterThan(toolIndex);

    // 满足 OpenAI 配对约束：assistant 的 toolCalls 与其 tool 消息之间不插入 user 消息
    assertToolPairingValid(resumedCall.messages);

    // 插话被实际消费：fake 按「跟进」关键词调用了 followup_list，或至少在终稿中回应
    const allToolCalls = provider.calls.flatMap((call) =>
      call.messages.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool'),
    );
    expect(allToolCalls.length).toBeGreaterThan(0);
    const events2 = await runtime.listEvents(thread.id);
    const executedTools = events2.filter((e) => e.type === 'tool_result').map((e) => e.payload['tool']);
    expect(executedTools).toContain('market_start_research');
    expect(executedTools).toContain('followup_list');
  });

  it('postMessage 在 run 进行中自动降级为 steer（不另起新 run）', async () => {
    const provider = new FakeChatProvider();
    const { runtime } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '帮我做市场研究');
    await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });

    const second = await runtime.postMessage(thread.id, '先等一下');
    expect(second.steered).toBe(true);
    expect(second.run.id).toBe(run.id);

    const all = await runtime.listEvents(thread.id);
    expect(all.filter((e) => e.type === 'steer')).toHaveLength(1);
    expect(all.filter((e) => e.type === 'user_message')).toHaveLength(1);
  });

  it('模型调用进行中的 steer 在终稿后触发自动续跑消费', async () => {
    // 编排 provider：第一次调用阻塞（等待测试释放），返回无工具终稿；之后按 steer 内容回复
    const gate = deferred<void>();
    const provider = new ScriptedChatProvider(async (request, index) => {
      if (index === 0) {
        await gate.promise;
        return { content: '这是第一份答复。', toolCalls: [] };
      }
      const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
      const text = lastUser && lastUser.role === 'user' ? lastUser.content : '';
      return { content: `收到你的补充：${text}`, toolCalls: [] };
    });
    const { runtime, store } = makeRuntime({ provider, tools: [] });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const { run } = await runtime.postMessage(thread.id, '随便聊聊');

    // 等第一次模型调用确实在途（provider 已收到），然后插入 steer
    for (let i = 0; i < 200 && provider.calls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(provider.calls.length).toBe(1);
    await runtime.steer(thread.id, '补充一点新要求');

    // 释放第一次调用：run 完成，但 steer 未消费 → 应自动续跑
    gate.resolve();

    // 等待出现第二个 run 并完成
    let secondRunCompleted = false;
    for (let i = 0; i < 400; i += 1) {
      const runs = await store.findRunsByStatus(['completed']);
      const completedCount = runs.length;
      if (completedCount >= 2) {
        secondRunCompleted = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(secondRunCompleted).toBe(true);

    // 第二次模型调用的 messages 包含 steer 内容
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    const secondCall = provider.calls[1];
    expect(secondCall?.messages.some((m) => m.role === 'user' && m.content === '补充一点新要求')).toBe(true);

    // 终稿回应了 steer
    const all = await store.listEvents(thread.id);
    const contents = all.filter((e) => e.type === 'agent_message').map((e) => String(e.payload['content']));
    expect(contents.some((c) => c.includes('收到你的补充：补充一点新要求'))).toBe(true);

    // 第一个 run 也确实是 completed
    const firstRun = await runtime.getRun(run.id);
    expect(firstRun?.status).toBe('completed');
  });
});

/** 校验 OpenAI tool calling 配对约束：assistant(toolCalls) 与 tool 消息之间不得插入 user。 */
function assertToolPairingValid(messages: ChatMessage[]): void {
  let openCalls: string[] = [];
  for (const message of messages) {
    if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
      openCalls = message.toolCalls.map((c) => c.id);
      continue;
    }
    if (message.role === 'tool') {
      openCalls = openCalls.filter((id) => id !== message.toolCallId);
      continue;
    }
    if (message.role === 'user') {
      expect(openCalls, 'user 消息插入了未闭合的工具回合').toHaveLength(0);
    }
  }
}
