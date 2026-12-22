/**
 * 消息重建与压缩的纯逻辑测试：
 * - reconstructMessages 的水位语义（未消费 steer 排尾）
 * - truncateAtTurnBoundary 的回合边界安全截断
 */
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/chat-provider.js';
import { reconstructMessages, truncateAtTurnBoundary } from '../src/runtime.js';
import type { ThreadEvent } from '../src/types.js';

let seq = 0;
function ev(type: ThreadEvent['type'], payload: Record<string, unknown>): ThreadEvent {
  seq += 1;
  return { id: `e${seq}`, threadId: 't', seq, type, payload, createdAt: new Date().toISOString() };
}

describe('reconstructMessages 水位语义', () => {
  it('常规回合：user → assistant(工具) → tool → assistant 终稿', () => {
    seq = 0;
    const events = [
      ev('user_message', { content: '你好' }),
      ev('agent_message', { content: '我来查', inputWatermark: 1, toolCalls: [{ id: 'c1', name: 't', args: {} }] }),
      ev('tool_result', { toolCallId: 'c1', content: '{"ok":true}' }),
      ev('agent_message', { content: '查完了', inputWatermark: 3, toolCalls: [] }),
    ];
    const messages = reconstructMessages(events);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('模型调用期间到达的 steer（seq 超水位）排在应答之后，而不是之前', () => {
    seq = 0;
    const events = [
      ev('user_message', { content: '原始问题' }),
      // steer 事件 seq=2，在 agent_message(seq=3) 之前，但 agent 的水位是 1（没见过它）
      ev('steer', { content: '插话内容' }),
      ev('agent_message', { content: '这是对原始问题的回答', inputWatermark: 1, toolCalls: [] }),
    ];
    const messages = reconstructMessages(events);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const tail = messages.at(-1);
    expect(tail?.role === 'user' && tail.content).toBe('插话内容');
  });

  it('steer 在工具回合未闭合时不插入 tool 消息之间', () => {
    seq = 0;
    const events = [
      ev('user_message', { content: '开始' }),
      ev('agent_message', {
        content: '',
        inputWatermark: 1,
        toolCalls: [
          { id: 'c1', name: 't', args: {} },
          { id: 'c2', name: 't', args: {} },
        ],
      }),
      ev('tool_result', { toolCallId: 'c1', content: '{}' }),
      ev('steer', { content: '中途插话' }),
      ev('tool_result', { toolCallId: 'c2', content: '{}' }),
    ];
    const messages = reconstructMessages(events);
    // 配对约束：assistant 之后必须紧跟两条 tool，然后才是 user
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
  });

  it('同一 tool_call 的重复回执只保留一条：位置不变、内容以后到真实结果为准', () => {
    seq = 0;
    // 真实事故场景：用户取消运行 → cancel() 补写取消收据(seq 在前)；
    // 后台僵尸执行随后完成 → 写入真实结果。两条 tool_result 同一个 toolCallId。
    const events = [
      ev('user_message', { content: '勘探一下' }),
      ev('agent_message', { content: '', inputWatermark: 1, toolCalls: [{ id: 'c1', name: 'explore', args: {} }] }),
      ev('tool_result', { toolCallId: 'c1', content: '{"ok":false,"error":"用户已取消本次运行，该工具调用未继续执行。"}' }),
      ev('tool_result', { toolCallId: 'c1', content: '{"ok":true,"summary":"第 3 轮勘探完成"}' }),
      ev('user_message', { content: '我决定采用 KZ 方案' }),
    ];
    const messages = reconstructMessages(events);
    const toolMessages = messages.filter((m) => m.role === 'tool');
    // 配对合法：每个 tool_call_id 仅一条 tool 消息（否则 DeepSeek/OpenAI 拒答整轮）
    expect(toolMessages).toHaveLength(1);
    // 位置仍在 assistant 之后
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    // 内容以后到的真实执行结果为准（比合成收据更接近事实）
    expect(toolMessages[0]?.content).toContain('第 3 轮勘探完成');
  });

  it('从未开启过的孤儿 tool_result 直接丢弃，不污染配对', () => {
    seq = 0;
    // 压缩/截断误切工具链的极端场景：开路的 assistant 已不在活跃窗口内
    const events = [ev('tool_result', { toolCallId: 'c-orphan', content: '{"ok":true}' }), ev('user_message', { content: '继续' })];
    const messages = reconstructMessages(events);
    expect(messages.map((m) => m.role)).toEqual(['user']);
  });
});

describe('truncateAtTurnBoundary', () => {
  const turn = (n: number): ChatMessage[] => [
    { role: 'user', content: `问题${n}` },
    { role: 'assistant', content: `回答${n}` },
  ];

  it('不超限时原样返回', () => {
    const messages = [...turn(1), ...turn(2)];
    expect(truncateAtTurnBoundary(messages, 10)).toHaveLength(4);
  });

  it('超限时在 user 边界切断，不产生孤儿消息', () => {
    // 构造含工具回合的长 transcript
    const messages: ChatMessage[] = [
      ...turn(1),
      { role: 'user', content: '问题2' },
      { role: 'assistant', content: '查一下', toolCalls: [{ id: 'c1', name: 't', args: {} }] },
      { role: 'tool', toolCallId: 'c1', content: '{}' },
      { role: 'assistant', content: '回答2' },
      ...turn(3),
    ];
    const result = truncateAtTurnBoundary(messages, 4);
    expect(result.length).toBeLessThanOrEqual(4);
    expect(result[0]?.role).toBe('user');
    // 切断后每个 assistant toolCalls 都有对应 tool 消息（此处无截断到回合中间）
    for (let i = 0; i < result.length; i += 1) {
      const m = result[i];
      if (m?.role === 'assistant' && m.toolCalls) {
        for (const call of m.toolCalls) {
          expect(result.some((x) => x.role === 'tool' && x.toolCallId === call.id)).toBe(true);
        }
      }
    }
  });

  it('找不到安全切点（单个超大回合）时放弃截断', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: '唯一回合' },
      { role: 'assistant', content: 'a', toolCalls: [{ id: 'c1', name: 't', args: {} }] },
      { role: 'tool', toolCallId: 'c1', content: '{}' },
      { role: 'assistant', content: 'b' },
    ];
    expect(truncateAtTurnBoundary(messages, 2)).toHaveLength(4);
  });
});

describe('reasoning_content 事件回路重建', () => {
  /**
   * DeepSeek 思考模式契约的持久化层不变量：agent_message 事件携带的 reasoningContent
   * 必须在重建时逐字恢复到 assistant 消息——事件溯源断链即供应商 400。
   * 历史事件（修复前写入、无该字段）必须安全降级为省略，不可炸重建。
   */

  it('agent_message 的 reasoningContent 逐字恢复到 assistant 消息', () => {
    seq = 0;
    const reasoning = '思考链逐字原文：先核电压等级，再定调查切片……';
    const events = [
      ev('user_message', { content: '找买方' }),
      ev('agent_message', {
        content: '调用工具',
        inputWatermark: 1,
        reasoningContent: reasoning,
        toolCalls: [{ id: 'c1', name: 't', args: {} }],
      }),
      ev('tool_result', { toolCallId: 'c1', content: '{"ok":true}' }),
      ev('agent_message', { content: '终稿', inputWatermark: 3, reasoningContent: '终稿轮推理', toolCalls: [] }),
    ];
    const messages = reconstructMessages(events);
    const first = messages[1];
    const last = messages.at(-1);
    expect(first?.role === 'assistant' && first.reasoningContent).toBe(reasoning);
    expect(last?.role === 'assistant' && last.reasoningContent).toBe('终稿轮推理');
  });

  it('历史事件无 reasoningContent 字段：重建安全省略不炸', () => {
    seq = 0;
    const events = [
      ev('user_message', { content: '你好' }),
      ev('agent_message', { content: '旧世界应答', inputWatermark: 1, toolCalls: [] }),
    ];
    const messages = reconstructMessages(events);
    const assistant = messages.at(-1);
    expect(assistant?.role === 'assistant').toBe(true);
    expect(assistant?.role === 'assistant' && assistant.reasoningContent).toBeUndefined();
  });
});
