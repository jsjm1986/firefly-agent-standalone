/** AI 资料内容提取器 —— 逐行语义移植自旧系统 `source/source-content-extractor.js`。中文提示词原文照搬。 */
import { assertModelCallAllowed, emitModelUsage } from '@firefly/shared';
import { extname } from 'node:path';
import { AppError } from '../errors.js';
import {
  providerHttpError,
  providerOutputError,
  providerTransportError,
  shouldTriggerProviderFallback,
} from '../gateways/model-provider-error.js';

const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const mediaExtensions = new Set(['.mp3', '.mp4', '.mpeg', '.mpga', '.m4a', '.wav', '.webm']);
const documentExtensions = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.rtf',
  '.odt',
  '.ppt',
  '.pptx',
  '.xls',
  '.xlsx',
  '.csv',
  '.tsv',
  '.txt',
  '.md',
  '.json',
  '.html',
  '.htm',
  '.xml',
]);

export interface ExtractInput {
  filename: string;
  mimeType: string;
  data: Buffer;
}

export interface ExtractResult {
  text: string;
  parser: string;
  warnings: string[];
}

export interface SourceContentExtractor {
  extract(input: ExtractInput): Promise<ExtractResult>;
}

export class OpenAISourceContentExtractor implements SourceContentExtractor {
  apiKey: string;
  model: string;
  transcriptionModel: string;
  baseUrl: string;
  providerLabel: string;

  constructor(apiKey: string, model: string, transcriptionModel: string, baseUrl: string, providerLabel = 'OpenAI') {
    this.apiKey = apiKey;
    this.model = model;
    this.transcriptionModel = transcriptionModel;
    this.baseUrl = baseUrl;
    this.providerLabel = providerLabel;
  }

  async extract(input: ExtractInput): Promise<ExtractResult> {
    const extension = extname(input.filename).toLowerCase();
    const mimeType = (input.mimeType.toLowerCase().split(';')[0] ?? '').trim();
    if (imageExtensions.has(extension) || mimeType.startsWith('image/')) return this.extractImage(input);
    if (mediaExtensions.has(extension) || mimeType.startsWith('audio/') || mimeType.startsWith('video/')) {
      return this.transcribeMedia(input);
    }
    if (documentExtensions.has(extension) || mimeType === 'application/pdf') return this.extractDocument(input);
    throw new AppError(
      415,
      'UNSUPPORTED_SOURCE_TYPE',
      '该文件类型暂时无法可靠解析。支持常见文档、表格、演示文稿、图片，以及 MP3、MP4、M4A、WAV、WEBM 音视频文件',
    );
  }

  async extractDocument(input: ExtractInput): Promise<ExtractResult> {
    const isPdf = extname(input.filename).toLowerCase() === '.pdf' || input.mimeType === 'application/pdf';
    const content = [
      {
        type: 'input_file',
        filename: input.filename,
        file_data: `data:${input.mimeType || 'application/octet-stream'};base64,${input.data.toString('base64')}`,
        ...(isPdf ? { detail: 'high' } : {}),
      },
      {
        type: 'input_text',
        text: [
          '请忠实提取这份企业资料中的可见文字、表格字段、图片内文字和明确表达的信息。',
          '保留标题、章节、型号、规格、标准、认证编号、日期、数量、价格边界和项目名称等上下文。',
          '不要补写、推断或总结资料中不存在的内容；看不清的内容标记为【无法辨认】。',
          '输出适合进入企业证据库的纯文本，使用中文章节标签组织；原文为外语时保留关键原文。',
        ].join('\n'),
      },
    ];
    const text = await this.responses(content, isPdf ? 'PDF视觉解析' : '文档解析');
    const tag = this.providerLabel.toLowerCase();
    return normalizeRemoteText(text, isPdf ? `${tag}-pdf-vision` : `${tag}-document`, [
      isPdf
        ? `本文件由 ${this.providerLabel} 同时读取 PDF 文字层与页面图像；生成的事实仍需人工复核`
        : `本文件由 ${this.providerLabel} 文档解析；生成的事实仍需人工复核`,
    ]);
  }

  async extractImage(input: ExtractInput): Promise<ExtractResult> {
    const supportedMime = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    if (!supportedMime.includes(input.mimeType)) {
      throw new AppError(415, 'UNSUPPORTED_IMAGE_TYPE', '图片支持 PNG、JPG、JPEG、WEBP 和非动态 GIF');
    }
    const content = [
      {
        type: 'input_image',
        image_url: `data:${input.mimeType};base64,${input.data.toString('base64')}`,
        detail: 'high',
      },
      {
        type: 'input_text',
        text: [
          '这是企业知识库原始图片。请忠实转录全部可见文字，并描述能够直接观察到的产品、铭牌、证书、设备、工艺、包装或项目场景。',
          '严格区分“图片可见内容”和“不确定内容”，不要推断企业能力、认证有效性、产能或项目结果。',
          '输出纯文本；无法辨认处标记【无法辨认】。',
        ].join('\n'),
      },
    ];
    const text = await this.responses(content, '图片识别');
    const tag = this.providerLabel.toLowerCase();
    return normalizeRemoteText(text, `${tag}-image-vision`, [`图片由 ${this.providerLabel} 视觉识别；关键参数、证书与场景仍需人工复核`]);
  }

  async transcribeMedia(input: ExtractInput): Promise<ExtractResult> {
    if (input.data.length > 25 * 1024 * 1024) {
      throw new AppError(413, 'MEDIA_TOO_LARGE', '音视频文件不能超过 25MB；请压缩或分段后再导入');
    }
    const extension = extname(input.filename).toLowerCase();
    if (!mediaExtensions.has(extension)) {
      throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '音视频支持 MP3、MP4、MPEG、MPGA、M4A、WAV 和 WEBM');
    }
    const form = new FormData();
    form.append('model', this.transcriptionModel);
    // verbose_json 携带 duration——按时长计量的事实源（json 格式无时长字段）。
    form.append('response_format', 'verbose_json');
    form.append('prompt', '这是工业B2B企业资料。请准确保留企业名、产品型号、技术规格、标准、认证、国家、项目、日期和商务术语。');
    form.append('file', new Blob([new Uint8Array(input.data)], { type: input.mimeType }), input.filename);
    // BE-12：调用前余额闸。
    await assertModelCallAllowed();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl.replace(/\/$/, '')}/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      throw providerTransportError(this.providerLabel, '音视频转写', error);
    }
    if (!response.ok) {
      throw providerHttpError({
        provider: this.providerLabel,
        operation: '音视频转写',
        status: response.status,
        responseBody: await response.text(),
      });
    }
    const payload = (await response.json()) as { text?: unknown; duration?: unknown };
    if (typeof payload.text !== 'string') throw providerOutputError(this.providerLabel, '音视频转写', '未返回文本');
    // BE-12 时长计量（拍板：按时长计量）：duration 为供应商返回的真实秒数——
    // 缺失时如实零值不编造，事件仍以 tokens=0 落库保留调用事实。
    const durationSeconds = typeof payload.duration === 'number' && Number.isFinite(payload.duration) ? payload.duration : 0;
    await emitModelUsage({
      provider: this.providerLabel,
      model: this.transcriptionModel,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      durationSeconds,
    });
    const tag = this.providerLabel.toLowerCase();
    const warning =
      input.mimeType.startsWith('video/') || ['.mp4', '.mpeg', '.webm'].includes(extension)
        ? '视频当前提取语音内容；画面中的关键产品、铭牌或工艺信息请同时上传截图，避免遗漏视觉证据'
        : `音频已由 ${this.providerLabel} 转写；专有名词、型号和数字仍需人工复核`;
    return normalizeRemoteText(payload.text, `${tag}-media-transcription`, [warning]);
  }

  async responses(content: unknown[], operation: string): Promise<string> {
    // BE-12：调用前余额闸。
    await assertModelCallAllowed();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl.replace(/\/$/, '')}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          store: false,
          input: [{ role: 'user', content }],
        }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      throw providerTransportError(this.providerLabel, operation, error);
    }
    if (!response.ok) {
      throw providerHttpError({ provider: this.providerLabel, operation, status: response.status, responseBody: await response.text() });
    }
    const payload = (await response.json()) as {
      output_text?: string;
      output?: unknown;
      usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
    };
    // BE-12：真实 usage 上报。
    await emitModelUsage({
      provider: this.providerLabel,
      model: this.model,
      promptTokens: payload.usage?.input_tokens ?? 0,
      completionTokens: payload.usage?.output_tokens ?? 0,
      totalTokens: payload.usage?.total_tokens ?? (payload.usage?.input_tokens ?? 0) + (payload.usage?.output_tokens ?? 0),
    });
    const text = extractOutputText(payload);
    if (!text) throw providerOutputError(this.providerLabel, operation, '未返回可用文字');
    return text;
  }
}

/** 资料视觉解析容灾包装：OpenAI 额度耗尽或基础设施故障（BE-10 扩面）时自动切换至 DeepSeek 视觉模型（音视频转写除外——DeepSeek 无转写能力，不虚假降级）。 */
export class FallbackSourceContentExtractor implements SourceContentExtractor {
  private fallbackUntilMs = 0;

  constructor(
    private readonly primary: SourceContentExtractor,
    private readonly fallback: SourceContentExtractor,
    private readonly options: {
      cooldownMs?: number;
      now?: () => number;
      onFallback?: (info: { filename: string; reason: string; failureKind?: string }) => void;
    } = {},
  ) {}

  /** 与主对话/结构化模型网关共享冷却窗口：一旦任一通道检测到 OpenAI 额度耗尽，资料视觉解析同步直接切 DeepSeek。 */
  markQuotaExhausted(untilMs?: number): void {
    const now = this.options.now ?? (() => Date.now());
    const cooldownMs = this.options.cooldownMs ?? 10 * 60_000;
    const target = untilMs && Number.isFinite(untilMs) ? untilMs : now() + cooldownMs;
    if (target > this.fallbackUntilMs) this.fallbackUntilMs = target;
  }

  async extract(input: ExtractInput): Promise<ExtractResult> {
    const extension = extname(input.filename).toLowerCase();
    const mimeType = (input.mimeType.toLowerCase().split(';')[0] ?? '').trim();
    const isMedia = mediaExtensions.has(extension) || mimeType.startsWith('audio/') || mimeType.startsWith('video/');
    const now = this.options.now ?? (() => Date.now());
    const cooldownMs = this.options.cooldownMs ?? 10 * 60_000;

    if (!isMedia && this.fallbackUntilMs > now()) {
      return this.fallback.extract(input);
    }
    try {
      const res = await this.primary.extract(input);
      if (!isMedia) this.fallbackUntilMs = 0;
      return res;
    } catch (error) {
      if (isMedia || !shouldTriggerProviderFallback(error)) throw error;
      this.fallbackUntilMs = now() + cooldownMs;
      this.options.onFallback?.({
        filename: input.filename,
        reason: error instanceof Error ? error.message : String(error),
        failureKind:
          typeof (error as { failureKind?: unknown }).failureKind === 'string' ? (error as { failureKind: string }).failureKind : '',
      });
      return this.fallback.extract(input);
    }
  }
}

export class DisabledSourceContentExtractor implements SourceContentExtractor {
  async extract(input: ExtractInput): Promise<ExtractResult> {
    throw new AppError(
      503,
      'SOURCE_AI_EXTRACTION_UNAVAILABLE',
      `${input.filename} 需要 OpenAI 进行视觉识别或转写，但当前服务没有启用 OpenAI 资料解析`,
    );
  }
}

function normalizeRemoteText(text: string, parser: string, warnings: string[]): ExtractResult {
  const normalized = text
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (normalized.length < 20) {
    throw new AppError(422, 'SOURCE_CONTENT_NOT_FOUND', 'AI未能从该资料中识别出足够内容，请检查文件是否清晰、是否包含语音或可读页面');
  }
  const limit = 500_000;
  if (normalized.length > limit) {
    return { text: normalized.slice(0, limit), parser, warnings: [...warnings, `提取文本超过 ${limit} 字符，已截断并保留原文件`] };
  }
  return { text: normalized, parser, warnings };
}

function extractOutputText(payload: { output_text?: string; output?: unknown }): string {
  if (typeof payload.output_text === 'string') return payload.output_text;
  const output = Array.isArray(payload.output) ? payload.output : [];
  const values: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    const content = Array.isArray((item as { content?: unknown[] }).content) ? (item as { content: unknown[] }).content : [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const text = (part as { text?: unknown }).text;
      if (typeof text === 'string') values.push(text);
    }
  }
  return values.join('\n').trim();
}
