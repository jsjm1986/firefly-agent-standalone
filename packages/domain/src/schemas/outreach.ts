/**
 * 触达草稿 zod schema + JSON schema —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/outreach-schema.js`。
 */
import { z } from 'zod';

export const outreachGenerationSchema = z.object({
  subject: z.string().max(200).nullable(),
  chineseText: z.string().min(1).max(5_000),
  localizedText: z.string().min(1).max(5_000),
  evidenceClaimIds: z.array(z.string().min(1)).max(32).optional(),
  rationale: z.array(z.string().min(1).max(500)).max(8),
  warnings: z.array(z.string().min(1).max(500)).max(8),
});

export const outreachLocalizationSchema = z.object({
  subject: z.string().max(200).nullable(),
  localizedText: z.string().min(1).max(5_000),
  warnings: z.array(z.string().min(1).max(500)).max(8),
});

export type OutreachGeneration = z.infer<typeof outreachGenerationSchema>;
export type OutreachLocalization = z.infer<typeof outreachLocalizationSchema>;

type JsonSchema = Record<string, unknown>;

export const outreachGenerationJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['subject', 'chineseText', 'localizedText', 'rationale', 'warnings', 'evidenceClaimIds'],
  properties: {
    subject: { type: ['string', 'null'], maxLength: 200 },
    chineseText: { type: 'string', minLength: 1, maxLength: 5000 },
    localizedText: { type: 'string', minLength: 1, maxLength: 5000 },
    evidenceClaimIds: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1 } },
    rationale: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
    warnings: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
};

export const outreachLocalizationJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['subject', 'localizedText', 'warnings'],
  properties: {
    subject: { type: ['string', 'null'], maxLength: 200 },
    localizedText: { type: 'string', minLength: 1, maxLength: 5000 },
    warnings: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
};
