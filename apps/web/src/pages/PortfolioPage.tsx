/**
 * 经营看板（/portfolio）：客户经营的确定性载体。
 *
 * - 汇总条：全部 / 今天需处理 / 30天未互动 / 活跃商机 / 培育池计数，点击即切换五视图；
 * - 分组筛选：队列（七态）/ 负责人 / 国家 / 来源 / 阶段 + 搜索 + 分页；
 * - 客户行：公司 / 阶段 / 最近活动 / 下一步 / 负责人；行点击跳 /inbox?customerId= 对应客户时间线。
 *
 * 数据双路径（api/portfolio.ts）：customer-portfolio 服务端聚合优先，
 * 端点未就绪时以 workspace/open 快照本地同口径聚合（页面如实标注降级态）。
 */
import { ReloadOutlined, SafetyCertificateOutlined, TeamOutlined } from '@ant-design/icons';
import { App, Drawer, Input, Pagination, Select, Tag } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { BUYER_FRESHNESS_LABELS, BUYER_SOURCE_TIER_LABELS, type BuyerIntelligenceSummaryItem } from '@firefly/shared';
import { apiRequest } from '../api/client';
import { resetEndpointProbe } from '../api/endpoint-probe';
import {
  ACCOUNT_QUEUES,
  derivePortfolio,
  loadPortfolio,
  openPortfolioWorkspace,
  type PortfolioData,
  type PortfolioQuery,
  type PortfolioRow,
  type PortfolioView,
  type PortfolioWorkspace,
} from '../api/portfolio';
import { countryNameZh } from '../utils/geography';
import { CUSTOMER_STAGE_ZH, CUSTOMER_STAGE_TONE, OPPORTUNITY_STAGE_ZH, zhOf } from '../utils/zh';
import { formatSmartTime } from '../utils/time';
import { TodayBusiness } from './TodayBusiness';
import { PageShell } from './PageShell';
import { BusinessGuideCard, useBusinessGuide } from '../conversation/business-guide';
import { BuyerAiBriefPanel } from '../components/BuyerAiBriefPanel';
import { conversationUrl, useWorkspace } from '../WorkspaceScope';

const VIEW_TABS: Array<{
  key: PortfolioView;
  label: string;
  summaryKey: 'all' | 'needsAction' | 'inactive' | 'activeOpportunities' | 'nurturing';
}> = [
  { key: 'ALL', label: '全部客户', summaryKey: 'all' },
  { key: 'NEEDS_ACTION', label: '今天需处理', summaryKey: 'needsAction' },
  { key: 'INACTIVE', label: '30天未互动', summaryKey: 'inactive' },
  { key: 'ACTIVE_OPPORTUNITY', label: '活跃商机', summaryKey: 'activeOpportunities' },
  { key: 'NURTURING', label: '培育池', summaryKey: 'nurturing' },
];

/** 客户状态机中文（VERIFYING/READY_FOR_OUTREACH/ACTIVE/NURTURING/DISQUALIFIED）。 */
const CUSTOMER_STATUS_ZH: Record<string, string> = {
  VERIFYING: '核验中',
  READY_FOR_OUTREACH: '待触达',
  ACTIVE: '推进中',
  NURTURING: '培育中',
  DISQUALIFIED: '已排除',
};

const CUSTOMER_STATUS_TONE: Record<string, string> = {
  VERIFYING: 'default',
  READY_FOR_OUTREACH: '#315f91',
  ACTIVE: '#2f3e8f',
  NURTURING: 'default',
  DISQUALIFIED: 'default',
};

const SOURCE_OPTIONS = [
  { value: 'OWN', label: '自有录入' },
  { value: 'DISCOVERY', label: '获客入库' },
  { value: 'EXERCISE', label: '演示数据' },
];

const STATUS_OPTIONS = [
  { value: 'VERIFYING', label: '核验中' },
  { value: 'READY_FOR_OUTREACH', label: '待触达' },
  { value: 'ACTIVE', label: '推进中' },
  { value: 'NURTURING', label: '培育中' },
  { value: 'DISQUALIFIED', label: '已排除' },
];

const PAGE_SIZE = 20;

function initialQuery(): PortfolioQuery {
  return { view: 'ALL', assignee: '', country: '', source: '', status: '', queue: '', batch: '', search: '', page: 1, pageSize: PAGE_SIZE };
}

/** 行「下一步」取舍：跟进建议 > 商机下一步 > 客户登记的下一步 > 队列动作。 */
function nextStepOf(row: PortfolioRow): string {
  return row.followUp?.recommendedAction || row.opportunity?.nextStep || row.customer.nextAction || row.work?.text || '等待安排';
}

/** 行「当前进展」：商机标题 > 最近消息 > 会话状态。 */
function progressOf(row: PortfolioRow): { title: string; detail: string } {
  if (row.opportunity?.title)
    return { title: row.opportunity.title, detail: `商机阶段：${zhOf(OPPORTUNITY_STAGE_ZH, row.opportunity.stage)}` };
  if (row.latestMessage?.chineseText) {
    const text = row.latestMessage.chineseText;
    return {
      title: text.length > 48 ? `${text.slice(0, 48)}…` : text,
      detail: row.latestMessage.direction === 'INBOUND' ? '客户最近来信' : '最近发出记录',
    };
  }
  if (row.conversationState) return { title: '会话已开始', detail: '尚未读取到往来内容' };
  return { title: '尚未形成有效会话', detail: '客户资料阶段' };
}

export function PortfolioPage() {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const { role } = useWorkspace();
  const canWrite = ['OWNER', 'ADMIN', 'OPERATOR'].includes(role);
  const [params] = useSearchParams();
  const companyParam = params.get('company') ?? undefined;
  const [aiBriefCustomer, setAiBriefCustomer] = useState<{ id: string; legalName: string } | null>(null);
  const [intelMap, setIntelMap] = useState<Map<string, BuyerIntelligenceSummaryItem>>(new Map());
  const [intelCounts, setIntelCounts] = useState<{ stale: number; neverChecked: number; withAlerts: number }>({
    stale: 0,
    neverChecked: 0,
    withAlerts: 0,
  });
  const [refreshingBatch, setRefreshingBatch] = useState(false);
  const [guideRefresh, setGuideRefresh] = useState(0);
  const guide = useBusinessGuide({ companyId: companyParam, refreshKey: guideRefresh })?.guide;
  const [workspace, setWorkspace] = useState<PortfolioWorkspace | null>(null);
  const [boot, setBoot] = useState<'loading' | 'ready' | 'error'>('loading');
  const [bootError, setBootError] = useState('');
  const today = params.get('view') === 'today';
  const [query, setQuery] = useState<PortfolioQuery>(() => (today ? { ...initialQuery(), view: 'NEEDS_ACTION' } : initialQuery()));
  const [searchInput, setSearchInput] = useState('');
  const [data, setData] = useState<PortfolioData | null>(null);
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);

  /* ---------- 工作区启动 ---------- */
  const bootWorkspace = useCallback(
    async (reprobe = false) => {
      const run = ++generation.current;
      if (reprobe) {
        resetEndpointProbe();
        setGuideRefresh((version) => version + 1);
      }
      setBoot((current) => (current === 'ready' ? current : 'loading'));
      try {
        const ws = await openPortfolioWorkspace(undefined, companyParam);
        if (run !== generation.current) return;
        setWorkspace(ws);
        setBoot('ready');
        setBootError('');
      } catch (cause) {
        if (run !== generation.current) return;
        setBootError(cause instanceof Error ? cause.message : '经营看板加载失败');
        setBoot('error');
      }
    },
    [companyParam],
  );

  useEffect(() => {
    void bootWorkspace();
  }, [bootWorkspace]);

  /* ---------- 看板数据：query 变化时加载（端点优先，workspace 兜底） ---------- */
  useEffect(() => {
    if (!workspace) return;
    const run = ++generation.current;
    setLoading(true);
    loadPortfolio(workspace, query)
      .then((result) => {
        if (run !== generation.current) return;
        setData(result);
      })
      .catch(() => {
        if (run !== generation.current) return;
        // 双路径都失败时不留白：以本地聚合兜底呈现。
        setData(derivePortfolio(workspace, query));
      })
      .finally(() => {
        if (run === generation.current) setLoading(false);
      });
  }, [workspace, query]);

  const loadIntelSummary = useCallback(async (cid: string) => {
    try {
      const res = await apiRequest<{
        items: BuyerIntelligenceSummaryItem[];
        counts: { stale: number; neverChecked: number; withAlerts: number };
      }>(`/companies/${encodeURIComponent(cid)}/customers/intelligence/summary`);
      setIntelMap(new Map((res.items ?? []).map((item) => [item.customerId, item])));
      setIntelCounts({
        stale: res.counts?.stale ?? 0,
        neverChecked: res.counts?.neverChecked ?? 0,
        withAlerts: res.counts?.withAlerts ?? 0,
      });
    } catch {
      setIntelMap(new Map());
    }
  }, []);

  useEffect(() => {
    if (workspace?.companyId) void loadIntelSummary(workspace.companyId);
  }, [workspace?.companyId, loadIntelSummary]);

  const refreshStaleIntel = useCallback(async () => {
    if (!workspace?.companyId || refreshingBatch) return;
    setRefreshingBatch(true);
    try {
      const res = await apiRequest<{
        refreshed: number;
        message?: string;
        summary?: { items: BuyerIntelligenceSummaryItem[]; counts: { stale: number; neverChecked: number; withAlerts: number } };
      }>(`/companies/${encodeURIComponent(workspace.companyId)}/customers/intelligence/refresh-batch`, {
        method: 'POST',
        body: { onlyStale: true, limit: 5 },
      });
      if (res.summary) {
        setIntelMap(new Map((res.summary.items ?? []).map((item) => [item.customerId, item])));
        setIntelCounts({
          stale: res.summary.counts?.stale ?? 0,
          neverChecked: res.summary.counts?.neverChecked ?? 0,
          withAlerts: res.summary.counts?.withAlerts ?? 0,
        });
      } else {
        await loadIntelSummary(workspace.companyId);
      }
      message.success(res.message || `已刷新 ${res.refreshed} 家客户权威情报`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '批量刷新权威情报失败');
    } finally {
      setRefreshingBatch(false);
    }
  }, [workspace?.companyId, refreshingBatch, loadIntelSummary, message]);

  /* ---------- 搜索防抖 ---------- */
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery((current) => (current.search === searchInput ? current : { ...current, search: searchInput, page: 1 }));
    }, 280);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const patchQuery = useCallback((patch: Partial<PortfolioQuery>) => {
    setQuery((current) => ({ ...current, ...patch, page: patch.page ?? 1 }));
  }, []);

  const memberName = useCallback((id: string) => workspace?.members.find((member) => member.id === id)?.displayName ?? '', [workspace]);

  /* ---------- 渲染 ---------- */
  const summary = data?.summary ?? { all: 0, needsAction: 0, inactive: 0, activeOpportunities: 0, nurturing: 0 };
  const countryOptions = useMemo(() => {
    const codes = [...new Set((workspace?.customers ?? []).map((customer) => customer.countryCode).filter(Boolean))];
    return codes.map((code) => ({ value: code, label: `${countryNameZh(code)}（${code}）` }));
  }, [workspace]);
  const memberOptions = useMemo(
    () => (workspace?.members ?? []).map((member) => ({ value: member.id, label: member.displayName })),
    [workspace],
  );
  const queueOptions = useMemo(() => {
    const counts = data?.queues ?? {};
    return ACCOUNT_QUEUES.map((key) => ({ value: key, label: `${zhOf(CUSTOMER_STAGE_ZH, key)}${counts[key] ? ` · ${counts[key]}` : ''}` }));
  }, [data]);

  const openCustomer = useCallback(
    (row: PortfolioRow) => {
      const params = new URLSearchParams({ customerId: row.customer.id, ...(workspace ? { company: workspace.companyId } : {}) });
      if (row.opportunity?.id) params.set('opportunityId', row.opportunity.id);
      const thread = new URLSearchParams(window.location.search).get('thread');
      if (thread) params.set('thread', thread);
      navigate(`/inbox?${params}`);
    },
    [navigate, workspace],
  );

  const advancedCount = [query.queue, query.assignee, query.country, query.source, query.status, query.batch].filter(Boolean).length;

  return (
    <PageShell
      page={
        data && !loading
          ? { page: 'portfolio', rows: data.items.map(({ customer }) => ({ id: customer.id, updatedAt: customer.updatedAt })) }
          : undefined
      }
      title={today ? '今日业务' : '客户经营'}
      subtitle="查看谁在等回复、哪些客户需要跟进。点开客户即可接着处理。"
      wide
      actions={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {canWrite && workspace?.companyId ? (
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              onClick={() => void refreshStaleIntel()}
              disabled={refreshingBatch || boot === 'loading'}
              title="按分层周期批量刷新未核验或已过期的潜在客户权威档案（GLEIF LEI / 招采 / 官网 / DNS / 新闻）"
            >
              <SafetyCertificateOutlined />{' '}
              {refreshingBatch
                ? '正在核验…'
                : intelCounts.stale + intelCounts.neverChecked > 0
                  ? `刷新过期权威档案（${intelCounts.stale + intelCounts.neverChecked}）`
                  : '复核权威档案'}
            </button>
          ) : null}
          <button
            type="button"
            className="rg-btn rg-btn-sm"
            onClick={() => void bootWorkspace(true)}
            disabled={boot === 'loading' || loading}
          >
            <ReloadOutlined spin={boot === 'loading' || loading} /> 刷新
          </button>
        </div>
      }
    >
      {guide ? <BusinessGuideCard key={guide.title} guide={guide} /> : null}

      {boot === 'loading' ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
          <span />
        </div>
      ) : null}

      {boot === 'error' && guide?.action?.kind !== 'upload' ? (
        <div className="page-error">
          <TeamOutlined />
          <p>{bootError}</p>
          <small>经营看板依附于企业工作区。</small>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void bootWorkspace(true)}>
            重试
          </button>
        </div>
      ) : null}

      {boot === 'ready' && workspace ? (
        <>
          {today && (
            <TodayBusiness
              key={workspace.companyId}
              companyId={workspace.companyId}
              refreshKey={guideRefresh}
              onRefresh={() => void bootWorkspace(true)}
            />
          )}
          {/* 汇总条（即五视图切换） */}
          <section className="pf-summary" aria-label="客户经营汇总">
            {VIEW_TABS.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`${query.view === tab.key ? 'active' : ''}${tab.key === 'NEEDS_ACTION' && summary.needsAction ? ' attention' : ''}`}
                aria-pressed={query.view === tab.key}
                onClick={() => patchQuery({ view: tab.key })}
              >
                <strong>{summary[tab.summaryKey]}</strong>
                <small>{tab.label}</small>
              </button>
            ))}
          </section>

          {/* 筛选工具行 */}
          <section className="pf-toolbar">
            <Input.Search
              allowClear
              placeholder="搜索客户、国家、联系人或下一步"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              aria-label="搜索客户"
              className="pf-search"
            />
            <details className="pf-advanced">
              <summary>更多筛选{advancedCount ? `（已选 ${advancedCount} 项）` : ''}</summary>
              <div className="pf-filters">
                <Select
                  allowClear
                  placeholder="队列"
                  aria-label="按队列筛选"
                  value={query.queue || undefined}
                  onChange={(value) => patchQuery({ queue: value ?? '' })}
                  options={queueOptions}
                />
                <Select
                  allowClear
                  showSearch
                  optionFilterProp="label"
                  placeholder="负责人"
                  aria-label="按负责人筛选"
                  value={query.assignee || undefined}
                  onChange={(value) => patchQuery({ assignee: value ?? '' })}
                  options={memberOptions}
                />
                <Select
                  allowClear
                  showSearch
                  optionFilterProp="label"
                  placeholder="国家"
                  aria-label="按国家筛选"
                  value={query.country || undefined}
                  onChange={(value) => patchQuery({ country: value ?? '' })}
                  options={countryOptions}
                />
                <Select
                  allowClear
                  placeholder="来源"
                  aria-label="按来源筛选"
                  value={query.source || undefined}
                  onChange={(value) => patchQuery({ source: value ?? '' })}
                  options={SOURCE_OPTIONS}
                />
                <Select
                  allowClear
                  placeholder="阶段"
                  aria-label="按阶段筛选"
                  value={query.status || undefined}
                  onChange={(value) => patchQuery({ status: value ?? '' })}
                  options={STATUS_OPTIONS}
                />
                {(data?.batches.length ?? 0) > 0 ? (
                  <Select
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    placeholder="入池批次"
                    aria-label="按入池批次筛选"
                    value={query.batch || undefined}
                    onChange={(value) => patchQuery({ batch: value ?? '' })}
                    options={(data?.batches ?? []).map((b) => ({
                      value: b.jobId,
                      label: `${b.label}（${b.count} 家${b.automatic ? '·自动' : ''}）`,
                    }))}
                  />
                ) : null}
                {advancedCount ? (
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm"
                    onClick={() => patchQuery({ queue: '', assignee: '', country: '', source: '', status: '', batch: '' })}
                  >
                    清除筛选
                  </button>
                ) : null}
              </div>
            </details>
          </section>

          {data?.degraded ? <p className="pf-degraded-note">当前显示工作区已加载的数据，点击刷新可重新读取。</p> : null}

          {/* 客户行 */}
          {data && data.items.length ? (
            <ul className={`pf-row-list${loading ? ' pf-loading' : ''}`}>
              {data.items.map((row) => {
                const progress = progressOf(row);
                const owner = memberName(row.customer.ownerUserId);
                const intel = intelMap.get(row.customer.id);
                return (
                  <li key={row.customer.id} className="pf-row-item">
                    <button type="button" className="pf-row" onClick={() => openCustomer(row)}>
                      <span className="pf-row-customer">
                        <strong>{row.customer.legalName}</strong>
                        <small>
                          {countryNameZh(row.customer.countryCode)}
                          {row.customer.buyerType ? ` · ${row.customer.buyerType}` : ''}
                          {intel ? (
                            <span className="pf-intel-meta">
                              {' · '}
                              {intel.highestTier ? BUYER_SOURCE_TIER_LABELS[intel.highestTier] : '待核验'}
                              {intel.authorityScore > 0 ? ` ${intel.authorityScore}分` : ''}
                              {' · '}
                              <span
                                className={
                                  intel.freshnessStatus === 'FRESH'
                                    ? 'pf-intel-fresh'
                                    : intel.freshnessStatus === 'STALE' || intel.freshnessStatus === 'NEVER_CHECKED'
                                      ? 'pf-intel-stale'
                                      : ''
                                }
                              >
                                {BUYER_FRESHNESS_LABELS[intel.freshnessStatus]}
                              </span>
                            </span>
                          ) : null}
                        </small>
                      </span>
                      <span className="pf-row-stage">
                        <Tag color={CUSTOMER_STATUS_TONE[row.customer.status] ?? 'default'}>
                          {zhOf(CUSTOMER_STATUS_ZH, row.customer.status)}
                        </Tag>
                        {row.work ? (
                          <Tag color={CUSTOMER_STAGE_TONE[row.work.queue] ?? 'default'}>{zhOf(CUSTOMER_STAGE_ZH, row.work.queue)}</Tag>
                        ) : null}
                        {row.needsAction ? <Tag color="#96621c">需处理</Tag> : null}
                        {intel && intel.riskAlertCount > 0 ? (
                          <Tag color="#b7392f" title={intel.topRiskAlert}>
                            权威预警
                          </Tag>
                        ) : null}
                        {row.batches.length > 0 ? (
                          <Tag
                            color={row.batches[0]!.automatic ? '#5b6b8c' : '#4a7c59'}
                            title={`入池批次：${row.batches.map((b) => b.label).join('、')}${row.batches[0]!.collectedAt ? ` · ${row.batches[0]!.collectedAt.slice(0, 10)}` : ''}`}
                          >
                            {row.batches[0]!.automatic ? '批次·自动' : '批次'}
                          </Tag>
                        ) : null}
                      </span>
                      <span className="pf-row-activity">
                        {row.lastActivityAt ? (
                          <>
                            <strong>{formatSmartTime(row.lastActivityAt)}</strong>
                            {row.daysInactive >= 14 ? <small className="pf-stale">沉静 {row.daysInactive} 天</small> : null}
                          </>
                        ) : (
                          <small>暂无活动记录</small>
                        )}
                      </span>
                      <span className="pf-row-progress">
                        <strong>{progress.title}</strong>
                        <small>{progress.detail}</small>
                      </span>
                      <span className="pf-row-next">
                        <strong>{nextStepOf(row)}</strong>
                        {row.followUp?.dueAt ? <small>跟进截止 {formatSmartTime(row.followUp.dueAt)}</small> : null}
                      </span>
                      <span className="pf-row-owner">
                        <strong>{owner || '未分配'}</strong>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="pf-row-brief-btn"
                      onClick={() => setAiBriefCustomer({ id: row.customer.id, legalName: row.customer.legalName })}
                    >
                      AI 作业档案
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}

          {data && !data.items.length ? (
            <div className="inbox-empty">
              <TeamOutlined />
              <p>{summary.all ? '当前筛选没有客户' : '还没有客户入库'}</p>
              <small>{summary.all ? '调整筛选条件或搜索词后重试。' : '从候选买家中确认入库，或在对话里告诉助手要录入的已有客户。'}</small>
              {!summary.all && !guide?.action ? (
                <Link to={conversationUrl(workspace?.companyId)} className="rg-btn rg-btn-sm rg-btn-primary">
                  去对话开始获客
                </Link>
              ) : null}
            </div>
          ) : null}

          <Drawer
            title={aiBriefCustomer ? `${aiBriefCustomer.legalName} · 单客 AI 作业档案` : '单客 AI 作业档案'}
            open={Boolean(aiBriefCustomer)}
            onClose={() => setAiBriefCustomer(null)}
            size="large"
            destroyOnHidden
          >
            {aiBriefCustomer && workspace?.companyId ? (
              <BuyerAiBriefPanel
                companyId={workspace.companyId}
                customerId={aiBriefCustomer.id}
                canWrite={canWrite}
                onIntelRefreshed={() => void loadIntelSummary(workspace.companyId)}
              />
            ) : null}
          </Drawer>

          {/* 分页 */}
          {data && data.total > data.pageSize ? (
            <div className="pf-pagination">
              <Pagination
                current={data.page}
                pageSize={data.pageSize}
                total={data.total}
                showSizeChanger={false}
                showTotal={(total) => `共 ${total} 家`}
                onChange={(page) => patchQuery({ page })}
              />
            </div>
          ) : null}

          {/* 客户结构分组 */}
          {data && (data.groups.country.length || data.groups.buyerType.length) ? (
            <section className="pf-groups">
              {data.groups.country.length ? (
                <div className="pf-group-card">
                  <h3>按国家</h3>
                  <div className="pf-group-list">
                    {data.groups.country.slice(0, 6).map((item) => (
                      <button key={item.name} type="button" onClick={() => patchQuery({ country: item.name, view: 'ALL' })}>
                        <span>{countryNameZh(item.name)}</span>
                        <strong>{item.count}</strong>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {data.groups.buyerType.length ? (
                <div className="pf-group-card">
                  <h3>按买方类型</h3>
                  <div className="pf-group-list">
                    {data.groups.buyerType.slice(0, 6).map((item) => (
                      <div key={item.name}>
                        <span>{item.name}</span>
                        <strong>{item.count}</strong>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}
        </>
      ) : null}
    </PageShell>
  );
}
