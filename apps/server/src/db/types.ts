/**
 * 萤火 AI · 存储契约（Repository 接口）。
 *
 * 本接口逐方法覆盖旧系统 memory-repository.js 全部 100 个方法，
 * 是 apps/server 的唯一存储契约。实体类型按 infra/migrations 的列定义
 * 转 camelCase；输入类型按旧路由调用点逐一对齐。
 *
 * 语义来源（事实标准）：系统文件/apps/api/dist/src/db/memory-repository.js。
 * Postgres 侧列名与约束见 infra/migrations/*.sql。
 *
 * 跨租户访问一律返回 null / 空数组，由上层转 404，不得泄露存在性。
 */

/** JSON 字段（profile/analysis/scope/criteria/metrics 等）在域类型就绪前以宽松对象承载。 */
export type JsonObject = Record<string, unknown>;

export type Role = 'OWNER' | 'ADMIN' | 'OPERATOR' | 'REVIEWER' | 'VIEWER';

export type Principal = {
  tenantId: string;
  userId: string;
  email: string;
  role: Role;
};

// ---------------------------------------------------------------------------
// 租户 / 成员 / 鉴权
// ---------------------------------------------------------------------------

export type Tenant = {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  /** 平台生命周期：ACTIVE 正常 / DISABLED 停用（全租户登录与 API 拒绝）。老行缺省 ACTIVE。 */
  status?: string;
  statusNote?: string | null;
  statusChangedAt?: string | null;
};

/** 平台运营后台的租户清单行——跨租户聚合，仅元数据与计数，永不携带业务内容。 */
export type PlatformTenantSummary = {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  status: string;
  statusNote: string | null;
  statusChangedAt: string | null;
  userCount: number;
  companyCount: number;
  balanceCents: number;
  spentCents: number;
  lastActiveAt: string | null;
};

export type PlatformTenantDetail = {
  tenant: PlatformTenantSummary;
  members: Array<{
    id: string;
    email: string;
    displayName: string;
    role: Role;
    status: string;
    createdAt: string;
    lastLoginAt: string | null;
  }>;
  companies: Array<{ id: string; name: string; createdAt: string; customerCount: number }>;
  usageByCapability: Array<{ capability: string; totalTokens: number; costCents: number }>;
};

/** 平台运营后台的扁平账号行——跨租户，仅元数据。 */
export type PlatformUserRow = {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  status: string;
  tenantId: string;
  tenantName: string;
  tenantStatus: string;
  createdAt: string;
  lastLoginAt: string | null;
};

export type TenantMember = {
  id: string;
  tenantId: string;
  email: string;
  displayName: string;
  role: Role;
  status: string; // ACTIVE / DISABLED
  createdAt: string;
};

/** 登录前索引：auth_identities 不参与租户 RLS（见 postgres-repository 豁免说明）。 */
export type AuthIdentity = {
  tenantId: string;
  userId: string;
  email: string;
  role: Role;
  passwordHash: string;
  displayName: string;
  status: string; // ACTIVE / DISABLED
};

export type TenantInvitation = {
  id: string;
  tenantId: string;
  email: string;
  role: Role;
  status: string; // PENDING / ACCEPTED / REVOKED / EXPIRED
  expiresAt: string;
  invitedBy: string;
  createdAt: string;
  /** 仅内存实现原样保留；Postgres 实现不回读令牌哈希。 */
  tokenHash?: string;
};

export type Registration = {
  principal: Principal;
  tenant: Tenant;
  member: TenantMember;
  workspace?: { company: Company };
};

export type RegisterTenantOwnerInput = {
  /** 自助注册同时开通本方企业。内部导入历史账号时可只建立租户。 */
  workspace?: { seedWorkspace: true };
  email: string;
  tenantName: string;
  displayName: string;
  passwordHash: string;
};

export type CreateInvitationInput = {
  email: string;
  role: Role;
  tokenHash: string;
  expiresAt: string;
};

export type AcceptInvitationInput = {
  tokenHash: string;
  displayName: string;
  passwordHash: string;
};

// ---------------------------------------------------------------------------
// 企业 / 资料
// ---------------------------------------------------------------------------

export type Company = {
  id: string;
  tenantId: string;
  legalName: string;
  displayName: string;
  createdAt: string;
  countryCode?: string;
  industry?: string;
  websiteUrl?: string;
  /** 对外贸易英文/外文注册名——legalName 的注册孪生。目标语言拟稿署名的确定性事实源。 */
  foreignTradeName?: string | null;
};

export type CreateCompanyInput = {
  /** 工作流持久化的 ID，用于恢复时返回已建档的企业。 */
  id?: string;
  /** 新用户资料任务：在建档事务中绑定会话。 */
  bindThreadId?: string;
  legalName: string;
  displayName: string;
  countryCode?: string;
  industry?: string;
  websiteUrl?: string;
  foreignTradeName?: string;
};

export type SourceDocument = {
  id: string;
  tenantId: string;
  companyId: string;
  kind: string;
  title: string;
  mimeType: string;
  sha256: string;
  extractedText: string;
  status: string; // INGESTED / PROCESSING / READY / FAILED
  version: number;
  createdAt: string;
  sourceUrl?: string;
  storageKey?: string;
  /** 解析期警示（截断/降级解析/内容不足等）——BE-11 起落库，核准面可见。 */
  parseWarnings?: string[];
};

export type CreateSourceInput = {
  companyId: string;
  kind: string;
  title: string;
  mimeType: string;
  sha256: string;
  extractedText: string;
  sourceUrl?: string;
  storageKey?: string;
  parseWarnings?: string[];
};

export type SourceChunk = {
  id: string;
  tenantId: string;
  companyId: string;
  sourceId: string;
  ordinal: number;
  content: string;
  tokenEstimate: number;
};

// ---------------------------------------------------------------------------
// 企业画像 / 事实主张
// ---------------------------------------------------------------------------

/**
 * 画像状态。注意旧系统两实现分歧：内存实现初始为 'PENDING'，
 * Postgres 实现初始为 'DRAFT'（SQL 枚举 DRAFT/APPROVED/PUBLISHED/ARCHIVED）。
 */
export type ProfileVersion = {
  id: string;
  tenantId: string;
  companyId: string;
  version: number;
  status: string;
  modelProvider: string;
  modelName: string;
  modelMode: string;
  profile: JsonObject;
  createdAt: string;
};

/**
 * 事实主张状态。同样存在 'PENDING'（内存）与 'DRAFT'（Postgres/SQL 枚举）分歧，
 * 路由只依赖 APPROVED/REJECTED 终态，初值分歧原样保留。
 */
export type Claim = {
  id: string;
  tenantId: string;
  companyId: string;
  profileVersionId: string;
  category: string;
  claimText: string;
  confidence: number;
  sensitive: boolean;
  locked?: boolean;
  status: string;
  createdAt: string;
  evidenceSourceId?: string;
  product?: string;
  factKey?: string;
  evidenceExcerpt?: string;
  evidenceOrdinal?: number;
  expiresOn?: string;
  inheritedFrom?: string;
};

export type UpdateClaimInput = {
  claimText?: string;
  category?: string;
  product?: string | null;
  sensitive?: boolean;
  locked?: boolean;
  status?: 'APPROVED' | 'REJECTED' | 'DRAFT';
};

export type CreateClaimInput = {
  category: string;
  claimText: string;
  confidence: number;
  sensitive: boolean;
  evidenceSourceId?: string;
  product?: string;
  factKey?: string;
  evidenceExcerpt?: string;
  evidenceOrdinal?: number;
  expiresOn?: string;
};

/**
 * 事实主张审批记录（对应 PG claim_approvals 表）。
 * 仓储接口不提供读取方法：Postgres 实现落 claim_approvals 行，
 * 内存实现保存在实例的 claimApprovals 列表中（与 audits 同一暴露模式），
 * 供测试与进程内诊断核对决策 comment 是否被记录。
 */
export type ClaimApproval = {
  id: string;
  tenantId: string;
  claimId: string;
  decision: string;
  comment: string | null;
  decidedBy: string;
  decidedAt: string;
};

export type CreateProfileInput = {
  /** 工作流持久化的 ID，同一次生成只形成一个画像版本。 */
  id?: string;
  companyId: string;
  modelProvider: string;
  modelName: string;
  modelMode: string;
  profile: JsonObject;
  claims: CreateClaimInput[];
};

// ---------------------------------------------------------------------------
// 市场分析 / 获客
// ---------------------------------------------------------------------------

export type MarketAnalysis = {
  id: string;
  tenantId: string;
  companyId: string;
  profileVersionId: string;
  version: number;
  status: string; // COMPLETED / FAILED
  modelProvider: string;
  modelName: string;
  modelMode: string;
  scope: JsonObject;
  analysis: JsonObject;
  createdAt: string;
};

export type MarketEvidence = {
  id: string;
  tenantId: string;
  marketAnalysisId: string;
  evidenceType: string;
  claim: string;
  sourceUrl: string;
  sourceTitle: string;
  publishedAt: string | null;
  accessedAt: string;
  sourceTier: string; // PRIMARY / AUTHORITATIVE / SECONDARY
  confidence: number;
  countryCode?: string;
  sourceExcerpt?: string;
  verifiedAt?: string;
};

export type MarketEvidenceInput = {
  evidenceType: string;
  claim: string;
  sourceUrl: string;
  sourceTitle: string;
  publishedAt: string | null;
  sourceTier: string;
  confidence: number;
  countryCode?: string;
  sourceExcerpt?: string;
  verifiedAt?: string;
};

export type CreateMarketAnalysisInput = {
  id?: string;
  companyId: string;
  profileVersionId: string;
  modelProvider: string;
  modelName: string;
  modelMode: string;
  scope: JsonObject;
  analysis: JsonObject;
  evidence: MarketEvidenceInput[];
};

export type DiscoveryJob = {
  id: string;
  tenantId: string;
  companyId: string;
  marketAnalysisId: string;
  mode: string; // FOCUS / ICP / BROAD
  status: string; // COMPLETED / FAILED
  criteria: JsonObject;
  targetCount: number;
  resultCount: number;
  modelProvider: string;
  modelName: string;
  modelMode: string;
  createdAt: string;
};

export type LeadEvidence = {
  id: string;
  tenantId: string;
  leadId: string;
  evidenceType: string;
  claim: string;
  sourceUrl: string;
  sourceTitle: string;
  publishedAt: string | null;
  accessedAt: string;
  sourceTier: string;
  confidence: number;
  sourceExcerpt?: string;
  verifiedAt?: string;
};

export type LeadEvidenceInput = {
  evidenceType: string;
  claim: string;
  sourceUrl: string;
  sourceTitle: string;
  publishedAt: string | null;
  accessedAt?: string;
  sourceTier: string;
  confidence: number;
  sourceExcerpt?: string;
  verifiedAt?: string;
};

export type LeadContact = {
  id: string;
  tenantId: string;
  leadId: string;
  fullName: string;
  jobTitle: string;
  email: string | null;
  linkedinUrl: string | null;
  facebookUrl: string | null;
  whatsapp: string | null;
  verificationStatus: string;
  sourceUrl?: string;
  sourceExcerpt?: string;
};

export type LeadContactInput = {
  fullName: string;
  jobTitle: string;
  email: string | null;
  linkedinUrl: string | null;
  facebookUrl: string | null;
  whatsapp: string | null;
  verificationStatus: string;
  sourceUrl?: string;
  sourceExcerpt?: string;
};

export type LeadCompany = {
  id: string;
  tenantId: string;
  discoveryJobId: string;
  legalName: string;
  domain: string | null;
  countryCode: string;
  buyerType: string;
  fitScore: number;
  intentScore: number;
  reachabilityScore: number;
  status: string; // CANDIDATE / QUALIFIED / COLLECTED / REJECTED
  dedupeKey: string;
  profile: JsonObject;
  evidence: LeadEvidence[];
  contacts: LeadContact[];
  createdAt: string;
};

export type DiscoveryLeadSearch = {
  offset?: number;
  activeWithTotal?: boolean;
  perProduct?: boolean;
  query?: string | undefined;
  countryCode?: string | undefined;
  product?: string | undefined;
  reportId?: string | undefined;
  limit: number;
};

export type DiscoveryLeadMatch = {
  total?: number;
  lead: LeadCompany;
  reportId: string;
  product: string;
  researchedAt: string;
  modelMode: string;
};

export type DiscoveryLeadInput = {
  legalName: string;
  domain: string | null;
  countryCode: string;
  buyerType: string;
  fitScore: number;
  intentScore: number;
  reachabilityScore: number;
  dedupeKey: string;
  profile: JsonObject;
  evidence: LeadEvidenceInput[];
  contacts: LeadContactInput[];
};

export type CreateDiscoveryJobInput = {
  id?: string;
  companyId: string;
  marketAnalysisId: string;
  mode: string;
  criteria: JsonObject;
  targetCount: number;
  modelProvider: string;
  modelName: string;
  modelMode: string;
  leads: DiscoveryLeadInput[];
};

/** collectLeads 的研究溯源信息（customer-workspace 路由构造）。 */
export type ResearchOrigin = {
  reportId: string;
  version: number;
  jobId: string;
  product?: unknown;
  hsCode?: unknown;
  collectedAt: string;
  /** 入池批次标记（BE-00/BE-04）：自动入池所属的执行批次（如 autopilot-cycle:<runId>），
   * 批次过滤与软逆转回滚的检索键。withOrigin 展开持久化，无需迁移。 */
  batchId?: string;
  batchLabel?: string;
} | null;

// ---------------------------------------------------------------------------
// 客户工作库
// ---------------------------------------------------------------------------

export type CustomerContact = {
  id: string;
  tenantId: string;
  customerId: string;
  fullName: string;
  jobTitle: string;
  email: string | null;
  linkedinUrl: string | null;
  facebookUrl: string | null;
  whatsapp: string | null;
  verificationStatus: string;
  /** 联系方式的公开出处仅供核对，不代表渠道已确认。 */
  sourceUrl?: string;
  sourceExcerpt?: string;
};

export type Customer = {
  id: string;
  tenantId: string;
  companyId: string;
  sourceLeadId: string | null;
  legalName: string;
  domain: string | null;
  countryCode: string;
  buyerType: string;
  status: string; // VERIFYING / READY_FOR_OUTREACH / ACTIVE / NURTURING / DISQUALIFIED
  ownerUserId: string;
  nextAction: string;
  nextActionAt: string | null;
  tags: string[];
  profile: JsonObject;
  contacts: CustomerContact[];
  createdAt: string;
  updatedAt: string;
};

export type CustomerTask = {
  id: string;
  tenantId: string;
  companyId: string;
  customerId: string;
  type: string; // COMPANY_REVIEW / CONTACT_ENRICH / CHANNEL_VERIFY / OUTREACH_PREP
  title: string;
  status: string; // TODO / DONE / CANCELLED
  assigneeUserId: string;
  dueAt: string | null;
  completedAt: string | null;
  createdAt: string;
};

export type UpdateCustomerPatch = {
  status?: string;
  ownerUserId?: string;
  nextAction?: string;
  nextActionAt?: string | null;
  tags?: string[];
};

export type CollectLeadsResult = {
  customers: Customer[];
  tasks: CustomerTask[];
  createdCount: number;
  existingCount: number;
};

/** 手工录入客户行（workspace-desk 路由 zod 形状）。 */
export type IntakeRowInput = {
  importStage?: string;
  legalName: string;
  countryCode: string;
  marketScope?: string;
  domain?: string;
  buyerType?: string;
  contact?: string;
  role?: string;
  email?: string;
  /**
   * 复数决策人/联系人（rich contacts）——勘探深抓与调查发现树名树姓的采购/技术决策人
   * 随入池全部落为客户联系人，不再只剩主邮箱一个「企业公开联络」。
   * 与 contact/role/email 单数槽位并存：单数作主联络兜底（无姓名时落「企业公开联络」），
   * 复数优先落库——同人同邮箱时富联系人先落，单数兜底被去重吸收。
   */
  extraContacts?: { name?: string; role?: string; email?: string; whatsapp?: string; sourceUrl?: string }[];
  source?: string;
  sourceType?: 'OWN' | 'DISCOVERY';
  note?: string;
  linkedProducts?: string[];
  aiDemandReason?: string;
  aiEvidenceQuote?: string;
  aiOutreachAngle?: string;
  /** 勘探匹配分（0-100）：随入池沉淀 profile.matchScore，BE-06 自动放行门槛（≥84）的判定输入。 */
  matchScore?: number;
  /** 匹配分的研判阶段：SNIPPET_AI/WEBSITE_DEEP_AI 为 AI 研判分；HEURISTIC/缺省为搜索启发式分——不得作为自动放行依据。 */
  aiQualificationStage?: 'SNIPPET_AI' | 'WEBSITE_DEEP_AI' | 'HEURISTIC';
  ownerUserId?: string;
  /** 结构化批次血缘（BE-00/BE-04）：写入 profile.researchOrigins，与 discovery-job 血缘同构可过滤。 */
  researchOrigin?: Record<string, unknown>;
};

export type IntakeResultItem = {
  row: number;
  customerId: string;
  legalName: string;
  action: 'CREATE' | 'ADD_CONTACT' | 'EXISTING';
};

/** 客户记忆条目（workspace-desk 路由 zod 形状 + author）。 */
export type CustomerMemoryEntryInput = {
  key: string;
  sourceMessageId: string;
  kind: string;
  text: string;
  author: string;
  dueAt?: string | null;
  replaces?: string;
};

export type CustomerMemoryEntry = CustomerMemoryEntryInput & {
  id: string;
  createdAt: string;
};

export type CustomerChannel = {
  id: string;
  tenantId: string;
  companyId: string;
  customerId: string;
  contactId: string | null;
  type: string; // EMAIL / LINKEDIN / FACEBOOK / WHATSAPP / WEBSITE
  scope: string; // COMPANY / CONTACT
  address: string;
  displayName: string;
  verificationStatus: string; // UNVERIFIED / OPERATOR_CONFIRMED / VERIFIED
  sourceUrl: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateCustomerChannelInput = {
  companyId: string;
  customerId: string;
  contactId: string | null;
  type: string;
  scope: string;
  address: string;
  displayName: string;
  verificationStatus: string;
  sourceUrl: string | null;
};

// ---------------------------------------------------------------------------
// 触达草稿
// ---------------------------------------------------------------------------

export type OutreachDraft = {
  id: string;
  tenantId: string;
  companyId: string;
  customerId: string;
  channelId: string;
  channelType: string;
  targetLanguage: string;
  subject: string | null;
  chineseText: string;
  localizedText: string;
  rationale: string[];
  warnings: string[];
  evidenceClaimIds: string[];
  modelProvider: string;
  modelName: string;
  modelMode: string;
  version: number;
  status: string; // DRAFT / REVIEWED / COPIED / EXECUTED / SUPERSEDED
  /** FE-07④ 来源：AI（人工触发的 AI 拟稿）/ AUTO（托管巡检自动拟稿）/ MANUAL（邮件中心人工修订保存）。 */
  origin?: string;
  parentDraftId: string | null;
  /** 附件选择随草稿存续（读回）：企业资料库源文件 id 与正式报价单引用。 */
  attachmentSourceIds?: string[];
  quoteAttachment?: DraftQuoteAttachment | null;
  executionMode: string; // MANUAL_COPY
  reviewedBy: string | null;
  reviewedAt: string | null;
  copiedAt: string | null;
  executedAt: string | null;
  externalReference: string | null;
  executionNote: string | null;
  createdAt: string;
  updatedAt: string;
};

/** 草稿挂带的正式报价单引用：引用不可变版本而非快照，发送时按版本现场渲染。 */
export type DraftQuoteAttachment = {
  quoteVersionId: string;
  documentType?: 'QUOTATION' | 'PI';
};

export type CreateOutreachDraftInput = {
  id?: string;
  companyId: string;
  customerId: string;
  channelId: string;
  channelType: string;
  targetLanguage: string;
  subject: string | null;
  chineseText: string;
  localizedText: string;
  rationale: string[];
  warnings: string[];
  evidenceClaimIds: string[];
  modelProvider: string;
  modelName: string;
  modelMode: string;
  /** 来源标记，缺省 'AI'；换版继承母版。 */
  origin?: string;
  parentDraftId: string | null;
  /** 附件选择随草稿存续：企业资料库源文件 id（≤3）与正式报价单引用。 */
  attachmentSourceIds?: string[];
  quoteAttachment?: DraftQuoteAttachment | null;
};

export type DraftTransitionPatch = {
  reviewedContent?: { subject: string; localizedText: string; chineseText: string };
  externalReference?: string | null;
  executionNote?: string | null;
  executionMode?: string;
};

// ---------------------------------------------------------------------------
// 统一会话
// ---------------------------------------------------------------------------

export type Conversation = {
  id: string;
  tenantId: string;
  companyId: string;
  customerId: string;
  state: string; // NEEDS_REPLY / WAITING_CUSTOMER / FOLLOW_UP_DUE / NURTURING
  ownerUserId: string;
  followUpAt: string | null;
  lastMessageAt: string | null;
  latestInboundAt: string | null;
  latestOutboundAt: string | null;
  /** 询盘意向（AI 派生事实）：NULL=未评估；评估过期由 inquiryAssessedAt 与最新 INBOUND 时效比较得出。 */
  inquiryType: string | null;
  inquiryHeat: string | null;
  inquirySummary: string | null;
  inquirySignals: string[];
  inquiryAssessedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type UpdateConversationPatch = {
  state?: string;
  followUpAt?: string | null;
  inquiryType?: string | null;
  inquiryHeat?: string | null;
  inquirySummary?: string | null;
  inquirySignals?: string[];
  inquiryAssessedAt?: string | null;
};

export type ConversationMessage = {
  id: string;
  tenantId: string;
  companyId: string;
  conversationId: string;
  customerId: string;
  channelId: string;
  channelType: string;
  direction: string; // INBOUND / OUTBOUND
  origin: string; // MANUAL_IMPORT / OUTREACH_EXECUTION / REPLY_EXECUTION（Zoho 同步另见报告）
  originalText: string;
  chineseText: string;
  externalReference: string | null;
  occurredAt: string;
  createdBy: string;
  createdAt: string;
  /** 已读时刻（ISO）；NULL=未读。仅 INBOUND 有语义，OUTBOUND 恒 null。 */
  readAt?: string | null;
};

export type CreateConversationMessageInput = {
  companyId: string;
  conversationId: string;
  customerId: string;
  channelId: string;
  channelType: string;
  direction: string;
  origin: string;
  originalText: string;
  chineseText: string;
  externalReference: string | null;
  occurredAt: string;
};

export type ReplyDraft = {
  id: string;
  tenantId: string;
  companyId: string;
  conversationId: string;
  customerId: string;
  channelId: string;
  channelType: string;
  targetLanguage: string;
  subject: string | null;
  chineseText: string;
  localizedText: string;
  rationale: string[];
  communicationSummary: string;
  missingInformation: string[];
  recommendedNextAction: string;
  warnings: string[];
  evidenceClaimIds?: string[];
  basisMessageId?: string | null;
  modelProvider: string;
  modelName: string;
  modelMode: string;
  version: number;
  status: string; // DRAFT / REVIEWED / COPIED / EXECUTED / SUPERSEDED
  /** FE-07④ 来源：AI（人工触发的 AI 拟稿）/ AUTO（托管巡检自动拟稿）/ MANUAL（邮件中心人工修订保存）。 */
  origin?: string;
  parentDraftId: string | null;
  /** 附件选择随草稿存续（读回）：企业资料库源文件 id 与正式报价单引用。 */
  attachmentSourceIds?: string[];
  quoteAttachment?: DraftQuoteAttachment | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  copiedAt: string | null;
  executedAt: string | null;
  externalReference: string | null;
  executionNote: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateReplyDraftInput = {
  id?: string;
  reuseExisting?: boolean;
  companyId: string;
  conversationId: string;
  customerId: string;
  channelId: string;
  channelType: string;
  targetLanguage: string;
  subject: string | null;
  chineseText: string;
  localizedText: string;
  rationale: string[];
  communicationSummary: string;
  missingInformation: string[];
  recommendedNextAction: string;
  warnings: string[];
  evidenceClaimIds?: string[];
  basisMessageId?: string | null;
  modelProvider: string;
  modelName: string;
  modelMode: string;
  /** 来源标记，缺省 'AI'；换版继承母版。 */
  origin?: string;
  parentDraftId: string | null;
  /** 附件选择随草稿存续：企业资料库源文件 id（≤3）与正式报价单引用。 */
  attachmentSourceIds?: string[];
  quoteAttachment?: DraftQuoteAttachment | null;
};

// ---------------------------------------------------------------------------
// 智能跟进
// ---------------------------------------------------------------------------

export type FollowUpPlan = {
  id: string;
  tenantId: string;
  companyId: string;
  customerId: string;
  conversationId: string;
  ownerUserId: string;
  status: string; // OPEN / COMPLETED / CANCELLED
  priority: string; // HIGH / MEDIUM / LOW
  reason: string; // REPLY_ACTION / WAITING_TIMEOUT / SIGNAL_REVIEW / NURTURE_WAKE
  dueAt: string;
  suggestedChannelId: string | null;
  suggestedChannelType: string | null;
  communicationSummary: string;
  enterpriseSignalSummary: string;
  enterpriseSignalObservedAt: string | null;
  missingInformation: string[];
  riskAssessment: string;
  recommendedAction: string;
  messageGoal: string;
  rationale: string[];
  modelProvider: string;
  modelName: string;
  modelMode: string;
  completedBy: string | null;
  completedAt: string | null;
  completionNote: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateFollowUpPlanInput = {
  id?: string;
  expectedMessageId?: string;
  expectedConversationState?: string;
  reuseOpen?: boolean;
  skipIfOpen?: boolean;
  updateAfterOutbound?: boolean;
  companyId: string;
  customerId: string;
  conversationId: string;
  ownerUserId: string;
  priority: string;
  reason: string;
  dueAt: string;
  suggestedChannelId: string | null;
  suggestedChannelType: string | null;
  communicationSummary: string;
  enterpriseSignalSummary: string;
  enterpriseSignalObservedAt: string | null;
  missingInformation: string[];
  riskAssessment: string;
  recommendedAction: string;
  messageGoal: string;
  rationale: string[];
  modelProvider: string;
  modelName: string;
  modelMode: string;
};

// ---------------------------------------------------------------------------
// 商机协作
// ---------------------------------------------------------------------------

export type Opportunity = {
  id: string;
  tenantId: string;
  companyId: string;
  customerId: string;
  conversationId: string;
  title: string;
  ownerUserId: string;
  status: string; // ACTIVE / ON_HOLD / WON / LOST
  stage: string; // NEED_DISCOVERY / NEED_CLARIFICATION / TECHNICAL_VALIDATION / SOLUTION_COORDINATION / MUTUAL_ACTION
  demandSummary: string;
  customerNextStep: string;
  sellerNextStep: string;
  nextStepAt: string;
  demandConfirmed: boolean;
  customerWillingNextStep: boolean;
  quantityOrTimelineConfirmed: boolean;
  technicalFitVerified: boolean;
  decisionChain: unknown[];
  missingConditions: string[];
  riskSummary: string;
  modelProvider: string;
  modelName: string;
  modelMode: string;
  lostReason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateOpportunityInput = {
  companyId: string;
  customerId: string;
  conversationId: string;
  title: string;
  ownerUserId: string;
  demandSummary: string;
  customerNextStep: string;
  sellerNextStep: string;
  nextStepAt: string;
  demandConfirmed: boolean;
  customerWillingNextStep: boolean;
  quantityOrTimelineConfirmed: boolean;
  technicalFitVerified: boolean;
  decisionChain: unknown[];
  missingConditions: string[];
  riskSummary: string;
  modelProvider: string;
  modelName: string;
  modelMode: string;
};

export type UpdateOpportunityPatch = Partial<Omit<CreateOpportunityInput, 'companyId' | 'customerId' | 'conversationId'>> & {
  status?: string;
  stage?: string;
  lostReason?: string | null;
};

export type OpportunityTask = {
  id: string;
  tenantId: string;
  companyId: string;
  opportunityId: string;
  customerId: string;
  type: string; // DECISION_CHAIN_ENRICH / TECHNICAL_REVIEW / COMMERCIAL_REVIEW / DOCUMENT_PREP / MEETING_PREP
  title: string;
  assigneeUserId: string;
  status: string; // TODO / DONE / CANCELLED
  dueAt: string | null;
  result: string | null;
  completedBy: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateOpportunityTaskInput = {
  companyId: string;
  opportunityId: string;
  customerId: string;
  type: string;
  title: string;
  assigneeUserId: string;
  dueAt: string | null;
};

// ---------------------------------------------------------------------------
// 复盘
// ---------------------------------------------------------------------------

export type ReviewSnapshot = {
  id: string;
  tenantId: string;
  companyId: string;
  periodStart: string;
  periodEnd: string;
  metrics: JsonObject;
  buyerSegments: unknown[];
  channelPerformance: unknown[];
  stageLosses: unknown[];
  executiveConclusion: string;
  limitations: string[];
  modelProvider: string;
  modelName: string;
  modelMode: string;
  createdAt: string;
};

export type ReviewAction = {
  id: string;
  tenantId: string;
  companyId: string;
  reviewId: string;
  area: string; // MARKET / ACQUISITION / OUTREACH / FOLLOW_UP / OPPORTUNITY
  title: string;
  detail: string;
  expectedEffect: string;
  status: string; // PROPOSED / APPLIED / REJECTED
  appliedBy: string | null;
  appliedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ReviewActionInput = {
  area: string;
  title: string;
  detail: string;
  expectedEffect: string;
};

export type CreateReviewSnapshotInput = {
  companyId: string;
  periodStart: string;
  periodEnd: string;
  metrics: JsonObject;
  buyerSegments: unknown[];
  channelPerformance: unknown[];
  stageLosses: unknown[];
  executiveConclusion: string;
  limitations: string[];
  modelProvider: string;
  modelName: string;
  modelMode: string;
  actions: ReviewActionInput[];
};

// ---------------------------------------------------------------------------
// 内容工作室
// ---------------------------------------------------------------------------

export type ContentAsset = {
  id: string;
  tenantId: string;
  companyId: string;
  type: string; // IMAGE / VIDEO / DOCUMENT
  originalName: string;
  mimeType: string;
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  description: string;
  rightsConfirmed: boolean;
  publicApproved: boolean;
  createdBy: string;
  createdAt: string;
};

export type CreateContentAssetInput = {
  companyId: string;
  type: string;
  originalName: string;
  mimeType: string;
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  description: string;
  rightsConfirmed: boolean;
  publicApproved: boolean;
};

export type ContentProject = {
  id: string;
  tenantId: string;
  companyId: string;
  format: string; // VIDEO / IMAGE / ARTICLE
  platform: string; // LINKEDIN / FACEBOOK / WEBSITE / EXHIBITION
  audience: string;
  targetLanguage: string;
  assetIds: string[];
  status: string; // DRAFT / REVIEWED / EXPORTED / SUPERSEDED
  version: number;
  parentProjectId: string | null;
  chineseTitle: string;
  chineseBody: string;
  localizedTitle: string;
  localizedBody: string;
  visualBrief: string;
  storyboard: unknown[];
  callToAction: string;
  evidenceClaimIds: string[];
  warnings: string[];
  modelProvider: string;
  modelName: string;
  modelMode: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  exportedBy: string | null;
  exportedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateContentProjectInput = {
  companyId: string;
  format: string;
  platform: string;
  audience: string;
  targetLanguage: string;
  assetIds: string[];
  parentProjectId: string | null;
  chineseTitle: string;
  chineseBody: string;
  localizedTitle: string;
  localizedBody: string;
  visualBrief: string;
  storyboard: unknown[];
  callToAction: string;
  evidenceClaimIds: string[];
  warnings: string[];
  modelProvider: string;
  modelName: string;
  modelMode: string;
};

export type SocialAccount = {
  id: string;
  tenantId: string;
  companyId: string;
  platform: string; // FACEBOOK / LINKEDIN
  displayName: string;
  externalPageId: string;
  connectionPath: string; // MANUAL_TOKEN / OFFICIAL_APP / ZERNIO / META_IMPORT
  tokenEncrypted: string;
  tokenExpiresAt: string | null;
  capabilities: Record<string, boolean>;
  status: string; // ACTIVE / ERROR / EXPIRED / REVOKED
  lastError: string;
  lastVerifiedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type CreateSocialAccountInput = {
  companyId: string;
  platform: string;
  displayName: string;
  externalPageId: string;
  connectionPath: string;
  tokenEncrypted: string;
  tokenExpiresAt: string | null;
  capabilities: Record<string, boolean>;
  createdBy: string;
};

export type SocialPost = {
  id: string;
  tenantId: string;
  companyId: string;
  accountId: string;
  contentProjectId: string | null;
  body: string;
  linkUrl: string;
  mediaAssetIds: string[];
  scheduledAt: string | null;
  timezone: string;
  status: string; // DRAFT / REVIEWED / SCHEDULED / PUBLISHING / PUBLISHED / FAILED / CANCELLED
  reviewedBy: string | null;
  reviewedAt: string | null;
  publishAttempts: number;
  lastError: string;
  externalPostId: string;
  publishedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type SocialPostPatch = Partial<
  Pick<
    SocialPost,
    | 'body'
    | 'linkUrl'
    | 'mediaAssetIds'
    | 'scheduledAt'
    | 'timezone'
    | 'status'
    | 'reviewedBy'
    | 'reviewedAt'
    | 'publishAttempts'
    | 'lastError'
    | 'externalPostId'
    | 'publishedAt'
  >
>;

export type CreateSocialPostInput = {
  companyId: string;
  accountId: string;
  contentProjectId: string | null;
  body: string;
  linkUrl: string;
  mediaAssetIds: string[];
  timezone: string;
  createdBy: string;
};

export type SocialPostMetric = {
  id: string;
  tenantId: string;
  postId: string;
  fetchedAt: string;
  impressions: number;
  engagedUsers: number;
};

export type SocialComment = {
  id: string;
  tenantId: string;
  companyId: string;
  accountId: string;
  postId: string;
  externalCommentId: string;
  authorName: string;
  authorExternalId: string;
  body: string;
  occurredAt: string | null;
  claimedCustomerId: string | null;
  claimedAt: string | null;
  claimedBy: string | null;
  createdAt: string;
};

export type UpsertSocialCommentInput = {
  companyId: string;
  accountId: string;
  postId: string;
  externalCommentId: string;
  authorName: string;
  authorExternalId: string;
  body: string;
  occurredAt: string | null;
};

// ---------------------------------------------------------------------------
// 审计 / 工作区记录 / 报价 / 贸易单据
// ---------------------------------------------------------------------------

export type AuditEvent = {
  id: string;
  tenantId: string;
  actorUserId: string;
  action: string;
  entityType: string;
  createdAt: string;
  entityId?: string;
  requestId?: string;
  before?: unknown;
  after?: unknown;
};

export type AppendAuditInput = {
  action: string;
  entityType: string;
  entityId?: string | null;
  requestId?: string | null;
  before?: unknown;
  after?: unknown;
};

export type WorkspaceRecord = {
  id: string;
  tenantId: string;
  companyId: string;
  kind: string; // INTEGRATION / TARGET_MARKET / BUYER_REVIEW
  recordKey: string;
  data: JsonObject;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
};

/**
 * 贸易单据快照（报价配套单据：QUOTATION/PI/INVOICE/PACKING/CONTRACT）。
 * 快照字段由路由构造，存储层原样保留。
 */
export type TradeDocument = {
  id: string;
  tenantId: string;
  companyId: string;
  key: string;
  versionId: string;
  createdAt: string;
  createdBy: string;
} & JsonObject;

export type CreateTradeDocumentInput = {
  key: string;
  versionId: string;
} & JsonObject;

/**
 * 报价不可变版本快照。结构由 trade-core 快照函数决定，
 * 存储层只保证 revision 递增与幂等。
 */
export type QuoteVersion = {
  id: string;
  revision: number;
  createdAt: string;
} & JsonObject;

export type CreateQuoteVersionInput = {
  tenantId: string;
  companyId: string;
  actorId: string;
  idempotencyKey: string;
  requestHash: string;
  candidate: JsonObject & { id: string; createdAt: string };
};

export type CreateQuoteVersionResult = {
  version: QuoteVersion;
  replayed: boolean;
};

// ---------------------------------------------------------------------------
// 邮箱连接
// ---------------------------------------------------------------------------

export type EmailConnection = {
  id: string;
  tenantId: string;
  companyId: string;
  provider: string; // ZOHO
  domain: string;
  primarySender: string;
  dkimSelector: string;
  status: string; // DOMAIN_PENDING / DNS_READY / OAUTH_PENDING / CONNECTED / ERROR / DISCONNECTED
  dnsChecks: unknown[];
  dnsCheckedAt: string | null;
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
  tokenExpiresAt: string | null;
  oauthStateHash: string | null;
  oauthStateExpiresAt: string | null;
  providerAccountId: string | null;
  connectedAt: string | null;
  lastError: string | null;
  syncCursor: string | null;
  lastSyncAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * replyAddress / lastInboundCount 对应列由 20261211_schema_fixes.sql 补入
   * email_connections（reply_address / last_inbound_count），两种实现均已持久化。
   * 未写入时读出为 null。
   */
  replyAddress?: string | null;
  lastInboundCount?: number | null;
};

export type UpsertEmailConnectionInput = {
  companyId: string;
  provider?: string;
  domain?: string;
  primarySender?: string;
  replyAddress?: string | null;
  dkimSelector?: string;
  status?: string;
  dnsChecks?: unknown[];
  dnsCheckedAt?: string | null;
  encryptedAccessToken?: string | null;
  encryptedRefreshToken?: string | null;
  tokenExpiresAt?: string | null;
  oauthStateHash?: string | null;
  oauthStateExpiresAt?: string | null;
  providerAccountId?: string | null;
  connectedAt?: string | null;
  lastError?: string | null;
  syncCursor?: string | null;
  lastSyncAt?: string | null;
  lastInboundCount?: number | null;
};

export type UpdateEmailConnectionPatch = Partial<Omit<UpsertEmailConnectionInput, 'companyId'>>;

// ---------------------------------------------------------------------------
// 健康检查
// ---------------------------------------------------------------------------

export type HealthStatus = {
  ok: boolean;
  storage: string;
  detail: string;
};

// ---------------------------------------------------------------------------
// Repository 接口（100 个方法，分组与旧实现对齐）
// ---------------------------------------------------------------------------

/** 全租户急停状态（BE-06）：liftedAt 为空表示急停生效中。 */
export type TenantEmergencyStop = {
  tenantId: string;
  engagedAt: string;
  engagedBy: string | null;
  reason: string | null;
  liftedAt: string | null;
  liftedBy: string | null;
};

export interface Repository {
  /** 同一业务对象的本地写入与审计共同提交。回调里不做外部请求。 */
  atomic<T>(principal: Principal, key: string, work: () => Promise<T>): Promise<T>;
  // ---- 工作区记录 / 可达客户（工作台聚合） ----
  listReachableCustomerIds(p: Principal, companyId: string): Promise<string[]>;
  listWorkspaceRecords(p: Principal, companyId: string, kind: string, prefix?: string): Promise<WorkspaceRecord[]>;
  updateWorkspaceRecord(p: Principal, companyId: string, kind: string, recordKey: string, change: JsonObject): Promise<WorkspaceRecord>;
  /**
   * 行锁 delta 变异：读-改-写在单行锁内串行化——并发写者不丢更新（jsonb 数组级覆写竞态的根治）。
   * mutate 契约：纯函数，接收最新 record_data（不存在为 null），返回全量新数据；
   * 返回 null/undefined 即放弃写入（noop）。重试场景下可能被多次调用——不得携带副作用。
   * 返回 'written' 已落库 / 'noop' 放弃；插入冲突重试耗尽抛错（调用方按故障处理，绝不静默）。
   */
  mutateWorkspaceRecord(
    p: Principal,
    companyId: string,
    kind: string,
    recordKey: string,
    mutate: (current: JsonObject | null) => JsonObject | null | undefined,
  ): Promise<'written' | 'noop'>;
  writeWorkspaceRevision(
    p: Principal,
    companyId: string,
    kind: string,
    recordKey: string,
    expectedRevision: number,
    data: JsonObject,
  ): Promise<WorkspaceRecord | null>;

  // ---- 健康检查 ----
  checkHealth(): Promise<HealthStatus>;

  // ---- 租户 / 成员 / 鉴权 ----
  bootstrapPrincipal(principal: Principal, tenantName: string): Promise<void>;
  registerTenantOwner(input: RegisterTenantOwnerInput): Promise<Registration>;
  findAuthIdentity(email: string): Promise<AuthIdentity | null>;
  getTenant(principal: Principal): Promise<Tenant | null>;
  listTenantMembers(principal: Principal): Promise<TenantMember[]>;

  // ---- 平台运营后台（跨租户，路由层名册闸把守；仓储不做租户过滤）----
  platformListTenants(): Promise<PlatformTenantSummary[]>;
  platformGetTenantDetail(tenantId: string): Promise<PlatformTenantDetail | null>;
  platformSetTenantStatus(tenantId: string, status: 'ACTIVE' | 'DISABLED', note?: string): Promise<void>;
  platformSetUserStatus(userId: string, status: 'ACTIVE' | 'DISABLED', note?: string): Promise<void>;
  /**
   * 硬删除租户及其全部数据（不可逆）。PG 侧依赖 48 张 FK CASCADE 表级联，
   * 另显式清理 10 张无 FK 孤儿表（计量/余额/单证等）；调用方负责前置防线
   * （须先停用/禁删本租户/键名确认）与审计（写进操作员租户流，不随目标销毁）。
   */
  platformDeleteTenant(tenantId: string): Promise<void>;
  /** 扁平跨租户账号清单（SaaS 运营视角）：按邮箱/姓名模糊搜索，上限 500 行。 */
  platformListUsers(search?: string): Promise<PlatformUserRow[]>;
  /** 运营重置密码：同步 users 与 auth_identities 两行散列。 */
  platformSetUserPassword(userId: string, passwordHash: string): Promise<void>;
  /**
   * 删除单个账号（users 行，auth_identities 随 FK CASCADE）。
   * 调用方负责防线（禁删自己/末位 ACTIVE OWNER 不可删）。
   */
  platformDeleteUser(userId: string): Promise<void>;
  /** 认证热路径：一次取回用户+租户状态（吊销判定）。用户不存在时返回 null。 */
  getAuthAccountStatus(userId: string): Promise<{ userStatus: string; tenantId: string; tenantStatus: string } | null>;
  /** 登录成功打点（失败静默——绝不因打点阻塞登录）。 */
  touchLastLogin(userId: string): Promise<void>;
  createInvitation(principal: Principal, input: CreateInvitationInput): Promise<TenantInvitation>;
  findInvitationByTokenHash(tokenHash: string): Promise<TenantInvitation | null>;
  acceptInvitation(input: AcceptInvitationInput): Promise<{ principal: Principal; member: TenantMember }>;

  // ---- 企业 ----
  createCompany(principal: Principal, input: CreateCompanyInput): Promise<Company>;
  /** 注册事实更正：foreignTradeName 是单证/拟稿署名的确定性事实源，
   * 建档时可能缺失或AI误植，须有人工更正通道。null 表示清除。 */
  updateCompanyRegistry(principal: Principal, companyId: string, patch: { foreignTradeName?: string | null }): Promise<Company | null>;
  getCompany(principal: Principal, companyId: string): Promise<Company | null>;
  listCompanies(principal: Principal): Promise<Company[]>;

  // ---- 邮箱连接 ----
  getEmailConnection(principal: Principal, companyId: string): Promise<EmailConnection | null>;
  upsertEmailConnection(principal: Principal, input: UpsertEmailConnectionInput): Promise<EmailConnection>;
  findEmailConnectionByOAuthStateHash(stateHash: string): Promise<EmailConnection | null>;
  updateEmailConnectionInternal(connectionId: string, patch: UpdateEmailConnectionPatch): Promise<EmailConnection | null>;

  // ---- 资料 / 知识切片 ----
  createSource(principal: Principal, input: CreateSourceInput, contents: string[]): Promise<SourceDocument>;
  listPurchaseDocuments(p: Principal, companyId: string): Promise<{ id: string; title: string; text: string }[]>;
  listAwardDocuments(principal: Principal, companyId: string): Promise<{ url: string; text: string }[]>;
  listSources(principal: Principal, companyId: string): Promise<SourceDocument[]>;
  listSourceIndex(principal: Principal, companyId: string): Promise<Pick<SourceDocument, 'id' | 'kind' | 'title' | 'status'>[]>;
  findSourcePassages(principal: Principal, companyId: string, sourceIds: string[], terms: string[], limit: number): Promise<SourceChunk[]>;
  listSourceChunks(principal: Principal, companyId: string): Promise<SourceChunk[]>;

  // ---- 企业画像 / 事实主张 ----
  createProfile(principal: Principal, input: CreateProfileInput): Promise<{ profile: ProfileVersion; claims: Claim[] }>;
  getLatestProfile(principal: Principal, companyId: string): Promise<ProfileVersion | null>;
  listCompanyClaims(principal: Principal, companyId: string): Promise<Claim[]>;
  listClaims(principal: Principal, profileVersionId: string): Promise<Claim[]>;
  decideClaim(principal: Principal, claimId: string, decision: string, comment?: string, companyId?: string): Promise<Claim | null>;
  updateClaim(principal: Principal, companyId: string, claimId: string, patch: UpdateClaimInput): Promise<Claim | null>;

  // ---- 市场分析 ----
  createMarketAnalysis(
    principal: Principal,
    input: CreateMarketAnalysisInput,
  ): Promise<{ analysis: MarketAnalysis; evidence: MarketEvidence[] }>;
  listMarketAnalyses(principal: Principal, companyId: string): Promise<MarketAnalysis[]>;
  getMarketAnalysis(principal: Principal, companyId: string, id: string): Promise<MarketAnalysis | null>;
  getLatestMarketAnalysis(principal: Principal, companyId: string): Promise<MarketAnalysis | null>;
  listMarketEvidence(principal: Principal, marketAnalysisId: string): Promise<MarketEvidence[]>;
  getProfileVersion(principal: Principal, companyId: string, id: string): Promise<ProfileVersion | null>;

  // ---- 贸易单据 / 报价版本 ----
  createTradeDocument(principal: Principal, companyId: string, document: CreateTradeDocumentInput): Promise<TradeDocument>;
  listTradeDocuments(principal: Principal, companyId: string, versionId: string): Promise<TradeDocument[]>;
  createQuoteVersion(input: CreateQuoteVersionInput): Promise<CreateQuoteVersionResult>;
  listQuoteVersions(tenantId: string, companyId: string): Promise<QuoteVersion[]>;

  // ---- 获客 ----
  createDiscoveryJob(principal: Principal, input: CreateDiscoveryJobInput): Promise<{ job: DiscoveryJob; leads: LeadCompany[] }>;
  getDiscoveryJob(principal: Principal, jobId: string): Promise<DiscoveryJob | null>;
  getLeadEvidence(principal: Principal, leadId: string, companyId?: string): Promise<LeadEvidence[]>;
  listDiscoveryLeads(principal: Principal, jobId: string): Promise<LeadCompany[]>;
  listCompanyDiscoveryJobs(principal: Principal, companyId: string): Promise<DiscoveryJob[]>;
  knownBuyerIdentities(principal: Principal, companyId: string, country: string): Promise<{ legalName: string; domain: string | null }[]>;
  searchDiscoveryLeads(principal: Principal, companyId: string, search: DiscoveryLeadSearch): Promise<DiscoveryLeadMatch[]>;

  // ---- 客户工作库 ----
  collectLeads(principal: Principal, companyId: string, leadIds: string[], origin: ResearchOrigin): Promise<CollectLeadsResult>;
  createCustomerIntake(principal: Principal, companyId: string, rows: IntakeRowInput[], preview: boolean): Promise<IntakeResultItem[]>;
  createCustomerMemory(
    principal: Principal,
    customerId: string,
    entry: CustomerMemoryEntryInput,
    expected: number,
  ): Promise<CustomerMemoryEntry[] | null>;
  listContactOptOuts(principal: Principal, companyId: string, customerId?: string): Promise<Map<string, string>>;
  listCustomers(principal: Principal, companyId: string): Promise<Customer[]>;
  getCustomer(principal: Principal, customerId: string): Promise<Customer | null>;
  updateCustomer(principal: Principal, customerId: string, patch: UpdateCustomerPatch): Promise<Customer | null>;
  listCustomerTasks(principal: Principal, customerId: string): Promise<CustomerTask[]>;
  getCustomerTask(principal: Principal, taskId: string): Promise<CustomerTask | null>;
  decideCustomerTask(principal: Principal, taskId: string, status: string): Promise<CustomerTask | null>;

  // ---- 客户渠道 ----
  createCustomerChannel(principal: Principal, input: CreateCustomerChannelInput): Promise<CustomerChannel>;
  listCompanyChannels(principal: Principal, companyId: string): Promise<CustomerChannel[]>;

  listCustomerChannels(principal: Principal, customerId: string): Promise<CustomerChannel[]>;

  // ---- 触达草稿 ----
  createOutreachDraft(principal: Principal, input: CreateOutreachDraftInput): Promise<OutreachDraft>;
  getOutreachDraft(principal: Principal, draftId: string): Promise<OutreachDraft | null>;
  openDrafts(principal: Principal, companyId: string): Promise<{ id: string; customerId: string; status: string; kind: string }[]>;

  listOutreachDrafts(principal: Principal, customerId: string): Promise<OutreachDraft[]>;
  /** 公司级待复核草稿（对话/批量路径生成但未进托管审批队列的 DRAFT）——
   *  拍板指示器完整性依赖：裸草稿不进 approvals 表即在审批面泄漏。 */
  listCompanyPendingReviewDrafts(principal: Principal, companyId: string): Promise<{ outreach: OutreachDraft[]; reply: ReplyDraft[] }>;
  transitionOutreachDraft(
    principal: Principal,
    draftId: string,
    expectedStatus: string,
    status: string,
    patch?: DraftTransitionPatch,
  ): Promise<OutreachDraft | null>;

  // ---- 统一会话 ----
  ensureConversation(principal: Principal, companyId: string, customerId: string): Promise<Conversation>;
  getConversation(principal: Principal, conversationId: string): Promise<Conversation | null>;
  getCustomerConversation(principal: Principal, customerId: string): Promise<Conversation | null>;
  listConversations(principal: Principal, companyId: string): Promise<Conversation[]>;
  updateConversation(principal: Principal, conversationId: string, patch: UpdateConversationPatch): Promise<Conversation | null>;
  createConversationMessage(principal: Principal, input: CreateConversationMessageInput): Promise<ConversationMessage>;
  updateConversationMessageTranslation(principal: Principal, messageId: string, chineseText: string): Promise<ConversationMessage | null>;
  listConversationMessages(principal: Principal, conversationId: string): Promise<ConversationMessage[]>;
  /**
   * 通道消息计数（速率帽与往来判定专用）——只计数不取行，窗口由 since 界定（含起点）。
   * customerId 限定单客户；direction 限定方向；两者缺省即全量窗口计数。
   */
  countRecentChannelMessages(
    principal: Principal,
    input: { companyId: string; customerId?: string; channelType: string; direction?: string; since: string },
  ): Promise<number>;
  /**
   * 批量取多个会话的最近消息（工作区聚合防 N+1 与全量加载）：
   * 每个会话最多返回 limit 条（按 occurredAt 最新的若干条，数组内保持时间升序），
   * total 为该会话消息总数（用于 hasMore 判断）。SQL 层截断，不允许内存切片。
   */
  existingMessageReferences(principal: Principal, companyId: string, refs: string[]): Promise<Set<string>>;
  olderMessages(principal: Principal, conversationId: string, before: string): Promise<ConversationMessage[]>;
  /** 标记会话全部 INBOUND 未读消息为已读（团队共享游标语义），返回新标记条数。幂等。 */
  markConversationInboundRead(principal: Principal, conversationId: string): Promise<number>;

  listRecentConversationMessages(
    principal: Principal,
    conversationIds: string[],
    limit: number,
  ): Promise<Map<string, { messages: ConversationMessage[]; total: number }>>;

  // ---- 会话回复草稿 ----
  createReplyDraft(principal: Principal, input: CreateReplyDraftInput): Promise<ReplyDraft>;
  getReplyDraft(principal: Principal, draftId: string): Promise<ReplyDraft | null>;
  listReplyDrafts(principal: Principal, conversationId: string): Promise<ReplyDraft[]>;
  transitionReplyDraft(
    principal: Principal,
    draftId: string,
    expectedStatus: string,
    status: string,
    patch?: DraftTransitionPatch,
  ): Promise<ReplyDraft | null>;

  // ---- 智能跟进 ----
  replaceOpenFollowUpPlan(principal: Principal, input: CreateFollowUpPlanInput): Promise<FollowUpPlan>;
  getFollowUpPlan(principal: Principal, planId: string): Promise<FollowUpPlan | null>;
  listFollowUpPlans(principal: Principal, companyId: string, status?: string): Promise<FollowUpPlan[]>;
  completeFollowUpPlan(principal: Principal, planId: string, completionNote: string | null): Promise<FollowUpPlan | null>;

  // ---- 商机协作 ----
  createOpportunity(principal: Principal, input: CreateOpportunityInput): Promise<Opportunity>;
  getOpportunity(principal: Principal, opportunityId: string): Promise<Opportunity | null>;
  getActiveCustomerOpportunity(principal: Principal, customerId: string): Promise<Opportunity | null>;
  listOpportunities(principal: Principal, companyId: string): Promise<Opportunity[]>;
  updateOpportunity(principal: Principal, opportunityId: string, patch: UpdateOpportunityPatch): Promise<Opportunity | null>;
  createOpportunityTask(principal: Principal, input: CreateOpportunityTaskInput): Promise<OpportunityTask>;
  listOpportunityTasks(principal: Principal, opportunityId: string): Promise<OpportunityTask[]>;
  decideOpportunityTask(
    principal: Principal,
    taskId: string,
    status: string,
    result: string | null,
    companyId?: string,
  ): Promise<OpportunityTask | null>;

  // ---- 复盘 ----
  createReviewSnapshot(
    principal: Principal,
    input: CreateReviewSnapshotInput,
  ): Promise<{ review: ReviewSnapshot; actions: ReviewAction[] }>;
  getReviewSnapshot(principal: Principal, id: string): Promise<ReviewSnapshot | null>;
  getLatestReviewSnapshot(principal: Principal, companyId: string): Promise<ReviewSnapshot | null>;
  listReviewActions(principal: Principal, reviewId: string): Promise<ReviewAction[]>;
  decideReviewAction(principal: Principal, id: string, status: string, companyId?: string): Promise<ReviewAction | null>;

  // ---- 内容工作室 ----
  createContentAsset(principal: Principal, input: CreateContentAssetInput): Promise<ContentAsset>;
  getContentAsset(principal: Principal, id: string): Promise<ContentAsset | null>;
  listContentAssets(principal: Principal, companyId: string): Promise<ContentAsset[]>;
  createContentProject(principal: Principal, input: CreateContentProjectInput): Promise<ContentProject>;
  getContentProject(principal: Principal, id: string): Promise<ContentProject | null>;
  listContentProjects(principal: Principal, companyId: string): Promise<ContentProject[]>;
  transitionContentProject(principal: Principal, id: string, status: string): Promise<ContentProject | null>;
  createSocialAccount(principal: Principal, input: CreateSocialAccountInput): Promise<SocialAccount>;
  listSocialAccounts(principal: Principal, companyId: string): Promise<SocialAccount[]>;
  getSocialAccount(principal: Principal, id: string): Promise<SocialAccount | null>;
  updateSocialAccount(
    principal: Principal,
    id: string,
    patch: Partial<
      Pick<SocialAccount, 'status' | 'lastError' | 'lastVerifiedAt' | 'capabilities' | 'tokenEncrypted' | 'tokenExpiresAt' | 'displayName'>
    >,
  ): Promise<SocialAccount | null>;
  deleteSocialAccount(principal: Principal, id: string): Promise<boolean>;
  createSocialPost(principal: Principal, input: CreateSocialPostInput): Promise<SocialPost>;
  getSocialPost(principal: Principal, id: string): Promise<SocialPost | null>;
  listSocialPosts(principal: Principal, companyId: string): Promise<SocialPost[]>;
  updateSocialPost(principal: Principal, id: string, patch: SocialPostPatch): Promise<SocialPost | null>;
  /** CAS 变体（安全终审 Wave 1 重复外发整改）：仅当当前 status 命中 expectedStatuses 才应用补丁，
   *  否则返回 null——发布认领「读状态→置 PUBLISHING」的原子化咽喉，并发执行者至多一人胜出。 */
  updateSocialPostIfStatus(
    principal: Principal,
    id: string,
    expectedStatuses: readonly string[],
    patch: SocialPostPatch,
  ): Promise<SocialPost | null>;
  /** 排期执行扫描：到期 SCHEDULED 帖子（跨企业，守护进程用）。systemPrincipal 语义同看门狗。 */
  listDueSocialPosts(principal: Principal, nowIso: string): Promise<SocialPost[]>;
  /** 数据回流：已发布帖子清单（指标/评论拉取扫描用）。 */
  listPublishedSocialPosts(principal: Principal, companyId?: string): Promise<SocialPost[]>;
  recordSocialPostMetric(principal: Principal, input: { postId: string; impressions: number; engagedUsers: number }): Promise<void>;
  latestSocialPostMetrics(principal: Principal, postIds: string[]): Promise<Map<string, SocialPostMetric>>;
  /** 评论幂等入库：重复 externalCommentId 静默跳过，返回是否为新增。 */
  upsertSocialComment(principal: Principal, input: UpsertSocialCommentInput): Promise<{ created: boolean; comment: SocialComment }>;
  listSocialComments(principal: Principal, companyId: string): Promise<SocialComment[]>;
  claimSocialComment(principal: Principal, id: string, customerId: string): Promise<SocialComment | null>;

  // ---- 全租户急停（BE-06）----
  getTenantEmergencyStop(principal: Principal): Promise<TenantEmergencyStop | null>;
  engageTenantEmergencyStop(principal: Principal, input: { reason?: string }): Promise<TenantEmergencyStop>;
  liftTenantEmergencyStop(principal: Principal): Promise<void>;

  // ---- 审计 ----
  appendAudit(principal: Principal, event: AppendAuditInput): Promise<void>;
  listAudit(principal: Principal, limit: number): Promise<AuditEvent[]>;

  // ---- 生命周期 ----
  close(): Promise<void>;
}
