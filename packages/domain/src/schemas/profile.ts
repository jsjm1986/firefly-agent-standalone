/**
 * 企业画像 zod schema + OpenAI structured JSON schema —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/model/profile-schema.js`。
 */
import { buyerRouteSchema } from '@firefly/shared';
import { z } from 'zod';

const strings = z.array(z.string());

const intelligenceItemSchema = z.object({
  category: z.string(),
  statement: z.string(),
  informationType: z.enum(['FACT', 'INFERENCE', 'TO_CONFIRM', 'STALE']),
  confidence: z.number().min(0).max(1),
  sourceIds: strings,
  observedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});

export const enterpriseProfileSchema = z.object({
  companySummary: z.object({ zh: z.string().min(1), en: z.string().min(1) }),
  companyIdentity: z.object({
    businessNature: z.string(),
    developmentStage: z.string(),
    headquarters: z.string(),
    facilities: strings,
    businessScope: strings,
    // 对外贸易英文/外文注册名。 Older profiles lack this field；畸形值不得拖垮整个画像。
    foreignTradeName: z.string().trim().min(2).max(300).optional().catch(undefined),
  }),
  coreProducts: z.array(z.object({ nameZh: z.string(), nameEn: z.string(), specifications: strings, standards: strings })),
  manufacturingCapability: z.object({
    processes: strings,
    equipment: strings,
    capacityStatements: strings,
    qualityControls: strings,
    researchAndDevelopment: strings,
  }),
  certifications: z.array(z.object({ name: z.string(), standard: z.string(), scope: z.string(), status: z.string() })),
  exportCapability: z.object({
    markets: strings,
    experience: strings,
    deliveryModels: strings,
    tradeTerms: strings,
    paymentTerms: strings,
  }),
  commercialProfile: z.object({
    pricingPrinciples: strings,
    leadTimePrinciples: strings,
    minimumOrder: z.string(),
    customization: strings,
    boundaries: strings,
  }),
  projectCases: z.array(z.object({ name: z.string(), market: z.string(), application: z.string(), result: z.string() })),
  competitivePosition: z.object({ strengths: strings, weaknesses: strings, differentiators: strings }),
  productSeries: z
    .array(
      z
        .object({
          family: z.string().trim().min(2).max(200),
          product: z.string().trim().min(2).max(200),
          label: z.string().trim().min(2).max(100),
          sourceId: z.string().trim().min(1),
          excerpt: z.string().trim().min(4).max(600),
        })
        .nullable()
        .catch(null),
    )
    .transform((items) => items.filter((v) => v !== null))
    .optional()
    .catch([]),
  // Older profiles lack this field. A malformed hypothesis must not drop unrelated facts.
  buyerRoutes: z
    .array(buyerRouteSchema.nullable().catch(null))
    .transform((rows) => rows.filter((r) => r !== null))
    .optional()
    .catch([]),
  idealBuyers: z.array(z.object({ segment: z.string(), roles: strings, buyingScenario: z.string() })),
  idealCustomerProfile: z.object({
    industries: strings,
    organizationTypes: strings,
    applicationScenarios: strings,
    decisionRoles: strings,
    purchaseTriggers: strings,
    disqualifiers: strings,
  }),
  overseasReadiness: z.object({ score: z.number().min(0).max(100), strengths: strings, gaps: strings, nextActions: strings }),
  valuePropositions: strings,
  proofAssets: strings,
  communicationBoundaries: strings,
  knowledgeGaps: strings,
  intelligenceItems: z.array(intelligenceItemSchema),
});

export const profileGenerationSchema = z.object({
  profile: enterpriseProfileSchema,
  claims: z.array(
    z.object({
      category: z.string(),
      claimText: z.string(),
      confidence: z.number().min(0).max(1),
      sensitive: z.boolean(),
      evidenceSourceId: z.string().nullable(),
      product: z.string().max(200).nullish(),
      factKey: z.string().max(200).nullish(),
      evidenceExcerpt: z.string().max(600).nullish(),
      expiresOn: z.iso.date().nullish(),
    }),
  ),
});

export type EnterpriseProfile = z.infer<typeof enterpriseProfileSchema>;
export type ProfileGeneration = z.infer<typeof profileGenerationSchema>;

/* ------- OpenAI structured-output JSON Schema（手写契约，与 zod 平行维护） ------- */

type JsonSchema = Record<string, unknown>;

const stringArray: JsonSchema = { type: 'array', items: { type: 'string' } };
const object = (properties: Record<string, unknown>, required: string[]): JsonSchema => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});

const intelligenceItemJson = object(
  {
    category: { type: 'string' },
    statement: { type: 'string' },
    informationType: { type: 'string', enum: ['FACT', 'INFERENCE', 'TO_CONFIRM', 'STALE'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    sourceIds: stringArray,
    observedAt: { type: ['string', 'null'] },
    expiresAt: { type: ['string', 'null'] },
  },
  ['category', 'statement', 'informationType', 'confidence', 'sourceIds', 'observedAt', 'expiresAt'],
);

export const seriesRoutesJson = {
  type: 'object',
  additionalProperties: false,
  properties: {
    buyerRoutes: {
      type: 'array',
      items: object(
        {
          product: { type: 'string' },
          channel: { type: 'string' },
          targets: stringArray,
          cooperation: { type: 'string' },
          roles: stringArray,
          rationale: { type: 'string' },
          verify: { type: 'string' },
          relationship: { type: 'string', enum: ['BUYER', 'PARTNER', 'INFLUENCER'] },
          priority: { type: 'string', enum: ['A', 'B', 'C'] },
        },
        ['product', 'channel', 'targets', 'cooperation', 'roles', 'rationale', 'verify', 'relationship', 'priority'],
      ),
    },
  },
  required: ['buyerRoutes'],
};
export const profileJsonSchema: JsonSchema = object(
  {
    profile: object(
      {
        companySummary: object({ zh: { type: 'string' }, en: { type: 'string' } }, ['zh', 'en']),
        companyIdentity: object(
          {
            businessNature: { type: 'string' },
            developmentStage: { type: 'string' },
            headquarters: { type: 'string' },
            facilities: stringArray,
            businessScope: stringArray,
            foreignTradeName: { type: 'string' },
          },
          ['businessNature', 'developmentStage', 'headquarters', 'facilities', 'businessScope'],
        ),
        coreProducts: {
          type: 'array',
          items: object({ nameZh: { type: 'string' }, nameEn: { type: 'string' }, specifications: stringArray, standards: stringArray }, [
            'nameZh',
            'nameEn',
            'specifications',
            'standards',
          ]),
        },
        manufacturingCapability: object(
          {
            processes: stringArray,
            equipment: stringArray,
            capacityStatements: stringArray,
            qualityControls: stringArray,
            researchAndDevelopment: stringArray,
          },
          ['processes', 'equipment', 'capacityStatements', 'qualityControls', 'researchAndDevelopment'],
        ),
        certifications: {
          type: 'array',
          items: object({ name: { type: 'string' }, standard: { type: 'string' }, scope: { type: 'string' }, status: { type: 'string' } }, [
            'name',
            'standard',
            'scope',
            'status',
          ]),
        },
        exportCapability: object(
          {
            markets: stringArray,
            experience: stringArray,
            deliveryModels: stringArray,
            tradeTerms: stringArray,
            paymentTerms: stringArray,
          },
          ['markets', 'experience', 'deliveryModels', 'tradeTerms', 'paymentTerms'],
        ),
        commercialProfile: object(
          {
            pricingPrinciples: stringArray,
            leadTimePrinciples: stringArray,
            minimumOrder: { type: 'string' },
            customization: stringArray,
            boundaries: stringArray,
          },
          ['pricingPrinciples', 'leadTimePrinciples', 'minimumOrder', 'customization', 'boundaries'],
        ),
        projectCases: {
          type: 'array',
          items: object(
            { name: { type: 'string' }, market: { type: 'string' }, application: { type: 'string' }, result: { type: 'string' } },
            ['name', 'market', 'application', 'result'],
          ),
        },
        competitivePosition: object({ strengths: stringArray, weaknesses: stringArray, differentiators: stringArray }, [
          'strengths',
          'weaknesses',
          'differentiators',
        ]),
        productSeries: {
          type: 'array',
          items: object(
            {
              family: { type: 'string' },
              product: { type: 'string' },
              label: { type: 'string' },
              sourceId: { type: 'string' },
              excerpt: { type: 'string' },
            },
            ['family', 'product', 'label', 'sourceId', 'excerpt'],
          ),
        },
        buyerRoutes: seriesRoutesJson.properties.buyerRoutes,
        idealBuyers: {
          type: 'array',
          items: object({ segment: { type: 'string' }, roles: stringArray, buyingScenario: { type: 'string' } }, [
            'segment',
            'roles',
            'buyingScenario',
          ]),
        },
        idealCustomerProfile: object(
          {
            industries: stringArray,
            organizationTypes: stringArray,
            applicationScenarios: stringArray,
            decisionRoles: stringArray,
            purchaseTriggers: stringArray,
            disqualifiers: stringArray,
          },
          ['industries', 'organizationTypes', 'applicationScenarios', 'decisionRoles', 'purchaseTriggers', 'disqualifiers'],
        ),
        overseasReadiness: object(
          { score: { type: 'number', minimum: 0, maximum: 100 }, strengths: stringArray, gaps: stringArray, nextActions: stringArray },
          ['score', 'strengths', 'gaps', 'nextActions'],
        ),
        valuePropositions: stringArray,
        proofAssets: stringArray,
        communicationBoundaries: stringArray,
        knowledgeGaps: stringArray,
        intelligenceItems: { type: 'array', items: intelligenceItemJson },
      },
      [
        'companySummary',
        'companyIdentity',
        'coreProducts',
        'manufacturingCapability',
        'certifications',
        'exportCapability',
        'commercialProfile',
        'projectCases',
        'competitivePosition',
        'productSeries',
        'buyerRoutes',
        'idealBuyers',
        'idealCustomerProfile',
        'overseasReadiness',
        'valuePropositions',
        'proofAssets',
        'communicationBoundaries',
        'knowledgeGaps',
        'intelligenceItems',
      ],
    ),
    claims: {
      type: 'array',
      items: object(
        {
          category: { type: 'string' },
          claimText: { type: 'string' },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          sensitive: { type: 'boolean' },
          evidenceSourceId: { type: ['string', 'null'] },
          product: { type: ['string', 'null'] },
          factKey: { type: ['string', 'null'] },
          evidenceExcerpt: { type: ['string', 'null'] },
          expiresOn: { type: ['string', 'null'] },
        },
        ['category', 'claimText', 'confidence', 'sensitive', 'evidenceSourceId', 'product', 'factKey', 'evidenceExcerpt', 'expiresOn'],
      ),
    },
  },
  ['profile', 'claims'],
);
