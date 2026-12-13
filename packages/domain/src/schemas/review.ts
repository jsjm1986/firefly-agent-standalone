/**
 * 闭环复盘 zod schema + JSON schema —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/review-schema.js`。
 */
import { z } from 'zod';

export const reviewAnalysisSchema = z.object({
  executiveConclusion: z.string().min(1).max(2000),
  stageAnalysis: z.array(z.object({ stage: z.string().min(1).max(100), explanation: z.string().min(1).max(800) })).max(12),
  actions: z
    .array(
      z.object({
        area: z.enum(['MARKET', 'ACQUISITION', 'OUTREACH', 'FOLLOW_UP', 'OPPORTUNITY']),
        title: z.string().min(1).max(200),
        detail: z.string().min(1).max(1000),
        expectedEffect: z.string().min(1).max(500),
      }),
    )
    .min(1)
    .max(8),
  limitations: z.array(z.string().min(1).max(500)).max(12),
});

export type ReviewAnalysis = z.infer<typeof reviewAnalysisSchema>;

type JsonSchema = Record<string, unknown>;

export const reviewAnalysisJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['executiveConclusion', 'stageAnalysis', 'actions', 'limitations'],
  properties: {
    executiveConclusion: { type: 'string', minLength: 1, maxLength: 2000 },
    stageAnalysis: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['stage', 'explanation'],
        properties: {
          stage: { type: 'string', minLength: 1, maxLength: 100 },
          explanation: { type: 'string', minLength: 1, maxLength: 800 },
        },
      },
    },
    actions: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['area', 'title', 'detail', 'expectedEffect'],
        properties: {
          area: { type: 'string', enum: ['MARKET', 'ACQUISITION', 'OUTREACH', 'FOLLOW_UP', 'OPPORTUNITY'] },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          detail: { type: 'string', minLength: 1, maxLength: 1000 },
          expectedEffect: { type: 'string', minLength: 1, maxLength: 500 },
        },
      },
    },
    limitations: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
};
