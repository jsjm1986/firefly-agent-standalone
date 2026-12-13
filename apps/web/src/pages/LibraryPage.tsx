/**
 * 资料库页（/library）：企业资料的确定性载体。
 *
 * 契约（服务端 apps/server/src/routes/sources.ts，真实可用）：
 * - GET  /companies/:cid/sources?compact=1   列表（compact 无正文，带 characters 字数）
 * - GET  /companies/:cid/sources/:sid/detail 详情（含 extractedText 全文）
 * - GET  /companies/:cid/sources/:sid/original 原件下载（仅文件导入有 storageKey）
 * - POST /companies/:cid/sources/text|url|file 三种导入；**解析在请求内同步完成**，
 *   响应 201 即解析结束（file/url 响应带 parser 与 warnings），不存在可轮询的异步解析态。
 *   上传中的等待如实标注「正在上传并解析」。
 *
 * 公司 id 取自 POST /workspace/open 聚合快照（服务端该端点为 POST，见报告）。
 */
import {
  DatabaseOutlined,
  DownloadOutlined,
  FileTextOutlined,
  GlobalOutlined,
  InboxOutlined,
  LinkOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { App, Drawer, Input, Pagination, Segmented, Select } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError, apiRequest, apiUpload } from '../api/client';
import type { AiDossierConflict } from '@firefly/shared';
import { downloadSourceOriginal } from '../api/workspace';
import { asArray, asNumber, asString, asStringOrUndefined, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';
import { SOURCE_KIND_ZH, SOURCE_STATUS_TONE, SOURCE_STATUS_ZH, zhOf } from '../utils/zh';
import { conversationUrl, useWorkspace } from '../WorkspaceScope';
import { PageShell } from './PageShell';
import { ProductSpecWorkspace } from './ProductSpecWorkspace';
import { CompanyAiProfilePanel } from './CompanyAiProfilePanel';
import { CompanyMemoryTab } from './CompanyMemoryTab';

/* ---------- 类型与解析 ---------- */

type SourceItem = {
  id: string;
  kind: string;
  title: string;
  mimeType: string;
  status: string;
  createdAt: string;
  characters: number;
  sourceUrl?: string;
  storageKey?: string;
  sha256?: string;
  version?: number;
};

function parseSource(raw: unknown): SourceItem | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  const extractedText = asString(raw.extractedText);
  return {
    id,
    kind: asString(raw.kind, 'other'),
    title: asString(raw.title, '未命名资料'),
    mimeType: asString(raw.mimeType),
    status: asString(raw.status, 'READY'),
    createdAt: asString(raw.createdAt),
    characters: asNumber(raw.characters, extractedText.length),
    ...(asStringOrUndefined(raw.sourceUrl) ? { sourceUrl: asString(raw.sourceUrl) } : {}),
    ...(asStringOrUndefined(raw.storageKey) ? { storageKey: asString(raw.storageKey) } : {}),
    ...(asStringOrUndefined(raw.sha256) ? { sha256: asString(raw.sha256) } : {}),
    ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
  };
}

function parseSourceList(payload: unknown): SourceItem[] {
  const items: SourceItem[] = [];
  for (const raw of asArray(pick(payload, 'items'))) {
    const item = parseSource(raw);
    if (item) items.push(item);
  }
  return items;
}

/** 上传响应中的解析信息：仅在本次会话内可展示（后端不落库 warnings，详情接口无此字段）。 */
type ParseMeta = { parser: string; warnings: string[] };

function parseUploadMeta(payload: unknown): { source: SourceItem | null; meta: ParseMeta | null } {
  const source = parseSource(pick(payload, 'source'));
  const parser = asString(pick(payload, 'parser'));
  const warnings = asArray(pick(payload, 'warnings')).filter((item): item is string => typeof item === 'string');
  return { source, meta: parser || warnings.length ? { parser, warnings } : null };
}

/* ---------- 文件导入预校验（对齐服务端白名单与 25MB 上限） ---------- */

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.json',
  '.xml',
  '.html',
  '.htm',
  '.pdf',
  '.doc',
  '.docx',
  '.rtf',
  '.odt',
  '.ppt',
  '.pptx',
  '.xls',
  '.xlsx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.mp3',
  '.mp4',
  '.mpeg',
  '.mpga',
  '.m4a',
  '.wav',
  '.webm',
]);

function fileExtension(name: string): string {
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index).toLowerCase() : '';
}

/** 前端预校验：返回中文错误串，null 表示通过。 */
function validateFile(file: File): string | null {
  const extension = fileExtension(file.name);
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    return `不支持 ${extension || '无扩展名'} 文件；支持 PDF、Word、Excel、文本、图片与常见音视频格式`;
  }
  if (file.size > MAX_FILE_BYTES) return `文件超过 25MB（当前 ${(file.size / 1024 / 1024).toFixed(1)}MB），请压缩或拆分后再导入`;
  if (file.size === 0) return '文件内容为空，无法导入';
  return null;
}

const formatSize = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1024))}KB`;

const isValidUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

/** zod 校验失败时把 details 首条拼进提示（服务端 message 为通用文案）。 */
function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) {
    if (cause.code === 'VALIDATION_ERROR' && Array.isArray(cause.details)) {
      const first = cause.details[0];
      if (isRecord(first) && typeof first.message === 'string') return `${cause.message}：${first.message}`;
    }
    return cause.message;
  }
  return cause instanceof Error ? cause.message : fallback;
}

/* ---------- 三种导入模式的共享类型 ---------- */

type UploadSuccess = {
  title: string;
  sourceId: string;
  meta: ParseMeta | null;
  /** 批量文件导入时为该批成功份数；单份导入为 1。 */
  count: number;
  /** 批量中失败的文件（名称 + 中文原因）。 */
  failed: string[];
};

type FileRowState = {
  name: string;
  size: number;
  state: 'pending' | 'uploading' | 'done' | 'failed';
  error?: string;
};

/* ---------- 页面 ---------- */

const PAGE_SIZE = 15;

export function LibraryPage() {
  const [params, setParams] = useSearchParams();
  const { role } = useWorkspace();
  const canWrite = ['OWNER', 'ADMIN', 'OPERATOR'].includes(role);
  const requestedCompany = params.get('company') ?? '';
  const requestedSource = params.get('source') ?? '';
  const requestedPart = params.get('part') ?? '';
  const requestedTab = params.get('tab');
  const requestedProduct = params.get('product') ?? '';
  type LibraryTab = 'specs' | 'profile' | 'memory' | 'sources';
  const activeTab: LibraryTab =
    requestedTab === 'profile' || requestedTab === 'memory' || requestedTab === 'sources' || requestedTab === 'specs'
      ? requestedTab
      : requestedSource
        ? 'sources'
        : 'specs';
  const switchTab = (nextTab: LibraryTab) => {
    const next = new URLSearchParams(params);
    next.set('tab', nextTab);
    if (nextTab !== 'sources') {
      next.delete('source');
      next.delete('part');
    }
    setParams(next, { replace: true });
  };

  const [companyId, setCompanyId] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [boot, setBoot] = useState<'loading' | 'ready' | 'error'>('loading');
  const [bootError, setBootError] = useState('');
  const [tabRefreshKey, setTabRefreshKey] = useState(0);

  const [items, setItems] = useState<SourceItem[]>([]);
  const [conflicts, setConflicts] = useState<AiDossierConflict[]>([]);
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [listError, setListError] = useState('');

  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState('all');
  const [page, setPage] = useState(1);

  const [openSourceId, setOpenSourceId] = useState('');
  const detailId = openSourceId || requestedSource;
  const setDetailId = (id: string) => {
    setOpenSourceId(id);
    if (requestedSource) {
      const next = new URLSearchParams(params);
      next.delete('source');
      next.delete('part');
      setParams(next, { replace: true });
    }
  };
  const [uploadOpen, setUploadOpen] = useState(false);
  // 本次会话内上传响应带回的 parser/warnings，按资料 id 缓存供详情抽屉展示。
  const parseMetaRef = useRef(new Map<string, ParseMeta>());

  /* ---------- 公司定位：POST /workspace/open（服务端契约即为 POST） ---------- */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const workspace = await apiRequest('/workspace/open', {
          method: 'POST',
          body: requestedCompany ? { companyId: requestedCompany } : {},
        });
        if (cancelled) return;
        const company = pick(workspace, 'company');
        const id = asString(pick(company, 'id'));
        if (!id) throw new Error('尚未建立企业工作区，请先回到对话，让助手帮你完善企业资料');
        setCompanyId(id);
        setCompanyName(asString(pick(company, 'displayName')) || asString(pick(company, 'legalName')));
        setBoot('ready');
      } catch (cause) {
        if (cancelled) return;
        setBootError(errorText(cause, '工作区加载失败'));
        setBoot('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [requestedCompany]);

  /* ---------- 资料列表 ---------- */
  const loadSources = useCallback(
    async (silent = false) => {
      if (!companyId) return;
      if (!silent) setListState('loading');
      try {
        const payload = await apiRequest(`/companies/${encodeURIComponent(companyId)}/sources?compact=1`);
        setItems(parseSourceList(payload));
        setListState('ready');
        setListError('');
      } catch (cause) {
        setListError(errorText(cause, '资料列表加载失败'));
        setListState('error');
      }
    },
    [companyId],
  );

  useEffect(() => {
    if (boot === 'ready') void loadSources();
  }, [boot, loadSources]);

  useEffect(() => {
    if (boot !== 'ready' || !companyId) return;
    let cancelled = false;
    void apiRequest<{ conflicts: AiDossierConflict[] }>(`/companies/${encodeURIComponent(companyId)}/ai-dossiers/conflicts`)
      .then((res) => {
        if (!cancelled) setConflicts(res.conflicts ?? []);
      })
      .catch(() => {
        if (!cancelled) setConflicts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [boot, companyId, activeTab]);

  /* ---------- 搜索 / 分类 / 分页（客户端，列表接口无服务端查询参数） ---------- */
  const kinds = useMemo(() => [...new Set(items.map((item) => item.kind))], [items]);
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return items.filter((item) => {
      if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
      if (term && !item.title.toLowerCase().includes(term)) return false;
      return true;
    });
  }, [items, search, kindFilter]);
  const paged = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  useEffect(() => {
    setPage(1);
  }, [search, kindFilter]);

  /* ---------- 上传完成后的统一收尾 ---------- */
  const handleImported = useCallback(
    (success: UploadSuccess) => {
      if (success.meta) parseMetaRef.current.set(success.sourceId, success.meta);
      void loadSources(true);
    },
    [loadSources],
  );

  /** 批量上传中每完成一份：缓存解析信息 + 静默刷新列表（不打扰上传面板）。 */
  const handleProgress = useCallback(
    (sourceId: string, meta: ParseMeta | null) => {
      if (meta) parseMetaRef.current.set(sourceId, meta);
      void loadSources(true);
    },
    [loadSources],
  );

  const basePath = companyId ? `/companies/${encodeURIComponent(companyId)}/sources` : '';

  return (
    <PageShell
      page={{ page: 'library', ...(detailId ? { sourceId: detailId } : {}) }}
      title="企业知识库"
      subtitle="左侧维护给 AI 干活用的「行业专属产品作业说明书」（防偏词/买方规则/动态规格/禁说红线），右侧管理原始企业资料。"
      actions={
        <div className="lib-actions">
          <button
            type="button"
            className="rg-btn rg-btn-sm"
            onClick={() => {
              setTabRefreshKey((k) => k + 1);
              void loadSources();
            }}
            disabled={listState === 'loading'}
          >
            <ReloadOutlined /> 刷新
          </button>
          {canWrite ? (
            <button
              type="button"
              className="rg-btn rg-btn-primary rg-btn-sm"
              onClick={() => setUploadOpen(true)}
              disabled={boot !== 'ready'}
            >
              <PlusOutlined /> 添加资料
            </button>
          ) : null}
        </div>
      }
    >
      {boot === 'loading' ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
          <span />
        </div>
      ) : null}

      {boot === 'error' ? (
        <div className="page-error">
          <DatabaseOutlined />
          <p>{bootError}</p>
          <small>资料库依附于企业工作区。</small>
          <Link to={conversationUrl(companyId || requestedCompany)} className="rg-btn rg-btn-sm">
            返回对话
          </Link>
        </div>
      ) : null}

      {boot === 'ready' ? (
        <>
          {conflicts.length > 0 ? (
            <details className="lib-conflict-strip" aria-label="跨档案口径冲突提醒">
              <summary className="lib-conflict-head">
                <strong>检测到 {conflicts.length} 项跨档案口径冲突</strong>
                <span>为避免 AI 对外写错，建议先统一矛盾规则（高危冲突会暂时锁定全自动托管）· 点击展开核对</span>
              </summary>
              <ul className="lib-conflict-list">
                {conflicts.slice(0, 6).map((conflict) => (
                  <li key={conflict.id} className="lib-conflict-item">
                    <span className={conflict.severity === 'HIGH' ? 'ap-tag ap-tag-redline' : 'ap-tag'}>
                      {conflict.severity === 'HIGH' ? '高危' : '提示'}
                    </span>
                    <span className="lib-conflict-text">
                      <strong>{conflict.title}</strong>
                      <small>{conflict.detail}</small>
                    </span>
                    <Link className="rg-btn rg-btn-sm" to={conflict.fixRoute}>
                      去核对
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          <div className="lib-view-tabs" role="tablist" aria-label="企业知识库视图">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'specs'}
              className={`lib-view-tab${activeTab === 'specs' ? ' active' : ''}`}
              onClick={() => switchTab('specs')}
            >
              AI 产品说明书
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'profile'}
              className={`lib-view-tab${activeTab === 'profile' ? ' active' : ''}`}
              onClick={() => switchTab('profile')}
            >
              企业画像契约
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'memory'}
              className={`lib-view-tab${activeTab === 'memory' ? ' active' : ''}`}
              onClick={() => switchTab('memory')}
            >
              AI 经营记忆
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'sources'}
              className={`lib-view-tab${activeTab === 'sources' ? ' active' : ''}`}
              onClick={() => switchTab('sources')}
            >
              原始资料库
              <span className="lib-view-tab-count">({items.length})</span>
            </button>
          </div>

          {activeTab === 'specs' ? (
            <ProductSpecWorkspace
              key={`specs-${companyId}-${tabRefreshKey}`}
              companyId={companyId}
              initialProduct={requestedProduct || undefined}
              canWrite={canWrite}
              onNeedUpload={() => setUploadOpen(true)}
            />
          ) : activeTab === 'profile' ? (
            <CompanyAiProfilePanel key={`profile-${companyId}-${tabRefreshKey}`} companyId={companyId} canWrite={canWrite} />
          ) : activeTab === 'memory' ? (
            <CompanyMemoryTab key={`memory-${companyId}-${tabRefreshKey}`} companyId={companyId} canWrite={canWrite} />
          ) : (
            <>
              <section className="lib-toolbar">
                <Input.Search
                  allowClear
                  aria-label="搜索资料"
                  placeholder="按资料名称搜索"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  style={{ maxWidth: 320 }}
                />
                <Select
                  aria-label="资料分类"
                  value={kindFilter}
                  onChange={(value) => setKindFilter(value)}
                  options={[
                    { value: 'all', label: '全部分类' },
                    ...kinds.map((kind) => ({ value: kind, label: zhOf(SOURCE_KIND_ZH, kind) })),
                  ]}
                  style={{ minWidth: 140 }}
                />
                <span className="lib-count">
                  {companyName ? `${companyName} · ` : ''}共 {filtered.length} 份资料
                </span>
              </section>

              {listState === 'loading' ? (
                <div className="context-skeleton page-skeleton">
                  <span />
                  <span />
                  <span />
                </div>
              ) : null}

              {listState === 'error' ? (
                <div className="page-error">
                  <DatabaseOutlined />
                  <p>{listError}</p>
                  <button type="button" className="rg-btn rg-btn-sm" onClick={() => void loadSources()}>
                    重试
                  </button>
                </div>
              ) : null}

              {listState === 'ready' && filtered.length === 0 ? (
                <div className="lib-empty">
                  <FileTextOutlined />
                  {items.length === 0 ? (
                    <>
                      <p>资料库还是空的。企业画像与市场研究需要资料作为分析依据——先导入第一份资料。</p>
                      {canWrite ? (
                        <button type="button" className="rg-btn rg-btn-primary rg-btn-sm" onClick={() => setUploadOpen(true)}>
                          <PlusOutlined /> 导入第一份资料
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <p>没有匹配「{search}」的资料。</p>
                  )}
                </div>
              ) : null}

              {listState === 'ready' && paged.length > 0 ? (
                <>
                  <ul className="lib-list">
                    {paged.map((item) => (
                      <li key={item.id}>
                        <button type="button" className="lib-row" onClick={() => setDetailId(item.id)}>
                          <span className="lib-row-main">
                            <strong>{item.title}</strong>
                            <small>
                              {zhOf(SOURCE_KIND_ZH, item.kind)} · {formatFullTime(item.createdAt)}
                            </small>
                          </span>
                          <span className="lib-row-chars">
                            {item.characters > 0 ? `${item.characters.toLocaleString('zh-CN')} 字` : '—'}
                          </span>
                          <span className={`int-status int-status-${SOURCE_STATUS_TONE[item.status] ?? 'off'}`}>
                            {zhOf(SOURCE_STATUS_ZH, item.status)}
                          </span>
                          <span className="lib-row-go">查看</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  <Pagination
                    current={page}
                    pageSize={PAGE_SIZE}
                    total={filtered.length}
                    hideOnSinglePage
                    showSizeChanger={false}
                    onChange={(next) => setPage(next)}
                  />
                </>
              ) : null}

              <p className="lib-hint">资料更新后，回到「AI 产品说明书」点击 AI 深度编译，或在对话中让助手更新画像。</p>
            </>
          )}
        </>
      ) : null}

      {detailId && basePath ? (
        <SourceDetailDrawer
          key={detailId}
          basePath={basePath}
          sourceId={detailId}
          part={requestedSource === detailId ? requestedPart : ''}
          parseMeta={parseMetaRef.current.get(detailId) ?? null}
          onClose={() => setDetailId('')}
        />
      ) : null}

      {uploadOpen && basePath ? (
        <UploadDrawer
          basePath={basePath}
          onClose={() => {
            setUploadOpen(false);
            void loadSources(true);
          }}
          onImported={handleImported}
          onProgress={handleProgress}
        />
      ) : null}
    </PageShell>
  );
}

/* ---------- 详情抽屉 ---------- */

function SourceDetailDrawer({
  basePath,
  sourceId,
  part,
  parseMeta,
  onClose,
}: {
  basePath: string;
  sourceId: string;
  part: string;
  parseMeta: ParseMeta | null;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const [source, setSource] = useState<(SourceItem & { extractedText: string; passage?: string }) | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorTextValue, setErrorText] = useState('');
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const payload = await apiRequest(
          `${basePath}/${encodeURIComponent(sourceId)}/detail${part ? `?part=${encodeURIComponent(part)}` : ''}`,
        );
        if (cancelled) return;
        const parsed = parseSource(pick(payload, 'source'));
        if (!parsed) throw new Error('资料详情读取失败');
        setSource({
          ...parsed,
          extractedText: asString(pick(pick(payload, 'source'), 'extractedText')),
          passage: asStringOrUndefined(pick(pick(payload, 'passage'), 'content')),
        });
        setState('ready');
      } catch (cause) {
        if (cancelled) return;
        setErrorText(errorText(cause, '资料详情加载失败'));
        setState('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [basePath, sourceId, part]);

  /** 原件下载：二进制流不走 apiRequest（JSON 封装），鉴权头同源复用。 */
  const downloadOriginal = useCallback(async () => {
    if (!source || downloading) return;
    setDownloading(true);
    try {
      await downloadSourceOriginal(basePath, source.id, source.title);
      message.success('已开始下载原件');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '原件下载失败');
    } finally {
      setDownloading(false);
    }
  }, [source, downloading, basePath, message]);

  return (
    <Drawer title="资料详情" open width={680} className="lib-drawer" onClose={onClose}>
      {state === 'loading' ? (
        <div className="context-skeleton">
          <span />
          <span />
          <span />
        </div>
      ) : null}

      {state === 'error' ? (
        <div className="page-error">
          <p>{errorTextValue}</p>
        </div>
      ) : null}

      {state === 'ready' && source ? (
        <div className="lib-detail">
          <h2 className="lib-detail-title">{source.title}</h2>
          <div className="lib-detail-tags">
            <span className="rg-tag rg-tag-soft">{zhOf(SOURCE_KIND_ZH, source.kind)}</span>
            <span className={`int-status int-status-${SOURCE_STATUS_TONE[source.status] ?? 'off'}`}>
              {zhOf(SOURCE_STATUS_ZH, source.status)}
            </span>
          </div>

          <dl className="lib-meta">
            <div>
              <dt>入库时间</dt>
              <dd>{formatFullTime(source.createdAt)}</dd>
            </div>
            <div>
              <dt>正文长度</dt>
              <dd>{source.characters > 0 ? `${source.characters.toLocaleString('zh-CN')} 字符` : '—'}</dd>
            </div>
            <div>
              <dt>文件类型</dt>
              <dd>{source.mimeType || '—'}</dd>
            </div>
            {source.version ? (
              <div>
                <dt>版本</dt>
                <dd>V{source.version}</dd>
              </div>
            ) : null}
            {parseMeta?.parser ? (
              <div>
                <dt>解析器</dt>
                <dd>{parseMeta.parser}</dd>
              </div>
            ) : null}
            {source.sha256 ? (
              <div>
                <dt>内容指纹</dt>
                <dd className="lib-meta-hash" title={source.sha256}>
                  {source.sha256.slice(0, 16)}…
                </dd>
              </div>
            ) : null}
          </dl>

          <div className="lib-detail-actions">
            {source.storageKey ? (
              <button type="button" className="rg-btn rg-btn-sm" disabled={downloading} onClick={() => void downloadOriginal()}>
                <DownloadOutlined /> {downloading ? '正在下载…' : '下载原件'}
              </button>
            ) : null}
            {source.sourceUrl && isValidUrl(source.sourceUrl) ? (
              <a className="rg-btn rg-btn-sm lib-link-btn" href={source.sourceUrl} target="_blank" rel="noreferrer noopener">
                <LinkOutlined /> 打开来源网页
              </a>
            ) : null}
          </div>

          {parseMeta && parseMeta.warnings.length > 0 ? (
            <div className="lib-warnings">
              <span className="rg-section-label">解析警告</span>
              <ul>
                {parseMeta.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <span className="rg-section-label">解析正文</span>
          {source.passage ? (
            <section aria-label="引用段落">
              <h3>引用段落</h3>
              <pre className="lib-transcript">{source.passage}</pre>
            </section>
          ) : null}
          {source.extractedText ? (
            <pre className="lib-transcript">{source.extractedText}</pre>
          ) : (
            <p className="lib-no-text">没有可展示的解析文本{source.storageKey ? '，请下载原件查看' : ''}。</p>
          )}
        </div>
      ) : null}
    </Drawer>
  );
}

/* ---------- 上传抽屉（文件 / 文本 / 官网 三模式） ---------- */

type UploadMode = 'file' | 'text' | 'url';

function UploadDrawer({
  basePath,
  onClose,
  onImported,
  onProgress,
}: {
  basePath: string;
  onClose: () => void;
  onImported: (success: UploadSuccess) => void;
  /** 批量上传中每完成一份静默刷新列表，不切换面板。 */
  onProgress: (sourceId: string, meta: ParseMeta | null) => void;
}) {
  const [mode, setMode] = useState<UploadMode>('file');
  const [success, setSuccess] = useState<UploadSuccess | null>(null);

  const imported = useCallback(
    (result: UploadSuccess) => {
      setSuccess(result);
      onImported(result);
    },
    [onImported],
  );

  return (
    <Drawer title="添加企业资料" open width={560} className="lib-drawer" onClose={onClose}>
      <Segmented
        block
        value={mode}
        onChange={(value) => {
          setMode(value as UploadMode);
          setSuccess(null);
        }}
        options={[
          { value: 'file', label: '文件上传' },
          { value: 'text', label: '文本粘贴' },
          { value: 'url', label: '官网抓取' },
        ]}
      />

      {success ? (
        <ImportSuccessPanel
          success={success}
          companyId={basePath.split('/companies/')[1]?.split('/')[0]}
          onContinue={() => setSuccess(null)}
        />
      ) : null}

      {!success && mode === 'file' ? <FileImport basePath={basePath} onImported={imported} onProgress={onProgress} /> : null}
      {!success && mode === 'text' ? <TextImport basePath={basePath} onImported={imported} /> : null}
      {!success && mode === 'url' ? <UrlImport basePath={basePath} onImported={imported} /> : null}
    </Drawer>
  );
}

/** 导入成功面板：含「回到对话生成/更新画像」的引导。 */
function ImportSuccessPanel({ success, companyId, onContinue }: { success: UploadSuccess; companyId?: string; onContinue: () => void }) {
  return (
    <div className="lib-success">
      <p className="lib-success-title">
        {success.count > 1 ? `${success.count} 份资料已入库并完成解析` : `《${success.title}》已入库并完成解析`}
      </p>
      {success.meta?.parser ? <small className="lib-success-parser">解析器：{success.meta.parser}</small> : null}
      {success.meta && success.meta.warnings.length > 0 ? (
        <ul className="lib-success-warnings">
          {success.meta.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
      {success.failed.length > 0 ? (
        <ul className="lib-success-failed">
          {success.failed.map((failure) => (
            <li key={failure}>{failure}</li>
          ))}
        </ul>
      ) : null}
      <p className="lib-success-hint">资料已可作为分析依据。回到对话，让助手「生成画像」或「更新画像」即可引用。</p>
      <div className="lib-success-actions">
        <Link to={conversationUrl(companyId)} className="rg-btn rg-btn-primary rg-btn-sm">
          回到对话生成/更新画像
        </Link>
        <button type="button" className="rg-btn rg-btn-sm" onClick={onContinue}>
          继续导入
        </button>
      </div>
    </div>
  );
}

/* ---------- 文件导入 ---------- */

function FileImport({
  basePath,
  onImported,
  onProgress,
}: {
  basePath: string;
  onImported: (success: UploadSuccess) => void;
  onProgress: (sourceId: string, meta: ParseMeta | null) => void;
}) {
  const [rows, setRows] = useState<FileRowState[]>([]);
  const [dragging, setDragging] = useState(false);
  const [preErrors, setPreErrors] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const busyRef = useRef(false);

  const uploadFiles = useCallback(
    async (files: File[]) => {
      if (!files.length || busyRef.current) return;
      // 前端预校验：类型/大小/空文件，中文错误逐条列出。
      const errors: string[] = [];
      const accepted: File[] = [];
      for (const file of files) {
        const problem = validateFile(file);
        if (problem) errors.push(`${file.name}：${problem}`);
        else accepted.push(file);
      }
      setPreErrors(errors);
      if (!accepted.length) return;

      busyRef.current = true;
      setRows(accepted.map((file) => ({ name: file.name, size: file.size, state: 'pending' as const })));
      const failures: string[] = [];
      let succeeded = 0;
      let last: { title: string; sourceId: string; meta: ParseMeta | null } | null = null;

      // 服务端一次只收一个文件，逐个顺序上传；解析在请求内同步完成。
      for (let index = 0; index < accepted.length; index += 1) {
        const file = accepted[index]!;
        setRows((previous) => previous.map((row, at) => (at === index ? { ...row, state: 'uploading' } : row)));
        try {
          const form = new FormData();
          form.append('file', file, file.name);
          const payload = await apiUpload(`${basePath}/file`, form);
          const { source, meta } = parseUploadMeta(payload);
          if (!source) throw new Error('上传响应不完整');
          succeeded += 1;
          last = { title: source.title, sourceId: source.id, meta };
          onProgress(source.id, meta);
          setRows((previous) => previous.map((row, at) => (at === index ? { ...row, state: 'done' } : row)));
        } catch (cause) {
          const text = errorText(cause, '上传失败');
          failures.push(`${file.name}：${text}`);
          setRows((previous) => previous.map((row, at) => (at === index ? { ...row, state: 'failed', error: text } : row)));
        }
      }

      busyRef.current = false;
      // 有成功 → 父级成功面板（含失败明细）；全部失败 → 留在表单，逐行错误已展示。
      if (succeeded > 0 && last) {
        onImported({ ...last, count: succeeded, failed: failures });
      }
    },
    [basePath, onImported, onProgress],
  );

  const busy = rows.some((row) => row.state === 'uploading' || row.state === 'pending') && rows.length > 0;

  return (
    <div className="lib-upload-mode">
      <div
        className={`lib-dropzone${dragging ? ' lib-dropzone-active' : ''}`}
        role="button"
        tabIndex={0}
        aria-label="选择或拖入文件"
        onClick={() => inputRef.current?.click()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click();
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void uploadFiles([...event.dataTransfer.files]);
        }}
      >
        <InboxOutlined />
        <p>拖拽文件到这里，或点击选择文件</p>
        <small>支持 PDF、Word、Excel、文本、图片与音视频，单个文件不超过 25 MB。图片与扫描件需启用图片识别。</small>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          accept={[...ALLOWED_EXTENSIONS].join(',')}
          onChange={(event) => {
            void uploadFiles([...(event.target.files ?? [])]);
            event.target.value = '';
          }}
        />
      </div>

      {preErrors.length > 0 ? (
        <ul className="lib-upload-errors">
          {preErrors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      ) : null}

      {rows.length > 0 ? (
        <ul className="lib-file-rows">
          {rows.map((row) => (
            <li key={row.name} className={`lib-file-row lib-file-${row.state}`}>
              <span className="lib-file-name" title={row.name}>
                {row.name}
              </span>
              <span className="lib-file-size">{formatSize(row.size)}</span>
              <span className="lib-file-state">
                {row.state === 'pending' ? '等待中' : null}
                {row.state === 'uploading' ? (
                  <>
                    <span className="rg-breath-dot" />
                    正在上传并解析…
                  </>
                ) : null}
                {row.state === 'done' ? '已完成' : null}
                {row.state === 'failed' ? (row.error ?? '失败') : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {busy ? <p className="lib-upload-note">大文件解析可能需要数十秒，请保持页面打开。</p> : null}
    </div>
  );
}

/* ---------- 文本导入 ---------- */

const TEXT_KIND_OPTIONS = [
  { value: 'profile', label: '企业介绍' },
  { value: 'product_catalog', label: '产品手册' },
  { value: 'price_sheet', label: '价格资料' },
  { value: 'certificate', label: '证书资质' },
  { value: 'case_study', label: '案例项目' },
  { value: 'website', label: '官网网页' },
  { value: 'other', label: '其他资料' },
];

function TextImport({ basePath, onImported }: { basePath: string; onImported: (success: UploadSuccess) => void }) {
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState('profile');
  const [sourceUrl, setSourceUrl] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const length = text.trim().length;
  const urlFilled = sourceUrl.trim().length > 0;
  const urlValid = !urlFilled || isValidUrl(sourceUrl.trim());
  const valid = title.trim().length > 0 && title.trim().length <= 200 && length >= 20 && length <= 300_000 && urlValid && !busy;

  const submit = useCallback(async () => {
    if (!valid) return;
    setBusy(true);
    setError('');
    try {
      const payload = await apiRequest(`${basePath}/text`, {
        method: 'POST',
        body: {
          kind,
          title: title.trim(),
          text: text.trim(),
          ...(urlFilled ? { sourceUrl: sourceUrl.trim() } : {}),
        },
      });
      const { source } = parseUploadMeta(payload);
      if (!source) throw new Error('保存响应不完整');
      onImported({ title: source.title, sourceId: source.id, meta: null, count: 1, failed: [] });
    } catch (cause) {
      setError(errorText(cause, '资料保存失败，请稍后重试'));
      setBusy(false);
    }
  }, [valid, basePath, kind, title, text, urlFilled, sourceUrl, onImported]);

  return (
    <div className="lib-upload-mode lib-form">
      <label className="lib-field">
        <span>资料名称</span>
        <Input
          value={title}
          maxLength={200}
          placeholder="例如：2025 年产品手册关键参数"
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <label className="lib-field">
        <span>资料分类</span>
        <Select value={kind} options={TEXT_KIND_OPTIONS} onChange={(value) => setKind(value)} />
      </label>
      <label className="lib-field">
        <span>来源网址（可选）</span>
        <Input
          value={sourceUrl}
          placeholder="https://…"
          status={urlValid ? '' : 'error'}
          onChange={(event) => setSourceUrl(event.target.value)}
        />
        {!urlValid ? <small className="lib-field-error">网址格式不正确，需以 http 或 https 开头</small> : null}
      </label>
      <label className="lib-field">
        <span>
          资料正文{' '}
          <small className={length >= 20 ? 'lib-field-count' : 'lib-field-count lib-field-count-short'}>{length} / 至少 20 字</small>
        </span>
        <Input.TextArea
          value={text}
          rows={8}
          placeholder="粘贴企业介绍、产品参数、证书信息、项目案例等文字内容…"
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      {error ? <p className="lib-form-error">{error}</p> : null}
      <button type="button" className="rg-btn rg-btn-primary" disabled={!valid} onClick={() => void submit()}>
        {busy ? '正在保存…' : '保存资料'}
      </button>
    </div>
  );
}

/* ---------- 官网 URL 导入 ---------- */

function UrlImport({ basePath, onImported }: { basePath: string; onImported: (success: UploadSuccess) => void }) {
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const urlValid = isValidUrl(url.trim());
  const valid = urlValid && !busy;

  const submit = useCallback(async () => {
    if (!valid) return;
    setBusy(true);
    setError('');
    try {
      const payload = await apiRequest(`${basePath}/url`, {
        method: 'POST',
        body: { url: url.trim(), ...(title.trim() ? { title: title.trim() } : {}) },
      });
      const { source, meta } = parseUploadMeta(payload);
      if (!source) throw new Error('导入响应不完整');
      onImported({ title: source.title, sourceId: source.id, meta, count: 1, failed: [] });
    } catch (cause) {
      // 服务端错误文案本身就是中文且具体（无法访问/正文不足/内容类型不支持等），原样展示。
      setError(errorText(cause, '网页抓取失败，请检查网址后重试'));
      setBusy(false);
    }
  }, [valid, basePath, url, title, onImported]);

  return (
    <div className="lib-upload-mode lib-form">
      <label className="lib-field">
        <span>网页地址</span>
        <Input
          value={url}
          placeholder="https://www.example.com/"
          prefix={<GlobalOutlined />}
          status={url.length > 0 && !urlValid ? 'error' : ''}
          onChange={(event) => setUrl(event.target.value)}
        />
        {url.length > 0 && !urlValid ? <small className="lib-field-error">网址格式不正确，需以 http 或 https 开头</small> : null}
      </label>
      <label className="lib-field">
        <span>资料名称（可选，默认取网页标题）</span>
        <Input value={title} maxLength={200} placeholder="例如：公司官网" onChange={(event) => setTitle(event.target.value)} />
      </label>
      <p className="lib-upload-note">系统会提取公开网页正文。网页需要登录或正文读取不完整时，可以改为粘贴文字或上传文件。</p>
      {error ? <p className="lib-form-error">{error}</p> : null}
      <button type="button" className="rg-btn rg-btn-primary" disabled={!valid} onClick={() => void submit()}>
        {busy ? (
          <>
            <span className="rg-breath-dot" />
            正在抓取并解析网页…
          </>
        ) : (
          '抓取并导入'
        )}
      </button>
    </div>
  );
}
