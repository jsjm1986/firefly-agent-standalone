/**
 * 全球目标市场组合控制栏（GlobalMarketPortfolioBar）：
 *
 * 彻底打通「全球 248 个海外国家与地区开放 + AI 优先推荐参谋 + 人工自由增删/优先级/暂停/拉黑排除 + 全球自动滚动拓展」：
 * 1. 顶部双态模式切换：定向深耕（只做清单内国家）vs 全球自动滚动拓展（逐国打穿后自动扩圈，并支持限定大洲或全球不限）；
 * 2. 我的开发清单：直观展示开发中 / 已暂停 / 永久排除国家，点击国名直达该国非重复勘探池；
 * 3. AI 优先切入建议：明确定位为参考建议，支持单个「+ 加入开发」或「一键全部采纳」；
 * 4. 全球 248 国添加弹窗：支持按大洲快捷包一键勾选 + 全量 248 国中/英/代码实时搜索多选，也可批量拉黑排除。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App, Modal, Popconfirm } from 'antd';
import {
  type AiMarketOpportunityRecommendation,
  type GlobalMarketPortfolio,
  type GlobalMarketPortfolioCountryStat,
  type GlobalMarketPortfolioMutation,
  type MarketPortfolioPriority,
} from '@firefly/shared';
import { apiRequest } from '../api/client';
import { geoDirectory } from '../utils/geography';
import '../styles/market-portfolio.css';

type RegionPack = {
  id: string;
  label: string;
  countryCodes: string[];
};

const DEFAULT_REGION_PACKS: RegionPack[] = [
  { id: 'southeast_asia', label: '东南亚主力', countryCodes: ['MY', 'VN', 'ID', 'TH', 'PH', 'SG'] },
  { id: 'middle_east', label: '中东主力', countryCodes: ['SA', 'AE', 'QA', 'OM', 'KW', 'EG'] },
  { id: 'europe', label: '欧洲主力', countryCodes: ['DE', 'GB', 'FR', 'IT', 'ES', 'NL', 'PL', 'BE', 'SE', 'CZ'] },
  { id: 'latin_america', label: '拉美主力', countryCodes: ['BR', 'MX', 'CL', 'CO', 'PE', 'AR'] },
  { id: 'north_america', label: '北美', countryCodes: ['US', 'CA'] },
  { id: 'africa', label: '非洲主力', countryCodes: ['ZA', 'KE', 'NG', 'MA', 'EG', 'GH'] },
  { id: 'apac_developed', label: '日韩澳新与南亚', countryCodes: ['JP', 'KR', 'AU', 'NZ', 'IN'] },
  { id: 'central_asia', label: '中亚与独联体', countryCodes: ['KZ', 'UZ', 'TR', 'AZ', 'GE'] },
];

const FOCUS_REGION_OPTIONS = ['亚洲', '欧洲', '中东', '拉美', '北美洲', '非洲', '大洋洲'];

const CONTINENT_TABS = [
  { key: 'ALL', label: '全部海外' },
  { key: '亚洲', label: '亚洲' },
  { key: '欧洲', label: '欧洲' },
  { key: '中东', label: '中东与西亚' },
  { key: '北美洲', label: '北美洲' },
  { key: '南美洲', label: '南美洲' },
  { key: '非洲', label: '非洲' },
  { key: '大洋洲', label: '大洋洲' },
];

const OVERSEAS_COUNTRIES = geoDirectory
  .filter((p) => p.code !== 'CN' && p.continent !== '南极洲')
  .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

export function GlobalMarketPortfolioBar({
  companyId,
  canWrite,
  productName,
  focusedCountryCode,
  refreshKey = 0,
  onSelectCountry,
  onPortfolioChanged,
}: {
  companyId: string;
  canWrite: boolean;
  productName?: string;
  focusedCountryCode?: string;
  refreshKey?: number;
  onSelectCountry?: (countryCode: string) => void;
  onPortfolioChanged?: (portfolio: GlobalMarketPortfolio, recommendation: AiMarketOpportunityRecommendation | null) => void;
}) {
  const { message, modal } = App.useApp();
  const onPortfolioChangedRef = useRef(onPortfolioChanged);
  onPortfolioChangedRef.current = onPortfolioChanged;
  const loadedCompanyRef = useRef<string>('');
  const [portfolio, setPortfolio] = useState<GlobalMarketPortfolio | null>(null);
  const [countryStats, setCountryStats] = useState<Record<string, GlobalMarketPortfolioCountryStat>>({});
  const [recommendation, setRecommendation] = useState<AiMarketOpportunityRecommendation | null>(null);
  const [regionPacks, setRegionPacks] = useState<RegionPack[]>(DEFAULT_REGION_PACKS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [recommending, setRecommending] = useState(false);
  const [expanded, setExpanded] = useState(true);

  // 全球 248 国添加弹窗状态
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [pickerContinent, setPickerContinent] = useState('ALL');
  const [pickerSelected, setPickerSelected] = useState<Set<string>>(() => new Set());
  const [pickerPriority, setPickerPriority] = useState<MarketPortfolioPriority>('MEDIUM');

  const load = useCallback(async () => {
    if (loadedCompanyRef.current !== companyId) setLoading(true);
    try {
      const qs = productName?.trim() ? `?productName=${encodeURIComponent(productName.trim())}` : '';
      const res = await apiRequest<{
        portfolio: GlobalMarketPortfolio;
        countryStats: Record<string, GlobalMarketPortfolioCountryStat>;
        recommendation: AiMarketOpportunityRecommendation | null;
        regionPacks?: RegionPack[];
      }>(`/companies/${encodeURIComponent(companyId)}/market-portfolio${qs}`);
      loadedCompanyRef.current = companyId;
      setPortfolio(res.portfolio);
      setCountryStats(res.countryStats ?? {});
      setRecommendation(res.recommendation ?? null);
      if (res.regionPacks?.length) setRegionPacks(res.regionPacks);
      onPortfolioChangedRef.current?.(res.portfolio, res.recommendation ?? null);
    } catch {
      /* 静默降级，避免阻断市场页主视图 */
    } finally {
      setLoading(false);
    }
  }, [companyId, productName, refreshKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = useCallback(
    async (payload: GlobalMarketPortfolioMutation, successText?: string) => {
      if (!canWrite || saving) return;
      setSaving(true);
      try {
        const res = await apiRequest<{
          portfolio: GlobalMarketPortfolio;
          countryStats: Record<string, GlobalMarketPortfolioCountryStat>;
          recommendation: AiMarketOpportunityRecommendation | null;
          message?: string;
        }>(`/companies/${encodeURIComponent(companyId)}/market-portfolio`, {
          method: 'PUT',
          body: {
            ...payload,
            ...(productName?.trim() ? { productName: productName.trim() } : {}),
          },
        });
        setPortfolio(res.portfolio);
        setCountryStats(res.countryStats ?? {});
        setRecommendation(res.recommendation ?? null);
        onPortfolioChangedRef.current?.(res.portfolio, res.recommendation ?? null);
        message.success(successText || res.message || '已更新目标市场清单');
      } catch (cause) {
        message.error(cause instanceof Error ? cause.message : '保存目标市场失败，请重试');
      } finally {
        setSaving(false);
      }
    },
    [canWrite, saving, companyId, productName, message],
  );

  const handleRefreshAiRec = async () => {
    if (!canWrite || recommending) return;
    setRecommending(true);
    try {
      const res = await apiRequest<{ recommendation: AiMarketOpportunityRecommendation; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/discovery/opportunities/recommend`,
        {
          method: 'POST',
          body: { ...(productName?.trim() ? { productName: productName.trim() } : {}), forceRefresh: true },
        },
      );
      setRecommendation(res.recommendation);
      if (portfolio) onPortfolioChangedRef.current?.(portfolio, res.recommendation);
      message.success(res.message || 'AI 已结合当前画像与排除名单刷新优先出口国建议');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : 'AI 推演推荐市场失败');
    } finally {
      setRecommending(false);
    }
  };

  const confirmRefreshAiRec = () => {
    if (!canWrite || recommending) return;
    modal.confirm({
      title: '确认调用 AI 重新推演推荐出口国？',
      content: 'AI 将结合本企业最新画像、产品资质与当前永久排除名单，重新计算最值得优先切入的国家与买方画像。',
      okText: '确认重新推演',
      cancelText: '取消',
      onOk: () => handleRefreshAiRec(),
    });
  };

  const confirmSwitchMode = (nextMode: 'FOCUSED' | 'GLOBAL_AUTO') => {
    if (!canWrite || saving || nextMode === rolloutMode) return;
    if (nextMode === 'GLOBAL_AUTO') {
      modal.confirm({
        title: '确认开启「全球自动滚动拓展」模式？',
        content: '开启后，自动托管在现有重点国家候选池饱和时，将按全球需求梯队自动切入新国家并触发 AI 非重复勘探（严格避开你排除的国家）。',
        okText: '确认开启全球滚动',
        cancelText: '取消',
        onOk: () => mutate({ rolloutMode: 'GLOBAL_AUTO' }, '已开启「全球自动滚动拓展」，现有国家挖透后将自动拓展新市场'),
      });
    } else {
      modal.confirm({
        title: '确认切换为「定向深耕」模式？',
        content: '切换后，自动托管只围绕你开发清单内已选定的国家执行，不会自动拓展清单外新国家。',
        okText: '确认切换',
        cancelText: '取消',
        onOk: () => mutate({ rolloutMode: 'FOCUSED' }, '已切换为「定向深耕」模式，仅开发清单内国家'),
      });
    }
  };

  const confirmAdoptAllAi = (count: number) => {
    if (!canWrite || saving) return;
    modal.confirm({
      title: `确认一键采纳 ${count} 个 AI 推荐国家？`,
      content: '这些国家将加入你的开发清单（已永久排除的国家会自动跳过），后续自动托管与分国打法将覆盖这些市场。',
      okText: '确认采纳',
      cancelText: '取消',
      onOk: () => mutate({ adoptAiRecommended: true }, '已采纳 AI 优先推荐国家'),
    });
  };

  const entryByCode = useMemo(() => {
    const map = new Map<string, GlobalMarketPortfolio['entries'][number]>();
    for (const e of portfolio?.entries ?? []) {
      map.set(e.countryCode.toUpperCase(), e);
    }
    return map;
  }, [portfolio?.entries]);

  const aiScoreByCode = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of recommendation?.recommendedMarkets ?? []) {
      map.set(m.countryCode.toUpperCase(), m.fitScore);
    }
    return map;
  }, [recommendation?.recommendedMarkets]);

  const activeEntries = useMemo(() => (portfolio?.entries ?? []).filter((e) => e.status === 'ACTIVE'), [portfolio?.entries]);
  const pausedEntries = useMemo(() => (portfolio?.entries ?? []).filter((e) => e.status === 'PAUSED'), [portfolio?.entries]);
  const excludedEntries = useMemo(() => (portfolio?.entries ?? []).filter((e) => e.status === 'EXCLUDED'), [portfolio?.entries]);

  const filteredGlobalCountries = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    return OVERSEAS_COUNTRIES.filter((c) => {
      if (pickerContinent !== 'ALL') {
        if (pickerContinent === '中东') {
          if (c.region !== '西亚' && c.region !== '北非' && c.code !== 'IR') return false;
        } else if (c.continent !== pickerContinent) {
          return false;
        }
      }
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.en.toLowerCase().includes(q) ||
        c.code.toLowerCase().includes(q) ||
        c.region.toLowerCase().includes(q) ||
        c.continent.toLowerCase().includes(q)
      );
    });
  }, [pickerQuery, pickerContinent]);

  const togglePickerCode = (code: string) => {
    setPickerSelected((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  const toggleRegionPack = (pack: RegionPack) => {
    setPickerSelected((prev) => {
      const next = new Set(prev);
      const allSelected = pack.countryCodes.every((c) => next.has(c));
      for (const c of pack.countryCodes) {
        if (allSelected) next.delete(c);
        else next.add(c);
      }
      return next;
    });
  };

  const toggleFocusRegion = (region: string) => {
    if (!portfolio || !canWrite) return;
    if (region === '全球') {
      void mutate({ focusRegions: [] }, '已设为面向全球不限大洲自动拓展');
      return;
    }
    const curr = new Set(portfolio.focusRegions);
    if (curr.has(region)) curr.delete(region);
    else curr.add(region);
    void mutate(
      { focusRegions: [...curr] },
      curr.size ? `全球自动拓展范围已限定为：${[...curr].join('、')}` : '已恢复面向全球不限大洲自动拓展',
    );
  };

  const handleConfirmAddFromPicker = async (asExcluded = false) => {
    const codes = [...pickerSelected];
    if (!codes.length) return;
    if (asExcluded) {
      await mutate({ excludeCountries: codes }, `已将 ${codes.length} 个国家加入永久排除名单`);
    } else {
      await mutate({ addCountries: codes, addPriority: pickerPriority, addSource: 'USER' }, `已添加 ${codes.length} 个目标国家到开发清单`);
    }
    setPickerSelected(new Set());
    setPickerOpen(false);
  };

  if (!portfolio || loadedCompanyRef.current !== companyId)
    return (
      <section className="mp-shell" aria-label="全球目标市场组合">
        <header className="mp-head">
          <h3 className="mp-title">我的全球目标市场</h3>
          <span role="status">{loading ? '正在读取开发清单…' : '暂时无法读取开发清单'}</span>
          {!loading && (
            <button className="rg-btn rg-btn-sm" type="button" onClick={() => void load()}>
              重新加载
            </button>
          )}
        </header>
      </section>
    );
  const rolloutMode = portfolio.rolloutMode;
  const unadoptedAiCount = (recommendation?.recommendedMarkets ?? []).filter((m) => {
    const e = entryByCode.get(m.countryCode.toUpperCase());
    return !e || e.status === 'PAUSED';
  }).length;

  return (
    <section className="mp-shell" aria-label="全球目标市场组合">
      <header className="mp-head">
        <div className="mp-head-left">
          <h3 className="mp-title">我的全球目标市场</h3>
          <span className="mp-count-pill">
            {loading
              ? '加载中…'
              : rolloutMode === 'GLOBAL_AUTO'
                ? `全球自动滚动 · 当前主攻 ${activeEntries.length} 国`
                : `主攻 ${activeEntries.length} 国${pausedEntries.length ? ` · 暂停 ${pausedEntries.length}` : ''}${excludedEntries.length ? ` · 排除 ${excludedEntries.length}` : ''}`}
          </span>
          <div className="mp-mode-switch" role="group" aria-label="目标市场拓展模式">
            <button
              type="button"
              className={`mp-mode-btn${rolloutMode === 'FOCUSED' ? ' active' : ''}`}
              disabled={!canWrite || saving}
              title="只开发你清单内选定的国家"
              onClick={() => confirmSwitchMode('FOCUSED')}
            >
              定向深耕
            </button>
            <button
              type="button"
              className={`mp-mode-btn${rolloutMode === 'GLOBAL_AUTO' ? ' active' : ''}`}
              disabled={!canWrite || saving}
              title="先深挖清单重点国家，饱和后按全球需求梯队自动滚动拓展新国家，并避开排除名单"
              onClick={() => confirmSwitchMode('GLOBAL_AUTO')}
            >
              全球自动滚动拓展
            </button>
          </div>
        </div>

        <div className="mp-head-actions">
          {canWrite ? (
            <>
              <button
                type="button"
                className="rg-btn rg-btn-sm rg-btn-primary"
                disabled={saving}
                onClick={() => {
                  setPickerQuery('');
                  setPickerContinent('ALL');
                  setPickerSelected(new Set());
                  setPickerOpen(true);
                }}
              >
                + 自选全球国家（248 国）
              </button>
              <button type="button" className="rg-btn rg-btn-sm" disabled={recommending} onClick={confirmRefreshAiRec}>
                {recommending ? 'AI 推演中…' : 'AI 重新推演选国'}
              </button>
            </>
          ) : null}
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起' : '展开管理'}
          </button>
        </div>
      </header>

      {expanded ? (
        <div className="mp-body">
          {rolloutMode === 'GLOBAL_AUTO' ? (
            <div className="mp-rollout-banner">
              <p className="mp-rollout-copy">
                <strong>已选择全球滚动拓展策略。</strong>
                开启托管后，AI 会优先研究企业开发清单中的国家。候选买方接近饱和时，再按需求匹配度拓展新市场，跳过已排除的国家。
              </p>
              <div className="mp-region-scope" aria-label="全球滚动拓展区域范围">
                <button
                  type="button"
                  className={`mp-region-chip${(portfolio?.focusRegions.length ?? 0) === 0 ? ' active' : ''}`}
                  disabled={!canWrite || saving}
                  onClick={() => toggleFocusRegion('全球')}
                >
                  全球不限大洲
                </button>
                {FOCUS_REGION_OPTIONS.map((reg) => {
                  const active = Boolean(portfolio?.focusRegions.includes(reg));
                  return (
                    <button
                      key={reg}
                      type="button"
                      className={`mp-region-chip${active ? ' active' : ''}`}
                      disabled={!canWrite || saving}
                      onClick={() => toggleFocusRegion(reg)}
                    >
                      {reg}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* 开发中的国家清单 */}
          <div className="mp-row">
            <div className="mp-row-head">
              <span className="mp-row-label">当前开发清单（{activeEntries.length} 国）</span>
              <span className="mp-row-hint">点击国家直接切入潜客勘探池；自动托管与分国 AI 打法均以本清单为准</span>
            </div>

            {activeEntries.length > 0 ? (
              <div className="mp-chips">
                {activeEntries.map((entry) => {
                  const st = countryStats[entry.countryCode];
                  const isFocused = focusedCountryCode?.toUpperCase() === entry.countryCode;
                  const nextPrio: MarketPortfolioPriority = entry.priority === 'HIGH' ? 'MEDIUM' : 'HIGH';
                  return (
                    <div
                      key={entry.countryCode}
                      className={`mp-country-chip${isFocused ? ' active-focus' : ''}${entry.priority === 'HIGH' ? ' high-priority' : ''}`}
                    >
                      <button
                        type="button"
                        className="mp-chip-main"
                        title={`点击勘探 ${entry.countryNameZh} 潜在需求客户（${entry.region}）`}
                        onClick={() => onSelectCountry?.(entry.countryCode)}
                      >
                        {entry.priority === 'HIGH' ? <span className="mp-chip-prio">高优</span> : null}
                        <strong>{entry.countryNameZh}</strong>
                        <span className="mp-chip-code">{entry.countryCode}</span>
                        {st && st.totalUniqueProspects > 0 ? <span className="mp-chip-stat">{st.totalUniqueProspects} 家候选</span> : null}
                      </button>
                      {canWrite ? (
                        <span className="mp-chip-actions">
                          <button
                            type="button"
                            className="mp-chip-btn"
                            disabled={saving}
                            title={entry.priority === 'HIGH' ? '调为常规优先级' : '设为高优先开发'}
                            onClick={() =>
                              void mutate(
                                { setPriorities: [{ country: entry.countryCode, priority: nextPrio }] },
                                `${entry.countryNameZh} 已设为${nextPrio === 'HIGH' ? '高优先' : '常规优先级'}`,
                              )
                            }
                          >
                            {entry.priority === 'HIGH' ? '降常' : '置顶'}
                          </button>
                          <button
                            type="button"
                            className="mp-chip-btn"
                            disabled={saving}
                            title="暂停开发该国（保留记录，托管暂不执行）"
                            onClick={() => void mutate({ pauseCountries: [entry.countryCode] }, `已暂停 ${entry.countryNameZh}`)}
                          >
                            暂停
                          </button>
                          <Popconfirm
                            title={`确认永久排除「${entry.countryNameZh}」？`}
                            description="排除后，自动托管与 AI 推荐都将自动跳过该国（可随时撤销）。"
                            okText="确认排除"
                            cancelText="取消"
                            onConfirm={() => void mutate({ excludeCountries: [entry.countryCode] }, `已永久排除 ${entry.countryNameZh}`)}
                          >
                            <button
                              type="button"
                              className="mp-chip-btn danger"
                              disabled={saving}
                              title="永久排除该国（托管与 AI 推荐均不再推荐）"
                            >
                              排除
                            </button>
                          </Popconfirm>
                          <Popconfirm
                            title={`确认从清单移出「${entry.countryNameZh}」？`}
                            okText="确认移出"
                            cancelText="取消"
                            onConfirm={() => void mutate({ removeCountries: [entry.countryCode] }, `已移出 ${entry.countryNameZh}`)}
                          >
                            <button
                              type="button"
                              className="mp-chip-btn"
                              disabled={saving}
                              title="从清单移出"
                              aria-label={`移出 ${entry.countryNameZh}`}
                            >
                              ×
                            </button>
                          </Popconfirm>
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="mp-empty-bar">
                <span>
                  尚未添加主攻国家。系统覆盖全球 248 个海外国家与地区，AI
                  推荐仅供参考——你可以一键采纳，也可以自由挑选任意国家或直接开启全球滚动拓展。
                </span>
                {canWrite ? (
                  <div className="mp-empty-actions">
                    {recommendation && recommendation.recommendedMarkets.length > 0 ? (
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm rg-btn-primary"
                        disabled={saving}
                        onClick={() => confirmAdoptAllAi(recommendation.recommendedMarkets.length)}
                      >
                        一键采纳 AI 推荐（{recommendation.recommendedMarkets.length} 国）
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="rg-btn rg-btn-sm"
                      disabled={saving}
                      onClick={() => {
                        setPickerSelected(new Set());
                        setPickerOpen(true);
                      }}
                    >
                      自己选国家
                    </button>
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* 暂停与永久排除国家 */}
          {pausedEntries.length > 0 || excludedEntries.length > 0 ? (
            <div className="mp-chips">
              {pausedEntries.map((entry) => (
                <div key={`p-${entry.countryCode}`} className="mp-country-chip paused">
                  <span>
                    已暂停：{entry.countryNameZh} ({entry.countryCode})
                  </span>
                  {canWrite ? (
                    <span className="mp-chip-actions">
                      <button
                        type="button"
                        className="mp-chip-btn"
                        disabled={saving}
                        onClick={() => void mutate({ resumeCountries: [entry.countryCode] }, `已恢复开发 ${entry.countryNameZh}`)}
                      >
                        恢复
                      </button>
                      <button
                        type="button"
                        className="mp-chip-btn"
                        disabled={saving}
                        onClick={() => void mutate({ removeCountries: [entry.countryCode] }, `已移出 ${entry.countryNameZh}`)}
                      >
                        ×
                      </button>
                    </span>
                  ) : null}
                </div>
              ))}
              {excludedEntries.map((entry) => (
                <div key={`x-${entry.countryCode}`} className="mp-country-chip excluded">
                  <span>
                    已永久排除：{entry.countryNameZh} ({entry.countryCode})
                  </span>
                  {canWrite ? (
                    <span className="mp-chip-actions">
                      <button
                        type="button"
                        className="mp-chip-btn"
                        disabled={saving}
                        onClick={() => void mutate({ unexcludeCountries: [entry.countryCode] }, `已将 ${entry.countryNameZh} 移出排除名单`)}
                      >
                        撤销排除
                      </button>
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {/* AI 优先切入建议条（明确参谋定位，一键加或全采纳） */}
          {recommendation && recommendation.recommendedMarkets.length > 0 ? (
            <div className="mp-ai-strip">
              <div className="mp-row-head">
                <span className="mp-row-label">
                  AI 优先切入建议{recommendation.generatedBy === 'AI' ? '' : '（默认基线）'}
                  <small className="mp-row-hint" style={{ fontWeight: 400, marginLeft: 8 }}>
                    按企业画像与现有资质推演，仅供参考，可自由取舍
                  </small>
                </span>
                {canWrite && unadoptedAiCount > 0 ? (
                  <button type="button" className="rg-btn rg-btn-sm" disabled={saving} onClick={() => confirmAdoptAllAi(unadoptedAiCount)}>
                    一键采纳全部建议（+{unadoptedAiCount}）
                  </button>
                ) : null}
              </div>
              <div className="mp-chips">
                {recommendation.recommendedMarkets.map((m) => {
                  const existing = entryByCode.get(m.countryCode.toUpperCase());
                  const adopted = existing?.status === 'ACTIVE';
                  const diffText = m.entryDifficulty === 'EASY' ? '首单快' : m.entryDifficulty === 'HARD' ? '高壁垒' : '均衡';
                  return (
                    <div
                      key={m.countryCode}
                      className={`mp-ai-card${adopted ? ' adopted' : ''}`}
                      title={`${m.whyThisMarket}｜重点买方：${m.idealBuyerTypes.join('、')}｜切入：${m.firstOrderStrategy}`}
                    >
                      <button type="button" className="mp-chip-main" onClick={() => onSelectCountry?.(m.countryCode)}>
                        <strong>{m.countryNameZh}</strong>
                        <span className="mp-ai-score">{m.fitScore}分</span>
                        <span className="mp-ai-diff">{diffText}</span>
                      </button>
                      {canWrite ? (
                        adopted ? (
                          <span className="mp-ai-add-btn done">已在清单</span>
                        ) : (
                          <button
                            type="button"
                            className="mp-ai-add-btn"
                            disabled={saving}
                            onClick={() =>
                              void mutate(
                                {
                                  addCountries: [m.countryCode],
                                  addPriority: m.fitScore >= 82 ? 'HIGH' : 'MEDIUM',
                                  addSource: 'AI_RECOMMENDED',
                                },
                                `已将 ${m.countryNameZh} 加入开发清单`,
                              )
                            }
                          >
                            + 加入开发
                          </button>
                        )
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <p className="mp-ai-summary">{recommendation.companySummary}</p>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 全球 248 国自由选择与大洲批量勾选弹窗 */}
      <Modal
        title="从全球 248 个海外国家与地区自由添加或排除"
        open={pickerOpen}
        onCancel={() => setPickerOpen(false)}
        footer={null}
        width={860}
        destroyOnHidden
      >
        <div className="mp-picker">
          <div className="mp-picker-packs">
            <span className="mp-picker-sublabel">按重点贸易区域一键勾选（勾选后可单独增删）：</span>
            <div className="mp-pack-list">
              {regionPacks.map((pack) => (
                <button key={pack.id} type="button" className="mp-pack-btn" onClick={() => toggleRegionPack(pack)}>
                  + {pack.label}（{pack.countryCodes.length}）
                </button>
              ))}
            </div>
          </div>

          <div className="mp-picker-controls">
            <input
              type="text"
              className="mp-picker-search"
              aria-label="搜索全球国家或地区"
              placeholder="输入中文名、英文名或两位代码搜索（如：智利、波兰、CL、Turkey、东南亚）…"
              value={pickerQuery}
              onChange={(e) => setPickerQuery(e.target.value)}
            />
            {pickerSelected.size > 0 ? (
              <button type="button" className="rg-btn rg-btn-sm" onClick={() => setPickerSelected(new Set())}>
                清空勾选（{pickerSelected.size}）
              </button>
            ) : null}
          </div>

          <div className="mp-continent-tabs" role="tablist" aria-label="按大洲筛选国家">
            {CONTINENT_TABS.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={pickerContinent === tab.key}
                className={`mp-continent-tab${pickerContinent === tab.key ? ' active' : ''}`}
                onClick={() => setPickerContinent(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="mp-picker-grid" role="listbox" aria-label="全球国家列表">
            {filteredGlobalCountries.map((country) => {
              const checked = pickerSelected.has(country.code);
              const existing = entryByCode.get(country.code);
              const aiScore = aiScoreByCode.get(country.code);
              return (
                <label key={country.code} className={`mp-picker-item${checked ? ' selected' : ''}`}>
                  <input type="checkbox" checked={checked} onChange={() => togglePickerCode(country.code)} />
                  <span className="mp-picker-item-text">
                    <span className="mp-picker-item-name">
                      {country.name} <small className="mp-chip-code">{country.code}</small>
                    </span>
                    <span className="mp-picker-item-meta">
                      {country.region} · {country.en}
                    </span>
                  </span>
                  {existing?.status === 'ACTIVE' ? (
                    <span className="mp-picker-badge active">开发中</span>
                  ) : existing?.status === 'EXCLUDED' ? (
                    <span className="mp-picker-badge excluded">已排除</span>
                  ) : existing?.status === 'PAUSED' ? (
                    <span className="mp-picker-badge">已暂停</span>
                  ) : aiScore ? (
                    <span className="mp-picker-badge active">AI {aiScore}分</span>
                  ) : null}
                </label>
              );
            })}
          </div>

          <div className="mp-picker-footer">
            <div className="mp-picker-footer-left">
              <span>
                已勾选 <strong>{pickerSelected.size}</strong> 个国家
              </span>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                默认优先级：
                <select
                  className="pe-scope-select"
                  value={pickerPriority}
                  onChange={(e) => setPickerPriority(e.target.value as MarketPortfolioPriority)}
                >
                  <option value="HIGH">高优先</option>
                  <option value="MEDIUM">常规</option>
                  <option value="LOW">观察</option>
                </select>
              </label>
            </div>
            <div className="mp-picker-footer-actions">
              <button
                type="button"
                className="rg-btn rg-btn-sm"
                disabled={pickerSelected.size === 0 || saving}
                onClick={() => void handleConfirmAddFromPicker(true)}
              >
                加入永久排除名单
              </button>
              <button
                type="button"
                className="rg-btn rg-btn-sm rg-btn-primary"
                disabled={pickerSelected.size === 0 || saving}
                onClick={() => void handleConfirmAddFromPicker(false)}
              >
                加入我的开发清单（{pickerSelected.size}）
              </button>
            </div>
          </div>
        </div>
      </Modal>
    </section>
  );
}
