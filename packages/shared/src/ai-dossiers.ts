/**
 * 全链路「优先 AI 使用、其次人工审计与锁改」作业档案契约：
 * - COMPANY_AI_PROFILE：企业画像 AI 作业契约
 * - MARKET_AI_PLAYBOOK：全球市场分国 AI 作业打法
 * - BUYER_AI_BRIEF：潜在客户单客 AI 作业档案
 * - ASSESSMENT_AI_DIRECTIVES：外贸能力评估 AI 执行护栏
 */
import { z } from 'zod';

/* ========================================================================== */
/* 1. 企业画像：单条事实修订 + 企业画像 AI 作业契约（COMPANY_AI_PROFILE）       */
/* ========================================================================== */

export const claimInlineUpdateSchema = z.object({
  claimText: z.string().trim().min(1).max(1200).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  product: z.string().trim().max(160).nullable().optional(),
  sensitive: z.boolean().optional(),
  locked: z.boolean().optional(),
  status: z.enum(['APPROVED', 'REJECTED', 'DRAFT']).optional(),
});

export type ClaimInlineUpdate = z.infer<typeof claimInlineUpdateSchema>;

// A hypothesis for internal investigation, separate from approved facts and selected markets.
export const buyerRouteSchema = z.object({
  product: z.string().trim().min(1).max(200),
  channel: z.string().trim().min(2).max(60),
  targets: z.array(z.string().trim().min(2).max(80)).min(1).max(8),
  cooperation: z.string().trim().min(2).max(180),
  roles: z.array(z.string().trim().min(1).max(60)).max(8),
  rationale: z.string().trim().min(2).max(220),
  verify: z.string().trim().min(2).max(200),
  relationship: z.enum(['BUYER', 'PARTNER', 'INFLUENCER']),
  priority: z.enum(['A', 'B', 'C']),
});
export type ProfileBuyerRoute = z.infer<typeof buyerRouteSchema>;
export type BuyerRouteGroup = {
  series?: { family: string; label: string; count: number };
  product: string;
  ready: boolean;
  question?: string;
  rows: (ProfileBuyerRoute & { basis: 'PROFILE' | 'INFERRED' | 'PREFERENCE' | 'DOCUMENT' })[];
};
export type CompanyAiProfile = {
  companyId: string;
  aiIdentity: string; // 给 AI 的 2–3 句企业定位与主营能力（无营销辞藻）
  coreAdvantages: string[]; // 已核准、可对外引用的核心卖点
  exportCapabilitySummary: string; // 产能/交期/认证/出口资质摘要
  preferredBuyerSegments: string[]; // 目标买家类型
  excludedBuyerSegments: string[]; // 明确不做的买家类型
  communicationBoundaries: string[]; // 对外沟通边界与口径约束
  forbiddenClaims: string[]; // 严禁对外承诺的红线
  publicSearchTerms: string[]; // 已核准用于公开市场/买家检索的英文或行业词
  version: number;
  updatedAt: string;
  userEditedFields: string[];
  aiPromptPreview?: string;
};

export const companyAiProfilePatchSchema = z.object({
  aiIdentity: z.string().trim().max(1200).optional(),
  coreAdvantages: z.array(z.string().trim().min(1).max(240)).max(12).optional(),
  exportCapabilitySummary: z.string().trim().max(800).optional(),
  preferredBuyerSegments: z.array(z.string().trim().min(1).max(160)).max(12).optional(),
  excludedBuyerSegments: z.array(z.string().trim().min(1).max(160)).max(12).optional(),
  communicationBoundaries: z.array(z.string().trim().min(1).max(240)).max(16).optional(),
  forbiddenClaims: z.array(z.string().trim().min(1).max(240)).max(16).optional(),
  publicSearchTerms: z.array(z.string().trim().min(1).max(120)).max(24).optional(),
  unlockFields: z.array(z.string().trim().min(1)).max(20).optional(),
});

export type CompanyAiProfilePatch = z.infer<typeof companyAiProfilePatchSchema>;

/* ========================================================================== */
/* 2. 全球市场：分国 AI 作业打法（MARKET_AI_PLAYBOOK）                         */
/* ========================================================================== */

export const MARKET_PRIORITY_TIERS = ['P0_FOCUS', 'P1_ACTIVE', 'P2_WATCH', 'PAUSED'] as const;
export type MarketPriorityTier = (typeof MARKET_PRIORITY_TIERS)[number];

export const MARKET_PRIORITY_TIER_LABELS: Record<MarketPriorityTier, string> = {
  P0_FOCUS: 'P0 主攻市场',
  P1_ACTIVE: 'P1 积极开发',
  P2_WATCH: 'P2 观察备选',
  PAUSED: '暂停开发',
};

export const MARKET_CHANNELS = ['EMAIL', 'LINKEDIN', 'WHATSAPP', 'FACEBOOK', 'PHONE', 'TENDER_PORTAL'] as const;
export type MarketChannel = (typeof MARKET_CHANNELS)[number];

export const MARKET_CHANNEL_LABELS: Record<MarketChannel, string> = {
  EMAIL: '开发信邮件',
  LINKEDIN: 'LinkedIn',
  WHATSAPP: 'WhatsApp',
  FACEBOOK: 'Facebook',
  PHONE: '电话直联',
  TENDER_PORTAL: '招投标平台',
};

export const complianceGateSchema = z.object({
  standard: z.string().trim().min(1).max(120),
  status: z.enum(['VERIFIED', 'GAP', 'UNKNOWN']).default('UNKNOWN'),
  hardBlock: z.boolean().default(false),
  note: z.string().trim().max(240).optional().default(''),
});

export type ComplianceGate = z.infer<typeof complianceGateSchema>;

export type MarketAiPlaybook = {
  playbookKey: string;
  productName: string;
  countryCode: string;
  countryName: string;
  targetState: 'ACTIVE' | 'PAUSED' | 'CANDIDATE';
  priorityTier: MarketPriorityTier;
  priorityWeight: number; // 1–100，驱动托管排程权重
  entryStrategy: string; // 如「以 110kV EPC 总包直供与当地电网招标为主，不走低端分销」
  outreachLanguage: string; // 如 Portuguese / Spanish / English / Arabic / French
  channelOrder: MarketChannel[]; // 优先触达通道顺序
  searchDirectives: {
    localKeywords: string[];
    cpvCodes: string[];
    hsCodes: string[];
    targetBuyerRoles: string[];
    negativeKeywords: string[];
    excludedBuyerTypes: string[];
  };
  complianceGates: ComplianceGate[];
  commercialGuardrails: {
    defaultIncoterm: string;
    defaultCurrency: string;
    paymentTerms: string;
    certDisclaimer: string;
  };
  forbiddenClaims: string[];
  version: number;
  compiledAt: string;
  mode: 'deterministic' | 'llm';
  userEditedFields: string[];
  aiPromptPreview?: string;
};

export const marketAiPlaybookPatchSchema = z.object({
  productName: z.string().trim().min(1).max(160),
  countryCode: z.string().trim().min(2).max(8),
  priorityTier: z.enum(MARKET_PRIORITY_TIERS).optional(),
  priorityWeight: z.number().int().min(1).max(100).optional(),
  entryStrategy: z.string().trim().max(600).optional(),
  outreachLanguage: z.string().trim().min(1).max(40).optional(),
  channelOrder: z.array(z.enum(MARKET_CHANNELS)).min(1).max(6).optional(),
  searchDirectives: z
    .object({
      localKeywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
      cpvCodes: z.array(z.string().trim().min(1).max(32)).max(8).optional(),
      hsCodes: z.array(z.string().trim().min(1).max(20)).max(8).optional(),
      targetBuyerRoles: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
      negativeKeywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
      excludedBuyerTypes: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
    })
    .optional(),
  complianceGates: z.array(complianceGateSchema).max(12).optional(),
  commercialGuardrails: z
    .object({
      defaultIncoterm: z.string().trim().max(40).optional(),
      defaultCurrency: z.string().trim().max(16).optional(),
      paymentTerms: z.string().trim().max(240).optional(),
      certDisclaimer: z.string().trim().max(320).optional(),
    })
    .optional(),
  forbiddenClaims: z.array(z.string().trim().min(1).max(240)).max(16).optional(),
  unlockFields: z.array(z.string().trim().min(1)).max(20).optional(),
});

export type MarketAiPlaybookPatch = z.infer<typeof marketAiPlaybookPatchSchema>;

/* ========================================================================== */
/* 3. 潜在客户：单客 AI 作业档案（BUYER_AI_BRIEF）                             */
/* ========================================================================== */

export const BUYER_FIT_VERDICTS = ['HIGH', 'MEDIUM', 'LOW', 'DISQUALIFIED'] as const;
export type BuyerFitVerdict = (typeof BUYER_FIT_VERDICTS)[number];

export const BUYER_FIT_VERDICT_LABELS: Record<BuyerFitVerdict, string> = {
  HIGH: '高匹配 · 重点推进',
  MEDIUM: '中匹配 · 常规跟进',
  LOW: '低匹配 · 观察试探',
  DISQUALIFIED: '不匹配 · 禁止自动跟进',
};

export const BUYER_AUTONOMY_TIERS = ['FOLLOW_GLOBAL', 'APPROVAL_REQUIRED', 'MANUAL_ONLY'] as const;
export type BuyerAutonomyTier = (typeof BUYER_AUTONOMY_TIERS)[number];

export const BUYER_AUTONOMY_TIER_LABELS: Record<BuyerAutonomyTier, string> = {
  FOLLOW_GLOBAL: '跟随全局托管模式',
  APPROVAL_REQUIRED: '强制人工批示再发（VIP 保护）',
  MANUAL_ONLY: '仅人工跟进（暂停自动序列）',
};

export type BuyerPricingOverride = {
  currency?: string;
  incoterm?: string;
  targetMarginPct?: string;
  paymentTerms?: string;
  moqNote?: string;
  specialNote?: string;
};

export type BuyerAiBrief = {
  customerId: string;
  legalName: string;
  countryCode: string;
  fitVerdict: BuyerFitVerdict;
  aiSummary: string; // 给 AI 的 2–3 句单客作业画像（无客套）
  linkedProducts: string[]; // 明确绑定本方产品线，解决手工导入/冷询盘多产品丢事实问题
  outreachAngle: string; // 破冰切入点与核心价值主张
  hookPoints: string[]; // 有据可查的沟通切入依据（项目/招采/痛点）
  preferredLanguage: string; // 覆盖国家默认语种
  preferredChannel: MarketChannel; // 优先通道
  autonomyTier: BuyerAutonomyTier;
  cadenceNote: string; // 可选：针对该客户的节奏指示（如「每周最多 1 次，周五下午不发」）
  riskRedlines: string[]; // 对该客户严禁触碰的红线/异议注意点
  pricingOverride: BuyerPricingOverride;
  humanReviewNotes: string; // 人工批注（融合 BUYER_FILE_REVIEW，直接喂给 AI 遵循）
  memorySummary: string[]; // 已确认客户记忆摘要（实时读取 communicationMemory）
  version: number;
  compiledAt: string;
  mode: 'deterministic' | 'llm';
  userEditedFields: string[];
  aiPromptPreview?: string;
};

export const buyerAiBriefPatchSchema = z.object({
  fitVerdict: z.enum(BUYER_FIT_VERDICTS).optional(),
  aiSummary: z.string().trim().max(1000).optional(),
  linkedProducts: z.array(z.string().trim().min(1).max(160)).max(12).optional(),
  outreachAngle: z.string().trim().max(600).optional(),
  hookPoints: z.array(z.string().trim().min(1).max(240)).max(10).optional(),
  preferredLanguage: z.string().trim().min(1).max(40).optional(),
  preferredChannel: z.enum(MARKET_CHANNELS).optional(),
  autonomyTier: z.enum(BUYER_AUTONOMY_TIERS).optional(),
  cadenceNote: z.string().trim().max(240).optional(),
  riskRedlines: z.array(z.string().trim().min(1).max(240)).max(16).optional(),
  pricingOverride: z
    .object({
      currency: z.string().trim().max(16).optional(),
      incoterm: z.string().trim().max(40).optional(),
      targetMarginPct: z.string().trim().max(16).optional(),
      paymentTerms: z.string().trim().max(240).optional(),
      moqNote: z.string().trim().max(160).optional(),
      specialNote: z.string().trim().max(320).optional(),
    })
    .optional(),
  humanReviewNotes: z.string().trim().max(1200).optional(),
  unlockFields: z.array(z.string().trim().min(1)).max(20).optional(),
});

export type BuyerAiBriefPatch = z.infer<typeof buyerAiBriefPatchSchema>;

/* ========================================================================== */
/* 4. 外贸能力评估：AI 执行护栏（ASSESSMENT_AI_DIRECTIVES）                    */
/* ========================================================================== */

export type AssessmentAiDirectives = {
  companyId: string;
  assessmentVersion: number | null;
  complianceGate: {
    redlineActive: boolean;
    enforceApprovalMode: boolean; // 红线触发时强制禁止全自动直发，必须人工批示
    note: string;
  };
  marketSteering: {
    priorityRegions: string[];
    cautionMarkets: string[];
    certGapNote: string;
  };
  commercialGuardrails: {
    paymentFloor: string; // 如「最低 30% T/T 定金，严禁承诺 OA 60-90 天账期」
    firstOrderStrategy: string; // 如「优先小额试单 / 外综服代理出口」
  };
  capacityThrottle: {
    recommendedDailySendCap: number;
    capacityNote: string;
  };
  updatedAt: string;
  userEditedFields: string[];
  aiPromptPreview?: string;
};

export const assessmentAiDirectivesPatchSchema = z.object({
  complianceGate: z
    .object({
      redlineActive: z.boolean().optional(),
      enforceApprovalMode: z.boolean().optional(),
      note: z.string().trim().max(400).optional(),
    })
    .optional(),
  marketSteering: z
    .object({
      priorityRegions: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
      cautionMarkets: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
      certGapNote: z.string().trim().max(400).optional(),
    })
    .optional(),
  commercialGuardrails: z
    .object({
      paymentFloor: z.string().trim().max(240).optional(),
      firstOrderStrategy: z.string().trim().max(240).optional(),
    })
    .optional(),
  capacityThrottle: z
    .object({
      recommendedDailySendCap: z.number().int().min(1).max(200).optional(),
      capacityNote: z.string().trim().max(240).optional(),
    })
    .optional(),
  unlockFields: z.array(z.string().trim().min(1)).max(20).optional(),
});

export type AssessmentAiDirectivesPatch = z.infer<typeof assessmentAiDirectivesPatchSchema>;

/* ========================================================================== */
/* 5. 跨档案冲突体检 + 半自动 / 全自动就绪度评估（Autonomy Readiness）         */
/* ========================================================================== */

export type AiDossierConflict = {
  id: string;
  severity: 'HIGH' | 'MEDIUM';
  code: 'SENSITIVE_FACT_CONFLICT' | 'BUYER_TERM_CONFLICT' | 'REGION_PREFERENCE_CONFLICT' | 'COMPLIANCE_REDLINE_ACTIVE';
  title: string;
  detail: string;
  fixRoute: string;
  fixPrompt: string;
};

export type FullAutoReadinessItem = {
  key: 'profile_ready' | 'product_specs_ready' | 'target_market_ready' | 'mail_ready' | 'compliance_clear' | 'price_catalog_ready';
  label: string;
  passed: boolean;
  requiredForFullAuto: boolean;
  summary: string;
  fixRoute: string;
  fixLabel: string;
};

export type FullAutoReadiness = {
  score: number; // 0-100
  eligibleForFullAuto: boolean; // 所有硬门槛满足，可安全开启全自动
  recommendedMode: 'SUPERVISED_BATCH' | 'FULL_AUTOPILOT';
  headline: string;
  modeComparison: {
    semiAutoSummary: string;
    fullAutoSummary: string;
    alwaysHumanGuardrails: string[];
  };
  checks: FullAutoReadinessItem[];
  conflicts: AiDossierConflict[];
  capacityCap: number | null;
};
