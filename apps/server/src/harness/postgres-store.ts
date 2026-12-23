/**
 * PostgresHarnessStore —— HarnessStore 的 Postgres 实现。
 *
 * 关键点：
 * - appendEvent 在事务内用 pg_advisory_xact_lock(thread) 串行化，再 COALESCE(MAX(seq),0)+1；
 * - updateApproval 永远带 `WHERE status='pending'` 的 CAS，防重复审批竞态；
 * - updateRun 区分「字段缺席」与「显式 undefined」：undefined = 清除（写 NULL）；
 * - harness 接口不携带 principal。为在 FORCE RLS 下解析租户，使用只含 uuid 的
 *   harness_*_index 登录前式索引表（schema-fixes 临时补齐），再用 tenantTx 访问业务表。
 */
import type { Pool, PoolClient } from 'pg';
import type { AgentRun, Approval, HarnessStore, Thread, ThreadEvent } from '@firefly/harness';

type Row = Record<string, unknown>;

const iso = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
};
const nullableIso = (value: unknown): string | undefined => (value == null ? undefined : iso(value));

export class PostgresHarnessStore implements HarnessStore {
  constructor(private readonly pool: Pool) {}

  private async tenantTx<T>(tenantId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async lookupThreadTenant(threadId: string): Promise<string | null> {
    const result = await this.pool.query('SELECT tenant_id FROM harness_thread_index WHERE thread_id=$1', [threadId]);
    return result.rows[0] ? String(result.rows[0].tenant_id) : null;
  }

  private async lookupRunTenant(runId: string): Promise<{ tenantId: string; threadId: string } | null> {
    const result = await this.pool.query('SELECT tenant_id, thread_id FROM harness_run_index WHERE run_id=$1', [runId]);
    const row = result.rows[0];
    return row ? { tenantId: String(row.tenant_id), threadId: String(row.thread_id) } : null;
  }

  private async lookupApprovalTenant(approvalId: string): Promise<{ tenantId: string; threadId: string; runId: string } | null> {
    const result = await this.pool.query('SELECT tenant_id, thread_id, run_id FROM harness_approval_index WHERE approval_id=$1', [
      approvalId,
    ]);
    const row = result.rows[0];
    return row ? { tenantId: String(row.tenant_id), threadId: String(row.thread_id), runId: String(row.run_id) } : null;
  }

  async createThread(thread: Thread): Promise<Thread> {
    if (!thread.tenantId) throw new Error('创建会话线程缺少租户标识');
    await this.tenantTx(thread.tenantId, async (client) => {
      // 线程归属真实发起人：user_id 必须对应该租户下的成员，防止跨租户错挂。
      // 禁用成员仍允许保留历史线程归属（FK 只要求用户存在）；执行侧在 toolContext 解析时拦截禁用账号。
      const member = await client.query('SELECT id FROM users WHERE id=$1 AND tenant_id=$2', [thread.userId, thread.tenantId]);
      if (!member.rows[0]) throw new Error('创建会话线程失败：发起人不是该租户成员');
      await client.query(
        'INSERT INTO threads (id,tenant_id,company_id,user_id,title,status,kind,page_key,category,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [
          thread.id,
          thread.tenantId,
          thread.companyId ?? null,
          thread.userId,
          thread.title,
          thread.status.toUpperCase(),
          thread.kind ?? 'main',
          thread.pageKey ?? null,
          thread.category ?? null,
          thread.createdAt,
          thread.updatedAt,
        ],
      );
      await client.query('INSERT INTO harness_thread_index (thread_id,tenant_id) VALUES ($1,$2) ON CONFLICT (thread_id) DO NOTHING', [
        thread.id,
        thread.tenantId,
      ]);
    });
    return { ...thread };
  }

  async getThread(threadId: string): Promise<Thread | null> {
    const tenantId = await this.lookupThreadTenant(threadId);
    if (!tenantId) return null;
    return this.tenantTx(tenantId, async (client) => {
      const result = await client.query('SELECT * FROM threads WHERE id=$1 AND tenant_id=$2', [threadId, tenantId]);
      return result.rows[0] ? mapThread(result.rows[0]) : null;
    });
  }

  async bindThreadCompany(threadId: string, companyId: string): Promise<boolean> {
    const tenantId = await this.lookupThreadTenant(threadId);
    if (!tenantId) return false;
    return this.tenantTx(tenantId, async (client) => {
      const result = await client.query(
        `UPDATE threads SET company_id=$3, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 AND (company_id IS NULL OR company_id=$3)
          AND EXISTS (SELECT 1 FROM companies WHERE id=$3 AND tenant_id=$2)`,
        [threadId, tenantId, companyId],
      );
      return result.rowCount === 1;
    });
  }

  async updateThread(
    threadId: string,
    patch: Partial<Pick<Thread, 'title' | 'status' | 'kind' | 'pageKey' | 'category' | 'updatedAt'>>,
  ): Promise<void> {
    const tenantId = await this.lookupThreadTenant(threadId);
    if (!tenantId) return;
    await this.tenantTx(tenantId, async (client) => {
      const sets: string[] = [];
      const values: unknown[] = [];
      if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
        values.push(patch.title);
        sets.push(`title=$${values.length}`);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
        values.push(patch.status?.toUpperCase());
        sets.push(`status=$${values.length}`);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'kind')) {
        values.push(patch.kind ?? 'main');
        sets.push(`kind=$${values.length}`);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'pageKey')) {
        values.push(patch.pageKey ?? null);
        sets.push(`page_key=$${values.length}`);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'category')) {
        values.push(patch.category ?? null);
        sets.push(`category=$${values.length}`);
      }
      values.push(patch.updatedAt ?? new Date().toISOString());
      sets.push(`updated_at=$${values.length}`);
      values.push(threadId, tenantId);
      await client.query(`UPDATE threads SET ${sets.join(',')} WHERE id=$${values.length - 1} AND tenant_id=$${values.length}`, values);
    });
  }

  async listThreads(filter?: { tenantId?: string }): Promise<Thread[]> {
    const tenantIds = filter?.tenantId
      ? [filter.tenantId]
      : [
          ...new Set(
            (await this.pool.query('SELECT DISTINCT tenant_id FROM harness_thread_index')).rows.map((row) => String(row.tenant_id)),
          ),
        ];
    const all: Thread[] = [];
    for (const tenantId of tenantIds) {
      const rows = await this.tenantTx(
        tenantId,
        async (client) =>
          (
            await client.query(
              `SELECT
                 t.*,
                 COALESCE(stats.message_count, 0)::int AS message_count,
                 COALESCE(stats.compacted_count, 0)::int AS compacted_count,
                 last_msg.last_user_message
               FROM threads t
               LEFT JOIN LATERAL (
                 SELECT
                   COUNT(*) FILTER (WHERE e.type IN ('user_message', 'steer')) AS message_count,
                   COUNT(*) FILTER (WHERE e.type = 'context_checkpoint') AS compacted_count
                 FROM thread_events e
                 WHERE e.thread_id = t.id AND e.tenant_id = t.tenant_id
               ) stats ON true
               LEFT JOIN LATERAL (
                 SELECT LEFT(BTRIM(e.payload->>'content'), 80) AS last_user_message
                 FROM thread_events e
                 WHERE e.thread_id = t.id
                   AND e.tenant_id = t.tenant_id
                   AND e.type IN ('user_message', 'steer')
                   AND COALESCE(BTRIM(e.payload->>'content'), '') <> ''
                 ORDER BY e.seq DESC
                 LIMIT 1
               ) last_msg ON true
               WHERE t.tenant_id = $1
               ORDER BY t.updated_at DESC
               LIMIT 200`,
              [tenantId],
            )
          ).rows,
      );
      all.push(...rows.map(mapThread));
    }
    all.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return all;
  }

  async appendEvent(event: Omit<ThreadEvent, 'seq'>): Promise<ThreadEvent> {
    const tenantId = await this.lookupThreadTenant(event.threadId);
    if (!tenantId) throw new Error('会话线程不存在，无法追加事件');
    return this.tenantTx(tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`thread-events:${event.threadId}`]);
      if (event.type === 'ui_block') {
        const prior = await client.query("SELECT * FROM thread_events WHERE id=$1 AND tenant_id=$2 AND thread_id=$3 AND type='ui_block'", [
          event.id,
          tenantId,
          event.threadId,
        ]);
        if (prior.rows[0]) return mapEvent(prior.rows[0]);
      }
      const current = await client.query('SELECT COALESCE(MAX(seq),0)+1 AS next FROM thread_events WHERE thread_id=$1', [event.threadId]);
      const seq = Number(current.rows[0]?.next ?? 1);
      await client.query(
        'INSERT INTO thread_events (id,tenant_id,thread_id,seq,type,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)',
        [event.id, tenantId, event.threadId, seq, event.type, JSON.stringify(event.payload), event.createdAt],
      );
      await client.query('UPDATE threads SET updated_at=$1 WHERE id=$2 AND tenant_id=$3', [event.createdAt, event.threadId, tenantId]);
      return { ...event, seq };
    });
  }

  async listEvents(threadId: string, opts?: { sinceSeq?: number; beforeSeq?: number; limit?: number }): Promise<ThreadEvent[]> {
    const tenantId = await this.lookupThreadTenant(threadId);
    if (!tenantId) return [];
    return this.tenantTx(tenantId, async (client) => {
      const conds = ['thread_id=$1', 'tenant_id=$2'];
      const params: unknown[] = [threadId, tenantId];
      if (opts?.sinceSeq != null) {
        params.push(opts.sinceSeq);
        conds.push(`seq>$${params.length}`);
      }
      if (opts?.beforeSeq != null) {
        params.push(opts.beforeSeq);
        conds.push(`seq<$${params.length}`);
      }
      // limit 走 DESC+翻转：游标回翻只读窗口内最新 N 行——避免为取末页正序扫描整线程。
      // （payload 大行是全量回放 1MB+ 载荷的主要成本源，窗口化后 DB 读量同步收口。）
      if (opts?.limit != null) {
        params.push(opts.limit);
        const result = await client.query(
          `SELECT * FROM thread_events WHERE ${conds.join(' AND ')} ORDER BY seq DESC LIMIT $${params.length}`,
          params,
        );
        return result.rows.reverse().map(mapEvent);
      }
      const result = await client.query(`SELECT * FROM thread_events WHERE ${conds.join(' AND ')} ORDER BY seq ASC`, params);
      return result.rows.map(mapEvent);
    });
  }

  async createRun(run: AgentRun): Promise<void> {
    const tenantId = await this.lookupThreadTenant(run.threadId);
    if (!tenantId) throw new Error('会话线程不存在，无法创建运行');
    await this.tenantTx(tenantId, async (client) => {
      await client.query(
        `INSERT INTO agent_runs (id,tenant_id,thread_id,status,step_count,max_steps,pending_approval_id,error,started_at,updated_at,finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          run.id,
          tenantId,
          run.threadId,
          run.status,
          run.steps,
          run.maxSteps,
          run.pendingApprovalId ?? null,
          run.error ?? null,
          run.startedAt,
          run.updatedAt,
          run.finishedAt ?? null,
        ],
      );
      await client.query('INSERT INTO harness_run_index (run_id,tenant_id,thread_id) VALUES ($1,$2,$3) ON CONFLICT (run_id) DO NOTHING', [
        run.id,
        tenantId,
        run.threadId,
      ]);
    });
  }

  async getRun(runId: string): Promise<AgentRun | null> {
    const located = await this.lookupRunTenant(runId);
    if (!located) return null;
    return this.tenantTx(located.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM agent_runs WHERE id=$1 AND tenant_id=$2', [runId, located.tenantId]);
      return result.rows[0] ? mapRun(result.rows[0]) : null;
    });
  }

  async updateRun(runId: string, patch: Partial<Omit<AgentRun, 'id' | 'threadId'>>, expectedStatus?: AgentRun['status']): Promise<boolean> {
    const located = await this.lookupRunTenant(runId);
    if (!located) return false;
    return this.tenantTx(located.tenantId, async (client) => {
      const columnMap: Record<string, string> = {
        status: 'status',
        steps: 'step_count',
        maxSteps: 'max_steps',
        pendingApprovalId: 'pending_approval_id',
        pendingTool: 'pending_tool',
        error: 'error',
        startedAt: 'started_at',
        updatedAt: 'updated_at',
        finishedAt: 'finished_at',
      };
      const sets: string[] = [];
      const values: unknown[] = [];
      for (const [key, column] of Object.entries(columnMap)) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) {
          // undefined = 清除语义（写 NULL）；数字/字符串正常写入。
          values.push((patch as Record<string, unknown>)[key] ?? null);
          sets.push(`${column}=$${values.length}`);
        }
      }
      if (!sets.length) return false;
      values.push(runId, located.tenantId);
      const where = `id=$${values.length - 1} AND tenant_id=$${values.length}`;
      if (expectedStatus) values.push(expectedStatus);
      const result = await client.query(
        `UPDATE agent_runs SET ${sets.join(',')} WHERE ${where}${expectedStatus ? ` AND status=$${values.length}` : ''}`,
        values,
      );
      return result.rowCount === 1;
    });
  }

  async getActiveRun(threadId: string): Promise<AgentRun | null> {
    const tenantId = await this.lookupThreadTenant(threadId);
    if (!tenantId) return null;
    return this.tenantTx(tenantId, async (client) => {
      const result = await client.query(
        "SELECT * FROM agent_runs WHERE thread_id=$1 AND tenant_id=$2 AND status IN ('running','waiting_approval','waiting_input','waiting_tool') ORDER BY started_at DESC LIMIT 1",
        [threadId, tenantId],
      );
      return result.rows[0] ? mapRun(result.rows[0]) : null;
    });
  }

  async findRunsByStatus(statuses: AgentRun['status'][]): Promise<AgentRun[]> {
    if (statuses.length === 0) return [];
    // 两阶段扫描（安全终审 Wave 3 空转拆解）：阶段一 SECURITY DEFINER 函数跨租户
    // 只读探测——单查询替代逐租户事务（143 租户每 800ms 的 ≈180 事务/秒空转归于
    // 一次索引扫）；阶段二命中行按租户事务正道逐条水合——命中在零活动期是稀有
    // 事件，成本与负载解耦。探测阶段不读租户数据本体，只读运行元数据。
    const probe = await this.pool.query('SELECT * FROM public.harness_scan_active_runs($1::text[])', [statuses]);
    if (probe.rows.length === 0) return [];
    const all: AgentRun[] = [];
    for (const row of probe.rows) {
      const hydrated = await this.getRun(String(row.run_id));
      if (hydrated && statuses.includes(hydrated.status)) all.push(hydrated);
    }
    return all;
  }

  async createApproval(approval: Approval): Promise<void> {
    const tenantId = await this.lookupThreadTenant(approval.threadId);
    if (!tenantId) throw new Error('会话线程不存在，无法创建审批');
    await this.tenantTx(tenantId, async (client) => {
      await client.query(
        `INSERT INTO approvals (id,tenant_id,thread_id,run_id,tool_call_id,tool_name,description,args,risk_level,status,decision_payload,decided_at,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb,$12,$13)`,
        [
          approval.id,
          tenantId,
          approval.threadId,
          approval.runId,
          approval.toolCallId,
          approval.tool,
          approval.description,
          JSON.stringify(approval.args ?? null),
          approval.riskLevel,
          approval.status === 'pending' ? 'pending' : (approval.decision ?? 'approved'),
          JSON.stringify({ edits: approval.edits, reason: approval.reason }),
          approval.resolvedAt ?? null,
          approval.createdAt,
        ],
      );
      await client.query(
        'INSERT INTO harness_approval_index (approval_id,tenant_id,thread_id,run_id) VALUES ($1,$2,$3,$4) ON CONFLICT (approval_id) DO NOTHING',
        [approval.id, tenantId, approval.threadId, approval.runId],
      );
    });
  }

  async getApproval(approvalId: string): Promise<Approval | null> {
    const located = await this.lookupApprovalTenant(approvalId);
    if (!located) return null;
    return this.tenantTx(located.tenantId, async (client) => {
      const result = await client.query('SELECT * FROM approvals WHERE id=$1 AND tenant_id=$2', [approvalId, located.tenantId]);
      return result.rows[0] ? mapApproval(result.rows[0]) : null;
    });
  }

  async updateApproval(approvalId: string, patch: Partial<Omit<Approval, 'id' | 'threadId' | 'runId'>>): Promise<void> {
    const located = await this.lookupApprovalTenant(approvalId);
    if (!located) return;
    await this.tenantTx(located.tenantId, async (client) => {
      const existing = await client.query('SELECT * FROM approvals WHERE id=$1 AND tenant_id=$2', [approvalId, located.tenantId]);
      const row = existing.rows[0];
      if (!row) return;
      const currentPayload = typeof row.decision_payload === 'object' && row.decision_payload !== null ? (row.decision_payload as Row) : {};
      const edits = Object.prototype.hasOwnProperty.call(patch, 'edits') ? patch.edits : currentPayload['edits'];
      const reason = Object.prototype.hasOwnProperty.call(patch, 'reason') ? patch.reason : currentPayload['reason'];
      const decision =
        patch.decision ??
        (typeof row.status === 'string' && ['approved', 'rejected', 'edited'].includes(row.status) ? row.status : undefined);
      const status = patch.status === 'pending' ? 'pending' : (decision ?? (patch.status === 'resolved' ? 'approved' : row.status));
      const resolvedAt = Object.prototype.hasOwnProperty.call(patch, 'resolvedAt') ? patch.resolvedAt : row.decided_at;
      // CAS：只有 pending 可以被决议。接口返回 void，影响行数 0 即表示并发审批已失败。
      await client.query(
        `UPDATE approvals SET status=$3, decision_payload=$4::jsonb, decided_at=$5
         WHERE id=$1 AND tenant_id=$2 AND status='pending'`,
        [approvalId, located.tenantId, status, JSON.stringify({ edits, reason }), resolvedAt ?? null],
      );
    });
  }

  async findPendingApprovals(threadId?: string): Promise<Approval[]> {
    const tenantIds = threadId
      ? [await this.lookupThreadTenant(threadId)].filter((x): x is string => Boolean(x))
      : [
          ...new Set(
            (await this.pool.query('SELECT DISTINCT tenant_id FROM harness_approval_index')).rows.map((row) => String(row.tenant_id)),
          ),
        ];
    const all: Approval[] = [];
    for (const tenantId of tenantIds) {
      const rows = await this.tenantTx(tenantId, async (client) => {
        const result = threadId
          ? await client.query("SELECT * FROM approvals WHERE tenant_id=$1 AND thread_id=$2 AND status='pending' ORDER BY created_at", [
              tenantId,
              threadId,
            ])
          : await client.query("SELECT * FROM approvals WHERE tenant_id=$1 AND status='pending' ORDER BY created_at", [tenantId]);
        return result.rows;
      });
      all.push(...rows.map(mapApproval));
    }
    return all;
  }
}

function mapThread(row: Row): Thread {
  const rawKind = typeof row['kind'] === 'string' ? row['kind'] : undefined;
  const kind: Thread['kind'] = rawKind === 'page_assist' || rawKind === 'topic' || rawKind === 'main' ? rawKind : undefined;
  const rawCategory = typeof row['category'] === 'string' ? row['category'] : undefined;
  const category: Thread['category'] =
    rawCategory === 'profile' ||
    rawCategory === 'market' ||
    rawCategory === 'customer' ||
    rawCategory === 'autopilot' ||
    rawCategory === 'general'
      ? rawCategory
      : undefined;
  const messageCount = row['message_count'] != null ? Number(row['message_count']) : undefined;
  const compactedCount = row['compacted_count'] != null ? Number(row['compacted_count']) : undefined;
  const lastUserMessage =
    typeof row['last_user_message'] === 'string' && row['last_user_message'].trim()
      ? row['last_user_message'].trim()
      : typeof row['first_user_message'] === 'string' && row['first_user_message'].trim()
        ? row['first_user_message'].trim()
        : undefined;
  return {
    id: String(row['id']),
    title: String(row['title'] ?? '新会话'),
    ...(row['company_id'] ? { companyId: String(row['company_id']) } : {}),
    ...(row['tenant_id'] ? { tenantId: String(row['tenant_id']) } : {}),
    userId: String(row['user_id']),
    status: String(row['status']).toLowerCase() === 'archived' ? 'archived' : 'active',
    ...(kind ? { kind } : {}),
    ...(typeof row['page_key'] === 'string' && row['page_key'] ? { pageKey: row['page_key'] } : {}),
    ...(category ? { category } : {}),
    ...(messageCount !== undefined && Number.isFinite(messageCount) ? { messageCount } : {}),
    ...(lastUserMessage ? { lastUserMessage } : {}),
    ...(compactedCount !== undefined && Number.isFinite(compactedCount) && compactedCount > 0 ? { compactedCount } : {}),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at']),
  };
}

function mapEvent(row: Row): ThreadEvent {
  return {
    id: String(row['id']),
    threadId: String(row['thread_id']),
    seq: Number(row['seq']),
    type: String(row['type']) as ThreadEvent['type'],
    payload: (row['payload'] ?? {}) as Record<string, unknown>,
    createdAt: iso(row['created_at']),
  };
}

function mapRun(row: Row): AgentRun {
  return {
    id: String(row['id']),
    threadId: String(row['thread_id']),
    status: String(row['status']) as AgentRun['status'],
    steps: Number(row['step_count'] ?? 0),
    maxSteps: Number(row['max_steps'] ?? 12),
    ...(row['pending_approval_id'] ? { pendingApprovalId: String(row['pending_approval_id']) } : {}),
    ...(row['pending_tool'] ? { pendingTool: row['pending_tool'] as NonNullable<AgentRun['pendingTool']> } : {}),
    ...(row['error'] ? { error: String(row['error']) } : {}),
    startedAt: iso(row['started_at']),
    updatedAt: iso(row['updated_at'] ?? row['started_at']),
    ...(row['finished_at'] ? { finishedAt: iso(row['finished_at']) } : {}),
  };
}

function mapApproval(row: Row): Approval {
  const payload = typeof row['decision_payload'] === 'object' && row['decision_payload'] !== null ? (row['decision_payload'] as Row) : {};
  const dbStatus = String(row['status']);
  return {
    id: String(row['id']),
    threadId: String(row['thread_id']),
    runId: String(row['run_id']),
    toolCallId: String(row['tool_call_id'] ?? ''),
    tool: String(row['tool_name']),
    args: row['args'],
    riskLevel: row['risk_level'] === 'external' ? 'external' : 'write',
    description: String(row['description'] ?? ''),
    status: dbStatus === 'pending' ? 'pending' : 'resolved',
    ...(dbStatus !== 'pending'
      ? { decision: (dbStatus === 'rejected' ? 'rejected' : dbStatus === 'edited' ? 'edited' : 'approved') as Approval['decision'] }
      : {}),
    ...(payload['edits'] !== undefined && payload['edits'] !== null ? { edits: payload['edits'] as Record<string, unknown> } : {}),
    ...(payload['reason'] !== undefined && payload['reason'] !== null ? { reason: String(payload['reason']) } : {}),
    createdAt: iso(row['created_at']),
    ...(row['decided_at'] ? { resolvedAt: nullableIso(row['decided_at']) } : {}),
  };
}
