/**
 * 市场研究与客户发现 zod schema + JSON schema —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/market-schema.js`。
 */
import { z } from 'zod';

const sourceTier = z.enum(['PRIMARY', 'AUTHORITATIVE', 'SECONDARY']);

export const evidenceSchema = z.object({
  sourceName: z.string().nullish(),
  sourceRole: z.string().nullish(),
  evidenceType: z.string().min(1),
  claim: z.string().min(1),
  sourceUrl: z.url(),
  sourceTitle: z.string().min(1),
  publishedAt: z.string().nullable(),
  sourceTier,
  confidence: z.number().min(0).max(1),
  countryCode: z.string().length(2).nullish(),
  sourceExcerpt: z.string().max(700).nullish(),
});

export const marketGenerationSchema = z.object({
  analysis: z.object({
    executiveSummary: z.string().min(1),
    priorityCountries: z.array(
      z.object({
        countryCode: z.string().length(2),
        countryNameZh: z.string().min(1),
        score: z.number().min(0).max(100),
        rationale: z.string().min(1),
        demandSignals: z.array(z.string()),
        entryRequirements: z.array(z.string()),
        risks: z.array(z.string()),
      }),
    ),
    buyerSegments: z.array(z.object({ segment: z.string(), roles: z.array(z.string()), buyingScenarios: z.array(z.string()) })),
    acquisitionPlan: z.array(
      z.object({ market: z.string(), targetCount: z.number().int().min(1), channels: z.array(z.string()), firstAction: z.string() }),
    ),
    limitations: z.array(z.string()),
  }),
  evidence: z.array(evidenceSchema),
});

const nullableUrl = z.url().nullable();

const leadIntelligenceItemSchema = z.object({
  category: z.string(),
  statement: z.string(),
  informationType: z.enum(['FACT', 'INFERENCE', 'TO_CONFIRM', 'STALE']),
  confidence: z.number().min(0).max(1),
  sourceUrls: z.array(z.url()),
  observedAt: z.string().nullable(),
});

const leadProfileSchema = z.object({
  businessSummary: z.string(),
  legalIdentity: z.object({ registeredName: z.string(), groupRelationship: z.string(), scaleSignals: z.array(z.string()) }),
  supplyChainRole: z.string(),
  productsAndServices: z.array(z.string()),
  operatingMarkets: z.array(z.string()),
  fitAnalysis: z.object({
    matchedProducts: z.array(z.string()),
    applicationScenarios: z.array(z.string()),
    valueHypotheses: z.array(z.string()),
    gaps: z.array(z.string()),
  }),
  projectAndPurchaseSignals: z.array(
    z.object({ signal: z.string(), signalType: z.string(), observedAt: z.string().nullable(), sourceUrl: z.url() }),
  ),
  procurementRequirements: z.array(z.string()),
  currentSuppliersAndBrands: z.array(z.string()),
  decisionChain: z.array(
    z.object({ name: z.string().nullable(), role: z.string(), influence: z.string(), verified: z.boolean(), sourceUrl: nullableUrl }),
  ),
  contactStrategy: z.object({
    priorityRoles: z.array(z.string()),
    channelOrder: z.array(z.string()),
    openingAngles: z.array(z.string()),
    cautions: z.array(z.string()),
  }),
  risks: z.array(z.string()),
  nextIntelligenceTasks: z.array(z.string()),
  intelligenceItems: z.array(leadIntelligenceItemSchema),
});

export const discoveryGenerationSchema = z.object({
  leads: z.array(
    z.object({
      legalName: z.string().min(1),
      domain: z.string().nullable(),
      countryCode: z.string().length(2),
      buyerType: z.string().min(1),
      fitScore: z.number().min(0).max(100),
      intentScore: z.number().min(0).max(100),
      reachabilityScore: z.number().min(0).max(100),
      profile: leadProfileSchema,
      evidence: z.array(evidenceSchema),
      contacts: z.array(
        z.object({
          fullName: z.string(),
          jobTitle: z.string(),
          email: z.email().nullable(),
          linkedinUrl: nullableUrl,
          facebookUrl: nullableUrl,
          whatsapp: z.string().nullable(),
          verificationStatus: z.enum(['UNVERIFIED', 'PUBLIC_SOURCE', 'VERIFIED']),
          sourceUrl: z.url().nullish(),
          sourceExcerpt: z.string().max(700).nullish(),
        }),
      ),
    }),
  ),
});

export type Evidence = z.infer<typeof evidenceSchema>;
export type MarketGeneration = z.infer<typeof marketGenerationSchema>;
export type DiscoveryGeneration = z.infer<typeof discoveryGenerationSchema>;
export type LeadProfile = z.infer<typeof leadProfileSchema>;

/* ------- OpenAI structured-output JSON Schema ------- */

type JsonSchema = Record<string, unknown>;

const evidenceJson: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sourceName: { type: ['string', 'null'] },
    sourceRole: { type: ['string', 'null'] },
    evidenceType: { type: 'string' },
    claim: { type: 'string' },
    sourceUrl: { type: 'string' },
    sourceTitle: { type: 'string' },
    publishedAt: { type: ['string', 'null'] },
    sourceTier: { type: 'string', enum: ['PRIMARY', 'AUTHORITATIVE', 'SECONDARY'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    countryCode: { type: ['string', 'null'] },
    sourceExcerpt: { type: ['string', 'null'], maxLength: 700 },
  },
  required: [
    'sourceName',
    'sourceRole',
    'evidenceType',
    'claim',
    'sourceUrl',
    'sourceTitle',
    'publishedAt',
    'sourceTier',
    'confidence',
    'countryCode',
    'sourceExcerpt',
  ],
};

export const marketJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    analysis: {
      type: 'object',
      additionalProperties: false,
      properties: {
        executiveSummary: { type: 'string' },
        priorityCountries: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              countryCode: { type: 'string' },
              countryNameZh: { type: 'string' },
              score: { type: 'number' },
              rationale: { type: 'string' },
              demandSignals: { type: 'array', items: { type: 'string' } },
              entryRequirements: { type: 'array', items: { type: 'string' } },
              risks: { type: 'array', items: { type: 'string' } },
            },
            required: ['countryCode', 'countryNameZh', 'score', 'rationale', 'demandSignals', 'entryRequirements', 'risks'],
          },
        },
        buyerSegments: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              segment: { type: 'string' },
              roles: { type: 'array', items: { type: 'string' } },
              buyingScenarios: { type: 'array', items: { type: 'string' } },
            },
            required: ['segment', 'roles', 'buyingScenarios'],
          },
        },
        acquisitionPlan: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              market: { type: 'string' },
              targetCount: { type: 'integer', minimum: 1 },
              channels: { type: 'array', items: { type: 'string' } },
              firstAction: { type: 'string' },
            },
            required: ['market', 'targetCount', 'channels', 'firstAction'],
          },
        },
        limitations: { type: 'array', items: { type: 'string' } },
      },
      required: ['executiveSummary', 'priorityCountries', 'buyerSegments', 'acquisitionPlan', 'limitations'],
    },
    evidence: { type: 'array', items: evidenceJson },
  },
  required: ['analysis', 'evidence'],
};

export const discoveryJsonSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    leads: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          legalName: { type: 'string' },
          domain: { type: ['string', 'null'] },
          countryCode: { type: 'string' },
          buyerType: { type: 'string' },
          fitScore: { type: 'number' },
          intentScore: { type: 'number' },
          reachabilityScore: { type: 'number' },
          profile: {
            type: 'object',
            additionalProperties: false,
            properties: {
              businessSummary: { type: 'string' },
              legalIdentity: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  registeredName: { type: 'string' },
                  groupRelationship: { type: 'string' },
                  scaleSignals: { type: 'array', items: { type: 'string' } },
                },
                required: ['registeredName', 'groupRelationship', 'scaleSignals'],
              },
              supplyChainRole: { type: 'string' },
              productsAndServices: { type: 'array', items: { type: 'string' } },
              operatingMarkets: { type: 'array', items: { type: 'string' } },
              fitAnalysis: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  matchedProducts: { type: 'array', items: { type: 'string' } },
                  applicationScenarios: { type: 'array', items: { type: 'string' } },
                  valueHypotheses: { type: 'array', items: { type: 'string' } },
                  gaps: { type: 'array', items: { type: 'string' } },
                },
                required: ['matchedProducts', 'applicationScenarios', 'valueHypotheses', 'gaps'],
              },
              projectAndPurchaseSignals: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    signal: { type: 'string' },
                    signalType: { type: 'string' },
                    observedAt: { type: ['string', 'null'] },
                    sourceUrl: { type: 'string' },
                  },
                  required: ['signal', 'signalType', 'observedAt', 'sourceUrl'],
                },
              },
              procurementRequirements: { type: 'array', items: { type: 'string' } },
              currentSuppliersAndBrands: { type: 'array', items: { type: 'string' } },
              decisionChain: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: ['string', 'null'] },
                    role: { type: 'string' },
                    influence: { type: 'string' },
                    verified: { type: 'boolean' },
                    sourceUrl: { type: ['string', 'null'] },
                  },
                  required: ['name', 'role', 'influence', 'verified', 'sourceUrl'],
                },
              },
              contactStrategy: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  priorityRoles: { type: 'array', items: { type: 'string' } },
                  channelOrder: { type: 'array', items: { type: 'string' } },
                  openingAngles: { type: 'array', items: { type: 'string' } },
                  cautions: { type: 'array', items: { type: 'string' } },
                },
                required: ['priorityRoles', 'channelOrder', 'openingAngles', 'cautions'],
              },
              risks: { type: 'array', items: { type: 'string' } },
              nextIntelligenceTasks: { type: 'array', items: { type: 'string' } },
              intelligenceItems: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    category: { type: 'string' },
                    statement: { type: 'string' },
                    informationType: { type: 'string', enum: ['FACT', 'INFERENCE', 'TO_CONFIRM', 'STALE'] },
                    confidence: { type: 'number', minimum: 0, maximum: 1 },
                    sourceUrls: { type: 'array', items: { type: 'string' } },
                    observedAt: { type: ['string', 'null'] },
                  },
                  required: ['category', 'statement', 'informationType', 'confidence', 'sourceUrls', 'observedAt'],
                },
              },
            },
            required: [
              'businessSummary',
              'legalIdentity',
              'supplyChainRole',
              'productsAndServices',
              'operatingMarkets',
              'fitAnalysis',
              'projectAndPurchaseSignals',
              'procurementRequirements',
              'currentSuppliersAndBrands',
              'decisionChain',
              'contactStrategy',
              'risks',
              'nextIntelligenceTasks',
              'intelligenceItems',
            ],
          },
          evidence: { type: 'array', items: evidenceJson },
          contacts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                fullName: { type: 'string' },
                jobTitle: { type: 'string' },
                email: { type: ['string', 'null'] },
                linkedinUrl: { type: ['string', 'null'] },
                facebookUrl: { type: ['string', 'null'] },
                whatsapp: { type: ['string', 'null'] },
                verificationStatus: { type: 'string', enum: ['UNVERIFIED', 'PUBLIC_SOURCE', 'VERIFIED'] },
                sourceUrl: { type: ['string', 'null'] },
                sourceExcerpt: { type: ['string', 'null'], maxLength: 700 },
              },
              required: [
                'fullName',
                'jobTitle',
                'email',
                'linkedinUrl',
                'facebookUrl',
                'whatsapp',
                'verificationStatus',
                'sourceUrl',
                'sourceExcerpt',
              ],
            },
          },
        },
        required: [
          'legalName',
          'domain',
          'countryCode',
          'buyerType',
          'fitScore',
          'intentScore',
          'reachabilityScore',
          'profile',
          'evidence',
          'contacts',
        ],
      },
    },
  },
  required: ['leads'],
};
