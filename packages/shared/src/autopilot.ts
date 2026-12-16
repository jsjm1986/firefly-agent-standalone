/**
 * 全自动外贸托管（Autopilot）前后端共享契约与 Zod Schema。
 */
import { z } from 'zod';
import type { FullAutoReadiness } from './ai-dossiers.js';

/** 托管自治模式：稳健批示（每日一键放行） / 全自动外发（命中红线仍拦截）。 */
export const AUTOPILOT_MODES = ['SUPERVISED_BATCH', 'FULL_AUTOPILOT'] as const;
export type AutopilotMode = (typeof AUTOPILOT_MODES)[number];

export const autopilotPolicySchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(AUTOPILOT_MODES).default('SUPERVISED_BATCH'),
  /** L1：达标候选自动补全联系方式并入池核验。 */
  autoEnrichAndImport: z.boolean().default(true),
  /** L1：多步跟进序列（D0/D4/D10/D21）自动推进起草（FULL_AUTOPILOT 下可直发）。 */
  autoFollowUpSequence: z.boolean().default(true),
  /** L1：常规要资料/目录类询盘允许在 FULL_AUTOPILOT 下自动回复。 */
  autoReplyRoutineInquiry: z.boolean().default(false),
  /** L1：休假自动回复延后 + 转介自动建联系人。 */
  autoHandleOooAndReferral: z.boolean().default(true),
  /** 是否仅在目标买家当地时间工作时段（09:00-17:00）发信。 */
  respectBuyerWorkHours: z.boolean().default(true),
  /** 每日发信上限（配合新箱渐进预热取两者较小值）。 */
  dailySendCap: z.number().int().min(1).max(300).default(30),
  /** 是否开启新邮箱 4 周渐进预热（10 → 25 → 50 → 满额）。 */
  warmupEnabled: z.boolean().default(true),
  /** 预热起始日期 YYYY-MM-DD（空则从首次保存当日算起）。 */
  warmupStartDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  /** 硬退信率熔断阈值（百分比 2..30，默认 8%）。 */
  bounceCircuitThresholdPct: z.number().min(2).max(30).default(8),
  /** 每日商业找人/验邮上限。 */
  dailyEnrichCap: z.number().int().min(0).max(200).default(20),
  /** 托管巡检周期（分钟，15..1440，默认 60）。 */
  cycleIntervalMinutes: z.number().int().min(15).max(1440).default(60),
  /** 每日托管战报推送小时（企业时区 0..23，默认 9 点）。 */
  digestHour: z.number().int().min(0).max(23).default(9),
  /** 多步序列间隔天数（相对上一步外发日，默认 [4, 6, 11] 对应 D4/D10/D21）。 */
  sequenceOffsetsDays: z.array(z.number().int().min(1).max(60)).min(1).max(5).default([4, 6, 11]),
  /** 无个人直邮时是否允许降级联系官网采购/业务通用邮箱（如 purchasing@/sales@）。 */
  allowRoleEmailFallback: z.boolean().default(true),
  /** 连续外发最小安全间隔（秒，防邮局判定群发封号；测试环境自动跳过）。 */
  minSendIntervalSec: z.number().int().min(0).max(900).default(90),
  /** 发送正式报价后自动开启 D+3/D+7/D+14 温和跟进序列。 */
  autoFollowUpPostQuote: z.boolean().default(true),
  /** 陌生买家主动来询盘自动建档并秒推老板提醒。 */
  autoCaptureColdRfq: z.boolean().default(true),
  /** 是否在后台巡检中按分层周期自动刷新过期潜在客户的权威情报档案（T1-T4）。 */
  autoRefreshCustomerIntel: z.boolean().default(true),
  /** 每日后台自动刷新客户权威档案上限（防外网限流）。 */
  dailyIntelRefreshCap: z.number().int().min(0).max(50).default(10),
  /** 客户权威档案分层自动保鲜天数：VIP/跟进中、待开发、休眠客户。 */
  intelCadenceDays: z
    .object({
      vip: z.number().int().min(1).max(30).default(7),
      active: z.number().int().min(1).max(60).default(14),
      dormant: z.number().int().min(7).max(180).default(30),
    })
    .default({ vip: 7, active: 14, dormant: 30 }),
  /** 邮箱健康熔断状态（只读系统维护，人工可在邮箱页重置）。 */
  circuitOpen: z.boolean().optional(),
  circuitReason: z.string().max(400).optional(),
  circuitOpenedAt: z.string().optional(),
});

export type AutopilotPolicy = z.infer<typeof autopilotPolicySchema>;

export const APPROVAL_ITEM_KINDS = ['OUTREACH_FIRST', 'SEQUENCE_FOLLOWUP', 'ROUTINE_REPLY', 'RFQ_RESPONSE'] as const;
export type AutopilotApprovalKind = (typeof APPROVAL_ITEM_KINDS)[number];

export const APPROVAL_RISK_TIERS = ['L2_BATCH', 'L3_REDLINE'] as const;
export type AutopilotRiskTier = (typeof APPROVAL_RISK_TIERS)[number];

export type AutopilotApprovalItem = {
  id: string;
  companyId: string;
  kind: AutopilotApprovalKind;
  riskTier: AutopilotRiskTier;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXECUTED' | 'FAILED';
  customerId: string;
  customerName: string;
  countryCode: string;
  channelId: string;
  toEmail: string;
  draftId: string;
  draftKind: 'outreach' | 'reply';
  subject: string;
  previewText: string;
  chineseSummary: string;
  sequenceStep?: number;
  salesBasis?: string;
  sequenceRevision?: number;
  inboundMessageId?: string;
  attachmentSourceIds?: string[];
  /** RFQ 命中基础价目表时附带的预填报价计算预览（不落不可变版本，供老板一键开报价确认）。 */
  prefillQuote?: {
    product: string;
    quantity: string;
    unit: string;
    currency: string;
    estimatedTotal: string | null;
    term: string;
    destination?: string;
    note: string;
    input: Record<string, unknown>;
  };
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  executionError?: string;
  revision: number;
};

export type OutreachSequenceRecord = {
  customerId: string;
  customerName: string;
  countryCode: string;
  channelId: string;
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'STOPPED_REPLY' | 'STOPPED_OPTOUT' | 'STOPPED_BOUNCE';
  stage?: 'COLD_OUTREACH' | 'POST_QUOTE';
  quoteVersionId?: string;
  currentStep: number; // 1..4
  maxSteps: number;
  lastSentAt?: string;
  nextStepAt?: string;
  pausedReason?: string;
  pauseKind?: 'MANUAL' | 'ABSENCE' | 'CUSTOMER';
  lastIntent?: string;
  updatedAt: string;
  revision: number;
};

export const smtpMailboxInputSchema = z.object({
  displayName: z.string().trim().min(1).max(120).default('企业邮箱'),
  senderEmail: z.string().trim().email('请填写有效的发件邮箱地址'),
  replyToEmail: z.string().trim().email('请填写有效的回复邮箱地址').optional().or(z.literal('')),
  smtpHost: z.string().trim().min(3).max(200),
  smtpPort: z.number().int().min(1).max(65535).default(465),
  smtpSecure: z.boolean().default(true),
  smtpUser: z.string().trim().min(1).max(200),
  smtpPassword: z.string().min(1).max(400).optional(),
  imapHost: z.string().trim().min(3).max(200).optional().or(z.literal('')),
  imapPort: z.number().int().min(1).max(65535).default(993),
  imapSecure: z.boolean().default(true),
  imapUser: z.string().trim().max(200).optional().or(z.literal('')),
  imapPassword: z.string().max(400).optional(),
  enabled: z.boolean().default(true),
});

export type SmtpMailboxInput = z.infer<typeof smtpMailboxInputSchema>;

export type SmtpMailboxView = {
  configured: boolean;
  enabled: boolean;
  displayName: string;
  senderEmail: string;
  replyToEmail: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  hasSmtpPassword: boolean;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  imapUser: string;
  hasImapPassword: boolean;
  status: 'READY' | 'ERROR' | 'DISABLED';
  lastTestedAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  sentToday: number;
  sentDate: string | null;
  recentSentCount: number;
  recentBounceCount: number;
  circuitOpen: boolean;
  circuitReason: string | null;
};

export const smtpSenderPoolItemSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  displayName: z.string().trim().min(1).max(120).default('备用发信箱'),
  senderEmail: z.string().trim().email('请填写有效的发件邮箱地址'),
  replyToEmail: z.string().trim().email('请填写有效的回复邮箱地址').optional().or(z.literal('')),
  smtpHost: z.string().trim().min(3).max(200),
  smtpPort: z.number().int().min(1).max(65535).default(465),
  smtpSecure: z.boolean().default(true),
  smtpUser: z.string().trim().min(1).max(200),
  smtpPassword: z.string().min(1).max(400).optional(),
  dailyLimit: z.number().int().min(1).max(200).default(30),
  enabled: z.boolean().default(true),
});

export type SmtpSenderPoolItemInput = z.infer<typeof smtpSenderPoolItemSchema>;

export type SmtpSenderPoolView = {
  id: string;
  displayName: string;
  senderEmail: string;
  replyToEmail: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  hasSmtpPassword: boolean;
  dailyLimit: number;
  enabled: boolean;
  sentToday: number;
  recentSentCount: number;
  recentBounceCount: number;
  circuitOpen: boolean;
  circuitReason: string | null;
};

export type SmtpDnsCheckItem = {
  code: 'MX' | 'SPF' | 'DKIM' | 'DMARC';
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
  value: string | null;
};

export type SmtpDnsReport = {
  domain: string;
  score: 'GOOD' | 'WARN' | 'RISK';
  summary: string;
  checkedAt: string;
  checks: SmtpDnsCheckItem[];
};

export const priceCatalogItemSchema = z.object({
  id: z.string().trim().min(1).max(80),
  productName: z.string().trim().min(1, '请填写产品名称').max(160),
  hsCode: z.string().trim().max(20).optional().default(''),
  currency: z.enum(['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'AUD', 'SGD', 'MYR', 'AED']).default('USD'),
  unit: z.string().trim().min(1).max(32).default('pcs'),
  exwUnitPrice: z
    .string()
    .trim()
    .regex(/^\d+(?:\.\d{1,6})?$/, '单价须为正数'),
  defaultMarginPct: z
    .string()
    .trim()
    .regex(/^(?:\d+(?:\.\d{1,2})?)?$/, '毛利率格式不正确')
    .refine((v) => !v || Number(v) < 100, '毛利率须低于 100%')
    .default(''),
  moq: z.number().int().min(1).max(1_000_000).default(100),
  leadTime: z.string().trim().max(160).default(''),
  paymentTerms: z.string().trim().max(160).default(''),
  unitsPerPackage: z.number().int().min(1).max(100_000).default(1),
  packageGrossKg: z
    .string()
    .trim()
    .regex(/^(?:\d+(?:\.\d{1,4})?)?$/)
    .default(''),
  packageNetKg: z
    .string()
    .trim()
    .regex(/^(?:\d+(?:\.\d{1,4})?)?$/)
    .default(''),
  packageCbm: z
    .string()
    .trim()
    .regex(/^(?:\d+(?:\.\d{1,6})?)?$/)
    .default(''),
  packagingConfirmed: z.boolean().optional().default(false),
  loadingPort: z.string().trim().max(120).default(''),
  attachmentSourceIds: z.array(z.string().uuid()).max(5).default([]),
});

export type PriceCatalogItem = z.infer<typeof priceCatalogItemSchema>;

export const NOTIFICATION_PROVIDERS = ['WECOM', 'FEISHU', 'DINGTALK', 'NTFY', 'WEBHOOK', 'EMAIL'] as const;
export type NotificationProvider = (typeof NOTIFICATION_PROVIDERS)[number];

export const notificationChannelSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(NOTIFICATION_PROVIDERS).default('WECOM'),
  webhookUrl: z.string().trim().max(1000).optional().default(''),
  emailRecipient: z.string().trim().max(200).optional().default(''),
  notifyOnRfq: z.boolean().default(true),
  notifyOnCircuitBreak: z.boolean().default(true),
  notifyDailyDigest: z.boolean().default(true),
});

export type NotificationChannelConfig = z.infer<typeof notificationChannelSchema>;

export type AutopilotCycleSummary = {
  runId: string;
  ranAt: string;
  syncedInbound: number;
  classifiedIntents: Record<string, number>;
  autoEnriched: number;
  autoImported: number;
  sequencesAdvanced: number;
  autoSent: number;
  queuedForApproval: number;
  redlineAlerts: number;
  notes: string[];
};

export type AutopilotDashboard = {
  companyId: string;
  policy: AutopilotPolicy;
  mailReady: boolean;
  mailTransport: 'ZOHO' | 'SMTP' | 'NONE';
  effectiveDailyCap: number;
  sentToday: number;
  bounceRatePct: number;
  circuitOpen: boolean;
  circuitReason: string | null;
  pendingApprovals: AutopilotApprovalItem[];
  recentHandled: AutopilotApprovalItem[];
  sequences: {
    active: number;
    completed: number;
    replied: number;
    paused: number;
    items: OutreachSequenceRecord[];
  };
  lastCycle: AutopilotCycleSummary | null;
  notificationConfigured: boolean;
  priceCatalogCount: number;
  /** 外贸能力评估建议的产能日发上限（若低于策略上限会自动封顶）。 */
  assessmentDailyCap?: number | null;
  /** 半自动 / 全自动就绪度体检与跨档案冲突清单。 */
  autonomyReadiness?: FullAutoReadiness;
};

export const quickConfirmProfileSchema = z.object({
  approveClaimIds: z.array(z.string().uuid()).max(200).default([]),
  rejectClaimIds: z.array(z.string().uuid()).max(200).default([]),
  publicSearchTerms: z
    .array(
      z.object({
        claimId: z.string().uuid(),
        term: z.string().trim().max(160),
      }),
    )
    .max(50)
    .default([]),
});

export type QuickConfirmProfileInput = z.infer<typeof quickConfirmProfileSchema>;
