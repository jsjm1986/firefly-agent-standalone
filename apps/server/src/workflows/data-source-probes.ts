/**
 * BE-02 数据源注册表 · 连通实测探针（零成本设计）。
 *
 * 设计纪律：
 * - 免 Key 源用单行/单字轻量查询，不消耗任何业务配额；
 * - 商业 Key 源优先账户信息/健康检查端点（不计业务配额），无此类端点时
 *   用最小化真实请求（limit=1），并在结果标注是否消耗配额；
 * - 能力型源（官网深抓）无固定端点，不支持探测；
 * - 任何网络异常、超时、401/403/5xx 都记为失败并保留语义化错误摘要；
 * - 探针只在用户手动触发时执行——不做后台定时外呼，不产生无意义成本。
 */
import type { ServerEnv } from '../env.js';

export type FetcherLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  status: number;
  ok: boolean;
  text(): Promise<string>;
}>;

export type ProbeOutcome = {
  ok: boolean;
  /** 语义化结果摘要（成功为通过说明，失败为原因）。 */
  detail: string;
  latencyMs: number;
  /** 本次探测是否消耗了商业配额（在 UI 诚实标注）。 */
  consumesQuota: boolean;
};

const PROBE_TIMEOUT_MS = 8000;

const withTimeout = async <T>(work: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`探测超过 ${PROBE_TIMEOUT_MS / 1000} 秒未响应`)), PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const readStatus = async (
  fetcher: FetcherLike,
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => {
  const res = await withTimeout(fetcher(url, init));
  return res;
};

const failDetail = (status: number): string => {
  if (status === 401 || status === 403) return `密钥被拒绝（HTTP ${status}）——密钥无效或已过期`;
  if (status === 429) return '触发限频（HTTP 429）——服务可达但当前请求被拒绝';
  if (status >= 500) return `服务端故障（HTTP ${status}）`;
  return `非预期响应（HTTP ${status}）`;
};

/** 各源零成本探针实现。key 与注册表目录一一对应。 */
const probes: Record<string, (env: ServerEnv, fetcher: FetcherLike) => Promise<ProbeOutcome>> = {
  deepseek_web_search: async (env, fetcher) => {
    const started = Date.now();
    const base = (env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1').replace(/\/+$/, '');
    const res = await readStatus(fetcher, `${base}/models`, {
      headers: { authorization: `Bearer ${env.DEEPSEEK_API_KEY ?? ''}`, accept: 'application/json' },
    });
    return res.ok
      ? { ok: true, detail: '模型清单端点认证通过（不消耗 token 计费）', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  gleif_lei: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://api.gleif.org/api/v1/lei-records?page[size]=1', {
      headers: { accept: 'application/vnd.api+json' },
    });
    return res.ok
      ? { ok: true, detail: '单行查询返回正常', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  procurement_official: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://api.ted.europa.eu/v3/notices/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query: 'buyer-country = DEU', fields: ['ND'], limit: 1 }),
    });
    return res.ok
      ? {
          ok: true,
          detail: '欧盟 TED 检索端点单行查询通过（复合行以 TED 为代表探针）',
          latencyMs: Date.now() - started,
          consumesQuota: false,
        }
      : { ok: false, detail: `TED 代表探针：${failDetail(res.status)}`, latencyMs: Date.now() - started, consumesQuota: false };
  },
  sec_edgar: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://data.sec.gov/submissions/CIK0000320193.json', {
      headers: { 'user-agent': 'firefly-agent compliance check (contact: admin)', accept: 'application/json' },
    });
    return res.ok
      ? { ok: true, detail: '苹果公司备案单行读取通过', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  wikidata: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(
      fetcher,
      'https://www.wikidata.org/w/api.php?action=wbsearchentities&search=CERN&language=en&format=json&limit=1',
      {
        headers: { 'user-agent': 'firefly-agent/1.0 compliance check', accept: 'application/json' },
      },
    );
    return res.ok
      ? { ok: true, detail: '实体搜索单条查询通过', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  rdap_dns: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://rdap.org/domain/example.com', {
      headers: { accept: 'application/rdap+json, application/json' },
    });
    return res.ok
      ? { ok: true, detail: 'RDAP 引导服务单域查询通过', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  public_news_rss: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://news.google.com/rss/search?q=energy&hl=en-US&gl=US&ceid=US:en', {
      headers: { accept: 'application/rss+xml, application/xml, text/xml' },
    });
    return res.ok
      ? { ok: true, detail: 'RSS 拉取返回正常', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  uk_companies_house: async (env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://api.company-information.service.gov.uk/company/00000006', {
      headers: {
        authorization: `Basic ${Buffer.from(`${env.COMPANIES_HOUSE_API_KEY ?? ''}:`).toString('base64')}`,
        accept: 'application/json',
      },
    });
    return res.ok
      ? { ok: true, detail: '官方示例公司单条读取通过（免费档配额内可忽略）', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  sam_gov: async (env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(
      fetcher,
      'https://api.sam.gov/entity-information/v3/entities?api_key=' +
        encodeURIComponent(env.SAM_GOV_API_KEY ?? '') +
        '&legalBusinessName=Apple&includeSections=entityRegistration',
      {
        headers: { accept: 'application/json' },
      },
    );
    return res.ok
      ? { ok: true, detail: '实体注册查询通过（计入每日免费额度 1 次）', latencyMs: Date.now() - started, consumesQuota: true }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: true };
  },
  apollo: async (env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://api.apollo.io/v1/auth_health', {
      headers: { 'x-api-key': env.APOLLO_API_KEY ?? '', accept: 'application/json' },
    });
    return res.ok
      ? { ok: true, detail: '密钥健康检查端点通过（不消耗搜索配额）', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  hunter: async (env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://api.hunter.io/v2/account?api_key=' + encodeURIComponent(env.HUNTER_API_KEY ?? ''), {
      headers: { accept: 'application/json' },
    });
    return res.ok
      ? { ok: true, detail: '账户信息端点通过（不消耗核验配额）', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  panjiva: async (env, fetcher) => {
    const started = Date.now();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (env.PANJIVA_API_KEY) headers.authorization = `Bearer ${env.PANJIVA_API_KEY}`;
    const res = await readStatus(fetcher, 'https://api.panjiva.com/latest/shipments/search', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ page: 1, size: 1 }),
    });
    return res.ok
      ? { ok: true, detail: '提单检索单行查询通过（消耗 1 次查询配额）', latencyMs: Date.now() - started, consumesQuota: true }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: true };
  },
  un_comtrade: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://comtradeapi.un.org/files/v1/app/reference/partnerAreas.json', {
      headers: { accept: 'application/json' },
    });
    return res.ok
      ? { ok: true, detail: '参考数据端点通过（不计贸易查询配额）', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  uk_trade_info: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://api.uktradeinfo.com/Trader?$top=1', { headers: { accept: 'application/json' } });
    return res.ok
      ? { ok: true, detail: 'OData 单行查询通过', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
  ror_registry: async (_env, fetcher) => {
    const started = Date.now();
    const res = await readStatus(fetcher, 'https://api.ror.org/v2/organizations?query=CERN', { headers: { accept: 'application/json' } });
    return res.ok
      ? { ok: true, detail: '机构查询单条通过', latencyMs: Date.now() - started, consumesQuota: false }
      : { ok: false, detail: failDetail(res.status), latencyMs: Date.now() - started, consumesQuota: false };
  },
};

/** 能力型源（官网深抓）无固定端点，目录中标记 probeSupported=false。 */
export const PROBE_UNSUPPORTED_KEYS = new Set(['official_website_probe']);

export const probeSupported = (key: string): boolean => key in probes;

/**
 * 对单个数据源执行连通实测。需密钥而未配置时不发请求，直接返回失败事实。
 * 网络异常在此归一化为失败结果，不向上抛——探测结果本身就是「失败」这条事实。
 */
export async function probeDataSource(key: string, env: ServerEnv, fetcher: FetcherLike): Promise<ProbeOutcome> {
  const probe = probes[key];
  if (!probe) {
    return { ok: false, detail: '该数据源为能力型源，无固定端点可探测', latencyMs: 0, consumesQuota: false };
  }
  const keyMissing =
    (key === 'deepseek_web_search' && !env.DEEPSEEK_API_KEY) ||
    (key === 'uk_companies_house' && !env.COMPANIES_HOUSE_API_KEY) ||
    (key === 'sam_gov' && !env.SAM_GOV_API_KEY) ||
    (key === 'apollo' && !env.APOLLO_API_KEY) ||
    (key === 'hunter' && !env.HUNTER_API_KEY) ||
    (key === 'panjiva' && !env.PANJIVA_API_KEY && !(env.PANJIVA_CLIENT_ID && env.PANJIVA_CLIENT_SECRET));
  if (keyMissing) {
    return { ok: false, detail: '授权密钥未配置，无法发起探测', latencyMs: 0, consumesQuota: false };
  }
  const started = Date.now();
  try {
    return await probe(env, fetcher);
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message.slice(0, 200) : '探测发生未知异常',
      latencyMs: Date.now() - started,
      consumesQuota: false,
    };
  }
}

export type DataSourceHealthRecord = {
  sourceKey: string;
  probeCount: number;
  lastProbeAt?: string;
  lastSuccessAt?: string;
  lastErrorAt?: string;
  lastError?: string;
  lastLatencyMs?: number;
};

/** 系统级健康记录存取（无租户维度）。memory/pg 双实现。 */
export interface DataSourceHealthStore {
  listAll(): Promise<DataSourceHealthRecord[]>;
  recordProbe(key: string, outcome: ProbeOutcome, at: string): Promise<DataSourceHealthRecord>;
}

export function createMemoryDataSourceHealthStore(): DataSourceHealthStore {
  const rows = new Map<string, DataSourceHealthRecord>();
  return {
    async listAll() {
      return [...rows.values()];
    },
    async recordProbe(key, outcome, at) {
      const prev = rows.get(key);
      const next: DataSourceHealthRecord = {
        sourceKey: key,
        probeCount: (prev?.probeCount ?? 0) + 1,
        lastProbeAt: at,
        lastLatencyMs: outcome.latencyMs,
        ...(outcome.ok
          ? {
              lastSuccessAt: at,
              ...(prev?.lastErrorAt ? { lastErrorAt: prev.lastErrorAt } : {}),
              ...(prev?.lastError ? { lastError: prev.lastError } : {}),
            }
          : {
              lastErrorAt: at,
              lastError: outcome.detail,
              ...(prev?.lastSuccessAt ? { lastSuccessAt: prev.lastSuccessAt } : {}),
            }),
      };
      rows.set(key, next);
      return next;
    },
  };
}

/** PostgreSQL 实现：系统级单表，无租户维度。 */
export function createPostgresDataSourceHealthStore(pool: {
  query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}): DataSourceHealthStore {
  const mapRow = (row: Record<string, unknown>): DataSourceHealthRecord => ({
    sourceKey: String(row.source_key),
    probeCount: Number(row.probe_count ?? 0),
    ...(row.last_probe_at ? { lastProbeAt: new Date(String(row.last_probe_at)).toISOString() } : {}),
    ...(row.last_success_at ? { lastSuccessAt: new Date(String(row.last_success_at)).toISOString() } : {}),
    ...(row.last_error_at ? { lastErrorAt: new Date(String(row.last_error_at)).toISOString() } : {}),
    ...(row.last_error ? { lastError: String(row.last_error) } : {}),
    ...(row.last_latency_ms != null ? { lastLatencyMs: Number(row.last_latency_ms) } : {}),
  });
  return {
    async listAll() {
      const res = await pool.query('SELECT * FROM data_source_health');
      return res.rows.map(mapRow);
    },
    async recordProbe(key, outcome, at) {
      const res = await pool.query(
        `INSERT INTO data_source_health(source_key, probe_count, last_probe_at, last_success_at, last_error_at, last_error, last_latency_ms, updated_at)
         VALUES($1, 1, $2, $3, $4, $5, $6, now())
         ON CONFLICT(source_key) DO UPDATE SET
           probe_count = data_source_health.probe_count + 1,
           last_probe_at = EXCLUDED.last_probe_at,
           last_success_at = COALESCE(EXCLUDED.last_success_at, data_source_health.last_success_at),
           last_error_at = COALESCE(EXCLUDED.last_error_at, data_source_health.last_error_at),
           last_error = COALESCE(EXCLUDED.last_error, data_source_health.last_error),
           last_latency_ms = EXCLUDED.last_latency_ms,
           updated_at = now()
         RETURNING *`,
        [key, at, outcome.ok ? at : null, outcome.ok ? null : at, outcome.ok ? null : outcome.detail.slice(0, 500), outcome.latencyMs],
      );
      return mapRow(res.rows[0]!);
    },
  };
}

/**
 * 三态推导：
 * - 需密钥未配置 → KEY_MISSING；
 * - 免密钥或密钥已配：最近一次实测通过（lastSuccessAt 晚于等于 lastErrorAt 或无失败记录）→ VERIFIED，
 *   否则（从未实测或最近实测失败）→ CONFIGURED。
 * 失败的「错误事实」以 lastError 字段呈现，不单独成态——状态只回答「现在能不能用」。
 */
export function deriveAccessState(
  source: { requiresKey: boolean; configured: boolean },
  health: DataSourceHealthRecord | undefined,
): 'KEY_MISSING' | 'CONFIGURED' | 'VERIFIED' {
  if (source.requiresKey && !source.configured) return 'KEY_MISSING';
  if (!health?.lastSuccessAt) return 'CONFIGURED';
  if (health.lastErrorAt && new Date(health.lastErrorAt).getTime() > new Date(health.lastSuccessAt).getTime()) return 'CONFIGURED';
  return 'VERIFIED';
}

/** 目录静态行与健康记录合并为完整状态视图。 */
export function mergeSourceHealth<T extends { key: string; requiresKey: boolean; configured: boolean }>(
  sources: T[],
  health: DataSourceHealthRecord[],
): Array<T & { accessState: 'KEY_MISSING' | 'CONFIGURED' | 'VERIFIED'; probeSupported: boolean }> {
  const byKey = new Map(health.map((h) => [h.sourceKey, h]));
  return sources.map((src) => {
    const h = byKey.get(src.key);
    return {
      ...src,
      accessState: deriveAccessState(src, h),
      probeSupported: probeSupported(src.key),
      ...(h
        ? {
            probeCount: h.probeCount,
            ...(h.lastProbeAt ? { lastProbeAt: h.lastProbeAt } : {}),
            ...(h.lastSuccessAt ? { lastSuccessAt: h.lastSuccessAt } : {}),
            ...(h.lastErrorAt ? { lastErrorAt: h.lastErrorAt } : {}),
            ...(h.lastError ? { lastError: h.lastError } : {}),
            ...(h.lastLatencyMs != null ? { lastLatencyMs: h.lastLatencyMs } : {}),
          }
        : { probeCount: 0 }),
    };
  });
}
