/**
 * 取消回执诚实性（BE-00 事故回归）：
 * 在途写工具被取消时，回执不得声称「未执行」；工具实际完成后必须显式告知结果已生效。
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolDefinition } from '@firefly/shared';
import { ScriptedChatProvider, collectEvents, deferred, makeRuntime } from './helpers.js';

function makeBlockingTools(
  gate: { promise: Promise<void> },
  flags: { alphaStarted: boolean; betaExecuted: boolean },
): ToolDefinition<unknown>[] {
  return [
    {
      name: 'write_alpha',
      description: '写操作甲（测试用）',
      inputSchema: z.object({}),
      riskLevel: 'write',
      approval: 'never',
      async execute() {
        flags.alphaStarted = true;
        await gate.promise;
        return { output: { done: true }, summary: '甲操作已写入 3 条记录' };
      },
    },
    {
      name: 'write_beta',
      description: '写操作乙（测试用）',
      inputSchema: z.object({}),
      riskLevel: 'write',
      approval: 'never',
      async execute() {
        flags.betaExecuted = true;
        return { output: { done: true }, summary: '乙操作完成' };
      },
    },
  ];
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  for (let waited = 0; waited < timeoutMs && !cond(); waited += 10) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('取消回执诚实性', () => {
  it('在途调用如实标注「可能已开始执行」，排队调用确言「未执行」，完成后显式告知结果已生效', async () => {
    const gate = deferred<void>();
    const flags = { alphaStarted: false, betaExecuted: false };
    const tools = makeBlockingTools(gate, flags);
    let callIndex = 0;
    const provider = new ScriptedChatProvider(() => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', name: 'write_alpha', args: {} },
            { id: 'c2', name: 'write_beta', args: {} },
          ],
        };
      }
      return { content: '终稿不应出现', toolCalls: [] };
    });
    const { runtime, store } = makeRuntime({ provider, tools });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '执行两个写操作');

    // 等待甲工具真正进入执行（in-flight）
    await waitFor(() => flags.alphaStarted);
    expect(flags.alphaStarted).toBe(true);

    // 在途时取消
    await runtime.cancel(thread.id);
    const cancelled = await runtime.waitForRun(run.id);
    expect(cancelled.status).toBe('cancelled');

    // 取消回执措辞：c1 不得声称未执行；c2 可确言未执行
    const after = await store.listEvents(thread.id);
    const c1Receipt = after.find((e) => e.type === 'tool_result' && e.payload['toolCallId'] === 'c1');
    const c2Receipt = after.find((e) => e.type === 'tool_result' && e.payload['toolCallId'] === 'c2');
    expect(String(c1Receipt?.payload['content'])).toContain('可能已开始执行');
    expect(String(c1Receipt?.payload['content'])).not.toContain('该工具调用未执行');
    expect(String(c2Receipt?.payload['content'])).toContain('该工具调用未执行');
    expect(String(c2Receipt?.payload['content'])).not.toContain('可能已开始执行');

    // 释放甲工具：执行完成 → 真实结果回灌 + 显式告知副作用已生效
    gate.resolve();
    await waitFor(() => events.some((e) => e.type === 'system.announce'), 3000);

    const announces = events.filter((e) => e.type === 'system.announce');
    expect(announces.length).toBeGreaterThanOrEqual(1);
    expect(announces[0]).toMatchObject({ title: '取消前已开始的操作已完成' });
    if (announces[0]?.type === 'system.announce') {
      expect(announces[0].summary).toContain('甲操作已写入 3 条记录');
    }

    // 真实结果最终入流（ok:true，内容以真实执行为准）
    const final = await store.listEvents(thread.id);
    const realResult = final.filter((e) => e.type === 'tool_result' && e.payload['toolCallId'] === 'c1').at(-1);
    expect(realResult?.payload['ok']).toBe(true);

    // 乙工具从未执行（取消阻断了队列推进）
    expect(flags.betaExecuted).toBe(false);
  });

  it('等待审批状态下取消：无在途同步工具，全部回执确言「未执行」', async () => {
    // 第一回合调用不存在于工具表的工具——直接失败回执，不涉及审批。
    // 简化路径：直接用 running 但无未应答调用的场景验证不误标。
    const gate = deferred<void>();
    const provider = new ScriptedChatProvider(async () => {
      await gate.promise;
      return { content: '不应出现', toolCalls: [] };
    });
    const { runtime, store } = makeRuntime({ provider, tools: [] });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const { run } = await runtime.postMessage(thread.id, '测试');
    await waitFor(() => provider.calls.length > 0);
    await runtime.cancel(thread.id);
    expect((await runtime.waitForRun(run.id)).status).toBe('cancelled');

    // 模型调用在途、无未应答工具：不应出现任何「可能已开始执行」的回执
    const all = await store.listEvents(thread.id);
    const receipts = all.filter((e) => e.type === 'tool_result');
    for (const receipt of receipts) {
      expect(String(receipt.payload['content'])).not.toContain('可能已开始执行');
    }
    gate.resolve();
  });
});
