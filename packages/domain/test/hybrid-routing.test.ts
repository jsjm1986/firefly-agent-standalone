/** 混合模型路由锁定测试 —— 逐行移植自旧系统 `test/hybrid-routing.test.js`。 */
import { describe, expect, it, vi } from 'vitest';
import { HybridModelGateway, type FallbackNotice } from '../src/gateways/hybrid-model-gateway.js';
import { ModelProviderError, providerHttpError } from '../src/gateways/model-provider-error.js';
import { FallbackSourceContentExtractor, type SourceContentExtractor } from '../src/source/content-extractor.js';
import type { ModelGateway } from '../src/gateways/model-gateway.js';

function spyGateway(name: string): ModelGateway {
  const handler = vi.fn(async () => ({ provider: name })) as never;
  return {
    generateEnterpriseProfile: vi.fn(async () => ({ provider: name })),
    generateMarketAnalysis: vi.fn(async () => ({ provider: name })),
    discoverBuyers: vi.fn(async () => ({ provider: name })),
    generateOutreachDraft: vi.fn(async () => ({ provider: name })),
    localizeOutreachDraft: vi.fn(async () => ({ provider: name })),
    suggestMemory: vi.fn(async () => []),
    generateConversationReply: vi.fn(async () => ({ provider: name })),
    generateFollowUpAnalysis: vi.fn(async () => ({ provider: name })),
    assessOpportunity: vi.fn(async () => ({ provider: name })),
    analyzeReview: vi.fn(async () => ({ provider: name })),
    generateContent: vi.fn(async () => ({ provider: name })),
    localizeContent: vi.fn(async () => ({ provider: name })),
    chat: handler,
  } as unknown as ModelGateway;
}

describe('HybridModelGateway 路由锁定', () => {
  it('研究类只走 OpenAI，执行类只走 DeepSeek，不跨供应商回退', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const hybrid = new HybridModelGateway(openai, deepseek);
    const input = {} as never;

    await hybrid.generateEnterpriseProfile(input);
    await hybrid.generateMarketAnalysis(input);
    await hybrid.discoverBuyers(input);
    expect(openai.generateEnterpriseProfile).toHaveBeenCalledTimes(1);
    expect(openai.generateMarketAnalysis).toHaveBeenCalledTimes(1);
    expect(openai.discoverBuyers).toHaveBeenCalledTimes(1);
    expect(deepseek.generateEnterpriseProfile).not.toHaveBeenCalled();
    expect(deepseek.generateMarketAnalysis).not.toHaveBeenCalled();
    expect(deepseek.discoverBuyers).not.toHaveBeenCalled();

    await hybrid.generateOutreachDraft(input);
    await hybrid.localizeOutreachDraft(input);
    await hybrid.suggestMemory(input);
    await hybrid.generateConversationReply(input);
    await hybrid.generateFollowUpAnalysis(input);
    await hybrid.assessOpportunity(input);
    await hybrid.analyzeReview(input);
    await hybrid.generateContent(input);
    await hybrid.localizeContent(input);
    expect(deepseek.generateOutreachDraft).toHaveBeenCalledTimes(1);
    expect(deepseek.localizeOutreachDraft).toHaveBeenCalledTimes(1);
    expect(deepseek.suggestMemory).toHaveBeenCalledTimes(1);
    expect(deepseek.generateConversationReply).toHaveBeenCalledTimes(1);
    expect(deepseek.generateFollowUpAnalysis).toHaveBeenCalledTimes(1);
    expect(deepseek.assessOpportunity).toHaveBeenCalledTimes(1);
    expect(deepseek.analyzeReview).toHaveBeenCalledTimes(1);
    expect(deepseek.generateContent).toHaveBeenCalledTimes(1);
    expect(deepseek.localizeContent).toHaveBeenCalledTimes(1);
    expect(openai.generateOutreachDraft).not.toHaveBeenCalled();
    expect(openai.generateConversationReply).not.toHaveBeenCalled();
    expect(openai.analyzeReview).not.toHaveBeenCalled();
  });

  it('执行类基础设施故障自动降级 OpenAI（BE-10 扩面：降级事件台账承担可见性，可用性优先）', async () => {
    // 旧契约（逐行移植自旧系统）：执行类失败原样抛出、不跨供应商回退——彼时无持久留痕，
    // 静默降级会遮蔽故障。BE-10 起降级事件落台账+系统自检呈现，遮蔽问题由留痕机制承担，
    // 「断开主模型降级生效且时间线留痕」成为验收标准，本测试锁定新语义。
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const failure = new ModelProviderError('DeepSeek', '测试', 'unavailable', true, '测试错误');
    (deepseek.generateConversationReply as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek);
    const result = await hybrid.generateConversationReply({} as never);
    expect(result).toMatchObject({ provider: 'openai' });
    expect(openai.generateConversationReply).toHaveBeenCalledTimes(1);
  });

  it('逻辑错误（invalid_request）仍直接抛出、不降级——BE-10 扩面的明确边界', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const failure = new ModelProviderError('DeepSeek', '测试', 'invalid_request', false, '请求非法');
    (deepseek.generateConversationReply as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek);
    await expect(hybrid.generateConversationReply({} as never)).rejects.toBe(failure);
    expect(openai.generateConversationReply).not.toHaveBeenCalled();
  });

  it('研究类基础设施故障自动降级 DeepSeek（BE-10 扩面，对照旧系统 hybrid-routing.test.js L48-55 的旧契约已迭代）', async () => {
    // 逐个覆盖三个研究类方法：基础设施故障降级次选，返回结果诚实保留实际 provider 溯源。
    for (const method of ['generateEnterpriseProfile', 'generateMarketAnalysis', 'discoverBuyers'] as const) {
      const openai = spyGateway('openai');
      const deepseek = spyGateway('deepseek');
      const failure = new ModelProviderError('OpenAI', '测试', 'unavailable', true, 'OpenAI 不可用');
      (openai[method] as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
      const hybrid = new HybridModelGateway(openai, deepseek);
      const result = await hybrid[method]({} as never);
      expect(result).toMatchObject({ provider: 'deepseek' });
      expect(deepseek[method]).toHaveBeenCalledTimes(1);
    }
  });

  it('研究类失败的错误对象不被包装或替换（原样抛出自 OpenAI）', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const failure = new Error('OpenAI unavailable');
    (openai.generateMarketAnalysis as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure);
    const hybrid = new HybridModelGateway(openai, deepseek);
    await expect(hybrid.generateMarketAnalysis({} as never)).rejects.toBe(failure);
    expect(deepseek.generateMarketAnalysis).not.toHaveBeenCalled();
  });

  it('OpenAI token/余额耗尽（402 / 429 insufficient_quota）时，研究与画像能力自动切换至 DeepSeek 并进入冷却期', async () => {
    let clock = 5_000_000;
    const notices: FallbackNotice[] = [];
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const quotaErr = providerHttpError({
      provider: 'OpenAI',
      operation: '市场分析',
      status: 429,
      responseBody: '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
    });
    expect(quotaErr.quotaExhausted).toBe(true);
    (openai.generateMarketAnalysis as ReturnType<typeof vi.fn>).mockRejectedValueOnce(quotaErr);

    const hybrid = new HybridModelGateway(openai, deepseek, (n) => notices.push(n), {
      cooldownMs: 120_000,
      now: () => clock,
    });

    // 1. OpenAI 没 tokens → 自动切 DeepSeek，返回 DeepSeek 溯源
    const r1 = await hybrid.generateMarketAnalysis({} as never);
    expect(r1).toMatchObject({ provider: 'deepseek' });
    expect(openai.generateMarketAnalysis).toHaveBeenCalledTimes(1);
    expect(deepseek.generateMarketAnalysis).toHaveBeenCalledTimes(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ primaryProvider: 'openai', fallbackProvider: 'deepseek', errorCode: 'QUOTA_EXHAUSTED' });
    expect(hybrid.getStatus().inFallback).toBe(true);

    // 2. 冷却期内调用企业画像与客户发现：直走 DeepSeek，不重复失败
    clock += 60_000;
    const r2 = await hybrid.generateEnterpriseProfile({} as never);
    const r3 = await hybrid.discoverBuyers({} as never);
    expect(r2).toMatchObject({ provider: 'deepseek' });
    expect(r3).toMatchObject({ provider: 'deepseek' });
    expect(openai.generateEnterpriseProfile).not.toHaveBeenCalled();
    expect(openai.discoverBuyers).not.toHaveBeenCalled();

    // 3. 冷却期结束后 OpenAI 恢复：自动切回 OpenAI
    clock += 70_000;
    const r4 = await hybrid.generateEnterpriseProfile({} as never);
    expect(r4).toMatchObject({ provider: 'openai' });
    expect(hybrid.getStatus().inFallback).toBe(false);

    // 4. 外部通道（如 FallbackChatProvider）主动同步余额耗尽信号 → 立即生效，不重复撞墙 OpenAI
    hybrid.markQuotaExhausted('对话层已检测到 OpenAI 余额不足', clock + 60_000);
    expect(hybrid.getStatus().inFallback).toBe(true);
    const r5 = await hybrid.generateMarketAnalysis({} as never);
    expect(r5).toMatchObject({ provider: 'deepseek' });
    expect(openai.generateMarketAnalysis).toHaveBeenCalledTimes(1);
  });

  it('routeAllOpenAiFirst 模式：全能力优先 OpenAI，仅在 OpenAI 402/额度耗尽时自动切 DeepSeek', async () => {
    const openai = spyGateway('openai');
    const deepseek = spyGateway('deepseek');
    const hybrid = new HybridModelGateway(openai, deepseek, undefined, { routeAllOpenAiFirst: true });

    expect(await hybrid.generateOutreachDraft({} as never)).toMatchObject({ provider: 'openai' });
    expect(deepseek.generateOutreachDraft).not.toHaveBeenCalled();

    const err402 = providerHttpError({ provider: 'OpenAI', operation: '客户回复', status: 402, responseBody: 'Payment Required' });
    (openai.generateConversationReply as ReturnType<typeof vi.fn>).mockRejectedValueOnce(err402);
    expect(await hybrid.generateConversationReply({} as never)).toMatchObject({ provider: 'deepseek' });
  });

  it('FallbackSourceContentExtractor：OpenAI 没 tokens 时图片/PDF 解析自动切 DeepSeek，音视频不误切', async () => {
    const primary: SourceContentExtractor = {
      extract: vi.fn(async () => {
        throw providerHttpError({ provider: 'OpenAI', operation: '图片识别', status: 429, responseBody: 'insufficient_quota' });
      }),
    };
    const fallback: SourceContentExtractor = {
      extract: vi.fn(async () => ({ text: 'deepseek parsed catalog text', parser: 'deepseek-image-vision', warnings: [] })),
    };
    const extractor = new FallbackSourceContentExtractor(primary, fallback);

    const imgRes = await extractor.extract({ filename: 'spec.png', mimeType: 'image/png', data: Buffer.from('img') });
    expect(imgRes.parser).toBe('deepseek-image-vision');
    expect(fallback.extract).toHaveBeenCalledTimes(1);

    // 音视频转写走 Whisper，OpenAI 额度不足时不应错误切换至不支持转写的 DeepSeek
    await expect(extractor.extract({ filename: 'call.mp3', mimeType: 'audio/mpeg', data: Buffer.from('mp3') })).rejects.toMatchObject({
      quotaExhausted: true,
    });
    expect(fallback.extract).toHaveBeenCalledTimes(1);
  });
});
