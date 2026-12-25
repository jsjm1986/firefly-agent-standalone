import { Workbench } from './workbench/Workbench';
/**
 * 应用装配：AntD 主题 token（沿用旧系统运行时色值）+ 路由表。
 *
 * 工作台外框和七区导航共用 workbench/bench.css，原有专业页面继续沿用组件主题。
 * `/` 为对话主界面（系统主界面）；确定性页面：/integrations、/settings、/quotation/:id 等。
 * 所有懒加载分块配备自动版本恢复（lazyWithRecovery）与路由级错误边界（RouteErrorBoundary），
 * 避免前端重新构建后旧标签页点击子页面出现白屏。
 */
import { App as AntdApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { Component, Suspense, lazy, useSyncExternalStore, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { theme } from './theme';
import { WorkspaceScope } from './WorkspaceScope';
import { ConversationPage } from './conversation/ConversationPage';

const RELOAD_GUARD_KEY = 'firefly-chunk-reload-at';

function reloadOnceForStaleChunk(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || '0');
    if (Date.now() - last < 15_000) return false;
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    reloadOnceForStaleChunk();
  });
}

function isChunkLoadError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '');
  return /dynamically imported module|Loading chunk|ChunkLoadError|Importing a module script failed|Failed to fetch/i.test(text);
}

/**
 * 路由分块加载的 pending 追踪：React Router 的 transition 导航会保留旧页面直到新分块就绪，
 * 弱网首访某路由时用户点击后数秒无反馈。这里在 lazyWithRecovery 唯一收口处计数，
 * 驱动顶栏细进度条——分块已缓存（百毫秒内就绪）时不亮条，避免快闪干扰。
 */
let pendingChunks = 0;
let navPendingVisible = false;
let navPendingTimer: ReturnType<typeof setTimeout> | null = null;
const navPendingListeners = new Set<() => void>();

function emitNavPending() {
  navPendingListeners.forEach((listener) => listener());
}

function trackChunkStart() {
  pendingChunks += 1;
  if (pendingChunks === 1 && navPendingTimer === null) {
    navPendingTimer = setTimeout(() => {
      navPendingTimer = null;
      if (pendingChunks > 0) {
        navPendingVisible = true;
        emitNavPending();
      }
    }, 250);
  }
}

function trackChunkEnd() {
  pendingChunks = Math.max(0, pendingChunks - 1);
  if (pendingChunks === 0) {
    if (navPendingTimer !== null) {
      clearTimeout(navPendingTimer);
      navPendingTimer = null;
    }
    if (navPendingVisible) {
      navPendingVisible = false;
      emitNavPending();
    }
  }
}

function subscribeNavPending(listener: () => void) {
  navPendingListeners.add(listener);
  return () => navPendingListeners.delete(listener);
}

function RoutePendingBar() {
  const visible = useSyncExternalStore(subscribeNavPending, () => navPendingVisible);
  if (!visible) return null;
  return <div className="route-pending-bar" role="progressbar" aria-label="页面加载中" />;
}

function lazyWithRecovery<T extends ComponentType<Record<string, never>>>(factory: () => Promise<{ default: T }>) {
  return lazy(async () => {
    trackChunkStart();
    try {
      return await factory();
    } catch (error) {
      if (isChunkLoadError(error) && reloadOnceForStaleChunk()) {
        return new Promise<{ default: T }>(() => undefined);
      }
      throw error;
    } finally {
      trackChunkEnd();
    }
  });
}

const Desk = lazyWithRecovery(() => import('./workbench/Desk'));
const IntegrationsPage = lazyWithRecovery(() =>
  import('./pages/IntegrationsPage').then((module) => ({ default: module.IntegrationsPage })),
);
const SettingsPage = lazyWithRecovery(() => import('./pages/SettingsPage').then((module) => ({ default: module.SettingsPage })));
const LibraryPage = lazyWithRecovery(() => import('./pages/LibraryPage').then((module) => ({ default: module.LibraryPage })));
const EmailSettingsPage = lazyWithRecovery(() =>
  import('./pages/EmailSettingsPage').then((module) => ({ default: module.EmailSettingsPage })),
);
const InboxPage = lazyWithRecovery(() => import('./pages/InboxPage').then((module) => ({ default: module.InboxPage })));
const MarketPage = lazyWithRecovery(() => import('./pages/MarketPage').then((module) => ({ default: module.MarketPage })));
const PortfolioPage = lazyWithRecovery(() => import('./pages/PortfolioPage').then((module) => ({ default: module.PortfolioPage })));
const ContentPage = lazyWithRecovery(() => import('./pages/ContentPage').then((module) => ({ default: module.ContentPage })));
const TradeAssessmentPage = lazyWithRecovery(() =>
  import('./pages/TradeAssessmentPage').then((module) => ({ default: module.TradeAssessmentPage })),
);
const GuidePage = lazyWithRecovery(() => import('./pages/GuidePage'));

class RouteErrorBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (isChunkLoadError(error)) {
      reloadOnceForStaleChunk();
    }
    console.error('[RouteErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const stale = isChunkLoadError(this.state.error);
    return (
      <div className="boot-screen">
        <div className="boot-inner">
          <span className="boot-mark">萤</span>
          <p>{stale ? '页面已发布新版本，请刷新以加载最新内容。' : '当前页面加载出现异常，已拦截避免白屏。'}</p>
          <div className="boot-actions">
            <button type="button" className="rg-btn rg-btn-primary" onClick={() => window.location.reload()}>
              立即刷新
            </button>
            <button
              type="button"
              className="rg-btn"
              onClick={() => {
                this.setState({ error: null });
                window.location.assign('/');
              }}
            >
              返回对话首页
            </button>
          </div>
        </div>
      </div>
    );
  }
}

function RoutedBoundary({ children }: { children: ReactNode }) {
  const location = useLocation();
  return <RouteErrorBoundary resetKey={location.pathname + location.search}>{children}</RouteErrorBoundary>;
}

function RouteLoading() {
  return (
    <div className="route-loading">
      <p>正在加载页面…</p>
    </div>
  );
}

function QuotationRedirect() {
  const { id } = useParams();
  const { search } = useLocation();
  return <Navigate to={'/trade' + (id ? '/' + id : '') + search} replace />;
}

function NotFoundPage() {
  const { search } = useLocation();
  const company = new URLSearchParams(search).get('company');
  const suffix = company ? '?company=' + encodeURIComponent(company) : '';
  return (
    <div className="wb-ui wb-page">
      <div className="panel p-5 space-y-3" style={{ maxWidth: 560, margin: '48px auto' }}>
        <h2 style={{ margin: 0 }}>页面不存在或已搬迁</h2>
        <p className="wb-muted" style={{ margin: 0 }}>
          你打开的链接没有对应的页面。外贸工作台已按频道收敛，可从下面入口继续：
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {[
            ['AI 外贸大脑', '/'],
            ['精准获客', '/discovery'],
            ['客户池 CRM', '/crm'],
            ['全渠道沟通', '/inbox'],
            ['报价与单证', '/trade'],
            ['企业画像', '/knowledge'],
            ['托管与通道', '/hosting'],
          ].map(([label, to]) => (
            <Link key={to} className="btn-outline" to={to + suffix}>
              {label}
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function App({ onLogout }: { onLogout: () => void }) {
  return (
    <ConfigProvider locale={zhCN} theme={theme}>
      <AntdApp>
        <BrowserRouter>
          <RoutedBoundary>
            <RoutePendingBar />
            <Suspense fallback={<RouteLoading />}>
              <WorkspaceScope>
                <Workbench onLogout={onLogout}>
                  <Routes>
                    {['discovery', 'crm', 'trade', 'knowledge', 'hosting'].map((path) => (
                      <Route key={path} path={path} element={<Desk />} />
                    ))}
                    <Route path="trade/:id" element={<Desk />} />
                    <Route index element={<ConversationPage onLogout={onLogout} />} />
                    <Route path="integrations" element={<IntegrationsPage />} />
                    {/* /email-settings 是 Zoho OAuth 回调的固定落地地址（服务端写死），必须是命名路由。 */}
                    <Route path="email-settings" element={<EmailSettingsPage />} />
                    <Route path="library" element={<LibraryPage />} />
                    {/* /inbox 统一会话：?customerId= 深链直达客户时间线。 */}
                    <Route path="inbox" element={<InboxPage />} />
                    {/* /market 市场研究载体：?report= 深链指定研究版本。 */}
                    <Route path="market" element={<MarketPage />} />
                    {/* /portfolio 客户经营看板：行点击深链回 /inbox。 */}
                    <Route path="portfolio" element={<PortfolioPage />} />
                    <Route path="content" element={<ContentPage />} />
                    <Route path="assessment" element={<TradeAssessmentPage />} />
                    <Route path="guide" element={<GuidePage />} />
                    <Route path="settings" element={<SettingsPage />} />
                    {/* /quotation 已并入 /trade 频道：构建器与版本详情统一在单证频道内打开。 */}
                    <Route path="quotation" element={<QuotationRedirect />} />
                    <Route path="quotation/:id" element={<QuotationRedirect />} />
                    {/* /login 在已认证状态下无意义，回到对话主界面。 */}
                    <Route path="login" element={<Navigate to="/" replace />} />
                    <Route path="*" element={<NotFoundPage />} />
                  </Routes>
                </Workbench>
              </WorkspaceScope>
            </Suspense>
          </RoutedBoundary>
        </BrowserRouter>
      </AntdApp>
    </ConfigProvider>
  );
}
