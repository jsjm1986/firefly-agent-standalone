/**
 * 测试辅助：内存 store + 可编排 provider + 事件收集器。
 */
import type { AgentEvent, ToolDefinition } from '@firefly/shared';
import type { ChatProvider, ChatRequest, ChatResponse } from '../src/chat-provider.js';
import { createDemoTools } from '../src/demo-tools.js';
import { FakeChatProvider } from '../src/fake-chat-provider.js';
import { AgentRuntime } from '../src/runtime.js';
import { MemoryHarnessStore } from '../src/store.js';
import { buildSystemPrompt } from '../src/system-prompt.js';

/** 可编排的假 provider：由 handler 按调用次序决定返回，calls 记录全部请求。 */
export class ScriptedChatProvider implements ChatProvider {
  readonly calls: ChatRequest[] = [];
  private readonly handler: (request: ChatRequest, callIndex: number) => ChatResponse | Promise<ChatResponse>;

  constructor(handler: (request: ChatRequest, callIndex: number) => ChatResponse | Promise<ChatResponse>) {
    this.handler = handler;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.calls.push(request);
    return this.handler(request, this.calls.length - 1);
  }
}

export function makeRuntime(opts?: {
  provider?: ChatProvider;
  tools?: ToolDefinition<unknown>[];
  maxSteps?: number;
  now?: () => Date;
  toolContext?: unknown;
}): { store: MemoryHarnessStore; provider: ChatProvider; runtime: AgentRuntime<unknown> } {
  const store = new MemoryHarnessStore();
  const provider = opts?.provider ?? new FakeChatProvider();
  const tools = opts?.tools ?? createDemoTools();
  const runtime = new AgentRuntime<unknown>({
    store,
    provider,
    tools,
    toolContext: opts?.toolContext,
    systemPrompt: buildSystemPrompt({ companyName: '安玻（ANBO）', industry: '玻璃绝缘子制造' }),
    ...(opts?.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
    ...(opts?.now !== undefined ? { now: opts.now } : {}),
  });
  return { store, provider, runtime };
}

/** 收集线程的 SSE 推送事件。 */
export function collectEvents(runtime: AgentRuntime<unknown>, threadId: string): AgentEvent[] {
  const events: AgentEvent[] = [];
  runtime.subscribe(threadId, (event) => events.push(event));
  return events;
}

/** 简单可Deferred的 promise（控制 provider 返回时机）。 */
export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
