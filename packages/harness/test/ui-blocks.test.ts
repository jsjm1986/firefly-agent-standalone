/**
 * UI 块校验测试：工具返回的非法 UI 块不入流、记 error 事件；合法块正常入流。
 * 同时覆盖：zod 入参校验失败回灌、未知工具回灌、工具执行异常回灌。
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolDefinition, UiBlock } from '@firefly/shared';
import { collectEvents, makeRuntime, ScriptedChatProvider } from './helpers.js';

function mkReadTool(name: string, ui: UiBlock[], output: unknown = {}): ToolDefinition<unknown> {
  return {
    name,
    description: `测试读工具 ${name}`,
    inputSchema: z.object({}),
    riskLevel: 'read',
    approval: 'never',
    async execute() {
      return { output, ui, summary: `${name} 完成` };
    },
  };
}

function oneCallProvider(toolName: string, args: unknown = {}): ScriptedChatProvider {
  return new ScriptedChatProvider((_req, index) => {
    if (index === 0) {
      return { content: '调用工具。', toolCalls: [{ id: 'call-1', name: toolName, args }] };
    }
    return { content: '完毕。', toolCalls: [] };
  });
}

describe('UI 块校验', () => {
  it('合法块入流，非法块（未注册组件）被拒并记 error 事件', async () => {
    const good: UiBlock = {
      id: randomUUID(),
      component: 'Notice',
      props: { level: 'info', content: '一切正常' },
    };
    const badComponent: UiBlock = {
      id: randomUUID(),
      component: 'EvilHtmlInjector',
      props: { html: '<script>alert(1)</script>' },
    };
    const tools = [mkReadTool('ui_test_tool', [good, badComponent])];
    const { runtime, store } = makeRuntime({ provider: oneCallProvider('ui_test_tool'), tools });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '测试');
    await runtime.waitForRun(run.id);

    // 合法块入流
    const uiEvents = events.filter((e) => e.type === 'ui.block');
    expect(uiEvents).toHaveLength(1);
    if (uiEvents[0]?.type === 'ui.block') {
      expect(uiEvents[0].block.component).toBe('Notice');
    }

    // 非法块：error 事件 + SSE error 推送
    const all = await store.listEvents(thread.id);
    const errorEvents = all.filter((e) => e.type === 'error' && e.payload['code'] === 'INVALID_UI_BLOCK');
    expect(errorEvents).toHaveLength(1);
    expect(String(errorEvents[0]?.payload['message'])).toContain('EvilHtmlInjector');
    expect(String(errorEvents[0]?.payload['message'])).toContain('未在注册表中登记');

    const sseErrors = events.filter((e) => e.type === 'error');
    expect(sseErrors.length).toBeGreaterThanOrEqual(1);
  });

  it('props 不合 schema 的块被拒并给出中文原因', async () => {
    const badProps: UiBlock = {
      id: randomUUID(),
      component: 'Notice',
      props: { level: 'wrong-level', content: 42 as unknown as string },
    };
    const tools = [mkReadTool('ui_test_tool', [badProps])];
    const { runtime, store } = makeRuntime({ provider: oneCallProvider('ui_test_tool'), tools });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const events = collectEvents(runtime, thread.id);

    const { run } = await runtime.postMessage(thread.id, '测试');
    await runtime.waitForRun(run.id);

    expect(events.filter((e) => e.type === 'ui.block')).toHaveLength(0);
    const all = await store.listEvents(thread.id);
    const errorEvents = all.filter((e) => e.type === 'error' && e.payload['code'] === 'INVALID_UI_BLOCK');
    expect(errorEvents).toHaveLength(1);
    expect(String(errorEvents[0]?.payload['message'])).toContain('props 校验失败');
  });

  it('zod 入参校验失败：不执行工具并把错误回灌模型', async () => {
    let executed = false;
    const strictTool: ToolDefinition<unknown> = {
      name: 'strict_tool',
      description: '严格入参工具',
      inputSchema: z.object({ query: z.string().min(1) }),
      riskLevel: 'read',
      approval: 'never',
      async execute() {
        executed = true;
        return { output: {}, summary: 'ok' };
      },
    };
    // 模型传入非法入参（query 缺失）
    const { runtime, store } = makeRuntime({ provider: oneCallProvider('strict_tool', {}), tools: [strictTool] });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const { run } = await runtime.postMessage(thread.id, '测试');
    const finished = await runtime.waitForRun(run.id);

    expect(executed).toBe(false);
    expect(finished.status).toBe('completed');
    const all = await store.listEvents(thread.id);
    const result = all.find((e) => e.type === 'tool_result');
    expect(result?.payload['ok']).toBe(false);
    expect(String(result?.payload['content'])).toContain('入参校验失败');
  });

  it('未知工具：错误回灌模型，run 不中断', async () => {
    const { runtime, store } = makeRuntime({ provider: oneCallProvider('nonexistent_tool'), tools: [] });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const { run } = await runtime.postMessage(thread.id, '测试');
    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    const all = await store.listEvents(thread.id);
    const result = all.find((e) => e.type === 'tool_result');
    expect(String(result?.payload['content'])).toContain('不存在');
  });

  it('工具执行抛错：捕获并回灌，run 继续到终稿', async () => {
    const throwingTool: ToolDefinition<unknown> = {
      name: 'throwing_tool',
      description: '会失败的工具',
      inputSchema: z.object({}),
      riskLevel: 'read',
      approval: 'never',
      async execute() {
        throw new Error('数据库连接失败 sk-should-not-leak-123');
      },
    };
    const { runtime, store } = makeRuntime({ provider: oneCallProvider('throwing_tool'), tools: [throwingTool] });
    const thread = await runtime.createThread({ userId: 'test-user' });

    const { run } = await runtime.postMessage(thread.id, '测试');
    const finished = await runtime.waitForRun(run.id);
    expect(finished.status).toBe('completed');

    const all = await store.listEvents(thread.id);
    const result = all.find((e) => e.type === 'tool_result');
    expect(result?.payload['ok']).toBe(false);
    expect(String(result?.payload['content'])).toContain('工具执行失败');
    // sk- 密钥必须脱敏
    expect(String(result?.payload['content'])).not.toContain('sk-should-not-leak-123');
    expect(String(result?.payload['content'])).toContain('[REDACTED]');
  });
});
