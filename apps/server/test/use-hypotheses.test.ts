/**
 * 批次 C 增强层·推测用途机制（执行方案 5.1）——
 * 「目录只有型号时，可以根据产品知识提出用途假设并用公开资料求证，显示"推测用途"。
 *  不得自动写为企业确认事实或将通用行业知识用于对外承诺。」
 *
 * 红线验收：
 * 1. 推测持久化于独立隔离层（HYPOTHESIZED_USE），永不写入 claims（任何 status 都不行——DRAFT 亦可被内部消费为事实）；
 * 2. 就绪判定不消费推测（不自动点燃 hasUse——推测不是确认事实）；
 * 3. 澄清消费变形：推测在案时用途问题从开放式转确认式（降低用户负担，方案 5.3 示例形态）。
 */
import { describe, expect, it } from 'vitest';
import type { ChatProvider, ChatRequest, ChatResponse } from '@firefly/harness';
import { generateUseHypotheses, HYPOTHESIZED_USE_KIND, serializeHypotheses, parseHypotheses } from '../src/workflows/use-hypotheses.js';

function fakeProvider(responseText: string): ChatProvider {
  return {
    async chat(_req: ChatRequest): Promise<ChatResponse> {
      return { content: responseText, toolCalls: [] };
    },
  };
}

describe('推测用途生成（方案 5.1）', () => {
  it('缺用途产品生成推测——每产品带推测用途+依据+永久推测级标注', async () => {
    const provider = fakeProvider(
      JSON.stringify({
        hypotheses: [
          { product: 'ZS200ZH-5A 载货三轮', use: '城乡配送与农资运输', basis: '型号含 ZH 载货系列标识+200cc 排量属轻型货运段位' },
          { product: 'ZS200ZH-5B 载货三轮', use: '城乡配送与农资运输', basis: '同系列衍生型号' },
        ],
      }),
    );
    const result = await generateUseHypotheses({
      chatProvider: provider,
      products: ['ZS200ZH-5A 载货三轮', 'ZS200ZH-5B 载货三轮'],
      enterpriseContext: '重庆摩托车制造企业，主营燃油/电动三轮',
    });
    expect(result).toHaveLength(2);
    expect(result[0].hypothesizedUse).toContain('配送');
    expect(result[0].basis).toBeTruthy();
    // 永久推测级——不存在"高置信推测"的语义逃逸
    expect(result[0].confidence).toBe('speculative');
  });

  it('模型输出非法时诚实降级为空集——不编造推测', async () => {
    const provider = fakeProvider('这不是 JSON');
    const result = await generateUseHypotheses({
      chatProvider: provider,
      products: ['X'],
      enterpriseContext: '',
    });
    expect(result).toEqual([]);
  });

  it('序列化往返——持久化形态完整恢复', async () => {
    const hypotheses = [{ product: 'P1', hypothesizedUse: '场景一', basis: '依据一', confidence: 'speculative' as const }];
    const round = parseHypotheses(serializeHypotheses(hypotheses));
    expect(round).toEqual(hypotheses);
  });

  it('kind 与 claims 机械隔离——HYPOTHESIZED_USE 不是事实层记录类型', () => {
    // claims 的 kind 族系 FACT/CLAIM 语义；推测独立 kind 保证 loadBusinessClaims 永不可达
    expect(HYPOTHESIZED_USE_KIND).not.toBe('FACT');
    expect(HYPOTHESIZED_USE_KIND).not.toBe('CLAIM');
    expect(HYPOTHESIZED_USE_KIND).toBe('HYPOTHESIZED_USE');
  });
});
