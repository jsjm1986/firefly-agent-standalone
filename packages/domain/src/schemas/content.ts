/**
 * 内容生成 zod schema + JSON schema —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/content-schema.js`。
 */
import { z } from 'zod';

const scene = z.object({
  order: z.number().int().min(1).max(12),
  durationSeconds: z.number().int().min(1).max(20),
  visual: z.string().min(1).max(500),
  onScreenText: z.string().min(1).max(220),
  voiceover: z.string().min(1).max(700),
});

export const contentGenerationSchema = z.object({
  chineseTitle: z.string().min(1).max(180),
  chineseBody: z.string().min(1).max(8000),
  localizedTitle: z.string().min(1).max(240),
  localizedBody: z.string().min(1).max(10000),
  visualBrief: z.string().min(1).max(1500),
  storyboard: z.array(scene).max(12),
  callToAction: z.string().min(1).max(500),
  evidenceClaimIds: z.array(z.uuid()).max(30),
  warnings: z.array(z.string().min(1).max(500)).max(12),
});

export type ContentGeneration = z.infer<typeof contentGenerationSchema>;

type JsonSchema = Record<string, unknown>;

export const contentGenerationJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'chineseTitle',
    'chineseBody',
    'localizedTitle',
    'localizedBody',
    'visualBrief',
    'storyboard',
    'callToAction',
    'evidenceClaimIds',
    'warnings',
  ],
  properties: {
    chineseTitle: { type: 'string', minLength: 1, maxLength: 180 },
    chineseBody: { type: 'string', minLength: 1, maxLength: 8000 },
    localizedTitle: { type: 'string', minLength: 1, maxLength: 240 },
    localizedBody: { type: 'string', minLength: 1, maxLength: 10000 },
    visualBrief: { type: 'string', minLength: 1, maxLength: 1500 },
    storyboard: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['order', 'durationSeconds', 'visual', 'onScreenText', 'voiceover'],
        properties: {
          order: { type: 'integer', minimum: 1, maximum: 12 },
          durationSeconds: { type: 'integer', minimum: 1, maximum: 20 },
          visual: { type: 'string', minLength: 1, maxLength: 500 },
          onScreenText: { type: 'string', minLength: 1, maxLength: 220 },
          voiceover: { type: 'string', minLength: 1, maxLength: 700 },
        },
      },
    },
    callToAction: { type: 'string', minLength: 1, maxLength: 500 },
    evidenceClaimIds: { type: 'array', maxItems: 30, items: { type: 'string', format: 'uuid' } },
    warnings: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
};
