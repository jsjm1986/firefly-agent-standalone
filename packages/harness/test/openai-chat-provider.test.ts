/**
 * OpenAiCompatibleChatProvider：请求格式、tool calling 解析、中文错误与 sk- 脱敏。
 */
import { describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleChatProvider } from '../src/openai-chat-provider.js';
import { OpenAiResponsesProvider } from '../src/openai-responses-provider.js';
import { FallbackChatProvider, type ChatFallbackNotice } from '../src/fallback-chat-provider.js';
import { ChatProviderError, isChatProviderQuotaExhausted } from '../src/chat-provider.js';

function mockFetch(status: number, body: unknown): typeof fetch {
  return (async () => {
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

const successBody = {
  choices: [
    {
      message: {
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'workspace_get_overview', arguments: '{}' } }],
      },
    },
  ],
};

describe('OpenAiCompatibleChatProvider', () => {
  it('请求格式正确（url/headers/messages/tools），并解析 tool_calls', async () => {
    const captured: { url?: string; init?: RequestInit } = {};
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      captured.url = String(url);
      captured.init = init ?? {};
      return new Response(JSON.stringify(successBody), { status: 200 });
    }) as typeof fetch;

    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.example.com/v1/',
      apiKey: 'sk-test-key',
      model: 'gpt-test',
      fetchImpl,
    });
    const response = await provider.chat({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '你好' },
      ],
      tools: [{ name: 'workspace_get_overview', description: '读取工作台概览', parameters: { type: 'object', properties: {} } }],
    });

    expect(captured?.url).toBe('https://api.example.com/v1/chat/completions');
    const headers = captured.init!.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer sk-test-key');
    expect(headers['content-type']).toBe('application/json');

    const body = JSON.parse(String(captured.init!.body)) as {
      model: string;
      messages: Array<{ role: string }>;
      tools: Array<{ type: string; function: { name: string } }>;
      tool_choice: string;
    };
    expect(body.model).toBe('gpt-test');
    expect(body.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(body.tools[0]?.type).toBe('function');
    expect(body.tools[0]?.function.name).toBe('workspace_get_overview');
    expect(body.tool_choice).toBe('auto');

    expect(response.content).toBeNull();
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]).toMatchObject({ id: 'call_1', name: 'workspace_get_overview' });
  });

  it('assistant 的 toolCalls 与 tool 消息正确序列化为 wire 格式', async () => {
    let capturedBody: string = '';
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ choices: [{ message: { content: '好的', tool_calls: [] } }] }), { status: 200 });
    }) as typeof fetch;

    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'm',
      fetchImpl,
    });
    await provider.chat({
      messages: [
        { role: 'user', content: '查一下' },
        {
          role: 'assistant',
          content: '我来查',
          toolCalls: [{ id: 'c1', name: 'tool_a', args: { x: 1 } }],
        },
        { role: 'tool', toolCallId: 'c1', content: '{"ok":true}' },
      ],
      tools: [],
    });

    const body = JSON.parse(capturedBody) as {
      messages: Array<Record<string, unknown>>;
      tools?: unknown;
    };
    const assistantMsg = body.messages[1];
    expect(assistantMsg?.['role']).toBe('assistant');
    const toolCalls = assistantMsg?.['tool_calls'] as Array<{ id: string; function: { name: string; arguments: string } }>;
    expect(toolCalls[0]?.function.arguments).toBe('{"x":1}');
    const toolMsg = body.messages[2];
    expect(toolMsg?.['role']).toBe('tool');
    expect(toolMsg?.['tool_call_id']).toBe('c1');
    // 无工具时不发送 tools 字段（兼容部分严格供应商）
    expect(body.tools).toBeUndefined();
  });

  it('401 错误：中文鉴权提示、不可重试、密钥脱敏', async () => {
    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-secret',
      model: 'm',
      fetchImpl: mockFetch(401, '{"error":"bad key sk-secretkey123456"}'),
    });
    try {
      await provider.chat({ messages: [{ role: 'user', content: 'x' }], tools: [] });
      expect.unreachable('应抛出错误');
    } catch (error) {
      expect(error).toBeInstanceOf(ChatProviderError);
      const err = error as ChatProviderError;
      expect(err.message).toContain('鉴权失败');
      expect(err.retryable).toBe(false);
    }
  });

  it('429 错误可重试；余额不足时不可重试且中文说明', async () => {
    const rateLimited = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-x',
      model: 'm',
      fetchImpl: mockFetch(429, 'rate limit'),
    });
    await expect(rateLimited.chat({ messages: [], tools: [] })).rejects.toMatchObject({
      retryable: true,
    });

    const noCredit = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-x',
      model: 'm',
      fetchImpl: mockFetch(429, 'insufficient_quota'),
    });
    try {
      await noCredit.chat({ messages: [], tools: [] });
      expect.unreachable();
    } catch (error) {
      const err = error as ChatProviderError;
      expect(err.retryable).toBe(false);
      expect(err.message).toContain('余额不足');
    }
  });

  it('响应体中的 sk- 密钥模式被脱敏，不出现在错误细节中', async () => {
    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-x',
      model: 'm',
      fetchImpl: mockFetch(500, 'upstream error echoing sk-leakedkey1234567890 in body'),
    });
    try {
      await provider.chat({ messages: [], tools: [] });
      expect.unreachable();
    } catch (error) {
      const err = error as ChatProviderError;
      expect(err.message).toContain('暂时不可用');
      // 错误对象序列化后不应包含明文密钥
      expect(JSON.stringify(err)).not.toContain('sk-leakedkey1234567890');
    }
  });

  it('网络失败：中文提示且可重试', async () => {
    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-x',
      model: 'm',
      fetchImpl: (async () => {
        throw new TypeError('fetch failed sk-somekey999');
      }) as typeof fetch,
    });
    try {
      await provider.chat({ messages: [], tools: [] });
      expect.unreachable();
    } catch (error) {
      const err = error as ChatProviderError;
      expect(err.message).toContain('网络失败');
      expect(err.retryable).toBe(true);
      expect(JSON.stringify(err)).not.toContain('sk-somekey999');
    }
  });
});

describe('OpenAiResponsesProvider', () => {
  it('保留企业选择器的可选语义，允许模型省略企业 ID 和名称', async () => {
    const parameters = {
      type: 'object',
      properties: { companyId: { type: 'string' }, companyName: { type: 'string' } },
      additionalProperties: false,
    };
    const fetchImpl: typeof fetch = async (_url, init) => {
      const { tools } = JSON.parse(String(init?.body));
      expect(tools).toEqual([{ type: 'function', name: 'workspace_get_overview', description: '查看当前企业', parameters, strict: false }]);
      return Response.json({ output: [{ type: 'function_call', call_id: 'call_1', name: 'workspace_get_overview', arguments: '{}' }] });
    };
    const provider = new OpenAiResponsesProvider({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', model: 'm', fetchImpl });
    const result = await provider.chat({
      messages: [{ role: 'user', content: '查看当前企业' }],
      tools: [{ name: 'workspace_get_overview', description: '查看当前企业', parameters }],
    });
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'workspace_get_overview', args: {} }]);
  });
});

describe('FallbackChatProvider · OpenAI 无 tokens 自动切换 DeepSeek', () => {
  it('402 与 429 余额/token 耗尽标记 quotaExhausted=true，普通 429 限流不误判', async () => {
    const p402 = new OpenAiResponsesProvider({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-6-luna',
      fetchImpl: mockFetch(402, '{"error":{"message":"Payment required"}}'),
    });
    await expect(p402.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] })).rejects.toMatchObject({
      quotaExhausted: true,
      retryable: false,
      upstreamStatus: 402,
    });

    const pQuota = new OpenAiResponsesProvider({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-6-luna',
      fetchImpl: mockFetch(429, '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}'),
    });
    let caught: unknown;
    try {
      await pQuota.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    } catch (err) {
      caught = err;
    }
    expect(isChatProviderQuotaExhausted(caught)).toBe(true);

    const pRate = new OpenAiResponsesProvider({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-6-luna',
      fetchImpl: mockFetch(429, '{"error":{"code":"rate_limit_exceeded","message":"Rate limit reached"}}'),
    });
    let rateErr: unknown;
    try {
      await pRate.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    } catch (err) {
      rateErr = err;
    }
    expect(isChatProviderQuotaExhausted(rateErr)).toBe(false);
  });

  it('OpenAI 余额耗尽时无缝切到 DeepSeek、冷却期内直走 DeepSeek、到期后自动恢复 OpenAI', async () => {
    let clock = 1_000_000;
    let openaiExhausted = true;
    const notices: ChatFallbackNotice[] = [];
    let recovered = 0;

    const primaryChat = vi.fn(async () => {
      if (openaiExhausted) {
        throw new ChatProviderError('OpenAI', 'OpenAI 账户余额不足，充值生效后可继续对话', {
          retryable: false,
          upstreamStatus: 429,
          quotaExhausted: true,
        });
      }
      return { content: '来自 OpenAI 的回复', toolCalls: [] };
    });
    const fallbackChat = vi.fn(async (req: { model?: string }) => ({
      content: `来自 DeepSeek 的回复 (model=${req.model ?? 'default'})`,
      toolCalls: [],
    }));

    const provider = new FallbackChatProvider({
      primary: { chat: primaryChat },
      fallback: { chat: fallbackChat },
      cooldownMs: 60_000,
      now: () => clock,
      onFallback: (n) => notices.push(n),
      onRecover: () => {
        recovered++;
      },
    });

    // 1. 首次调用：OpenAI 没 tokens → 自动切 DeepSeek，并清除 gpt-* 模型覆盖
    const r1 = await provider.chat({ messages: [{ role: 'user', content: '你好' }], tools: [], model: 'gpt-6-luna' });
    expect(r1.content).toBe('来自 DeepSeek 的回复 (model=default)');
    expect(primaryChat).toHaveBeenCalledTimes(1);
    expect(fallbackChat).toHaveBeenCalledTimes(1);
    expect(notices).toHaveLength(1);
    expect(provider.getStatus()).toMatchObject({ activeProvider: 'DeepSeek', inFallback: true });

    // 2. 冷却期内第二次调用：直走 DeepSeek，不再重复撞 OpenAI
    clock += 30_000;
    const r2 = await provider.chat({ messages: [{ role: 'user', content: '查一下客户' }], tools: [] });
    expect(r2.content).toContain('DeepSeek');
    expect(primaryChat).toHaveBeenCalledTimes(1);
    expect(fallbackChat).toHaveBeenCalledTimes(2);

    // 3. 冷却期结束后且 OpenAI 已充值：自动探测并切回 OpenAI
    clock += 35_000;
    openaiExhausted = false;
    const r3 = await provider.chat({ messages: [{ role: 'user', content: '恢复了吗' }], tools: [] });
    expect(r3.content).toBe('来自 OpenAI 的回复');
    expect(primaryChat).toHaveBeenCalledTimes(2);
    expect(recovered).toBe(1);
    expect(provider.getStatus()).toMatchObject({ activeProvider: 'OpenAI', inFallback: false });
  });

  it('OpenAI 普通 503/401/429 限流不误切 DeepSeek，直接抛出原错误', async () => {
    const primaryChat = vi.fn(async () => {
      throw new ChatProviderError('OpenAI', 'OpenAI 请求过于频繁，请稍后重试', {
        retryable: true,
        upstreamStatus: 429,
        quotaExhausted: false,
      });
    });
    const fallbackChat = vi.fn(async () => ({ content: 'deepseek', toolCalls: [] }));
    const provider = new FallbackChatProvider({ primary: { chat: primaryChat }, fallback: { chat: fallbackChat } });

    await expect(provider.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] })).rejects.toMatchObject({
      retryable: true,
      quotaExhausted: false,
    });
    expect(fallbackChat).not.toHaveBeenCalled();
  });
});

describe('reasoning_content 思考模式回路契约', () => {
  /**
   * 事故背景：DeepSeek 思考模式官方契约——请求携带 tools 时，所有历史 assistant 轮的
   * reasoning_content 必须完整回传（含未调工具的终稿回合），缺失即 HTTP 400
   * 「The reasoning_content in the thinking mode must be passed back to the API」。
   * harness 恒携带工具，故 reasoning_content 必须全链逐字回路。2026-12 终验实捕：
   * investigate_register_candidate 因客户端从未回传而被供应商拒绝。此锁钉死三不变量。
   */

  it('响应中的 reasoning_content 逐字捕获进 ChatResponse', async () => {
    const reasoning = '先核对电压等级：110kV 与 500kV 属于不同串型……因此应该调查 EVN 体系。';
    const fetchImpl = mockFetch(200, {
      choices: [{ message: { content: '终稿', reasoning_content: reasoning, tool_calls: [] } }],
    });
    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-x',
      model: 'deepseek-flash',
      fetchImpl,
    });
    const response = await provider.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    expect(response.reasoningContent).toBe(reasoning);
  });

  it('assistant 消息携带 reasoningContent 时 wire 逐字回传 reasoning_content', async () => {
    let capturedBody = '';
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok', tool_calls: [] } }] }), { status: 200 });
    }) as typeof fetch;
    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-x',
      model: 'deepseek-flash',
      fetchImpl,
    });
    const reasoning = '逐字推理原文——不可改写、不可省略。';
    await provider.chat({
      messages: [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: '第一轮答复', reasoningContent: reasoning },
        { role: 'user', content: '第二轮' },
      ],
      tools: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }],
    });
    const wire = JSON.parse(capturedBody) as { messages: Array<Record<string, unknown>> };
    const assistantWire = wire.messages.find((m) => m['role'] === 'assistant');
    expect(assistantWire?.['reasoning_content']).toBe(reasoning);
  });

  it('无 reasoningContent 的历史消息 wire 不携带该键（兼容思考模式之前的事件）', async () => {
    let capturedBody = '';
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok', tool_calls: [] } }] }), { status: 200 });
    }) as typeof fetch;
    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-x',
      model: 'deepseek-flash',
      fetchImpl,
    });
    await provider.chat({
      messages: [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: '旧事件无推理' },
        { role: 'user', content: '第二轮' },
      ],
      tools: [],
    });
    const wire = JSON.parse(capturedBody) as { messages: Array<Record<string, unknown>> };
    const assistantWire = wire.messages.find((m) => m['role'] === 'assistant');
    expect(assistantWire).toBeDefined();
    expect('reasoning_content' in (assistantWire ?? {})).toBe(false);
  });

  it('非思考模式响应无 reasoning_content 时 ChatResponse.reasoningContent 为 null', async () => {
    const fetchImpl = mockFetch(200, { choices: [{ message: { content: 'plain', tool_calls: [] } }] });
    const provider = new OpenAiCompatibleChatProvider({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-x',
      model: 'gpt-test',
      fetchImpl,
    });
    const response = await provider.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    expect(response.reasoningContent).toBeNull();
  });
});
