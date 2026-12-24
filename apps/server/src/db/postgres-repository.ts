import { optOutMarkers, requestsNoContact } from './contact-policy.js';
import { openWorkspace } from './registration.js';
/**
 * PostgresRepository —— 逐方法实现存储契约（100 个方法）。
 *
 * 移植自旧 postgres-repository.js 并修复其缺口：
 * - 【缺口修复】email_connections 五个方法（getEmailConnection / upsertEmailConnection /
 *   findEmailConnectionByOAuthStateHash / updateEmailConnectionInternal），按新迁移
 *   20261210_agent_harness.sql 的 email_connections 表实现；
 * - 【缺口修复】createQuoteVersion / listQuoteVersions（旧系统靠 quotation-postgres.cjs
 *   旁路直连 pool 绕过），语义对齐 quotation-postgres.cjs：公司级 advisory xact lock
 *   串行化 revision 分配与幂等判定，写 quotation_audit；
 *   首次扣减可超限，与内存实现不一致）；
 * - 【偏差修复】transitionOutreachDraft 支持 executionMode patch（内存实现支持，旧 SQL 丢字段）；
 * - 【偏差修复】collectLeads 的 nextAction 文案对齐内存实现（按有无联系人区分）。
 *
 * RLS 与租户豁免说明：
 * - 所有业务方法在 tenantTx 事务内执行：BEGIN → set_config('app.tenant_id', $1, true) → 工作 → COMMIT，
 *   同时 SQL 显式按 tenant_id 过滤（双重隔离；RLS 为兜底）。
 * - withTenant(principal, fn) 是公开的租户事务入口，供 harness/durable 等需要租户上下文
 *   直读直写的场景使用。
 * - 以下方法属登录前 / 系统级，豁免租户事务（原因逐条说明）：
 *   · findAuthIdentity：登录前凭邮箱查凭证，此时不存在任何租户上下文；auth_identities
 *     表按迁移 010 的设计不启用 RLS（登录前索引，仅存规范化邮箱与强哈希）。
 *   · findInvitationByTokenHash / acceptInvitation：受邀人尚无会话，凭不可逆令牌哈希定位；
 *     tenant_invitations 同样按迁移 010 不启用 RLS。acceptInvitation 在令牌定位后立刻
 *     set_config 到目标租户再写 users。
 *   · registerTenantOwner / bootstrapPrincipal / getTenant：tenants 是根表（无 tenant_id 列、
 *     不在 RLS 范围）；registerTenantOwner 创建租户时上下文本就不存在。
 *   · findEmailConnectionByOAuthStateHash / updateEmailConnectionInternal：Zoho OAuth 回调
 *     无用户会话，凭高熵随机 state 哈希作为持票能力定位，与令牌邀请同一模式。
 *     FORCE RLS 冲突已由 20261211_security_definer.sql 解决：两方法经 security definer
 *     函数做最小化跨租户定位/白名单写入，完整行读写回到租户事务内（见方法注释）。
 *   · createQuoteVersion / listQuoteVersions：按设计接收裸 tenantId（由 quotation-service
 *     在完成鉴权后调用），内部仍走 tenantTx。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { AppError, conflict, notFound } from '@firefly/shared';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { verificationTaskInputs, addMemory, contactsToCollect, domainKey, intakeRows, withOrigin } from './customer-intake.js';
import { duplicateOfDecided, inheritedReview, normalizedFactText, sameFactSlot } from './profile-facts.js';
import {
  iso,
  mapAudit,
  mapChunk,
  mapClaim,
  mapCompany,
  mapContentAsset,
  mapContentProject,
  mapSocialAccount,
  mapSocialPost,
  mapSocialPostMetric,
  mapSocialComment,
  mapConversation,
  mapConversationMessage,
  mapCustomer,
  mapCustomerChannel,
  mapCustomerContact,
  mapCustomerTask,
  mapDiscoveryJob,
  mapEmailConnection,
  mapFollowUpPlan,
  mapInvitation,
  mapLeadCompany,
  mapLeadContact,
  mapLeadEvidence,
  mapMarketAnalysis,
  mapMarketEvidence,
  mapOpportunity,
  mapOpportunityTask,
  mapOutreachDraft,
  mapProfile,
  mapReplyDraft,
  mapReviewAction,
  mapReviewSnapshot,
  mapSource,
  mapTenantMember,
  mapWorkspaceRecord,
  type PgRow,
} from './row-mappers.js';
import type {
  PlatformTenantDetail,
  PlatformTenantSummary,
  AcceptInvitationInput,
  AppendAuditInput,
  AuditEvent,
  Claim,
  CollectLeadsResult,
  Company,
  ContentAsset,
  ContentProject,
  Conversation,
  ConversationMessage,
  CreateCompanyInput,
  CreateContentAssetInput,
  CreateContentProjectInput,
  CreateSocialAccountInput,
  CreateSocialPostInput,
  SocialAccount,
  SocialPost,
  SocialPostPatch,
  SocialPostMetric,
  SocialComment,
  UpsertSocialCommentInput,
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
  CustomerContact,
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

type TxWork<T> = (client: PoolClient) => Promise<T>;

export class PostgresRepository implements Repository {
  readonly pool: Pool;
  /**
   * 期望的最新迁移文件名（由装配层按 infra/migrations 目录实际文件序列传入）。
   * checkHealth 据此校验迁移水位，不再硬编码某个历史迁移文件。
   */
  private readonly expectedMigration?: string;

  constructor(connectionStringOrPool: string | Pool, expectedMigration?: string, servicePool?: Pool) {
    this.pool =
      typeof connectionStringOrPool === 'string' ? new Pool({ connectionString: connectionStringOrPool, max: 10 }) : connectionStringOrPool;
    if (expectedMigration) this.expectedMigration = expectedMigration;
    // 平台跨租户运维池（firefly_service/BYPASSRLS）：仅 platform* 方法使用——
    // 业务流量池在受限角色下 RLS 真正收束，平台面保持既有跨租户语义不变。
    // 缺省回退主池（dev 便利）；生产由装配层显式注入（迁移 20261271）。
    this.servicePool = servicePool ?? this.pool;
  }

  /** 平台运维池：platform* 跨租户操作的专用通道。 */
  protected servicePool: Pool;

  /**
   * 租户事务：BEGIN → set_config('app.tenant_id', tenantId, true)（仅当前事务生效）
   * → 执行工作 → COMMIT；异常回滚并抛出。
   */
  private readonly tx = new AsyncLocalStorage<{ tenantId: string; client: PoolClient }>();

  async atomic<T>(principal: Principal, key: string, work: () => Promise<T>): Promise<T> {
    const tenantId = principal.tenantId;
    return this.tenantTx(tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [tenantId + ':' + key]);
      return this.tx.run({ tenantId, client }, work);
    });
  }

  private async tenantTx<T>(tenantId: string, work: TxWork<T>): Promise<T> {
    const scope = this.tx.getStore();
    if (scope) {
      if (scope.tenantId !== tenantId) throw notFound('工作区');
      return work(scope.client);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * 公开的租户事务入口：供 harness / durable worker 等需要在 RLS 租户上下文中
   * 执行自定义读写的调用方使用。fn 内所有查询都带 app.tenant_id 上下文。
   */
  async withTenant<T>(principal: Principal, fn: TxWork<T>): Promise<T> {
    return this.tenantTx(principal.tenantId, fn);
  }

  async checkHealth(): Promise<HealthStatus> {
    try {
      // 迁移水位校验：schema_migrations 中已应用的最新迁移（按文件名序）必须覆盖装配层期望的最新迁移。
      // 文件名序列 001_…009_ 与 20261120_/20261211_ 日期前缀在字典序下与时间序一致。
      const result = await this.pool.query('SELECT max(filename) AS latest FROM schema_migrations');
      const latest = result.rows[0]?.latest ? String(result.rows[0].latest) : null;
      if (!latest) {
        return { ok: false, storage: 'postgresql', detail: 'database is reachable but no migrations are applied; run npm run migrate' };
      }
      if (this.expectedMigration && latest < this.expectedMigration) {
        return {
          ok: false,
          storage: 'postgresql',
          detail: `database is reachable but migration ${this.expectedMigration} is missing (latest applied: ${latest})`,
        };
      }
      return { ok: true, storage: 'postgresql', detail: `database connection is ready (latest migration: ${latest})` };
    } catch (error) {
      const message =
        error instanceof Error && /schema_migrations/i.test(error.message)
          ? 'database is reachable but schema_migrations is missing; run npm run migrate'
          : 'database connection or migration readiness check failed';
      return { ok: false, storage: 'postgresql', detail: message };
    }
  }

  // -----------------------------------------------------------------------
  // 工作区记录 / 可达客户
  // -----------------------------------------------------------------------

  async listReachableCustomerIds(p: Principal, companyId: string): Promise<string[]> {
    return this.tenantTx(p.tenantId, async (c) =>
      (
        await c.query(
          "SELECT DISTINCT customer_id FROM customer_channels WHERE tenant_id=$1 AND company_id=$2 AND verification_status<>'UNVERIFIED' AND type IN ('EMAIL','WHATSAPP','FACEBOOK','LINKEDIN')",
          [p.tenantId, companyId],
        )
      ).rows.map((r) => String(r.customer_id)),
    );
  }

  async listWorkspaceRecords(p: Principal, companyId: string, kind: string, prefix = ''): Promise<WorkspaceRecord[]> {
    return this.tenantTx(p.tenantId, async (c) => {
      const result = await c.query(
        ['PROCUREMENT_WATCH', 'RELATIONSHIP_CARE'].includes(kind)
          ? `SELECT w.*, d.status AS watch_run_status FROM workspace_business_records w
          LEFT JOIN durable_runs d ON d.tenant_id=w.tenant_id AND d.workflow=CASE WHEN w.kind='RELATIONSHIP_CARE' THEN 'relationship_care' ELSE 'procurement_watch' END
            AND d.idempotency_key=w.record_data->>'activation' AND d.input->>'companyId'=w.company_id::text
          WHERE w.tenant_id=$1 AND w.company_id=$2 AND w.kind=$3 AND left(w.record_key,length($4::text))=$4
          ORDER BY w.updated_at DESC,w.id`
          : 'SELECT * FROM workspace_business_records WHERE tenant_id=$1 AND company_id=$2 AND kind=$3 AND left(record_key,length($4::text))=$4 ORDER BY updated_at DESC,id',
        [p.tenantId, companyId, kind, prefix],
      );
      return result.rows.map((row) => {
        const item = mapWorkspaceRecord(row);
        if (item.data['status'] === 'ACTIVE' && ['failed', 'cancelled'].includes(row.watch_run_status)) {
          item.data = { ...item.data, status: 'BLOCKED', nextAt: null, message: '监测任务已中断，请恢复后重试' };
        }
        return item;
      });
    });
  }

  async updateWorkspaceRecord(
    p: Principal,
    companyId: string,
    kind: string,
    recordKey: string,
    change: JsonObject,
  ): Promise<WorkspaceRecord> {
    return this.tenantTx(p.tenantId, async (c) => {
      const result = await c.query(
        `INSERT INTO workspace_business_records(id,tenant_id,company_id,kind,record_key,record_data,updated_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT (tenant_id,company_id,kind,record_key)
         DO UPDATE SET record_data=workspace_business_records.record_data||EXCLUDED.record_data,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING *`,
        [randomUUID(), p.tenantId, companyId, kind, recordKey, JSON.stringify(change), p.userId],
      );
      return mapWorkspaceRecord(result.rows[0]!);
    });
  }

  async mutateWorkspaceRecord(
    p: Principal,
    companyId: string,
    kind: string,
    recordKey: string,
    mutate: (current: Record<string, unknown> | null) => Record<string, unknown> | null | undefined,
  ): Promise<'written' | 'noop'> {
    return this.tenantTx(p.tenantId, async (c) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { rows } = await c.query(
          'SELECT record_data FROM workspace_business_records WHERE tenant_id=$1 AND company_id=$2 AND kind=$3 AND record_key=$4 FOR UPDATE',
          [p.tenantId, companyId, kind, recordKey],
        );
        const current = rows[0] ? (rows[0].record_data as Record<string, unknown>) : null;
        const next = mutate(current);
        if (!next) return 'noop' as const;
        if (!rows[0]) {
          const ins = await c.query(
            `INSERT INTO workspace_business_records(id,tenant_id,company_id,kind,record_key,record_data,updated_by)
             VALUES($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT (tenant_id,company_id,kind,record_key) DO NOTHING RETURNING id`,
            [randomUUID(), p.tenantId, companyId, kind, recordKey, JSON.stringify(next), p.userId],
          );
          if (ins.rowCount) return 'written' as const;
          continue; // 并发插入竞争——重读最新状态重放 mutation（纯函数契约保证安全）
        }
        await c.query(
          'UPDATE workspace_business_records SET record_data=$1::jsonb,updated_by=$2,updated_at=now() WHERE tenant_id=$3 AND company_id=$4 AND kind=$5 AND record_key=$6',
          [JSON.stringify(next), p.userId, p.tenantId, companyId, kind, recordKey],
        );
        return 'written' as const;
      }
      throw new Error(`mutateWorkspaceRecord 插入冲突重试耗尽：${kind}/${recordKey}`);
    });
  }

  async writeWorkspaceRevision(
    p: Principal,
    companyId: string,
    kind: string,
    key: string,
    expectedRevision: number,
    data: JsonObject,
  ): Promise<WorkspaceRecord | null> {
    const payload = JSON.stringify({ ...data, revision: expectedRevision + 1 });
    return this.tenantTx(p.tenantId, async (c) => {
      const result =
        expectedRevision === 0
          ? await c.query(
              `INSERT INTO workspace_business_records(id,tenant_id,company_id,kind,record_key,record_data,updated_by)
           VALUES ($7,$1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (tenant_id,company_id,kind,record_key) DO NOTHING RETURNING *`,
              [p.tenantId, companyId, kind, key, payload, p.userId, randomUUID()],
            )
          : await c.query(
              `UPDATE workspace_business_records SET record_data=$5::jsonb,updated_by=$6,updated_at=now()
           WHERE tenant_id=$1 AND company_id=$2 AND kind=$3 AND record_key=$4 AND record_data->'revision'=to_jsonb($7::int) RETURNING *`,
              [p.tenantId, companyId, kind, key, payload, p.userId, expectedRevision],
            );
      return result.rows[0] ? mapWorkspaceRecord(result.rows[0]) : null;
    });
  }

  // -----------------------------------------------------------------------
  // 租户 / 成员 / 鉴权
  // -----------------------------------------------------------------------

  async bootstrapPrincipal(principal: Principal, tenantName: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [principal.tenantId, tenantName, `tenant-${principal.tenantId.slice(0, 8)}`],
    );
    await this.tenantTx(principal.tenantId, async (client) => {
      await client.query(
        `INSERT INTO users (id, tenant_id, email, display_name, role)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, role = EXCLUDED.role`,
        [principal.userId, principal.tenantId, principal.email, principal.email.split('@')[0], principal.role],
      );
    });
  }

  async registerTenantOwner(input: RegisterTenantOwnerInput): Promise<Registration> {
    const client = await this.pool.connect();
    const tenantId = randomUUID();
    const userId = randomUUID();
    const email = input.email.toLowerCase();
    const slug = `tenant-${randomUUID().slice(0, 8)}`;
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO tenants(id,name,slug) VALUES($1,$2,$3)', [tenantId, input.tenantName, slug]);
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      await client.query(
        "INSERT INTO users(id,tenant_id,email,display_name,role,status,password_hash) VALUES($1,$2,$3,$4,'OWNER','ACTIVE',$5)",
        [userId, tenantId, email, input.displayName, input.passwordHash],
      );
      await client.query(
        "INSERT INTO auth_identities(email,tenant_id,user_id,password_hash,display_name,role,status) VALUES($1,$2,$3,$4,$5,'OWNER','ACTIVE')",
        [email, tenantId, userId, input.passwordHash, input.displayName],
      );
      const principal: Principal = { tenantId, userId, email, role: 'OWNER' };
      const trial = input.workspace;
      const workspace = trial && (await this.tx.run({ tenantId, client }, () => openWorkspace(this, principal, input.tenantName)));
      await client.query('COMMIT');
      const createdAt = new Date().toISOString();
      return {
        principal,
        ...(workspace ? { workspace } : {}),
        tenant: { id: tenantId, name: input.tenantName, slug, createdAt },
        member: { id: userId, tenantId, email, displayName: input.displayName, role: 'OWNER', status: 'ACTIVE', createdAt },
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** 登录前查询：无租户上下文可用；auth_identities 按迁移 010 不启用 RLS（登录前索引）。 */
  async findAuthIdentity(email: string): Promise<AuthIdentity | null> {
    const result = await this.pool.query('SELECT * FROM auth_identities WHERE email=$1', [email.toLowerCase()]);
    const row = result.rows[0];
    return row
      ? {
          tenantId: String(row.tenant_id),
          userId: String(row.user_id),
          email: String(row.email),
          role: row.role as AuthIdentity['role'],
          passwordHash: String(row.password_hash),
          displayName: String(row.display_name),
          status: String(row.status),
        }
      : null;
  }

  /** tenants 是根表，不参与 RLS；按 principal.tenantId 直查。 */
  async getTenant(principal: Principal): Promise<Tenant | null> {
    const result = await this.pool.query('SELECT * FROM tenants WHERE id=$1', [principal.tenantId]);
    const row = result.rows[0];
    return row ? { id: String(row.id), name: String(row.name), slug: String(row.slug), createdAt: iso(row.created_at) } : null;
  }

  async listTenantMembers(principal: Principal): Promise<TenantMember[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM users WHERE tenant_id=$1 ORDER BY created_at', [principal.tenantId]);
      return result.rows.map(mapTenantMember);
    });
  }

  // ---- 平台运营后台（跨租户直查，不进行 tenantTx——调用方是平台名册操作员，路由层把守）----

  async platformListTenants(): Promise<PlatformTenantSummary[]> {
    const result = await this.servicePool.query(
      `SELECT t.id, t.name, t.slug, t.created_at, t.status, t.status_note, t.status_changed_at,
              (SELECT count(*) FROM users u WHERE u.tenant_id=t.id) AS user_count,
              (SELECT count(*) FROM companies c WHERE c.tenant_id=t.id) AS company_count,
              COALESCE((SELECT balance_cents FROM tenant_balances b WHERE b.tenant_id=t.id),0) AS balance_cents,
              COALESCE((SELECT sum(cost_cents) FROM metering_events m WHERE m.tenant_id=t.id),0) AS spent_cents,
              (SELECT max(ai.last_login_at) FROM auth_identities ai WHERE ai.tenant_id=t.id) AS last_login_at,
              (SELECT max(ae.created_at) FROM audit_events ae WHERE ae.tenant_id=t.id) AS last_audit_at
       FROM tenants t ORDER BY t.created_at DESC`,
    );
    return result.rows.map((row) => {
      const loginAt = row.last_login_at ? iso(row.last_login_at) : null;
      const auditAt = row.last_audit_at ? iso(row.last_audit_at) : null;
      return {
        id: String(row.id),
        name: String(row.name),
        slug: String(row.slug),
        createdAt: iso(row.created_at),
        status: String(row.status ?? 'ACTIVE'),
        statusNote: row.status_note == null ? null : String(row.status_note),
        statusChangedAt: row.status_changed_at ? iso(row.status_changed_at) : null,
        userCount: Number(row.user_count),
        companyCount: Number(row.company_count),
        balanceCents: Number(row.balance_cents),
        spentCents: Number(row.spent_cents),
        lastActiveAt: [loginAt, auditAt].filter(Boolean).sort().at(-1) ?? null,
      };
    });
  }

  async platformGetTenantDetail(tenantId: string): Promise<PlatformTenantDetail | null> {
    const summaries = await this.platformListTenants();
    const tenant = summaries.find((row) => row.id === tenantId) ?? null;
    if (!tenant) return null;
    const [members, companies, usage] = await Promise.all([
      this.servicePool.query(
        `SELECT u.id, u.email, u.display_name, u.role, u.status, u.created_at,
                (SELECT max(ai.last_login_at) FROM auth_identities ai WHERE ai.user_id=u.id) AS last_login_at
         FROM users u WHERE u.tenant_id=$1 ORDER BY u.created_at`,
        [tenantId],
      ),
      this.servicePool.query(
        `SELECT c.id, c.display_name, c.legal_name, c.created_at,
                (SELECT count(*) FROM customer_records r WHERE r.company_id=c.id) AS customer_count
         FROM companies c WHERE c.tenant_id=$1 ORDER BY c.created_at`,
        [tenantId],
      ),
      this.servicePool.query(
        `SELECT capability, sum(total_tokens) AS total_tokens, sum(cost_cents) AS cost_cents
         FROM metering_events WHERE tenant_id=$1 GROUP BY capability ORDER BY cost_cents DESC`,
        [tenantId],
      ),
    ]);
    return {
      tenant,
      members: members.rows.map((row) => ({
        id: String(row.id),
        email: String(row.email),
        displayName: String(row.display_name),
        role: row.role as PlatformTenantDetail['members'][number]['role'],
        status: String(row.status),
        createdAt: iso(row.created_at),
        lastLoginAt: row.last_login_at ? iso(row.last_login_at) : null,
      })),
      companies: companies.rows.map((row) => ({
        id: String(row.id),
        name: String(row.display_name || row.legal_name),
        createdAt: iso(row.created_at),
        customerCount: Number(row.customer_count),
      })),
      usageByCapability: usage.rows.map((row) => ({
        capability: String(row.capability),
        totalTokens: Number(row.total_tokens),
        costCents: Number(row.cost_cents),
      })),
    };
  }

  async platformSetTenantStatus(tenantId: string, status: 'ACTIVE' | 'DISABLED', note?: string): Promise<void> {
    await this.servicePool.query('UPDATE tenants SET status=$2, status_note=$3, status_changed_at=now() WHERE id=$1', [
      tenantId,
      status,
      note ?? null,
    ]);
  }

  async platformSetUserStatus(userId: string, status: 'ACTIVE' | 'DISABLED', note?: string): Promise<void> {
    const client = await this.servicePool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE users SET status=$2, status_note=$3, status_changed_at=now() WHERE id=$1', [userId, status, note ?? null]);
      await client.query('UPDATE auth_identities SET status=$2 WHERE user_id=$1', [userId, status]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** 认证热路径单查询：users join tenants 一次取回双侧状态。 */
  async platformDeleteTenant(tenantId: string): Promise<void> {
    // 无 FK 孤儿表显式清理（FK CASCADE 覆盖不到的计量/余额/单证等），
    // 随后 DELETE tenants 由 48 张 CASCADE 外键带走其余全部租户数据。
    const orphanTables = [
      'balance_transactions',
      'harness_approval_index',
      'harness_run_index',
      'harness_thread_index',
      'metering_events',
      'quotation_audit',
      'quotation_versions',
      'tenant_balances',
      'trade_documents',
      'workspace_business_records',
    ];
    const client = await this.servicePool.connect();
    try {
      await client.query('BEGIN');
      for (const table of orphanTables) {
        await client.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [tenantId]);
      }
      await client.query('DELETE FROM tenants WHERE id=$1', [tenantId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async platformListUsers(search?: string): Promise<import('./types.js').PlatformUserRow[]> {
    const pattern = search?.trim() ? '%' + search.trim().toLowerCase() + '%' : null;
    const result = await this.servicePool.query(
      `SELECT u.id, u.email, u.display_name, u.role, u.status, u.tenant_id, u.created_at,
              t.name AS tenant_name, t.status AS tenant_status,
              (SELECT max(ai.last_login_at) FROM auth_identities ai WHERE ai.user_id=u.id) AS last_login_at
       FROM users u JOIN tenants t ON t.id = u.tenant_id
       ${pattern ? 'WHERE lower(u.email) LIKE $1 OR lower(u.display_name) LIKE $1' : ''}
       ORDER BY u.created_at DESC LIMIT 500`,
      pattern ? [pattern] : [],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      email: String(row.email),
      displayName: String(row.display_name),
      role: row.role as import('./types.js').PlatformUserRow['role'],
      status: String(row.status),
      tenantId: String(row.tenant_id),
      tenantName: String(row.tenant_name),
      tenantStatus: String(row.tenant_status),
      createdAt: iso(row.created_at),
      lastLoginAt: row.last_login_at ? iso(row.last_login_at) : null,
    }));
  }

  async platformSetUserPassword(userId: string, passwordHash: string): Promise<void> {
    const client = await this.servicePool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE users SET password_hash=$2 WHERE id=$1', [userId, passwordHash]);
      await client.query('UPDATE auth_identities SET password_hash=$2 WHERE user_id=$1', [userId, passwordHash]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async platformDeleteUser(userId: string): Promise<void> {
    // auth_identities 对 users 是 FK CASCADE——单行删除带走身份行；
    // 审计/消息等 Soft reference 不阻塞（历史事实本就该存活）。
    await this.servicePool.query('DELETE FROM users WHERE id=$1', [userId]);
  }

  async getAuthAccountStatus(userId: string): Promise<{ userStatus: string; tenantId: string; tenantStatus: string } | null> {
    const result = await this.pool.query(
      'SELECT u.status AS user_status, u.tenant_id, t.status AS tenant_status FROM users u JOIN tenants t ON t.id=u.tenant_id WHERE u.id=$1',
      [userId],
    );
    const row = result.rows[0];
    return row ? { userStatus: String(row.user_status), tenantId: String(row.tenant_id), tenantStatus: String(row.tenant_status) } : null;
  }

  async touchLastLogin(userId: string): Promise<void> {
    await this.pool.query('UPDATE auth_identities SET last_login_at=now() WHERE user_id=$1', [userId]).catch(() => undefined);
  }

  async createInvitation(principal: Principal, input: CreateInvitationInput): Promise<TenantInvitation> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        'INSERT INTO tenant_invitations(id,tenant_id,email,role,token_hash,expires_at,invited_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [randomUUID(), principal.tenantId, input.email.toLowerCase(), input.role, input.tokenHash, input.expiresAt, principal.userId],
      );
      return mapInvitation(result.rows[0]!);
    });
  }

  /** 登录前查询：受邀人凭不可逆令牌哈希定位，tenant_invitations 按迁移 010 不启用 RLS。 */
  async findInvitationByTokenHash(tokenHash: string): Promise<TenantInvitation | null> {
    const result = await this.pool.query('SELECT * FROM tenant_invitations WHERE token_hash=$1', [tokenHash]);
    const row = result.rows[0];
    if (!row) return null;
    const item = mapInvitation(row);
    return item.status === 'PENDING' && new Date(item.expiresAt).getTime() <= Date.now() ? { ...item, status: 'EXPIRED' } : item;
  }

  async acceptInvitation(input: AcceptInvitationInput): Promise<{ principal: Principal; member: TenantMember }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const lookup = await client.query('SELECT * FROM tenant_invitations WHERE token_hash=$1 FOR UPDATE', [input.tokenHash]);
      const invite = lookup.rows[0];
      if (!invite || invite.status !== 'PENDING' || new Date(String(invite.expires_at)).getTime() <= Date.now())
        throw new Error('INVITATION_INVALID');
      const tenantId = String(invite.tenant_id);
      const email = String(invite.email);
      const userId = randomUUID();
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      await client.query(
        "INSERT INTO users(id,tenant_id,email,display_name,role,status,password_hash) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)",
        [userId, tenantId, email, input.displayName, invite.role, input.passwordHash],
      );
      await client.query(
        "INSERT INTO auth_identities(email,tenant_id,user_id,password_hash,display_name,role,status) VALUES($1,$2,$3,$4,$5,$6,'ACTIVE')",
        [email, tenantId, userId, input.passwordHash, input.displayName, invite.role],
      );
      await client.query("UPDATE tenant_invitations SET status='ACCEPTED' WHERE id=$1", [invite.id]);
      await client.query('COMMIT');
      const principal: Principal = { tenantId, userId, email, role: invite.role as Principal['role'] };
      return {
        principal,
        member: {
          id: userId,
          tenantId,
          email,
          displayName: input.displayName,
          role: principal.role,
          status: 'ACTIVE',
          createdAt: new Date().toISOString(),
        },
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // -----------------------------------------------------------------------
  // 订阅 / 用量 / 账单
  // -----------------------------------------------------------------------

  async createCompany(principal: Principal, input: CreateCompanyInput): Promise<Company> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const id = input.id ?? randomUUID();
      if (input.bindThreadId) {
        const locked = await client.query<{ company_id: string | null; status: string }>(
          'SELECT company_id,status FROM threads WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
          [input.bindThreadId, principal.tenantId],
        );
        const thread = locked.rows[0];
        if (!thread || thread.status !== 'ACTIVE') throw notFound('活动会话');
        if (thread.company_id && thread.company_id !== id) throw conflict('会话已绑定其他企业，请核对资料归属');
      }
      const result = await client.query(
        `INSERT INTO companies (id, tenant_id, legal_name, display_name, country_code, industry, website_url, foreign_trade_name, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING RETURNING *`,
        [
          id,
          principal.tenantId,
          input.legalName,
          input.displayName,
          input.countryCode ?? null,
          input.industry ?? null,
          input.websiteUrl ?? null,
          input.foreignTradeName ?? null,
          principal.userId,
        ],
      );
      const row =
        result.rows[0] ?? (await client.query('SELECT * FROM companies WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id])).rows[0];
      if (!row) throw notFound('企业');
      if (input.bindThreadId)
        await client.query('UPDATE threads SET company_id=$3,updated_at=now() WHERE id=$1 AND tenant_id=$2', [
          input.bindThreadId,
          principal.tenantId,
          id,
        ]);
      return mapCompany(row);
    });
  }

  async updateCompanyRegistry(
    principal: Principal,
    companyId: string,
    patch: { foreignTradeName?: string | null },
  ): Promise<Company | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('UPDATE companies SET foreign_trade_name=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *', [
        principal.tenantId,
        companyId,
        patch.foreignTradeName ?? null,
      ]);
      return result.rows[0] ? mapCompany(result.rows[0]) : null;
    });
  }

  async getCompany(principal: Principal, companyId: string): Promise<Company | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM companies WHERE tenant_id=$1 AND id=$2', [principal.tenantId, companyId]);
      return result.rows[0] ? mapCompany(result.rows[0]) : null;
    });
  }

  async listCompanies(principal: Principal): Promise<Company[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM companies WHERE tenant_id=$1 ORDER BY created_at DESC', [principal.tenantId]);
      return result.rows.map(mapCompany);
    });
  }

  // -----------------------------------------------------------------------
  // 邮箱连接（缺口修复：按 20261210_agent_harness.sql 的 email_connections 表实现）
  //
  // replyAddress / lastInboundCount 两列由 20261211_schema_fixes.sql 补入表结构，
  // upsert 与读回均已持久化（此前"表中无列"的缺口说明已失效并移除）。
  // upsert 语义与内存一致：读取已存在行、按输入字段合并、写回（部分字段不丢值）。
  // -----------------------------------------------------------------------

  async getEmailConnection(principal: Principal, companyId: string): Promise<EmailConnection | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        'SELECT * FROM email_connections WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at LIMIT 1',
        [principal.tenantId, companyId],
      );
      return result.rows[0] ? mapEmailConnection(result.rows[0]) : null;
    });
  }

  async upsertEmailConnection(principal: Principal, input: UpsertEmailConnectionInput): Promise<EmailConnection> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const existingResult = await client.query(
        'SELECT * FROM email_connections WHERE tenant_id=$1 AND company_id=$2 AND provider=$3 FOR UPDATE',
        [principal.tenantId, input.companyId, input.provider ?? 'ZOHO'],
      );
      const existing = existingResult.rows[0] ? mapEmailConnection(existingResult.rows[0]) : null;
      const merged: EmailConnection = {
        ...(existing ?? {
          id: randomUUID(),
          tenantId: principal.tenantId,
          companyId: input.companyId,
          provider: 'ZOHO',
          domain: '',
          primarySender: '',
          dkimSelector: 'zoho',
          status: 'DOMAIN_PENDING',
          dnsChecks: [],
          dnsCheckedAt: null,
          encryptedAccessToken: null,
          encryptedRefreshToken: null,
          tokenExpiresAt: null,
          oauthStateHash: null,
          oauthStateExpiresAt: null,
          providerAccountId: null,
          connectedAt: null,
          lastError: null,
          syncCursor: null,
          lastSyncAt: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
        ...definedEmailPatch(input),
        companyId: input.companyId,
        tenantId: principal.tenantId,
      };
      const result = await client.query(
        `INSERT INTO email_connections
          (id,tenant_id,company_id,provider,domain,primary_sender,reply_address,dkim_selector,status,dns_checks,dns_checked_at,
           encrypted_access_token,encrypted_refresh_token,token_expires_at,oauth_state_hash,oauth_state_expires_at,
           provider_account_id,connected_at,last_error,sync_cursor,last_sync_at,last_inbound_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
         ON CONFLICT (tenant_id,company_id,provider) DO UPDATE SET
           domain=EXCLUDED.domain, primary_sender=EXCLUDED.primary_sender, reply_address=EXCLUDED.reply_address,
           dkim_selector=EXCLUDED.dkim_selector,
           status=EXCLUDED.status, dns_checks=EXCLUDED.dns_checks, dns_checked_at=EXCLUDED.dns_checked_at,
           encrypted_access_token=EXCLUDED.encrypted_access_token, encrypted_refresh_token=EXCLUDED.encrypted_refresh_token,
           token_expires_at=EXCLUDED.token_expires_at, oauth_state_hash=EXCLUDED.oauth_state_hash,
           oauth_state_expires_at=EXCLUDED.oauth_state_expires_at, provider_account_id=EXCLUDED.provider_account_id,
           connected_at=EXCLUDED.connected_at, last_error=EXCLUDED.last_error, sync_cursor=EXCLUDED.sync_cursor,
           last_sync_at=EXCLUDED.last_sync_at, last_inbound_count=EXCLUDED.last_inbound_count, updated_at=now()
         RETURNING *`,
        [
          merged.id,
          principal.tenantId,
          input.companyId,
          merged.provider,
          merged.domain,
          merged.primarySender,
          merged.replyAddress ?? null,
          merged.dkimSelector,
          merged.status,
          JSON.stringify(merged.dnsChecks ?? []),
          merged.dnsCheckedAt,
          merged.encryptedAccessToken,
          merged.encryptedRefreshToken,
          merged.tokenExpiresAt,
          merged.oauthStateHash,
          merged.oauthStateExpiresAt,
          merged.providerAccountId,
          merged.connectedAt,
          merged.lastError,
          merged.syncCursor,
          merged.lastSyncAt,
          merged.lastInboundCount ?? null,
        ],
      );
      return mapEmailConnection(result.rows[0]!);
    });
  }

  /**
   * 系统级查询（豁免说明见文件头）：Zoho OAuth 回调无用户会话，
   * 凭高熵随机 state 的不可逆哈希作为持票能力定位连接。
   * FORCE RLS 下的实现（20261211_security_definer.sql）：
   * security definer 函数 email_connection_by_state_hash 只做跨租户定位
   * （返回连接 id 与租户 id，不返回任何业务列），随后进入该租户事务读取完整行——
   * 敏感列始终处于 RLS 保护下的租户事务内，受限应用角色亦可正常工作。
   */
  async findEmailConnectionByOAuthStateHash(stateHash: string): Promise<EmailConnection | null> {
    const located = await this.pool.query('SELECT connection_id, tenant_id FROM email_connection_by_state_hash($1)', [stateHash]);
    const row = located.rows[0];
    if (!row) return null;
    return this.tenantTx(String(row.tenant_id), async (client) => {
      const result = await client.query('SELECT * FROM email_connections WHERE id=$1 AND tenant_id=$2', [
        String(row.connection_id),
        String(row.tenant_id),
      ]);
      return result.rows[0] ? mapEmailConnection(result.rows[0]) : null;
    });
  }

  /**
   * 系统级更新（同上豁免说明）：OAuth 回调内写令牌与连接状态。
   * FORCE RLS 下走 security definer 函数 email_connection_update_internal：
   * 只允许白名单字段（令牌/status/connectedAt/同步游标等，见迁移注释），
   * provider/domain/primarySender/dkimSelector 等身份与配置列被函数拒绝——
   * 这些字段只能由租户内管理员路径 upsertEmailConnection 写入。
   * 函数仅返回 tenant_id，完整行同样在租户事务内读回。
   */
  async updateEmailConnectionInternal(connectionId: string, patch: UpdateEmailConnectionPatch): Promise<EmailConnection | null> {
    // 补丁键原样透传给函数，由函数执行白名单校验（provider/domain/primarySender/dkimSelector
    // 等身份与配置列会被拒绝报错而不是静默丢弃——fail-fast，与内存实现的宽松语义有意差异）。
    // 显式 undefined 按 null（清空）处理，与旧实现参数序列化行为一致。
    const patchJson: Record<string, unknown> = {};
    for (const key of Object.keys(patch)) {
      const value = (patch as Record<string, unknown>)[key];
      patchJson[key] = key === 'dnsChecks' ? (value ?? []) : value === undefined ? null : value;
    }
    const updated = await this.pool.query('SELECT email_connection_update_internal($1, $2::jsonb) AS tenant_id', [
      connectionId,
      JSON.stringify(patchJson),
    ]);
    const tenantId = updated.rows[0] ? (updated.rows[0].tenant_id as string | null) : null;
    if (!tenantId) return null;
    return this.tenantTx(String(tenantId), async (client) => {
      const result = await client.query('SELECT * FROM email_connections WHERE id=$1 AND tenant_id=$2', [connectionId, tenantId]);
      return result.rows[0] ? mapEmailConnection(result.rows[0]) : null;
    });
  }

  // -----------------------------------------------------------------------
  // 资料 / 知识切片
  // -----------------------------------------------------------------------

  async createSource(principal: Principal, input: CreateSourceInput, chunks: string[]): Promise<SourceDocument> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const existing = await client.query('SELECT * FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND sha256=$3', [
        principal.tenantId,
        input.companyId,
        input.sha256,
      ]);
      if (existing.rows[0]) return mapSource(existing.rows[0]);
      const sourceId = randomUUID();
      const result = await client.query(
        `INSERT INTO source_documents (id,tenant_id,company_id,kind,title,source_url,storage_key,mime_type,sha256,extracted_text,status,created_by,parse_warnings)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'READY',$11,$12)
         ON CONFLICT (tenant_id,company_id,sha256) DO NOTHING RETURNING *`,
        [
          sourceId,
          principal.tenantId,
          input.companyId,
          input.kind,
          input.title,
          input.sourceUrl ?? null,
          input.storageKey ?? null,
          input.mimeType,
          input.sha256,
          input.extractedText,
          principal.userId,
          JSON.stringify(input.parseWarnings ?? []),
        ],
      );
      if (!result.rows[0]) {
        const duplicate = await client.query('SELECT * FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND sha256=$3', [
          principal.tenantId,
          input.companyId,
          input.sha256,
        ]);
        return mapSource(duplicate.rows[0]!);
      }
      for (let ordinal = 0; ordinal < chunks.length; ordinal += 1) {
        const content = chunks[ordinal]!;
        await client.query(
          'INSERT INTO source_chunks (id,tenant_id,company_id,source_id,ordinal,content,token_estimate) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [randomUUID(), principal.tenantId, input.companyId, sourceId, ordinal, content, Math.ceil(content.length / 3)],
        );
      }
      return mapSource(result.rows[0]!);
    });
  }

  async listPurchaseDocuments(p: Principal, companyId: string) {
    return this.tenantTx(p.tenantId, async (client) => {
      const result = await client.query<{ id: string; title: string; text: string }>(
        "SELECT id,title,extracted_text AS text FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND status='READY' " +
          "AND title ~* '(采购历史|历史采购|采购记录|进口记录|提单记录|贸易记录|交易记录|采购合同|purchase[ _-]?(history|records?)|shipments?|trade[ _-]?records?|bill[ _-]?of[ _-]?lading|customs[ _-]?records?).*[.](csv|tsv|json|xlsx|txt)$' " +
          "AND title !~* '(模板|演示|测试|demo|sample|test)' ORDER BY created_at DESC,id LIMIT 10",
        [p.tenantId, companyId],
      );
      return result.rows;
    });
  }

  async listAwardDocuments(p: Principal, companyId: string) {
    return this.tenantTx(p.tenantId, async (client) => {
      const { rows } = await client.query<{ url: string; text: string }>(
        "SELECT COALESCE(NULLIF(source_url,''),trim(split_part(extracted_text,chr(10),1))) AS url,left(extracted_text,250000) AS text " +
          "FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND status='READY' " +
          "AND COALESCE(NULLIF(source_url,''),left(extracted_text,80)) ~ '^https://dauthau[.](anovatech[.]vn/goi-thau/|asia/ketqua)' " +
          'ORDER BY created_at DESC,id LIMIT 12',
        [p.tenantId, companyId],
      );
      return rows.map((row) => ({ ...row, url: row.url.trim() }));
    });
  }

  async listSources(principal: Principal, companyId: string): Promise<SourceDocument[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM source_documents WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC', [
        principal.tenantId,
        companyId,
      ]);
      return result.rows.map(mapSource);
    });
  }

  async listSourceIndex(p: Principal, companyId: string) {
    return this.tenantTx(
      p.tenantId,
      async (client) =>
        (
          await client.query<Pick<SourceDocument, 'id' | 'kind' | 'title' | 'status'>>(
            'SELECT id, kind, title, status FROM source_documents WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC',
            [p.tenantId, companyId],
          )
        ).rows,
    );
  }

  async findSourcePassages(p: Principal, companyId: string, sourceIds: string[], terms: string[], limit: number) {
    return this.tenantTx(p.tenantId, async (client) =>
      (
        await client.query(
          `SELECT c.* FROM source_chunks c JOIN source_documents s ON s.id=c.source_id AND s.tenant_id=c.tenant_id AND s.company_id=c.company_id
       CROSS JOIN LATERAL (SELECT count(*) hits FROM unnest($4::text[]) AS term(q)
                          WHERE strpos(lower(c.content),lower(q)) > 0) matches
       WHERE c.tenant_id=$1 AND c.company_id=$2 AND s.status='READY' AND c.source_id=ANY($3::uuid[]) AND matches.hits>0
       ORDER BY (strpos(lower(c.content),lower(($4::text[])[1])) > 0) DESC, matches.hits DESC, s.created_at DESC,c.source_id,c.ordinal LIMIT $5`,
          [p.tenantId, companyId, sourceIds, terms, limit],
        )
      ).rows.map(mapChunk),
    );
  }

  async listSourceChunks(principal: Principal, companyId: string): Promise<SourceChunk[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM source_chunks WHERE tenant_id=$1 AND company_id=$2 ORDER BY source_id, ordinal', [
        principal.tenantId,
        companyId,
      ]);
      return result.rows.map(mapChunk);
    });
  }

  // -----------------------------------------------------------------------
  // 企业画像 / 事实主张
  // 注：SQL 枚举初值为 DRAFT（内存实现为 PENDING，属旧系统既有分歧，契约类型已覆盖）。
  // -----------------------------------------------------------------------

  async createProfile(principal: Principal, input: CreateProfileInput): Promise<{ profile: ProfileVersion; claims: Claim[] }> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const company = await client.query('SELECT id FROM companies WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
        principal.tenantId,
        input.companyId,
      ]);
      if (!company.rows[0]) throw notFound('企业');
      if (input.id) {
        const existing = await client.query('SELECT * FROM profile_versions WHERE tenant_id=$1 AND company_id=$2 AND id=$3', [
          principal.tenantId,
          input.companyId,
          input.id,
        ]);
        if (existing.rows[0]) {
          const claims = await client.query('SELECT * FROM claims WHERE tenant_id=$1 AND profile_version_id=$2 ORDER BY created_at', [
            principal.tenantId,
            input.id,
          ]);
          return { profile: mapProfile(existing.rows[0]), claims: claims.rows.map(mapClaim) };
        }
      }
      const versionResult = await client.query(
        'SELECT COALESCE(MAX(version),0)+1 AS next_version FROM profile_versions WHERE tenant_id=$1 AND company_id=$2',
        [principal.tenantId, input.companyId],
      );
      const profileId = input.id ?? randomUUID();
      const prior = (
        await client.query(
          `SELECT c.* FROM claims c JOIN profile_versions p ON p.id=c.profile_version_id AND p.tenant_id=c.tenant_id
         WHERE c.tenant_id=$1 AND c.company_id=$2 ORDER BY p.version DESC,c.created_at,c.id`,
          [principal.tenantId, input.companyId],
        )
      ).rows.map(mapClaim);
      const profileResult = await client.query(
        `INSERT INTO profile_versions (id,tenant_id,company_id,version,status,model_provider,model_name,model_mode,profile_json,created_by)
         VALUES ($1,$2,$3,$4,'DRAFT',$5,$6,$7,$8,$9) RETURNING *`,
        [
          profileId,
          principal.tenantId,
          input.companyId,
          versionResult.rows[0]!.next_version,
          input.modelProvider,
          input.modelName,
          input.modelMode,
          input.profile,
          principal.userId,
        ],
      );
      const claims: Claim[] = [];
      const seenLockedIds = new Set<string>();
      for (const claim of input.claims) {
        const review = inheritedReview(prior, claim);
        if (review?.locked) seenLockedIds.add(review.id);
        // 变体判重：措辞/factKey 变体重抽既有已决事实时直接 SUPERSEDED 指回正本，不再消耗人工复核（审批漩涡根治）
        const duplicate = review ? undefined : duplicateOfDecided(prior, claim);
        const claimResult = await client.query(
          `INSERT INTO claims (id,tenant_id,company_id,profile_version_id,source_id,category,claim_text,confidence,status,sensitive,locked,
            product,fact_key,evidence_excerpt,evidence_ordinal,expires_on,inherited_from)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
          [
            randomUUID(),
            principal.tenantId,
            input.companyId,
            profileId,
            review?.locked ? (review.evidenceSourceId ?? claim.evidenceSourceId ?? null) : (claim.evidenceSourceId ?? null),
            review?.locked ? review.category : claim.category,
            review?.locked ? review.claimText : claim.claimText,
            claim.confidence,
            duplicate ? 'SUPERSEDED' : (review?.status ?? 'DRAFT'),
            review?.locked ? review.sensitive : claim.sensitive,
            Boolean(review?.locked),
            review?.locked ? (review.product ?? null) : (claim.product ?? null),
            claim.factKey ?? review?.factKey ?? null,
            review?.locked ? (review.evidenceExcerpt ?? claim.evidenceExcerpt ?? null) : (claim.evidenceExcerpt ?? null),
            claim.evidenceOrdinal ?? null,
            claim.expiresOn ?? null,
            review?.id ?? duplicate?.id ?? null,
          ],
        );
        claims.push(mapClaim(claimResult.rows[0]!));
      }
      // 保留旧版本中被人工锁定且已核准但本次模型遗漏的事实，确保重跑画像绝不丢锁定事实
      const lockedCarryOver = prior.filter((item) => item.locked && item.status === 'APPROVED' && !seenLockedIds.has(item.id));
      const carriedKeys = new Set<string>();
      for (const prev of lockedCarryOver) {
        const dedupeKey = `${prev.category}|${prev.product ?? ''}|${prev.claimText}`;
        if (carriedKeys.has(dedupeKey)) continue;
        carriedKeys.add(dedupeKey);
        const carryRes = await client.query(
          `INSERT INTO claims (id,tenant_id,company_id,profile_version_id,source_id,category,claim_text,confidence,status,sensitive,locked,
            product,fact_key,evidence_excerpt,evidence_ordinal,expires_on,inherited_from)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
          [
            randomUUID(),
            principal.tenantId,
            input.companyId,
            profileId,
            prev.evidenceSourceId ?? null,
            prev.category,
            prev.claimText,
            prev.confidence,
            prev.status,
            prev.sensitive,
            true,
            prev.product ?? null,
            prev.factKey ?? null,
            prev.evidenceExcerpt ?? null,
            prev.evidenceOrdinal ?? null,
            prev.expiresOn ?? null,
            prev.id,
          ],
        );
        claims.push(mapClaim(carryRes.rows[0]!));
      }
      return { profile: mapProfile(profileResult.rows[0]!), claims };
    });
  }

  async getLatestProfile(principal: Principal, companyId: string): Promise<ProfileVersion | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        'SELECT * FROM profile_versions WHERE tenant_id=$1 AND company_id=$2 ORDER BY version DESC LIMIT 1',
        [principal.tenantId, companyId],
      );
      return result.rows[0] ? mapProfile(result.rows[0]) : null;
    });
  }

  async listClaims(principal: Principal, profileVersionId: string): Promise<Claim[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM claims WHERE tenant_id=$1 AND profile_version_id=$2 ORDER BY created_at', [
        principal.tenantId,
        profileVersionId,
      ]);
      return result.rows.map(mapClaim);
    });
  }

  async listCompanyClaims(principal: Principal, companyId: string): Promise<Claim[]> {
    return this.tenantTx(principal.tenantId, async (client) =>
      (
        await client.query(
          `SELECT c.* FROM claims c JOIN profile_versions p ON p.id=c.profile_version_id AND p.tenant_id=c.tenant_id
       WHERE c.tenant_id=$1 AND c.company_id=$2 ORDER BY p.version DESC,c.created_at,c.id`,
          [principal.tenantId, companyId],
        )
      ).rows.map(mapClaim),
    );
  }

  async decideClaim(principal: Principal, claimId: string, decision: string, comment?: string, companyId?: string): Promise<Claim | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const owner = await client.query('SELECT company_id FROM claims WHERE tenant_id=$1 AND id=$2', [principal.tenantId, claimId]);
      if (!owner.rows[0] || (companyId && owner.rows[0].company_id !== companyId)) return null;
      await client.query('SELECT id FROM companies WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
        principal.tenantId,
        owner.rows[0].company_id,
      ]);
      const current = await client.query(
        'SELECT c.*,p.version FROM claims c JOIN profile_versions p ON c.profile_version_id=p.id AND p.tenant_id=c.tenant_id WHERE c.tenant_id=$1 AND c.id=$2',
        [principal.tenantId, claimId],
      );
      if (!current.rows[0]) return null;
      const claim = mapClaim(current.rows[0]);
      if (claim.status === 'SUPERSEDED') throw new AppError(409, 'CLAIM_SUPERSEDED', '该事实已由后续批准的版本替代');
      if (decision === 'APPROVED' && claim.factKey) {
        const candidates = await client.query(
          `SELECT c.*,p.version FROM claims c JOIN profile_versions p ON p.id=c.profile_version_id AND p.tenant_id=c.tenant_id
           WHERE c.tenant_id=$1 AND c.company_id=$2 AND c.status='APPROVED' AND c.id<>$3 AND c.fact_key IS NOT NULL`,
          [principal.tenantId, claim.companyId, claimId],
        );
        const prior = candidates.rows.filter((row) => sameFactSlot(mapClaim(row), claim));
        if (prior.some((row) => Number(row.version) > Number(current.rows[0]!.version))) {
          throw new AppError(409, 'CLAIM_SUPERSEDED', '该事实已有更新版本，请复核最新依据');
        }
        if (prior.length)
          await client.query("UPDATE claims SET status='SUPERSEDED' WHERE tenant_id=$1 AND id=ANY($2::uuid[])", [
            principal.tenantId,
            prior.map((row) => row.id),
          ]);
      }
      const result = await client.query('UPDATE claims SET status=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *', [
        principal.tenantId,
        claimId,
        decision,
      ]);
      if (!result.rows[0]) return null;
      await client.query('INSERT INTO claim_approvals (id,tenant_id,claim_id,decision,comment,decided_by) VALUES ($1,$2,$3,$4,$5,$6)', [
        randomUUID(),
        principal.tenantId,
        claimId,
        decision,
        comment ?? null,
        principal.userId,
      ]);
      return mapClaim(result.rows[0]);
    });
  }

  async updateClaim(
    principal: Principal,
    companyId: string,
    claimId: string,
    patch: import('./types.js').UpdateClaimInput,
  ): Promise<Claim | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const current = await client.query('SELECT * FROM claims WHERE tenant_id=$1 AND company_id=$2 AND id=$3', [
        principal.tenantId,
        companyId,
        claimId,
      ]);
      if (!current.rows[0]) return null;
      const existing = mapClaim(current.rows[0]);
      if (existing.status === 'SUPERSEDED') throw new AppError(409, 'CLAIM_SUPERSEDED', '该事实已由后续批准的版本替代');
      const nextText = patch.claimText !== undefined ? patch.claimText.trim() : existing.claimText;
      const nextCategory = patch.category !== undefined ? patch.category.trim() : existing.category;
      const nextProduct = patch.product !== undefined ? patch.product?.trim() || null : (existing.product ?? null);
      const nextSensitive = patch.sensitive !== undefined ? patch.sensitive : existing.sensitive;
      const nextLocked = patch.locked !== undefined ? patch.locked : Boolean(existing.locked);
      const nextStatus = patch.status !== undefined ? patch.status : existing.status;
      const res = await client.query(
        `UPDATE claims SET claim_text=$4, category=$5, product=$6, sensitive=$7, locked=$8, status=$9
         WHERE tenant_id=$1 AND company_id=$2 AND id=$3 RETURNING *`,
        [principal.tenantId, companyId, claimId, nextText, nextCategory, nextProduct, nextSensitive, nextLocked, nextStatus],
      );
      if (!res.rows[0]) return null;
      if (patch.status && patch.status !== existing.status && ['APPROVED', 'REJECTED'].includes(patch.status)) {
        await client.query('INSERT INTO claim_approvals (id,tenant_id,claim_id,decision,comment,decided_by) VALUES ($1,$2,$3,$4,$5,$6)', [
          randomUUID(),
          principal.tenantId,
          claimId,
          patch.status,
          '人工在线修订',
          principal.userId,
        ]);
      }
      return mapClaim(res.rows[0]);
    });
  }

  // -----------------------------------------------------------------------
  // 市场分析
  // -----------------------------------------------------------------------

  async createMarketAnalysis(
    principal: Principal,
    input: CreateMarketAnalysisInput,
  ): Promise<{ analysis: MarketAnalysis; evidence: MarketEvidence[] }> {
    return this.tenantTx(principal.tenantId, async (client) => {
      await client.query('SELECT id FROM companies WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [principal.tenantId, input.companyId]);
      if (input.id) {
        const existing = await client.query('SELECT * FROM market_analysis_versions WHERE tenant_id=$1 AND company_id=$2 AND id=$3', [
          principal.tenantId,
          input.companyId,
          input.id,
        ]);
        if (existing.rows[0]) {
          const evidence = await client.query(
            'SELECT * FROM market_evidence WHERE tenant_id=$1 AND market_analysis_id=$2 ORDER BY accessed_at',
            [principal.tenantId, input.id],
          );
          return { analysis: mapMarketAnalysis(existing.rows[0]), evidence: evidence.rows.map(mapMarketEvidence) };
        }
      }
      const next = await client.query(
        'SELECT COALESCE(MAX(version),0)+1 AS next_version FROM market_analysis_versions WHERE tenant_id=$1 AND company_id=$2',
        [principal.tenantId, input.companyId],
      );
      const id = input.id ?? randomUUID();
      const result = await client.query(
        `INSERT INTO market_analysis_versions (id,tenant_id,company_id,profile_version_id,version,status,model_provider,model_name,model_mode,scope_json,analysis_json,created_by)
         VALUES ($1,$2,$3,$4,$5,'COMPLETED',$6,$7,$8,$9,$10,$11) RETURNING *`,
        [
          id,
          principal.tenantId,
          input.companyId,
          input.profileVersionId,
          next.rows[0]!.next_version,
          input.modelProvider,
          input.modelName,
          input.modelMode,
          input.scope,
          input.analysis,
          principal.userId,
        ],
      );
      const evidence: MarketEvidence[] = [];
      for (const item of input.evidence) {
        const evidenceResult = await client.query(
          `INSERT INTO market_evidence (id,tenant_id,market_analysis_id,evidence_type,claim,source_url,source_title,published_at,source_tier,confidence,country_code,source_excerpt,verified_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [
            randomUUID(),
            principal.tenantId,
            id,
            item.evidenceType,
            item.claim,
            item.sourceUrl,
            item.sourceTitle,
            item.publishedAt,
            item.sourceTier,
            item.confidence,
            item.countryCode ?? null,
            item.sourceExcerpt ?? null,
            item.verifiedAt ?? null,
          ],
        );
        evidence.push(mapMarketEvidence(evidenceResult.rows[0]!));
      }
      return { analysis: mapMarketAnalysis(result.rows[0]!), evidence };
    });
  }

  async listMarketAnalyses(principal: Principal, companyId: string): Promise<MarketAnalysis[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query('SELECT * FROM market_analysis_versions WHERE tenant_id=$1 AND company_id=$2 ORDER BY version DESC', [
          principal.tenantId,
          companyId,
        ])
      ).rows.map(mapMarketAnalysis),
    );
  }

  async getMarketAnalysis(principal: Principal, companyId: string, id: string): Promise<MarketAnalysis | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM market_analysis_versions WHERE tenant_id=$1 AND company_id=$2 AND id=$3', [
        principal.tenantId,
        companyId,
        id,
      ]);
      return r.rows[0] ? mapMarketAnalysis(r.rows[0]) : null;
    });
  }

  async getProfileVersion(principal: Principal, companyId: string, id: string): Promise<ProfileVersion | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM profile_versions WHERE tenant_id=$1 AND company_id=$2 AND id=$3', [
        principal.tenantId,
        companyId,
        id,
      ]);
      return r.rows[0] ? mapProfile(r.rows[0]) : null;
    });
  }

  async getLatestMarketAnalysis(principal: Principal, companyId: string): Promise<MarketAnalysis | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        'SELECT * FROM market_analysis_versions WHERE tenant_id=$1 AND company_id=$2 ORDER BY version DESC LIMIT 1',
        [principal.tenantId, companyId],
      );
      return result.rows[0] ? mapMarketAnalysis(result.rows[0]) : null;
    });
  }

  async listMarketEvidence(principal: Principal, marketAnalysisId: string): Promise<MarketEvidence[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM market_evidence WHERE tenant_id=$1 AND market_analysis_id=$2 ORDER BY accessed_at', [
        principal.tenantId,
        marketAnalysisId,
      ]);
      return result.rows.map(mapMarketEvidence);
    });
  }

  // -----------------------------------------------------------------------
  // 贸易单据 / 报价版本
  // -----------------------------------------------------------------------

  async createTradeDocument(p: Principal, companyId: string, document: CreateTradeDocumentInput): Promise<TradeDocument> {
    return this.tenantTx(p.tenantId, async (c) => {
      const snapshot = {
        ...document,
        id: randomUUID(),
        tenantId: p.tenantId,
        companyId,
        createdAt: new Date().toISOString(),
        createdBy: p.userId,
      } as TradeDocument;
      const r = await c.query(
        'INSERT INTO trade_documents(id,tenant_id,company_id,version_id,document_key,snapshot) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,company_id,document_key) DO UPDATE SET document_key=EXCLUDED.document_key RETURNING snapshot',
        [snapshot.id, p.tenantId, companyId, document.versionId, document.key, snapshot],
      );
      return r.rows[0]!.snapshot as TradeDocument;
    });
  }

  async listTradeDocuments(p: Principal, companyId: string, versionId: string): Promise<TradeDocument[]> {
    return this.tenantTx(p.tenantId, async (c) =>
      (
        await c.query('SELECT snapshot FROM trade_documents WHERE tenant_id=$1 AND company_id=$2 AND version_id=$3', [
          p.tenantId,
          companyId,
          versionId,
        ])
      ).rows.map((r) => r.snapshot as TradeDocument),
    );
  }

  /**
   * 报价不可变版本（缺口修复）。语义对齐旧 quotation-postgres.cjs：
   * 公司级 advisory xact lock 串行化 revision 分配与幂等判定；
   * 幂等键重复且内容一致 → replayed:true 返回原快照；内容不一致 → 409；
   * 成功写入 quotation_versions + quotation_audit。版本不可变由触发器强制。
   */
  async createQuoteVersion({
    tenantId,
    companyId,
    actorId,
    idempotencyKey,
    requestHash,
    candidate,
  }: CreateQuoteVersionInput): Promise<CreateQuoteVersionResult> {
    return this.tenantTx(tenantId, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [tenantId + ':' + companyId]);
      const found = await db.query(
        'SELECT request_hash, snapshot FROM quotation_versions WHERE tenant_id=$1 AND company_id=$2 AND idempotency_key=$3',
        [tenantId, companyId, idempotencyKey],
      );
      if (found.rows.length) {
        // request_hash 为 char(64)，短哈希右侧补空格；sha256 hex 恒为 64 位，trimEnd 不影响真实语义
        if (String(found.rows[0]!.request_hash).trimEnd() !== requestHash)
          throw Object.assign(new Error('同一提交标识不能用于不同报价内容'), { statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' });
        return { version: found.rows[0]!.snapshot as QuoteVersion, replayed: true };
      }
      const sequence = await db.query(
        'SELECT COALESCE(MAX(revision),0)+1 AS next FROM quotation_versions WHERE tenant_id=$1 AND company_id=$2',
        [tenantId, companyId],
      );
      const version = {
        ...candidate,
        revision: Number(sequence.rows[0]!.next),
        tenantId,
        workspaceId: companyId,
        createdBy: actorId,
      } as QuoteVersion;
      await db.query(
        'INSERT INTO quotation_versions(id,tenant_id,company_id,revision,idempotency_key,request_hash,snapshot,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)',
        [
          version.id,
          tenantId,
          companyId,
          version.revision,
          idempotencyKey,
          requestHash,
          JSON.stringify(version),
          actorId,
          version.createdAt,
        ],
      );
      await db.query('INSERT INTO quotation_audit(tenant_id,company_id,quote_id,actor_id,action,occurred_at) VALUES($1,$2,$3,$4,$5,$6)', [
        tenantId,
        companyId,
        version.id,
        actorId,
        'quote.version_created',
        version.createdAt,
      ]);
      return { version, replayed: false };
    });
  }

  async listQuoteVersions(tenantId: string, companyId: string): Promise<QuoteVersion[]> {
    return this.tenantTx(tenantId, async (c) =>
      (
        await c.query('SELECT snapshot FROM quotation_versions WHERE tenant_id=$1 AND company_id=$2 ORDER BY revision DESC', [
          tenantId,
          companyId,
        ])
      ).rows.map((x) => x.snapshot as QuoteVersion),
    );
  }

  // -----------------------------------------------------------------------
  // 获客
  // -----------------------------------------------------------------------

  async createDiscoveryJob(principal: Principal, input: CreateDiscoveryJobInput): Promise<{ job: DiscoveryJob; leads: LeadCompany[] }> {
    const candidates = [...new Map(input.leads.map((lead) => [lead.dedupeKey, lead])).values()];
    const job = await this.tenantTx(principal.tenantId, async (client) => {
      const jobId = input.id ?? randomUUID();
      if (input.id) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [principal.tenantId, input.id]);
        const existing = await client.query('SELECT * FROM discovery_jobs WHERE tenant_id=$1 AND company_id=$2 AND id=$3', [
          principal.tenantId,
          input.companyId,
          input.id,
        ]);
        if (existing.rows[0]) return mapDiscoveryJob(existing.rows[0]);
      }
      const jobResult = await client.query(
        `INSERT INTO discovery_jobs (id,tenant_id,company_id,market_analysis_id,mode,status,criteria_json,target_count,result_count,model_provider,model_name,model_mode,requested_by)
         VALUES ($1,$2,$3,$4,$5,'COMPLETED',$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [
          jobId,
          principal.tenantId,
          input.companyId,
          input.marketAnalysisId,
          input.mode,
          input.criteria,
          input.targetCount,
          candidates.length,
          input.modelProvider,
          input.modelName,
          input.modelMode,
          principal.userId,
        ],
      );
      for (let rank = 0; rank < candidates.length; rank += 1) {
        const lead = candidates[rank]!;
        const leadResult = await client.query(
          `INSERT INTO lead_companies (id,tenant_id,legal_name,domain,country_code,buyer_type,fit_score,intent_score,reachability_score,status,dedupe_key,profile_json)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CANDIDATE',$10,$11)
           ON CONFLICT (tenant_id,dedupe_key) DO UPDATE SET dedupe_key=EXCLUDED.dedupe_key
           RETURNING *`,
          [
            randomUUID(),
            principal.tenantId,
            lead.legalName,
            lead.domain,
            lead.countryCode,
            lead.buyerType,
            lead.fitScore,
            lead.intentScore,
            lead.reachabilityScore,
            lead.dedupeKey,
            lead.profile,
          ],
        );
        const leadId = String(leadResult.rows[0]!.id);
        const createdAt = new Date().toISOString();
        const assessment: LeadCompany = {
          ...lead,
          id: leadId,
          tenantId: principal.tenantId,
          discoveryJobId: jobId,
          status: 'CANDIDATE',
          createdAt,
          evidence: lead.evidence.map((item) => ({
            ...item,
            id: randomUUID(),
            tenantId: principal.tenantId,
            leadId,
            accessedAt: item.accessedAt ?? createdAt,
          })),
          contacts: lead.contacts.map((item) => ({ ...item, id: randomUUID(), tenantId: principal.tenantId, leadId })),
        };
        await client.query(
          'INSERT INTO discovery_job_leads (tenant_id,discovery_job_id,lead_id,rank,assessment) VALUES ($1,$2,$3,$4,$5::jsonb)',
          [principal.tenantId, jobId, leadId, rank + 1, JSON.stringify(assessment)],
        );
        for (const evidence of lead.evidence) {
          await client.query(
            `INSERT INTO lead_evidence (id,tenant_id,lead_id,evidence_type,claim,source_url,source_title,published_at,accessed_at,source_tier,confidence)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
            [
              randomUUID(),
              principal.tenantId,
              leadId,
              evidence.evidenceType,
              evidence.claim,
              evidence.sourceUrl,
              evidence.sourceTitle,
              evidence.publishedAt,
              evidence.accessedAt ?? new Date().toISOString(),
              evidence.sourceTier,
              evidence.confidence,
            ],
          );
        }
        for (const contact of lead.contacts) {
          await client.query(
            `INSERT INTO lead_contacts (id,tenant_id,lead_id,full_name,job_title,email,linkedin_url,facebook_url,whatsapp,verification_status)
             SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10
             WHERE NOT EXISTS (SELECT 1 FROM lead_contacts WHERE tenant_id=$2 AND lead_id=$3 AND full_name=$4 AND job_title=$5)`,
            [
              randomUUID(),
              principal.tenantId,
              leadId,
              contact.fullName,
              contact.jobTitle,
              contact.email,
              contact.linkedinUrl,
              contact.facebookUrl,
              contact.whatsapp,
              contact.verificationStatus,
            ],
          );
        }
      }
      return mapDiscoveryJob(jobResult.rows[0]!);
    });
    return { job, leads: await this.listDiscoveryLeads(principal, job.id) };
  }

  async getDiscoveryJob(principal: Principal, jobId: string): Promise<DiscoveryJob | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM discovery_jobs WHERE tenant_id=$1 AND id=$2', [principal.tenantId, jobId]);
      return result.rows[0] ? mapDiscoveryJob(result.rows[0]) : null;
    });
  }

  async getLeadEvidence(principal: Principal, leadId: string, companyId?: string): Promise<LeadEvidence[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      if (companyId) {
        // 仅供没有内嵌批次快照的旧客户回读。lead_evidence 按租户共享，不可混入另一家本方的研究。
        const { rows } = await client.query<{ evidence: LeadEvidence[] | null; shared: boolean }>(
          `SELECT jl.assessment->'evidence' AS evidence, j.company_id<>$3 AS shared
           FROM discovery_job_leads jl JOIN discovery_jobs j ON j.tenant_id=jl.tenant_id AND j.id=jl.discovery_job_id
           WHERE jl.tenant_id=$1 AND jl.lead_id=$2 ORDER BY j.created_at DESC`,
          [principal.tenantId, leadId, companyId],
        );
        const scoped = rows.filter((row) => !row.shared);
        if (!scoped.length) return [];
        const snapshot = scoped.find((row) => Array.isArray(row.evidence));
        if (snapshot) return snapshot.evidence!;
        if (rows.some((row) => row.shared)) return [];
      }
      const result = await client.query('SELECT * FROM lead_evidence WHERE tenant_id=$1 AND lead_id=$2 ORDER BY accessed_at DESC', [
        principal.tenantId,
        leadId,
      ]);
      return result.rows.map(mapLeadEvidence);
    });
  }

  private async readLead(client: PoolClient, principal: Principal, row: PgRow): Promise<LeadCompany> {
    if (row.assessment) return row.assessment as LeadCompany;
    const evidence = await client.query('SELECT * FROM lead_evidence WHERE tenant_id=$1 AND lead_id=$2 ORDER BY accessed_at DESC', [
      principal.tenantId,
      row.id,
    ]);
    const contacts = await client.query('SELECT * FROM lead_contacts WHERE tenant_id=$1 AND lead_id=$2 ORDER BY created_at', [
      principal.tenantId,
      row.id,
    ]);
    return mapLeadCompany(row, evidence.rows.map(mapLeadEvidence), contacts.rows.map(mapLeadContact));
  }

  async listDiscoveryLeads(principal: Principal, jobId: string): Promise<LeadCompany[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const rows = await client.query(
        `SELECT l.*, jl.discovery_job_id, jl.assessment FROM discovery_job_leads jl
         JOIN lead_companies l ON l.id=jl.lead_id AND l.tenant_id=jl.tenant_id
         WHERE jl.tenant_id=$1 AND jl.discovery_job_id=$2 ORDER BY jl.rank`,
        [principal.tenantId, jobId],
      );
      const items: LeadCompany[] = [];
      for (const row of rows.rows) items.push(await this.readLead(client, principal, row));
      return items;
    });
  }

  async listCompanyDiscoveryJobs(principal: Principal, companyId: string): Promise<DiscoveryJob[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query('SELECT * FROM discovery_jobs WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC', [
          principal.tenantId,
          companyId,
        ])
      ).rows.map(mapDiscoveryJob),
    );
  }

  /** 新客计划只读取历史主体标识，不拉取联系人或整批调研。 */
  async knownBuyerIdentities(p: Principal, companyId: string, country: string) {
    return this.tenantTx(
      p.tenantId,
      async (client) =>
        (
          await client.query<{ legalName: string; domain: string | null }>(
            `SELECT legal_name AS "legalName", domain FROM customer_records WHERE tenant_id=$1 AND company_id=$2 AND country_code=$3
       UNION
       SELECT COALESCE(jl.assessment->>'legalName', l.legal_name), COALESCE(jl.assessment->>'domain', l.domain)
       FROM discovery_jobs j JOIN discovery_job_leads jl ON jl.tenant_id=j.tenant_id AND jl.discovery_job_id=j.id
       JOIN lead_companies l ON l.tenant_id=jl.tenant_id AND l.id=jl.lead_id
       WHERE j.tenant_id=$1 AND j.company_id=$2 AND j.status='COMPLETED'
         AND COALESCE(jl.assessment->>'countryCode',l.country_code)=$3`,
            [p.tenantId, companyId, country],
          )
        ).rows,
    );
  }

  async searchDiscoveryLeads(principal: Principal, companyId: string, search: DiscoveryLeadSearch): Promise<DiscoveryLeadMatch[]> {
    const query = normalizedFactText(search.query ?? '');
    const domain = domainKey(query) || query;
    return this.tenantTx(principal.tenantId, async (client) => {
      const distinct = search.perProduct ? "id,lower(regexp_replace(btrim(normalize(product, NFKC)), '[[:space:]]+', ' ', 'g'))" : 'id';
      const result = await client.query(
        `WITH scoped AS (
           SELECT l.*, jl.discovery_job_id, jl.assessment, jl.rank, j.created_at AS researched_at,
                  j.market_analysis_id, j.model_mode,
                  COALESCE(j.criteria_json->>'product', m.scope_json->>'product', '') AS product
           FROM discovery_jobs j
           JOIN discovery_job_leads jl ON jl.tenant_id=j.tenant_id AND jl.discovery_job_id=j.id
           JOIN lead_companies l ON l.tenant_id=jl.tenant_id AND l.id=jl.lead_id
           JOIN market_analysis_versions m ON m.tenant_id=j.tenant_id AND m.company_id=j.company_id AND m.id=j.market_analysis_id
           WHERE j.tenant_id=$1 AND j.company_id=$2 AND j.status='COMPLETED'
             AND ($3::uuid IS NULL OR j.market_analysis_id=$3)
             AND ($4::text IS NULL OR COALESCE(jl.assessment->>'countryCode', l.country_code)=$4)
             AND ($5='' OR strpos(lower(regexp_replace(btrim(normalize(COALESCE(jl.assessment->>'legalName', l.legal_name), NFKC)), '[[:space:]]+', ' ', 'g')), $5)>0
                        OR strpos(lower(COALESCE(jl.assessment->>'domain', l.domain, '')), $6)>0)
         ), latest AS (
           SELECT DISTINCT ON (${distinct}) * FROM scoped
           WHERE ($7='' OR lower(regexp_replace(btrim(normalize(product, NFKC)), '[[:space:]]+', ' ', 'g'))=$7)
           ORDER BY ${distinct}, researched_at DESC, discovery_job_id DESC
         )
         SELECT * ${search.activeWithTotal ? ',count(*) OVER() as match_total' : ''} FROM latest
         WHERE (NOT $9::boolean OR coalesce(assessment->>'status',status::text)<>'REJECTED')
         ORDER BY researched_at DESC, discovery_job_id DESC, rank,id LIMIT $8 OFFSET $10`,
        [
          principal.tenantId,
          companyId,
          search.reportId ?? null,
          search.countryCode ?? null,
          query,
          domain,
          normalizedFactText(search.product ?? ''),
          search.limit,
          search.activeWithTotal ?? false,
          search.offset ?? 0,
        ],
      );
      const matches: DiscoveryLeadMatch[] = [];
      for (const row of result.rows) {
        matches.push({
          ...(search.activeWithTotal ? { total: Number(row.match_total) } : {}),
          lead: await this.readLead(client, principal, row),
          reportId: String(row.market_analysis_id),
          product: String(row.product),
          researchedAt: iso(row.researched_at),
          modelMode: String(row.model_mode),
        });
      }
      return matches;
    });
  }

  // -----------------------------------------------------------------------
  // 客户工作库
  // -----------------------------------------------------------------------

  async collectLeads(principal: Principal, companyId: string, leadIds: string[], origin: ResearchOrigin): Promise<CollectLeadsResult> {
    const uniqueLeadIds = [...new Set(leadIds)];
    const customerIds = new Set<string>();
    const createdTaskIds: string[] = [];
    let createdCount = 0;
    await this.tenantTx(principal.tenantId, async (client) => {
      await client.query('SELECT id FROM companies WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [principal.tenantId, companyId]);
      const allowed = await client.query(
        `SELECT DISTINCT ON (l.id) l.*, jl.assessment, jl.discovery_job_id FROM lead_companies l
         JOIN discovery_job_leads jl ON jl.lead_id=l.id AND jl.tenant_id=l.tenant_id
         JOIN discovery_jobs j ON j.id=jl.discovery_job_id AND j.tenant_id=jl.tenant_id
         WHERE l.tenant_id=$1 AND j.company_id=$2 AND l.id=ANY($3::uuid[]) AND ($4::uuid IS NULL OR j.id=$4)
         ORDER BY l.id,j.created_at DESC,j.id`,
        [principal.tenantId, companyId, uniqueLeadIds, origin?.jobId ?? null],
      );
      const addContacts = async (contacts: CustomerContact[]) => {
        for (const c of contacts) {
          await client.query(
            'INSERT INTO customer_contacts (id,tenant_id,customer_id,full_name,job_title,email,linkedin_url,facebook_url,whatsapp,verification_status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
            [
              c.id,
              principal.tenantId,
              c.customerId,
              c.fullName,
              c.jobTitle,
              c.email,
              c.linkedinUrl,
              c.facebookUrl,
              c.whatsapp,
              c.verificationStatus,
            ],
          );
        }
      };
      for (const row of allowed.rows) {
        const lead = await this.readLead(client, principal, row);
        // 集团不同法人可共用网站，仅域名相同不足以共享采购联系人和依据。
        const match = await client.query(
          'SELECT id,profile_json FROM customer_records WHERE tenant_id=$1 AND company_id=$2 AND (source_lead_id=$3 OR (country_code=$4 AND lower(legal_name)=lower($5))) ORDER BY (source_lead_id=$3) DESC NULLS LAST, created_at LIMIT 1 FOR UPDATE',
          [principal.tenantId, companyId, lead.id, lead.countryCode, lead.legalName],
        );
        if (match.rows.length) {
          const record = match.rows[0]!;
          const existing = (
            await client.query('SELECT * FROM customer_contacts WHERE tenant_id=$1 AND customer_id=$2', [principal.tenantId, record.id])
          ).rows.map(mapCustomerContact);
          const added = contactsToCollect(lead, String(record.id), existing);
          const profile = withOrigin((record.profile_json ?? {}) as JsonObject, origin, lead, [...existing, ...added]);
          await addContacts(added);
          if (profile !== record.profile_json)
            await client.query('UPDATE customer_records SET profile_json=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2', [
              principal.tenantId,
              record.id,
              profile,
            ]);
          customerIds.add(String(record.id));
          continue;
        }
        const customerId = randomUUID();
        const contactsOfLead = contactsToCollect(lead, customerId);
        const nextAction = contactsOfLead.length ? '复核联系人与可用渠道' : '补充采购、技术或项目决策人';
        const customerResult = await client.query(
          `INSERT INTO customer_records (id,tenant_id,company_id,source_lead_id,legal_name,domain,country_code,buyer_type,status,owner_user_id,next_action,tags,profile_json)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'VERIFYING',$9,$10,$11,$12)
           ON CONFLICT (tenant_id,company_id,source_lead_id) DO NOTHING RETURNING *`,
          [
            customerId,
            principal.tenantId,
            companyId,
            lead.id,
            lead.legalName,
            lead.domain,
            lead.countryCode,
            lead.buyerType,
            principal.userId,
            nextAction,
            [String(lead.buyerType), String(lead.countryCode)],
            withOrigin({ matchScore: lead.fitScore, ...lead.profile, sourceEvidence: lead.evidence }, origin, lead, contactsOfLead),
          ],
        );
        if (!customerResult.rows[0]) continue;
        customerIds.add(customerId);
        createdCount += 1;
        await addContacts(contactsOfLead);
        const taskInputs = verificationTaskInputs(contactsOfLead.length > 0);
        for (const task of taskInputs) {
          const taskId = randomUUID();
          await client.query(
            'INSERT INTO customer_work_tasks (id,tenant_id,company_id,customer_id,type,title,status,assignee_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
            [taskId, principal.tenantId, companyId, customerId, task.type, task.title, 'TODO', principal.userId],
          );
          createdTaskIds.push(taskId);
        }
      }
    });
    const customers = (await this.listCustomers(principal, companyId)).filter((item) => customerIds.has(item.id));
    const tasks = (await Promise.all(customers.map((item) => this.listCustomerTasks(principal, item.id))))
      .flat()
      .filter((item) => createdTaskIds.includes(item.id));
    return { customers, tasks, createdCount, existingCount: customers.length - createdCount };
  }

  async createCustomerIntake(
    principal: Principal,
    companyId: string,
    rows: IntakeRowInput[],
    preview: boolean,
  ): Promise<IntakeResultItem[]> {
    return this.tenantTx(principal.tenantId, async (c) => {
      await c.query('SELECT id FROM companies WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [principal.tenantId, companyId]);
      const data = await c.query('SELECT * FROM customer_records WHERE tenant_id=$1 AND company_id=$2', [principal.tenantId, companyId]);
      const contacts = await c.query(
        'SELECT c.* FROM customer_contacts c JOIN customer_records a ON a.tenant_id=c.tenant_id AND a.id=c.customer_id WHERE a.tenant_id=$1 AND a.company_id=$2',
        [principal.tenantId, companyId],
      );
      const all = data.rows.map((row) =>
        mapCustomer(row, contacts.rows.filter((item) => item.customer_id === row.id).map(mapCustomerContact)),
      );
      const original = new Set(data.rows.map((x) => String(x.id)));
      const contactIds = new Set(contacts.rows.map((x) => String(x.id)));
      const { changes, items } = intakeRows(principal, companyId, all, rows);
      if (!preview)
        for (const x of changes) {
          if (!original.has(x.id))
            await c.query(
              'INSERT INTO customer_records(id,tenant_id,company_id,source_lead_id,legal_name,domain,country_code,buyer_type,status,owner_user_id,next_action,tags,profile_json) VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
              [
                x.id,
                principal.tenantId,
                companyId,
                x.legalName,
                x.domain,
                x.countryCode,
                x.buyerType,
                x.status,
                x.ownerUserId,
                x.nextAction,
                x.tags,
                x.profile,
              ],
            );
          else
            await c.query('UPDATE customer_records SET profile_json=$3::jsonb,updated_at=now() WHERE tenant_id=$1 AND id=$2', [
              principal.tenantId,
              x.id,
              JSON.stringify(x.profile),
            ]);
          for (const v of x.contacts)
            if (!contactIds.has(v.id))
              await c.query(
                'INSERT INTO customer_contacts(id,tenant_id,customer_id,full_name,job_title,email,linkedin_url,facebook_url,whatsapp,verification_status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
                [
                  v.id,
                  principal.tenantId,
                  x.id,
                  v.fullName,
                  v.jobTitle,
                  v.email,
                  v.linkedinUrl,
                  v.facebookUrl,
                  v.whatsapp,
                  v.verificationStatus,
                ],
              );
          // 新创建的 VERIFYING 客户必须带核验清单（与 collectLeads 同一事实来源）——
          // 勘探/手工/来信录入曾零任务直入，核验面板空荡、用户找不到放行路径（Groschopp 事故）。
          // 部分唯一索引 + ON CONFLICT DO NOTHING 保证重入幂等。
          if (!original.has(x.id) && x.status === 'VERIFYING')
            for (const taskInput of verificationTaskInputs(x.contacts.length > 0))
              await c.query(
                'INSERT INTO customer_work_tasks (id,tenant_id,company_id,customer_id,type,title,status,assignee_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
                [randomUUID(), principal.tenantId, companyId, x.id, taskInput.type, taskInput.title, 'TODO', principal.userId],
              );
        }
      return items;
    });
  }

  async createCustomerMemory(
    principal: Principal,
    customerId: string,
    entry: CustomerMemoryEntryInput,
    expected: number,
  ): Promise<CustomerMemoryEntry[] | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM customer_records WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [principal.tenantId, customerId]);
      if (!r.rows[0]) return null;
      const profile = (r.rows[0].profile_json || {}) as JsonObject;
      const memory = addMemory({ profile }, entry, expected);
      await c.query('UPDATE customer_records SET profile_json=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2', [
        principal.tenantId,
        customerId,
        { ...profile, communicationMemory: memory },
      ]);
      return memory;
    });
  }

  async listContactOptOuts(principal: Principal, companyId: string, customerId?: string) {
    const requests = new Map<string, string>();
    const rows = await this.tenantTx(
      principal.tenantId,
      async (c) =>
        (
          await c.query<{ id: string; customer_id: string; original_text: string }>(
            "SELECT id,customer_id,original_text FROM conversation_messages WHERE tenant_id=$1 AND company_id=$2 AND direction='INBOUND' AND ($3::uuid IS NULL OR customer_id=$3) AND original_text ~* $4 ORDER BY occurred_at DESC,created_at DESC,id DESC",
            [principal.tenantId, companyId, customerId ?? null, optOutMarkers],
          )
        ).rows,
    );
    for (const row of rows)
      if (!requests.has(row.customer_id) && requestsNoContact(row.original_text)) requests.set(row.customer_id, row.id);
    return requests;
  }

  async listCustomers(principal: Principal, companyId: string): Promise<Customer[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const rows = await client.query('SELECT * FROM customer_records WHERE tenant_id=$1 AND company_id=$2 ORDER BY updated_at DESC', [
        principal.tenantId,
        companyId,
      ]);
      if (!rows.rowCount) return [];
      const contacts = await client.query(
        'SELECT * FROM customer_contacts WHERE tenant_id=$1 AND customer_id=ANY($2::uuid[]) ORDER BY created_at',
        [principal.tenantId, rows.rows.map((row) => row.id)],
      );
      const grouped = new Map<string, Customer['contacts']>();
      for (const item of contacts.rows) {
        const bucket = grouped.get(item.customer_id) ?? [];
        bucket.push(mapCustomerContact(item));
        grouped.set(item.customer_id, bucket);
      }
      return rows.rows.map((row) => mapCustomer(row, grouped.get(row.id) ?? []));
    });
  }

  async getCustomer(principal: Principal, customerId: string): Promise<Customer | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const row = await client.query('SELECT * FROM customer_records WHERE tenant_id=$1 AND id=$2', [principal.tenantId, customerId]);
      if (!row.rows[0]) return null;
      const contacts = await client.query('SELECT * FROM customer_contacts WHERE tenant_id=$1 AND customer_id=$2 ORDER BY created_at', [
        principal.tenantId,
        customerId,
      ]);
      return mapCustomer(row.rows[0], contacts.rows.map(mapCustomerContact));
    });
  }

  async updateCustomer(principal: Principal, customerId: string, patch: UpdateCustomerPatch): Promise<Customer | null> {
    await this.tenantTx(principal.tenantId, async (client) => {
      await client.query(
        `UPDATE customer_records SET
          status=COALESCE($3,status), owner_user_id=COALESCE($4,owner_user_id),
          next_action=COALESCE($5,next_action), next_action_at=CASE WHEN $6::boolean THEN $7::timestamptz ELSE next_action_at END,
          tags=COALESCE($8,tags), updated_at=now()
         WHERE tenant_id=$1 AND id=$2`,
        [
          principal.tenantId,
          customerId,
          patch.status ?? null,
          patch.ownerUserId ?? null,
          patch.nextAction ?? null,
          Object.prototype.hasOwnProperty.call(patch, 'nextActionAt'),
          patch.nextActionAt ?? null,
          patch.tags ?? null,
        ],
      );
    });
    return this.getCustomer(principal, customerId);
  }

  async listCustomerTasks(principal: Principal, customerId: string): Promise<CustomerTask[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        'SELECT * FROM customer_work_tasks WHERE tenant_id=$1 AND customer_id=$2 ORDER BY status,created_at',
        [principal.tenantId, customerId],
      );
      return result.rows.map(mapCustomerTask);
    });
  }

  async getCustomerTask(principal: Principal, taskId: string): Promise<CustomerTask | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM customer_work_tasks WHERE tenant_id=$1 AND id=$2', [principal.tenantId, taskId]);
      return result.rows[0] ? mapCustomerTask(result.rows[0]) : null;
    });
  }

  async decideCustomerTask(principal: Principal, taskId: string, status: string): Promise<CustomerTask | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        "UPDATE customer_work_tasks SET status=$3::work_task_status,completed_at=CASE WHEN $3::text='DONE' THEN now() ELSE NULL END WHERE tenant_id=$1 AND id=$2 RETURNING *",
        [principal.tenantId, taskId, status],
      );
      return result.rows[0] ? mapCustomerTask(result.rows[0]) : null;
    });
  }

  async createCustomerChannel(principal: Principal, input: CreateCustomerChannelInput): Promise<CustomerChannel> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        `INSERT INTO customer_channels (id,tenant_id,company_id,customer_id,contact_id,type,scope,address,display_name,verification_status,source_url,created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (tenant_id,customer_id,type,address) DO UPDATE SET
           display_name=CASE WHEN customer_channels.verification_status='UNVERIFIED' AND EXCLUDED.verification_status<>'UNVERIFIED' THEN EXCLUDED.display_name ELSE customer_channels.display_name END,
           verification_status=CASE WHEN customer_channels.verification_status='UNVERIFIED' THEN EXCLUDED.verification_status ELSE customer_channels.verification_status END,
           source_url=CASE WHEN customer_channels.verification_status='UNVERIFIED' AND EXCLUDED.verification_status<>'UNVERIFIED' THEN COALESCE(EXCLUDED.source_url,customer_channels.source_url) ELSE customer_channels.source_url END, updated_at=now()
         RETURNING *`,
        [
          randomUUID(),
          principal.tenantId,
          input.companyId,
          input.customerId,
          input.contactId,
          input.type,
          input.scope,
          input.address,
          input.displayName,
          input.verificationStatus,
          input.sourceUrl,
          principal.userId,
        ],
      );
      return mapCustomerChannel(result.rows[0]!);
    });
  }

  async listCompanyChannels(principal: Principal, companyId: string): Promise<CustomerChannel[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (await c.query('SELECT * FROM customer_channels WHERE tenant_id=$1 AND company_id=$2', [principal.tenantId, companyId])).rows.map(
        mapCustomerChannel,
      ),
    );
  }

  async listCustomerChannels(principal: Principal, customerId: string): Promise<CustomerChannel[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM customer_channels WHERE tenant_id=$1 AND customer_id=$2 ORDER BY updated_at DESC', [
        principal.tenantId,
        customerId,
      ]);
      return result.rows.map(mapCustomerChannel);
    });
  }

  // -----------------------------------------------------------------------
  // 触达草稿
  // -----------------------------------------------------------------------

  async createOutreachDraft(principal: Principal, input: CreateOutreachDraftInput): Promise<OutreachDraft> {
    return this.tenantTx(principal.tenantId, async (client) => {
      await client.query('SELECT id FROM customer_records WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [principal.tenantId, input.customerId]);
      if (input.id) {
        const existing = await client.query(
          'SELECT * FROM outreach_drafts WHERE tenant_id=$1 AND id=$2 AND company_id=$3 AND customer_id=$4 AND channel_id=$5',
          [principal.tenantId, input.id, input.companyId, input.customerId, input.channelId],
        );
        if (existing.rows[0]) return mapOutreachDraft(existing.rows[0]);
      }
      const next = await client.query(
        'SELECT COALESCE(MAX(version),0)+1 AS next_version FROM outreach_drafts WHERE tenant_id=$1 AND customer_id=$2 AND channel_id=$3',
        [principal.tenantId, input.customerId, input.channelId],
      );
      if (input.parentDraftId) {
        await client.query(
          "UPDATE outreach_drafts SET status='SUPERSEDED',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND customer_id=$3 AND status IN ('DRAFT','REVIEWED','COPIED')",
          [principal.tenantId, input.parentDraftId, input.customerId],
        );
      }
      const result = await client.query(
        `INSERT INTO outreach_drafts
          (id,tenant_id,company_id,customer_id,channel_id,channel_type,target_language,subject,chinese_text,localized_text,
           rationale,warnings,evidence_claim_ids,model_provider,model_name,model_mode,version,status,parent_draft_id,execution_mode,created_by,origin,attachment_source_ids,quote_attachment)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'DRAFT',$18,'MANUAL_COPY',$19,$20,$21,$22)
         RETURNING *`,
        [
          input.id ?? randomUUID(),
          principal.tenantId,
          input.companyId,
          input.customerId,
          input.channelId,
          input.channelType,
          input.targetLanguage,
          input.subject,
          input.chineseText,
          input.localizedText,
          JSON.stringify(input.rationale),
          JSON.stringify(input.warnings),
          input.evidenceClaimIds,
          input.modelProvider,
          input.modelName,
          input.modelMode,
          next.rows[0]!.next_version,
          input.parentDraftId,
          principal.userId,
          input.origin ?? 'AI',
          JSON.stringify(input.attachmentSourceIds ?? []),
          input.quoteAttachment ? JSON.stringify(input.quoteAttachment) : null,
        ],
      );
      return mapOutreachDraft(result.rows[0]!);
    });
  }

  async getOutreachDraft(principal: Principal, draftId: string): Promise<OutreachDraft | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM outreach_drafts WHERE tenant_id=$1 AND id=$2', [principal.tenantId, draftId]);
      return result.rows[0] ? mapOutreachDraft(result.rows[0]) : null;
    });
  }

  async openDrafts(principal: Principal, companyId: string): Promise<{ id: string; customerId: string; status: string; kind: string }[]> {
    return this.tenantTx(
      principal.tenantId,
      async (c) =>
        (
          await c.query(
            `SELECT id,customer_id AS "customerId",status::text,'outreach' AS kind,updated_at FROM outreach_drafts
        WHERE tenant_id=$1 AND company_id=$2 AND status IN ('DRAFT','REVIEWED','COPIED','SENDING')
        UNION ALL SELECT id,customer_id,status::text,'reply',updated_at FROM conversation_reply_drafts
        WHERE tenant_id=$1 AND company_id=$2 AND status IN ('DRAFT','REVIEWED','COPIED','SENDING') ORDER BY updated_at DESC`,
            [principal.tenantId, companyId],
          )
        ).rows,
    );
  }

  async listOutreachDrafts(principal: Principal, customerId: string): Promise<OutreachDraft[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM outreach_drafts WHERE tenant_id=$1 AND customer_id=$2 ORDER BY created_at DESC', [
        principal.tenantId,
        customerId,
      ]);
      return result.rows.map(mapOutreachDraft);
    });
  }

  async listCompanyPendingReviewDrafts(
    principal: Principal,
    companyId: string,
  ): Promise<{ outreach: OutreachDraft[]; reply: ReplyDraft[] }> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const [outreach, reply] = await Promise.all([
        client.query("SELECT * FROM outreach_drafts WHERE tenant_id=$1 AND company_id=$2 AND status='DRAFT' ORDER BY created_at DESC", [
          principal.tenantId,
          companyId,
        ]),
        client.query(
          "SELECT * FROM conversation_reply_drafts WHERE tenant_id=$1 AND company_id=$2 AND status='DRAFT' ORDER BY created_at DESC",
          [principal.tenantId, companyId],
        ),
      ]);
      return { outreach: outreach.rows.map(mapOutreachDraft), reply: reply.rows.map(mapReplyDraft) };
    });
  }

  /** 偏差修复：executionMode patch 与内存实现对齐（旧 SQL 丢弃该字段）。 */
  async transitionOutreachDraft(
    principal: Principal,
    draftId: string,
    expectedStatus: string,
    status: string,
    patch: DraftTransitionPatch = {},
  ): Promise<OutreachDraft | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        `UPDATE outreach_drafts SET subject=COALESCE($12,subject), localized_text=COALESCE($13,localized_text),chinese_text=COALESCE($14,chinese_text),status=$4::outreach_draft_status,updated_at=now(),
          reviewed_by=CASE WHEN $4='REVIEWED' THEN $5 ELSE reviewed_by END,
          reviewed_at=CASE WHEN $4='REVIEWED' THEN now() ELSE reviewed_at END,
          copied_at=CASE WHEN $4='COPIED' THEN now() ELSE copied_at END,
          executed_at=CASE WHEN $4='EXECUTED' THEN now() ELSE executed_at END,
          external_reference=CASE WHEN $6::boolean THEN $7 ELSE external_reference END,
          execution_note=CASE WHEN $8::boolean THEN $9 ELSE execution_note END,
          execution_mode=CASE WHEN $10::boolean THEN $11 ELSE execution_mode END
         WHERE tenant_id=$1 AND id=$2 AND status=$3 RETURNING *`,
        [
          principal.tenantId,
          draftId,
          expectedStatus,
          status,
          principal.userId,
          Object.prototype.hasOwnProperty.call(patch, 'externalReference'),
          patch.externalReference ?? null,
          Object.prototype.hasOwnProperty.call(patch, 'executionNote'),
          patch.executionNote ?? null,
          Object.prototype.hasOwnProperty.call(patch, 'executionMode'),
          patch.executionMode ?? null,
          patch.reviewedContent?.subject,
          patch.reviewedContent?.localizedText,
          patch.reviewedContent?.chineseText,
        ],
      );
      return result.rows[0] ? mapOutreachDraft(result.rows[0]) : null;
    });
  }

  // -----------------------------------------------------------------------
  // 统一会话
  // -----------------------------------------------------------------------

  async ensureConversation(principal: Principal, companyId: string, customerId: string): Promise<Conversation> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query(
        `INSERT INTO customer_conversations(id,tenant_id,company_id,customer_id,owner_user_id) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(tenant_id,customer_id) DO UPDATE SET updated_at=customer_conversations.updated_at RETURNING *`,
        [randomUUID(), principal.tenantId, companyId, customerId, principal.userId],
      );
      return mapConversation(result.rows[0]!);
    });
  }

  async getConversation(principal: Principal, id: string): Promise<Conversation | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM customer_conversations WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapConversation(r.rows[0]) : null;
    });
  }

  async getCustomerConversation(principal: Principal, customerId: string): Promise<Conversation | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM customer_conversations WHERE tenant_id=$1 AND customer_id=$2', [
        principal.tenantId,
        customerId,
      ]);
      return r.rows[0] ? mapConversation(r.rows[0]) : null;
    });
  }

  async listConversations(principal: Principal, companyId: string): Promise<Conversation[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query(
          'SELECT * FROM customer_conversations WHERE tenant_id=$1 AND company_id=$2 ORDER BY COALESCE(last_message_at,updated_at) DESC',
          [principal.tenantId, companyId],
        )
      ).rows.map(mapConversation),
    );
  }

  async updateConversation(principal: Principal, id: string, patch: UpdateConversationPatch): Promise<Conversation | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `UPDATE customer_conversations SET state=COALESCE($3,state),follow_up_at=CASE WHEN $4::boolean THEN $5::timestamptz ELSE follow_up_at END,
          inquiry_type=CASE WHEN $6::boolean THEN $7::text ELSE inquiry_type END,
          inquiry_heat=CASE WHEN $6::boolean THEN $8::text ELSE inquiry_heat END,
          inquiry_summary=CASE WHEN $6::boolean THEN $9::text ELSE inquiry_summary END,
          inquiry_signals=CASE WHEN $6::boolean THEN $10::jsonb ELSE inquiry_signals END,
          inquiry_assessed_at=CASE WHEN $6::boolean THEN $11::timestamptz ELSE inquiry_assessed_at END,
          updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING *`,
        [
          principal.tenantId,
          id,
          patch.state ?? null,
          Object.prototype.hasOwnProperty.call(patch, 'followUpAt'),
          patch.followUpAt ?? null,
          Object.prototype.hasOwnProperty.call(patch, 'inquiryAssessedAt'),
          patch.inquiryType ?? null,
          patch.inquiryHeat ?? null,
          patch.inquirySummary ?? null,
          JSON.stringify(patch.inquirySignals ?? []),
          patch.inquiryAssessedAt ?? null,
        ],
      );
      return r.rows[0] ? mapConversation(r.rows[0]) : null;
    });
  }

  async createConversationMessage(principal: Principal, input: CreateConversationMessageInput): Promise<ConversationMessage> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const params = [principal.tenantId, input.conversationId];
      const { rows } = await c.query('SELECT * FROM customer_conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE', params);
      const previous = rows[0] as PgRow | undefined;
      // 去重键必须对齐唯一索引 uq_conversation_external_ref(tenant_id,channel_id,external_reference)：
      // 索引不含 customer_id，同渠道同 externalReference 跨客户同样命中去重；
      // 否则并发/跨客户写入撞 23505 上浮 500，且幂等语义与索引不一致。
      const findExisting = async () =>
        (
          await c.query('SELECT * FROM conversation_messages WHERE tenant_id=$1 AND channel_id=$2 AND external_reference=$3', [
            principal.tenantId,
            input.channelId,
            input.externalReference,
          ])
        ).rows[0] as PgRow | undefined;
      if (input.externalReference) {
        const existing = await findExisting();
        if (existing) return mapConversationMessage(existing);
      }
      const r = await c.query(
        'INSERT INTO conversation_messages(id,tenant_id,company_id,conversation_id,customer_id,channel_id,channel_type,direction,origin,original_text,chinese_text,external_reference,occurred_at,created_by,read_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING RETURNING *',
        [
          randomUUID(),
          principal.tenantId,
          input.companyId,
          input.conversationId,
          input.customerId,
          input.channelId,
          input.channelType,
          input.direction,
          input.origin,
          input.originalText,
          input.chineseText,
          input.externalReference,
          input.occurredAt,
          principal.userId,
          input.direction === 'OUTBOUND' ? new Date().toISOString() : null,
        ],
      );
      if (!r.rows[0]) {
        // 23505 幂等捕获：并发事务已写入同 (tenant,channel,external_reference) 消息，
        // 返回既有行且不重复联动会话状态（与上方 dedupe 提前返回语义一致）。
        if (input.externalReference) {
          const existing = await findExisting();
          if (existing) return mapConversationMessage(existing);
        }
        throw new Error('会话消息写入冲突且无法定位既有消息');
      }
      const newest = !previous?.last_message_at || Date.parse(input.occurredAt) >= new Date(String(previous.last_message_at)).getTime();
      await c.query(
        `UPDATE customer_conversations SET state=CASE WHEN $3 THEN $4 ELSE state END,last_message_at=GREATEST(last_message_at,$5::timestamptz),
          follow_up_at=CASE WHEN $3 THEN NULL ELSE follow_up_at END,
          latest_inbound_at=CASE WHEN $6='INBOUND' THEN GREATEST(latest_inbound_at,$5) ELSE latest_inbound_at END,
          latest_outbound_at=CASE WHEN $6='OUTBOUND' THEN GREATEST(latest_outbound_at,$5) ELSE latest_outbound_at END,
          updated_at=CASE WHEN $3 THEN now() ELSE updated_at END WHERE tenant_id=$1 AND id=$2`,
        [...params, newest, input.direction === 'INBOUND' ? 'NEEDS_REPLY' : 'WAITING_CUSTOMER', input.occurredAt, input.direction],
      );
      if (newest) {
        await c.query(
          "UPDATE conversation_reply_drafts SET status='SUPERSEDED',updated_at=now() WHERE tenant_id=$1 AND conversation_id=$2 AND status IN ('DRAFT','REVIEWED','COPIED')",
          params,
        );
        await c.query(
          "UPDATE follow_up_plans SET status='CANCELLED',updated_at=now() WHERE tenant_id=$1 AND conversation_id=$2 AND status='OPEN'",
          params,
        );
      }
      return mapConversationMessage(r.rows[0]!);
    });
  }

  async updateConversationMessageTranslation(
    principal: Principal,
    messageId: string,
    chineseText: string,
  ): Promise<ConversationMessage | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('UPDATE conversation_messages SET chinese_text=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *', [
        principal.tenantId,
        messageId,
        chineseText,
      ]);
      return r.rows[0] ? mapConversationMessage(r.rows[0]) : null;
    });
  }

  async listConversationMessages(principal: Principal, id: string): Promise<ConversationMessage[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query(
          'SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY occurred_at, created_at, id',
          [principal.tenantId, id],
        )
      ).rows.map(mapConversationMessage),
    );
  }

  async countRecentChannelMessages(
    principal: Principal,
    input: { companyId: string; customerId?: string; channelType: string; direction?: string; since: string },
  ): Promise<number> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const conditions = ['tenant_id=$1', 'company_id=$2', 'channel_type=$3', 'occurred_at>=$4'];
      const params: unknown[] = [principal.tenantId, input.companyId, input.channelType, input.since];
      if (input.customerId) {
        params.push(input.customerId);
        conditions.push('customer_id=$' + params.length);
      }
      if (input.direction) {
        params.push(input.direction);
        conditions.push('direction=$' + params.length);
      }
      const { rows } = await c.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM conversation_messages WHERE ' + conditions.join(' AND '),
        params as never[],
      );
      return Number(rows[0]?.count ?? 0);
    });
  }

  async existingMessageReferences(principal: Principal, companyId: string, refs: string[]): Promise<Set<string>> {
    if (!refs.length) return new Set();
    return this.tenantTx(principal.tenantId, async (c) => {
      const result = await c.query<{ external_reference: string }>(
        'SELECT external_reference FROM conversation_messages WHERE tenant_id=$1 AND company_id=$2 AND external_reference=ANY($3::text[])',
        [principal.tenantId, companyId, refs],
      );
      return new Set(result.rows.map((row) => row.external_reference));
    });
  }

  async olderMessages(principal: Principal, conversationId: string, before: string): Promise<ConversationMessage[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query(
          `SELECT m.* FROM conversation_messages m JOIN conversation_messages cursor_row
        ON cursor_row.tenant_id=m.tenant_id AND cursor_row.conversation_id=m.conversation_id
        WHERE m.tenant_id=$1 AND m.conversation_id=$2 AND cursor_row.id=$3
          AND (m.occurred_at,m.created_at,m.id) < (cursor_row.occurred_at,cursor_row.created_at,cursor_row.id)
        ORDER BY m.occurred_at DESC,m.created_at DESC,m.id DESC LIMIT 50`,
          [principal.tenantId, conversationId, before],
        )
      ).rows
        .reverse()
        .map(mapConversationMessage),
    );
  }

  async markConversationInboundRead(principal: Principal, conversationId: string): Promise<number> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const result = await c.query(
        `UPDATE conversation_messages SET read_at=now() WHERE tenant_id=$1 AND conversation_id=$2 AND direction='INBOUND' AND read_at IS NULL`,
        [principal.tenantId, conversationId],
      );
      return result.rowCount ?? 0;
    });
  }

  async listRecentConversationMessages(
    principal: Principal,
    conversationIds: string[],
    limit: number,
  ): Promise<Map<string, { messages: ConversationMessage[]; total: number }>> {
    const result = new Map<string, { messages: ConversationMessage[]; total: number }>();
    if (!conversationIds.length) return result;
    return this.tenantTx(principal.tenantId, async (c) => {
      // 单条窗口查询替代逐会话循环：row_number 在每会话分区内按时间倒序排名，
      // SQL 层截断到 limit（不允许内存切片）；count(*) OVER 同查询带出总数供 hasMore 判断。
      const { rows } = await c.query(
        `SELECT * FROM (
           SELECT m.*, row_number() OVER (PARTITION BY m.conversation_id ORDER BY m.occurred_at DESC, m.created_at DESC, m.id DESC) AS rn,
                  count(*) OVER (PARTITION BY m.conversation_id) AS total_count
           FROM conversation_messages m
           WHERE m.tenant_id=$1 AND m.conversation_id = ANY($2::uuid[])
         ) t WHERE t.rn <= $3
         ORDER BY t.conversation_id, t.occurred_at, t.created_at, t.id`,
        [principal.tenantId, conversationIds, limit],
      );
      for (const row of rows) {
        const conversationId = String(row.conversation_id);
        const bucket = result.get(conversationId) ?? { messages: [] as ConversationMessage[], total: 0 };
        bucket.messages.push(mapConversationMessage(row));
        bucket.total = Number(row.total_count);
        result.set(conversationId, bucket);
      }
      return result;
    });
  }

  async createReplyDraft(principal: Principal, input: CreateReplyDraftInput): Promise<ReplyDraft> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const scope = [principal.tenantId, input.conversationId];
      const locked = await c.query(
        'SELECT company_id, customer_id FROM customer_conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        scope,
      );
      if (String(locked.rows[0]?.company_id) !== input.companyId || String(locked.rows[0]?.customer_id) !== input.customerId) {
        throw notFound('会话');
      }
      if (input.id) {
        const saved = await c.query(
          'SELECT * FROM conversation_reply_drafts WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3 AND channel_id=$4',
          [...scope, input.id, input.channelId],
        );
        if (saved.rows[0]) return mapReplyDraft(saved.rows[0]);
      }
      if (input.basisMessageId) {
        const latest = await c.query(
          'SELECT id FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1',
          scope,
        );
        if (latest.rows[0]?.id !== input.basisMessageId)
          throw new AppError(409, 'NEW_MESSAGE', '拟稿期间收到新消息，请根据最新往来重新拟稿');
        if (input.reuseExisting) {
          const reusable = await c.query(
            `SELECT * FROM conversation_reply_drafts WHERE tenant_id=$1 AND conversation_id=$2 AND basis_message_id=$3
             AND channel_id=$4 AND target_language=$5 AND evidence_claim_ids=$6::jsonb AND status IN ('DRAFT','REVIEWED','COPIED')
             ORDER BY version DESC LIMIT 1`,
            [...scope, input.basisMessageId, input.channelId, input.targetLanguage, JSON.stringify(input.evidenceClaimIds ?? [])],
          );
          if (reusable.rows[0]) return mapReplyDraft(reusable.rows[0]);
        }
      }
      const n = await c.query(
        'SELECT COALESCE(MAX(version),0)+1 next_version FROM conversation_reply_drafts WHERE tenant_id=$1 AND conversation_id=$2 AND channel_id=$3',
        [principal.tenantId, input.conversationId, input.channelId],
      );
      if (input.parentDraftId) {
        const parent = await c.query(
          "UPDATE conversation_reply_drafts SET status='SUPERSEDED',updated_at=now() WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3 AND status IN ('DRAFT','REVIEWED','COPIED')",
          [...scope, input.parentDraftId],
        );
        if (!parent.rowCount) throw new AppError(409, 'REPLY_DRAFT_CHANGED', '原回复草稿已有变化，请刷新后再继续');
      }
      const r = await c.query(
        `INSERT INTO conversation_reply_drafts(id,tenant_id,company_id,conversation_id,customer_id,channel_id,channel_type,target_language,subject,chinese_text,localized_text,rationale,communication_summary,missing_information,recommended_next_action,warnings,evidence_claim_ids,model_provider,model_name,model_mode,version,parent_draft_id,created_by,basis_message_id,origin,attachment_source_ids,quote_attachment)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING *`,
        [
          input.id ?? randomUUID(),
          principal.tenantId,
          input.companyId,
          input.conversationId,
          input.customerId,
          input.channelId,
          input.channelType,
          input.targetLanguage,
          input.subject,
          input.chineseText,
          input.localizedText,
          JSON.stringify(input.rationale),
          input.communicationSummary,
          JSON.stringify(input.missingInformation),
          input.recommendedNextAction,
          JSON.stringify(input.warnings),
          JSON.stringify(input.evidenceClaimIds ?? []),
          input.modelProvider,
          input.modelName,
          input.modelMode,
          n.rows[0]!.next_version,
          input.parentDraftId,
          principal.userId,
          input.basisMessageId ?? null,
          input.origin ?? 'AI',
          JSON.stringify(input.attachmentSourceIds ?? []),
          input.quoteAttachment ? JSON.stringify(input.quoteAttachment) : null,
        ],
      );
      return mapReplyDraft(r.rows[0]!);
    });
  }

  async getReplyDraft(principal: Principal, id: string): Promise<ReplyDraft | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM conversation_reply_drafts WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapReplyDraft(r.rows[0]) : null;
    });
  }

  async listReplyDrafts(principal: Principal, id: string): Promise<ReplyDraft[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query('SELECT * FROM conversation_reply_drafts WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at DESC', [
          principal.tenantId,
          id,
        ])
      ).rows.map(mapReplyDraft),
    );
  }

  async transitionReplyDraft(
    principal: Principal,
    id: string,
    expected: string,
    status: string,
    patch: DraftTransitionPatch = {},
  ): Promise<ReplyDraft | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      if (['REVIEWED', 'COPIED', 'SENDING'].includes(status) || (status === 'EXECUTED' && ['COPIED', 'REVIEWED'].includes(expected))) {
        const locked = await c.query(
          `SELECT d.basis_message_id, d.conversation_id FROM conversation_reply_drafts d
           JOIN customer_conversations s ON s.tenant_id=d.tenant_id AND s.id=d.conversation_id
           WHERE d.tenant_id=$1 AND d.id=$2 AND d.status=$3 FOR UPDATE OF s`,
          [principal.tenantId, id, expected],
        );
        if (!locked.rows[0]) return null;
        if (locked.rows[0].basis_message_id) {
          const latest = await c.query(
            'SELECT id FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1',
            [principal.tenantId, locked.rows[0].conversation_id],
          );
          if (latest.rows[0]?.id !== locked.rows[0].basis_message_id) {
            await c.query(
              "UPDATE conversation_reply_drafts SET status='SUPERSEDED',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status=$3",
              [principal.tenantId, id, expected],
            );
            return null;
          }
        }
      }
      const r = await c.query(
        `UPDATE conversation_reply_drafts SET subject=COALESCE($10,subject), localized_text=COALESCE($11,localized_text),chinese_text=COALESCE($12,chinese_text),status=$4::reply_draft_status,updated_at=now(),
          reviewed_by=CASE WHEN $4='REVIEWED' THEN $5 ELSE reviewed_by END,
          reviewed_at=CASE WHEN $4='REVIEWED' THEN now() ELSE reviewed_at END,
          copied_at=CASE WHEN $4='COPIED' THEN now() ELSE copied_at END,
          executed_at=CASE WHEN $4='EXECUTED' THEN now() ELSE executed_at END,
          external_reference=CASE WHEN $6::boolean THEN $7 ELSE external_reference END,
          execution_note=CASE WHEN $8::boolean THEN $9 ELSE execution_note END
         WHERE tenant_id=$1 AND id=$2 AND status=$3 RETURNING *`,
        [
          principal.tenantId,
          id,
          expected,
          status,
          principal.userId,
          Object.prototype.hasOwnProperty.call(patch, 'externalReference'),
          patch.externalReference ?? null,
          Object.prototype.hasOwnProperty.call(patch, 'executionNote'),
          patch.executionNote ?? null,
          patch.reviewedContent?.subject,
          patch.reviewedContent?.localizedText,
          patch.reviewedContent?.chineseText,
        ],
      );
      return r.rows[0] ? mapReplyDraft(r.rows[0]) : null;
    });
  }

  // -----------------------------------------------------------------------
  // 智能跟进
  // -----------------------------------------------------------------------

  async replaceOpenFollowUpPlan(principal: Principal, input: CreateFollowUpPlanInput): Promise<FollowUpPlan> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const scope = [principal.tenantId, input.conversationId];
      const conversation = (
        await c.query('SELECT company_id, customer_id, state FROM customer_conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE', scope)
      ).rows[0];
      if (String(conversation?.company_id) !== input.companyId || String(conversation?.customer_id) !== input.customerId)
        throw notFound('会话');
      if (input.id) {
        const existing = await c.query('SELECT * FROM follow_up_plans WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3', [
          ...scope,
          input.id,
        ]);
        if (existing.rows[0]) return mapFollowUpPlan(existing.rows[0]);
      }
      if (input.expectedMessageId) {
        const latest = await c.query(
          'SELECT id FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1',
          scope,
        );
        if (
          latest.rows[0]?.id !== input.expectedMessageId ||
          (input.expectedConversationState !== undefined && conversation.state !== input.expectedConversationState)
        ) {
          throw new AppError(409, 'FOLLOWUP_CONTEXT_CHANGED', '会话已有新的往来，已沿用最新会话状态');
        }
      }
      if (input.reuseOpen || input.skipIfOpen) {
        const active = await c.query(
          "SELECT * FROM follow_up_plans WHERE tenant_id=$1 AND conversation_id=$2 AND status='OPEN' AND ($4::boolean OR reason=$3) ORDER BY due_at LIMIT 1",
          [...scope, input.reason, !!input.skipIfOpen],
        );
        if (active.rows[0]) return mapFollowUpPlan(active.rows[0]);
      }
      await c.query(
        "UPDATE follow_up_plans SET status='CANCELLED',updated_at=now() WHERE tenant_id=$1 AND conversation_id=$2 AND status='OPEN'",
        [principal.tenantId, input.conversationId],
      );
      const r = await c.query(
        `INSERT INTO follow_up_plans(id,tenant_id,company_id,customer_id,conversation_id,owner_user_id,priority,reason,due_at,suggested_channel_id,suggested_channel_type,communication_summary,enterprise_signal_summary,enterprise_signal_observed_at,missing_information,risk_assessment,recommended_action,message_goal,rationale,model_provider,model_name,model_mode,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING *`,
        [
          input.id ?? randomUUID(),
          principal.tenantId,
          input.companyId,
          input.customerId,
          input.conversationId,
          input.ownerUserId,
          input.priority,
          input.reason,
          input.dueAt,
          input.suggestedChannelId,
          input.suggestedChannelType,
          input.communicationSummary,
          input.enterpriseSignalSummary,
          input.enterpriseSignalObservedAt,
          JSON.stringify(input.missingInformation),
          input.riskAssessment,
          input.recommendedAction,
          input.messageGoal,
          JSON.stringify(input.rationale),
          input.modelProvider,
          input.modelName,
          input.modelMode,
          principal.userId,
        ],
      );
      if (input.updateAfterOutbound) {
        await c.query('UPDATE customer_conversations SET follow_up_at=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2', [
          ...scope,
          input.dueAt,
        ]);
        await c.query(
          "UPDATE customer_records SET status='ACTIVE',next_action=$3,next_action_at=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status<>'DISQUALIFIED'",
          [principal.tenantId, input.customerId, input.recommendedAction, input.dueAt],
        );
      }
      return mapFollowUpPlan(r.rows[0]!);
    });
  }

  async getFollowUpPlan(principal: Principal, id: string): Promise<FollowUpPlan | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM follow_up_plans WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapFollowUpPlan(r.rows[0]) : null;
    });
  }

  async listFollowUpPlans(principal: Principal, companyId: string, status?: string): Promise<FollowUpPlan[]> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        'SELECT * FROM follow_up_plans WHERE tenant_id=$1 AND company_id=$2 AND ($3::follow_up_status IS NULL OR status=$3) ORDER BY due_at,created_at DESC',
        [principal.tenantId, companyId, status ?? null],
      );
      return r.rows.map(mapFollowUpPlan);
    });
  }

  async completeFollowUpPlan(principal: Principal, id: string, note: string | null): Promise<FollowUpPlan | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        "UPDATE follow_up_plans SET status='COMPLETED',completed_by=$3,completed_at=now(),completion_note=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status='OPEN' RETURNING *",
        [principal.tenantId, id, principal.userId, note],
      );
      return r.rows[0] ? mapFollowUpPlan(r.rows[0]) : null;
    });
  }

  // -----------------------------------------------------------------------
  // 商机协作
  // -----------------------------------------------------------------------

  async createOpportunity(principal: Principal, input: CreateOpportunityInput): Promise<Opportunity> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO opportunities(id,tenant_id,company_id,customer_id,conversation_id,title,owner_user_id,demand_summary,customer_next_step,seller_next_step,next_step_at,demand_confirmed,customer_willing_next_step,quantity_or_timeline_confirmed,technical_fit_verified,decision_chain,missing_conditions,risk_summary,model_provider,model_name,model_mode,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
        [
          randomUUID(),
          principal.tenantId,
          input.companyId,
          input.customerId,
          input.conversationId,
          input.title,
          input.ownerUserId,
          input.demandSummary,
          input.customerNextStep,
          input.sellerNextStep,
          input.nextStepAt,
          input.demandConfirmed,
          input.customerWillingNextStep,
          input.quantityOrTimelineConfirmed,
          input.technicalFitVerified,
          JSON.stringify(input.decisionChain),
          JSON.stringify(input.missingConditions),
          input.riskSummary,
          input.modelProvider,
          input.modelName,
          input.modelMode,
          principal.userId,
        ],
      );
      return mapOpportunity(r.rows[0]!);
    });
  }

  async getOpportunity(principal: Principal, id: string): Promise<Opportunity | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM opportunities WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapOpportunity(r.rows[0]) : null;
    });
  }

  async getActiveCustomerOpportunity(principal: Principal, customerId: string): Promise<Opportunity | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        "SELECT * FROM opportunities WHERE tenant_id=$1 AND customer_id=$2 AND status IN ('ACTIVE','ON_HOLD') ORDER BY created_at DESC LIMIT 1",
        [principal.tenantId, customerId],
      );
      return r.rows[0] ? mapOpportunity(r.rows[0]) : null;
    });
  }

  async listOpportunities(principal: Principal, companyId: string): Promise<Opportunity[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query('SELECT * FROM opportunities WHERE tenant_id=$1 AND company_id=$2 ORDER BY next_step_at,created_at DESC', [
          principal.tenantId,
          companyId,
        ])
      ).rows.map(mapOpportunity),
    );
  }

  async updateOpportunity(principal: Principal, id: string, patch: UpdateOpportunityPatch): Promise<Opportunity | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const current = await c.query('SELECT * FROM opportunities WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [principal.tenantId, id]);
      if (!current.rows[0]) return null;
      const before = mapOpportunity(current.rows[0]);
      const next = { ...before, ...patch };
      const r = await c.query(
        `UPDATE opportunities SET status=$3,stage=$4,demand_summary=$5,customer_next_step=$6,seller_next_step=$7,next_step_at=$8,demand_confirmed=$9,customer_willing_next_step=$10,quantity_or_timeline_confirmed=$11,technical_fit_verified=$12,decision_chain=$13,missing_conditions=$14,risk_summary=$15,lost_reason=$16,owner_user_id=$17,updated_at=now()
         WHERE tenant_id=$1 AND id=$2 RETURNING *`,
        [
          principal.tenantId,
          id,
          next.status,
          next.stage,
          next.demandSummary,
          next.customerNextStep,
          next.sellerNextStep,
          next.nextStepAt,
          next.demandConfirmed,
          next.customerWillingNextStep,
          next.quantityOrTimelineConfirmed,
          next.technicalFitVerified,
          JSON.stringify(next.decisionChain),
          JSON.stringify(next.missingConditions),
          next.riskSummary,
          next.lostReason,
          next.ownerUserId,
        ],
      );
      return mapOpportunity(r.rows[0]!);
    });
  }

  async createOpportunityTask(principal: Principal, input: CreateOpportunityTaskInput): Promise<OpportunityTask> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        'INSERT INTO opportunity_tasks(id,tenant_id,company_id,opportunity_id,customer_id,type,title,assignee_user_id,due_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
        [
          randomUUID(),
          principal.tenantId,
          input.companyId,
          input.opportunityId,
          input.customerId,
          input.type,
          input.title,
          input.assigneeUserId,
          input.dueAt,
          principal.userId,
        ],
      );
      return mapOpportunityTask(r.rows[0]!);
    });
  }

  async listOpportunityTasks(principal: Principal, id: string): Promise<OpportunityTask[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query('SELECT * FROM opportunity_tasks WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY due_at NULLS LAST,created_at', [
          principal.tenantId,
          id,
        ])
      ).rows.map(mapOpportunityTask),
    );
  }

  async decideOpportunityTask(
    principal: Principal,
    id: string,
    status: string,
    result: string | null,
    companyId?: string,
  ): Promise<OpportunityTask | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        "UPDATE opportunity_tasks SET status=$3,result=$4,completed_by=$5,completed_at=now(),updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status='TODO' AND ($6::uuid IS NULL OR company_id=$6) RETURNING *",
        [principal.tenantId, id, status, result, principal.userId, companyId ?? null],
      );
      return r.rows[0] ? mapOpportunityTask(r.rows[0]) : null;
    });
  }

  // -----------------------------------------------------------------------
  // 复盘
  // -----------------------------------------------------------------------

  async createReviewSnapshot(
    principal: Principal,
    input: CreateReviewSnapshotInput,
  ): Promise<{ review: ReviewSnapshot; actions: ReviewAction[] }> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO review_snapshots(id,tenant_id,company_id,period_start,period_end,metrics,buyer_segments,channel_performance,stage_losses,executive_conclusion,limitations,model_provider,model_name,model_mode,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        [
          randomUUID(),
          principal.tenantId,
          input.companyId,
          input.periodStart,
          input.periodEnd,
          JSON.stringify(input.metrics),
          JSON.stringify(input.buyerSegments),
          JSON.stringify(input.channelPerformance),
          JSON.stringify(input.stageLosses),
          input.executiveConclusion,
          JSON.stringify(input.limitations),
          input.modelProvider,
          input.modelName,
          input.modelMode,
          principal.userId,
        ],
      );
      const review = mapReviewSnapshot(r.rows[0]!);
      const actions: ReviewAction[] = [];
      for (const item of input.actions) {
        const ar = await c.query(
          'INSERT INTO review_actions(id,tenant_id,company_id,review_id,area,title,detail,expected_effect,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
          [
            randomUUID(),
            principal.tenantId,
            input.companyId,
            review.id,
            item.area,
            item.title,
            item.detail,
            item.expectedEffect,
            principal.userId,
          ],
        );
        actions.push(mapReviewAction(ar.rows[0]!));
      }
      return { review, actions };
    });
  }

  async getReviewSnapshot(principal: Principal, id: string): Promise<ReviewSnapshot | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM review_snapshots WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapReviewSnapshot(r.rows[0]) : null;
    });
  }

  async getLatestReviewSnapshot(principal: Principal, companyId: string): Promise<ReviewSnapshot | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM review_snapshots WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC LIMIT 1', [
        principal.tenantId,
        companyId,
      ]);
      return r.rows[0] ? mapReviewSnapshot(r.rows[0]) : null;
    });
  }

  async listReviewActions(principal: Principal, reviewId: string): Promise<ReviewAction[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query('SELECT * FROM review_actions WHERE tenant_id=$1 AND review_id=$2 ORDER BY created_at', [
          principal.tenantId,
          reviewId,
        ])
      ).rows.map(mapReviewAction),
    );
  }

  async decideReviewAction(principal: Principal, id: string, status: string, companyId?: string): Promise<ReviewAction | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        "UPDATE review_actions SET status=$3::review_action_status,applied_by=$4,applied_at=CASE WHEN $3::text='APPLIED' THEN now() ELSE NULL END,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status='PROPOSED' AND ($5::uuid IS NULL OR company_id=$5) RETURNING *",
        [principal.tenantId, id, status, principal.userId, companyId ?? null],
      );
      return r.rows[0] ? mapReviewAction(r.rows[0]) : null;
    });
  }

  // -----------------------------------------------------------------------
  // 内容工作室
  // -----------------------------------------------------------------------

  async createContentAsset(principal: Principal, input: CreateContentAssetInput): Promise<ContentAsset> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO content_assets(id,tenant_id,company_id,type,original_name,mime_type,storage_key,sha256,size_bytes,description,rights_confirmed,public_approved,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(tenant_id,company_id,sha256) DO UPDATE SET description=EXCLUDED.description RETURNING *`,
        [
          randomUUID(),
          principal.tenantId,
          input.companyId,
          input.type,
          input.originalName,
          input.mimeType,
          input.storageKey,
          input.sha256,
          input.sizeBytes,
          input.description,
          input.rightsConfirmed,
          input.publicApproved,
          principal.userId,
        ],
      );
      return mapContentAsset(r.rows[0]!);
    });
  }

  async getContentAsset(principal: Principal, id: string): Promise<ContentAsset | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM content_assets WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapContentAsset(r.rows[0]) : null;
    });
  }

  async listContentAssets(principal: Principal, companyId: string): Promise<ContentAsset[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query('SELECT * FROM content_assets WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC', [
          principal.tenantId,
          companyId,
        ])
      ).rows.map(mapContentAsset),
    );
  }

  async createContentProject(principal: Principal, input: CreateContentProjectInput): Promise<ContentProject> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const n = await c.query(
        'SELECT COALESCE(MAX(version),0)+1 next_version FROM content_projects WHERE tenant_id=$1 AND company_id=$2 AND format=$3 AND platform=$4',
        [principal.tenantId, input.companyId, input.format, input.platform],
      );
      if (input.parentProjectId)
        await c.query(
          "UPDATE content_projects SET status='SUPERSEDED',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status IN ('DRAFT','REVIEWED')",
          [principal.tenantId, input.parentProjectId],
        );
      const r = await c.query(
        `INSERT INTO content_projects(id,tenant_id,company_id,format,platform,audience,target_language,asset_ids,version,parent_project_id,chinese_title,chinese_body,localized_title,localized_body,visual_brief,storyboard,call_to_action,evidence_claim_ids,warnings,model_provider,model_name,model_mode,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING *`,
        [
          randomUUID(),
          principal.tenantId,
          input.companyId,
          input.format,
          input.platform,
          input.audience,
          input.targetLanguage,
          JSON.stringify(input.assetIds),
          n.rows[0]!.next_version,
          input.parentProjectId,
          input.chineseTitle,
          input.chineseBody,
          input.localizedTitle,
          input.localizedBody,
          input.visualBrief,
          JSON.stringify(input.storyboard),
          input.callToAction,
          JSON.stringify(input.evidenceClaimIds),
          JSON.stringify(input.warnings),
          input.modelProvider,
          input.modelName,
          input.modelMode,
          principal.userId,
        ],
      );
      return mapContentProject(r.rows[0]!);
    });
  }

  async getContentProject(principal: Principal, id: string): Promise<ContentProject | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM content_projects WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapContentProject(r.rows[0]) : null;
    });
  }

  async createSocialAccount(principal: Principal, input: CreateSocialAccountInput): Promise<SocialAccount> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO social_accounts (tenant_id,company_id,platform,display_name,external_page_id,connection_path,token_encrypted,token_expires_at,capabilities,created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [
          principal.tenantId,
          input.companyId,
          input.platform,
          input.displayName,
          input.externalPageId,
          input.connectionPath,
          input.tokenEncrypted,
          input.tokenExpiresAt,
          JSON.stringify(input.capabilities),
          input.createdBy,
        ],
      );
      return mapSocialAccount(r.rows[0]);
    });
  }

  async listSocialAccounts(principal: Principal, companyId: string): Promise<SocialAccount[]> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM social_accounts WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC', [
        principal.tenantId,
        companyId,
      ]);
      return r.rows.map(mapSocialAccount);
    });
  }

  async getSocialAccount(principal: Principal, id: string): Promise<SocialAccount | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM social_accounts WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapSocialAccount(r.rows[0]) : null;
    });
  }

  async updateSocialAccount(
    principal: Principal,
    id: string,
    patch: Partial<
      Pick<SocialAccount, 'status' | 'lastError' | 'lastVerifiedAt' | 'capabilities' | 'tokenEncrypted' | 'tokenExpiresAt' | 'displayName'>
    >,
  ): Promise<SocialAccount | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const sets: string[] = ['updated_at=now()'];
      const values: unknown[] = [principal.tenantId, id];
      const push = (column: string, value: unknown) => {
        values.push(value);
        sets.push(`${column}=$${values.length}`);
      };
      if (patch.status !== undefined) push('status', patch.status);
      if (patch.lastError !== undefined) push('last_error', patch.lastError);
      if (patch.lastVerifiedAt !== undefined) push('last_verified_at', patch.lastVerifiedAt);
      if (patch.capabilities !== undefined) push('capabilities', JSON.stringify(patch.capabilities));
      if (patch.tokenEncrypted !== undefined) push('token_encrypted', patch.tokenEncrypted);
      if (patch.tokenExpiresAt !== undefined) push('token_expires_at', patch.tokenExpiresAt);
      if (patch.displayName !== undefined) push('display_name', patch.displayName);
      const r = await c.query(`UPDATE social_accounts SET ${sets.join(',')} WHERE tenant_id=$1 AND id=$2 RETURNING *`, values);
      return r.rows[0] ? mapSocialAccount(r.rows[0]) : null;
    });
  }

  async deleteSocialAccount(principal: Principal, id: string): Promise<boolean> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('DELETE FROM social_accounts WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return (r.rowCount ?? 0) > 0;
    });
  }

  async createSocialPost(principal: Principal, input: CreateSocialPostInput): Promise<SocialPost> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO social_posts (tenant_id,company_id,account_id,content_project_id,body,link_url,media_asset_ids,timezone,created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [
          principal.tenantId,
          input.companyId,
          input.accountId,
          input.contentProjectId,
          input.body,
          input.linkUrl,
          JSON.stringify(input.mediaAssetIds),
          input.timezone,
          input.createdBy,
        ],
      );
      return mapSocialPost(r.rows[0]);
    });
  }

  async getSocialPost(principal: Principal, id: string): Promise<SocialPost | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM social_posts WHERE tenant_id=$1 AND id=$2', [principal.tenantId, id]);
      return r.rows[0] ? mapSocialPost(r.rows[0]) : null;
    });
  }

  async listSocialPosts(principal: Principal, companyId: string): Promise<SocialPost[]> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM social_posts WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC', [
        principal.tenantId,
        companyId,
      ]);
      return r.rows.map(mapSocialPost);
    });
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
    return this.tenantTx(principal.tenantId, async (c) => {
      const sets: string[] = ['updated_at=now()'];
      const values: unknown[] = [principal.tenantId, id];
      const push = (column: string, value: unknown) => {
        values.push(value);
        sets.push(`${column}=$${values.length}`);
      };
      if (patch.body !== undefined) push('body', patch.body);
      if (patch.linkUrl !== undefined) push('link_url', patch.linkUrl);
      if (patch.mediaAssetIds !== undefined) push('media_asset_ids', JSON.stringify(patch.mediaAssetIds));
      if (patch.scheduledAt !== undefined) push('scheduled_at', patch.scheduledAt);
      if (patch.timezone !== undefined) push('timezone', patch.timezone);
      if (patch.status !== undefined) push('status', patch.status);
      if (patch.reviewedBy !== undefined) push('reviewed_by', patch.reviewedBy);
      if (patch.reviewedAt !== undefined) push('reviewed_at', patch.reviewedAt);
      if (patch.publishAttempts !== undefined) push('publish_attempts', patch.publishAttempts);
      if (patch.lastError !== undefined) push('last_error', patch.lastError);
      if (patch.externalPostId !== undefined) push('external_post_id', patch.externalPostId);
      if (patch.publishedAt !== undefined) push('published_at', patch.publishedAt);
      const r = await c.query(`UPDATE social_posts SET ${sets.join(',')} WHERE tenant_id=$1 AND id=$2 RETURNING *`, values);
      return r.rows[0] ? mapSocialPost(r.rows[0]) : null;
    });
  }

  async updateSocialPostIfStatus(
    principal: Principal,
    id: string,
    expectedStatuses: readonly string[],
    patch: SocialPostPatch,
  ): Promise<SocialPost | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const sets: string[] = ['updated_at=now()'];
      const values: unknown[] = [principal.tenantId, id];
      const push = (column: string, value: unknown) => {
        values.push(value);
        sets.push(`${column}=$${values.length}`);
      };
      if (patch.body !== undefined) push('body', patch.body);
      if (patch.linkUrl !== undefined) push('link_url', patch.linkUrl);
      if (patch.mediaAssetIds !== undefined) push('media_asset_ids', JSON.stringify(patch.mediaAssetIds));
      if (patch.scheduledAt !== undefined) push('scheduled_at', patch.scheduledAt);
      if (patch.timezone !== undefined) push('timezone', patch.timezone);
      if (patch.status !== undefined) push('status', patch.status);
      if (patch.reviewedBy !== undefined) push('reviewed_by', patch.reviewedBy);
      if (patch.reviewedAt !== undefined) push('reviewed_at', patch.reviewedAt);
      if (patch.publishAttempts !== undefined) push('publish_attempts', patch.publishAttempts);
      if (patch.lastError !== undefined) push('last_error', patch.lastError);
      if (patch.externalPostId !== undefined) push('external_post_id', patch.externalPostId);
      if (patch.publishedAt !== undefined) push('published_at', patch.publishedAt);
      values.push(expectedStatuses as string[]);
      const r = await c.query(
        `UPDATE social_posts SET ${sets.join(',')} WHERE tenant_id=$1 AND id=$2 AND status = ANY($${values.length}) RETURNING *`,
        values,
      );
      return r.rows[0] ? mapSocialPost(r.rows[0]) : null;
    });
  }

  async listDueSocialPosts(principal: Principal, nowIso: string): Promise<SocialPost[]> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `SELECT * FROM social_posts WHERE tenant_id=$1 AND status='SCHEDULED' AND scheduled_at IS NOT NULL AND scheduled_at <= $2 ORDER BY scheduled_at ASC`,
        [principal.tenantId, nowIso],
      );
      return r.rows.map(mapSocialPost);
    });
  }

  async listPublishedSocialPosts(principal: Principal, companyId?: string): Promise<SocialPost[]> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `SELECT * FROM social_posts WHERE tenant_id=$1 AND status='PUBLISHED' ${companyId ? 'AND company_id=$2' : ''} ORDER BY published_at DESC`,
        companyId ? [principal.tenantId, companyId] : [principal.tenantId],
      );
      return r.rows.map(mapSocialPost);
    });
  }

  async recordSocialPostMetric(principal: Principal, input: { postId: string; impressions: number; engagedUsers: number }): Promise<void> {
    await this.tenantTx(principal.tenantId, async (c) => {
      await c.query('INSERT INTO social_post_metrics (tenant_id, post_id, impressions, engaged_users) VALUES ($1,$2,$3,$4)', [
        principal.tenantId,
        input.postId,
        input.impressions,
        input.engagedUsers,
      ]);
    });
  }

  async latestSocialPostMetrics(principal: Principal, postIds: string[]): Promise<Map<string, SocialPostMetric>> {
    if (!postIds.length) return new Map();
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `SELECT DISTINCT ON (post_id) * FROM social_post_metrics WHERE tenant_id=$1 AND post_id = ANY($2::uuid[]) ORDER BY post_id, fetched_at DESC`,
        [principal.tenantId, postIds],
      );
      const map = new Map<string, SocialPostMetric>();
      for (const row of r.rows) {
        const metric = mapSocialPostMetric(row);
        map.set(metric.postId, metric);
      }
      return map;
    });
  }

  async upsertSocialComment(principal: Principal, input: UpsertSocialCommentInput): Promise<{ created: boolean; comment: SocialComment }> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO social_comments (tenant_id, company_id, account_id, post_id, external_comment_id, author_name, author_external_id, body, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (tenant_id, post_id, external_comment_id) DO NOTHING
         RETURNING *`,
        [
          principal.tenantId,
          input.companyId,
          input.accountId,
          input.postId,
          input.externalCommentId,
          input.authorName,
          input.authorExternalId,
          input.body,
          input.occurredAt,
        ],
      );
      if (r.rows[0]) return { created: true, comment: mapSocialComment(r.rows[0]) };
      const existing = await c.query('SELECT * FROM social_comments WHERE tenant_id=$1 AND post_id=$2 AND external_comment_id=$3', [
        principal.tenantId,
        input.postId,
        input.externalCommentId,
      ]);
      return { created: false, comment: mapSocialComment(existing.rows[0]) };
    });
  }

  async listSocialComments(principal: Principal, companyId: string): Promise<SocialComment[]> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query('SELECT * FROM social_comments WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC', [
        principal.tenantId,
        companyId,
      ]);
      return r.rows.map(mapSocialComment);
    });
  }

  async claimSocialComment(principal: Principal, id: string, customerId: string): Promise<SocialComment | null> {
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        'UPDATE social_comments SET claimed_customer_id=$3, claimed_at=now(), claimed_by=$4 WHERE tenant_id=$1 AND id=$2 RETURNING *',
        [principal.tenantId, id, customerId, principal.userId],
      );
      return r.rows[0] ? mapSocialComment(r.rows[0]) : null;
    });
  }

  async listContentProjects(principal: Principal, companyId: string): Promise<ContentProject[]> {
    return this.tenantTx(principal.tenantId, async (c) =>
      (
        await c.query('SELECT * FROM content_projects WHERE tenant_id=$1 AND company_id=$2 ORDER BY created_at DESC', [
          principal.tenantId,
          companyId,
        ])
      ).rows.map(mapContentProject),
    );
  }

  async transitionContentProject(principal: Principal, id: string, status: string): Promise<ContentProject | null> {
    const expected = status === 'REVIEWED' ? 'DRAFT' : 'REVIEWED';
    return this.tenantTx(principal.tenantId, async (c) => {
      const r = await c.query(
        `UPDATE content_projects SET status=$3::content_project_status,reviewed_by=CASE WHEN $3='REVIEWED' THEN $4 ELSE reviewed_by END,reviewed_at=CASE WHEN $3='REVIEWED' THEN now() ELSE reviewed_at END,exported_by=CASE WHEN $3='EXPORTED' THEN $4 ELSE exported_by END,exported_at=CASE WHEN $3='EXPORTED' THEN now() ELSE exported_at END,updated_at=now()
         WHERE tenant_id=$1 AND id=$2 AND status=$5 RETURNING *`,
        [principal.tenantId, id, status, principal.userId, expected],
      );
      return r.rows[0] ? mapContentProject(r.rows[0]) : null;
    });
  }

  // -----------------------------------------------------------------------
  // 审计 / 生命周期
  // -----------------------------------------------------------------------

  async getTenantEmergencyStop(principal: Principal): Promise<TenantEmergencyStop | null> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const res = await client.query('SELECT * FROM tenant_emergency_stop WHERE tenant_id=$1', [principal.tenantId]);
      const row = res.rows[0];
      if (!row || row.lifted_at) return null;
      return {
        tenantId: String(row.tenant_id),
        engagedAt: new Date(row.engaged_at).toISOString(),
        engagedBy: row.engaged_by ? String(row.engaged_by) : null,
        reason: row.reason ?? null,
        liftedAt: null,
        liftedBy: null,
      };
    });
  }

  async engageTenantEmergencyStop(principal: Principal, input: { reason?: string }): Promise<TenantEmergencyStop> {
    return this.tenantTx(principal.tenantId, async (client) => {
      // 重复急停幂等：已生效则复位 lifted 标记并刷新时间（视为再次确认）。
      const res = await client.query(
        `INSERT INTO tenant_emergency_stop (tenant_id, engaged_at, engaged_by, reason, lifted_at, lifted_by)
         VALUES ($1, now(), $2, $3, NULL, NULL)
         ON CONFLICT (tenant_id) DO UPDATE SET engaged_at=now(), engaged_by=$2, reason=$3, lifted_at=NULL, lifted_by=NULL, updated_at=now()
         RETURNING *`,
        [principal.tenantId, principal.userId, input.reason ?? null],
      );
      const row = res.rows[0]!;
      return {
        tenantId: String(row.tenant_id),
        engagedAt: new Date(row.engaged_at).toISOString(),
        engagedBy: row.engaged_by ? String(row.engaged_by) : null,
        reason: row.reason ?? null,
        liftedAt: null,
        liftedBy: null,
      };
    });
  }

  async liftTenantEmergencyStop(principal: Principal): Promise<void> {
    await this.tenantTx(principal.tenantId, async (client) => {
      await client.query(
        'UPDATE tenant_emergency_stop SET lifted_at=now(), lifted_by=$2, updated_at=now() WHERE tenant_id=$1 AND lifted_at IS NULL',
        [principal.tenantId, principal.userId],
      );
    });
  }

  async appendAudit(principal: Principal, event: AppendAuditInput): Promise<void> {
    await this.tenantTx(principal.tenantId, async (client) => {
      await client.query(
        'INSERT INTO audit_events (id,tenant_id,actor_user_id,action,entity_type,entity_id,request_id,before_json,after_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [
          randomUUID(),
          principal.tenantId,
          principal.userId,
          event.action,
          event.entityType,
          event.entityId ?? null,
          event.requestId ?? null,
          event.before ?? null,
          event.after ?? null,
        ],
      );
    });
  }

  async listAudit(principal: Principal, limit: number): Promise<AuditEvent[]> {
    return this.tenantTx(principal.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM audit_events WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT $2', [
        principal.tenantId,
        limit,
      ]);
      return result.rows.map(mapAudit);
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * upsert 合并助手：只取输入中显式出现的字段（undefined 不覆盖已存值），
 * 语义对齐内存实现的 {...existing, ...input} 中「键存在才覆盖」的实际效果。
 * 注意与内存的差异：内存里显式传 undefined 的键会覆盖为 undefined；
 * 路由实际从不显式传 undefined，差异不可观测。
 */
function definedEmailPatch(input: UpsertEmailConnectionInput | UpdateEmailConnectionPatch): Partial<EmailConnection> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key !== 'companyId' && value !== undefined) patch[key] = value;
  }
  return patch as Partial<EmailConnection>;
}
