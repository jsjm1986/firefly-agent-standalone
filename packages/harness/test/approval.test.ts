/**
 * 审批流测试：挂起 → 批准恢复 / 拒绝反馈 / 修改后批准 / 重复决议防护 / 同回合级联跳过。
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolDefinition } from '@firefly/shared';
import { FakeChatProvider } from '../src/fake-chat-provider.js';
import { collectEvents, makeRuntime, ScriptedChatProvider } from './helpers.js';

describe('审批门', () => {
  it('write 级工具挂起等待审批，批准后恢复执行并完成', async () => {
    const provider = new FakeChatProvider();
    const { runtime, store } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '帮我做一下市场研究');

    // 等待进入 waiting_approval
    const waiting = await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });
    expect(waiting.status).toBe('waiting_approval');

    // approval.request SSE 已推送
    const approvalRequest = events.find((e) => e.type === 'approval.request');
    expect(approvalRequest).toBeDefined();
    if (approvalRequest?.type !== 'approval.request') throw new Error('impossible');
    expect(approvalRequest.tool).toBe('market_start_research');
    expect(approvalRequest.riskLevel).toBe('write');
    expect(approvalRequest.description).toContain('市场研究');

    // run 仍挂起，工具未执行（无 tool_result）
    const beforeApproval = await store.listEvents(thread.id);
    expect(beforeApproval.filter((e) => e.type === 'tool_result')).toHaveLength(0);

    // 批准
    await runtime.resolveApproval(approvalRequest.approvalId, { decision: 'approved' });

    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    // approval.resolved SSE + 工具执行 + 工作流 UI 块
    const resolved = events.find((e) => e.type === 'approval.resolved');
    expect(resolved).toMatchObject({ decision: 'approved' });
    const after = await store.listEvents(thread.id);
    const results = after.filter((e) => e.type === 'tool_result');
    expect(results).toHaveLength(1);
    expect(results[0]?.payload['ok']).toBe(true);
    const uiComponents = after.filter((e) => e.type === 'ui_block').map((e) => (e.payload['block'] as { component: string }).component);
    expect(uiComponents).toContain('WorkflowProgress');

    // 审批记录状态
    const approval = await runtime.getApproval(approvalRequest.approvalId);
    expect(approval?.status).toBe('resolved');
    expect(approval?.decision).toBe('approved');
  });

  it('拒绝后理由反馈给模型，agent 中文确认且工具未执行', async () => {
    const provider = new FakeChatProvider();
    const { runtime, store } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '启动获客任务');
    const waiting = await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });
    expect(waiting.status).toBe('waiting_approval');

    const approvalRequest = events.find((e) => e.type === 'approval.request');
    if (approvalRequest?.type !== 'approval.request') throw new Error('缺少审批请求');

    await runtime.resolveApproval(approvalRequest.approvalId, {
      decision: 'rejected',
      reason: '今天先不做获客，等市场研究完成',
    });

    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    // 工具结果以拒绝形式回灌
    const all = await store.listEvents(thread.id);
    const toolResult = all.find((e) => e.type === 'tool_result');
    expect(toolResult?.payload['ok']).toBe(false);
    expect(String(toolResult?.payload['content'])).toContain('今天先不做获客');

    // 终稿确认取消
    const finalMessage = events.filter((e) => e.type === 'message.complete').at(-1);
    if (finalMessage?.type === 'message.complete') {
      expect(finalMessage.content).toContain('已按你的决定处理');
    }
  });

  it('重复决议被拒绝（conflict）', async () => {
    const provider = new FakeChatProvider();
    const { runtime } = makeRuntime({ provider });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '分析一下企业画像');
    await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });
    const approvalRequest = events.find((e) => e.type === 'approval.request');
    if (approvalRequest?.type !== 'approval.request') throw new Error('缺少审批请求');

    await runtime.resolveApproval(approvalRequest.approvalId, { decision: 'approved' });
    await expect(runtime.resolveApproval(approvalRequest.approvalId, { decision: 'approved' })).rejects.toMatchObject({
      statusCode: 409,
    });
    await runtime.waitForRun(run.id);
  });

  it('编辑后批准：工具收到合并后的入参，决策记为 edited', async () => {
    // 自定义 write 工具：入参 { region }，侦察实际收到的值
    const received: unknown[] = [];
    const spyTool: ToolDefinition<unknown> = {
      name: 'market_start_research',
      description: '启动市场研究',
      inputSchema: z.object({ region: z.string().min(1).optional() }).strict(),
      riskLevel: 'write',
      approval: 'always',
      async execute(_ctx, input) {
        received.push(input);
        return { output: input, summary: '已启动' };
      },
    };
    // 其它关键词工具不需要，但 fake 路由只需 market_start_research
    const provider = new FakeChatProvider();
    const { runtime } = makeRuntime({ provider, tools: [spyTool] });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '帮我做市场研究');
    await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });
    const approvalRequest = events.find((e) => e.type === 'approval.request');
    if (approvalRequest?.type !== 'approval.request') throw new Error('缺少审批请求');

    // 原入参无 region（fake 传 {}），编辑补上 region——合并后应通过 zod 校验
    await runtime.resolveApproval(approvalRequest.approvalId, {
      decision: 'approved',
      edits: { region: '欧洲' },
    });

    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ region: '欧洲' });

    const approval = await runtime.getApproval(approvalRequest.approvalId);
    expect(approval?.decision).toBe('edited');

    const resolved = events.find((e) => e.type === 'approval.resolved');
    expect(resolved).toMatchObject({ decision: 'edited' });
  });

  it('编辑后入参非法：不执行工具，错误回灌模型', async () => {
    const received: unknown[] = [];
    const spyTool: ToolDefinition<unknown> = {
      name: 'market_start_research',
      description: '启动市场研究',
      inputSchema: z.object({ region: z.string().min(1).optional() }).strict(),
      riskLevel: 'write',
      approval: 'always',
      async execute(_ctx, input) {
        received.push(input);
        return { output: input, summary: '已启动' };
      },
    };
    const provider = new FakeChatProvider();
    const { runtime, store } = makeRuntime({ provider, tools: [spyTool] });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '帮我做市场研究');
    await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });
    const approvalRequest = events.find((e) => e.type === 'approval.request');
    if (approvalRequest?.type !== 'approval.request') throw new Error('缺少审批请求');

    // strict schema 不允许未知字段：编辑注入非法字段
    await runtime.resolveApproval(approvalRequest.approvalId, {
      decision: 'approved',
      edits: { evilField: '注入' },
    });

    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');
    expect(received).toHaveLength(0);

    const all = await store.listEvents(thread.id);
    const result = all.find((e) => e.type === 'tool_result');
    expect(result?.payload['ok']).toBe(false);
    expect(String(result?.payload['content'])).toContain('未通过校验');
  });

  it('同回合审批拒绝后，剩余未执行调用级联跳过', async () => {
    const executedTools: string[] = [];
    const mkWriteTool = (name: string): ToolDefinition<unknown> => ({
      name,
      description: `测试写工具 ${name}`,
      inputSchema: z.object({}),
      riskLevel: 'write',
      approval: 'always',
      async execute() {
        executedTools.push(name);
        return { output: {}, summary: `${name} 已执行` };
      },
    });
    // 编排 provider：第一轮同时发起两个 write 调用；第二轮产出终稿
    const provider = new ScriptedChatProvider((_req, index) => {
      if (index === 0) {
        return {
          content: '好的，我同时执行两个操作。',
          toolCalls: [
            { id: 'call-a', name: 'write_alpha', args: {} },
            { id: 'call-b', name: 'write_beta', args: {} },
          ],
        };
      }
      return { content: '明白了。', toolCalls: [] };
    });
    const { runtime, store } = makeRuntime({ provider, tools: [mkWriteTool('write_alpha'), mkWriteTool('write_beta')] });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '执行操作');
    await runtime.waitForRun(run.id, { until: ['waiting_approval', 'failed'] });

    // 只对第一个调用发出审批；第二个尚未到达
    const requests = events.filter((e) => e.type === 'approval.request');
    expect(requests).toHaveLength(1);
    if (requests[0]?.type !== 'approval.request') throw new Error('impossible');
    expect(requests[0].tool).toBe('write_alpha');

    await runtime.resolveApproval(requests[0].approvalId, { decision: 'rejected', reason: '先别做' });
    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    // 两个工具都没真正执行：第一个被拒绝，第二个级联跳过
    expect(executedTools).toHaveLength(0);

    const all = await store.listEvents(thread.id);
    const results = all.filter((e) => e.type === 'tool_result');
    expect(results).toHaveLength(2);
    const contents = results.map((r) => String(r.payload['content']));
    expect(contents.some((c) => c.includes('用户拒绝了该操作'))).toBe(true);
    expect(contents.some((c) => c.includes('本次调用未执行'))).toBe(true);

    // 第二个调用没有再产生新的审批请求
    expect(events.filter((e) => e.type === 'approval.request')).toHaveLength(1);
  });
});
