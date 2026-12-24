import { requestsNoContact } from './contact-policy.js';
import { openWorkspace } from './registration.js';
/**
 * MemoryRepository —— 旧系统 memory-repository.js 的逐方法 TypeScript 移植。
 *
 * 语义 1:1（含以下刻意保留的行为）：
 * - 乐观并发错误 MEMORY_CHANGED / MEMORY_REPLACED（addMemory）；
 *   邀请无效抛纯 Error('INVITATION_INVALID') —— 路由层按 message 识别，不得改为 AppError；
 * - 画像与事实主张初始状态为 'PENDING'（与 Postgres 实现的 'DRAFT' 分歧，旧系统原样）；
 * - createDiscoveryJob 按 dedupeKey 全租户去重；重复线索不回写证据/联系人，仅返回带新 jobId 的副本；
 * - createConversationMessage 对最新入站消息联动：会话状态、回复草稿 SUPERSEDED、跟进计划 CANCELLED；
 * - 跨租户访问一律返回 null / 空数组。
 */
import { randomUUID } from 'node:crypto';
import { AppError, notFound } from '@firefly/shared';
import {
  verificationTaskInputs,
  addMemory,
  attachContactSources,
  contactsToCollect,
  domainKey,
  intakeRows,
  withOrigin,
} from './customer-intake.js';
import { duplicateOfDecided, inheritedReview, normalizedFactText, sameFactSlot } from './profile-facts.js';
import type {
  PlatformTenantDetail,
  PlatformTenantSummary,
  AcceptInvitationInput,
  AppendAuditInput,
  AuditEvent,
  Claim,
  ClaimApproval,
  CollectLeadsResult,
  Company,
  ContentAsset,
  ContentProject,
  SocialAccount,
  SocialPost,
  SocialPostPatch,
  SocialPostMetric,
  SocialComment,
  UpsertSocialCommentInput,
  CreateSocialAccountInput,
  CreateSocialPostInput,
  Conversation,
  ConversationMessage,
  CreateCompanyInput,
  CreateContentAssetInput,
  CreateContentProjectInput,
  CreateConversationMessageInput,
  CreateCustomerChannelInput,
  CreateDiscoveryJobInput,
  CreateFollowUpPlanInput,
  CreateInvitationInput,
  CreateMarketAnalysisInput,
  CreateOpportunityInput,
  CreateOpportunityTaskInput,
  CreateOutreachDraftInput,
  CreateProfileInput,
  CreateQuoteVersionInput,
  CreateQuoteVersionResult,
  CreateReplyDraftInput,
  CreateReviewSnapshotInput,
  CreateSourceInput,
  CreateTradeDocumentInput,
  Customer,
  CustomerChannel,
  CustomerMemoryEntry,
  CustomerMemoryEntryInput,
  CustomerTask,
  DiscoveryJob,
  DiscoveryLeadMatch,
  DiscoveryLeadSearch,
  DraftTransitionPatch,
  EmailConnection,
  FollowUpPlan,
  HealthStatus,
  IntakeResultItem,
  IntakeRowInput,
  JsonObject,
  LeadCompany,
  LeadEvidence,
  MarketAnalysis,
  MarketEvidence,
  Opportunity,
  OpportunityTask,
  Principal,
  ProfileVersion,
  QuoteVersion,
  Registration,
  RegisterTenantOwnerInput,
  ReplyDraft,
  Repository,
  ResearchOrigin,
  ReviewAction,
  ReviewSnapshot,
  SourceChunk,
  SourceDocument,
  Tenant,
  TenantInvitation,
  TenantMember,
  TradeDocument,
  UpdateConversationPatch,
  UpdateCustomerPatch,
  UpdateEmailConnectionPatch,
  UpdateOpportunityPatch,
  UpsertEmailConnectionInput,
  WorkspaceRecord,
  AuthIdentity,
  OutreachDraft,
  TenantEmergencyStop,
} from './types.js';

const now = () => new Date().toISOString();

/** 归一化时间字符串为 ISO 毫秒形式（对齐 PG timestamptz 按时刻值存储/比较的语义）。 */
const canonicalIso = (value: string) => new Date(value).toISOString();

export class MemoryRepository implements Repository {
  tenants = new Map<string, Tenant>();
  tenantEmergencyStops = new Map<string, TenantEmergencyStop>();
  members = new Map<string, TenantMember>();
  identities = new Map<string, AuthIdentity>();
  invitations = new Map<string, TenantInvitation>();
  companies = new Map<string, Company>();
  sources = new Map<string, SourceDocument>();
  chunks = new Map<string, SourceChunk>();
  profiles = new Map<string, ProfileVersion>();
  claims = new Map<string, Claim>();
  /** 对齐 PG claim_approvals 表：decideClaim 命中时追加，实例级暴露（同 audits 模式）。 */
  claimApprovals: ClaimApproval[] = [];
  quoteVersions = new Map<string, { tenantId: string; companyId: string; requestHash: string; version: QuoteVersion }>();
  tradeDocuments = new Map<string, TradeDocument>();
  marketAnalyses = new Map<string, MarketAnalysis>();
  marketEvidence = new Map<string, MarketEvidence>();
  discoveryJobs = new Map<string, DiscoveryJob>();
  leads = new Map<string, LeadCompany>();
  private jobLeadSnapshots = new Map<string, LeadCompany[]>();
  customers = new Map<string, Customer>();
  customerTasks = new Map<string, CustomerTask>();
  customerChannels = new Map<string, CustomerChannel>();
  outreachDrafts = new Map<string, OutreachDraft>();
  emailConnections = new Map<string, EmailConnection>();
  workspaceRecords = new Map<string, WorkspaceRecord>();
  conversations = new Map<string, Conversation>();
  conversationMessages = new Map<string, ConversationMessage>();
  replyDrafts = new Map<string, ReplyDraft>();
  followUpPlans = new Map<string, FollowUpPlan>();
  opportunities = new Map<string, Opportunity>();
  opportunityTasks = new Map<string, OpportunityTask>();
  reviewSnapshots = new Map<string, ReviewSnapshot>();
  reviewActions = new Map<string, ReviewAction>();
  contentAssets = new Map<string, ContentAsset>();
  contentProjects = new Map<string, ContentProject>();
  socialAccounts = new Map<string, SocialAccount>();
  socialPosts = new Map<string, SocialPost>();
  socialPostMetrics: SocialPostMetric[] = [];
  socialComments = new Map<string, SocialComment>();
  audits: AuditEvent[] = [];

  private queued = Promise.resolve();
  async atomic<T>(_principal: Principal, _key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queued;
    let finish!: () => void;
    this.queued = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await previous;
    const copies = Object.values(this)
      .filter((v): v is Map<unknown, unknown> => v instanceof Map)
      .map((map) => ({ map, copy: new Map(map) }));
    const auditLength = this.audits.length;
    try {
      return await work();
    } catch (error) {
      for (const { map, copy } of copies) {
        map.clear();
        for (const [k, v] of copy) map.set(k, v);
      }
      this.audits.length = auditLength;
      throw error;
    } finally {
      finish();
    }
  }

  async listReachableCustomerIds(p: Principal, companyId: string): Promise<string[]> {
    const types = new Set(['EMAIL', 'WHATSAPP', 'FACEBOOK', 'LINKEDIN']);
    return [
      ...new Set(
        [...this.customerChannels.values()]
          .filter(
            (ch) =>
              ch.tenantId === p.tenantId && ch.companyId === companyId && types.has(ch.type) && ch.verificationStatus !== 'UNVERIFIED',
          )
          .map((ch) => ch.customerId),
      ),
    ];
  }

  async listWorkspaceRecords(p: Principal, companyId: string, kind: string, prefix = ''): Promise<WorkspaceRecord[]> {
    return [...this.workspaceRecords.values()]
      .filter((row) => row.tenantId === p.tenantId && row.companyId === companyId && row.kind === kind && row.recordKey.startsWith(prefix))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  async updateWorkspaceRecord(
    p: Principal,
    companyId: string,
    kind: string,
    recordKey: string,
    change: JsonObject,
  ): Promise<WorkspaceRecord> {
    const key = [p.tenantId, companyId, kind, recordKey].join('/');
    const previous = this.workspaceRecords.get(key);
    const stamp = now();
    const row: WorkspaceRecord = {
      id: previous?.id || randomUUID(),
      tenantId: p.tenantId,
      companyId,
      kind,
      recordKey,
      data: { ...previous?.data, ...change },
      createdAt: previous?.createdAt || stamp,
      updatedAt: stamp,
      updatedBy: p.userId,
    };
    this.workspaceRecords.set(key, row);
    return row;
  }

  async mutateWorkspaceRecord(
    p: Principal,
    companyId: string,
    kind: string,
    recordKey: string,
    mutate: (current: JsonObject | null) => JsonObject | null | undefined,
  ): Promise<'written' | 'noop'> {
    const key = [p.tenantId, companyId, kind, recordKey].join('/');
    const previous = this.workspaceRecords.get(key);
    const next = mutate(previous?.data ? (JSON.parse(JSON.stringify(previous.data)) as JsonObject) : null);
    if (!next) return 'noop';
    const stamp = now();
    this.workspaceRecords.set(key, {
      id: previous?.id || randomUUID(),
      tenantId: p.tenantId,
      companyId,
      kind,
      recordKey,
      data: next,
      createdAt: previous?.createdAt || stamp,
      updatedAt: stamp,
      updatedBy: p.userId,
    });
    return 'written';
  }

  async writeWorkspaceRevision(
    p: Principal,
    companyId: string,
    kind: string,
    key: string,
    expectedRevision: number,
    data: JsonObject,
  ): Promise<WorkspaceRecord | null> {
    const previous = this.workspaceRecords.get([p.tenantId, companyId, kind, key].join('/'));
    if ((previous ? previous.data['revision'] : 0) !== expectedRevision) return null;
    return this.updateWorkspaceRecord(p, companyId, kind, key, { ...data, revision: expectedRevision + 1 });
  }

  async checkHealth(): Promise<HealthStatus> {
    return { ok: true, storage: 'memory', detail: 'in-process repository is ready' };
  }

  async bootstrapPrincipal(principal: Principal, tenantName: string): Promise<void> {
    if (!this.tenants.has(principal.tenantId))
      this.tenants.set(principal.tenantId, {
        id: principal.tenantId,
        name: tenantName,
        slug: `tenant-${principal.tenantId.slice(0, 8)}`,
        createdAt: now(),
      });
    if (!this.members.has(principal.userId))
      this.members.set(principal.userId, {
        id: principal.userId,
        tenantId: principal.tenantId,
        email: principal.email.toLowerCase(),
        displayName: principal.email.split('@')[0]!,
        role: principal.role,
        status: 'ACTIVE',
        createdAt: now(),
      });
  }

  async registerTenantOwner(input: RegisterTenantOwnerInput): Promise<Registration> {
    const email = input.email.toLowerCase();
    if (this.identities.has(email)) throw new Error('AUTH_EMAIL_EXISTS');
    const tenant: Tenant = { id: randomUUID(), name: input.tenantName, slug: `tenant-${randomUUID().slice(0, 8)}`, createdAt: now() };
    const member: TenantMember = {
      id: randomUUID(),
      tenantId: tenant.id,
      email,
      displayName: input.displayName,
      role: 'OWNER',
      status: 'ACTIVE',
      createdAt: now(),
    };
    const principal: Principal = { tenantId: tenant.id, userId: member.id, email, role: 'OWNER' };
    this.tenants.set(tenant.id, tenant);
    this.members.set(member.id, member);
    this.identities.set(email, { ...principal, passwordHash: input.passwordHash, displayName: member.displayName, status: 'ACTIVE' });
    const workspace = input.workspace && (await openWorkspace(this, principal, input.tenantName));
    return { principal, tenant, member, ...(workspace ? { workspace } : {}) };
  }

  async findAuthIdentity(email: string): Promise<AuthIdentity | null> {
    return this.identities.get(email.toLowerCase()) ?? null;
  }

  async getTenant(principal: Principal): Promise<Tenant | null> {
    return this.tenants.get(principal.tenantId) ?? null;
  }

  async listTenantMembers(principal: Principal): Promise<TenantMember[]> {
    return [...this.members.values()]
      .filter((x) => x.tenantId === principal.tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  // ---- 平台运营后台（跨租户视图；内存实现无计量数据时按零值诚实呈现）----

  private lastLogins = new Map<string, string>();

  async platformListTenants(): Promise<PlatformTenantSummary[]> {
    return [...this.tenants.values()]
      .map((tenant) => {
        const members = [...this.members.values()].filter((x) => x.tenantId === tenant.id);
        const loginTimes = members.map((m) => this.lastLogins.get(m.id)).filter((x): x is string => Boolean(x));
        return {
          id: tenant.id,
          name: tenant.name,
          slug: tenant.slug,
          createdAt: tenant.createdAt,
          status: tenant.status ?? 'ACTIVE',
          statusNote: tenant.statusNote ?? null,
          statusChangedAt: tenant.statusChangedAt ?? null,
          userCount: members.length,
          companyCount: [...this.companies.values()].filter((x) => x.tenantId === tenant.id).length,
          balanceCents: 0,
          spentCents: 0,
          lastActiveAt: loginTimes.sort().at(-1) ?? null,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async platformGetTenantDetail(tenantId: string): Promise<PlatformTenantDetail | null> {
    const summaries = await this.platformListTenants();
    const tenant = summaries.find((x) => x.id === tenantId);
    if (!tenant) return null;
    const members = [...this.members.values()]
      .filter((x) => x.tenantId === tenantId)
      .map((x) => ({
        id: x.id,
        email: x.email,
        displayName: x.displayName,
        role: x.role,
        status: x.status,
        createdAt: x.createdAt,
        lastLoginAt: this.lastLogins.get(x.id) ?? null,
      }));
    return {
      tenant,
      members,
      companies: [...this.companies.values()]
        .filter((x) => x.tenantId === tenantId)
        .map((x) => ({ id: x.id, name: x.displayName || x.legalName, createdAt: x.createdAt, customerCount: 0 })),
      usageByCapability: [],
    };
  }

  async platformSetTenantStatus(tenantId: string, status: 'ACTIVE' | 'DISABLED', note?: string): Promise<void> {
    const tenant = this.tenants.get(tenantId);
    if (!tenant) return;
    this.tenants.set(tenantId, { ...tenant, status, statusNote: note ?? null, statusChangedAt: now() });
  }

  async platformSetUserStatus(userId: string, status: 'ACTIVE' | 'DISABLED', _note?: string): Promise<void> {
    const member = this.members.get(userId);
    if (!member) return;
    this.members.set(userId, { ...member, status });
    for (const [email, identity] of this.identities.entries()) {
      if (identity.userId === userId) this.identities.set(email, { ...identity, status });
    }
  }

  async platformDeleteTenant(tenantId: string): Promise<void> {
    // 与 PG 级联同语义：凡 value 带 tenantId 的 Map 条目全部清除
    // （沿用事务快照的 Object.values(this) 遍历先例）；身份表按成员
    // userId 清除（键是邮箱、值无 tenantId）；审计流按 tenantId 过滤——
    // 操作员在他自己租户流里写下的删除审计天然存活，与生产语义一致。
    const memberIds = new Set([...this.members.values()].filter((m) => m.tenantId === tenantId).map((m) => m.id));
    for (const value of Object.values(this)) {
      if (!(value instanceof Map)) continue;
      for (const [key, row] of value) {
        if ((row as { tenantId?: string }).tenantId === tenantId) value.delete(key);
      }
    }
    for (const [email, identity] of this.identities.entries()) {
      if (memberIds.has(identity.userId)) this.identities.delete(email);
    }
    this.audits = this.audits.filter((event) => event.tenantId !== tenantId);
    this.tenants.delete(tenantId);
  }

  async platformListUsers(search?: string): Promise<import('./types.js').PlatformUserRow[]> {
    const needle = search?.trim().toLowerCase() ?? '';
    return [...this.members.values()]
      .filter((m) => !needle || m.email.toLowerCase().includes(needle) || m.displayName.toLowerCase().includes(needle))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 500)
      .map((m) => {
        const tenant = this.tenants.get(m.tenantId);
        return {
          id: m.id,
          email: m.email,
          displayName: m.displayName,
          role: m.role,
          status: m.status,
          tenantId: m.tenantId,
          tenantName: tenant?.name ?? '(已删租户)',
          tenantStatus: tenant?.status ?? 'ACTIVE',
          createdAt: m.createdAt,
          lastLoginAt: this.lastLogins.get(m.id) ?? null,
        };
      });
  }

  async platformSetUserPassword(userId: string, passwordHash: string): Promise<void> {
    // 内存模型 members 不持密码（散列只在 identities——与 PG users.password_hash
    // 双写语义等效：登录核验走的是 identities）。
    for (const [email, identity] of this.identities.entries()) {
      if (identity.userId === userId) this.identities.set(email, { ...identity, passwordHash });
    }
  }

  async platformDeleteUser(userId: string): Promise<void> {
    this.members.delete(userId);
    for (const [email, identity] of this.identities.entries()) {
      if (identity.userId === userId) this.identities.delete(email);
    }
  }

  async getAuthAccountStatus(userId: string): Promise<{ userStatus: string; tenantId: string; tenantStatus: string } | null> {
    const member = this.members.get(userId);
    if (!member) return null;
    const tenant = this.tenants.get(member.tenantId);
    return { userStatus: member.status, tenantId: member.tenantId, tenantStatus: tenant?.status ?? 'ACTIVE' };
  }

  async touchLastLogin(userId: string): Promise<void> {
    this.lastLogins.set(userId, now());
  }

  async createInvitation(principal: Principal, input: CreateInvitationInput): Promise<TenantInvitation> {
    const item: TenantInvitation = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      email: input.email.toLowerCase(),
      role: input.role,
      status: 'PENDING',
      expiresAt: input.expiresAt,
      invitedBy: principal.userId,
      createdAt: now(),
      tokenHash: input.tokenHash,
    };
    this.invitations.set(item.id, item);
    return item;
  }

  async findInvitationByTokenHash(tokenHash: string): Promise<TenantInvitation | null> {
    const item = [...this.invitations.values()].find((x) => x.tokenHash === tokenHash);
    if (!item) return null;
    return new Date(item.expiresAt).getTime() <= Date.now() && item.status === 'PENDING' ? { ...item, status: 'EXPIRED' } : item;
  }

  async acceptInvitation(input: AcceptInvitationInput): Promise<{ principal: Principal; member: TenantMember }> {
    const item = [...this.invitations.values()].find((x) => x.tokenHash === input.tokenHash);
    if (!item || item.status !== 'PENDING' || new Date(item.expiresAt).getTime() <= Date.now()) throw new Error('INVITATION_INVALID');
    if (this.identities.has(item.email)) throw new Error('AUTH_EMAIL_EXISTS');
    const member: TenantMember = {
      id: randomUUID(),
      tenantId: item.tenantId,
      email: item.email,
      displayName: input.displayName,
      role: item.role,
      status: 'ACTIVE',
      createdAt: now(),
    };
    const principal: Principal = { tenantId: item.tenantId, userId: member.id, email: member.email, role: member.role };
    this.members.set(member.id, member);
    this.identities.set(member.email, {
      ...principal,
      passwordHash: input.passwordHash,
      displayName: member.displayName,
      status: 'ACTIVE',
    });
    this.invitations.set(item.id, { ...item, status: 'ACCEPTED' });
    return { principal, member };
  }

  async createCompany(principal: Principal, input: CreateCompanyInput): Promise<Company> {
    const existing = input.id ? this.companies.get(input.id) : undefined;
    if (existing) {
      if (existing.tenantId !== principal.tenantId) throw notFound('企业');
      return existing;
    }
    const company: Company = {
      id: input.id ?? randomUUID(),
      tenantId: principal.tenantId,
      legalName: input.legalName,
      displayName: input.displayName,
      createdAt: now(),
      ...(input.countryCode ? { countryCode: input.countryCode } : {}),
      ...(input.industry ? { industry: input.industry } : {}),
      ...(input.websiteUrl ? { websiteUrl: input.websiteUrl } : {}),
      ...(input.foreignTradeName ? { foreignTradeName: input.foreignTradeName } : {}),
    };
    this.companies.set(company.id, company);
    return company;
  }

  async updateCompanyRegistry(
    principal: Principal,
    companyId: string,
    patch: { foreignTradeName?: string | null },
  ): Promise<Company | null> {
    const company = this.companies.get(companyId);
    if (!company || company.tenantId !== principal.tenantId) return null;
    const updated: Company = { ...company, foreignTradeName: patch.foreignTradeName ?? null };
    this.companies.set(companyId, updated);
    return updated;
  }

  async getCompany(principal: Principal, companyId: string): Promise<Company | null> {
    const company = this.companies.get(companyId);
    return company?.tenantId === principal.tenantId ? company : null;
  }

  async listCompanies(principal: Principal): Promise<Company[]> {
    return [...this.companies.values()].filter((item) => item.tenantId === principal.tenantId);
  }

  async getEmailConnection(principal: Principal, companyId: string): Promise<EmailConnection | null> {
    return [...this.emailConnections.values()].find((item) => item.tenantId === principal.tenantId && item.companyId === companyId) ?? null;
  }

  async upsertEmailConnection(principal: Principal, input: UpsertEmailConnectionInput): Promise<EmailConnection> {
    const existing = await this.getEmailConnection(principal, input.companyId);
    const timestamp = now();
    const item = {
      ...(existing ?? {}),
      ...input,
      id: existing?.id ?? randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    } as EmailConnection;
    this.emailConnections.set(item.id, item);
    return item;
  }

  async findEmailConnectionByOAuthStateHash(stateHash: string): Promise<EmailConnection | null> {
    return [...this.emailConnections.values()].find((item) => item.oauthStateHash === stateHash) ?? null;
  }

  async updateEmailConnectionInternal(connectionId: string, patch: UpdateEmailConnectionPatch): Promise<EmailConnection | null> {
    const existing = this.emailConnections.get(connectionId);
    if (!existing) return null;
    const updated = { ...existing, ...patch, updatedAt: now() };
    this.emailConnections.set(connectionId, updated);
    return updated;
  }

  async createSource(principal: Principal, input: CreateSourceInput, contents: string[]): Promise<SourceDocument> {
    const duplicate = [...this.sources.values()].find(
      (item) => item.tenantId === principal.tenantId && item.companyId === input.companyId && item.sha256 === input.sha256,
    );
    if (duplicate) return duplicate;
    const source: SourceDocument = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      kind: input.kind,
      title: input.title,
      mimeType: input.mimeType,
      sha256: input.sha256,
      extractedText: input.extractedText,
      status: 'READY',
      version: 1,
      createdAt: now(),
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
      ...(input.storageKey ? { storageKey: input.storageKey } : {}),
      ...(input.parseWarnings?.length ? { parseWarnings: [...input.parseWarnings] } : {}),
    };
    this.sources.set(source.id, source);
    contents.forEach((content, ordinal) => {
      const chunk: SourceChunk = {
        id: randomUUID(),
        tenantId: principal.tenantId,
        companyId: input.companyId,
        sourceId: source.id,
        ordinal,
        content,
        tokenEstimate: Math.ceil(content.length / 3),
      };
      this.chunks.set(chunk.id, chunk);
    });
    return source;
  }

  async listPurchaseDocuments(p: Principal, companyId: string) {
    const pattern =
      /(采购历史|历史采购|采购记录|进口记录|提单记录|贸易记录|交易记录|采购合同|purchase[ _-]?(history|records?)|shipments?|trade[ _-]?records?|bill[ _-]?of[ _-]?lading|customs[ _-]?records?).*[.](csv|tsv|json|xlsx|txt)$/i;
    return (await this.listSources(p, companyId))
      .filter((s) => s.status === 'READY' && pattern.test(s.title) && !/模板|演示|测试|demo|sample|test/i.test(s.title))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 10)
      .map((s) => ({ id: s.id, title: s.title, text: s.extractedText }));
  }

  async listAwardDocuments(p: Principal, companyId: string) {
    return (await this.listSources(p, companyId))
      .filter((s) => s.status === 'READY')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((s) => ({ url: s.sourceUrl || s.extractedText.split(/\r?\n/, 1)[0]?.trim() || '', text: s.extractedText.slice(0, 250000) }))
      .filter((s) => /^https:\/\/dauthau\.(anovatech\.vn\/goi-thau\/|asia\/ketqua)/.test(s.url))
      .slice(0, 12);
  }

  async listSources(principal: Principal, companyId: string): Promise<SourceDocument[]> {
    return [...this.sources.values()].filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId);
  }

  async listSourceIndex(p: Principal, companyId: string) {
    return (await this.listSources(p, companyId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ id, kind, status, title }) => ({ id, kind, status, title }));
  }

  async findSourcePassages(p: Principal, companyId: string, sourceIds: string[], terms: string[], limit: number) {
    const ids = new Set(sourceIds);
    const sources = (await this.listSourceIndex(p, companyId)).filter((s) => s.status === 'READY' && ids.has(s.id));
    const rank = new Map(sources.map((source, i) => [source.id, i]));
    return (await this.listSourceChunks(p, companyId))
      .filter((c) => rank.has(c.sourceId))
      .map((c) => {
        const content = c.content.toLowerCase();
        const score = terms.reduce((sum, term, i) => sum + (content.includes(term.toLowerCase()) ? (i === 0 ? terms.length : 1) : 0), 0);
        return { c, score };
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || rank.get(a.c.sourceId)! - rank.get(b.c.sourceId)! || a.c.ordinal - b.c.ordinal)
      .slice(0, limit)
      .map((row) => row.c);
  }

  async listSourceChunks(principal: Principal, companyId: string): Promise<SourceChunk[]> {
    return [...this.chunks.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId)
      .sort((a, b) => a.ordinal - b.ordinal);
  }

  async createProfile(principal: Principal, input: CreateProfileInput): Promise<{ profile: ProfileVersion; claims: Claim[] }> {
    const existing = input.id ? this.profiles.get(input.id) : undefined;
    if (existing) {
      if (existing.tenantId !== principal.tenantId || existing.companyId !== input.companyId) throw notFound('企业画像');
      return { profile: existing, claims: await this.listClaims(principal, existing.id) };
    }
    const version =
      Math.max(
        0,
        ...[...this.profiles.values()]
          .filter((item) => item.tenantId === principal.tenantId && item.companyId === input.companyId)
          .map((item) => item.version),
      ) + 1;
    const prior = this.claimHistory(principal, input.companyId);
    const profile: ProfileVersion = {
      id: input.id ?? randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      version,
      status: 'PENDING',
      modelProvider: input.modelProvider,
      modelName: input.modelName,
      modelMode: input.modelMode,
      profile: input.profile,
      createdAt: now(),
    };
    this.profiles.set(profile.id, profile);
    const seenLockedIds = new Set<string>();
    const claims: Claim[] = input.claims.map((item) => {
      const reviewed = inheritedReview(prior, item);
      if (reviewed?.locked) seenLockedIds.add(reviewed.id);
      // 变体判重：措辞/factKey 变体重抽既有已决事实时直接 SUPERSEDED 指回正本，不再消耗人工复核（审批漩涡根治）
      const duplicate = reviewed ? undefined : duplicateOfDecided(prior, item);
      return {
        ...item,
        id: randomUUID(),
        tenantId: principal.tenantId,
        companyId: input.companyId,
        profileVersionId: profile.id,
        category: reviewed?.locked ? reviewed.category : item.category,
        claimText: reviewed?.locked ? reviewed.claimText : item.claimText,
        sensitive: reviewed?.locked ? reviewed.sensitive : item.sensitive,
        ...(reviewed?.locked && reviewed.product ? { product: reviewed.product } : {}),
        locked: Boolean(reviewed?.locked),
        status: duplicate ? 'SUPERSEDED' : (reviewed?.status ?? 'PENDING'),
        ...(reviewed || duplicate ? { inheritedFrom: (reviewed ?? duplicate)!.id } : {}),
        createdAt: now(),
      };
    });
    const carriedKeys = new Set<string>();
    for (const prev of prior) {
      if (!prev.locked || prev.status !== 'APPROVED' || seenLockedIds.has(prev.id)) continue;
      const dedupeKey = `${prev.category}|${prev.product ?? ''}|${prev.claimText}`;
      if (carriedKeys.has(dedupeKey)) continue;
      carriedKeys.add(dedupeKey);
      claims.push({
        ...prev,
        id: randomUUID(),
        profileVersionId: profile.id,
        inheritedFrom: prev.id,
        locked: true,
        createdAt: now(),
      });
    }
    claims.forEach((claim) => this.claims.set(claim.id, claim));
    return { profile, claims };
  }

  async getLatestProfile(principal: Principal, companyId: string): Promise<ProfileVersion | null> {
    return (
      [...this.profiles.values()]
        .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId)
        .sort((a, b) => b.version - a.version)[0] ?? null
    );
  }

  async listClaims(principal: Principal, profileVersionId: string): Promise<Claim[]> {
    return [...this.claims.values()].filter((item) => item.tenantId === principal.tenantId && item.profileVersionId === profileVersionId);
  }

  private claimHistory(principal: Principal, companyId: string): Claim[] {
    return [...this.claims.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId)
      .sort(
        (a, b) =>
          (this.profiles.get(b.profileVersionId)?.version ?? 0) - (this.profiles.get(a.profileVersionId)?.version ?? 0) ||
          a.createdAt.localeCompare(b.createdAt),
      );
  }

  async listCompanyClaims(principal: Principal, companyId: string): Promise<Claim[]> {
    return this.claimHistory(principal, companyId);
  }

  async decideClaim(principal: Principal, claimId: string, decision: string, comment?: string, companyId?: string): Promise<Claim | null> {
    const claim = this.claims.get(claimId);
    if (!claim || claim.tenantId !== principal.tenantId || (companyId && companyId !== claim.companyId)) return null;
    if (claim.status === 'SUPERSEDED') throw new AppError(409, 'CLAIM_SUPERSEDED', '该事实已由后续批准的版本替代');
    if (decision === 'APPROVED' && claim.factKey) {
      const version = this.profiles.get(claim.profileVersionId)?.version ?? 0;
      const prior = this.claimHistory(principal, claim.companyId).filter(
        (item) => item.id !== claim.id && item.status === 'APPROVED' && sameFactSlot(item, claim),
      );
      if (prior.some((item) => (this.profiles.get(item.profileVersionId)?.version ?? 0) > version)) {
        throw new AppError(409, 'CLAIM_SUPERSEDED', '该事实已有更新版本，请复核最新依据');
      }
      for (const item of prior) this.claims.set(item.id, { ...item, status: 'SUPERSEDED' });
    }
    const updated = { ...claim, status: decision };
    this.claims.set(claimId, updated);
    // 对齐 Postgres 实现的 claim_approvals 行写入：只有命中本租户 claim 才记录审批。
    this.claimApprovals.push({
      id: randomUUID(),
      tenantId: principal.tenantId,
      claimId,
      decision,
      comment: comment ?? null,
      decidedBy: principal.userId,
      decidedAt: now(),
    });
    return updated;
  }

  async updateClaim(
    principal: Principal,
    companyId: string,
    claimId: string,
    patch: import('./types.js').UpdateClaimInput,
  ): Promise<Claim | null> {
    const existing = this.claims.get(claimId);
    if (!existing || existing.tenantId !== principal.tenantId || existing.companyId !== companyId) return null;
    if (existing.status === 'SUPERSEDED') throw new AppError(409, 'CLAIM_SUPERSEDED', '该事实已由后续批准的版本替代');
    const updated: Claim = {
      ...existing,
      ...(patch.claimText !== undefined ? { claimText: patch.claimText.trim() } : {}),
      ...(patch.category !== undefined ? { category: patch.category.trim() } : {}),
      ...(patch.sensitive !== undefined ? { sensitive: patch.sensitive } : {}),
      ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
    };
    if (patch.product !== undefined) {
      if (patch.product?.trim()) updated.product = patch.product.trim();
      else delete updated.product;
    }
    this.claims.set(claimId, updated);
    return updated;
  }

  async createMarketAnalysis(
    principal: Principal,
    input: CreateMarketAnalysisInput,
  ): Promise<{ analysis: MarketAnalysis; evidence: MarketEvidence[] }> {
    const existing = input.id ? this.marketAnalyses.get(input.id) : undefined;
    if (existing?.tenantId === principal.tenantId && existing.companyId === input.companyId) {
      return { analysis: existing, evidence: await this.listMarketEvidence(principal, existing.id) };
    }
    const version =
      Math.max(
        0,
        ...[...this.marketAnalyses.values()]
          .filter((item) => item.tenantId === principal.tenantId && item.companyId === input.companyId)
          .map((item) => item.version),
      ) + 1;
    const analysis: MarketAnalysis = {
      id: input.id ?? randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      profileVersionId: input.profileVersionId,
      version,
      status: 'COMPLETED',
      modelProvider: input.modelProvider,
      modelName: input.modelName,
      modelMode: input.modelMode,
      scope: input.scope,
      analysis: input.analysis,
      createdAt: now(),
    };
    this.marketAnalyses.set(analysis.id, analysis);
    const evidence: MarketEvidence[] = input.evidence.map((item) => ({
      ...item,
      id: randomUUID(),
      tenantId: principal.tenantId,
      marketAnalysisId: analysis.id,
      accessedAt: now(),
    }));
    evidence.forEach((item) => this.marketEvidence.set(item.id, item));
    return { analysis, evidence };
  }

  async createTradeDocument(principal: Principal, companyId: string, document: CreateTradeDocumentInput): Promise<TradeDocument> {
    const key = principal.tenantId + ':' + companyId + ':' + document.key;
    if (this.tradeDocuments.has(key)) return this.tradeDocuments.get(key)!;
    const row = {
      ...document,
      id: randomUUID(),
      tenantId: principal.tenantId,
      companyId,
      createdAt: now(),
      createdBy: principal.userId,
    } as TradeDocument;
    this.tradeDocuments.set(key, row);
    return row;
  }

  async listTradeDocuments(principal: Principal, companyId: string, versionId: string): Promise<TradeDocument[]> {
    return [...this.tradeDocuments.values()].filter(
      (d) => d.tenantId === principal.tenantId && d.companyId === companyId && d.versionId === versionId,
    );
  }

  async createQuoteVersion({
    tenantId,
    companyId,
    actorId,
    idempotencyKey,
    requestHash,
    candidate,
  }: CreateQuoteVersionInput): Promise<CreateQuoteVersionResult> {
    const key = tenantId + ':' + companyId + ':' + idempotencyKey;
    const found = this.quoteVersions.get(key);
    if (found) {
      if (found.requestHash !== requestHash) throw Object.assign(new Error('请求内容已变化，请重新提交'), { statusCode: 409 });
      return { version: found.version, replayed: true };
    }
    const versions = [...this.quoteVersions.values()].filter((x) => x.tenantId === tenantId && x.companyId === companyId);
    const version = { ...candidate, revision: versions.length + 1, createdBy: actorId } as QuoteVersion;
    this.quoteVersions.set(key, { tenantId, companyId, requestHash, version });
    return { version, replayed: false };
  }

  async listQuoteVersions(tenantId: string, companyId: string): Promise<QuoteVersion[]> {
    return [...this.quoteVersions.values()]
      .filter((x) => x.tenantId === tenantId && x.companyId === companyId)
      .map((x) => x.version)
      .sort((a, b) => b.revision - a.revision);
  }

  async listMarketAnalyses(principal: Principal, companyId: string): Promise<MarketAnalysis[]> {
    return [...this.marketAnalyses.values()]
      .filter((row) => row.tenantId === principal.tenantId && row.companyId === companyId)
      .sort((a, b) => b.version - a.version);
  }

  async getMarketAnalysis(principal: Principal, companyId: string, id: string): Promise<MarketAnalysis | null> {
    const row = this.marketAnalyses.get(id);
    return row?.tenantId === principal.tenantId && row.companyId === companyId ? row : null;
  }

  async getProfileVersion(principal: Principal, companyId: string, id: string): Promise<ProfileVersion | null> {
    const row = this.profiles.get(id);
    return row?.tenantId === principal.tenantId && row.companyId === companyId ? row : null;
  }

  async getLatestMarketAnalysis(principal: Principal, companyId: string): Promise<MarketAnalysis | null> {
    return (
      [...this.marketAnalyses.values()]
        .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId)
        .sort((a, b) => b.version - a.version)[0] ?? null
    );
  }

  async listMarketEvidence(principal: Principal, marketAnalysisId: string): Promise<MarketEvidence[]> {
    return [...this.marketEvidence.values()].filter(
      (item) => item.tenantId === principal.tenantId && item.marketAnalysisId === marketAnalysisId,
    );
  }

  async createDiscoveryJob(principal: Principal, input: CreateDiscoveryJobInput): Promise<{ job: DiscoveryJob; leads: LeadCompany[] }> {
    const existing = input.id ? this.discoveryJobs.get(input.id) : undefined;
    if (existing?.tenantId === principal.tenantId && existing.companyId === input.companyId) {
      return { job: existing, leads: await this.listDiscoveryLeads(principal, existing.id) };
    }
    const jobId = input.id ?? randomUUID();
    const accepted: LeadCompany[] = [];
    const seen = new Set<string>();
    for (const candidate of input.leads) {
      if (seen.has(candidate.dedupeKey)) continue;
      seen.add(candidate.dedupeKey);
      const existing = [...this.leads.values()].find(
        (item) => item.tenantId === principal.tenantId && item.dedupeKey === candidate.dedupeKey,
      );
      const leadId = existing?.id ?? randomUUID();
      const lead: LeadCompany = {
        ...candidate,
        id: leadId,
        tenantId: principal.tenantId,
        discoveryJobId: jobId,
        status: 'CANDIDATE',
        createdAt: now(),
        evidence: candidate.evidence.map((item) => ({
          ...item,
          id: randomUUID(),
          tenantId: principal.tenantId,
          leadId,
          accessedAt: item.accessedAt ?? now(),
        })),
        contacts: candidate.contacts.map((item) => ({ ...item, id: randomUUID(), tenantId: principal.tenantId, leadId })),
      } as LeadCompany;
      if (!existing) this.leads.set(lead.id, lead);
      accepted.push(lead);
    }
    const job: DiscoveryJob = {
      id: jobId,
      tenantId: principal.tenantId,
      companyId: input.companyId,
      marketAnalysisId: input.marketAnalysisId,
      mode: input.mode,
      status: 'COMPLETED',
      criteria: input.criteria,
      targetCount: input.targetCount,
      resultCount: accepted.length,
      modelProvider: input.modelProvider,
      modelName: input.modelName,
      modelMode: input.modelMode,
      createdAt: now(),
    };
    this.discoveryJobs.set(job.id, job);
    this.jobLeadSnapshots.set(job.id, accepted);
    return { job, leads: accepted };
  }

  async getDiscoveryJob(principal: Principal, jobId: string): Promise<DiscoveryJob | null> {
    const job = this.discoveryJobs.get(jobId);
    return job?.tenantId === principal.tenantId ? job : null;
  }

  async getLeadEvidence(principal: Principal, leadId: string, companyId?: string): Promise<LeadEvidence[]> {
    if (companyId) {
      for (const job of await this.listCompanyDiscoveryJobs(principal, companyId)) {
        const snapshot = this.jobLeadSnapshots.get(job.id)?.find((lead) => lead.id === leadId);
        if (snapshot) return snapshot.evidence;
      }
      return [];
    }
    const lead = this.leads.get(leadId);
    return lead?.tenantId === principal.tenantId ? lead.evidence : [];
  }

  async listDiscoveryLeads(principal: Principal, jobId: string): Promise<LeadCompany[]> {
    const job = await this.getDiscoveryJob(principal, jobId);
    if (!job) return [];
    return this.jobLeadSnapshots.get(jobId) ?? [];
  }

  async listCompanyDiscoveryJobs(principal: Principal, companyId: string): Promise<DiscoveryJob[]> {
    return [...this.discoveryJobs.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async knownBuyerIdentities(p: Principal, companyId: string, country: string) {
    const prior = (await this.listCustomers(p, companyId))
      .filter((c) => c.countryCode === country)
      .map(({ legalName, domain }) => ({ legalName, domain }));
    for (const job of await this.listCompanyDiscoveryJobs(p, companyId)) {
      if (job.status !== 'COMPLETED') continue;
      for (const lead of await this.listDiscoveryLeads(p, job.id)) {
        if (lead.countryCode === country) prior.push({ legalName: lead.legalName, domain: lead.domain ?? null });
      }
    }
    return prior;
  }

  async searchDiscoveryLeads(principal: Principal, companyId: string, search: DiscoveryLeadSearch): Promise<DiscoveryLeadMatch[]> {
    const query = normalizedFactText(search.query ?? '');
    const domain = domainKey(query) || query;
    const productFilter = normalizedFactText(search.product ?? '');
    const jobs = (await this.listCompanyDiscoveryJobs(principal, companyId)).sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    const matches = new Map<string, DiscoveryLeadMatch>();
    for (const job of jobs) {
      if (job.status !== 'COMPLETED' || (search.reportId && job.marketAnalysisId !== search.reportId)) continue;
      const report = await this.getMarketAnalysis(principal, companyId, job.marketAnalysisId);
      if (!report) continue;
      const product = String(job.criteria['product'] ?? report.scope['product'] ?? '');
      if (productFilter && normalizedFactText(product) !== productFilter) continue;
      for (const lead of await this.listDiscoveryLeads(principal, job.id)) {
        const matchKey = search.perProduct ? JSON.stringify([lead.id, normalizedFactText(product)]) : lead.id;
        if (matches.has(matchKey) || (search.countryCode && lead.countryCode !== search.countryCode)) continue;
        if (query && !normalizedFactText(lead.legalName).includes(query) && !lead.domain?.toLowerCase().includes(domain)) continue;
        matches.set(matchKey, { lead, reportId: job.marketAnalysisId, product, researchedAt: job.createdAt, modelMode: job.modelMode });
        if (!search.activeWithTotal && matches.size === search.limit + (search.offset ?? 0))
          return [...matches.values()].slice(search.offset ?? 0);
      }
    }
    const all = [...matches.values()].filter((m) => !search.activeWithTotal || m.lead.status !== 'REJECTED');
    const start = search.offset ?? 0;
    return all.slice(start, start + search.limit).map((m) => (search.activeWithTotal ? { ...m, total: all.length } : m));
  }

  async collectLeads(principal: Principal, companyId: string, leadIds: string[], origin: ResearchOrigin): Promise<CollectLeadsResult> {
    const jobs = [...this.discoveryJobs.values()]
      .reverse()
      .filter((job) => job.tenantId === principal.tenantId && job.companyId === companyId && (!origin || job.id === origin.jobId));
    const available = new Map<string, LeadCompany>();
    for (const job of jobs) {
      for (const lead of this.jobLeadSnapshots.get(job.id) ?? []) {
        if (!available.has(lead.id)) available.set(lead.id, lead);
      }
    }
    const selected = [...new Set(leadIds)].flatMap((id) => available.get(id) ?? []);
    let createdCount = 0;
    const result: Customer[] = [];
    const createdTasks: CustomerTask[] = [];
    for (const lead of selected) {
      const existing = [...this.customers.values()].find(
        (item) =>
          item.tenantId === principal.tenantId &&
          item.companyId === companyId &&
          (item.sourceLeadId === lead.id ||
            (item.countryCode === lead.countryCode && item.legalName.toLowerCase() === lead.legalName.toLowerCase())),
      );
      if (existing) {
        const added = contactsToCollect(lead, existing.id, existing.contacts);
        const contacts = [...existing.contacts, ...added];
        const enriched = withOrigin(existing.profile, origin, lead, contacts);
        if (enriched !== existing.profile || added.length) {
          existing.profile = enriched;
          existing.contacts = attachContactSources(enriched, contacts);
          existing.updatedAt = now();
        }
        result.push(existing);
        continue;
      }
      const customerId = randomUUID();
      const contacts = contactsToCollect(lead, customerId);
      const customer: Customer = {
        id: customerId,
        tenantId: principal.tenantId,
        companyId,
        sourceLeadId: lead.id,
        legalName: lead.legalName,
        domain: lead.domain,
        countryCode: lead.countryCode,
        buyerType: lead.buyerType,
        status: 'VERIFYING',
        ownerUserId: principal.userId,
        nextAction: contacts.length ? '复核联系人与可用渠道' : '补充采购、技术或项目决策人',
        nextActionAt: null,
        tags: [lead.buyerType, lead.countryCode],
        profile: withOrigin({ matchScore: lead.fitScore, ...lead.profile, sourceEvidence: lead.evidence }, origin, lead, contacts),
        contacts,
        createdAt: now(),
        updatedAt: now(),
      };
      this.customers.set(customer.id, customer);
      result.push(customer);
      createdCount += 1;
      for (const taskInput of verificationTaskInputs(contacts.length > 0)) {
        const task: CustomerTask = {
          id: randomUUID(),
          tenantId: principal.tenantId,
          companyId,
          customerId,
          type: taskInput.type,
          title: taskInput.title,
          status: 'TODO',
          assigneeUserId: principal.userId,
          dueAt: null,
          completedAt: null,
          createdAt: now(),
        };
        this.customerTasks.set(task.id, task);
        createdTasks.push(task);
      }
    }
    return { customers: result, tasks: createdTasks, createdCount, existingCount: result.length - createdCount };
  }

  async createCustomerIntake(
    principal: Principal,
    companyId: string,
    rows: IntakeRowInput[],
    preview: boolean,
  ): Promise<IntakeResultItem[]> {
    const all = [...this.customers.values()].filter((c) => c.tenantId === principal.tenantId && c.companyId === companyId);
    const preExisting = new Set(all.map((c) => c.id));
    const { changes, items } = intakeRows(principal, companyId, all, rows);
    if (!preview)
      for (const row of changes) {
        this.customers.set(row.id, row);
        // 新创建的 VERIFYING 客户必须带核验清单——否则核验面板空荡，用户找不到放行路径。
        if (!preExisting.has(row.id) && row.status === 'VERIFYING') {
          const contacts = (row as { contacts?: unknown[] }).contacts ?? [];
          for (const taskInput of verificationTaskInputs(contacts.length > 0)) {
            const task: CustomerTask = {
              id: randomUUID(),
              tenantId: principal.tenantId,
              companyId,
              customerId: row.id,
              type: taskInput.type,
              title: taskInput.title,
              status: 'TODO',
              assigneeUserId: principal.userId,
              dueAt: null,
              completedAt: null,
              createdAt: now(),
            };
            this.customerTasks.set(task.id, task);
          }
        }
      }
    return items;
  }

  async createCustomerMemory(
    principal: Principal,
    customerId: string,
    entry: CustomerMemoryEntryInput,
    expected: number,
  ): Promise<CustomerMemoryEntry[] | null> {
    const customer = this.customers.get(customerId);
    if (!customer || customer.tenantId !== principal.tenantId) return null;
    const memory = addMemory(customer, entry, expected);
    this.customers.set(customer.id, { ...customer, profile: { ...customer.profile, communicationMemory: memory }, updatedAt: now() });
    return memory;
  }

  async listContactOptOuts(principal: Principal, companyId: string, customerId?: string) {
    const requests = new Map<string, string>();
    const rows = [...this.conversationMessages.values()]
      .filter(
        (row) =>
          row.tenantId === principal.tenantId &&
          row.companyId === companyId &&
          (!customerId || customerId === row.customerId) &&
          row.direction === 'INBOUND',
      )
      .sort(
        (a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
    for (const row of rows) if (!requests.has(row.customerId) && requestsNoContact(row.originalText)) requests.set(row.customerId, row.id);
    return requests;
  }

  async listCustomers(principal: Principal, companyId: string): Promise<Customer[]> {
    return [...this.customers.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getCustomer(principal: Principal, customerId: string): Promise<Customer | null> {
    const customer = this.customers.get(customerId);
    return customer?.tenantId === principal.tenantId ? customer : null;
  }

  async updateCustomer(principal: Principal, customerId: string, patch: UpdateCustomerPatch): Promise<Customer | null> {
    const customer = await this.getCustomer(principal, customerId);
    if (!customer) return null;
    const updated = { ...customer, ...patch, updatedAt: now() };
    this.customers.set(customerId, updated);
    return updated;
  }

  async listCustomerTasks(principal: Principal, customerId: string): Promise<CustomerTask[]> {
    return [...this.customerTasks.values()].filter((item) => item.tenantId === principal.tenantId && item.customerId === customerId);
  }

  async getCustomerTask(principal: Principal, taskId: string): Promise<CustomerTask | null> {
    const task = this.customerTasks.get(taskId);
    return task?.tenantId === principal.tenantId ? task : null;
  }

  async decideCustomerTask(principal: Principal, taskId: string, status: string): Promise<CustomerTask | null> {
    const task = this.customerTasks.get(taskId);
    if (!task || task.tenantId !== principal.tenantId) return null;
    const updated = { ...task, status, completedAt: status === 'DONE' ? now() : null };
    this.customerTasks.set(taskId, updated);
    return updated;
  }

  async createCustomerChannel(principal: Principal, input: CreateCustomerChannelInput): Promise<CustomerChannel> {
    const existing = [...this.customerChannels.values()].find(
      (item) =>
        item.tenantId === principal.tenantId &&
        item.customerId === input.customerId &&
        item.type === input.type &&
        item.address.toLowerCase() === input.address.toLowerCase(),
    );
    if (existing) {
      if (existing.verificationStatus !== 'UNVERIFIED' || input.verificationStatus === 'UNVERIFIED') return existing;
      const confirmed = {
        ...existing,
        verificationStatus: input.verificationStatus,
        sourceUrl: input.sourceUrl ?? existing.sourceUrl,
        displayName: input.displayName,
        updatedAt: now(),
      };
      this.customerChannels.set(existing.id, confirmed);
      return confirmed;
    }
    const timestamp = now();
    const channel: CustomerChannel = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      customerId: input.customerId,
      contactId: input.contactId,
      type: input.type,
      scope: input.scope,
      address: input.address,
      displayName: input.displayName,
      verificationStatus: input.verificationStatus,
      sourceUrl: input.sourceUrl,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.customerChannels.set(channel.id, channel);
    return channel;
  }

  async listCompanyChannels(principal: Principal, companyId: string): Promise<CustomerChannel[]> {
    return [...this.customerChannels.values()].filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId);
  }

  async listCustomerChannels(principal: Principal, customerId: string): Promise<CustomerChannel[]> {
    return [...this.customerChannels.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.customerId === customerId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async createOutreachDraft(principal: Principal, input: CreateOutreachDraftInput): Promise<OutreachDraft> {
    const existing = input.id ? this.outreachDrafts.get(input.id) : undefined;
    if (existing) {
      if (
        existing.tenantId === principal.tenantId &&
        existing.companyId === input.companyId &&
        existing.customerId === input.customerId &&
        existing.channelId === input.channelId
      )
        return existing;
      throw notFound('触达草稿');
    }
    const version =
      Math.max(
        0,
        ...[...this.outreachDrafts.values()]
          .filter(
            (item) => item.tenantId === principal.tenantId && item.customerId === input.customerId && item.channelId === input.channelId,
          )
          .map((item) => item.version),
      ) + 1;
    if (input.parentDraftId) {
      const parent = this.outreachDrafts.get(input.parentDraftId);
      if (
        parent &&
        parent.tenantId === principal.tenantId &&
        parent.customerId === input.customerId &&
        ['DRAFT', 'REVIEWED', 'COPIED'].includes(parent.status)
      ) {
        this.outreachDrafts.set(parent.id, { ...parent, status: 'SUPERSEDED', updatedAt: now() });
      }
    }
    const timestamp = now();
    const draft: OutreachDraft = {
      id: input.id ?? randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      customerId: input.customerId,
      channelId: input.channelId,
      channelType: input.channelType,
      targetLanguage: input.targetLanguage,
      subject: input.subject,
      chineseText: input.chineseText,
      localizedText: input.localizedText,
      rationale: input.rationale,
      warnings: input.warnings,
      evidenceClaimIds: input.evidenceClaimIds,
      modelProvider: input.modelProvider,
      modelName: input.modelName,
      modelMode: input.modelMode,
      origin: input.origin ?? 'AI',
      version,
      status: 'DRAFT',
      parentDraftId: input.parentDraftId,
      attachmentSourceIds: input.attachmentSourceIds,
      quoteAttachment: input.quoteAttachment ?? undefined,
      executionMode: 'MANUAL_COPY',
      reviewedBy: null,
      reviewedAt: null,
      copiedAt: null,
      executedAt: null,
      externalReference: null,
      executionNote: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.outreachDrafts.set(draft.id, draft);
    return draft;
  }

  async getOutreachDraft(principal: Principal, draftId: string): Promise<OutreachDraft | null> {
    const draft = this.outreachDrafts.get(draftId);
    return draft?.tenantId === principal.tenantId ? draft : null;
  }

  async openDrafts(principal: Principal, companyId: string): Promise<{ id: string; customerId: string; status: string; kind: string }[]> {
    return [...this.outreachDrafts.values(), ...this.replyDrafts.values()]
      .filter(
        (d) =>
          d.tenantId === principal.tenantId && d.companyId === companyId && ['DRAFT', 'REVIEWED', 'COPIED', 'SENDING'].includes(d.status),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((d) => ({
        id: d.id,
        status: d.status,
        kind: 'conversationId' in d ? 'reply' : 'outreach',
        customerId: d.customerId,
      }));
  }

  async listOutreachDrafts(principal: Principal, customerId: string): Promise<OutreachDraft[]> {
    return [...this.outreachDrafts.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.customerId === customerId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listCompanyPendingReviewDrafts(
    principal: Principal,
    companyId: string,
  ): Promise<{ outreach: OutreachDraft[]; reply: ReplyDraft[] }> {
    const outreach = [...this.outreachDrafts.values()].filter(
      (item) => item.tenantId === principal.tenantId && item.companyId === companyId && item.status === 'DRAFT',
    );
    const reply = [...this.replyDrafts.values()].filter(
      (item) => item.tenantId === principal.tenantId && item.companyId === companyId && item.status === 'DRAFT',
    );
    return { outreach, reply };
  }

  async transitionOutreachDraft(
    principal: Principal,
    draftId: string,
    expectedStatus: string,
    status: string,
    patch: DraftTransitionPatch = {},
  ): Promise<OutreachDraft | null> {
    const draft = this.outreachDrafts.get(draftId);
    if (draft?.tenantId !== principal.tenantId || draft.status !== expectedStatus) return null;
    const timestamp = now();
    const updated: OutreachDraft = {
      ...draft,
      status,
      updatedAt: timestamp,
      reviewedBy: status === 'REVIEWED' ? principal.userId : draft.reviewedBy,
      reviewedAt: status === 'REVIEWED' ? timestamp : draft.reviewedAt,
      copiedAt: status === 'COPIED' ? timestamp : draft.copiedAt,
      executedAt: status === 'EXECUTED' ? timestamp : draft.executedAt,
      ...patch.reviewedContent,
      externalReference: patch.externalReference !== undefined ? patch.externalReference : draft.externalReference,
      executionNote: patch.executionNote !== undefined ? patch.executionNote : draft.executionNote,
      executionMode: patch.executionMode !== undefined ? patch.executionMode : draft.executionMode,
    };
    this.outreachDrafts.set(draftId, updated);
    return updated;
  }

  async ensureConversation(principal: Principal, companyId: string, customerId: string): Promise<Conversation> {
    const existing = await this.getCustomerConversation(principal, customerId);
    if (existing) return existing;
    const timestamp = now();
    const conversation: Conversation = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      companyId,
      customerId,
      state: 'WAITING_CUSTOMER',
      ownerUserId: principal.userId,
      followUpAt: null,
      lastMessageAt: null,
      latestInboundAt: null,
      latestOutboundAt: null,
      inquiryType: null,
      inquiryHeat: null,
      inquirySummary: null,
      inquirySignals: [],
      inquiryAssessedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.conversations.set(conversation.id, conversation);
    return conversation;
  }

  async getConversation(principal: Principal, conversationId: string): Promise<Conversation | null> {
    const item = this.conversations.get(conversationId);
    return item?.tenantId === principal.tenantId ? item : null;
  }

  async getCustomerConversation(principal: Principal, customerId: string): Promise<Conversation | null> {
    return [...this.conversations.values()].find((item) => item.tenantId === principal.tenantId && item.customerId === customerId) ?? null;
  }

  async listConversations(principal: Principal, companyId: string): Promise<Conversation[]> {
    return [...this.conversations.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId)
      .sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt));
  }

  async updateConversation(principal: Principal, conversationId: string, patch: UpdateConversationPatch): Promise<Conversation | null> {
    const item = await this.getConversation(principal, conversationId);
    if (!item) return null;
    const updated = { ...item, ...patch, updatedAt: now() };
    this.conversations.set(item.id, updated);
    return updated;
  }

  async createConversationMessage(principal: Principal, input: CreateConversationMessageInput): Promise<ConversationMessage> {
    if (input.externalReference) {
      const duplicate = [...this.conversationMessages.values()].find(
        (item) =>
          item.tenantId === principal.tenantId && item.channelId === input.channelId && item.externalReference === input.externalReference,
      );
      if (duplicate) return duplicate;
    }
    const message: ConversationMessage = {
      ...input,
      id: randomUUID(),
      tenantId: principal.tenantId,
      createdBy: principal.userId,
      createdAt: now(),
      /* 未读语义写路径：OUTBOUND 是我方落笔当然已读；INBOUND 客户来信默认未读待阅。 */
      readAt: input.direction === 'OUTBOUND' ? now() : null,
    };
    this.conversationMessages.set(message.id, message);
    const conversation = this.conversations.get(input.conversationId);
    if (conversation && conversation.tenantId === principal.tenantId) {
      const newest = !conversation.lastMessageAt || Date.parse(input.occurredAt) >= Date.parse(conversation.lastMessageAt);
      const field = input.direction === 'INBOUND' ? ('latestInboundAt' as const) : ('latestOutboundAt' as const);
      const latest =
        !conversation[field] || Date.parse(input.occurredAt) > Date.parse(conversation[field]!) ? input.occurredAt : conversation[field]!;
      this.conversations.set(conversation.id, {
        ...conversation,
        [field]: latest,
        ...(newest
          ? {
              state: input.direction === 'INBOUND' ? 'NEEDS_REPLY' : 'WAITING_CUSTOMER',
              lastMessageAt: input.occurredAt,
              followUpAt: null,
              updatedAt: now(),
            }
          : {}),
      });
      if (newest) {
        for (const [id, draft] of this.replyDrafts)
          if (draft.conversationId === conversation.id && ['DRAFT', 'REVIEWED', 'COPIED'].includes(draft.status))
            this.replyDrafts.set(id, { ...draft, status: 'SUPERSEDED', updatedAt: now() });
        for (const [id, plan] of this.followUpPlans)
          if (plan.conversationId === conversation.id && plan.status === 'OPEN')
            this.followUpPlans.set(id, { ...plan, status: 'CANCELLED', updatedAt: now() });
      }
    }
    return message;
  }

  async updateConversationMessageTranslation(
    principal: Principal,
    messageId: string,
    chineseText: string,
  ): Promise<ConversationMessage | null> {
    const existing = this.conversationMessages.get(messageId);
    if (!existing || existing.tenantId !== principal.tenantId) return null;
    const updated: ConversationMessage = { ...existing, chineseText };
    this.conversationMessages.set(messageId, updated);
    return updated;
  }

  async listConversationMessages(principal: Principal, conversationId: string): Promise<ConversationMessage[]> {
    return [...this.conversationMessages.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.conversationId === conversationId)
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  }

  async countRecentChannelMessages(
    principal: Principal,
    input: { companyId: string; customerId?: string; channelType: string; direction?: string; since: string },
  ): Promise<number> {
    let count = 0;
    for (const item of this.conversationMessages.values()) {
      if (item.tenantId !== principal.tenantId || item.companyId !== input.companyId) continue;
      if (item.channelType !== input.channelType) continue;
      if (input.customerId && item.customerId !== input.customerId) continue;
      if (input.direction && item.direction !== input.direction) continue;
      if (item.occurredAt < input.since) continue;
      count += 1;
    }
    return count;
  }

  async existingMessageReferences(principal: Principal, companyId: string, refs: string[]): Promise<Set<string>> {
    const keys = new Set(refs);
    const matched = new Set<string>();
    for (const message of this.conversationMessages.values()) {
      if (
        message.tenantId === principal.tenantId &&
        message.companyId === companyId &&
        message.externalReference &&
        keys.has(message.externalReference)
      )
        matched.add(message.externalReference);
    }
    return matched;
  }

  async olderMessages(principal: Principal, conversationId: string, before: string): Promise<ConversationMessage[]> {
    const rows = await this.listConversationMessages(principal, conversationId);
    const end = rows.findIndex((row) => row.id === before);
    return end < 1 ? [] : rows.slice(Math.max(0, end - 50), end);
  }

  async markConversationInboundRead(principal: Principal, conversationId: string): Promise<number> {
    let marked = 0;
    for (const item of this.conversationMessages.values()) {
      if (item.tenantId !== principal.tenantId || item.conversationId !== conversationId) continue;
      if (item.direction !== 'INBOUND' || item.readAt) continue;
      item.readAt = new Date().toISOString();
      marked += 1;
    }
    return marked;
  }

  async listRecentConversationMessages(
    principal: Principal,
    conversationIds: string[],
    limit: number,
  ): Promise<Map<string, { messages: ConversationMessage[]; total: number }>> {
    const result = new Map<string, { messages: ConversationMessage[]; total: number }>();
    const wanted = new Set(conversationIds);
    for (const conversationId of wanted) {
      const all = [...this.conversationMessages.values()]
        .filter((item) => item.tenantId === principal.tenantId && item.conversationId === conversationId)
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
      if (!all.length) continue;
      result.set(conversationId, { messages: all.slice(-limit), total: all.length });
    }
    return result;
  }

  async createReplyDraft(principal: Principal, input: CreateReplyDraftInput): Promise<ReplyDraft> {
    const conversation = this.conversations.get(input.conversationId);
    if (
      conversation?.tenantId !== principal.tenantId ||
      conversation.companyId !== input.companyId ||
      conversation.customerId !== input.customerId
    ) {
      throw notFound('会话');
    }
    const { id, reuseExisting, ...data } = input;
    const saved = id ? this.replyDrafts.get(id) : undefined;
    if (saved) {
      if (saved.tenantId !== principal.tenantId || saved.conversationId !== input.conversationId || saved.channelId !== input.channelId)
        throw notFound('回复草稿');
      return saved;
    }
    const drafts = [...this.replyDrafts.values()].filter(
      (item) => item.tenantId === principal.tenantId && item.conversationId === input.conversationId && item.channelId === input.channelId,
    );
    if (input.basisMessageId) {
      const current = this.latestMessageId(principal, input.conversationId);
      if (current !== input.basisMessageId) throw new AppError(409, 'NEW_MESSAGE', '拟稿期间收到新消息，请根据最新往来重新拟稿');
      if (reuseExisting) {
        const existing = drafts
          .filter(
            (draft) =>
              draft.basisMessageId === input.basisMessageId &&
              draft.targetLanguage === input.targetLanguage &&
              JSON.stringify(draft.evidenceClaimIds ?? []) === JSON.stringify(input.evidenceClaimIds ?? []) &&
              ['DRAFT', 'REVIEWED', 'COPIED'].includes(draft.status),
          )
          .at(-1);
        if (existing) return existing;
      }
    }
    const version = Math.max(0, ...drafts.map((item) => item.version)) + 1;
    if (input.parentDraftId) {
      const parent = this.replyDrafts.get(input.parentDraftId);
      if (
        parent?.tenantId !== principal.tenantId ||
        parent.conversationId !== input.conversationId ||
        !['DRAFT', 'REVIEWED', 'COPIED'].includes(parent.status)
      ) {
        throw new AppError(409, 'REPLY_DRAFT_CHANGED', '原回复草稿已有变化，请刷新后再继续');
      }
      this.replyDrafts.set(parent.id, { ...parent, status: 'SUPERSEDED', updatedAt: now() });
    }
    const timestamp = now();
    const draft: ReplyDraft = {
      ...data,
      evidenceClaimIds: input.evidenceClaimIds ?? [],
      origin: input.origin ?? 'AI',
      id: id ?? randomUUID(),
      tenantId: principal.tenantId,
      version,
      status: 'DRAFT',
      reviewedBy: null,
      reviewedAt: null,
      copiedAt: null,
      executedAt: null,
      externalReference: null,
      executionNote: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.replyDrafts.set(draft.id, draft);
    return draft;
  }

  private latestMessageId(principal: Principal, conversationId: string): string | undefined {
    return [...this.conversationMessages.values()]
      .filter((message) => message.tenantId === principal.tenantId && message.conversationId === conversationId)
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
      .at(-1)?.id;
  }

  async getReplyDraft(principal: Principal, draftId: string): Promise<ReplyDraft | null> {
    const item = this.replyDrafts.get(draftId);
    return item?.tenantId === principal.tenantId ? item : null;
  }

  async listReplyDrafts(principal: Principal, conversationId: string): Promise<ReplyDraft[]> {
    return [...this.replyDrafts.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.conversationId === conversationId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async transitionReplyDraft(
    principal: Principal,
    draftId: string,
    expectedStatus: string,
    status: string,
    patch: DraftTransitionPatch = {},
  ): Promise<ReplyDraft | null> {
    const draft = this.replyDrafts.get(draftId);
    if (draft?.tenantId !== principal.tenantId || draft.status !== expectedStatus) return null;
    if (
      draft.basisMessageId &&
      (['REVIEWED', 'COPIED', 'SENDING'].includes(status) || (status === 'EXECUTED' && ['COPIED', 'REVIEWED'].includes(expectedStatus))) &&
      this.latestMessageId(principal, draft.conversationId) !== draft.basisMessageId
    ) {
      this.replyDrafts.set(draft.id, { ...draft, status: 'SUPERSEDED', updatedAt: now() });
      return null;
    }
    const timestamp = now();
    const updated: ReplyDraft = {
      ...draft,
      status,
      updatedAt: timestamp,
      reviewedBy: status === 'REVIEWED' ? principal.userId : draft.reviewedBy,
      reviewedAt: status === 'REVIEWED' ? timestamp : draft.reviewedAt,
      copiedAt: status === 'COPIED' ? timestamp : draft.copiedAt,
      executedAt: status === 'EXECUTED' ? timestamp : draft.executedAt,
      ...patch.reviewedContent,
      externalReference: patch.externalReference !== undefined ? patch.externalReference : draft.externalReference,
      executionNote: patch.executionNote !== undefined ? patch.executionNote : draft.executionNote,
    };
    this.replyDrafts.set(draft.id, updated);
    return updated;
  }

  async replaceOpenFollowUpPlan(principal: Principal, input: CreateFollowUpPlanInput): Promise<FollowUpPlan> {
    const { id: planId, expectedMessageId, expectedConversationState, reuseOpen, skipIfOpen, updateAfterOutbound, ...data } = input;
    const conversation = this.conversations.get(input.conversationId);
    if (
      conversation?.tenantId !== principal.tenantId ||
      conversation.companyId !== input.companyId ||
      conversation.customerId !== input.customerId
    )
      throw notFound('会话');
    const existing = planId ? this.followUpPlans.get(planId) : undefined;
    if (existing) {
      if (existing.tenantId === principal.tenantId && existing.conversationId === input.conversationId) return existing;
      throw notFound('跟进计划');
    }
    if (
      expectedMessageId &&
      (this.latestMessageId(principal, input.conversationId) !== expectedMessageId ||
        (expectedConversationState !== undefined && conversation.state !== expectedConversationState))
    ) {
      throw new AppError(409, 'FOLLOWUP_CONTEXT_CHANGED', '会话已有新的往来，已沿用最新会话状态');
    }
    const timestamp = now();
    if (reuseOpen || skipIfOpen) {
      for (const item of this.followUpPlans.values()) {
        if (
          item.tenantId === principal.tenantId &&
          item.conversationId === input.conversationId &&
          item.status === 'OPEN' &&
          (skipIfOpen || item.reason === input.reason)
        )
          return item;
      }
    }
    for (const [id, item] of this.followUpPlans) {
      if (item.tenantId === principal.tenantId && item.conversationId === input.conversationId && item.status === 'OPEN') {
        this.followUpPlans.set(id, { ...item, status: 'CANCELLED', updatedAt: timestamp });
      }
    }
    const plan: FollowUpPlan = {
      ...data,
      id: planId ?? randomUUID(),
      tenantId: principal.tenantId,
      status: 'OPEN',
      completedBy: null,
      completedAt: null,
      completionNote: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.followUpPlans.set(plan.id, plan);
    if (updateAfterOutbound) {
      this.conversations.set(conversation.id, { ...conversation, followUpAt: input.dueAt, updatedAt: timestamp });
      const customer = this.customers.get(input.customerId);
      if (customer && customer.status !== 'DISQUALIFIED') {
        this.customers.set(customer.id, {
          ...customer,
          status: 'ACTIVE',
          nextAction: input.recommendedAction,
          nextActionAt: input.dueAt,
          updatedAt: timestamp,
        });
      }
    }
    return plan;
  }

  async getFollowUpPlan(principal: Principal, planId: string): Promise<FollowUpPlan | null> {
    const plan = this.followUpPlans.get(planId);
    return plan?.tenantId === principal.tenantId ? plan : null;
  }

  async listFollowUpPlans(principal: Principal, companyId: string, status?: string): Promise<FollowUpPlan[]> {
    return [...this.followUpPlans.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId && (!status || item.status === status))
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  }

  async completeFollowUpPlan(principal: Principal, planId: string, completionNote: string | null): Promise<FollowUpPlan | null> {
    const plan = await this.getFollowUpPlan(principal, planId);
    if (!plan || plan.status !== 'OPEN') return null;
    const timestamp = now();
    const updated: FollowUpPlan = {
      ...plan,
      status: 'COMPLETED',
      completedBy: principal.userId,
      completedAt: timestamp,
      completionNote,
      updatedAt: timestamp,
    };
    this.followUpPlans.set(plan.id, updated);
    return updated;
  }

  async createOpportunity(principal: Principal, input: CreateOpportunityInput): Promise<Opportunity> {
    const timestamp = now();
    const item: Opportunity = {
      ...input,
      id: randomUUID(),
      tenantId: principal.tenantId,
      status: 'ACTIVE',
      stage: 'NEED_CLARIFICATION',
      lostReason: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.opportunities.set(item.id, item);
    return item;
  }

  async getOpportunity(principal: Principal, opportunityId: string): Promise<Opportunity | null> {
    const item = this.opportunities.get(opportunityId);
    return item?.tenantId === principal.tenantId ? item : null;
  }

  async getActiveCustomerOpportunity(principal: Principal, customerId: string): Promise<Opportunity | null> {
    return (
      [...this.opportunities.values()].find(
        (item) => item.tenantId === principal.tenantId && item.customerId === customerId && ['ACTIVE', 'ON_HOLD'].includes(item.status),
      ) ?? null
    );
  }

  async listOpportunities(principal: Principal, companyId: string): Promise<Opportunity[]> {
    return [...this.opportunities.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.companyId === companyId)
      .sort((a, b) => a.nextStepAt.localeCompare(b.nextStepAt));
  }

  async updateOpportunity(principal: Principal, opportunityId: string, patch: UpdateOpportunityPatch): Promise<Opportunity | null> {
    const item = await this.getOpportunity(principal, opportunityId);
    if (!item) return null;
    const updated = { ...item, ...patch, updatedAt: now() };
    this.opportunities.set(item.id, updated);
    return updated;
  }

  async createOpportunityTask(principal: Principal, input: CreateOpportunityTaskInput): Promise<OpportunityTask> {
    const timestamp = now();
    const item: OpportunityTask = {
      ...input,
      id: randomUUID(),
      tenantId: principal.tenantId,
      status: 'TODO',
      result: null,
      completedBy: null,
      completedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.opportunityTasks.set(item.id, item);
    return item;
  }

  async listOpportunityTasks(principal: Principal, opportunityId: string): Promise<OpportunityTask[]> {
    return [...this.opportunityTasks.values()]
      .filter((item) => item.tenantId === principal.tenantId && item.opportunityId === opportunityId)
      .sort((a, b) => (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999'));
  }

  async decideOpportunityTask(
    principal: Principal,
    taskId: string,
    status: string,
    result: string | null,
    companyId?: string,
  ): Promise<OpportunityTask | null> {
    const item = this.opportunityTasks.get(taskId);
    if (!item || (companyId && item.companyId !== companyId) || item.tenantId !== principal.tenantId || item.status !== 'TODO') return null;
    const timestamp = now();
    const updated: OpportunityTask = {
      ...item,
      status,
      result,
      completedBy: principal.userId,
      completedAt: timestamp,
      updatedAt: timestamp,
    };
    this.opportunityTasks.set(item.id, updated);
    return updated;
  }

  async createReviewSnapshot(
    principal: Principal,
    input: CreateReviewSnapshotInput,
  ): Promise<{ review: ReviewSnapshot; actions: ReviewAction[] }> {
    const createdAt = now();
    const review: ReviewSnapshot = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      metrics: input.metrics,
      buyerSegments: input.buyerSegments,
      channelPerformance: input.channelPerformance,
      stageLosses: input.stageLosses,
      executiveConclusion: input.executiveConclusion,
      limitations: input.limitations,
      modelProvider: input.modelProvider,
      modelName: input.modelName,
      modelMode: input.modelMode,
      createdAt,
    };
    this.reviewSnapshots.set(review.id, review);
    const actions = input.actions.map((value) => {
      const action: ReviewAction = {
        ...value,
        id: randomUUID(),
        tenantId: principal.tenantId,
        companyId: input.companyId,
        reviewId: review.id,
        status: 'PROPOSED',
        appliedBy: null,
        appliedAt: null,
        createdAt,
        updatedAt: createdAt,
      };
      this.reviewActions.set(action.id, action);
      return action;
    });
    return { review, actions };
  }

  async getReviewSnapshot(principal: Principal, id: string): Promise<ReviewSnapshot | null> {
    const item = this.reviewSnapshots.get(id);
    return item?.tenantId === principal.tenantId ? item : null;
  }

  async getLatestReviewSnapshot(principal: Principal, companyId: string): Promise<ReviewSnapshot | null> {
    return (
      [...this.reviewSnapshots.values()]
        .filter((x) => x.tenantId === principal.tenantId && x.companyId === companyId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null
    );
  }

  async listReviewActions(principal: Principal, reviewId: string): Promise<ReviewAction[]> {
    return [...this.reviewActions.values()]
      .filter((x) => x.tenantId === principal.tenantId && x.reviewId === reviewId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async decideReviewAction(principal: Principal, id: string, status: string, companyId?: string): Promise<ReviewAction | null> {
    const item = this.reviewActions.get(id);
    if (!item || (companyId && item.companyId !== companyId) || item.tenantId !== principal.tenantId || item.status !== 'PROPOSED')
      return null;
    const timestamp = now();
    const updated: ReviewAction = {
      ...item,
      status,
      appliedBy: principal.userId,
      appliedAt: status === 'APPLIED' ? timestamp : null,
      updatedAt: timestamp,
    };
    this.reviewActions.set(id, updated);
    return updated;
  }

  async createContentAsset(principal: Principal, input: CreateContentAssetInput): Promise<ContentAsset> {
    const item: ContentAsset = { ...input, id: randomUUID(), tenantId: principal.tenantId, createdBy: principal.userId, createdAt: now() };
    this.contentAssets.set(item.id, item);
    return item;
  }

  async getContentAsset(principal: Principal, id: string): Promise<ContentAsset | null> {
    const item = this.contentAssets.get(id);
    return item?.tenantId === principal.tenantId ? item : null;
  }

  async listContentAssets(principal: Principal, companyId: string): Promise<ContentAsset[]> {
    return [...this.contentAssets.values()]
      .filter((x) => x.tenantId === principal.tenantId && x.companyId === companyId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async createContentProject(principal: Principal, input: CreateContentProjectInput): Promise<ContentProject> {
    const timestamp = now();
    const siblings = [...this.contentProjects.values()].filter(
      (x) =>
        x.tenantId === principal.tenantId && x.companyId === input.companyId && x.format === input.format && x.platform === input.platform,
    );
    const item: ContentProject = {
      ...input,
      id: randomUUID(),
      tenantId: principal.tenantId,
      status: 'DRAFT',
      version: Math.max(0, ...siblings.map((x) => x.version)) + 1,
      reviewedBy: null,
      reviewedAt: null,
      exportedBy: null,
      exportedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.contentProjects.set(item.id, item);
    if (input.parentProjectId) {
      const parent = this.contentProjects.get(input.parentProjectId);
      if (parent && parent.tenantId === principal.tenantId)
        this.contentProjects.set(parent.id, { ...parent, status: 'SUPERSEDED', updatedAt: timestamp });
    }
    return item;
  }

  async getContentProject(principal: Principal, id: string): Promise<ContentProject | null> {
    const item = this.contentProjects.get(id);
    return item?.tenantId === principal.tenantId ? item : null;
  }

  async listContentProjects(principal: Principal, companyId: string): Promise<ContentProject[]> {
    return [...this.contentProjects.values()]
      .filter((x) => x.tenantId === principal.tenantId && x.companyId === companyId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async transitionContentProject(principal: Principal, id: string, status: string): Promise<ContentProject | null> {
    const item = this.contentProjects.get(id);
    if (!item || item.tenantId !== principal.tenantId) return null;
    if (status === 'REVIEWED' && item.status !== 'DRAFT') return null;
    if (status === 'EXPORTED' && item.status !== 'REVIEWED') return null;
    const timestamp = now();
    const updated: ContentProject = {
      ...item,
      status,
      reviewedBy: status === 'REVIEWED' ? principal.userId : item.reviewedBy,
      reviewedAt: status === 'REVIEWED' ? timestamp : item.reviewedAt,
      exportedBy: status === 'EXPORTED' ? principal.userId : item.exportedBy,
      exportedAt: status === 'EXPORTED' ? timestamp : item.exportedAt,
      updatedAt: timestamp,
    };
    this.contentProjects.set(id, updated);
    return updated;
  }

  async createSocialAccount(principal: Principal, input: CreateSocialAccountInput): Promise<SocialAccount> {
    const timestamp = now();
    const row: SocialAccount = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      platform: input.platform,
      displayName: input.displayName,
      externalPageId: input.externalPageId,
      connectionPath: input.connectionPath,
      tokenEncrypted: input.tokenEncrypted,
      tokenExpiresAt: input.tokenExpiresAt,
      capabilities: input.capabilities,
      status: 'ACTIVE',
      lastError: '',
      lastVerifiedAt: timestamp,
      createdBy: input.createdBy,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.socialAccounts.set(row.id, row);
    return row;
  }

  async listSocialAccounts(principal: Principal, companyId: string): Promise<SocialAccount[]> {
    return [...this.socialAccounts.values()].filter((row) => row.tenantId === principal.tenantId && row.companyId === companyId);
  }

  async getSocialAccount(principal: Principal, id: string): Promise<SocialAccount | null> {
    const row = this.socialAccounts.get(id);
    return row && row.tenantId === principal.tenantId ? row : null;
  }

  async updateSocialAccount(
    principal: Principal,
    id: string,
    patch: Partial<
      Pick<SocialAccount, 'status' | 'lastError' | 'lastVerifiedAt' | 'capabilities' | 'tokenEncrypted' | 'tokenExpiresAt' | 'displayName'>
    >,
  ): Promise<SocialAccount | null> {
    const row = this.socialAccounts.get(id);
    if (!row || row.tenantId !== principal.tenantId) return null;
    const updated: SocialAccount = { ...row, ...patch, updatedAt: now() };
    this.socialAccounts.set(id, updated);
    return updated;
  }

  async deleteSocialAccount(principal: Principal, id: string): Promise<boolean> {
    const row = this.socialAccounts.get(id);
    if (!row || row.tenantId !== principal.tenantId) return false;
    this.socialAccounts.delete(id);
    for (const [postId, post] of this.socialPosts) if (post.accountId === id) this.socialPosts.delete(postId);
    return true;
  }

  async createSocialPost(principal: Principal, input: CreateSocialPostInput): Promise<SocialPost> {
    const timestamp = now();
    const row: SocialPost = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      accountId: input.accountId,
      contentProjectId: input.contentProjectId,
      body: input.body,
      linkUrl: input.linkUrl,
      mediaAssetIds: [...input.mediaAssetIds],
      scheduledAt: null,
      timezone: input.timezone,
      status: 'DRAFT',
      reviewedBy: null,
      reviewedAt: null,
      publishAttempts: 0,
      lastError: '',
      externalPostId: '',
      publishedAt: null,
      createdBy: input.createdBy,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.socialPosts.set(row.id, row);
    return row;
  }

  async getSocialPost(principal: Principal, id: string): Promise<SocialPost | null> {
    const row = this.socialPosts.get(id);
    return row && row.tenantId === principal.tenantId ? row : null;
  }

  async listSocialPosts(principal: Principal, companyId: string): Promise<SocialPost[]> {
    return [...this.socialPosts.values()]
      .filter((row) => row.tenantId === principal.tenantId && row.companyId === companyId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updateSocialPost(
    principal: Principal,
    id: string,
    patch: Partial<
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
    >,
  ): Promise<SocialPost | null> {
    const row = this.socialPosts.get(id);
    if (!row || row.tenantId !== principal.tenantId) return null;
    const updated: SocialPost = { ...row, ...patch, updatedAt: now() };
    this.socialPosts.set(id, updated);
    return updated;
  }

  async updateSocialPostIfStatus(
    principal: Principal,
    id: string,
    expectedStatuses: readonly string[],
    patch: SocialPostPatch,
  ): Promise<SocialPost | null> {
    // 内存模型的「原子性」：JS 单线程下同步检查+写入之间无交错窗口，与 PG CAS 语义等效。
    const post = this.socialPosts.get(id);
    if (!post || post.tenantId !== principal.tenantId) return null;
    if (!expectedStatuses.includes(post.status)) return null;
    return this.updateSocialPost(principal, id, patch);
  }

  async listDueSocialPosts(principal: Principal, nowIso: string): Promise<SocialPost[]> {
    return [...this.socialPosts.values()].filter(
      (row) => row.tenantId === principal.tenantId && row.status === 'SCHEDULED' && row.scheduledAt !== null && row.scheduledAt <= nowIso,
    );
  }

  async listPublishedSocialPosts(principal: Principal, companyId?: string): Promise<SocialPost[]> {
    return [...this.socialPosts.values()].filter(
      (row) => row.tenantId === principal.tenantId && row.status === 'PUBLISHED' && (!companyId || row.companyId === companyId),
    );
  }

  async recordSocialPostMetric(principal: Principal, input: { postId: string; impressions: number; engagedUsers: number }): Promise<void> {
    this.socialPostMetrics.push({
      id: randomUUID(),
      tenantId: principal.tenantId,
      postId: input.postId,
      fetchedAt: now(),
      impressions: input.impressions,
      engagedUsers: input.engagedUsers,
    });
  }

  async latestSocialPostMetrics(principal: Principal, postIds: string[]): Promise<Map<string, SocialPostMetric>> {
    const map = new Map<string, SocialPostMetric>();
    for (const metric of this.socialPostMetrics) {
      if (metric.tenantId !== principal.tenantId || !postIds.includes(metric.postId)) continue;
      const prev = map.get(metric.postId);
      if (!prev || metric.fetchedAt > prev.fetchedAt) map.set(metric.postId, metric);
    }
    return map;
  }

  async upsertSocialComment(principal: Principal, input: UpsertSocialCommentInput): Promise<{ created: boolean; comment: SocialComment }> {
    const existing = [...this.socialComments.values()].find(
      (row) => row.tenantId === principal.tenantId && row.postId === input.postId && row.externalCommentId === input.externalCommentId,
    );
    if (existing) return { created: false, comment: existing };
    const timestamp = now();
    const row: SocialComment = {
      id: randomUUID(),
      tenantId: principal.tenantId,
      companyId: input.companyId,
      accountId: input.accountId,
      postId: input.postId,
      externalCommentId: input.externalCommentId,
      authorName: input.authorName,
      authorExternalId: input.authorExternalId,
      body: input.body,
      occurredAt: input.occurredAt,
      claimedCustomerId: null,
      claimedAt: null,
      claimedBy: null,
      createdAt: timestamp,
    };
    this.socialComments.set(row.id, row);
    return { created: true, comment: row };
  }

  async listSocialComments(principal: Principal, companyId: string): Promise<SocialComment[]> {
    return [...this.socialComments.values()]
      .filter((row) => row.tenantId === principal.tenantId && row.companyId === companyId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async claimSocialComment(principal: Principal, id: string, customerId: string): Promise<SocialComment | null> {
    const row = this.socialComments.get(id);
    if (!row || row.tenantId !== principal.tenantId) return null;
    const updated: SocialComment = { ...row, claimedCustomerId: customerId, claimedAt: now(), claimedBy: principal.userId };
    this.socialComments.set(id, updated);
    return updated;
  }

  async getTenantEmergencyStop(principal: Principal): Promise<TenantEmergencyStop | null> {
    const row = this.tenantEmergencyStops.get(principal.tenantId);
    if (!row || row.liftedAt) return null;
    return { ...row, liftedAt: null, liftedBy: null };
  }

  async engageTenantEmergencyStop(principal: Principal, input: { reason?: string }): Promise<TenantEmergencyStop> {
    const next: TenantEmergencyStop = {
      tenantId: principal.tenantId,
      engagedAt: new Date().toISOString(),
      engagedBy: principal.userId,
      reason: input.reason ?? null,
      liftedAt: null,
      liftedBy: null,
    };
    this.tenantEmergencyStops.set(principal.tenantId, next);
    return { ...next };
  }

  async liftTenantEmergencyStop(principal: Principal): Promise<void> {
    const row = this.tenantEmergencyStops.get(principal.tenantId);
    if (row && !row.liftedAt) {
      this.tenantEmergencyStops.set(principal.tenantId, { ...row, liftedAt: new Date().toISOString(), liftedBy: principal.userId });
    }
  }

  async appendAudit(principal: Principal, event: AppendAuditInput): Promise<void> {
    this.audits.unshift({
      ...event,
      id: randomUUID(),
      tenantId: principal.tenantId,
      actorUserId: principal.userId,
      createdAt: now(),
    } as AuditEvent);
  }

  async listAudit(principal: Principal, limit: number): Promise<AuditEvent[]> {
    return this.audits.filter((item) => item.tenantId === principal.tenantId).slice(0, limit);
  }

  async close(): Promise<void> {}
}
