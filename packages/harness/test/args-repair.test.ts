/**
 * 工具入参泛化修复行为锁：
 * 模型把 tool_call.arguments 发射成畸形 JSON 字符串时（围栏/字面量/尾逗号/括号错配），
 * harness 修复解析后正常执行；zod 语义闸不因可解析而放松；修复不能时反馈带位置上下文。
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolDefinition } from '@firefly/shared';
import { diagnoseMalformedArgs, parseToolArgsJson } from '../src/args-repair.js';
import { collectEvents, makeRuntime, ScriptedChatProvider } from './helpers.js';

function echoTool(name: string, captured: unknown[]): ToolDefinition<unknown> {
  return {
    name,
    description: '捕获入参的测试工具',
    inputSchema: z.object({ title: z.string(), count: z.number().optional() }),
    riskLevel: 'read',
    approval: 'never',
    async execute(_ctx, input) {
      captured.push(input);
      return { output: { ok: true }, summary: '已执行' };
    },
  };
}

function stringArgsProvider(toolName: string, argsString: string): ScriptedChatProvider {
  return new ScriptedChatProvider((_req, index) => {
    if (index === 0) {
      return { content: '调用工具。', toolCalls: [{ id: 'call-1', name: toolName, args: argsString }] };
    }
    return { content: '完毕。', toolCalls: [] };
  });
}

describe('parseToolArgsJson 单元行为', () => {
  it('合法 JSON 严格解析直过', () => {
    expect(parseToolArgsJson('{"a":1}')).toEqual({ a: 1 });
  });

  it('代码围栏剥除', () => {
    expect(parseToolArgsJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('Python 字面量与尾逗号修复', () => {
    expect(parseToolArgsJson('{"a": None, "b": True, "c": False,}')).toEqual({ a: null, b: true, c: false });
  });

  it('括号错配可修复时修复', () => {
    // 末尾缺闭合——jsonrepair 补齐
    const out = parseToolArgsJson('{"a": [1, 2, {"b": 3}');
    expect(out).toEqual({ a: [1, 2, { b: 3 }] });
  });

  it('裸 token 被打捞为字符串——意图最近解，类型闸交由 zod', () => {
    expect(parseToolArgsJson('{"a": @@@ 完全不是 JSON')).toEqual({ a: '@@@ 完全不是 JSON' });
  });

  it('真正修复不能（控制字符）时返回原字符串', () => {
    const garbage = '{"a": "x' + String.fromCharCode(1) + '不可修复';
    expect(parseToolArgsJson(garbage)).toBe(garbage);
  });
});

describe('diagnoseMalformedArgs 单元行为', () => {
  it('畸形字符串给出错误与摘录', () => {
    const diag = diagnoseMalformedArgs('{"a": 1, "b": @bad}');
    expect(diag).not.toBeNull();
    expect(diag!.error.length).toBeGreaterThan(0);
    expect(diag!.excerpt.length).toBeGreaterThan(0);
  });

  it('合法/非字符串返回 null', () => {
    expect(diagnoseMalformedArgs('{"a":1}')).toBeNull();
    expect(diagnoseMalformedArgs(42)).toBeNull();
    expect(diagnoseMalformedArgs('普通散文')).toBeNull();
  });
});

describe('运行时泛化修复集成', () => {
  it('尾逗号畸形字符串入参被修复并执行', async () => {
    const captured: unknown[] = [];
    const tools = [echoTool('echo_tool', captured)];
    const { runtime } = makeRuntime({
      provider: stringArgsProvider('echo_tool', '{"title": "测试标题", "count": 3,}'),
      tools,
    });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const { run } = await runtime.postMessage(thread.id, '测试');
    await runtime.waitForRun(run.id);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ title: '测试标题', count: 3 });
  });

  it('schema 违例即使可解析也拒绝执行——语义闸不放松', async () => {
    const captured: unknown[] = [];
    const tools = [echoTool('echo_tool', captured)];
    const { runtime, store } = makeRuntime({
      provider: stringArgsProvider('echo_tool', '{"title": 12345,}'),
      tools,
    });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const { run } = await runtime.postMessage(thread.id, '测试');
    await runtime.waitForRun(run.id);
    expect(captured).toHaveLength(0);
    const all = await store.listEvents(thread.id);
    const results = all.filter((e) => e.type === 'tool_result');
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(String(results[0]?.payload['content'])).toContain('入参校验失败');
  });

  it('修复不能时反馈带位置摘录与自愈指令', async () => {
    const captured: unknown[] = [];
    const tools = [echoTool('echo_tool', captured)];
    const malformed = '{"title": "abc' + String.fromCharCode(1) + '不可修复';
    const { runtime, store } = makeRuntime({
      provider: stringArgsProvider('echo_tool', malformed),
      tools,
    });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const { run } = await runtime.postMessage(thread.id, '测试');
    await runtime.waitForRun(run.id);
    expect(captured).toHaveLength(0);
    const all = await store.listEvents(thread.id);
    const results = all.filter((e) => e.type === 'tool_result');
    const content = String(results[0]?.payload['content']);
    expect(content).toContain('无法解析');
    expect(content).toContain('括号配平');
  });

  it('嵌套 blocks 字段畸形字符串同法修复', async () => {
    const captured: unknown[] = [];
    const tableTool: ToolDefinition<unknown> = {
      name: 'table_tool',
      description: '带 blocks 的测试工具',
      inputSchema: z.object({ blocks: z.array(z.object({ component: z.string() })) }),
      riskLevel: 'read',
      approval: 'never',
      async execute(_ctx, input) {
        captured.push(input);
        return { output: {}, summary: '已执行' };
      },
    };
    // 根对象是合法 JSON，但 blocks 字段是畸形字符串（真实病例形态）
    const args = JSON.stringify({ blocks: '[{"component": "EditableTable",}]' });
    const { runtime } = makeRuntime({ provider: stringArgsProvider('table_tool', args), tools: [tableTool] });
    const thread = await runtime.createThread({ userId: 'test-user' });
    const { run } = await runtime.postMessage(thread.id, '测试');
    await runtime.waitForRun(run.id);
    expect(captured).toHaveLength(1);
    expect((captured[0] as { blocks: Array<{ component: string }> }).blocks[0]?.component).toBe('EditableTable');
  });
});
