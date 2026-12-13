/**
 * 给 AI 消费的跨行业产品作业说明书（AI-Ready Product Spec）共享协议：
 * - 第一层（固定 AI 行动骨架）：形态定位 / 检索与防偏词包 / 买方 ICP 与剔除规则 / 商业交付边界 / 核准背书与禁说红线；
 * - 第二层（行业动态规格槽）：零硬编码字段，按企业真实资料动态长出参数组、指标、AI 用途与原文来源。
 */
import { z } from 'zod';

export const PRODUCT_OFFERING_MODES = [
  'STANDARD_GOODS',
  'CUSTOM_OEM',
  'ENGINEERING_PROJECT',
  'CONSUMER_GOODS',
  'SOFTWARE_SERVICE',
] as const;

export type ProductOfferingMode = (typeof PRODUCT_OFFERING_MODES)[number];

export const PRODUCT_OFFERING_MODE_LABELS: Record<ProductOfferingMode, string> = {
  STANDARD_GOODS: '标准工业品 / 设备',
  CUSTOM_OEM: '定制加工 / OEM·ODM',
  ENGINEERING_PROJECT: '工程成套 / 系统集成',
  CONSUMER_GOODS: '消费品 / 品牌成品',
  SOFTWARE_SERVICE: '软件 / 专业服务',
};

export const AI_SPEC_USAGES = ['MARKET_SEARCH', 'BUYER_MATCH', 'TECH_REPLY', 'QUOTATION', 'INTERNAL_ONLY'] as const;

export type AiSpecUsage = (typeof AI_SPEC_USAGES)[number];

export const AI_SPEC_USAGE_LABELS: Record<AiSpecUsage, string> = {
  MARKET_SEARCH: '搜市场',
  BUYER_MATCH: '筛买家',
  TECH_REPLY: '回技术询盘',
  QUOTATION: '报价试算',
  INTERNAL_ONLY: '仅内部参考',
};

export const productDynamicSpecSchema = z.object({
  id: z.string().min(1),
  group: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(240),
  aiUsage: z.array(z.enum(AI_SPEC_USAGES)).min(1).max(5).default(['TECH_REPLY']),
  verifiable: z.boolean().default(true),
  sourceTitle: z.string().trim().max(120).optional(),
  locked: z.boolean().optional(),
});

export type ProductDynamicSpec = z.infer<typeof productDynamicSpecSchema>;

export const productVerifiedProofSchema = z.object({
  label: z.string().trim().min(1).max(80),
  detail: z.string().trim().min(1).max(240),
  sourceTitle: z.string().trim().max(120).optional(),
});

export const productAiSpecPatchSchema = z.object({
  productName: z.string().trim().min(1).max(160),
  offeringMode: z.enum(PRODUCT_OFFERING_MODES).optional(),
  industryLabel: z.string().trim().max(80).optional(),
  aiDefinition: z.string().trim().max(400).optional(),
  searchPack: z
    .object({
      englishNames: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
      localAliases: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
      hsCodes: z.array(z.string().trim().min(1).max(20)).max(8).optional(),
      cpvCodes: z.array(z.string().trim().min(1).max(20)).max(8).optional(),
      positiveKeywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
      negativeKeywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    })
    .optional(),
  buyerIcp: z
    .object({
      applications: z.array(z.string().trim().min(1).max(180)).max(12).optional(),
      targetBuyerRoles: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
      buyingSignals: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
      disqualifiers: z.array(z.string().trim().min(1).max(140)).max(12).optional(),
    })
    .optional(),
  commercialBoundary: z
    .object({
      pricingModel: z.string().trim().max(160).optional(),
      floorPriceSummary: z.string().trim().max(160).optional(),
      moqSummary: z.string().trim().max(120).optional(),
      leadTimeSummary: z.string().trim().max(120).optional(),
      deliveryOrPackaging: z.string().trim().max(200).optional(),
    })
    .optional(),
  proofAndRedlines: z
    .object({
      verifiedProofs: z.array(productVerifiedProofSchema).max(16).optional(),
      redlines: z.array(z.string().trim().min(1).max(180)).max(16).optional(),
    })
    .optional(),
  dynamicSpecs: z.array(productDynamicSpecSchema).max(40).optional(),
  unlockFields: z.array(z.string().trim().min(1)).max(20).optional(),
});

export type ProductAiSpecPatch = z.infer<typeof productAiSpecPatchSchema>;

export type ProductAiSpec = {
  productKey: string;
  productName: string;
  offeringMode: ProductOfferingMode;
  industryLabel: string;
  aiDefinition: string;
  searchPack: {
    englishNames: string[];
    localAliases: string[];
    hsCodes: string[];
    cpvCodes: string[];
    positiveKeywords: string[];
    negativeKeywords: string[];
  };
  buyerIcp: {
    applications: string[];
    targetBuyerRoles: string[];
    buyingSignals: string[];
    disqualifiers: string[];
  };
  commercialBoundary: {
    pricingModel: string;
    floorPriceSummary: string;
    moqSummary: string;
    leadTimeSummary: string;
    deliveryOrPackaging: string;
  };
  proofAndRedlines: {
    verifiedProofs: Array<{ label: string; detail: string; sourceTitle?: string }>;
    redlines: string[];
  };
  dynamicSpecs: ProductDynamicSpec[];
  readiness: {
    score: number;
    canMarketSearch: boolean;
    canBuyerMatch: boolean;
    canTechReply: boolean;
    canAutoQuote: boolean;
    missingItems: string[];
  };
  version: number;
  compiledFrom: {
    sourceCount: number;
    factCount: number;
    compiledAt: string;
    mode: 'llm' | 'deterministic';
  };
  userEditedFields: string[];
  /** 直接供 UI 展示「所见即 AI 所读」的结构化喂模文本。 */
  aiPromptPreview?: string;
};
