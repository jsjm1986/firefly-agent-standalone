/**
 * BE-10 · 模型降级事件台账。
 *
 * 此前三条模型链路（工作流网关/主对话/资料解析）的降级只落 pino 日志——重启即失、
 * 界面不可见，降级掩盖风险无从审计。本模块把降级生效与恢复落库为可查事实：
 * system-health 聚合活跃降级为告警项，前端「模型与能力」面板呈现时间线。
 *
 * 系统级事实（模型供应商是部署级资源），无租户维度；memory/pg 双实现。
 */

export type ModelLane = 'gateway' | 'chat' | 'source-extractor';

export type ModelFallbackEvent = {
  id: string;
  lane: ModelLane;
  kind: 'fallback' | 'recovery';
  operation: string;
  primaryProvider: string;
  fallbackProvider: string;
  errorCode: string;
  failureKind: string;
  upstreamStatus: number | null;
  message: string;
  occurredAt: string;
};

export type ModelFallbackEventInput = Omit<ModelFallbackEvent, 'id' | 'occurredAt'> & { occurredAt?: string };

export interface ModelFallbackEventStore {
  record(input: ModelFallbackEventInput): Promise<ModelFallbackEvent>;
  /** 最近事件按时间倒序。 */
  listRecent(limit?: number): Promise<ModelFallbackEvent[]>;
}

export function createMemoryModelFallbackEventStore(): ModelFallbackEventStore {
  const rows: ModelFallbackEvent[] = [];
  let seq = 0;
  return {
    async record(input) {
      const row: ModelFallbackEvent = {
        ...input,
        id: `mfe-${++seq}`,
        occurredAt: input.occurredAt ?? new Date().toISOString(),
      };
      rows.push(row);
      return row;
    },
    async listRecent(limit = 50) {
      return [...rows].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, limit);
    },
  };
}

type Queryable = { query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };

export function createPostgresModelFallbackEventStore(pool: Queryable): ModelFallbackEventStore {
  const mapRow = (row: Record<string, unknown>): ModelFallbackEvent => ({
    id: String(row.id),
    lane: String(row.lane) as ModelLane,
    kind: String(row.kind) as 'fallback' | 'recovery',
    operation: String(row.operation ?? ''),
    primaryProvider: String(row.primary_provider ?? ''),
    fallbackProvider: String(row.fallback_provider ?? ''),
    errorCode: String(row.error_code ?? ''),
    failureKind: String(row.failure_kind ?? ''),
    upstreamStatus: row.upstream_status != null ? Number(row.upstream_status) : null,
    message: String(row.message ?? ''),
    occurredAt: new Date(String(row.occurred_at)).toISOString(),
  });
  return {
    async record(input) {
      const res = await pool.query(
        `INSERT INTO model_fallback_events(lane, kind, operation, primary_provider, fallback_provider, error_code, failure_kind, upstream_status, message, occurred_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [
          input.lane,
          input.kind,
          input.operation.slice(0, 80),
          input.primaryProvider,
          input.fallbackProvider,
          input.errorCode.slice(0, 60),
          input.failureKind.slice(0, 40),
          input.upstreamStatus,
          input.message.slice(0, 500),
          input.occurredAt ?? new Date().toISOString(),
        ],
      );
      return mapRow(res.rows[0]!);
    },
    async listRecent(limit = 50) {
      const res = await pool.query('SELECT * FROM model_fallback_events ORDER BY occurred_at DESC LIMIT $1', [limit]);
      return res.rows.map(mapRow);
    },
  };
}
