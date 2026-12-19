/**
 * 会话截图视觉解析器 —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/conversation-screenshot-parser.js`。
 * 中文提示词与错误文案原样保留。
 */
import { assertModelCallAllowed, emitModelUsage } from '@firefly/shared';
import { AppError } from '../errors.js';
import { screenshotJsonSchema } from '../schemas/screenshot.js';

export interface ScreenshotParseInput {
  mimeType: string;
  data: Buffer;
}

export interface ScreenshotMessage {
  direction: 'INBOUND' | 'OUTBOUND' | 'UNKNOWN';
  originalText: string;
  chineseText: string;
  visibleTime: string;
}

export interface ScreenshotParseResult {
  detectedLanguage: string;
  originalText: string;
  chineseText: string;
  confidence: number;
  warnings: string[];
  messages: ScreenshotMessage[];
}

export interface ScreenshotParserEndpoint {
  apiKey: string | undefined;
  baseUrl: string;
  model: string;
}

export class ConversationScreenshotParser {
  apiKey: string | undefined;
  baseUrl: string;
  model: string;
  private readonly fallback: ScreenshotParserEndpoint | undefined;

  constructor(apiKey: string | undefined, baseUrl: string, model: string, fallback?: ScreenshotParserEndpoint) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.model = model;
    this.fallback = fallback?.apiKey ? fallback : undefined;
  }

  async parse(input: ScreenshotParseInput): Promise<ScreenshotParseResult> {
    if (!this.apiKey && !this.fallback?.apiKey) {
      throw new AppError(503, 'VISION_MODEL_NOT_CONFIGURED', '截图识别模型尚未配置');
    }
    if (!this.apiKey && this.fallback?.apiKey) {
      return this.parseWithEndpoint(this.fallback, input);
    }
    try {
      return await this.parseWithEndpoint({ apiKey: this.apiKey, baseUrl: this.baseUrl, model: this.model }, input);
    } catch (error) {
      const status =
        error instanceof AppError && typeof (error.details as Record<string, unknown> | undefined)?.['status'] === 'number'
          ? Number((error.details as Record<string, unknown>)['status'])
          : 0;
      const quotaOrUnavailable =
        status === 402 || status === 429 || status >= 500 || (error instanceof AppError && error.code === 'VISION_MODEL_UNAVAILABLE');
      if (this.fallback?.apiKey && quotaOrUnavailable) {
        return this.parseWithEndpoint(this.fallback, input);
      }
      throw error;
    }
  }

  private async parseWithEndpoint(
    endpoint: ScreenshotParserEndpoint,
    { mimeType, data }: ScreenshotParseInput,
  ): Promise<ScreenshotParseResult> {
    if (!endpoint.apiKey) throw new AppError(503, 'VISION_MODEL_NOT_CONFIGURED', '截图识别模型尚未配置');
    // BE-12：调用前余额闸（未注册钩子时无操作）。租户余额闸不触发跨供应商 fallback——
    // AppError(402) 无 details.status，parse() 的 quotaOrUnavailable 判定不命中，语义正确。
    await assertModelCallAllowed();
    const imageUrl = `data:${mimeType};base64,${data.toString('base64')}`;
    let response: Response;
    try {
      response = await fetch(`${endpoint.baseUrl.replace(/\/$/, '')}/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${endpoint.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: endpoint.model,
          store: false,
          max_output_tokens: 2_000,
          input: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_text',
                  text: '读取这张B2B客户会话截图。按截图顺序逐条转录双方的可见消息到 messages。INBOUND 为客户，OUTBOUND 为我方，方向不明写 UNKNOWN。visibleTime 照录画面上的时间，未知留空。顶层 originalText/chineseText 提供客户来信摘要以兼容旧版。排除平台菜单、输入框和按钮；保留数字、日期、单位与专有名词。给出忠实中文理解，不添加截图中没有的事实。不确定或被遮挡的内容写入warnings。最终只输出JSON。',
                },
                { type: 'input_image', image_url: imageUrl, detail: 'high' },
              ],
            },
          ],
          text: { format: { type: 'json_schema', name: 'conversation_screenshot', schema: screenshotJsonSchema } },
        }),
        signal: AbortSignal.timeout(180_000),
      });
    } catch (error) {
      throw new AppError(502, 'VISION_MODEL_UNAVAILABLE', '截图识别服务暂时不可用', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    if (!response.ok) throw new AppError(502, 'VISION_MODEL_REJECTED', '截图识别服务未能处理该图片', { status: response.status });
    const raw = (await response.json()) as {
      output_text?: string;
      output?: unknown;
      usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
    };
    // BE-12：视觉解析真实 usage 上报（detail:high 成本不低；缺失如实零值不编造）。
    await emitModelUsage({
      provider: 'OpenAI-vision',
      model: endpoint.model,
      promptTokens: raw.usage?.input_tokens ?? 0,
      completionTokens: raw.usage?.output_tokens ?? 0,
      totalTokens: raw.usage?.total_tokens ?? 0,
    });
    const outputText =
      typeof raw.output_text === 'string'
        ? raw.output_text
        : (Array.isArray(raw.output) ? raw.output : [])
            .flatMap((item) => (Array.isArray((item as { content?: unknown[] })?.content) ? (item as { content: unknown[] }).content : []))
            .map((item) => ((item as { type?: string })?.type === 'output_text' ? (item as { text?: string }).text : ''))
            .join('');
    try {
      const parsed = JSON.parse(outputText as string) as ScreenshotParseResult;
      if ((!parsed.originalText?.trim() || !parsed.chineseText?.trim()) && !parsed.messages?.some((m) => m.originalText?.trim())) {
        throw new Error('empty text');
      }
      return { ...parsed, confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)) };
    } catch {
      throw new AppError(502, 'VISION_OUTPUT_INVALID', '截图中没有识别出可确认的客户消息，请换一张更清晰的截图');
    }
  }
}
