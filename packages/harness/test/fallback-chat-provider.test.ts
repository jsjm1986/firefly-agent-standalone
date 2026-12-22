/**
 * FallbackChatProvider 主备双灭追踪行为锁：
 * 备用供应商本身额度耗尽时必须落 fallbackExhausted 信号（system-health 据以呈报
 * CRITICAL「AI 全链不可用」）；备用成功即清除（充值恢复自动回健康态）。
 * 背景：余额耗尽事故实证——双灭状态此前无追踪，健康面继续粉饰「备用维持服务」。
 */
import { describe, expect, it } from 'vitest';
import { FallbackChatProvider } from '../src/fallback-chat-provider.js';
import { ChatProviderError, type ChatProvider, type ChatRequest } from '../src/chat-provider.js';

const REQ: ChatRequest = { messages: [{ role: 'user', content: 'hi' }], tools: [] };
const OK = { content: 'ok', toolCalls: [] };

function quotaError(message: string): ChatProviderError {
  return new ChatProviderError('test-provider', message, { retryable: false, quotaExhausted: true });
}

function provider(impl: (req: ChatRequest) => Promise<typeof OK>): ChatProvider {
  return { chat: impl };
}

describe('FallbackChatProvider 双灭追踪', () => {
  it('主耗尽降级备用；备用也耗尽时落 fallbackExhausted，恢复成功后清除', async () => {
    let fallbackBroken = true;
    const primary = provider(async () => {
      throw quotaError('OpenAI 余额不足');
    });
    const fallback = provider(async () => {
      if (fallbackBroken) throw quotaError('DeepSeek 余额不足');
      return OK;
    });
    const chain = new FallbackChatProvider({ primary, fallback, cooldownMs: 60000 });

    // 首发：主失败→切备用→备用也失败——错误原样抛出给调用方（诚实呈报不变）
    await expect(chain.chat(REQ)).rejects.toMatchObject({ message: 'DeepSeek 余额不足' });
    const down = chain.getStatus();
    expect(down.inFallback).toBe(true);
    expect(down.fallbackExhausted).toBe(true);
    expect(down.fallbackExhaustedReason).toContain('DeepSeek');

    // 冷却期内直走备用——双灭信号保持
    await expect(chain.chat(REQ)).rejects.toMatchObject({ message: 'DeepSeek 余额不足' });
    expect(chain.getStatus().fallbackExhausted).toBe(true);

    // 充值恢复：备用成功→信号自动清除，无需人工复位
    fallbackBroken = false;
    await expect(chain.chat(REQ)).resolves.toEqual(OK);
    expect(chain.getStatus().fallbackExhausted).toBe(false);
    expect(chain.getStatus().fallbackExhaustedReason).toBeNull();
  });

  it('主供应商恢复成功后双灭旗标清除——不残留陈迹误报', async () => {
    let primaryBroken = true;
    let fallbackBroken = true;
    const primary = provider(async () => {
      if (primaryBroken) throw quotaError('OpenAI 余额不足');
      return OK;
    });
    const fallback = provider(async () => {
      if (fallbackBroken) throw quotaError('DeepSeek 余额不足');
      return OK;
    });
    // cooldown 0——每次先探主供应商，便于演绎恢复路径
    const chain = new FallbackChatProvider({ primary, fallback, cooldownMs: 0 });
    // 双灭态成形
    await expect(chain.chat(REQ)).rejects.toMatchObject({ message: 'DeepSeek 余额不足' });
    expect(chain.getStatus().fallbackExhausted).toBe(true);
    // 只充值主供应商——主恢复即瘫痪解除，备用旗标不得残留
    primaryBroken = false;
    await expect(chain.chat(REQ)).resolves.toEqual(OK);
    expect(chain.getStatus().fallbackExhausted).toBe(false);
  });

  it('备用非额度类故障不落双灭信号——网络抖动/5xx 是瞬态不是瘫痪', async () => {
    const primary = provider(async () => {
      throw quotaError('OpenAI 余额不足');
    });
    const fallback = provider(async () => {
      throw new Error('socket hang up');
    });
    const chain = new FallbackChatProvider({ primary, fallback, cooldownMs: 60000 });
    await expect(chain.chat(REQ)).rejects.toMatchObject({ message: 'socket hang up' });
    expect(chain.getStatus().fallbackExhausted).toBe(false);
  });

  it('备用健康时不误报——常规降级维持服务', async () => {
    const primary = provider(async () => {
      throw quotaError('OpenAI 余额不足');
    });
    const fallback = provider(async () => OK);
    const chain = new FallbackChatProvider({ primary, fallback, cooldownMs: 60000 });
    await expect(chain.chat(REQ)).resolves.toEqual(OK);
    const status = chain.getStatus();
    expect(status.inFallback).toBe(true);
    expect(status.fallbackExhausted).toBe(false);
  });
});
