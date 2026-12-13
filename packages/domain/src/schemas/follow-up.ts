/**
 * 跟进分析 zod schema + JSON schema —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/follow-up-schema.js`。
 */
import { z } from 'zod';

export const followUpAnalysisSchema = z.object({
  communicationSummary: z.string().min(1).max(1_500),
  enterpriseSignalSummary: z.string().min(1).max(1_000),
  missingInformation: z.array(z.string().min(1).max(300)).max(10),
  riskAssessment: z.string().min(1).max(1_000),
  recommendedAction: z.string().min(1).max(1_000),
  messageGoal: z.string().min(1).max(500),
  rationale: z.array(z.string().min(1).max(500)).max(8),
});

export type FollowUpAnalysis = z.infer<typeof followUpAnalysisSchema>;

type JsonSchema = Record<string, unknown>;

export const followUpAnalysisJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'communicationSummary',
    'enterpriseSignalSummary',
    'missingInformation',
    'riskAssessment',
    'recommendedAction',
    'messageGoal',
    'rationale',
  ],
  properties: {
    communicationSummary: { type: 'string', minLength: 1, maxLength: 1500 },
    enterpriseSignalSummary: { type: 'string', minLength: 1, maxLength: 1000 },
    missingInformation: { type: 'array', maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 300 } },
    riskAssessment: { type: 'string', minLength: 1, maxLength: 1000 },
    recommendedAction: { type: 'string', minLength: 1, maxLength: 1000 },
    messageGoal: { type: 'string', minLength: 1, maxLength: 500 },
    rationale: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
};
