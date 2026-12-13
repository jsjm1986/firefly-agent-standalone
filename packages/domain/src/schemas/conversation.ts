/**
 * 会话回复 zod schema + JSON schema —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/conversation-schema.js`。
 */
import { z } from 'zod';

export const conversationReplySchema = z.object({
  subject: z.string().max(200).nullable(),
  chineseText: z.string().min(1).max(5_000),
  localizedText: z.string().min(1).max(5_000),
  rationale: z.array(z.string().min(1).max(500)).max(8),
  communicationSummary: z.string().min(1).max(1_500),
  missingInformation: z.array(z.string().min(1).max(500)).max(10),
  recommendedNextAction: z.string().min(1).max(1_000),
  warnings: z.array(z.string().min(1).max(500)).max(8),
  evidenceClaimIds: z.array(z.string().uuid()).max(30).optional(),
});

export type ConversationReply = z.infer<typeof conversationReplySchema>;

type JsonSchema = Record<string, unknown>;

export const conversationReplyJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'subject',
    'chineseText',
    'localizedText',
    'rationale',
    'communicationSummary',
    'missingInformation',
    'recommendedNextAction',
    'warnings',
    'evidenceClaimIds',
  ],
  properties: {
    subject: { type: ['string', 'null'], maxLength: 200 },
    chineseText: { type: 'string', minLength: 1, maxLength: 5000 },
    localizedText: { type: 'string', minLength: 1, maxLength: 5000 },
    rationale: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
    communicationSummary: { type: 'string', minLength: 1, maxLength: 1500 },
    missingInformation: { type: 'array', maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 500 } },
    recommendedNextAction: { type: 'string', minLength: 1, maxLength: 1000 },
    warnings: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
    evidenceClaimIds: { type: 'array', maxItems: 30, items: { type: 'string' } },
  },
};
