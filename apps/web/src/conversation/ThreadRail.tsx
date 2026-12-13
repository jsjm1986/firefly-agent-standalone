import { useWorkspace } from '../WorkspaceScope';
/**
 * 左侧工作台导航轨（墨黑微蓝 `--nav`）：
 * - 单一主对话锚点（Dot / Grok Bot 形态）：每个企业维持一条持续主对话，不再制造碎片窗口；
 * - 核心工作台入口（能力评估 / 客户与询盘 / 报价与订单）；
 * - 底部收敛折叠区：「页面协助」（按页复用 1 条，默认折叠）、「历史对话」（过滤空会话 + 业务分类筛选，默认折叠）与「已归档」。
 */
import {
  ClearOutlined,
  CommentOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DoubleLeftOutlined,
  DoubleRightOutlined,
  FileTextOutlined,
  GlobalOutlined,
  LogoutOutlined,
  MessageOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  TeamOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Thread, ThreadCategory } from '../contracts/types';
import { formatSmartTime } from '../utils/time';

const CATEGORY_LABELS: Record<ThreadCategory, string> = {
  profile: '建档',
  market: '市场',
  customer: '客户',
  autopilot: '托管',
  general: '综合',
};

const PAGE_KEY_LABELS: Record<string, string> = {
  market: '全球市场',
  portfolio: '客户总表',
  inbox: '客户与询盘',
  quotation: '报价与订单',
  library: '企业资料库',
};

function isGenericThreadTitle(title: string): boolean {
  const trimmed = title.trim();
  return !trimmed || trimmed === '新会话' || trimmed === '未命名对话' || trimmed === '新的对话';
}

function isPageAssistThread(thread: Thread): boolean {
  return thread.kind === 'page_assist' || thread.title.endsWith('· 页面协助');
}

function inferPageKey(thread: Thread): string {
  if (thread.pageKey) return thread.pageKey;
  if (thread.title.includes('市场')) return 'market';
  if (thread.title.includes('客户') || thread.title.includes('总表')) return 'portfolio';
  if (thread.title.includes('收件箱') || thread.title.includes('询盘') || thread.title.includes('往来')) return 'inbox';
  if (thread.title.includes('报价')) return 'quotation';
  if (thread.title.includes('资料')) return 'library';
  return 'page';
}

function inferCategoryFromText(text: string): ThreadCategory {
  const s = text.toLowerCase();
  if (/托管|自动发信|巡检|批示包|审批|放行|邮箱|smtp|zoho|序列/.test(s)) return 'autopilot';
  if (/报价|底价|出厂价|exw|fob|cif|pi|询盘|rfq|回复|开发信|跟进|客户|邮件/.test(s)) return 'customer';
  if (/市场|国家|出口国|买家|获客|匹配|招标|采购|海关|补查|东南亚|马来西亚|巴西|越南/.test(s)) return 'market';
  if (/评估|诊断|一企一档|资料|画像|认证|资质|产品|产能|上传|核对|确认/.test(s)) return 'profile';
  return 'general';
}

function threadCategory(thread: Thread): ThreadCategory {
  if (thread.category) return thread.category;
  return inferCategoryFromText(`${thread.title} ${thread.lastUserMessage ?? ''}`);
}

function distillSnippet(text: string): string {
  const cleaned = text
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(你好|您好|请问|麻烦|帮我|请帮我|我想|我要|请)[，,：:\s]*/u, '')
    .replace(/[？?！!。.;；，,\s]+$/u, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.length <= 16 ? cleaned : cleaned.slice(0, 16) + '…';
}

function displayHistoryTitle(thread: Thread): string {
  if (!isGenericThreadTitle(thread.title) && thread.title !== '外贸主对话') {
    return thread.title;
  }
  if (thread.lastUserMessage) {
    const snippet = distillSnippet(thread.lastUserMessage);
    if (snippet) return snippet;
  }
  const when = formatSmartTime(thread.updatedAt || thread.createdAt);
  return when ? `${when} 对话` : '历史对话';
}

function displayPageAssistTitle(thread: Thread): string {
  const key = inferPageKey(thread);
  if (PAGE_KEY_LABELS[key]) return PAGE_KEY_LABELS[key]!;
  return thread.title.replace(/\s*·\s*页面协助$/, '') || '页面协助';
}

export function ThreadRail({
  threads,
  activeThreadId,
  selectedCompanyId,
  userEmail,
  openingMain,
  cleaningEmpty,
  mobileOpen,
  onCloseMobile,
  onSelect,
  onOpenMain,
  onArchive,
  onCleanupEmpty,
  onLogout,
}: {
  threads: Thread[];
  activeThreadId: string | null;
  selectedCompanyId: string;
  userEmail: string;
  openingMain: boolean;
  cleaningEmpty: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelect: (threadId: string) => void;
  onOpenMain: (companyId?: string) => void;
  onArchive: (threadId: string) => void;
  onCleanupEmpty: () => void;
  onLogout: () => void;
}) {
  const [showPageAssist, setShowPageAssist] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<'all' | ThreadCategory>('all');
  const [showMorePages, setShowMorePages] = useState(() => {
    try {
      return localStorage.getItem('ff-rail-more-open') === '1';
    } catch {
      return false;
    }
  });
  const toggleMorePages = () => {
    setShowMorePages((value) => {
      const next = !value;
      try {
        localStorage.setItem('ff-rail-more-open', next ? '1' : '0');
      } catch {
        /* 隐私模式下静默 */
      }
      return next;
    });
  };
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem('ff-rail-collapsed') === '1';
    } catch {
      return false;
    }
  });
  const toggleCollapsed = () => {
    setCollapsed((value) => {
      try {
        localStorage.setItem('ff-rail-collapsed', value ? '0' : '1');
      } catch {
        /* 隐私模式下静默 */
      }
      window.dispatchEvent(new CustomEvent('ff-rail-collapse', { detail: { collapsed: !value } }));
      return !value;
    });
  };

  const { role, companies } = useWorkspace();
  const readOnly = ['VIEWER', 'REVIEWER'].includes(role);
  const current = threads.find((t) => t.id === activeThreadId);
  const scopedCompanyId = current?.companyId || selectedCompanyId;
  const scoped = (path: string) =>
    scopedCompanyId ? path + '?' + new URLSearchParams({ company: scopedCompanyId, ...(current ? { thread: current.id } : {}) }) : path;

  const { mainThreads, pageAssistThreads, historyThreads, emptyCount, archivedThreads } = useMemo(() => {
    const active = threads.filter((t) => t.status !== 'archived');
    const archived = threads.filter((t) => t.status === 'archived');

    // 每个企业只认一条主对话（优先 kind === 'main'，退化取最新一条非页面协助活跃线程）。
    const mainByCompany = new Map<string, Thread>();
    const nonAssistActive = active.filter((t) => !isPageAssistThread(t));
    for (const t of nonAssistActive) {
      const key = t.companyId ?? '__default__';
      const existing = mainByCompany.get(key);
      if (!existing) {
        mainByCompany.set(key, t);
      } else if (t.kind === 'main' && existing.kind !== 'main') {
        mainByCompany.set(key, t);
      }
    }
    const mainIds = new Set([...mainByCompany.values()].map((t) => t.id));
    const mains = [...mainByCompany.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

    // 页面协助：按 (companyId, pageKey) 去重，只展示每页 1 条（优先有消息，次按最新时间）。
    const assistMap = new Map<string, Thread>();
    let duplicateEmptyAssist = 0;
    const rawAssist = active.filter((t) => isPageAssistThread(t));
    rawAssist.sort((a, b) => {
      const aHas = (a.messageCount ?? 0) > 0 ? 0 : 1;
      const bHas = (b.messageCount ?? 0) > 0 ? 0 : 1;
      if (aHas !== bHas) return aHas - bHas;
      return a.updatedAt < b.updatedAt ? 1 : -1;
    });
    for (const t of rawAssist) {
      const key = `${t.companyId ?? ''}:${inferPageKey(t)}`;
      if (!assistMap.has(key)) {
        assistMap.set(key, t);
      } else if ((t.messageCount ?? 0) === 0) {
        duplicateEmptyAssist += 1;
      }
    }
    const assists = [...assistMap.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

    // 历史对话：非主对话且非页面协助的旧会话；0 发言空壳默认隐藏并计入可清理数。
    const topicOthers = nonAssistActive.filter((t) => !mainIds.has(t.id));
    const nonEmptyHistory = topicOthers.filter((t) => (t.messageCount ?? 1) > 0 || t.id === activeThreadId);
    const emptyTopics = topicOthers.filter((t) => (t.messageCount ?? 0) === 0 && t.id !== activeThreadId).length;

    return {
      mainThreads: mains,
      pageAssistThreads: assists,
      historyThreads: nonEmptyHistory,
      emptyCount: emptyTopics + duplicateEmptyAssist,
      archivedThreads: archived,
    };
  }, [threads, activeThreadId]);

  const filteredHistory = useMemo(
    () => (historyFilter === 'all' ? historyThreads : historyThreads.filter((t) => threadCategory(t) === historyFilter)),
    [historyThreads, historyFilter],
  );

  const companyNameOf = (companyId?: string) => companies.find((c) => c.id === companyId)?.name;

  const activeMainForCurrentCompany = mainThreads.find((t) => (scopedCompanyId ? t.companyId === scopedCompanyId : true)) ?? mainThreads[0];
  const isViewingMain = Boolean(activeMainForCurrentCompany && activeMainForCurrentCompany.id === activeThreadId);

  const renderArchiveBtn = (thread: Thread, label: string) =>
    thread.status !== 'archived' && !readOnly ? (
      <button
        type="button"
        className="thread-archive"
        title="归档此对话"
        aria-label={`归档对话：${label}`}
        onClick={(event) => {
          event.stopPropagation();
          onArchive(thread.id);
        }}
      >
        <DeleteOutlined />
      </button>
    ) : null;

  return (
    <>
      {mobileOpen ? <div className="rail-mask" onClick={onCloseMobile} /> : null}
      <aside
        className={`thread-rail${mobileOpen ? ' thread-rail-open' : ''}${collapsed ? ' thread-rail-collapsed' : ''}`}
        role={mobileOpen ? 'dialog' : undefined}
        aria-modal={mobileOpen || undefined}
        aria-label={mobileOpen ? '主工作台与导航' : undefined}
      >
        <div className="rail-brand">
          <span className="rail-brand-mark">萤</span>
          <div className="rail-brand-text">
            <strong>萤火 AI</strong>
            <small>B2B 外贸托管工作台</small>
          </div>
        </div>

        {/* 单一主对话锚点（Dot / Grok Bot 形态） */}
        <button
          type="button"
          className={`rail-new rail-main-anchor${isViewingMain ? ' rail-main-anchor-active' : ''}`}
          onClick={() => {
            if (activeMainForCurrentCompany) {
              onSelect(activeMainForCurrentCompany.id);
            } else {
              onOpenMain(scopedCompanyId || undefined);
            }
            onCloseMobile();
          }}
          disabled={openingMain}
          title="回到当前企业的唯一主对话"
        >
          <CommentOutlined />
          <span className="rail-main-anchor-copy">
            <strong>外贸主对话</strong>
            <small>单一持续对话 · 自动记前情</small>
          </span>
        </button>

        {/* 多企业时按企业切换各自的唯一主对话 */}
        {companies.length > 1 && mainThreads.length > 1 ? (
          <div className="rail-company-mains" aria-label="切换企业主对话">
            {mainThreads.map((thread) => {
              const name = companyNameOf(thread.companyId) ?? '未命名企业';
              return (
                <button
                  key={thread.id}
                  type="button"
                  className={`thread-item rail-company-main-btn${thread.id === activeThreadId ? ' thread-item-active' : ''}`}
                  onClick={() => {
                    onSelect(thread.id);
                    onCloseMobile();
                  }}
                >
                  <span className="thread-item-title">{name}</span>
                  <span className="thread-item-time">主对话</span>
                </button>
              );
            })}
          </div>
        ) : null}

        <nav className="rail-primary" aria-label="核心工作台">
          <Link to={scoped('/assessment')} className="rail-nav-link" title="外贸能力评估" onClick={onCloseMobile}>
            <SafetyCertificateOutlined /> 能力评估
          </Link>
          <Link to={scoped('/inbox')} className="rail-nav-link" title="客户与询盘" onClick={onCloseMobile}>
            <MessageOutlined /> 客户与询盘
          </Link>
          <Link to={scoped('/quotation')} className="rail-nav-link" title="报价与订单" onClick={onCloseMobile}>
            <FileTextOutlined /> 报价与订单
          </Link>
        </nav>

        {/* 底部收纳区：页面协助（默认折叠）+ 历史对话（默认折叠）+ 已归档 */}
        <nav className="rail-threads rail-convergence" aria-label="协助与历史记录">
          {/* 1) 页面协助（按页各复用 1 条，默认折叠） */}
          {pageAssistThreads.length > 0 ? (
            <section className="rail-fold-section">
              <button
                type="button"
                className="rail-fold-toggle"
                aria-expanded={showPageAssist}
                onClick={() => setShowPageAssist((v) => !v)}
              >
                <span>页面协助（{pageAssistThreads.length}）</span>
                <RightOutlined className={`rail-more-chevron${showPageAssist ? ' open' : ''}`} />
              </button>
              {showPageAssist ? (
                <ul className="rail-fold-list">
                  {pageAssistThreads.map((thread) => {
                    const label = displayPageAssistTitle(thread);
                    return (
                      <li key={thread.id}>
                        <button
                          type="button"
                          className={`thread-item${thread.id === activeThreadId ? ' thread-item-active' : ''}`}
                          onClick={() => {
                            onSelect(thread.id);
                            onCloseMobile();
                          }}
                        >
                          <span className="thread-item-title">
                            {companies.length > 1 && companyNameOf(thread.companyId) ? `${companyNameOf(thread.companyId)} · ` : ''}
                            {label}
                          </span>
                          <span className="thread-item-time">{formatSmartTime(thread.updatedAt)}</span>
                        </button>
                        {renderArchiveBtn(thread, label)}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </section>
          ) : null}

          {/* 2) 历史对话（仅在存在有效历史对话时展示；若有孤立空壳则提供轻量清理入口） */}
          {historyThreads.length > 0 ? (
            <section className="rail-fold-section">
              <button type="button" className="rail-fold-toggle" aria-expanded={showHistory} onClick={() => setShowHistory((v) => !v)}>
                <span>历史对话（{historyThreads.length}）</span>
                <RightOutlined className={`rail-more-chevron${showHistory ? ' open' : ''}`} />
              </button>
              {showHistory ? (
                <div className="rail-history-panel">
                  {historyThreads.length > 2 ? (
                    <div className="rail-cat-filters" role="tablist" aria-label="按业务分类筛选">
                      {(['all', 'profile', 'market', 'customer', 'autopilot'] as const).map((cat) => (
                        <button
                          key={cat}
                          type="button"
                          role="tab"
                          aria-selected={historyFilter === cat}
                          className={`rail-cat-chip${historyFilter === cat ? ' active' : ''}`}
                          onClick={() => setHistoryFilter(cat)}
                        >
                          {cat === 'all' ? '全部' : CATEGORY_LABELS[cat]}
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {filteredHistory.length > 0 ? (
                    <ul className="rail-fold-list">
                      {filteredHistory.map((thread) => {
                        const title = displayHistoryTitle(thread);
                        const cat = threadCategory(thread);
                        return (
                          <li key={thread.id}>
                            <button
                              type="button"
                              className={`thread-item${thread.id === activeThreadId ? ' thread-item-active' : ''}`}
                              onClick={() => {
                                onSelect(thread.id);
                                onCloseMobile();
                              }}
                            >
                              <span className="thread-item-title">
                                {cat !== 'general' ? <span className="thread-cat-tag">{CATEGORY_LABELS[cat]}</span> : null}
                                {title}
                              </span>
                              <span className="thread-item-time">{formatSmartTime(thread.updatedAt)}</span>
                            </button>
                            {renderArchiveBtn(thread, title)}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="rail-empty-inline">该分类下暂无历史对话</p>
                  )}

                  {emptyCount > 0 && !readOnly ? (
                    <button type="button" className="rail-cleanup-btn" disabled={cleaningEmpty} onClick={onCleanupEmpty}>
                      <ClearOutlined /> {cleaningEmpty ? '正在清理…' : `清理 ${emptyCount} 条空记录`}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </section>
          ) : emptyCount > 0 && !readOnly ? (
            <div className="rail-fold-section">
              <button type="button" className="rail-cleanup-btn" disabled={cleaningEmpty} onClick={onCleanupEmpty}>
                <ClearOutlined /> {cleaningEmpty ? '正在清理…' : `清理 ${emptyCount} 条空记录`}
              </button>
            </div>
          ) : null}

          {/* 3) 已归档 */}
          {archivedThreads.length > 0 ? (
            <section className="rail-fold-section rail-archived">
              <button
                type="button"
                className="rail-fold-toggle"
                aria-expanded={showArchived}
                onClick={() => setShowArchived((value) => !value)}
              >
                <span>已归档（{archivedThreads.length}）</span>
                <RightOutlined className={`rail-more-chevron${showArchived ? ' open' : ''}`} />
              </button>
              {showArchived ? (
                <ul className="rail-fold-list">
                  {archivedThreads.map((thread) => {
                    const title = isPageAssistThread(thread) ? displayPageAssistTitle(thread) : displayHistoryTitle(thread);
                    return (
                      <li key={thread.id}>
                        <button
                          type="button"
                          className={`thread-item${thread.id === activeThreadId ? ' thread-item-active' : ''}`}
                          onClick={() => {
                            onSelect(thread.id);
                            onCloseMobile();
                          }}
                        >
                          <span className="thread-item-title">{title}</span>
                          <span className="thread-item-time">{formatSmartTime(thread.updatedAt)}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </section>
          ) : null}
        </nav>

        <div className="rail-footer">
          <div className="rail-more-group">
            {!collapsed ? (
              <button type="button" className="rail-more-toggle" aria-expanded={showMorePages} onClick={toggleMorePages}>
                <span>资料与看板</span>
                <RightOutlined className={`rail-more-chevron${showMorePages ? ' open' : ''}`} />
              </button>
            ) : null}
            {collapsed || showMorePages ? (
              <div className="rail-more-links">
                <Link to={scoped('/library')} className="rail-nav-link" title="企业资料库" onClick={onCloseMobile}>
                  <DatabaseOutlined /> 企业资料库
                </Link>
                <Link to={scoped('/market')} className="rail-nav-link" title="全球市场与找客" onClick={onCloseMobile}>
                  <GlobalOutlined /> 全球市场报告
                </Link>
                <Link to={scoped('/portfolio')} className="rail-nav-link" title="客户总表" onClick={onCloseMobile}>
                  <TeamOutlined /> 客户总表
                </Link>
              </div>
            ) : null}
          </div>
          <Link to={scoped('/settings')} className="rail-nav-link" title="托管设置" onClick={onCloseMobile}>
            <SettingOutlined /> 托管设置
          </Link>
          <button
            type="button"
            className="rail-nav-link rail-collapse-control"
            onClick={toggleCollapsed}
            aria-label={collapsed ? '展开导航栏' : '收起导航栏'}
            title={collapsed ? '展开导航栏' : '收起导航栏'}
          >
            {collapsed ? <DoubleRightOutlined /> : <DoubleLeftOutlined />}
            <span>{collapsed ? '展开' : '收起侧栏'}</span>
          </button>
          <div className="rail-user">
            <span className="rail-user-avatar" aria-hidden>
              <UserOutlined />
            </span>
            <span className="rail-user-email" title={userEmail}>
              {userEmail || '当前成员'}
            </span>
            <button type="button" className="rail-logout" title="退出登录" aria-label="退出登录" onClick={onLogout}>
              <LogoutOutlined />
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
