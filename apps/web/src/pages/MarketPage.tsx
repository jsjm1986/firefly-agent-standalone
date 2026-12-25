import { apiRequest } from '../api/client';
import { conversationUrl, useWorkspace } from '../WorkspaceScope';
/**
 * 市场页（/market）：全球市场研究的确定性载体。
 *
 * - 版本切换器：研究版本列表 + 当前版本标识 + 画像基准提示（与当前画像不一致时警示）；
 * - 国别数据表：评分/进口规模/增速/中国占比排序，点击国别展开详情卡
 *   （评估依据/需求信号/准入要求/已收录买家/采购时间、岗位与联系入口/证据）；
 * - 并列比较：勾选 ≤3 国弹出对比矩阵；
 * - 导出：GET …/market-analyses/:id/export（端点未就绪时客户端生成等价 HTML 降级）。
 *
 * 数据双路径（api/market.ts）：专用端点优先，workspace/open 内嵌分析兜底；
 * 证据在兜底态如实标注「读取接口尚未就绪」。无数据时引导去对话发起市场研究。
 */
import { ColumnWidthOutlined, DownloadOutlined, GlobalOutlined, ReloadOutlined } from '@ant-design/icons';
import { App, Modal, Select } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  exportMarketReport,
  loadMarketBase,
  loadMarketReport,
  rowsInScope,
  type MarketBase,
  type MarketCountryRow,
  type MarketReport,
} from '../api/market';
import { resetEndpointProbe } from '../api/endpoint-probe';
import { geoPlace, scopeNameZh } from '../utils/geography';
import { formatFullTime } from '../utils/time';
import { PageShell } from './PageShell';
import { AssessmentLinkageNote } from '../components/AssessmentLinkageNote';
import { GlobalMarketPortfolioBar } from '../components/GlobalMarketPortfolioBar';
import { GlobalProspectExplorer } from '../components/GlobalProspectExplorer';
import { MarketAiPlaybookPanel } from './MarketAiPlaybookPanel';
import type { GlobalMarketPortfolio } from '@firefly/shared';

type SortKey = 'score' | 'amount' | 'change' | 'chinaShare' | 'buyers';

const SORT_OPTIONS: Array<{ value: SortKey; label: string }> = [
  { value: 'score', label: '按推荐评分排序' },
  { value: 'amount', label: '按进口规模排序' },
  { value: 'change', label: '按同比增幅排序' },
  { value: 'chinaShare', label: '按中国来源占比排序' },
  { value: 'buyers', label: '按已收录买家排序' },
];

const usd = (value: number | null): string =>
  value !== null ? new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value) : '—';
const percent = (value: number | null, signed = false): string =>
  value !== null ? `${signed && value > 0 ? '+' : ''}${value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%` : '—';

/** 研究模式中文（对齐旧系统 modeName）。 */
function modelModeZh(mode: string): string {
  switch (mode) {
    case 'curated-demo':
      return '安玻案例';
    case 'simulated':
      return '模拟研究';
    case 'archived-public':
      return '公开资料快照';
    case 'public-procurement':
      return '公开采购';
    case 'official-statistics':
      return '海关贸易统计';
    case 'live':
      return '联网研究';
    default:
      return mode || '市场研究';
  }
}

function safeHttpLink(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/* ---------- 国别详情卡 ---------- */

function CountryDetail({ row, report }: { row: MarketCountryRow; report: MarketReport }) {
  return (
    <div className="mk-detail">
      <div className="mk-detail-grid">
        <div className="mk-detail-main">
          {row.amount !== null || row.change !== null || row.chinaShare !== null ? (
            <div className="mk-detail-numbers">
              <div>
                <small>进口额（美元）</small>
                <strong>{usd(row.amount)}</strong>
              </div>
              <div>
                <small>进口额同比</small>
                <strong className={row.change !== null && row.change > 0 ? 'mk-gain' : ''}>{percent(row.change, true)}</strong>
              </div>
              <div>
                <small>中国来源占比</small>
                <strong>{percent(row.chinaShare)}</strong>
              </div>
            </div>
          ) : null}
          {row.rationale ? <p className="mk-detail-rationale">{row.rationale}</p> : null}
          {row.demandSignals.length ? (
            <section className="mk-detail-section">
              <h4>需求信号</h4>
              <ul>
                {row.demandSignals.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}
          {row.entryRequirements.length ? (
            <section className="mk-detail-section">
              <h4>准入要求</h4>
              <ul>
                {row.entryRequirements.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}
          {row.buyerReferences.length ? (
            <section className="mk-detail-section">
              <h4>已收录买家 · {row.buyerReferences.length}</h4>
              <ul className="mk-buyer-list">
                {row.buyerReferences.map((buyer, index) => (
                  <li key={`${buyer.name}-${index}`}>
                    <strong>{buyer.name}</strong>
                    {buyer.type ? <small>{buyer.type}</small> : null}
                    {buyer.requirement ? <p>{buyer.requirement}</p> : null}
                    {safeHttpLink(buyer.url) ? (
                      <a href={safeHttpLink(buyer.url)} target="_blank" rel="noreferrer noopener">
                        核对来源
                      </a>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {row.procurementRoutes.length ? (
            <section className="mk-detail-section">
              <h4>采购时间、岗位与联系入口</h4>
              <ul className="mk-buyer-list">
                {row.procurementRoutes.map((route, index) => (
                  <li key={`${route.name}-${index}`}>
                    <strong>{route.name}</strong>
                    {route.step.length > 240 ? (
                      <details>
                        <summary>展开原文</summary>
                        <p>{route.step}</p>
                      </details>
                    ) : route.step ? (
                      <p>{route.step}</p>
                    ) : null}
                    {safeHttpLink(route.url) ? (
                      <a href={safeHttpLink(route.url)} target="_blank" rel="noreferrer noopener">
                        查看原文
                      </a>
                    ) : null}
                    {route.checked ? <small>核对于 {route.checked}</small> : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {row.risks.length ? (
            <section className="mk-detail-section">
              <h4>风险提示</h4>
              <ul className="mk-risk-list">
                {row.risks.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
        <aside className="mk-detail-side">
          {report.segments.length ? (
            <section className="mk-detail-section">
              <h4>买方细分</h4>
              <ul className="mk-segment-list">
                {report.segments.map((segment) => (
                  <li key={segment.segment}>
                    <strong>{segment.segment}</strong>
                    {segment.roles.length ? <small>角色：{segment.roles.join('、')}</small> : null}
                    {segment.buyingScenarios.length ? <small>场景：{segment.buyingScenarios.join('、')}</small> : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <section className="mk-detail-section">
            <h4>证据与数据来源</h4>
            {report.evidence.length ? (
              <ul className="mk-evidence-list">
                {report.evidence.map((item) => (
                  <li key={item.id}>
                    {safeHttpLink(item.sourceUrl) ? (
                      <a href={safeHttpLink(item.sourceUrl)} target="_blank" rel="noreferrer noopener">
                        {item.sourceTitle || item.sourceUrl}
                      </a>
                    ) : (
                      <strong>{item.sourceTitle || '未命名来源'}</strong>
                    )}
                    {report.modelMode === 'live' && !item.verifiedAt ? (
                      <p>搜索线索，尚未对照原文</p>
                    ) : (
                      <>
                        {item.claim ? <p>{item.claim}</p> : null}
                        {item.excerpt && <p>{item.excerpt}</p>}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mk-evidence-pending">
                {report.evidenceAvailable ? '本版报告未登记证据明细。' : '暂时无法读取来源，请刷新后再核对。'}
              </p>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}

/* ---------- 页面 ---------- */

export function MarketPage() {
  const { message: feedback, modal } = App.useApp();
  const { role } = useWorkspace();
  const [confirmed, setConfirmed] = useState('');
  const [params, setParams] = useSearchParams();
  const companyParam = params.get('company') ?? undefined;
  const [base, setBase] = useState<MarketBase | null>(null);
  const [boot, setBoot] = useState<'loading' | 'ready' | 'error'>('loading');
  const [bootError, setBootError] = useState('');
  const [report, setReport] = useState<MarketReport | null>(null);
  const [detailState, setDetailState] = useState<'idle' | 'loading' | 'ready' | 'empty'>('idle');
  const [sort, setSort] = useState<SortKey>('score');
  const [explorerFocus, setExplorerFocus] = useState<{ countryCode?: string; productName?: string }>({});
  const [portfolio, setPortfolio] = useState<GlobalMarketPortfolio | null>(null);
  const [portfolioVersion, setPortfolioVersion] = useState(0);
  const [portfolioBarRefreshKey, setPortfolioBarRefreshKey] = useState(0);
  const prevPortfolioSigRef = useRef<string>('');
  const viewParam = params.get('view');
  const hasLegacyReport = (base?.versions.length ?? 0) > 0;
  const activeView: 'report' | 'explorer' | 'playbook' =
    viewParam === 'explorer' || viewParam === 'playbook' || viewParam === 'report'
      ? viewParam
      : boot === 'ready' && !hasLegacyReport
        ? 'explorer'
        : 'report';
  const switchMarketView = useCallback(
    (next: 'report' | 'explorer' | 'playbook') => {
      const sp = new URLSearchParams(params);
      if (next === 'report' && hasLegacyReport) sp.delete('view');
      else sp.set('view', next);
      setParams(sp, { replace: true });
    },
    [params, setParams, hasLegacyReport],
  );
  const [expanded, setExpanded] = useState('');
  const [compareList, setCompareList] = useState<string[]>([]);
  const [compareOpen, setCompareOpen] = useState(false);
  /** 指挥大脑「卡住的环节」深链（/market?country=XX）：一次性预勾选目标国并聚焦，
   *  用户落地点确认键即可，不再需要在 25 行对比表里自己找国家。用户手动取消后不重复强加。 */
  const deepLinkConsumedRef = useRef(false);
  const [exporting, setExporting] = useState(false);
  const generation = useRef(0);

  const load = useCallback(
    async (reprobe = false) => {
      const run = ++generation.current;
      if (reprobe) resetEndpointProbe();
      setBoot((current) => (current === 'ready' ? current : 'loading'));
      try {
        const data = await loadMarketBase(undefined, companyParam);
        if (run !== generation.current) return;
        setBase(data);
        setBoot('ready');
        setBootError('');
      } catch (cause) {
        if (run !== generation.current) return;
        setBootError(cause instanceof Error ? cause.message : '市场数据加载失败');
        setBoot('error');
      }
    },
    [companyParam],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // 选中版本：URL report 参数优先，缺省取最新版本。
  const selectedId = params.get('report') ?? base?.versions[0]?.id ?? '';

  // 默认选中同步进 URL（replace 不产生历史）：刷新/分享链接保持当前版本。
  useEffect(() => {
    if (!base || !selectedId || params.get('report')) return;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set('report', selectedId);
        return next;
      },
      { replace: true },
    );
  }, [base, selectedId, params, setParams]);

  useEffect(() => {
    if (!base || !selectedId) {
      setReport(null);
      setDetailState('idle');
      return;
    }
    let current = true;
    setDetailState('loading');
    setExpanded('');
    setCompareList([]);
    loadMarketReport(base, selectedId)
      .then((detail) => {
        if (!current) return;
        setReport(detail);
        setDetailState(detail ? 'ready' : 'empty');
      })
      .catch(() => {
        if (!current) return;
        setReport(null);
        setDetailState('empty');
      });
    return () => {
      current = false;
    };
  }, [base, selectedId]);

  const rows = useMemo(() => {
    if (!report) return [];
    const scoped = rowsInScope(report);
    const sorted = [...scoped];
    sorted.sort((a, b) => {
      if (sort === 'buyers') return b.buyerReferences.length - a.buyerReferences.length || (b.score ?? 0) - (a.score ?? 0);
      const key = sort === 'score' ? 'score' : sort;
      const diff = (b[key] ?? -Infinity) - (a[key] ?? -Infinity);
      if (diff) return diff;
      return (b.score ?? 0) - (a.score ?? 0);
    });
    return sorted;
  }, [report, sort]);

  const chooseVersion = useCallback(
    (id: string) => {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.set('report', id);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  const toggleCompare = useCallback((code: string) => {
    setCompareList((current) => {
      if (current.includes(code)) return current.filter((item) => item !== code);
      if (current.length >= 3) return current;
      return [...current, code];
    });
  }, []);

  const handleExport = useCallback(async () => {
    if (!base || !report || exporting) return;
    setExporting(true);
    try {
      const origin = await exportMarketReport(base, report);
      feedback.success(origin === 'endpoint' ? '报告已在新窗口打开' : '已根据当前资料生成并打开离线报告');
    } catch {
      feedback.error('报告导出失败，请稍后重试');
    } finally {
      setExporting(false);
    }
  }, [base, report, exporting, feedback]);

  /* ---------- 渲染 ---------- */

  const scopeLabel = report ? scopeNameZh({ regions: report.scope.regions, countries: report.scope.countries }) : '';
  const profileMismatch = Boolean(report && base?.profileId && report.profileVersionId && report.profileVersionId !== base.profileId);
  const hasNumbers = rows.some((row) => row.amount !== null);
  useEffect(() => {
    if (deepLinkConsumedRef.current || !rows.length) return;
    const target = params.get('country');
    if (!target) {
      deepLinkConsumedRef.current = true;
      return;
    }
    deepLinkConsumedRef.current = true;
    const hit = rows.find((row) => row.countryCode === target || row.countryNameZh === target);
    if (!hit) return;
    setCompareList((current) => (current.includes(hit.countryCode) ? current : [...current, hit.countryCode].slice(-3)));
    setExplorerFocus((prev) => ({ ...prev, countryCode: hit.countryCode }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, params]);

  const comparedRows = compareList
    .map((code) => rows.find((row) => row.countryCode === code))
    .filter((row): row is MarketCountryRow => Boolean(row));

  return (
    <PageShell
      page={
        report && report.id === selectedId
          ? {
              page: 'market',
              reportId: report.id,
              version: report.version,
              rows: rows.map((r) => r.countryCode),
              selected: comparedRows.map((r) => r.countryCode),
            }
          : undefined
      }
      title="全球市场"
      subtitle="面向全球 248 个海外国家与地区：可采纳 AI 优先推荐、自由增删任意目标国，或开启全球自动滚动拓展。"
      wide
      actions={
        <div className="quote-page-actions">
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load(true)} disabled={boot === 'loading'}>
            <ReloadOutlined spin={boot === 'loading'} /> 刷新
          </button>
          <button
            type="button"
            className="rg-btn rg-btn-sm rg-btn-primary"
            onClick={() => void handleExport()}
            disabled={!report || exporting}
          >
            <DownloadOutlined /> {exporting ? '正在导出…' : '导出报告'}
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
          <GlobalOutlined />
          <p>{bootError}</p>
          <small>市场研究依附于企业工作区。</small>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load(true)}>
            重试
          </button>
        </div>
      ) : null}

      {boot === 'ready' && base ? <AssessmentLinkageNote companyId={base.companyId} target="marketHint" /> : null}
      {boot === 'ready' && base ? (
        <GlobalMarketPortfolioBar
          companyId={base.companyId}
          canWrite={!['VIEWER', 'REVIEWER'].includes(role)}
          productName={explorerFocus.productName ?? (typeof report?.scope?.['product'] === 'string' ? report.scope['product'] : undefined)}
          focusedCountryCode={explorerFocus.countryCode}
          refreshKey={portfolioBarRefreshKey}
          onSelectCountry={(cc) => {
            setExplorerFocus((prev) => ({ ...prev, countryCode: cc }));
            switchMarketView('explorer');
          }}
          onPortfolioChanged={(nextPortfolio) => {
            const sig = `${nextPortfolio.version}:${nextPortfolio.updatedAt}`;
            const prevSig = prevPortfolioSigRef.current;
            prevPortfolioSigRef.current = sig;
            setPortfolio(nextPortfolio);
            if (prevSig && prevSig !== sig) {
              setPortfolioVersion((v) => v + 1);
            }
          }}
        />
      ) : null}
      {boot === 'ready' && base ? (
        <nav className="mk-view-tabs" role="tablist" aria-label="全球市场工作区切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeView === 'report'}
            className={`mk-view-tab${activeView === 'report' ? ' active' : ''}`}
            onClick={() => switchMarketView('report')}
          >
            国别研究与选市场
            {rows.length > 0 ? <small>{rows.length} 国</small> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeView === 'explorer'}
            className={`mk-view-tab${activeView === 'explorer' ? ' active' : ''}`}
            onClick={() => switchMarketView('explorer')}
          >
            全球三维潜客勘探池
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeView === 'playbook'}
            className={`mk-view-tab${activeView === 'playbook' ? ' active' : ''}`}
            onClick={() => switchMarketView('playbook')}
          >
            分国 AI 作业打法
          </button>
        </nav>
      ) : null}

      {boot === 'ready' && base && activeView === 'playbook' ? (
        <MarketAiPlaybookPanel
          companyId={base.companyId}
          canWrite={!['VIEWER', 'REVIEWER'].includes(role)}
          refreshTrigger={portfolioVersion}
          onActiveChange={(active) => {
            if (!active) return;
            setExplorerFocus((prev) =>
              prev.countryCode === active.countryCode && prev.productName === active.productName
                ? prev
                : { countryCode: active.countryCode, productName: active.productName },
            );
          }}
        />
      ) : null}

      {boot === 'ready' && base && activeView === 'explorer' ? (
        <GlobalProspectExplorer
          companyId={base.companyId}
          canWrite={!['VIEWER', 'REVIEWER'].includes(role)}
          defaultCountryCode={
            explorerFocus.countryCode ?? portfolio?.entries.find((e) => e.status === 'ACTIVE')?.countryCode ?? rows[0]?.countryCode
          }
          defaultProductName={
            explorerFocus.productName ?? (typeof report?.scope?.['product'] === 'string' ? report.scope['product'] : undefined)
          }
          portfolioCountries={(portfolio?.entries ?? [])
            .filter((e) => e.status === 'ACTIVE')
            .map((e) => ({ code: e.countryCode, name: e.countryNameZh, priority: e.priority }))}
          hideOpportunityStrip
          onAddCountryToPortfolio={async (cc) => {
            try {
              const res = await apiRequest<{ portfolio: GlobalMarketPortfolio; message?: string }>(
                `/companies/${encodeURIComponent(base.companyId)}/market-portfolio`,
                { method: 'PUT', body: { addCountries: [cc], addSource: 'USER' } },
              );
              setPortfolio(res.portfolio);
              setPortfolioVersion((v) => v + 1);
              setPortfolioBarRefreshKey((v) => v + 1);
              feedback.success(res.message || `已将 ${cc} 加入我的开发清单`);
            } catch (err) {
              feedback.error(err instanceof Error ? err.message : '加入目标市场失败，请重试');
            }
          }}
          availableCountries={rows.map((r) => ({
            code: r.countryCode,
            name: r.countryNameZh || r.countryCode,
          }))}
          availableProducts={[
            ...new Set(
              [
                ...(explorerFocus.productName ? [explorerFocus.productName] : []),
                ...(typeof report?.scope?.['product'] === 'string' ? [report.scope['product']] : []),
              ].filter(Boolean),
            ),
          ]}
        />
      ) : null}

      {boot === 'ready' && base && activeView === 'report' && base.versions.length === 0 ? (
        <div className="lib-empty">
          <GlobalOutlined />
          <p>还没有市场研究报告。在对话中告诉萤火助手你的出口产品与目标区域，助手会发起市场研究并生成带证据的国别报告。</p>
          {['VIEWER', 'REVIEWER'].includes(role) ? (
            <p>请联系运营或管理员发起市场研究。</p>
          ) : (
            <Link
              to={conversationUrl(base.companyId)}
              state={{ prefill: '请根据本方企业已核实的产品和用途开展市场研究，比较进口和采购依据，列出待确认的信息，等我选择市场。' }}
              className="rg-btn rg-btn-sm rg-btn-primary"
            >
              去对话发起市场研究
            </Link>
          )}
        </div>
      ) : null}

      {boot === 'ready' && base && activeView === 'report' && base.versions.length > 0 ? (
        <>
          {/* 版本切换器 */}
          <section className="mk-versions" aria-label="研究版本切换">
            <div className="mk-version-list">
              {base.versions.map((version) => (
                <button
                  key={version.id}
                  type="button"
                  className={`mk-version-chip${version.id === selectedId ? ' active' : ''}`}
                  aria-pressed={version.id === selectedId}
                  onClick={() => chooseVersion(version.id)}
                >
                  <strong>V{version.version}</strong>
                  <span>{scopeNameZh({ regions: version.scope.regions, countries: version.scope.countries })}</span>
                  <small>
                    {version.scope.recheckSourcesOnly ? '原文复查' : modelModeZh(version.modelMode)}
                    {version.createdAt ? ` · ${new Date(version.createdAt).toLocaleDateString('zh-CN')}` : ''}
                  </small>
                  {version.id === selectedId ? <em>当前</em> : null}
                </button>
              ))}
            </div>
            {report ? (
              <p className={`mk-basis${profileMismatch ? ' mk-basis-warn' : ''}`}>
                {profileMismatch
                  ? `此报告基于历史企业画像编制，当前画像已更新——可在对话中要求按新画像重新研究。`
                  : `本报告与当前企业画像一致${report.profileBasisVersion !== null ? `（画像 V${report.profileBasisVersion}）` : ''}。`}
                {report.degraded ? ' 暂时无法读取最新详情，当前展示上次保存的报告。' : ''}
              </p>
            ) : null}
          </section>

          {detailState === 'loading' ? (
            <div className="context-skeleton page-skeleton">
              <span />
              <span />
            </div>
          ) : null}

          {detailState === 'empty' ? (
            <div className="page-error">
              <GlobalOutlined />
              <p>该版本详情暂不可用</p>
              <small>请刷新重试，或切换到其他报告版本。</small>
            </div>
          ) : null}

          {detailState === 'ready' && report ? (
            <>
              {/* 报告头：范围 / 概要 / 工具行 */}
              <section className="mk-head">
                <div className="mk-head-title">
                  <span className="mk-eyeline">
                    {report.scope.product || '目标产品'}
                    {report.scope.hsCode ? `　/　HS ${report.scope.hsCode}` : ''}
                  </span>
                  <h2>
                    {scopeLabel} · {report.scope.recheckSourcesOnly ? '采购原文复查' : hasNumbers ? '进口市场比较' : '市场研究'}
                  </h2>
                  {report.scope.buyerSegments.length ? (
                    <p className="mk-head-segments">目标买方：{report.scope.buyerSegments.join('、')}</p>
                  ) : null}
                </div>
                <div className="mk-toolbar">
                  {!report.scope.exploratory && comparedRows.length > 0 && !['VIEWER', 'REVIEWER'].includes(role) && (
                    <button
                      className="rg-btn rg-btn-primary"
                      onClick={() => {
                        const names = comparedRows.map((row) => row.countryNameZh || row.countryCode).join('、');
                        modal.confirm({
                          title: '确认开发这几个市场？',
                          content:
                            base.companyName + ' · ' + report.scope.product + ' · ' + names + '。本次只保存选择，匹配和联系会单独确认。',
                          okText: '保存市场',
                          cancelText: '返回比较',
                          onOk: async () => {
                            try {
                              await apiRequest('/ui-actions', {
                                method: 'POST',
                                body: {
                                  action: 'select-markets',
                                  ...(params.get('thread') ? { threadId: params.get('thread') } : {}),
                                  payload: {
                                    companyId: base.companyId,
                                    reportId: selectedId,
                                    reportVersion: report.version,
                                    countryCodes: comparedRows.map((row) => row.countryCode),
                                    startMatching: false,
                                  },
                                },
                              });
                              setConfirmed(selectedId + compareList.join());
                              setPortfolioBarRefreshKey((v) => v + 1);
                              feedback.success('已确认 ' + names);
                            } catch (error) {
                              feedback.error(error instanceof Error ? error.message : '请刷新报告后重试');
                            }
                          },
                        });
                      }}
                    >
                      确认开发市场（{comparedRows.length}）
                    </button>
                  )}
                  {confirmed === selectedId + compareList.join() && (
                    <Link
                      to={conversationUrl(base.companyId)}
                      className="rg-btn rg-btn-primary"
                      state={{
                        prefill:
                          '请在已确认的 ' +
                          compareList.join('、') +
                          ' 市场匹配「' +
                          report.scope.product +
                          '」的潜在买家，优先使用已有资料，只列出有采购依据的候选。',
                      }}
                    >
                      去匹配买家
                    </Link>
                  )}
                  {!report.scope.recheckSourcesOnly && (
                    <Select<SortKey>
                      value={sort}
                      onChange={setSort}
                      options={SORT_OPTIONS}
                      aria-label="市场排序"
                      style={{ minWidth: 170 }}
                    />
                  )}
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm"
                    disabled={compareList.length < 2}
                    onClick={() => setCompareOpen(true)}
                    title={compareList.length < 2 ? '在列表中勾选 2–3 个市场后对比' : '打开对比矩阵'}
                  >
                    <ColumnWidthOutlined /> 并列比较{compareList.length ? `（${compareList.length}/3）` : ''}
                  </button>
                </div>
              </section>
              {report.scope.exploratory && (
                <p className="mk-basis mk-basis-warn">
                  当前仅供调研。确认产品和应用场景后，更新报告再选择开发市场。
                  <Link
                    to={conversationUrl(base.companyId)}
                    state={{ prefill: '请帮我核对' + report.scope.product + '的产品与应用场景，列出原文并逐项询问缺失信息。' }}
                  >
                    {' '}
                    核对企业资料
                  </Link>
                </p>
              )}
              {report.executiveSummary ? <p className="mk-summary">{report.executiveSummary}</p> : null}
              {report.scope.regions.length || report.scope.countries.length ? (
                <p className="mk-scope-line">
                  研究范围：{scopeLabel}
                  {report.scope.studyPeriod ? ` · 期间 ${report.scope.studyPeriod}` : ''}
                  {report.scope.strategy ? ` · 策略 ${report.scope.strategy}` : ''} ·{' '}
                  {report.scope.recheckSourcesOnly ? '原文复查' : modelModeZh(report.modelMode)}
                  {report.createdAt ? ` · 编制于 ${formatFullTime(report.createdAt)}` : ''}
                </p>
              ) : null}

              {/* 国别数据表 */}
              {rows.length ? (
                <div className="mk-table-scroll">
                  <table className={report.scope.recheckSourcesOnly ? 'mk-table mk-review-table' : 'mk-table'}>
                    <thead>
                      <tr>
                        <th>目标市场</th>
                        <th>评分</th>
                        <th>进口额 · 美元</th>
                        <th>同比</th>
                        <th>中国占比</th>
                        <th>已收录买家</th>
                        <th>对比</th>
                        <th aria-label="展开详情" />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => {
                        const isOpen = expanded === row.countryCode;
                        const inCompare = compareList.includes(row.countryCode);
                        const compareFull = compareList.length >= 3 && !inCompare;
                        const place = geoPlace(row.countryCode);
                        return [
                          <tr
                            key={row.countryCode}
                            className={`mk-row${isOpen ? ' mk-row-open' : ''}`}
                            onClick={() => setExpanded(isOpen ? '' : row.countryCode)}
                          >
                            <td>
                              <div className="mk-country">
                                <strong>{row.countryNameZh}</strong>
                                <small>
                                  {row.countryCode}
                                  {place ? ` · ${place.region}` : ''}
                                </small>
                              </div>
                            </td>
                            <td>{row.score !== null ? <span className="mk-score">{row.score}</span> : '—'}</td>
                            <td className="mk-num">{usd(row.amount)}</td>
                            <td className={`mk-num${row.change !== null && row.change > 0 ? ' mk-gain' : ''}`}>
                              {percent(row.change, true)}
                            </td>
                            <td className="mk-num">{percent(row.chinaShare)}</td>
                            <td className="mk-num">{row.buyerReferences.length ? `${row.buyerReferences.length} 家` : '—'}</td>
                            <td>
                              <button
                                type="button"
                                className={`mk-compare-toggle${inCompare ? ' active' : ''}`}
                                disabled={compareFull}
                                aria-pressed={inCompare}
                                title={compareFull ? '最多对比 3 个市场' : inCompare ? '移出对比' : '加入对比'}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  toggleCompare(row.countryCode);
                                }}
                              >
                                {inCompare ? '已选' : '选'}
                              </button>
                            </td>
                            <td className="mk-expand-mark">{isOpen ? '▴' : '▾'}</td>
                          </tr>,
                          isOpen ? (
                            <tr key={`${row.countryCode}-detail`} className="mk-detail-row">
                              <td colSpan={8}>
                                <CountryDetail row={row} report={report} />
                              </td>
                            </tr>
                          ) : null,
                        ];
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="lib-empty">
                  <GlobalOutlined />
                  <p>当前范围暂无市场记录。可在对话中调整研究区域或产品后重新研究。</p>
                </div>
              )}
              {!hasNumbers && !report.scope.recheckSourcesOnly && rows.length ? (
                <p className="mk-note">本版报告未引用官方贸易统计，进口规模与占比待联网研究或海关数据接入后补齐。</p>
              ) : null}
              {report.limitations.length ? (
                <details className="mk-limitations">
                  <summary>口径与限制</summary>
                  <ul>
                    {report.limitations.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </>
          ) : null}

          {/* 并列比较矩阵 */}
          <Modal
            title={`市场并列比较（${comparedRows.length} 个市场）`}
            open={compareOpen}
            onCancel={() => setCompareOpen(false)}
            footer={null}
            width={860}
          >
            {comparedRows.length >= 2 && report ? (
              <div className="mk-table-scroll">
                <table className="mk-table mk-compare-table">
                  <thead>
                    <tr>
                      <th>维度</th>
                      {comparedRows.map((row) => (
                        <th key={row.countryCode}>
                          {row.countryNameZh}
                          <small className="mk-compare-code">{row.countryCode}</small>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>推荐评分</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className="mk-num">
                          {row.score ?? '—'}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>进口额 · 美元</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className="mk-num">
                          {usd(row.amount)}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>进口额同比</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className={`mk-num${row.change !== null && row.change > 0 ? ' mk-gain' : ''}`}>
                          {percent(row.change, true)}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>中国来源占比</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className="mk-num">
                          {percent(row.chinaShare)}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>已收录买家</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className="mk-num">
                          {row.buyerReferences.length || '—'}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>需求信号</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className="mk-cell-text">
                          {row.demandSignals.slice(0, 3).map((item) => (
                            <p key={item}>{item}</p>
                          ))}
                          {!row.demandSignals.length ? '—' : null}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>准入要求</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className="mk-cell-text">
                          {row.entryRequirements.slice(0, 3).map((item) => (
                            <p key={item}>{item}</p>
                          ))}
                          {!row.entryRequirements.length ? '—' : null}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>评估依据</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className="mk-cell-text">
                          <p>{row.rationale || '—'}</p>
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>风险提示</td>
                      {comparedRows.map((row) => (
                        <td key={row.countryCode} className="mk-cell-text">
                          {row.risks.slice(0, 3).map((item) => (
                            <p key={item}>{item}</p>
                          ))}
                          {!row.risks.length ? '—' : null}
                        </td>
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="mk-note">请在列表中至少勾选 2 个市场。</p>
            )}
          </Modal>
        </>
      ) : null}
    </PageShell>
  );
}
