/**
 * snake_case（Postgres 行）→ camelCase（契约实体）行映射助手。
 *
 * 移植自旧 postgres-repository.js 的 map* 函数群，补齐其缺失的
 * mapEmailConnection / mapWorkspaceRecord / mapConversation 系列。
 * 规则与旧实现一致：
 * - uuid / text 一律 String(...)（pg driver 对 uuid 返回 string，防御性保留）；
 * - timestamptz 一律 ISO 字符串；
 * - numeric 一律 Number(...)；
 * - jsonb 由 pg driver 已解析，原样透传；
 * - 可空字段显式 null（不省略），与旧 mapper 输出形状一致。
 */
import { attachContactSources } from './customer-intake.js';
import type {
  AuditEvent,
  Claim,
  Company,
  ContentAsset,
  ContentProject,
  SocialAccount,
  SocialPost,
  SocialPostMetric,
  SocialComment,
  Conversation,
  ConversationMessage,
  Customer,
  CustomerChannel,
  CustomerContact,
  CustomerTask,
  DiscoveryJob,
  EmailConnection,
  FollowUpPlan,
  LeadCompany,
  LeadContact,
  LeadEvidence,
  MarketAnalysis,
  MarketEvidence,
  Opportunity,
  OpportunityTask,
  OutreachDraft,
  ReplyDraft,
  ReviewAction,
  ReviewSnapshot,
  SourceChunk,
  SourceDocument,
  TenantInvitation,
  TenantMember,
  WorkspaceRecord,
} from './types.js';

/** pg 行是驱动返回的任意键值对象。 */
export type PgRow = Record<string, unknown>;

export function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

function str(value: unknown): string {
  return String(value);
}

function strOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function calendarDate(value: unknown): string {
  if (!(value instanceof Date)) return String(value).slice(0, 10);
  return [
    String(value.getFullYear()).padStart(4, '0'),
    String(value.getMonth() + 1).padStart(2, '0'),
    String(value.getDate()).padStart(2, '0'),
  ].join('-');
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

/** jsonb 对象列解析：空值/非法值归 null，数组与标量拒绝（附件引用必须是单对象）。 */
function jsonbObject<T>(value: unknown): T | null {
  if (value == null) return null;
  const parsed =
    typeof value === 'string'
      ? (() => {
          try {
            return JSON.parse(value);
          } catch {
            return null;
          }
        })()
      : value;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as T;
}

export function mapCompany(row: PgRow): Company {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    legalName: str(row.legal_name),
    displayName: str(row.display_name),
    createdAt: iso(row.created_at),
    ...(row.country_code ? { countryCode: str(row.country_code) } : {}),
    ...(row.industry ? { industry: str(row.industry) } : {}),
    ...(row.website_url ? { websiteUrl: str(row.website_url) } : {}),
    ...(row.foreign_trade_name ? { foreignTradeName: str(row.foreign_trade_name) } : {}),
  };
}

export function mapSource(row: PgRow): SourceDocument {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    kind: str(row.kind),
    title: str(row.title),
    mimeType: str(row.mime_type),
    sha256: str(row.sha256),
    extractedText: str(row.extracted_text),
    status: str(row.status),
    version: Number(row.version),
    createdAt: iso(row.created_at),
    ...(row.source_url ? { sourceUrl: str(row.source_url) } : {}),
    ...(row.storage_key ? { storageKey: str(row.storage_key) } : {}),
    ...(Array.isArray(row.parse_warnings) && row.parse_warnings.length ? { parseWarnings: row.parse_warnings.map((w) => str(w)) } : {}),
  };
}

export function mapChunk(row: PgRow): SourceChunk {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    sourceId: str(row.source_id),
    ordinal: Number(row.ordinal),
    content: str(row.content),
    tokenEstimate: Number(row.token_estimate),
  };
}

export function mapProfile(row: PgRow): import('./types.js').ProfileVersion {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    version: Number(row.version),
    status: str(row.status),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    profile: (row.profile_json ?? {}) as import('./types.js').JsonObject,
    createdAt: iso(row.created_at),
  };
}

export function mapClaim(row: PgRow): Claim {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    profileVersionId: str(row.profile_version_id),
    category: str(row.category),
    claimText: str(row.claim_text),
    confidence: Number(row.confidence),
    sensitive: Boolean(row.sensitive),
    ...(row.locked !== undefined ? { locked: Boolean(row.locked) } : {}),
    status: str(row.status),
    createdAt: iso(row.created_at),
    ...(row.source_id ? { evidenceSourceId: str(row.source_id) } : {}),
    ...(row.product ? { product: str(row.product) } : {}),
    ...(row.fact_key ? { factKey: str(row.fact_key) } : {}),
    ...(row.evidence_excerpt ? { evidenceExcerpt: str(row.evidence_excerpt) } : {}),
    ...(row.evidence_ordinal != null ? { evidenceOrdinal: Number(row.evidence_ordinal) } : {}),
    ...(row.expires_on ? { expiresOn: calendarDate(row.expires_on) } : {}),
    ...(row.inherited_from ? { inheritedFrom: str(row.inherited_from) } : {}),
  };
}

export function mapAudit(row: PgRow): AuditEvent {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    actorUserId: str(row.actor_user_id),
    action: str(row.action),
    entityType: str(row.entity_type),
    createdAt: iso(row.created_at),
    ...(row.entity_id ? { entityId: str(row.entity_id) } : {}),
    ...(row.request_id ? { requestId: str(row.request_id) } : {}),
    ...(row.before_json ? { before: row.before_json } : {}),
    ...(row.after_json ? { after: row.after_json } : {}),
  };
}

export function mapMarketAnalysis(row: PgRow): MarketAnalysis {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    profileVersionId: str(row.profile_version_id),
    version: Number(row.version),
    status: str(row.status),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    scope: (row.scope_json ?? {}) as import('./types.js').JsonObject,
    analysis: (row.analysis_json ?? {}) as import('./types.js').JsonObject,
    createdAt: iso(row.created_at),
  };
}

export function mapMarketEvidence(row: PgRow): MarketEvidence {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    marketAnalysisId: str(row.market_analysis_id),
    evidenceType: str(row.evidence_type),
    claim: str(row.claim),
    sourceUrl: str(row.source_url),
    sourceTitle: str(row.source_title),
    publishedAt: isoOrNull(row.published_at),
    accessedAt: iso(row.accessed_at),
    sourceTier: str(row.source_tier),
    confidence: Number(row.confidence),
    ...(row.country_code ? { countryCode: str(row.country_code) } : {}),
    ...(row.source_excerpt ? { sourceExcerpt: str(row.source_excerpt) } : {}),
    ...(row.verified_at ? { verifiedAt: iso(row.verified_at) } : {}),
  };
}

export function mapDiscoveryJob(row: PgRow): DiscoveryJob {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    marketAnalysisId: str(row.market_analysis_id),
    mode: str(row.mode),
    status: str(row.status),
    criteria: (row.criteria_json ?? {}) as import('./types.js').JsonObject,
    targetCount: Number(row.target_count),
    resultCount: Number(row.result_count),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    createdAt: iso(row.created_at),
  };
}

export function mapLeadEvidence(row: PgRow): LeadEvidence {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    leadId: str(row.lead_id),
    evidenceType: str(row.evidence_type),
    claim: str(row.claim),
    sourceUrl: str(row.source_url),
    sourceTitle: str(row.source_title),
    publishedAt: isoOrNull(row.published_at),
    accessedAt: iso(row.accessed_at),
    sourceTier: str(row.source_tier),
    confidence: Number(row.confidence),
  };
}

export function mapLeadContact(row: PgRow): LeadContact {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    leadId: str(row.lead_id),
    fullName: str(row.full_name),
    jobTitle: str(row.job_title),
    email: strOrNull(row.email),
    linkedinUrl: strOrNull(row.linkedin_url),
    facebookUrl: strOrNull(row.facebook_url),
    whatsapp: strOrNull(row.whatsapp),
    verificationStatus: str(row.verification_status),
  };
}

export function mapLeadCompany(row: PgRow, evidence: LeadEvidence[], contacts: LeadContact[]): LeadCompany {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    discoveryJobId: str(row.discovery_job_id),
    legalName: str(row.legal_name),
    domain: strOrNull(row.domain),
    countryCode: str(row.country_code),
    buyerType: str(row.buyer_type),
    fitScore: Number(row.fit_score),
    intentScore: Number(row.intent_score),
    reachabilityScore: Number(row.reachability_score),
    status: str(row.status),
    dedupeKey: str(row.dedupe_key),
    profile: (row.profile_json ?? {}) as import('./types.js').JsonObject,
    evidence,
    contacts,
    createdAt: iso(row.created_at),
  };
}

export function mapCustomerContact(row: PgRow): CustomerContact {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    customerId: str(row.customer_id),
    fullName: str(row.full_name),
    jobTitle: str(row.job_title),
    email: strOrNull(row.email),
    linkedinUrl: strOrNull(row.linkedin_url),
    facebookUrl: strOrNull(row.facebook_url),
    whatsapp: strOrNull(row.whatsapp),
    verificationStatus: str(row.verification_status),
  };
}

export function mapCustomer(row: PgRow, contacts: CustomerContact[]): Customer {
  const profile = (row.profile_json ?? {}) as import('./types.js').JsonObject;
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    sourceLeadId: strOrNull(row.source_lead_id),
    legalName: str(row.legal_name),
    domain: strOrNull(row.domain),
    countryCode: str(row.country_code),
    buyerType: str(row.buyer_type),
    status: str(row.status),
    ownerUserId: str(row.owner_user_id),
    nextAction: str(row.next_action),
    nextActionAt: isoOrNull(row.next_action_at),
    tags: strArray(row.tags),
    profile,
    contacts: attachContactSources(profile, contacts),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapCustomerTask(row: PgRow): CustomerTask {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    customerId: str(row.customer_id),
    type: str(row.type),
    title: str(row.title),
    status: str(row.status),
    assigneeUserId: str(row.assignee_user_id),
    dueAt: isoOrNull(row.due_at),
    completedAt: isoOrNull(row.completed_at),
    createdAt: iso(row.created_at),
  };
}

export function mapCustomerChannel(row: PgRow): CustomerChannel {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    customerId: str(row.customer_id),
    contactId: strOrNull(row.contact_id),
    type: str(row.type),
    scope: str(row.scope),
    address: str(row.address),
    displayName: str(row.display_name),
    verificationStatus: str(row.verification_status),
    sourceUrl: strOrNull(row.source_url),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapOutreachDraft(row: PgRow): OutreachDraft {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    customerId: str(row.customer_id),
    channelId: str(row.channel_id),
    channelType: str(row.channel_type),
    targetLanguage: str(row.target_language),
    subject: strOrNull(row.subject),
    chineseText: str(row.chinese_text),
    localizedText: str(row.localized_text),
    rationale: strArray(row.rationale),
    warnings: strArray(row.warnings),
    evidenceClaimIds: strArray(row.evidence_claim_ids),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    version: Number(row.version),
    status: str(row.status),
    origin: row['origin'] ? str(row['origin']) : 'AI',
    parentDraftId: strOrNull(row.parent_draft_id),
    attachmentSourceIds: strArray(row.attachment_source_ids).length ? strArray(row.attachment_source_ids) : undefined,
    quoteAttachment: jsonbObject<import('./types.js').DraftQuoteAttachment>(row.quote_attachment) ?? undefined,
    executionMode: str(row.execution_mode),
    reviewedBy: strOrNull(row.reviewed_by),
    reviewedAt: isoOrNull(row.reviewed_at),
    copiedAt: isoOrNull(row.copied_at),
    executedAt: isoOrNull(row.executed_at),
    externalReference: strOrNull(row.external_reference),
    executionNote: strOrNull(row.execution_note),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapTenantMember(row: PgRow): TenantMember {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    email: str(row.email),
    displayName: str(row.display_name),
    role: str(row.role) as TenantMember['role'],
    status: str(row.status),
    createdAt: iso(row.created_at),
  };
}

export function mapInvitation(row: PgRow): TenantInvitation {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    email: str(row.email),
    role: str(row.role) as TenantInvitation['role'],
    status: str(row.status),
    expiresAt: iso(row.expires_at),
    invitedBy: str(row.invited_by),
    createdAt: iso(row.created_at),
  };
}

export function mapConversation(row: PgRow): Conversation {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    customerId: str(row.customer_id),
    state: str(row.state),
    ownerUserId: str(row.owner_user_id),
    followUpAt: isoOrNull(row.follow_up_at),
    lastMessageAt: isoOrNull(row.last_message_at),
    latestInboundAt: isoOrNull(row.latest_inbound_at),
    latestOutboundAt: isoOrNull(row.latest_outbound_at),
    inquiryType: row.inquiry_type == null ? null : str(row.inquiry_type),
    inquiryHeat: row.inquiry_heat == null ? null : str(row.inquiry_heat),
    inquirySummary: row.inquiry_summary == null ? null : str(row.inquiry_summary),
    inquirySignals: Array.isArray(row.inquiry_signals) ? (row.inquiry_signals as unknown[]).map((x) => String(x)) : [],
    inquiryAssessedAt: isoOrNull(row.inquiry_assessed_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapConversationMessage(row: PgRow): ConversationMessage {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    conversationId: str(row.conversation_id),
    customerId: str(row.customer_id),
    channelId: str(row.channel_id),
    channelType: str(row.channel_type),
    direction: str(row.direction),
    origin: str(row.origin),
    originalText: str(row.original_text),
    chineseText: str(row.chinese_text),
    externalReference: strOrNull(row.external_reference),
    occurredAt: iso(row.occurred_at),
    createdBy: str(row.created_by),
    createdAt: iso(row.created_at),
    readAt: row.read_at ? iso(row.read_at) : null,
  };
}

export function mapReplyDraft(row: PgRow): ReplyDraft {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    conversationId: str(row.conversation_id),
    customerId: str(row.customer_id),
    channelId: str(row.channel_id),
    channelType: str(row.channel_type),
    targetLanguage: str(row.target_language),
    subject: strOrNull(row.subject),
    chineseText: str(row.chinese_text),
    localizedText: str(row.localized_text),
    rationale: strArray(row.rationale),
    communicationSummary: str(row.communication_summary),
    missingInformation: strArray(row.missing_information),
    recommendedNextAction: str(row.recommended_next_action),
    warnings: strArray(row.warnings),
    evidenceClaimIds: strArray(row.evidence_claim_ids),
    basisMessageId: strOrNull(row.basis_message_id),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    version: Number(row.version),
    status: str(row.status),
    origin: row['origin'] ? str(row['origin']) : 'AI',
    parentDraftId: strOrNull(row.parent_draft_id),
    attachmentSourceIds: strArray(row.attachment_source_ids).length ? strArray(row.attachment_source_ids) : undefined,
    quoteAttachment: jsonbObject<import('./types.js').DraftQuoteAttachment>(row.quote_attachment) ?? undefined,
    reviewedBy: strOrNull(row.reviewed_by),
    reviewedAt: isoOrNull(row.reviewed_at),
    copiedAt: isoOrNull(row.copied_at),
    executedAt: isoOrNull(row.executed_at),
    externalReference: strOrNull(row.external_reference),
    executionNote: strOrNull(row.execution_note),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapFollowUpPlan(row: PgRow): FollowUpPlan {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    customerId: str(row.customer_id),
    conversationId: str(row.conversation_id),
    ownerUserId: str(row.owner_user_id),
    status: str(row.status),
    priority: str(row.priority),
    reason: str(row.reason),
    dueAt: iso(row.due_at),
    suggestedChannelId: strOrNull(row.suggested_channel_id),
    suggestedChannelType: strOrNull(row.suggested_channel_type),
    communicationSummary: str(row.communication_summary),
    enterpriseSignalSummary: str(row.enterprise_signal_summary),
    enterpriseSignalObservedAt: isoOrNull(row.enterprise_signal_observed_at),
    missingInformation: strArray(row.missing_information),
    riskAssessment: str(row.risk_assessment),
    recommendedAction: str(row.recommended_action),
    messageGoal: str(row.message_goal),
    rationale: strArray(row.rationale),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    completedBy: strOrNull(row.completed_by),
    completedAt: isoOrNull(row.completed_at),
    completionNote: strOrNull(row.completion_note),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapOpportunity(row: PgRow): Opportunity {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    customerId: str(row.customer_id),
    conversationId: str(row.conversation_id),
    title: str(row.title),
    ownerUserId: str(row.owner_user_id),
    status: str(row.status),
    stage: str(row.stage),
    demandSummary: str(row.demand_summary),
    customerNextStep: str(row.customer_next_step),
    sellerNextStep: str(row.seller_next_step),
    nextStepAt: iso(row.next_step_at),
    demandConfirmed: Boolean(row.demand_confirmed),
    customerWillingNextStep: Boolean(row.customer_willing_next_step),
    quantityOrTimelineConfirmed: Boolean(row.quantity_or_timeline_confirmed),
    technicalFitVerified: Boolean(row.technical_fit_verified),
    decisionChain: Array.isArray(row.decision_chain) ? row.decision_chain : [],
    missingConditions: strArray(row.missing_conditions),
    riskSummary: str(row.risk_summary),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    lostReason: strOrNull(row.lost_reason),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapOpportunityTask(row: PgRow): OpportunityTask {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    opportunityId: str(row.opportunity_id),
    customerId: str(row.customer_id),
    type: str(row.type),
    title: str(row.title),
    assigneeUserId: str(row.assignee_user_id),
    status: str(row.status),
    dueAt: isoOrNull(row.due_at),
    result: strOrNull(row.result),
    completedBy: strOrNull(row.completed_by),
    completedAt: isoOrNull(row.completed_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapReviewSnapshot(row: PgRow): ReviewSnapshot {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    periodStart: iso(row.period_start),
    periodEnd: iso(row.period_end),
    metrics: (row.metrics ?? {}) as import('./types.js').JsonObject,
    buyerSegments: Array.isArray(row.buyer_segments) ? row.buyer_segments : [],
    channelPerformance: Array.isArray(row.channel_performance) ? row.channel_performance : [],
    stageLosses: Array.isArray(row.stage_losses) ? row.stage_losses : [],
    executiveConclusion: str(row.executive_conclusion),
    limitations: strArray(row.limitations),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    createdAt: iso(row.created_at),
  };
}

export function mapReviewAction(row: PgRow): ReviewAction {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    reviewId: str(row.review_id),
    area: str(row.area),
    title: str(row.title),
    detail: str(row.detail),
    expectedEffect: str(row.expected_effect),
    status: str(row.status),
    appliedBy: strOrNull(row.applied_by),
    appliedAt: isoOrNull(row.applied_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapContentAsset(row: PgRow): ContentAsset {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    type: str(row.type),
    originalName: str(row.original_name),
    mimeType: str(row.mime_type),
    storageKey: str(row.storage_key),
    sha256: str(row.sha256),
    sizeBytes: Number(row.size_bytes),
    description: str(row.description),
    rightsConfirmed: Boolean(row.rights_confirmed),
    publicApproved: Boolean(row.public_approved),
    createdBy: str(row.created_by),
    createdAt: iso(row.created_at),
  };
}

export function mapContentProject(row: PgRow): ContentProject {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    format: str(row.format),
    platform: str(row.platform),
    audience: str(row.audience),
    targetLanguage: str(row.target_language),
    assetIds: strArray(row.asset_ids),
    status: str(row.status),
    version: Number(row.version),
    parentProjectId: strOrNull(row.parent_project_id),
    chineseTitle: str(row.chinese_title),
    chineseBody: str(row.chinese_body),
    localizedTitle: str(row.localized_title),
    localizedBody: str(row.localized_body),
    visualBrief: str(row.visual_brief),
    storyboard: Array.isArray(row.storyboard) ? row.storyboard : [],
    callToAction: str(row.call_to_action),
    evidenceClaimIds: strArray(row.evidence_claim_ids),
    warnings: strArray(row.warnings),
    modelProvider: str(row.model_provider),
    modelName: str(row.model_name),
    modelMode: str(row.model_mode),
    reviewedBy: strOrNull(row.reviewed_by),
    reviewedAt: isoOrNull(row.reviewed_at),
    exportedBy: strOrNull(row.exported_by),
    exportedAt: isoOrNull(row.exported_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapWorkspaceRecord(row: PgRow): WorkspaceRecord {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    kind: str(row.kind),
    recordKey: str(row.record_key),
    data: (row.record_data ?? {}) as import('./types.js').JsonObject,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    updatedBy: str(row.updated_by),
  };
}

/**
 * 邮箱连接行映射（新迁移 20261210_agent_harness 补表后实现）。
 * reply_address / last_inbound_count 两列由 20261211_schema_fixes.sql 补齐，
 * 此处一并映射（缺省/未写入时为 null，不省略键）。
 */
export function mapEmailConnection(row: PgRow): EmailConnection {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    provider: str(row.provider),
    domain: str(row.domain),
    primarySender: str(row.primary_sender),
    replyAddress: strOrNull(row.reply_address),
    dkimSelector: str(row.dkim_selector),
    status: str(row.status),
    dnsChecks: Array.isArray(row.dns_checks) ? row.dns_checks : [],
    dnsCheckedAt: isoOrNull(row.dns_checked_at),
    encryptedAccessToken: strOrNull(row.encrypted_access_token),
    encryptedRefreshToken: strOrNull(row.encrypted_refresh_token),
    tokenExpiresAt: isoOrNull(row.token_expires_at),
    oauthStateHash: strOrNull(row.oauth_state_hash),
    oauthStateExpiresAt: isoOrNull(row.oauth_state_expires_at),
    providerAccountId: strOrNull(row.provider_account_id),
    connectedAt: isoOrNull(row.connected_at),
    lastError: strOrNull(row.last_error),
    syncCursor: strOrNull(row.sync_cursor),
    lastSyncAt: isoOrNull(row.last_sync_at),
    lastInboundCount: row.last_inbound_count === null || row.last_inbound_count === undefined ? null : Number(row.last_inbound_count),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapSocialAccount(row: PgRow): SocialAccount {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    platform: str(row.platform),
    displayName: str(row.display_name),
    externalPageId: str(row.external_page_id),
    connectionPath: str(row.connection_path),
    tokenEncrypted: str(row.token_encrypted),
    tokenExpiresAt: row.token_expires_at ? iso(row.token_expires_at) : null,
    capabilities: (row.capabilities ?? {}) as Record<string, boolean>,
    status: str(row.status),
    lastError: str(row.last_error),
    lastVerifiedAt: row.last_verified_at ? iso(row.last_verified_at) : null,
    createdBy: str(row.created_by),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapSocialPost(row: PgRow): SocialPost {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    accountId: str(row.account_id),
    contentProjectId: strOrNull(row.content_project_id),
    body: str(row.body),
    linkUrl: str(row.link_url),
    mediaAssetIds: strArray(row.media_asset_ids),
    scheduledAt: row.scheduled_at ? iso(row.scheduled_at) : null,
    timezone: str(row.timezone),
    status: str(row.status),
    reviewedBy: strOrNull(row.reviewed_by),
    reviewedAt: row.reviewed_at ? iso(row.reviewed_at) : null,
    publishAttempts: Number(row.publish_attempts ?? 0),
    lastError: str(row.last_error),
    externalPostId: str(row.external_post_id),
    publishedAt: row.published_at ? iso(row.published_at) : null,
    createdBy: str(row.created_by),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function mapSocialPostMetric(row: PgRow): SocialPostMetric {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    postId: str(row.post_id),
    fetchedAt: iso(row.fetched_at),
    impressions: Number(row.impressions ?? 0),
    engagedUsers: Number(row.engaged_users ?? 0),
  };
}

export function mapSocialComment(row: PgRow): SocialComment {
  return {
    id: str(row.id),
    tenantId: str(row.tenant_id),
    companyId: str(row.company_id),
    accountId: str(row.account_id),
    postId: str(row.post_id),
    externalCommentId: str(row.external_comment_id),
    authorName: str(row.author_name),
    authorExternalId: str(row.author_external_id),
    body: str(row.body),
    occurredAt: row.occurred_at ? iso(row.occurred_at) : null,
    claimedCustomerId: strOrNull(row.claimed_customer_id),
    claimedAt: row.claimed_at ? iso(row.claimed_at) : null,
    claimedBy: strOrNull(row.claimed_by),
    createdAt: iso(row.created_at),
  };
}
