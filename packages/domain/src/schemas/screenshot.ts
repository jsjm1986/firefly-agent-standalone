/**
 * 会话截图解析结构 —— 移植自旧系统
 * `系统文件/apps/api/dist/src/model/conversation-screenshot-parser.js` 的 JSON schema。
 * 旧系统仅有手写 JSON schema；此处补齐平行 zod schema 供服务端校验。
 */
import { z } from 'zod';

export const screenshotParseSchema = z.object({
  detectedLanguage: z.string(),
  originalText: z.string(),
  chineseText: z.string(),
  confidence: z.number(),
  warnings: z.array(z.string()),
  messages: z.array(
    z.object({
      direction: z.enum(['INBOUND', 'OUTBOUND', 'UNKNOWN']),
      originalText: z.string(),
      chineseText: z.string(),
      visibleTime: z.string(),
    }),
  ),
});

export type ScreenshotParse = z.infer<typeof screenshotParseSchema>;

/** OpenAI structured-output JSON schema（旧系统原样）。 */
export const screenshotJsonSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    detectedLanguage: { type: 'string' },
    originalText: { type: 'string' },
    chineseText: { type: 'string' },
    confidence: { type: 'number' },
    warnings: { type: 'array', items: { type: 'string' } },
    messages: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          direction: { type: 'string', enum: ['INBOUND', 'OUTBOUND', 'UNKNOWN'] },
          originalText: { type: 'string' },
          chineseText: { type: 'string' },
          visibleTime: { type: 'string' },
        },
        required: ['direction', 'originalText', 'chineseText', 'visibleTime'],
      },
    },
  },
  required: ['detectedLanguage', 'originalText', 'chineseText', 'confidence', 'warnings', 'messages'],
};
