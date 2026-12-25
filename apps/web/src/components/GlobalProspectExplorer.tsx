/**
 * 全球三维非重复勘探与潜在客户候选池工作台（GlobalProspectExplorer）：
 * 1. 顶部铅字指标条：实时展示切片勘探覆盖率、唯一候选池总量、官网/邮局验活数、前置 -site: 排重库规模；
 * 2. 三维正交切片矩阵：按买方层级 / 地域工业带 / 应用场景 / 展会协会名录 / GLEIF翻页 / 雪球裂变分组，支持点选任意切片定向深挖；
 * 3. 高信息密度候选买方台账：铅字表格、多维筛选排序、行内展开原文溯源与 3 路雪球裂变、一键深挖验真/导入客户台/永久排重。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App, Popconfirm, Select } from 'antd';
import { useNavigate } from 'react-router-dom';
import {
  AI_BUYER_ARCHETYPE_CATEGORY_LABELS,
  BUYER_SOURCE_TIER_LABELS,
  FRONTIER_SLICE_DIMENSION_LABELS,
  FRONTIER_SLICE_STATUS_LABELS,
  PRODUCT_OFFERING_MODE_LABELS,
  PROSPECT_POOL_STATUS_LABELS,
  type AiMarketOpportunityRecommendation,
  type DiscoveryFrontierSlice,
  type FrontierSliceDimension,
  type MarketDiscoveryFrontier,
  type ProspectPoolItem,
  type ProspectPoolStatus,
} from '@firefly/shared';
import { apiRequest } from '../api/client';
import { geoDirectory } from '../utils/geography';
import '../styles/prospect-explorer.css';

const ALL_OVERSEAS_COUNTRIES = geoDirectory
  .filter((c) => c.code !== 'CN' && c.continent !== '南极洲')
  .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

type DimFilter = 'ALL' | 'ARCHETYPE' | 'GEOGRAPHY' | 'APPLICATION' | 'DIRECTORY_HARVEST' | 'REGISTRY_PAGE' | 'SNOWBALL';
type PoolStatusFilter = 'ACTIVE' | ProspectPoolStatus;
type PoolSortKey = 'composite' | 'round' | 'match' | 'authority';

const DIM_FILTER_TABS: Array<{ key: DimFilter; label: string }> = [
  { key: 'ALL', label: '全部方向' },
  { key: 'ARCHETYPE', label: '买方层级' },
  { key: 'GEOGRAPHY', label: '地域工业带' },
  { key: 'APPLICATION', label: '应用场景' },
  { key: 'DIRECTORY_HARVEST', label: '展会与协会名录' },
  { key: 'REGISTRY_PAGE', label: '法人库翻页' },
  { key: 'SNOWBALL', label: '雪球裂变' },
];

/** 0.4 评分诚实化：AI 研判过的候选其 matchScore 才是资格分；HEURISTIC/UNVERIFIED 的只是搜索相关度，不得参与排序加分与百分比展示。
 * 批次 B（方案 4.3）：服务端 qualification 视图优先——四入口同一份事实；前端本函数仅为服务端未下发时的兼容回退。 */
function isAiReviewed(item: { aiQualificationStage?: string; aiVerdict?: string; qualification?: { status: string } }): boolean {
  // 批次 E：PROVEN_DEMAND/ACTIONABLE_OPPORTUNITY 系 QUALIFIED_BUYER 的攀升态——研判凭证更完备，必须计入已研判
  if (item.qualification)
    return ['QUALIFIED_BUYER', 'PARTNER', 'PROVEN_DEMAND', 'ACTIONABLE_OPPORTUNITY'].includes(item.qualification.status);
  if (item.aiQualificationStage === 'SNIPPET_AI' || item.aiQualificationStage === 'WEBSITE_DEEP_AI') return true;
  if (!item.aiQualificationStage && item.aiVerdict && item.aiVerdict !== 'UNVERIFIED') return true;
  return false;
}

function safeHref(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function GlobalProspectExplorer({
  companyId,
  canWrite,
  defaultCountryCode,
  defaultProductName,
  availableCountries = [],
  availableProducts = [],
  portfolioCountries = [],
  hideOpportunityStrip = false,
  onAddCountryToPortfolio,
}: {
  companyId: string;
  canWrite: boolean;
  defaultCountryCode?: string;
  defaultProductName?: string;
  availableCountries?: Array<{ code: string; name: string }>;
  availableProducts?: string[];
  portfolioCountries?: Array<{ code: string; name: string; priority?: string }>;
  hideOpportunityStrip?: boolean;
  onAddCountryToPortfolio?: (countryCode: string) => Promise<void> | void;
}) {
  const { message, modal, notification } = App.useApp();
  const navigate = useNavigate();

  const [countryCode, setCountryCode] = useState<string>(() =>
    (defaultCountryCode || portfolioCountries[0]?.code || availableCountries[0]?.code || 'MY').toUpperCase(),
  );
  const [addingToPortfolio, setAddingToPortfolio] = useState(false);
  const [productName, setProductName] = useState<string>(defaultProductName ?? '');
  const [productDraft, setProductDraft] = useState<string>(defaultProductName ?? '');
  const [frontier, setFrontier] = useState<MarketDiscoveryFrontier | null>(null);
  const [prospects, setProspects] = useState<ProspectPoolItem[]>([]);
  const [opportunities, setOpportunities] = useState<AiMarketOpportunityRecommendation | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [exploringKey, setExploringKey] = useState<string | null>(null);
  const [replanning, setReplanning] = useState(false);
  const [launchingInvestigation, setLaunchingInvestigation] = useState(false);
  const [recommending, setRecommending] = useState(false);
  const [blueprintOpen, setBlueprintOpen] = useState(true);
  const [editingBlueprint, setEditingBlueprint] = useState(false);
  const [savingBlueprint, setSavingBlueprint] = useState(false);
  const [bpPositioning, setBpPositioning] = useState('');
  const [bpDemandChain, setBpDemandChain] = useState('');
  const [bpCompRules, setBpCompRules] = useState('');
  const [bpNegTerms, setBpNegTerms] = useState('');
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const frontierReqSeqRef = useRef(0);
  const oppReqSeqRef = useRef(0);

  const portfolioCodeSet = useMemo(() => new Set(portfolioCountries.map((c) => c.code.toUpperCase())), [portfolioCountries]);

  const groupedCountryOptions = useMemo(() => {
    const used = new Set<string>();
    const groups: Array<{
      label: string;
      options: Array<{ value: string; label: string; searchText: string }>;
    }> = [];

    const toOpt = (code: string, name: string, extra?: string) => {
      const geo = ALL_OVERSEAS_COUNTRIES.find((g) => g.code === code);
      return {
        value: code,
        label: `${name} (${code})${extra ? ` · ${extra}` : ''}`,
        searchText: [code, name, geo?.en ?? '', geo?.region ?? '', geo?.continent ?? ''].join(' ').toLowerCase(),
      };
    };

    const myOpts: Array<{ value: string; label: string; searchText: string }> = [];
    for (const c of portfolioCountries) {
      const cc = c.code.toUpperCase();
      if (!cc || cc === 'CN' || used.has(cc)) continue;
      used.add(cc);
      myOpts.push(toOpt(cc, c.name || cc, c.priority === 'HIGH' ? '高优' : undefined));
    }
    if (myOpts.length) groups.push({ label: `我的目标市场（${myOpts.length} 国）`, options: myOpts });

    const aiOpts: Array<{ value: string; label: string; searchText: string }> = [];
    for (const m of opportunities?.recommendedMarkets ?? []) {
      const cc = m.countryCode?.toUpperCase();
      if (!cc || cc === 'CN' || used.has(cc)) continue;
      used.add(cc);
      aiOpts.push(toOpt(cc, m.countryNameZh || cc, `AI ${m.fitScore}分`));
    }
    for (const c of availableCountries) {
      const cc = c.code?.toUpperCase();
      if (!cc || cc === 'CN' || used.has(cc)) continue;
      used.add(cc);
      aiOpts.push(toOpt(cc, c.name || cc));
    }
    if (aiOpts.length) groups.push({ label: 'AI 推荐与报告市场', options: aiOpts });

    const globalOpts: Array<{ value: string; label: string; searchText: string }> = [];
    for (const c of ALL_OVERSEAS_COUNTRIES) {
      if (used.has(c.code)) continue;
      used.add(c.code);
      globalOpts.push(toOpt(c.code, c.name, c.region));
    }
    if (countryCode && !used.has(countryCode)) {
      globalOpts.unshift(toOpt(countryCode, frontier?.countryNameZh || countryCode));
    }
    if (globalOpts.length) {
      groups.push({ label: `全球全部海外国家与地区（共 ${ALL_OVERSEAS_COUNTRIES.length} 国）`, options: globalOpts });
    }
    return groups;
  }, [portfolioCountries, availableCountries, opportunities?.recommendedMarkets, countryCode, frontier?.countryNameZh]);

  const productOptions = useMemo(() => {
    const set = new Set<string>();
    for (const p of availableProducts) {
      if (p.trim()) set.add(p.trim());
    }
    if (defaultProductName?.trim()) set.add(defaultProductName.trim());
    if (frontier?.productName?.trim()) set.add(frontier.productName.trim());
    if (productName.trim()) set.add(productName.trim());
    return [...set];
  }, [availableProducts, defaultProductName, frontier?.productName, productName]);

  const [dimFilter, setDimFilter] = useState<DimFilter>('ALL');
  const [matrixOpen, setMatrixOpen] = useState(true);
  const [selectedSliceId, setSelectedSliceId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<PoolStatusFilter>('ACTIVE');
  const [onlyWithDomain, setOnlyWithDomain] = useState(false);
  const [sliceFilter, setSliceFilter] = useState<string>('ALL');
  const [searchText, setSearchText] = useState('');
  const [sortBy, setSortBy] = useState<PoolSortKey>('composite');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 20;

  useEffect(() => {
    setPage(1);
    setSelectedIds(new Set());
  }, [countryCode, productName, statusFilter, onlyWithDomain, sliceFilter, searchText, sortBy]);

  useEffect(() => {
    setSelectedSliceId(null);
  }, [countryCode, productName]);

  useEffect(() => {
    if (defaultCountryCode && defaultCountryCode.toUpperCase() !== countryCode) {
      setCountryCode(defaultCountryCode.toUpperCase());
    }
  }, [defaultCountryCode]);

  useEffect(() => {
    if (defaultProductName !== undefined && defaultProductName !== productName) {
      setProductName(defaultProductName);
      setProductDraft(defaultProductName);
    }
  }, [defaultProductName]);

  const loadFrontier = useCallback(async () => {
    const seq = ++frontierReqSeqRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const qs = new URLSearchParams({
        countryCode,
        ...(productName.trim() ? { productName: productName.trim() } : {}),
      });
      const res = await apiRequest<{ frontier: MarketDiscoveryFrontier; prospects: ProspectPoolItem[] }>(
        `/companies/${encodeURIComponent(companyId)}/discovery/frontier?${qs.toString()}`,
      );
      if (seq !== frontierReqSeqRef.current) return;
      setFrontier(res.frontier ?? null);
      setProspects(res.prospects ?? []);
    } catch (cause) {
      if (seq !== frontierReqSeqRef.current) return;
      setFrontier(null);
      setProspects([]);
      setLoadError(cause instanceof Error ? cause.message : '加载该国探索图谱失败，请稍后重试');
    } finally {
      if (seq === frontierReqSeqRef.current) setLoading(false);
    }
  }, [companyId, countryCode, productName]);

  const loadOpportunities = useCallback(async () => {
    const seq = ++oppReqSeqRef.current;
    try {
      const qs = new URLSearchParams({
        ...(productName.trim() ? { productName: productName.trim() } : {}),
      });
      const res = await apiRequest<{ recommendation: AiMarketOpportunityRecommendation }>(
        `/companies/${encodeURIComponent(companyId)}/discovery/opportunities${qs.toString() ? `?${qs.toString()}` : ''}`,
      );
      if (seq !== oppReqSeqRef.current) return;
      setOpportunities(res.recommendation ?? null);
    } catch {
      /* 非阻塞加载 */
    }
  }, [companyId, productName]);

  useEffect(() => {
    void loadFrontier();
  }, [loadFrontier]);

  useEffect(() => {
    void loadOpportunities();
  }, [loadOpportunities]);

  const handleRecommendMarkets = async () => {
    if (!canWrite || recommending) return;
    setRecommending(true);
    try {
      const res = await apiRequest<{ recommendation: AiMarketOpportunityRecommendation; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/discovery/opportunities/recommend`,
        {
          method: 'POST',
          body: { ...(productName.trim() ? { productName: productName.trim() } : {}), forceRefresh: true },
        },
      );
      setOpportunities(res.recommendation);
      message.success(res.message || 'AI 已刷新推荐目标出口国');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : 'AI 推演推荐市场失败');
    } finally {
      setRecommending(false);
    }
  };

  const handleReplanBlueprint = async () => {
    if (!canWrite || replanning) return;
    setReplanning(true);
    try {
      const res = await apiRequest<{
        frontier: MarketDiscoveryFrontier;
        prospects: ProspectPoolItem[];
        message?: string;
      }>(`/companies/${encodeURIComponent(companyId)}/discovery/frontier/replan`, {
        method: 'POST',
        body: {
          countryCode,
          ...(productName.trim() ? { productName: productName.trim() } : {}),
        },
      });
      setFrontier(res.frontier);
      setProspects(res.prospects);
      setBlueprintOpen(true);
      message.success(res.message || 'AI 需求蓝图已更新');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : 'AI 重算找客蓝图失败');
    } finally {
      setReplanning(false);
    }
  };

  const handleExplore = async (opts?: {
    sliceId?: string;
    sliceCount?: number;
    snowballTarget?: {
      mode: 'SNOWBALL_BRAND' | 'SNOWBALL_AWARD' | 'SNOWBALL_LOOKALIKE';
      companyName: string;
      domain?: string;
      hint?: string;
    };
  }) => {
    if (!canWrite || exploringKey) return;
    const key = opts?.snowballTarget ? `snow:${opts.snowballTarget.companyName}` : opts?.sliceId ? `slice:${opts.sliceId}` : 'next';
    setExploringKey(key);
    try {
      // 勘探已 durable 化：接口立即返回，执行在后台持久化工作流中进行（可取消、进度可见）。
      // 前端按图谱轮次轮询感知完成；中止/取消时轮次不推进，超时后如实引导去主对话看汇报。
      const baseline = frontier?.totalRounds ?? 0;
      await apiRequest<{
        started: boolean;
        runId: string;
        message?: string;
      }>(`/companies/${encodeURIComponent(companyId)}/discovery/frontier/explore`, {
        method: 'POST',
        body: {
          countryCode,
          ...(productName.trim() ? { productName: productName.trim() } : {}),
          ...(opts?.sliceId ? { sliceId: opts.sliceId } : {}),
          sliceCount: opts?.sliceCount ?? 2,
          ...(opts?.snowballTarget ? { snowballTarget: opts.snowballTarget } : {}),
        },
      });
      const deadline = Date.now() + 8 * 60_000;
      let completed: { frontier: MarketDiscoveryFrontier; prospects: ProspectPoolItem[] } | null = null;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        try {
          const qs = new URLSearchParams({
            countryCode,
            ...(productName.trim() ? { productName: productName.trim() } : {}),
          });
          const polled = await apiRequest<{ frontier: MarketDiscoveryFrontier; prospects: ProspectPoolItem[] }>(
            `/companies/${encodeURIComponent(companyId)}/discovery/frontier?${qs.toString()}`,
          );
          if (polled.frontier && polled.frontier.totalRounds > baseline) {
            completed = polled;
            break;
          }
        } catch {
          /* 瞬时网络错误忽略，继续轮询 */
        }
      }
      if (completed) {
        setFrontier(completed.frontier);
        setProspects(completed.prospects);
        setStatusFilter('ACTIVE');
        const fresh = completed.prospects.filter((p) => p.status !== 'DISMISSED' && p.status !== 'PROMOTED').length;
        message.success(`本轮探索完成：候选池已更新（待处理候选 ${fresh} 家，结果已在主对话如实汇报）`);
      } else {
        message.info('探索仍在进行中或已按要求停止：完成后将在主对话如实汇报，候选池会自动更新');
      }
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '探索启动失败');
    } finally {
      setExploringKey(null);
    }
  };

  const handleProspectAction = async (prospect: ProspectPoolItem, action: 'enrich' | 'promote' | 'dismiss' | 'restore') => {
    if (!canWrite || !frontier || busyIds.has(prospect.id)) return;
    setBusyIds((prev) => new Set(prev).add(prospect.id));
    try {
      const res = await apiRequest<{
        frontier: MarketDiscoveryFrontier;
        prospects: ProspectPoolItem[];
        message?: string;
      }>(`/companies/${encodeURIComponent(companyId)}/discovery/frontier/prospects/${encodeURIComponent(prospect.id)}/${action}`, {
        method: 'POST',
        body: { frontierKey: frontier.frontierKey },
      });
      setFrontier(res.frontier);
      setProspects(res.prospects);
      setSelectedIds((prev) => {
        if (!prev.has(prospect.id)) return prev;
        const next = new Set(prev);
        next.delete(prospect.id);
        return next;
      });
      message.success(res.message || '操作已完成');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(prospect.id);
        return next;
      });
    }
  };

  const handleBatchAction = async (action: 'enrich' | 'promote' | 'dismiss' | 'restore') => {
    if (!canWrite || !frontier || batchBusy || selectedIds.size === 0) return;
    setBatchBusy(action);
    try {
      const res = await apiRequest<{
        frontier: MarketDiscoveryFrontier;
        prospects: ProspectPoolItem[];
        succeeded: number;
        failed: number;
        failures?: Array<{ prospectId: string; reason: string }>;
        message?: string;
      }>(`/companies/${encodeURIComponent(companyId)}/discovery/frontier/prospects/batch`, {
        method: 'POST',
        body: {
          frontierKey: frontier.frontierKey,
          action,
          prospectIds: [...selectedIds].slice(0, 30),
        },
      });
      setFrontier(res.frontier);
      setProspects(res.prospects);
      setSelectedIds(new Set());
      if (res.failed > 0) {
        // 部分或全部失败都必须升档呈现：哪几家、什么原因——绿色成功 toast 会让失败静默蒸发。
        const names = (res.failures ?? []).map((f) => {
          const item = res.prospects.find((x) => x.id === f.prospectId);
          return `· ${item?.legalName ?? f.prospectId}：${f.reason}`;
        });
        modal.warning({
          title:
            res.succeeded > 0 ? `批量处理部分失败（成功 ${res.succeeded} 家，失败 ${res.failed} 家）` : `批量处理失败（${res.failed} 家）`,
          content: (
            <div>
              {names.length ? names.map((line) => <div key={line}>{line}</div>) : <div>{res.message || '请逐家重试'}</div>}
              <div style={{ marginTop: 8 }}>失败企业仍留在原状态，可修正后重新批量操作。</div>
            </div>
          ),
        });
      } else {
        message.success(res.message || `批量处理成功 ${res.succeeded} 家`);
      }
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '批量处理失败');
    } finally {
      setBatchBusy(null);
    }
  };

  const openBlueprintEditor = () => {
    if (!frontier?.aiBlueprint) return;
    setBpPositioning(frontier.aiBlueprint.companyPositioningSummary || '');
    setBpDemandChain(frontier.aiBlueprint.demandChainSummary || '');
    setBpCompRules((frontier.aiBlueprint.competitorAndNoiseSignals.competitorIndicators ?? []).join('、'));
    setBpNegTerms((frontier.aiBlueprint.competitorAndNoiseSignals.noiseKeywords ?? []).join('、'));
    setBlueprintOpen(true);
    setEditingBlueprint(true);
  };

  const confirmRecommendMarkets = () => {
    if (!canWrite || recommending) return;
    modal.confirm({
      title: '确认调用 AI 重新推演推荐出口国？',
      content: `将结合当前企业画像、产品「${productName.trim() || frontier?.productName || '主营产品'}」与排除名单调用 AI 重新推演优先目标国。`,
      okText: '确认重新推演',
      cancelText: '取消',
      onOk: () => handleRecommendMarkets(),
    });
  };

  // 批次 D 统一入口（方案 6.1）：自主深度调查——真实进入新调查循环（计划-执行-评估-调整），
  // 与对话入口同一启动服务；相同目标复用由后端保证。调查进度在对话线程中实时可见。
  const handleLaunchInvestigation = async () => {
    if (!canWrite || launchingInvestigation) return;
    setLaunchingInvestigation(true);
    try {
      const prodLabel = productName.trim() || frontier?.productName || '';
      const res = await apiRequest<{ threadId: string; investigationKey: string; reused?: boolean }>(
        `/companies/${encodeURIComponent(companyId)}/investigations`,
        {
          method: 'POST',
          body: {
            goal: `${frontier?.countryNameZh || countryCode}市场找${prodLabel || '主营产品'}买家`,
            countryCode,
            ...(prodLabel ? { productName: prodLabel } : {}),
          },
        },
      );
      // 批次 D 价值交付链最后一米：启动即给直达入口——深链 /?thread= 直通调查线程，
      // 不再让用户自己找「进度见对话线程」说的到底是哪条。
      const threadUrl = `/?thread=${encodeURIComponent(res.threadId)}&company=${encodeURIComponent(companyId)}`;
      // 用户点击即已行动——通知须立即关闭而非残留遮盖目标页内容
      // （antd pauseOnHover 下鼠标停在按钮上倒计时会暂停，不主动 destroy 可长期残留）。
      const toastKey = `investigation-launch-${res.threadId}`;
      const jumpToThread = () => {
        notification.destroy(toastKey);
        navigate(threadUrl);
      };
      notification.success({
        key: toastKey,
        message: res.reused ? '已接入进行中的相同目标调查' : '自主调查已启动',
        description: res.reused
          ? '调查员正在按计划推进，进度与取证过程在线程实时可见。'
          : '调查员正在规划方向——计划、取证、研判全程在线程实时可见。',
        btn: (
          <button type="button" className="rg-btn rg-btn-sm rg-btn-primary" onClick={jumpToThread}>
            查看调查线程
          </button>
        ),
        duration: 8,
        onClick: jumpToThread,
      });
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '启动自主调查失败');
    } finally {
      setLaunchingInvestigation(false);
    }
  };

  const confirmLaunchInvestigation = () => {
    if (!canWrite || launchingInvestigation) return;
    const countryLabel = frontier?.countryNameZh || countryCode;
    const prodLabel = productName.trim() || frontier?.productName || '主营产品';
    modal.confirm({
      title: `确认启动「${countryLabel}」自主深度调查？`,
      content: `调查员将围绕「${prodLabel}」自主规划商业方向、检索取证、深挖线索并研判候选——全程在对话线程实时可见。相同目标正在执行时会自动接入而非重复开启。`,
      okText: '确认启动调查',
      cancelText: '取消',
      onOk: () => handleLaunchInvestigation(),
    });
  };

  const confirmReplanBlueprint = () => {
    if (!canWrite || replanning || Boolean(exploringKey) || loading) return;
    const countryLabel = frontier?.countryNameZh || countryCode;
    const prodLabel = productName.trim() || frontier?.productName || '主营产品';
    modal.confirm({
      title:
        frontier?.aiBlueprint?.generatedBy === 'AI'
          ? `确认重算「${countryLabel}」AI 找客蓝图？`
          : `确认调用 AI 推演「${countryLabel}」找客蓝图？`,
      content: `将围绕产品「${prodLabel}」与目标国「${countryLabel}」调用 AI 推导下游潜在买方画像、原生检索切口与同行排除规则。`,
      okText: '确认推演蓝图',
      cancelText: '取消',
      onOk: () => handleReplanBlueprint(),
    });
  };

  const confirmExploreNext = () => {
    if (!canWrite || Boolean(exploringKey) || loading) return;
    const countryLabel = frontier?.countryNameZh || countryCode;
    const prodLabel = productName.trim() || frontier?.productName || '主营产品';
    const nextSlices = (frontier?.slices ?? [])
      .filter((s) => s.status === 'PENDING')
      .slice(0, 2)
      .map((s) => s.label);
    modal.confirm({
      title:
        frontier && frontier.totalRounds > 0
          ? `确认在「${countryLabel}」探索下一批新方向？`
          : `确认启动「${countryLabel}」第 1 轮 AI 探索？`,
      content: [
        `目标：${countryLabel} · 产品「${prodLabel}」。`,
        nextSlices.length ? `本次将挖掘方向：${nextSlices.join(' + ')}。` : '系统会自动避开已查过的方向，推进下一轮新挖掘。',
        '系统会执行联网搜索、自动避开已见域名，并调用 AI 批量甄别并拦截同行竞争对手。',
      ].join(''),
      okText: '确认开始探索',
      cancelText: '取消',
      onOk: () => handleExplore({ sliceCount: 2 }),
    });
  };

  const confirmSnowball = (item: ProspectPoolItem, mode: 'SNOWBALL_BRAND' | 'SNOWBALL_AWARD' | 'SNOWBALL_LOOKALIKE', modeLabel: string) => {
    if (!canWrite || Boolean(exploringKey)) return;
    modal.confirm({
      title: `确认以「${item.legalName}」为种子执行${modeLabel}？`,
      content: '系统将联网检索与该公司同圈层的海外代理商/合作分包商或同类买方，并调用 AI 研判入池（自动跳过已见域名）。',
      okText: '确认启动裂变',
      cancelText: '取消',
      onOk: () =>
        handleExplore({
          snowballTarget: {
            mode,
            companyName: item.legalName,
            ...(item.domain ? { domain: item.domain } : {}),
            hint: item.summary,
          },
        }),
    });
  };

  const confirmBatchAction = (action: 'enrich' | 'promote' | 'dismiss' | 'restore') => {
    if (!canWrite || !frontier || batchBusy || selectedIds.size === 0) return;
    const count = Math.min(selectedIds.size, 30);
    const meta: Record<typeof action, { title: string; content: string; okText: string }> = {
      enrich: {
        title: `确认批量深挖验真 ${count} 家企业？`,
        content: '系统将逐家抓取目标企业官网、核验邮局/法人库并调用 AI 复核真实需求与破冰切入点。',
        okText: '确认批量深挖',
      },
      promote: {
        title: `确认将 ${count} 家候选导入正式客户工作台？`,
        content: '导入后将自动为这些企业编译单客 AI 作业档案并接入后续开发与托管流程。',
        okText: '确认批量导入',
      },
      dismiss: {
        title: `确认将 ${count} 家企业永久排重？`,
        content: '排重后将移入「永久排重」列表，后续探索自动跳过（可随时在永久排重页签中恢复）。',
        okText: '确认排重',
      },
      restore: {
        title: `确认恢复 ${count} 家企业为有效候选？`,
        content: '恢复后将重新回到「有效候选」列表中。',
        okText: '确认恢复',
      },
    };
    modal.confirm({
      title: meta[action].title,
      content: meta[action].content,
      okText: meta[action].okText,
      cancelText: '取消',
      onOk: () => handleBatchAction(action),
    });
  };

  const handleSaveBlueprint = async (clear = false) => {
    if (!canWrite || !frontier || savingBlueprint) return;
    setSavingBlueprint(true);
    try {
      const splitTerms = (text: string) =>
        text
          .split(/[,，、\n]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      const res = await apiRequest<{ frontier: MarketDiscoveryFrontier; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/discovery/frontier/blueprint`,
        {
          method: 'PUT',
          body: clear
            ? { frontierKey: frontier.frontierKey, clear: true }
            : {
                frontierKey: frontier.frontierKey,
                companyPositioning: bpPositioning.trim(),
                demandChainSummary: bpDemandChain.trim(),
                competitorExclusionRules: splitTerms(bpCompRules),
                competitorNegativeTerms: splitTerms(bpNegTerms),
              },
        },
      );
      setFrontier(res.frontier);
      setEditingBlueprint(false);
      message.success(res.message || (clear ? '已清空蓝图' : '已保存蓝图口径'));
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '保存蓝图失败');
    } finally {
      setSavingBlueprint(false);
    }
  };

  const visibleSlices = useMemo(() => {
    if (!frontier) return [];
    if (dimFilter === 'ALL') return frontier.slices;
    if (dimFilter === 'SNOWBALL') return frontier.slices.filter((s) => s.dimension.startsWith('SNOWBALL_'));
    return frontier.slices.filter((s) => s.dimension === dimFilter);
  }, [frontier, dimFilter]);

  const statusCounts = useMemo(() => {
    const counts = { ACTIVE: 0, NEW: 0, ENRICHED: 0, PROMOTED: 0, DISMISSED: 0 };
    for (const item of prospects) {
      counts[item.status] += 1;
      if (item.status !== 'DISMISSED') counts.ACTIVE += 1;
    }
    return counts;
  }, [prospects]);

  const filteredProspects = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return prospects
      .filter((item) => {
        if (statusFilter === 'ACTIVE' && item.status === 'DISMISSED') return false;
        if (statusFilter !== 'ACTIVE' && item.status !== statusFilter) return false;
        if (onlyWithDomain && !item.domain) return false;
        if (sliceFilter !== 'ALL' && item.sliceId !== sliceFilter) return false;
        if (q) {
          const hay = [
            item.legalName,
            item.domain,
            item.city,
            item.summary,
            item.aiBuyerCategory,
            item.aiDemandReason,
            item.aiOutreachAngle,
            item.sliceLabel,
            item.lei,
            ...(item.discoveredEmails ?? []),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const reviewedDelta = Number(isAiReviewed(b)) - Number(isAiReviewed(a));
        if (sortBy === 'round') return b.discoveryRound - a.discoveryRound || reviewedDelta || b.matchScore - a.matchScore;
        if (sortBy === 'match') return reviewedDelta || b.matchScore - a.matchScore || b.authorityScore - a.authorityScore;
        if (sortBy === 'authority') return b.authorityScore - a.authorityScore || reviewedDelta || b.matchScore - a.matchScore;
        const scoreA =
          Number(isAiReviewed(a)) * 1000 +
          a.matchScore * 0.55 +
          a.authorityScore * 0.45 +
          (a.domain ? 8 : 0) +
          (a.discoveredEmails?.length ? 6 : 0);
        const scoreB =
          Number(isAiReviewed(b)) * 1000 +
          b.matchScore * 0.55 +
          b.authorityScore * 0.45 +
          (b.domain ? 8 : 0) +
          (b.discoveredEmails?.length ? 6 : 0);
        return scoreB - scoreA;
      });
  }, [prospects, statusFilter, onlyWithDomain, sliceFilter, searchText, sortBy]);

  const exploredSliceCount = frontier ? frontier.slices.filter((s) => s.status !== 'PENDING').length : 0;
  const totalSliceCount = frontier?.slices.length ?? 0;
  const coveragePct = totalSliceCount ? Math.round((exploredSliceCount / totalSliceCount) * 100) : 0;
  const totalSkippedDupes = frontier ? frontier.recentRounds.reduce((sum, r) => sum + r.duplicateSkippedCount, 0) : 0;

  return (
    <section className="pe-shell" aria-label="全球买家探索与潜在客户池">
      {/* 顶部控制条 */}
      <header className="pe-header">
        <div className="pe-header-left">
          <div className="pe-title-row">
            <h2>AI 需求推演与全球买家探索</h2>
            {frontier ? (
              <>
                <span className="pe-tag pe-tag-t1">
                  {frontier.aiBlueprint?.generatedBy === 'AI' ? 'AI 自主需求蓝图' : PRODUCT_OFFERING_MODE_LABELS[frontier.offeringMode]}
                </span>
                <span className="pe-tag">{frontier.languageName}</span>
                <span className="pe-tag">{frontier.productName}</span>
              </>
            ) : null}
          </div>
          <p className="pe-subtitle">
            不限预设行业：AI 根据完整企业画像与产品自主推导下游潜在需求客户画像与当地原生检索切口，搜前自动避开已见域名，入池前由 AI
            批量甄别并拦截同行竞争对手与无关企业。
          </p>
        </div>

        <div className="pe-header-actions">
          <div className="pe-product-switcher">
            <input
              type="text"
              list={`pe-products-${companyId}`}
              className="pe-product-input"
              aria-label="选择或输入要找客的产品/行业"
              placeholder="输入任意产品或行业名…"
              value={productDraft}
              onChange={(e) => setProductDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  setProductName(productDraft.trim());
                  setSliceFilter('ALL');
                  setExpandedId(null);
                }
              }}
            />
            <datalist id={`pe-products-${companyId}`}>
              {productOptions.map((opt) => (
                <option key={opt} value={opt} />
              ))}
            </datalist>
            {productDraft.trim() !== productName.trim() ? (
              <button
                type="button"
                className="rg-btn rg-btn-sm"
                onClick={() => {
                  setProductName(productDraft.trim());
                  setSliceFilter('ALL');
                  setExpandedId(null);
                }}
              >
                切换产品
              </button>
            ) : null}
          </div>
          <Select
            showSearch
            aria-label="搜索并切换全球 248 个目标国家"
            placeholder="搜索全球 248 国…"
            style={{ minWidth: 210 }}
            value={countryCode}
            options={groupedCountryOptions}
            filterOption={(input, option) => {
              const q = input.trim().toLowerCase();
              if (!q) return true;
              const opt = option as { searchText?: string; label?: string; value?: string } | undefined;
              return Boolean(
                opt?.searchText?.includes(q) ||
                  String(opt?.label ?? '')
                    .toLowerCase()
                    .includes(q) ||
                  String(opt?.value ?? '')
                    .toLowerCase()
                    .includes(q),
              );
            }}
            onChange={(nextCode) => {
              setCountryCode(String(nextCode).toUpperCase());
              setSliceFilter('ALL');
              setExpandedId(null);
            }}
          />
          {canWrite && onAddCountryToPortfolio && !portfolioCodeSet.has(countryCode) ? (
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              disabled={addingToPortfolio}
              title="将当前探索的国家纳入你的全球目标市场清单，自动托管也会跟进该国"
              onClick={async () => {
                setAddingToPortfolio(true);
                try {
                  await onAddCountryToPortfolio(countryCode);
                } finally {
                  setAddingToPortfolio(false);
                }
              }}
            >
              {addingToPortfolio ? '加入中…' : '+ 加入目标清单'}
            </button>
          ) : null}
          {canWrite ? (
            <>
              <button
                type="button"
                className="rg-btn rg-btn-sm"
                disabled={replanning || Boolean(exploringKey) || loading}
                onClick={confirmReplanBlueprint}
              >
                {replanning ? 'AI 推演中…' : frontier?.aiBlueprint?.generatedBy === 'AI' ? '重算 AI 蓝图' : 'AI 推演找客蓝图'}
              </button>
              <button
                type="button"
                className="rg-btn rg-btn-sm rg-btn-primary"
                disabled={Boolean(exploringKey) || loading}
                onClick={confirmExploreNext}
              >
                {exploringKey === 'next'
                  ? '正在 AI 探索与研判…'
                  : frontier && frontier.totalRounds > 0
                    ? '探索下一批新方向'
                    : '开始第 1 轮 AI 探索'}
              </button>
              <button
                type="button"
                className="rg-btn rg-btn-sm rg-btn-primary"
                disabled={launchingInvestigation}
                onClick={confirmLaunchInvestigation}
                title="新调查循环：调查员自主规划-取证-深挖-研判，进度实时可见"
              >
                {launchingInvestigation ? '正在启动…' : '自主深度调查'}
              </button>
            </>
          ) : null}
        </div>
      </header>

      {/* AI 跨行业推荐出口国快切条（独立使用时展示；当上方已挂统一全球市场组合栏时隐藏避免重复） */}
      {!hideOpportunityStrip && opportunities && opportunities.recommendedMarkets.length > 0 ? (
        <div className="pe-opp-strip">
          <div className="pe-opp-head">
            <span className="pe-opp-title">AI 按企业画像推荐优先市场{opportunities.generatedBy === 'AI' ? '' : '（默认基线）'}：</span>
            <div className="pe-opp-chips">
              {opportunities.recommendedMarkets.map((m) => {
                const active = m.countryCode === countryCode;
                const diffText = m.entryDifficulty === 'EASY' ? '首单快' : m.entryDifficulty === 'HARD' ? '高壁垒' : '均衡';
                return (
                  <button
                    key={m.countryCode}
                    type="button"
                    className={`pe-opp-chip${active ? ' active' : ''}`}
                    title={`${m.whyThisMarket}｜重点买方：${m.idealBuyerTypes.join('、')}｜切入：${m.firstOrderStrategy}`}
                    onClick={() => {
                      setCountryCode(m.countryCode);
                      setSliceFilter('ALL');
                      setExpandedId(null);
                    }}
                  >
                    <strong>{m.countryNameZh}</strong>
                    <span className="pe-opp-score">{m.fitScore}分</span>
                    <span className="pe-opp-diff">{diffText}</span>
                  </button>
                );
              })}
            </div>
            {canWrite ? (
              <button type="button" className="pe-dim-tab" disabled={recommending} onClick={confirmRecommendMarkets}>
                {recommending ? 'AI 推演中…' : 'AI 重新推演选国'}
              </button>
            ) : null}
          </div>
          <p className="pe-opp-summary">{opportunities.companySummary}</p>
        </div>
      ) : null}

      {/* 铅字指标条 */}
      {frontier ? (
        <div className="pe-metrics">
          <div className="pe-metric-cell">
            <span className="pe-metric-label">已找过的方向占比</span>
            <div className="pe-metric-value-row">
              <span className="pe-metric-value pe-metric-accent">
                {exploredSliceCount}/{totalSliceCount}
              </span>
              <span className="pe-metric-sub">
                {coveragePct}% · 已执行 {frontier.totalRounds} 轮
              </span>
            </div>
            <div className="pe-progress-track">
              <div className="pe-progress-fill" style={{ width: `${coveragePct}%` }} />
            </div>
          </div>

          <div className="pe-metric-cell">
            <span className="pe-metric-label">AI 研判有效潜在客户</span>
            <div className="pe-metric-value-row">
              <span className="pe-metric-value">{frontier.totalUniqueProspects}</span>
              <span className="pe-metric-sub">
                跳重 {totalSkippedDupes}
                {(frontier.aiFilteredOutCount ?? 0) > 0 ? ` · AI 拦截同行/无关 ${frontier.aiFilteredOutCount}` : ''}
              </span>
            </div>
          </div>

          <div className="pe-metric-cell">
            <span className="pe-metric-label">官网 / 邮局已验活</span>
            <div className="pe-metric-value-row">
              <span className="pe-metric-value">{frontier.verifiedDomainCount}</span>
              <span className="pe-metric-sub">
                占比 {frontier.totalUniqueProspects ? Math.round((frontier.verifiedDomainCount / frontier.totalUniqueProspects) * 100) : 0}%
              </span>
            </div>
          </div>

          <div className="pe-metric-cell">
            <span className="pe-metric-label">深挖验真 / 已入客户台</span>
            <div className="pe-metric-value-row">
              <span className="pe-metric-value">
                {frontier.enrichedCount} / {frontier.promotedCount}
              </span>
              <span className="pe-metric-sub">按需深挖 · 零算力浪费</span>
            </div>
          </div>

          <div className="pe-metric-cell">
            <span className="pe-metric-label">已见域名自动避重库</span>
            <div className="pe-metric-value-row">
              <span className="pe-metric-value">{frontier.seenDomains.length}</span>
              <span className="pe-metric-sub">全球法人库已翻至第 {frontier.gleifPageCursor} 页</span>
            </div>
          </div>
        </div>
      ) : null}

      {/* AI 需求客户蓝图（展示 AI 对本企业与目标国下游需求链的独立推理，支持人工微调与清空重算） */}
      {frontier?.aiBlueprint ? (
        <div className="pe-blueprint-section">
          <div className="pe-section-bar">
            <div className="pe-section-title-group">
              <h3 className="pe-section-title">
                AI 潜在需求客户蓝图（{frontier.countryNameZh} · {frontier.aiBlueprint.buyerArchetypes.length} 类下游买方画像）
              </h3>
              <button type="button" className="pe-dim-tab" onClick={() => setBlueprintOpen((v) => !v)}>
                {blueprintOpen ? '收起蓝图' : '展开蓝图'}
              </button>
              {canWrite ? (
                <button
                  type="button"
                  className="pe-dim-tab"
                  onClick={() => (editingBlueprint ? setEditingBlueprint(false) : openBlueprintEditor())}
                >
                  {editingBlueprint ? '取消编辑' : '微调蓝图口径'}
                </button>
              ) : null}
            </div>
            {frontier.aiBlueprint.competitorAndNoiseSignals.competitorIndicators.length > 0 ? (
              <span className="pe-metric-sub">
                AI 自动排除同行特征：{frontier.aiBlueprint.competitorAndNoiseSignals.competitorIndicators.slice(0, 3).join(' / ')}
              </span>
            ) : null}
          </div>
          {blueprintOpen ? (
            editingBlueprint ? (
              <form
                className="pe-blueprint-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveBlueprint(false);
                }}
              >
                <label className="pe-bp-field">
                  <span>我方产品与交付定位</span>
                  <textarea rows={2} value={bpPositioning} onChange={(e) => setBpPositioning(e.target.value)} />
                </label>
                <label className="pe-bp-field">
                  <span>下游需求链与采购场景逻辑</span>
                  <textarea rows={2} value={bpDemandChain} onChange={(e) => setBpDemandChain(e.target.value)} />
                </label>
                <div className="pe-bp-grid">
                  <label className="pe-bp-field">
                    <span>自动拦截同行特征（顿号或逗号分隔）</span>
                    <input value={bpCompRules} onChange={(e) => setBpCompRules(e.target.value)} />
                  </label>
                  <label className="pe-bp-field">
                    <span>排除干扰词（顿号或逗号分隔）</span>
                    <input value={bpNegTerms} onChange={(e) => setBpNegTerms(e.target.value)} />
                  </label>
                </div>
                <div className="pe-filter-group">
                  <button type="submit" className="rg-btn rg-btn-sm rg-btn-primary" disabled={savingBlueprint}>
                    {savingBlueprint ? '保存中…' : '保存蓝图口径'}
                  </button>
                  <Popconfirm
                    title="确认清空当前 AI 蓝图口径？"
                    description="清空后可点击「AI 推演找客蓝图」按最新资料重新生成。"
                    okText="确认清空"
                    cancelText="取消"
                    onConfirm={() => void handleSaveBlueprint(true)}
                  >
                    <button type="button" className="rg-btn rg-btn-sm" disabled={savingBlueprint}>
                      清空蓝图以便重算
                    </button>
                  </Popconfirm>
                  <button type="button" className="rg-btn rg-btn-sm" onClick={() => setEditingBlueprint(false)}>
                    取消
                  </button>
                </div>
              </form>
            ) : (
              <>
                <div className="pe-blueprint-summary">
                  <span>
                    <strong>我方定位：</strong>
                    {frontier.aiBlueprint.companyPositioningSummary}
                  </span>
                  <span>
                    <strong>需求逻辑：</strong>
                    {frontier.aiBlueprint.demandChainSummary}
                  </span>
                </div>
                <div className="pe-archetype-grid">
                  {frontier.aiBlueprint.buyerArchetypes.map((arch) => (
                    <div key={arch.id} className="pe-archetype-card">
                      <div className="pe-archetype-head">
                        <strong>{arch.roleName}</strong>
                        <span className="pe-tag pe-tag-t1">{AI_BUYER_ARCHETYPE_CATEGORY_LABELS[arch.category] ?? arch.category}</span>
                      </div>
                      <p className="pe-archetype-why">{arch.whyTheyBuy}</p>
                      <p className="pe-archetype-angle">
                        <span>适配体量：{arch.buyerTier}</span> · <span>切入：{arch.outreachAngle}</span>
                      </p>
                    </div>
                  ))}
                </div>
              </>
            )
          ) : null}
        </div>
      ) : null}

      {/* 三维勘探切片矩阵 */}
      {frontier ? (
        <div className="pe-frontier-section">
          <div className="pe-section-bar">
            <div className="pe-section-title-group">
              <h3 className="pe-section-title">找买家方向地图（点一个方向看详情，确认后开始挖掘）</h3>
              <button type="button" className="pe-dim-tab" onClick={() => setMatrixOpen((v) => !v)}>
                {matrixOpen ? '收起方向地图' : `展开方向地图 (${frontier.slices.length})`}
              </button>
            </div>
            {matrixOpen ? (
              <div className="pe-dim-tabs" role="tablist" aria-label="按维度筛选探索方向">
                {DIM_FILTER_TABS.map((tab) => {
                  const count =
                    tab.key === 'ALL'
                      ? frontier.slices.length
                      : tab.key === 'SNOWBALL'
                        ? frontier.slices.filter((s) => s.dimension.startsWith('SNOWBALL_')).length
                        : frontier.slices.filter((s) => s.dimension === tab.key).length;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      aria-selected={dimFilter === tab.key}
                      className={`pe-dim-tab${dimFilter === tab.key ? ' active' : ''}`}
                      onClick={() => setDimFilter(tab.key)}
                    >
                      {tab.label} ({count})
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          {matrixOpen ? (
            <>
              <div className="pe-slice-grid">
                {visibleSlices.map((slice: DiscoveryFrontierSlice) => {
                  const busy = exploringKey === `slice:${slice.id}`;
                  const isSelected = selectedSliceId === slice.id;
                  return (
                    <button
                      key={slice.id}
                      type="button"
                      className={`pe-slice-btn ${slice.status.toLowerCase()}${isSelected ? ' is-selected' : ''}${busy ? ' is-loading' : ''}`}
                      aria-pressed={isSelected}
                      title={`点击查看详情（不会立即运行 AI）｜${FRONTIER_SLICE_DIMENSION_LABELS[slice.dimension]}：${slice.queryHint}`}
                      onClick={() => setSelectedSliceId((prev) => (prev === slice.id ? null : slice.id))}
                    >
                      <div className="pe-slice-top">
                        <span className="pe-slice-name">
                          <span
                            className={`pe-dot ${
                              slice.status === 'PENDING'
                                ? 'pe-dot-pending'
                                : slice.status === 'EXPLORED'
                                  ? 'pe-dot-explored'
                                  : 'pe-dot-exhausted'
                            }`}
                          />
                          <span>{slice.label}</span>
                        </span>
                        <span className={`pe-slice-stat${slice.newProspectsFound > 0 ? ' pe-slice-stat-hit' : ''}`}>
                          {busy
                            ? '挖掘中…'
                            : slice.status === 'PENDING'
                              ? FRONTIER_SLICE_STATUS_LABELS.PENDING
                              : `R${slice.roundExplored ?? 1} · +${slice.newProspectsFound}`}
                        </span>
                      </div>
                      <div className="pe-slice-sub">{slice.sublabel}</div>
                    </button>
                  );
                })}
              </div>

              {(() => {
                const picked = frontier.slices.find((s) => s.id === selectedSliceId);
                if (!picked) return null;
                const pickedBusy = exploringKey === `slice:${picked.id}`;
                return (
                  <div className="pe-slice-confirm-bar" role="region" aria-label="已选方向的操作确认">
                    <div className="pe-slice-confirm-info">
                      <div className="pe-slice-confirm-head">
                        <span className="pe-tag pe-tag-t1">{FRONTIER_SLICE_DIMENSION_LABELS[picked.dimension] ?? picked.dimension}</span>
                        <strong>{picked.label}</strong>
                        <span className="pe-metric-sub">
                          {picked.status === 'PENDING'
                            ? '待探索'
                            : `已在第 ${picked.roundExplored ?? 1} 轮找到 ${picked.newProspectsFound} 家候选`}
                        </span>
                      </div>
                      <p className="pe-slice-confirm-hint">检索方向：{picked.queryHint}</p>
                    </div>
                    <div className="pe-filter-group">
                      {picked.newProspectsFound > 0 ? (
                        <button type="button" className="rg-btn rg-btn-sm" onClick={() => setSliceFilter(picked.id)}>
                          筛选下方 {picked.newProspectsFound} 家候选
                        </button>
                      ) : null}
                      {canWrite ? (
                        <button
                          type="button"
                          className="rg-btn rg-btn-sm rg-btn-primary"
                          disabled={Boolean(exploringKey)}
                          onClick={() => void handleExplore({ sliceId: picked.id, sliceCount: 1 })}
                        >
                          {pickedBusy ? '正在定向挖掘…' : picked.status === 'PENDING' ? '确认定向挖掘该方向' : '确认再挖一轮该方向'}
                        </button>
                      ) : null}
                      <button type="button" className="pe-dim-tab" onClick={() => setSelectedSliceId(null)}>
                        取消选中
                      </button>
                    </div>
                  </div>
                );
              })()}
            </>
          ) : null}

          {frontier.recentRounds.length > 0 ? (
            <div className="pe-rounds-bar">
              <span>近期探索留痕：</span>
              {frontier.recentRounds.slice(0, 5).map((r) => (
                <span key={r.round} className="pe-round-chip">
                  <strong>R{r.round}</strong>
                  <span>{r.sliceLabels.join(' + ')}</span>
                  <span>
                    +{r.newProspectsCount} 合格客户 · 跳重 {r.duplicateSkippedCount}
                    {(r.aiFilteredCount ?? 0) > 0 ? ` · AI拦截 ${r.aiFilteredCount}` : ''}
                    {r.negativeDomainsApplied > 0 ? ` · 避重 ${r.negativeDomainsApplied} 域名` : ''}
                  </span>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 潜在客户候选池台账 */}
      <div className="pe-pool-section">
        <div className="pe-toolbar">
          <div className="pe-filter-group">
            {(
              [
                ['ACTIVE', `有效候选 (${statusCounts.ACTIVE})`],
                ['NEW', `待深挖 (${statusCounts.NEW})`],
                ['ENRICHED', `已深挖验真 (${statusCounts.ENRICHED})`],
                ['PROMOTED', `已入客户台 (${statusCounts.PROMOTED})`],
                ['DISMISSED', `永久排重 (${statusCounts.DISMISSED})`],
              ] as Array<[PoolStatusFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`pe-dim-tab${statusFilter === key ? ' active' : ''}`}
                onClick={() => setStatusFilter(key)}
              >
                {label}
              </button>
            ))}
            <button type="button" className={`pe-dim-tab${onlyWithDomain ? ' active' : ''}`} onClick={() => setOnlyWithDomain((v) => !v)}>
              仅看带官网
            </button>
          </div>

          <div className="pe-filter-group">
            {frontier && frontier.slices.some((s) => s.newProspectsFound > 0) ? (
              <select
                className="pe-scope-select"
                aria-label="按来源方向过滤"
                value={sliceFilter}
                onChange={(e) => setSliceFilter(e.target.value)}
              >
                <option value="ALL">全部来源方向</option>
                {frontier.slices
                  .filter((s) => s.newProspectsFound > 0)
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label} (+{s.newProspectsFound})
                    </option>
                  ))}
              </select>
            ) : null}
            <select
              className="pe-scope-select"
              aria-label="候选池排序方式"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as PoolSortKey)}
            >
              <option value="composite">综合优先排序</option>
              <option value="round">按最新发现轮次</option>
              <option value="match">按产品匹配分</option>
              <option value="authority">按权威核验分</option>
            </select>
            <input
              type="search"
              className="pe-search-input"
              placeholder="搜索企业名 / 域名 / 城市 / 邮箱…"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
        </div>

        {canWrite && selectedIds.size > 0 ? (
          <div className="pe-batch-bar" role="region" aria-label="批量操作候选客户">
            <strong>已选中 {selectedIds.size} 家</strong>
            <div className="pe-filter-group">
              {statusFilter !== 'DISMISSED' ? (
                <>
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm"
                    disabled={Boolean(batchBusy)}
                    onClick={() => confirmBatchAction('enrich')}
                  >
                    {batchBusy === 'enrich' ? '批量深挖中…' : '批量深挖验真'}
                  </button>
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm rg-btn-primary"
                    disabled={Boolean(batchBusy)}
                    onClick={() => confirmBatchAction('promote')}
                  >
                    {batchBusy === 'promote' ? '批量导入中…' : '批量入客户台'}
                  </button>
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm"
                    disabled={Boolean(batchBusy)}
                    onClick={() => confirmBatchAction('dismiss')}
                  >
                    {batchBusy === 'dismiss' ? '排重中…' : '批量排重'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="rg-btn rg-btn-sm rg-btn-primary"
                  disabled={Boolean(batchBusy)}
                  onClick={() => confirmBatchAction('restore')}
                >
                  {batchBusy === 'restore' ? '恢复中…' : '批量恢复候选'}
                </button>
              )}
              <button type="button" className="pe-dim-tab" onClick={() => setSelectedIds(new Set())}>
                取消勾选
              </button>
            </div>
          </div>
        ) : null}

        {loading ? (
          <div className="pe-empty">
            <h4>正在加载该国的探索进展与候选池…</h4>
          </div>
        ) : loadError ? (
          <div className="pe-empty">
            <h4>加载该国探索数据失败</h4>
            <p>{loadError}</p>
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => void loadFrontier()}>
              重新加载
            </button>
          </div>
        ) : filteredProspects.length === 0 ? (
          <div className="pe-empty">
            <h4>{prospects.length === 0 ? `${frontier?.countryNameZh ?? countryCode} 候选池尚未开挖` : '当前筛选条件下暂无匹配企业'}</h4>
            <p>
              {prospects.length === 0
                ? '点击下方按钮自动启动第 1 轮探索，系统会并行扫描买方层级与地域工业带，自动避开已查过的方向，并把带官网和可收信邮箱的真实企业沉淀进此台账。'
                : '可切换上方状态标签、清空搜索词，或点击「探索下一批新方向」继续挖掘全新买方。'}
            </p>
            {prospects.length === 0 && canWrite ? (
              <button
                type="button"
                className="rg-btn rg-btn-sm rg-btn-primary"
                disabled={Boolean(exploringKey)}
                onClick={confirmExploreNext}
              >
                {exploringKey ? '正在探索…' : '开始第 1 轮全球买家探索'}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="pe-table-wrap">
            <table className="pe-table">
              <thead>
                <tr>
                  {canWrite ? (
                    <th className="pe-check-col">
                      <input
                        type="checkbox"
                        aria-label="全选本页候选企业"
                        checked={(() => {
                          const pageSlice = filteredProspects.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
                          return pageSlice.length > 0 && pageSlice.every((it) => selectedIds.has(it.id));
                        })()}
                        onChange={(e) => {
                          const pageSlice = filteredProspects.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
                          setSelectedIds((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) {
                              for (const it of pageSlice) next.add(it.id);
                            } else {
                              for (const it of pageSlice) next.delete(it.id);
                            }
                            return next;
                          });
                        }}
                      />
                    </th>
                  ) : null}
                  <th>潜在客户与官方入口</th>
                  <th>发现路径（来源方向）</th>
                  <th>权威与可触达信号</th>
                  <th className="pe-num">匹配 / 权威</th>
                  <th className="pe-ops">单客动作</th>
                </tr>
              </thead>
              <tbody>
                {filteredProspects.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((item) => {
                  const expanded = expandedId === item.id;
                  const webLink = safeHref(item.websiteUrl || (item.domain ? `https://${item.domain}` : undefined));
                  const srcLink = safeHref(item.sourceUrl);
                  const portalLink = safeHref(item.supplierPortalUrl);
                  const rowBusy = busyIds.has(item.id);
                  const isSnowballing = exploringKey === `snow:${item.legalName}`;
                  const isChecked = selectedIds.has(item.id);

                  return (
                    <Fragment key={item.id}>
                      <tr
                        className="pe-row-clickable"
                        onClick={(ev) => {
                          const el = ev.target as HTMLElement | null;
                          if (el?.closest('button, a, input, select, label')) return;
                          setExpandedId(expanded ? null : item.id);
                        }}
                      >
                        {canWrite ? (
                          <td className="pe-check-col">
                            <input
                              type="checkbox"
                              aria-label={`选择 ${item.legalName}`}
                              checked={isChecked}
                              onChange={(e) => {
                                setSelectedIds((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(item.id);
                                  else next.delete(item.id);
                                  return next;
                                });
                              }}
                            />
                          </td>
                        ) : null}
                        <td>
                          <div className="pe-company-cell">
                            <div className="pe-company-head">
                              <span className="pe-round-tag">R{item.discoveryRound}</span>
                              <button type="button" className="pe-company-name" onClick={() => setExpandedId(expanded ? null : item.id)}>
                                {item.legalName}
                              </button>
                              {item.aiBuyerCategory ? <span className="pe-tag pe-tag-t1">{item.aiBuyerCategory}</span> : null}
                              {item.aiQualificationStage === 'WEBSITE_DEEP_AI' ? <span className="pe-tag pe-tag-ok">官网深核</span> : null}
                              {webLink && item.domain ? (
                                <a className="pe-domain-link" href={webLink} target="_blank" rel="noreferrer noopener">
                                  {item.domain}
                                </a>
                              ) : null}
                              {item.city ? <span className="pe-metric-sub">{item.city}</span> : null}
                            </div>
                            <div className="pe-company-summary">
                              {item.aiDemandReason ? (
                                <>
                                  <strong className="pe-ai-reason-label">AI 需求研判：</strong>
                                  {item.aiDemandReason}
                                  {item.aiEvidenceQuote ? (
                                    <blockquote className="pe-evidence-quote" title="逐字摘自取证原文，服务端已校验">
                                      「{item.aiEvidenceQuote}」
                                    </blockquote>
                                  ) : null}
                                </>
                              ) : (
                                <>
                                  <strong className="pe-ai-reason-label pe-raw-label">检索摘录（未经 AI 研判）：</strong>
                                  {item.summary}
                                </>
                              )}
                            </div>
                            {/* 批次 E（方案批次 E 完成标志）：证据/缺口/下一动作三要素透出——每个优先对象都有据可查、有缺诚实、有路可走 */}
                            {item.qualification?.evidence || item.qualification?.gaps?.length || item.qualification?.nextStepHint ? (
                              <div className="pe-qualification-trail">
                                {item.qualification?.evidence
                                  ? Object.entries(item.qualification.evidence)
                                      .slice(0, 3)
                                      .map(([dim, quote]) => (
                                        <div key={dim} className="pe-trail-line" title={`${dim}逐字证据`}>
                                          <span className="pe-trail-dim">{dim}</span>
                                          <span className="pe-trail-quote">「{quote.length > 80 ? quote.slice(0, 80) + '…' : quote}」</span>
                                        </div>
                                      ))
                                  : null}
                                {item.qualification?.gaps?.length ? (
                                  <div className="pe-trail-line pe-trail-gap" title="诚实缺口——待核实项，不编造">
                                    <span className="pe-trail-dim">缺口</span>
                                    <span className="pe-trail-quote">{item.qualification.gaps.slice(0, 2).join('；')}</span>
                                  </div>
                                ) : null}
                                {item.qualification?.nextStepHint ? (
                                  <div className="pe-trail-line pe-trail-next" title="服务端派生的下一动作">
                                    <span className="pe-trail-dim">下一步</span>
                                    <span className="pe-trail-quote">{item.qualification.nextStepHint}</span>
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                            {item.discoveredEmails?.length || item.discoveredPhones?.length || portalLink || item.lei ? (
                              <div className="pe-contact-strip">
                                {item.lei ? <code>法人码 {item.lei}</code> : null}
                                {item.discoveredEmails?.slice(0, 2).map((em) => <code key={em}>{em}</code>)}
                                {item.discoveredPhones?.slice(0, 2).map((ph) => (
                                  <code key={ph} title="公开电话/Zalo（越南等市场电话文化优先于邮箱）">
                                    ☎ {ph}
                                  </code>
                                ))}
                                {portalLink ? (
                                  <a className="pe-domain-link" href={portalLink} target="_blank" rel="noreferrer noopener">
                                    供应商/采购入口
                                  </a>
                                ) : null}
                              </div>
                            ) : null}
                            {/* 升级通道诚实闭环三态：联络专项调查进行中/公开渠道不可得/调查未竟——
                                与「从未调查」视觉可辨，静默才是事故。 */}
                            {!item.discoveredEmails?.length && !item.discoveredPhones?.length ? (
                              item.contactInvestigationOutcome === 'UNAVAILABLE' ? (
                                <div className="pe-contact-strip">
                                  <span className="pe-tag pe-tag-muted" title="联络专项调查已穷尽公开渠道">
                                    公开渠道不可得·已专项调查
                                  </span>
                                </div>
                              ) : item.contactInvestigationOutcome === 'INCONCLUSIVE' ? (
                                <div className="pe-contact-strip">
                                  <span className="pe-tag pe-tag-muted" title="联络专项调查中断或预算耗尽，未竟全功">
                                    联络调查未竟·可人工介入
                                  </span>
                                </div>
                              ) : item.contactInvestigationAt && !item.contactInvestigationOutcome ? (
                                <div className="pe-contact-strip">
                                  <span className="pe-tag" title="联络专项调查自主体正在挖掘该企业的公开联络渠道">
                                    联络专项调查中…
                                  </span>
                                </div>
                              ) : null
                            ) : null}
                          </div>
                        </td>

                        <td>
                          <div className="pe-slice-col">
                            <span className="pe-tag">
                              {FRONTIER_SLICE_DIMENSION_LABELS[item.sliceDimension as FrontierSliceDimension] ?? item.sliceDimension}
                            </span>
                            <span>{item.sliceLabel}</span>
                            {item.snowballFrom ? <span className="pe-metric-sub">雪球源自：{item.snowballFrom}</span> : null}
                            {srcLink ? (
                              <a className="pe-domain-link" href={srcLink} target="_blank" rel="noreferrer noopener">
                                {item.sourceName}
                              </a>
                            ) : (
                              <span className="pe-metric-sub">{item.sourceName}</span>
                            )}
                          </div>
                        </td>

                        <td>
                          <div className="pe-signals-col">
                            <span className={`pe-tag ${item.sourceTier === 'T1_OFFICIAL' ? 'pe-tag-t1' : ''}`}>
                              {BUYER_SOURCE_TIER_LABELS[item.sourceTier]}
                            </span>
                            {item.mxVerified === true ? (
                              <span className="pe-tag pe-tag-ok">
                                域名有 MX，邮箱待核实{item.mailProvider ? `·${item.mailProvider}` : ''}
                              </span>
                            ) : item.mxVerified === false ? (
                              <span className="pe-tag pe-tag-muted">暂无邮局记录</span>
                            ) : null}
                            {item.httpAlive === true ? <span className="pe-tag pe-tag-ok">官网存活</span> : null}
                            {item.status === 'PROMOTED' ? (
                              <span className="pe-tag pe-tag-seal">{PROSPECT_POOL_STATUS_LABELS.PROMOTED}</span>
                            ) : item.status === 'ENRICHED' ? (
                              <span className="pe-tag pe-tag-ok">{PROSPECT_POOL_STATUS_LABELS.ENRICHED}</span>
                            ) : item.status === 'DISMISSED' ? (
                              <span className="pe-tag pe-tag-muted">{PROSPECT_POOL_STATUS_LABELS.DISMISSED}</span>
                            ) : null}
                          </div>
                        </td>

                        <td className="pe-num">
                          <div className="pe-score-stack">
                            {isAiReviewed(item) ? (
                              <>
                                {/* 批次 B：分数以服务端统一视图 displayScore 为权威——fallback 裸分仅兼容期 */}
                                <span>匹配 {item.qualification?.displayScore ?? item.matchScore}</span>
                                <div className="pe-score-bar">
                                  <span style={{ width: `${Math.min(100, item.qualification?.displayScore ?? item.matchScore)}%` }} />
                                </div>
                              </>
                            ) : (
                              <span className="pe-tag pe-tag-muted">待研判</span>
                            )}
                            {/* 批次 B（方案 4.3）：统一资格状态标签——四入口同一口径 */}
                            {item.qualification ? <span className="pe-metric-sub">{item.qualification.labelZh}</span> : null}
                            <span className="pe-metric-sub">权威 {item.authorityScore}</span>
                          </div>
                        </td>

                        <td className="pe-ops">
                          <div className="pe-action-row">
                            {canWrite && item.status === 'DISMISSED' ? (
                              <button
                                type="button"
                                className="pe-op-btn pe-op-btn-primary"
                                disabled={rowBusy}
                                onClick={() => void handleProspectAction(item, 'restore')}
                              >
                                {rowBusy ? '恢复中…' : '恢复候选'}
                              </button>
                            ) : canWrite ? (
                              <>
                                <Popconfirm
                                  title={item.enrichedAt ? `重新深挖核验「${item.legalName}」？` : `深挖核验「${item.legalName}」？`}
                                  description="将抓取官网、核验邮局/法人库并调用 AI 复核需求。"
                                  okText="确认深挖"
                                  cancelText="取消"
                                  onConfirm={() => void handleProspectAction(item, 'enrich')}
                                >
                                  <button type="button" className="pe-op-btn" disabled={rowBusy}>
                                    {rowBusy ? '处理中…' : item.enrichedAt ? '重核' : '深挖验真'}
                                  </button>
                                </Popconfirm>
                                <button
                                  type="button"
                                  className="pe-op-btn"
                                  disabled={Boolean(exploringKey)}
                                  onClick={() =>
                                    confirmSnowball(
                                      item,
                                      frontier?.offeringMode === 'ENGINEERING_PROJECT'
                                        ? 'SNOWBALL_AWARD'
                                        : frontier?.offeringMode === 'STANDARD_GOODS'
                                          ? 'SNOWBALL_BRAND'
                                          : 'SNOWBALL_LOOKALIKE',
                                      '雪球裂变找同类买方',
                                    )
                                  }
                                >
                                  {isSnowballing ? '裂变中…' : '雪球裂变'}
                                </button>
                                {item.status !== 'PROMOTED' ? (
                                  <Popconfirm
                                    title={`将「${item.legalName}」导入客户工作台？`}
                                    description="导入后将自动编译单客 AI 作业档案并接入托管开发。"
                                    okText="确认导入"
                                    cancelText="取消"
                                    onConfirm={() => void handleProspectAction(item, 'promote')}
                                  >
                                    <button type="button" className="pe-op-btn pe-op-btn-primary" disabled={rowBusy}>
                                      {rowBusy ? '处理中…' : '入客户台'}
                                    </button>
                                  </Popconfirm>
                                ) : null}
                                {item.status !== 'PROMOTED' ? (
                                  <Popconfirm
                                    title={`将「${item.legalName}」永久排重？`}
                                    description="后续探索将自动跳过该公司，可在永久排重页签随时恢复。"
                                    okText="确认排重"
                                    cancelText="取消"
                                    onConfirm={() => void handleProspectAction(item, 'dismiss')}
                                  >
                                    <button type="button" className="pe-op-btn pe-op-btn-danger" disabled={rowBusy}>
                                      排重
                                    </button>
                                  </Popconfirm>
                                ) : null}
                              </>
                            ) : null}
                          </div>
                        </td>
                      </tr>

                      {expanded ? (
                        <tr className="pe-detail-row">
                          <td colSpan={canWrite ? 6 : 5}>
                            <div className="pe-detail-grid">
                              <div className="pe-detail-block">
                                {item.aiDemandReason || item.aiOutreachAngle ? (
                                  <div className="pe-ai-insight-box">
                                    <span className="pe-detail-heading">
                                      AI 需求研判与首信破冰切入点
                                      {item.aiQualificationStage === 'WEBSITE_DEEP_AI' ? '（已核实目标官网正文）' : '（基于检索摘要研判）'}
                                    </span>
                                    {item.aiDemandReason ? <p className="pe-detail-excerpt">{item.aiDemandReason}</p> : null}
                                    {item.aiEvidenceQuote ? (
                                      <blockquote className="pe-evidence-quote" title="逐字摘自取证原文，服务端已校验">
                                        「{item.aiEvidenceQuote}」
                                      </blockquote>
                                    ) : null}
                                    {item.aiOutreachAngle ? <p className="pe-detail-angle">建议切入：{item.aiOutreachAngle}</p> : null}
                                  </div>
                                ) : null}
                                <span className="pe-detail-heading">一手来源摘录与核验事实</span>
                                <p className="pe-detail-excerpt">{item.evidenceExcerpt || item.summary}</p>
                                <div className="pe-filter-group">
                                  {srcLink ? (
                                    <a className="pe-domain-link" href={srcLink} target="_blank" rel="noreferrer noopener">
                                      查看原始来源页面
                                    </a>
                                  ) : null}
                                  {webLink ? (
                                    <a className="pe-domain-link" href={webLink} target="_blank" rel="noreferrer noopener">
                                      打开企业官网
                                    </a>
                                  ) : null}
                                  {item.registrationId ? <span className="pe-metric-sub">工商注册号：{item.registrationId}</span> : null}
                                </div>
                              </div>

                              <div className="pe-detail-block">
                                <span className="pe-detail-heading">以此客户为种子定向雪球裂变（零重复扩展同圈层买方）</span>
                                <div className="pe-snowball-bar">
                                  <button
                                    type="button"
                                    className="pe-op-btn"
                                    disabled={!canWrite || Boolean(exploringKey)}
                                    onClick={() => confirmSnowball(item, 'SNOWBALL_BRAND', '顺藤查同品牌代理商')}
                                  >
                                    顺藤查同品牌代理商
                                  </button>
                                  <button
                                    type="button"
                                    className="pe-op-btn"
                                    disabled={!canWrite || Boolean(exploringKey)}
                                    onClick={() => confirmSnowball(item, 'SNOWBALL_AWARD', '追踪中标 EPC 与分包商')}
                                  >
                                    追踪中标 EPC 与分包商
                                  </button>
                                  <button
                                    type="button"
                                    className="pe-op-btn"
                                    disabled={!canWrite || Boolean(exploringKey)}
                                    onClick={() => confirmSnowball(item, 'SNOWBALL_LOOKALIKE', '对标扩展同类买方')}
                                  >
                                    对标扩展同类买方
                                  </button>
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {filteredProspects.length > PAGE_SIZE ? (
          <div className="pe-pager">
            <span>
              第 {page} / {Math.ceil(filteredProspects.length / PAGE_SIZE)} 页 · 共 {filteredProspects.length} 家潜在客户
            </span>
            <div className="pe-filter-group">
              <button type="button" className="pe-op-btn" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                上一页
              </button>
              <button
                type="button"
                className="pe-op-btn"
                disabled={page >= Math.ceil(filteredProspects.length / PAGE_SIZE)}
                onClick={() => setPage((p) => Math.min(Math.ceil(filteredProspects.length / PAGE_SIZE), p + 1))}
              >
                下一页
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
