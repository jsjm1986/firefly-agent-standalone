import { conversationUrl, useWorkspace } from '../WorkspaceScope';
/**
 * 内容工坊页（/content）：内容营销素材与项目的确定性载体。
 *
 * 契约（服务端 apps/server/src/routes/content-assets.ts + workspace.ts + threads.ts，真实可用）：
 * - GET  /companies/:cid/content-assets            素材列表 { items }
 * - POST /companies/:cid/content-assets/file       multipart 上传；必须携带双确认头
 *       x-content-rights-confirmed: true / x-content-public-approved: true（服务端缺头 409），
 *       素材说明经 x-content-description 头传递（latin1 字节通道，见 encodeHeaderText）。
 * - GET  /content-assets/:assetId/file             原件（inline 二进制，需 Bearer，故经 blob 下载）
 * - POST /workspace/open                           工作区聚合快照，contentProjects 随快照返回
 *   （服务端无单独的内容项目列表端点，项目列表只能取自这里）。
 * - POST /ui-actions { action:'transition-content', payload:{ projectId, action:'review'|'export' } }
 *       复核/导出走统一动作端点；响应 data.project 为更新后项目，直接回写本地状态。
 *
 * 选择受众和素材后，在原企业对话内预填生成任务。
 */
import {
  CheckCircleOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DownloadOutlined,
  FileImageOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  SendOutlined,
} from '@ant-design/icons';
import { App, Drawer, Input, Select } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError, apiRequest, getToken } from '../api/client';
import { asArray, asNumber, asString, asStringOrUndefined, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';
import { PageShell } from './PageShell';
import { SocialPublishPanel } from '../components/SocialPublishPanel';

/* ---------- 类型与解析 ---------- */

type ContentAsset = {
  id: string;
  type: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  description: string;
  createdAt: string;
  /** 防御性：素材状态（现网类型无此字段，有则渲染）。 */
  status?: string;
};

function parseAsset(raw: unknown): ContentAsset | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    type: asString(raw.type, 'DOCUMENT'),
    originalName: asString(raw.originalName, '未命名素材'),
    mimeType: asString(raw.mimeType),
    sizeBytes: asNumber(raw.sizeBytes),
    description: asString(raw.description),
    createdAt: asString(raw.createdAt),
    ...(asStringOrUndefined(raw.status) ? { status: asString(raw.status) } : {}),
  };
}

type StoryboardShot = {
  order?: number;
  visual?: string;
  onScreenText?: string;
  voiceover?: string;
  durationSeconds?: number;
};

type ContentProject = {
  id: string;
  format: string;
  platform: string;
  status: string;
  version: number;
  chineseTitle: string;
  chineseBody: string;
  localizedTitle: string;
  localizedBody: string;
  callToAction: string;
  visualBrief: string;
  audience: string;
  targetLanguage: string;
  warnings: string[];
  storyboard: StoryboardShot[];
  createdAt: string;
  updatedAt: string;
  reviewedAt?: string;
  exportedAt?: string;
};

function parseProject(raw: unknown): ContentProject | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  const storyboard: StoryboardShot[] = [];
  for (const item of asArray(raw.storyboard)) {
    if (!isRecord(item)) continue;
    storyboard.push({
      ...(typeof item.order === 'number' ? { order: item.order } : {}),
      ...(asStringOrUndefined(item.visual) ? { visual: asString(item.visual) } : {}),
      ...(asStringOrUndefined(item.onScreenText) ? { onScreenText: asString(item.onScreenText) } : {}),
      ...(asStringOrUndefined(item.voiceover) ? { voiceover: asString(item.voiceover) } : {}),
      ...(typeof item.durationSeconds === 'number' ? { durationSeconds: item.durationSeconds } : {}),
    });
  }
  return {
    id,
    format: asString(raw.format, 'ARTICLE'),
    platform: asString(raw.platform, 'LINKEDIN'),
    status: asString(raw.status, 'DRAFT'),
    version: asNumber(raw.version, 1),
    chineseTitle: asString(raw.chineseTitle, '未命名内容'),
    chineseBody: asString(raw.chineseBody),
    localizedTitle: asString(raw.localizedTitle),
    localizedBody: asString(raw.localizedBody),
    callToAction: asString(raw.callToAction),
    visualBrief: asString(raw.visualBrief),
    audience: asString(raw.audience),
    targetLanguage: asString(raw.targetLanguage),
    warnings: asArray(raw.warnings).filter((item): item is string => typeof item === 'string' && item.length > 0),
    storyboard,
    createdAt: asString(raw.createdAt),
    updatedAt: asString(raw.updatedAt),
    ...(asStringOrUndefined(raw.reviewedAt) ? { reviewedAt: asString(raw.reviewedAt) } : {}),
    ...(asStringOrUndefined(raw.exportedAt) ? { exportedAt: asString(raw.exportedAt) } : {}),
  };
}

function parseProjectList(value: unknown): ContentProject[] {
  const rows: ContentProject[] = [];
  for (const raw of asArray(value)) {
    const item = parseProject(raw);
    if (item) rows.push(item);
  }
  return rows.sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
}

/* ---------- 中文映射 ---------- */

const ASSET_TYPE_ZH: Record<string, string> = { IMAGE: '图片', VIDEO: '视频', DOCUMENT: '文档' };
const FORMAT_ZH: Record<string, string> = { ARTICLE: '文章', IMAGE: '图文', VIDEO: '视频' };
const PLATFORM_ZH: Record<string, string> = { LINKEDIN: 'LinkedIn', FACEBOOK: 'Facebook', WEBSITE: '官网', EXHIBITION: '展会' };
const STATUS_ZH: Record<string, string> = { DRAFT: '草稿', REVIEWED: '已复核', EXPORTED: '已导出', SUPERSEDED: '已被替代' };
const STATUS_TONE: Record<string, string> = { DRAFT: 'mid', REVIEWED: 'ok', EXPORTED: 'ok', SUPERSEDED: 'off' };
const LANGUAGE_ZH: Record<string, string> = { en: '英语', de: '德语', fr: '法语', es: '西班牙语', pt: '葡萄牙语', zh: '中文' };

const zhOf = (map: Record<string, string>, key: string): string => map[key] ?? key;

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  return cause instanceof Error ? cause.message : fallback;
}

const formatSize = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1024))}KB`;

/**
 * 素材说明经自定义请求头传递。fetch 头值必须是 ByteString（码点 ≤255），中文不能直接放入；
 * 服务端按 latin1 读取后尝试还原 UTF-8（recoverHeaderText），因此这里把 UTF-8 字节逐字节
 * 映射为 latin1 码点字符——线上字节流即原始 UTF-8，服务端可无损还原中文。
 */
function encodeHeaderText(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
}

/* ---------- 上传预校验（对齐服务端 MIME 白名单与 25MB 上限） ---------- */

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.mp4', '.webm', '.pdf', '.txt']);

function validateAssetFile(file: File): string | null {
  const index = file.name.lastIndexOf('.');
  const extension = index >= 0 ? file.name.slice(index).toLowerCase() : '';
  if (!ALLOWED_EXTENSIONS.has(extension)) return `不支持 ${extension || '无扩展名'} 文件；素材仅支持 JPG、PNG、WebP、MP4、WebM、PDF 或 TXT`;
  if (file.size > MAX_FILE_BYTES) return `文件超过 25MB（当前 ${(file.size / 1024 / 1024).toFixed(1)}MB），请压缩后再上传`;
  if (file.size === 0) return '文件内容为空，无法上传';
  return null;
}

/* ---------- 页面 ---------- */

export function ContentPage() {
  const { role } = useWorkspace();
  const canWrite = !['VIEWER', 'REVIEWER'].includes(role);
  const { message } = App.useApp();
  const [companyId, setCompanyId] = useState('');
  const [publishPrefill, setPublishPrefill] = useState<{ body: string; contentProjectId: string } | null>(null);
  const [companyName, setCompanyName] = useState('');
  const [boot, setBoot] = useState<'loading' | 'ready' | 'error'>('loading');
  const [bootError, setBootError] = useState('');

  const [projects, setProjects] = useState<ContentProject[]>([]);
  const [assets, setAssets] = useState<ContentAsset[]>([]);
  const [assetsState, setAssetsState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [assetsError, setAssetsError] = useState('');

  const [detailId, setDetailId] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);

  /* ---------- 工作区引导：公司 id + 内容项目（同源快照） ---------- */
  const loadWorkspace = useCallback(async (silent = false) => {
    if (!silent) setBoot('loading');
    try {
      const workspace = await apiRequest('/workspace/open', {
        method: 'POST',
        body: { companyId: new URLSearchParams(window.location.search).get('company') ?? undefined },
      });
      const company = pick(workspace, 'company');
      const id = asString(pick(company, 'id'));
      if (!id) throw new Error('尚未建立企业工作区，请先回到对话，让助手帮你完善企业资料');
      setCompanyId(id);
      setCompanyName(asString(pick(company, 'displayName')) || asString(pick(company, 'legalName')));
      setProjects(parseProjectList(pick(workspace, 'contentProjects')));
      setBoot('ready');
      return id;
    } catch (cause) {
      if (!silent) {
        setBootError(errorText(cause, '工作区加载失败'));
        setBoot('error');
      }
      return '';
    }
  }, []);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  /* ---------- 素材列表 ---------- */
  const loadAssets = useCallback(
    async (silent = false) => {
      if (!companyId) return;
      if (!silent) setAssetsState('loading');
      try {
        const payload = await apiRequest(`/companies/${encodeURIComponent(companyId)}/content-assets`);
        const rows: ContentAsset[] = [];
        for (const raw of asArray(pick(payload, 'items'))) {
          const item = parseAsset(raw);
          if (item) rows.push(item);
        }
        rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        setAssets(rows);
        setAssetsState('ready');
        setAssetsError('');
      } catch (cause) {
        setAssetsError(errorText(cause, '素材列表加载失败'));
        setAssetsState('error');
      }
    },
    [companyId],
  );

  useEffect(() => {
    if (boot === 'ready') void loadAssets();
  }, [boot, loadAssets]);

  const refreshAll = useCallback(async () => {
    const id = await loadWorkspace(true);
    if (!id) {
      message.error('刷新失败，请检查网络后重试');
      return;
    }
    await loadAssets(true);
    message.success('已刷新');
  }, [loadWorkspace, loadAssets, message]);

  /** 复核/导出后的项目回写：ui-actions 响应 data.project 即最新形状。 */
  const handleProjectTransition = useCallback((updated: unknown) => {
    const project = parseProject(updated);
    if (!project) return;
    setProjects((previous) => previous.map((item) => (item.id === project.id ? project : item)));
  }, []);

  const detailProject = projects.find((item) => item.id === detailId) ?? null;

  return (
    <PageShell
      title="内容工坊"
      subtitle="先选允许公开的素材，说明想吸引哪些客户。检查中外文草稿和依据，复核后再导出。"
      actions={
        <div className="lib-actions">
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void refreshAll()} disabled={boot !== 'ready'}>
            <ReloadOutlined /> 刷新
          </button>
          <button
            type="button"
            className="rg-btn rg-btn-primary rg-btn-sm"
            onClick={() => setUploadOpen(true)}
            disabled={!canWrite || boot !== 'ready'}
          >
            <PlusOutlined /> 上传素材
          </button>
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
          <small>内容工坊依附于企业工作区。</small>
          <Link to={conversationUrl()} className="rg-btn rg-btn-sm">
            返回对话
          </Link>
        </div>
      ) : null}

      {boot === 'ready' ? (
        <>
          {canWrite ? (
            <GenerateEntry companyId={companyId} assets={assets} />
          ) : (
            <p>你可以查看内容{role === 'REVIEWER' && '和复核草稿'}。请联系运营或管理员上传素材、生成或导出内容。</p>
          )}

          <section className="ct-section">
            <header className="ct-section-head">
              <h2>内容项目</h2>
              <span className="ct-section-note">
                {companyName ? `${companyName} · ` : ''}共 {projects.length} 个项目；复核通过后标记导出，请勿重复发布
              </span>
            </header>
            {projects.length === 0 ? (
              <div className="lib-empty">
                <FileImageOutlined />
                <p>还没有内容项目。{canWrite ? '在上方填写目标受众并选择素材，再到对话中确认。' : '团队生成的内容会显示在这里。'}</p>
              </div>
            ) : (
              <ul className="ct-project-list">
                {projects.map((project) => (
                  <li key={project.id}>
                    <button type="button" className="ct-project-row" onClick={() => setDetailId(project.id)}>
                      <span className="ct-project-main">
                        <strong>{project.chineseTitle}</strong>
                        <small>{formatFullTime(project.updatedAt || project.createdAt)} 更新</small>
                      </span>
                      <span className="ct-project-tags">
                        <span className="rg-tag rg-tag-soft">{zhOf(FORMAT_ZH, project.format)}</span>
                        <span className="rg-tag rg-tag-soft">{zhOf(PLATFORM_ZH, project.platform)}</span>
                        {project.version > 1 ? <em className="ct-version">v{project.version}</em> : null}
                      </span>
                      <span className={`int-status int-status-${STATUS_TONE[project.status] ?? 'off'}`}>
                        {zhOf(STATUS_ZH, project.status)}
                      </span>
                      <span className="lib-row-go">详情</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="ct-section">
            <header className="ct-section-head">
              <h2>素材库</h2>
              <span className="ct-section-note">共 {assets.length} 份素材；生成内容时可勾选引用</span>
            </header>
            {assetsState === 'loading' ? (
              <div className="context-skeleton page-skeleton">
                <span />
                <span />
              </div>
            ) : null}
            {assetsState === 'error' ? (
              <div className="page-error">
                <DatabaseOutlined />
                <p>{assetsError}</p>
                <button type="button" className="rg-btn rg-btn-sm" onClick={() => void loadAssets()}>
                  重试
                </button>
              </div>
            ) : null}
            {assetsState === 'ready' && assets.length === 0 ? (
              <div className="lib-empty">
                <FileImageOutlined />
                <p>还没有素材。可添加已获授权的工厂实拍、产品图或证书文件。</p>
                <button type="button" className="rg-btn rg-btn-primary rg-btn-sm" onClick={() => setUploadOpen(true)}>
                  <PlusOutlined /> 上传第一份素材
                </button>
              </div>
            ) : null}
            {assetsState === 'ready' && assets.length > 0 ? (
              <ul className="ct-asset-list">
                {assets.map((asset) => (
                  <AssetRow key={asset.id} asset={asset} />
                ))}
              </ul>
            ) : null}
          </section>

          {companyId ? <SocialPublishPanel companyId={companyId} prefill={publishPrefill} /> : null}
        </>
      ) : null}

      {detailProject ? (
        <ProjectDetailDrawer
          project={detailProject}
          onClose={() => setDetailId('')}
          onTransition={handleProjectTransition}
          onSchedulePublish={(body, contentProjectId) => {
            setPublishPrefill({ body, contentProjectId });
            setDetailId('');
            message.success('已带入发布拟稿区——审核通过后方可排期');
          }}
        />
      ) : null}

      {uploadOpen && companyId ? (
        <AssetUploadDrawer
          companyId={companyId}
          onClose={() => {
            setUploadOpen(false);
            void loadAssets(true);
          }}
          onUploaded={() => void loadAssets(true)}
        />
      ) : null}
    </PageShell>
  );
}

/* ---------- 素材行 ---------- */

function AssetRow({ asset }: { asset: ContentAsset }) {
  const { message } = App.useApp();
  const [downloading, setDownloading] = useState(false);

  /** 原件下载：二进制流不走 apiRequest（JSON 封装），鉴权头同源复用（对齐资料库页）。 */
  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const token = getToken();
      const response = await fetch(`/api/v1/content-assets/${encodeURIComponent(asset.id)}/file`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) throw new Error('素材暂时无法读取，请稍后重试');
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = asset.originalName;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      message.success('已开始下载素材');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '素材下载失败');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <li className="ct-asset-row">
      <span className="rg-tag rg-tag-soft">{zhOf(ASSET_TYPE_ZH, asset.type)}</span>
      <span className="ct-asset-main">
        <strong>{asset.originalName}</strong>
        {asset.description ? <small>{asset.description}</small> : null}
      </span>
      <span className="ct-asset-meta">
        {asset.status ? <em>{asset.status}</em> : null}
        <em>{formatSize(asset.sizeBytes)}</em>
        <em>{formatFullTime(asset.createdAt)}</em>
      </span>
      <button type="button" className="rg-btn rg-btn-sm ct-asset-download" disabled={downloading} onClick={() => void download()}>
        <DownloadOutlined /> {downloading ? '下载中…' : '下载'}
      </button>
    </li>
  );
}

/* ---------- 项目详情抽屉 ---------- */

function ProjectDetailDrawer({
  project,
  onClose,
  onTransition,
  onSchedulePublish,
}: {
  project: ContentProject;
  onClose: () => void;
  onTransition: (updated: unknown) => void;
  onSchedulePublish?: (body: string, contentProjectId: string) => void;
}) {
  const { message } = App.useApp();
  const [busy, setBusy] = useState<'review' | 'export' | null>(null);

  const { role } = useWorkspace();
  const canReview = role !== 'VIEWER' && project.status === 'DRAFT';
  const canExport = !['VIEWER', 'REVIEWER'].includes(role) && project.status === 'REVIEWED';

  const fire = async (action: 'review' | 'export') => {
    if (busy) return;
    setBusy(action);
    try {
      const response = await apiRequest('/ui-actions', {
        method: 'POST',
        body: { action: 'transition-content', payload: { projectId: project.id, action } },
      });
      const updated = pick(pick(response, 'data'), 'project');
      if (updated) onTransition(updated);
      message.success(asString(pick(response, 'message')) || (action === 'review' ? '内容已复核通过' : '内容已标记导出'));
    } catch (cause) {
      message.error(errorText(cause, '操作失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Drawer title="内容项目详情" open width={680} className="lib-drawer" onClose={onClose}>
      <div className="lib-detail">
        <h2 className="lib-detail-title">{project.chineseTitle}</h2>
        <div className="lib-detail-tags">
          <span className="rg-tag rg-tag-soft">{zhOf(FORMAT_ZH, project.format)}</span>
          <span className="rg-tag rg-tag-soft">{zhOf(PLATFORM_ZH, project.platform)}</span>
          {project.targetLanguage ? (
            <span className="rg-tag rg-tag-soft">{LANGUAGE_ZH[project.targetLanguage] ?? project.targetLanguage}</span>
          ) : null}
          {project.version > 1 ? <em className="ct-version">v{project.version}</em> : null}
          <span className={`int-status int-status-${STATUS_TONE[project.status] ?? 'off'}`}>{zhOf(STATUS_ZH, project.status)}</span>
        </div>
        {project.localizedTitle && project.localizedTitle !== project.chineseTitle ? (
          <p className="ct-alt-title">{project.localizedTitle}</p>
        ) : null}

        <dl className="lib-meta">
          <div>
            <dt>创建时间</dt>
            <dd>{formatFullTime(project.createdAt)}</dd>
          </div>
          <div>
            <dt>最近更新</dt>
            <dd>{formatFullTime(project.updatedAt)}</dd>
          </div>
          {project.reviewedAt ? (
            <div>
              <dt>复核时间</dt>
              <dd>{formatFullTime(project.reviewedAt)}</dd>
            </div>
          ) : null}
          {project.exportedAt ? (
            <div>
              <dt>导出时间</dt>
              <dd>{formatFullTime(project.exportedAt)}</dd>
            </div>
          ) : null}
          {project.audience ? (
            <div>
              <dt>目标受众</dt>
              <dd>{project.audience}</dd>
            </div>
          ) : null}
        </dl>

        <div className="lib-detail-actions">
          {canReview ? (
            <button type="button" className="rg-btn rg-btn-primary rg-btn-sm" disabled={busy !== null} onClick={() => void fire('review')}>
              <CheckCircleOutlined /> {busy === 'review' ? '提交中…' : '复核通过'}
            </button>
          ) : null}
          {canExport ? (
            <button type="button" className="rg-btn rg-btn-primary rg-btn-sm" disabled={busy !== null} onClick={() => void fire('export')}>
              <SendOutlined /> {busy === 'export' ? '提交中…' : '标记已导出'}
            </button>
          ) : null}
          {project.status === 'EXPORTED' ? (
            <small className="ct-done-note">已导出：请勿重复发布；如需修改请回对话让助手出新版本。</small>
          ) : null}
          {['REVIEWED', 'EXPORTED'].includes(project.status) && ['FACEBOOK', 'LINKEDIN'].includes(project.platform) && onSchedulePublish ? (
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              onClick={() => onSchedulePublish(project.localizedBody || project.chineseBody, project.id)}
              title="将本地化正文带入社媒发布链拟稿区——发前必审、可排期可重试"
            >
              <SendOutlined /> 排期发布到{project.platform === 'FACEBOOK' ? ' Facebook' : ' LinkedIn'}
            </button>
          ) : null}
          {project.status === 'SUPERSEDED' ? <small className="ct-done-note">已被新版本替代，仅供存档查看。</small> : null}
        </div>

        {project.warnings.length > 0 ? (
          <div className="lib-warnings">
            <span className="rg-section-label">复核警告</span>
            <ul>
              {project.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {project.chineseBody ? (
          <section className="ct-body-block">
            <span className="rg-section-label">中文正文</span>
            <pre className="lib-transcript ct-body-text">{project.chineseBody}</pre>
          </section>
        ) : null}
        {project.localizedBody && project.localizedBody !== project.chineseBody ? (
          <section className="ct-body-block">
            <span className="rg-section-label">本地化正文</span>
            <pre className="lib-transcript ct-body-text">{project.localizedBody}</pre>
          </section>
        ) : null}
        {project.callToAction ? (
          <p className="ct-cta">
            <span className="rg-section-label">行动号召</span>
            {project.callToAction}
          </p>
        ) : null}
        {project.visualBrief ? (
          <p className="ct-cta">
            <span className="rg-section-label">视觉简报</span>
            {project.visualBrief}
          </p>
        ) : null}
        {project.storyboard.length > 0 ? (
          <section className="ct-body-block">
            <span className="rg-section-label">分镜脚本（{project.storyboard.length}）</span>
            <ol className="ct-storyboard">
              {project.storyboard.map((shot, index) => (
                <li key={index}>
                  <strong>分镜 {shot.order ?? index + 1}</strong>
                  <span>
                    {[
                      shot.visual,
                      shot.onScreenText ? `屏幕：${shot.onScreenText}` : '',
                      shot.voiceover ? `旁白：${shot.voiceover}` : '',
                      shot.durationSeconds ? `${shot.durationSeconds}s` : '',
                    ]
                      .filter(Boolean)
                      .join('；')}
                  </span>
                </li>
              ))}
            </ol>
          </section>
        ) : null}
      </div>
    </Drawer>
  );
}

/* ---------- 素材上传抽屉（双确认） ---------- */

function AssetUploadDrawer({ companyId, onClose, onUploaded }: { companyId: string; onClose: () => void; onUploaded: () => void }) {
  const { message } = App.useApp();
  const [file, setFile] = useState<File | null>(null);
  const [preError, setPreError] = useState('');
  const [description, setDescription] = useState('');
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [publicApproved, setPublicApproved] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [done, setDone] = useState<ContentAsset | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const pickFile = (candidate: File | null) => {
    setDone(null);
    if (!candidate) {
      setFile(null);
      setPreError('');
      return;
    }
    const problem = validateAssetFile(candidate);
    if (problem) {
      setFile(null);
      setPreError(problem);
      return;
    }
    setPreError('');
    setFile(candidate);
  };

  const ready = Boolean(file) && rightsConfirmed && publicApproved && !uploading;

  /** 上传：apiUpload 不支持自定义头，这里直连 fetch（同一错误协议 + 双确认头）。 */
  const upload = async () => {
    if (!file || !ready) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      const headers: Record<string, string> = {
        accept: 'application/json',
        'x-content-rights-confirmed': 'true',
        'x-content-public-approved': 'true',
      };
      const token = getToken();
      if (token) headers.authorization = `Bearer ${token}`;
      const trimmed = description.trim();
      if (trimmed) headers['x-content-description'] = encodeHeaderText(trimmed.slice(0, 500));
      const response = await fetch(`/api/v1/companies/${encodeURIComponent(companyId)}/content-assets/file`, {
        method: 'POST',
        headers,
        body: form,
      });
      const text = await response.text();
      let payload: unknown;
      try {
        payload = text ? JSON.parse(text) : undefined;
      } catch {
        payload = undefined;
      }
      if (response.status === 401) throw new ApiError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
      if (!response.ok) {
        const envelope = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
        throw new ApiError(
          response.status,
          typeof envelope?.code === 'string' ? envelope.code : 'UPLOAD_FAILED',
          typeof envelope?.message === 'string' && envelope.message ? envelope.message : `上传失败（${response.status}），请稍后重试`,
        );
      }
      const asset = parseAsset(pick(payload, 'asset'));
      message.success(`「${file.name}」已入库`);
      onUploaded();
      if (asset) setDone(asset);
      setFile(null);
      setDescription('');
      setRightsConfirmed(false);
      setPublicApproved(false);
      if (inputRef.current) inputRef.current.value = '';
    } catch (cause) {
      message.error(errorText(cause, '素材上传失败，请稍后重试'));
    } finally {
      setUploading(false);
    }
  };

  return (
    <Drawer title="上传内容素材" open width={560} className="lib-drawer" onClose={onClose}>
      {done ? (
        <div className="lib-success">
          <p className="lib-success-title">「{done.originalName}」已入库</p>
          <p className="lib-success-hint">素材已保存，生成内容时可以选择引用。</p>
          <div className="lib-success-actions">
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setDone(null)}>
              继续上传
            </button>
            <button type="button" className="rg-btn rg-btn-primary rg-btn-sm" onClick={onClose}>
              完成
            </button>
          </div>
        </div>
      ) : (
        <div className="ct-upload">
          <button type="button" className="lib-dropzone ct-dropzone" onClick={() => inputRef.current?.click()} disabled={uploading}>
            <FileImageOutlined />
            <p>{file ? file.name : '点击选择素材文件'}</p>
            <small>{file ? `${formatSize(file.size)} · 可重新选择` : '支持 JPG、PNG、WebP、MP4、WebM、PDF、TXT，单个不超过 25MB'}</small>
          </button>
          <input
            ref={inputRef}
            type="file"
            hidden
            accept=".jpg,.jpeg,.png,.webp,.mp4,.webm,.pdf,.txt"
            onChange={(event) => {
              pickFile(event.target.files?.[0] ?? null);
              event.target.value = '';
            }}
          />
          {preError ? <p className="lib-form-error">{preError}</p> : null}

          <label className="ct-field">
            <span>素材说明（可选，供 AI 生成时引用）</span>
            <Input
              value={description}
              maxLength={200}
              placeholder="如：U120BP 生产线实拍，2024 年 10 月"
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>

          <div className="ct-confirm">
            <label className="ct-confirm-row">
              <input type="checkbox" checked={rightsConfirmed} onChange={(event) => setRightsConfirmed(event.target.checked)} />
              <span>我确认拥有该素材的版权，或已获得合法使用授权。</span>
            </label>
            <label className="ct-confirm-row">
              <input type="checkbox" checked={publicApproved} onChange={(event) => setPublicApproved(event.target.checked)} />
              <span>我确认该素材可用于对外公开的营销内容，不涉及商业秘密或客户隐私。</span>
            </label>
            <small className="ct-confirm-note">两项都确认后才可上传。授权范围不明确时，请先向素材提供方核实。</small>
          </div>

          <button type="button" className="rg-btn rg-btn-primary" disabled={!ready} onClick={() => void upload()}>
            {uploading ? '正在上传素材…' : '确认上传'}
          </button>
        </div>
      )}
    </Drawer>
  );
}

/* ---------- 生成入口（携带素材和受众进入本企业对话） ---------- */

function GenerateEntry({ assets, companyId }: { assets: ContentAsset[]; companyId: string }) {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const [format, setFormat] = useState('ARTICLE');
  const [platform, setPlatform] = useState('LINKEDIN');
  const [language, setLanguage] = useState('en');
  const [audience, setAudience] = useState('');
  const [checkedAssets, setCheckedAssets] = useState<Set<string>>(new Set());
  const [instruction, setInstruction] = useState('');

  const usableAssets = useMemo(() => assets.slice(0, 12), [assets]);

  const build = () => {
    const parts = [
      `形式为${zhOf(FORMAT_ZH, format)}，发布平台为${zhOf(PLATFORM_ZH, platform)}，目标语言${LANGUAGE_ZH[language] ?? language}`,
    ];
    if (audience.trim()) parts.push(`目标受众：${audience.trim()}`);
    const chosen = usableAssets.filter((asset) => checkedAssets.has(asset.id));
    if (chosen.length > 0) parts.push(`请引用素材库中的${chosen.map((asset) => `《${asset.originalName}》`).join('')}`);
    return `帮我生成内容营销素材：${parts.join('；')}。生成后请给出中文正文与本地化正文，并列出需要我复核的要点。`;
  };

  const copyText = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  const generate = () => {
    if (audience.trim().length < 2) return message.warning('请说明目标受众，例如巴西电网采购人员');
    if (!checkedAssets.size) return message.warning('请先上传或选择至少一份已获公开授权的素材');
    const selected = usableAssets.filter((a) => checkedAssets.has(a.id));
    if (selected.length !== checkedAssets.size) return message.warning('素材列表发生变化，请重新选择。');
    if (format === 'IMAGE' && !selected.some((a) => a.type === 'IMAGE')) return message.warning('图片内容至少需要一张图片素材');
    if (format === 'VIDEO' && !selected.some((a) => ['IMAGE', 'VIDEO'].includes(a.type)))
      return message.warning('视频内容至少需要一份图片或视频素材');
    const text = build() + ' 使用素材编号 ' + [...checkedAssets].join('、') + '。';
    setInstruction(text);
    navigate(conversationUrl(companyId), { state: { prefill: text } });
  };

  return (
    <section className="ct-section ct-generate">
      <header className="ct-section-head">
        <h2>生成新内容</h2>
        <span className="ct-section-note">选好受众和素材后，可在对话中检查要求再发送。</span>
      </header>
      <div className="ct-form">
        <label className="ct-field">
          <span>内容形式</span>
          <Select
            aria-label="内容形式"
            value={format}
            onChange={setFormat}
            options={[
              { value: 'ARTICLE', label: '文章' },
              { value: 'IMAGE', label: '图文' },
              { value: 'VIDEO', label: '视频脚本' },
            ]}
          />
        </label>
        <label className="ct-field">
          <span>发布平台</span>
          <Select
            aria-label="发布平台"
            value={platform}
            onChange={setPlatform}
            options={[
              { value: 'LINKEDIN', label: 'LinkedIn' },
              { value: 'FACEBOOK', label: 'Facebook' },
              { value: 'WEBSITE', label: '官网' },
              { value: 'EXHIBITION', label: '展会物料' },
            ]}
          />
        </label>
        <label className="ct-field">
          <span>目标语言</span>
          <Select
            aria-label="目标语言"
            value={language}
            onChange={setLanguage}
            options={Object.entries(LANGUAGE_ZH).map(([value, label]) => ({ value, label }))}
          />
        </label>
        <label className="ct-field ct-field-wide">
          <span>目标受众（必填）</span>
          <Input
            value={audience}
            maxLength={80}
            placeholder="如：德国电网采购决策人"
            onChange={(event) => setAudience(event.target.value)}
          />
        </label>
      </div>
      {usableAssets.length > 0 ? (
        <div className="ct-asset-pick">
          <span className="ct-field-label">引用素材（至少一份）</span>
          <ul>
            {usableAssets.map((asset) => (
              <li key={asset.id}>
                <label className="ct-asset-check">
                  <input
                    type="checkbox"
                    checked={checkedAssets.has(asset.id)}
                    onChange={(event) =>
                      setCheckedAssets((previous) => {
                        const next = new Set(previous);
                        if (event.target.checked) next.add(asset.id);
                        else next.delete(asset.id);
                        return next;
                      })
                    }
                  />
                  <span className="rg-tag rg-tag-soft">{zhOf(ASSET_TYPE_ZH, asset.type)}</span>
                  <span className="ct-asset-check-name">{asset.originalName}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="ct-no-asset">请先上传可公开使用的素材，至少选择一份。</p>
      )}
      <div className="ct-generate-actions">
        <button type="button" className="rg-btn rg-btn-primary" onClick={() => void generate()}>
          <CopyOutlined /> 带到对话中确认
        </button>
      </div>
      {instruction ? (
        <div className="ct-instruction">
          <pre>{instruction}</pre>
          <div className="ct-instruction-actions">
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              onClick={() => {
                void copyText(instruction).then((ok) => {
                  if (ok) message.success('已复制');
                  else message.warning('复制失败，请手动选择文本复制');
                });
              }}
            >
              <CopyOutlined /> 复制
            </button>
            <button
              type="button"
              className="rg-btn rg-btn-primary rg-btn-sm"
              onClick={() => {
                navigate(conversationUrl(companyId), { state: { prefill: instruction } });
              }}
            >
              在对话中确认 <RightOutlined />
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
