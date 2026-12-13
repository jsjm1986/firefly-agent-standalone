/**
 * 商机评估 zod schema + JSON schema —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/opportunity-schema.js`。
 */
import { z } from 'zod';

export const opportunityAssessmentSchema = z.object({
  eligible: z.boolean(),
  demandEvidence: z.string().min(1).max(1_000),
  willingnessEvidence: z.string().min(1).max(1_000),
  suggestedTitle: z.string().min(1).max(200),
  demandSummary: z.string().min(1).max(1_500),
  customerNextStep: z.string().min(1).max(800),
  sellerNextStep: z.string().min(1).max(800),
  quantityOrTimelineConfirmed: z.boolean(),
  technicalFitVerified: z.boolean(),
  decisionChain: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        role: z.string().min(1).max(200),
        influence: z.string().min(1).max(200),
        verified: z.boolean(),
      }),
    )
    .max(12),
  missingConditions: z.array(z.string().min(1).max(300)).max(12),
  riskSummary: z.string().min(1).max(1_000),
  suggestedTasks: z
    .array(
      z.object({
        type: z.enum(['DECISION_CHAIN_ENRICH', 'TECHNICAL_REVIEW', 'COMMERCIAL_REVIEW', 'DOCUMENT_PREP', 'MEETING_PREP']),
        title: z.string().min(1).max(300),
      }),
    )
    .max(8),
});

export type OpportunityAssessment = z.infer<typeof opportunityAssessmentSchema>;

type JsonSchema = Record<string, unknown>;

export const opportunityAssessmentJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'eligible',
    'demandEvidence',
    'willingnessEvidence',
    'suggestedTitle',
    'demandSummary',
    'customerNextStep',
    'sellerNextStep',
    'quantityOrTimelineConfirmed',
    'technicalFitVerified',
    'decisionChain',
    'missingConditions',
    'riskSummary',
    'suggestedTasks',
  ],
  properties: {
    eligible: { type: 'boolean' },
    demandEvidence: { type: 'string', minLength: 1, maxLength: 1000 },
    willingnessEvidence: { type: 'string', minLength: 1, maxLength: 1000 },
    suggestedTitle: { type: 'string', minLength: 1, maxLength: 200 },
    demandSummary: { type: 'string', minLength: 1, maxLength: 1500 },
    customerNextStep: { type: 'string', minLength: 1, maxLength: 800 },
    sellerNextStep: { type: 'string', minLength: 1, maxLength: 800 },
    quantityOrTimelineConfirmed: { type: 'boolean' },
    technicalFitVerified: { type: 'boolean' },
    decisionChain: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'role', 'influence', 'verified'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 200 },
          role: { type: 'string', minLength: 1, maxLength: 200 },
          influence: { type: 'string', minLength: 1, maxLength: 200 },
          verified: { type: 'boolean' },
        },
      },
    },
    missingConditions: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 300 } },
    riskSummary: { type: 'string', minLength: 1, maxLength: 1000 },
    suggestedTasks: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'title'],
        properties: {
          type: {
            type: 'string',
            enum: ['DECISION_CHAIN_ENRICH', 'TECHNICAL_REVIEW', 'COMMERCIAL_REVIEW', 'DOCUMENT_PREP', 'MEETING_PREP'],
          },
          title: { type: 'string', minLength: 1, maxLength: 300 },
        },
      },
    },
  },
};
