/**
 * 市场页（/market）数据层。
 *
 * 读取契约（服务端并行实现中，双路径容错）：
 * - 主路径：GET /companies/:cid/market-analyses（版本列表）、GET …/market-analyses/:id
 *   （详情：含证据 evidence 与画像基准 profileBasis）、GET …/market-analyses/:id/export（HTML 报告）。
 * - 兜底路径：POST /workspace/open 聚合快照内嵌 marketAnalyses 完整记录（无证据明细），
 *   端点未就绪（404/形状漂移）时页面仍可用，证据区如实标注「读取接口尚未就绪」。
 *
 * 所有 wire 数据经防御性解析收敛，绝不让形状漂移击穿页面。
 */
import { readProcurementFindings, describeProcurement } from '@firefly/shared';
import { asArray, asNumber, asRecord, asString, isRecord, pick } from '../utils/parse';
import { countriesInScope, countryNameZh, scopeNameZh } from '../utils/geography';
import { apiRequest, getToken } from './client';
import { probeEndpoint } from './endpoint-probe';

/* ---------- 规范化类型 ---------- */

export type MarketScopeInfo = {
  product: string;
  hsCode: string;
  regions: string[];
  countries: string[];
  buyerSegments: string[];
  strategy: string;
  studyPeriod: string;
  recheckSourcesOnly?: boolean;
  exploratory?: boolean;
};

export type MarketVersion = {
  id: string;
  version: number;
  status: string;
  modelMode: string;
  createdAt: string;
  profileVersionId: string;
  scope: MarketScopeInfo;
};

export type MarketBuyerRef = {
  name: string;
  type: string;
  url: string;
  requirement: string;
  asOf: string;
};

export type MarketRoute = {
  name: string;
  step: string;
  url: string;
  checked: string;
};

export type MarketCountryRow = {
  countryCode: string;
  countryNameZh: string;
  score: number | null;
  /** 进口额（美元）；无官方统计口径时为 null，页面显示「—」。 */
  amount: number | null;
  previous: number | null;
  change: number | null;
  fromChina: number | null;
  chinaShare: number | null;
  rationale: string;
  demandSignals: string[];
  entryRequirements: string[];
  buyerReferences: MarketBuyerRef[];
  procurementRoutes: MarketRoute[];
  risks: string[];
};

export type MarketEvidence = {
  id: string;
  evidenceType: string;
  claim: string;
  sourceUrl: string;
  sourceTitle: string;
  publishedAt: string;
  sourceTier: string;
  verifiedAt?: string;
  excerpt?: string;
};

export type MarketSegment = {
  segment: string;
  roles: string[];
  buyingScenarios: string[];
};

export type MarketReport = {
  id: string;
  version: number;
  status: string;
  modelMode: string;
  createdAt: string;
  profileVersionId: string;
  scope: MarketScopeInfo;
  executiveSummary: string;
  limitations: string[];
  segments: MarketSegment[];
  rows: MarketCountryRow[];
  evidence: MarketEvidence[];
  /** false = 证据读取端点尚未就绪（workspace 兜底无证据明细），页面如实标注。 */
  evidenceAvailable: boolean;
  /** 画像基准版本号（详情端点 profileBasis）；兜底时仅在报告画像与当前画像一致时可确认。 */
  profileBasisVersion: number | null;
  approvedClaims: number | null;
  /** true = 数据来自 workspace/open 兜底（详情端点未就绪）。 */
  degraded: boolean;
};

export type MarketBase = {
  companyId: string;
  companyName: string;
  versions: MarketVersion[];
  /** 当前企业画像（用于画像基准比对）。 */
  profileId: string;
  profileVersion: number | null;
  /** workspace/open 内嵌完整分析（兜底详情来源）：版本 id → 解析后的报告。 */
  embedded: Map<string, MarketReport>;
  /** 版本列表是否来自专用端点（false = workspace 兜底）。 */
  endpointAvailable: boolean;
};

/* ---------- 解析 ---------- */

function asStringList(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function asNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function parseScope(raw: unknown): MarketScopeInfo {
  const scope = asRecord(raw);
  return {
    product: asString(scope.product),
    hsCode: asString(scope.hsCode),
    regions: asStringList(scope.regions),
    countries: asStringList(scope.countries),
    buyerSegments: asStringList(scope.buyerSegments),
    strategy: asString(scope.strategy),
    studyPeriod: asString(scope.studyPeriod),
    recheckSourcesOnly: scope.recheckSourcesOnly === true,
    exploratory: asRecord(scope.informationReadiness).state === 'EXPLORATORY',
  };
}

function parseVersion(raw: unknown): MarketVersion | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    version: asNumber(raw.version, 0),
    status: asString(raw.status),
    modelMode: asString(raw.modelMode),
    createdAt: asString(raw.createdAt),
    profileVersionId: asString(raw.profileVersionId),
    scope: parseScope(raw.scope),
  };
}

function parseBuyerRef(raw: unknown): MarketBuyerRef | null {
  if (!isRecord(raw)) return null;
  const name = asString(raw.name) || asString(raw.legalName);
  if (!name) return null;
  return {
    name,
    type: asString(raw.type) || asString(raw.buyerType),
    url: asString(raw.url) || asString(raw.sourceUrl),
    requirement: asString(raw.requirement),
    asOf: asString(raw.asOf),
  };
}

function parseRoute(raw: unknown): MarketRoute | null {
  if (!isRecord(raw)) return null;
  const name = asString(raw.name);
  if (!name && !asString(raw.step)) return null;
  return {
    name,
    step: asString(raw.step),
    url: asString(raw.url),
    checked: asString(raw.checked) || asString(raw.checkedAt),
  };
}

function parseCountryRow(raw: unknown): MarketCountryRow | null {
  if (!isRecord(raw)) return null;
  const countryCode = asString(raw.countryCode);
  if (!countryCode) return null;
  const amount = asNumberOrNull(raw.amount);
  const previous = asNumberOrNull(raw.previous);
  const fromChina = asNumberOrNull(raw.fromChina);
  return {
    countryCode,
    countryNameZh: asString(raw.countryNameZh) || countryNameZh(countryCode),
    score: asNumberOrNull(raw.score),
    amount,
    previous,
    change: asNumberOrNull(raw.change) ?? (amount !== null && previous !== null && previous > 0 ? (amount / previous - 1) * 100 : null),
    fromChina,
    chinaShare:
      asNumberOrNull(raw.chinaShare) ??
      (amount !== null && amount > 0 && fromChina !== null && fromChina <= amount ? (fromChina / amount) * 100 : null),
    rationale: asString(raw.rationale),
    demandSignals: asStringList(raw.demandSignals),
    entryRequirements: asStringList(raw.entryRequirements),
    buyerReferences: asArray(raw.buyerReferences)
      .map(parseBuyerRef)
      .filter((item): item is MarketBuyerRef => item !== null),
    procurementRoutes: asArray(raw.procurementRoutes)
      .map(parseRoute)
      .filter((item): item is MarketRoute => item !== null),
    risks: asStringList(raw.risks),
  };
}

function parseEvidence(raw: unknown): MarketEvidence | null {
  if (!isRecord(raw)) return null;
  const claim = asString(raw.claim);
  const title = asString(raw.sourceTitle);
  if (!claim && !title) return null;
  return {
    id: asString(raw.id) || `ev-${title.slice(0, 24)}`,
    evidenceType: asString(raw.evidenceType),
    claim,
    sourceUrl: asString(raw.sourceUrl),
    sourceTitle: title,
    verifiedAt: asString(raw.verifiedAt),
    excerpt: asString(raw.sourceExcerpt),
    publishedAt: asString(raw.publishedAt),
    sourceTier: asString(raw.sourceTier),
  };
}

function parseSegments(raw: unknown): MarketSegment[] {
  const out: MarketSegment[] = [];
  for (const item of asArray(raw)) {
    if (!isRecord(item)) continue;
    const segment = asString(item.segment) || asString(item.name);
    if (!segment) continue;
    out.push({ segment, roles: asStringList(item.roles), buyingScenarios: asStringList(item.buyingScenarios) });
  }
  return out;
}

/** 从完整分析记录（含 analysis JSONB）解析报告详情。evidence 为空数组时 evidenceAvailable 由调用方标注。 */
function parseReport(
  record: unknown,
  options: {
    evidence: unknown;
    evidenceAvailable: boolean;
    profileBasisVersion: number | null;
    approvedClaims: number | null;
    degraded: boolean;
  },
): MarketReport | null {
  const version = parseVersion(record);
  if (!version || !isRecord(record)) return null;
  const analysis = asRecord(record.analysis);
  return {
    ...version,
    executiveSummary: asString(analysis.executiveSummary),
    limitations: asStringList(analysis.limitations),
    segments: parseSegments(analysis.buyerSegments),
    rows: asArray(analysis.priorityCountries)
      .map(parseCountryRow)
      .filter((item): item is MarketCountryRow => item !== null)
      .map((row) => ({
        ...row,
        procurementRoutes: [
          ...readProcurementFindings(analysis.procurementResearch)
            .filter((f) => f.countryCode === row.countryCode)
            .map((f) => ({ name: describeProcurement(f), step: f.sourceExcerpt, url: f.sourceUrl, checked: f.checkedAt.slice(0, 10) })),
          ...row.procurementRoutes,
        ],
      })),
    evidence: asArray(options.evidence)
      .map(parseEvidence)
      .filter((item): item is MarketEvidence => item !== null),
    evidenceAvailable: options.evidenceAvailable,
    profileBasisVersion: options.profileBasisVersion,
    approvedClaims: options.approvedClaims,
    degraded: options.degraded,
  };
}

/* ---------- 加载 ---------- */

/**
 * 市场页启动数据：workspace/open 聚合（公司/画像/内嵌分析）+ 版本列表专用端点探测。
 * workspace/open 失败时整页落入错误态（市场数据依附于企业工作区）。
 */
export async function loadMarketBase(signal?: AbortSignal, selectedCompanyId?: string): Promise<MarketBase> {
  const workspace = await apiRequest('/workspace/open', {
    method: 'POST',
    body: selectedCompanyId ? { companyId: selectedCompanyId } : {},
    signal,
  });
  const company = asRecord(pick(workspace, 'company'));
  const companyId = asString(company.id);
  if (!companyId) throw new Error('尚未建立企业工作区，请先在对话中完善企业资料');
  const companyName = asString(company.displayName) || asString(company.legalName);

  const profile = asRecord(pick(workspace, 'profile'));
  const profileId = asString(profile.id);
  const profileVersion = typeof profile.version === 'number' ? profile.version : null;

  // workspace 内嵌完整分析（兜底详情来源；无证据明细）。
  const embedded = new Map<string, MarketReport>();
  for (const raw of asArray(pick(workspace, 'marketAnalyses'))) {
    const report = parseReport(raw, {
      evidence: [],
      evidenceAvailable: false,
      profileBasisVersion: null,
      approvedClaims: null,
      degraded: true,
    });
    if (report) embedded.set(report.id, report);
  }

  // 主路径：版本列表专用端点。未就绪（404 等）时以 workspace 内嵌记录推导版本列表；
  // 探测结果按会话缓存（endpoint-probe），避免每次进入页面重复打 404。
  let versions: MarketVersion[] = [];
  let endpointAvailable = false;
  try {
    const payload = await probeEndpoint('market-analyses', async () => {
      const result = await apiRequest(`/companies/${encodeURIComponent(companyId)}/market-analyses`, { signal });
      if (!Array.isArray(pick(result, 'items'))) throw new Error('market-analyses shape mismatch');
      return result;
    });
    versions = asArray(pick(payload, 'items'))
      .map(parseVersion)
      .filter((item): item is MarketVersion => item !== null);
    endpointAvailable = true;
  } catch {
    versions = [...embedded.values()].map((report) => ({
      id: report.id,
      version: report.version,
      status: report.status,
      modelMode: report.modelMode,
      createdAt: report.createdAt,
      profileVersionId: report.profileVersionId,
      scope: report.scope,
    }));
  }
  versions = versions
    .filter((item) => !item.status || item.status === 'COMPLETED')
    .sort((a, b) => b.version - a.version || b.createdAt.localeCompare(a.createdAt));

  return { companyId, companyName, versions, profileId, profileVersion, embedded, endpointAvailable };
}

/**
 * 读取一个研究版本的详情：优先专用端点（含证据/画像基准），
 * 失败时回落 workspace 内嵌记录（evidenceAvailable=false，页面如实标注）。
 */
export async function loadMarketReport(base: MarketBase, analysisId: string, signal?: AbortSignal): Promise<MarketReport | null> {
  try {
    const payload = await probeEndpoint('market-analysis-detail', async () => {
      const result = await apiRequest(
        `/companies/${encodeURIComponent(base.companyId)}/market-analyses/${encodeURIComponent(analysisId)}`,
        { signal },
      );
      if (!isRecord(pick(result, 'analysis'))) throw new Error('market-analysis detail shape mismatch');
      return result;
    });
    const basis = asRecord(pick(payload, 'profileBasis'));
    const basisVersion = typeof basis.version === 'number' ? basis.version : null;
    const report = parseReport(pick(payload, 'analysis'), {
      evidence: pick(payload, 'evidence'),
      evidenceAvailable: true,
      profileBasisVersion: basisVersion,
      approvedClaims: typeof pick(payload, 'approvedAtRead') === 'number' ? asNumber(pick(payload, 'approvedAtRead')) : null,
      degraded: false,
    });
    if (report) return report;
    // 端点形状漂移（守卫之外的字段缺失）：按兜底处理。
    throw new Error('detail shape mismatch');
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    const embedded = base.embedded.get(analysisId) ?? null;
    if (!embedded) return null;
    // 画像基准兜底推断：报告画像与当前画像一致时可确认版本号。
    if (embedded.profileVersionId && embedded.profileVersionId === base.profileId) {
      return { ...embedded, profileBasisVersion: base.profileVersion };
    }
    return embedded;
  }
}

/* ---------- 导出 ---------- */

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character,
  );
}

const usdText = (value: number | null): string =>
  value !== null ? `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value)} 美元` : '—';
const pctText = (value: number | null, signed = false): string =>
  value !== null ? `${signed && value > 0 ? '+' : ''}${value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%` : '—';

/**
 * 客户端报告生成：export 端点未就绪时的兜底。
 * 生成独立 HTML 文档（内联样式，可打印/另存 PDF），内容对齐页面已归一化的行与证据。
 */
export function buildMarketReportHtml(report: MarketReport, companyName: string): { html: string; filename: string } {
  const scopeLabel = scopeNameZh({ regions: report.scope.regions, countries: report.scope.countries });
  const title = `${scopeLabel}市场开发报告`;
  const date = report.createdAt ? new Date(report.createdAt).toLocaleDateString('zh-CN') : '';
  const rowsHtml = report.rows
    .map(
      (row) =>
        `<tr><td>${escapeHtml(row.countryNameZh)}</td><td>${escapeHtml(row.countryCode)}</td><td>${row.score ?? '—'}</td><td>${usdText(row.amount)}</td><td>${pctText(row.change, true)}</td><td>${pctText(row.chinaShare)}</td><td>${row.buyerReferences.length || '—'}</td></tr>`,
    )
    .join('');
  const basisHtml = report.rows
    .map((row) => {
      const parts = [
        `<h3>${escapeHtml(row.countryNameZh)}</h3>`,
        row.rationale ? `<p>${escapeHtml(row.rationale)}</p>` : '',
        row.demandSignals.length
          ? `<p><b>需求信号</b></p><ul>${row.demandSignals.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
          : '',
        row.entryRequirements.length
          ? `<p><b>准入要求</b></p><ul>${row.entryRequirements.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
          : '',
        row.buyerReferences.length
          ? `<p><b>已收录买家</b></p><ul>${row.buyerReferences
              .map(
                (buyer) =>
                  `<li>${escapeHtml(buyer.name)}${buyer.type ? ` · ${escapeHtml(buyer.type)}` : ''}${buyer.url ? ` — <a href="${escapeHtml(buyer.url)}">来源</a>` : ''}</li>`,
              )
              .join('')}</ul>`
          : '',
        row.risks.length ? `<p><b>风险提示</b></p><ul>${row.risks.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '',
      ];
      return `<section class="country">${parts.join('')}</section>`;
    })
    .join('');
  const segmentHtml = report.segments.length
    ? `<h2>买方细分</h2><ul>${report.segments
        .map(
          (segment) =>
            `<li><b>${escapeHtml(segment.segment)}</b>${segment.roles.length ? ` · 角色：${escapeHtml(segment.roles.join('、'))}` : ''}${segment.buyingScenarios.length ? ` · 场景：${escapeHtml(segment.buyingScenarios.join('、'))}` : ''}</li>`,
        )
        .join('')}</ul>`
    : '';
  const evidenceHtml = report.evidence.length
    ? `<h2>证据与数据来源</h2><ul>${report.evidence
        .map(
          (item) =>
            `<li>${item.sourceUrl ? `<a href="${escapeHtml(item.sourceUrl)}">${escapeHtml(item.sourceTitle || item.sourceUrl)}</a>` : escapeHtml(item.sourceTitle)}${item.claim ? ` — ${escapeHtml(item.claim)}` : ''}</li>`,
        )
        .join('')}</ul>`
    : '';
  const limitationsHtml = report.limitations.length
    ? `<h2>口径与限制</h2><ul>${report.limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
    : '';
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{max-width:920px;margin:44px auto;padding:0 26px;color:#1b2527;font:14px/1.8 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}h1{font-size:26px;margin:6px 0}h2{margin-top:32px;border-bottom:1px solid #c9d2cb;padding-bottom:8px;font-size:18px}h3{font-size:15px;margin:22px 0 4px}.cover{border-bottom:3px solid #245d50;padding-bottom:18px}.cover small{color:#59686a}table{border-collapse:collapse;width:100%;font-size:12.5px;font-variant-numeric:tabular-nums}td,th{border-bottom:1px solid #dbe3dd;text-align:right;padding:7px 8px}td:first-child,th:first-child,td:nth-child(2),th:nth-child(2){text-align:left}th{background:#f5f7f4}a{color:#245d50}ul{margin:6px 0}.meta{color:#59686a;font-size:12.5px}.footer{margin-top:36px;color:#59686a;font-size:12px}.print{position:fixed;right:22px;top:22px;border:0;border-radius:8px;padding:10px 16px;background:#245d50;color:#fff;font-weight:600;cursor:pointer}@media print{.print{display:none}body{margin:0;max-width:none}}</style></head><body><button class="print" onclick="window.print()">打印 / 另存为 PDF</button><main><section class="cover"><small>FIREFLY MARKET STUDY · ${escapeHtml(companyName)}</small><h1>${escapeHtml(title)}</h1><p class="meta">研究版本 V${report.version}${report.scope.product ? ` · ${escapeHtml(report.scope.product)}` : ''}${report.scope.hsCode ? ` · HS ${escapeHtml(report.scope.hsCode)}` : ''}${date ? ` · 编制于 ${date}` : ''}${report.profileBasisVersion !== null ? ` · 企业画像 V${report.profileBasisVersion}` : ''}</p></section><h2>市场判断</h2><p>${escapeHtml(report.executiveSummary || '本版研究报告未提供总结。')}</p><h2>国别数据</h2><table><thead><tr><th>市场</th><th>代码</th><th>评分</th><th>进口额</th><th>同比</th><th>中国占比</th><th>已收录买家</th></tr></thead><tbody>${rowsHtml || '<tr><td colspan="7">本版报告暂无国别记录</td></tr>'}</tbody></table><h2>分市场依据</h2>${basisHtml}${segmentHtml}${evidenceHtml}${limitationsHtml}<p class="footer">萤火 AI · 市场开发报告。正式业务使用时须核验外部数据来源与采购事实。</p></main></body></html>`;
  return { html, filename: `${title}-V${report.version}.html` };
}

/**
 * 导出报告：优先 GET …/market-analyses/:id/export（服务端 HTML），
 * 端点未就绪时客户端生成等价 HTML。均以 blob 新窗口打开（弹窗被拦截时降级为下载）。
 */
export async function exportMarketReport(base: MarketBase, report: MarketReport): Promise<'endpoint' | 'local'> {
  const openBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank', 'noopener');
    if (!win) {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  try {
    const token = getToken();
    const html = await probeEndpoint('market-analysis-export', async () => {
      const response = await fetch(
        `/api/v1/companies/${encodeURIComponent(base.companyId)}/market-analyses/${encodeURIComponent(report.id)}/export`,
        {
          headers: { accept: 'text/html', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        },
      );
      if (!response.ok) throw new Error(`export ${response.status}`);
      const text = await response.text();
      if (!text.trim()) throw new Error('export empty');
      return text;
    });
    openBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `${scopeNameZh(report.scope)}市场开发报告-V${report.version}.html`);
    return 'endpoint';
  } catch {
    const file = buildMarketReportHtml(report, base.companyName);
    openBlob(new Blob([file.html], { type: 'text/html;charset=utf-8' }), file.filename);
    return 'local';
  }
}

/** 范围内过滤：按报告 scope 过滤国别行（无范围限制时全量）。 */
export function rowsInScope(report: MarketReport): MarketCountryRow[] {
  const allowed = countriesInScope({ regions: report.scope.regions, countries: report.scope.countries });
  return allowed ? report.rows.filter((row) => allowed.has(row.countryCode)) : report.rows;
}
