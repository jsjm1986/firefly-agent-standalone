/**
 * 全球市场分国 AI 作业打法工作台（嵌入 /markets 顶部）：
 * 1. 直观展示每个国家真实持久化的 TARGET_MARKET 状态（已选定/暂停/候选）与托管排程权重；
 * 2. 「查看 AI 读取原文」（所见即 AI 所读）：明确展示下游找买家、开发信、回复、报价读取的该国全部指令；
 * 3. 支持「AI 深度编译」与「在线编辑并锁定」，重跑市场报告后人工锁定打法完整保留。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { App } from 'antd';
import {
  BUYER_SOURCE_TIER_LABELS,
  MARKET_CHANNEL_LABELS,
  MARKET_CHANNELS,
  MARKET_PRIORITY_TIER_LABELS,
  MARKET_PRIORITY_TIERS,
  PRODUCT_OFFERING_MODE_LABELS,
  type BuyerSourceTier,
  type MarketAiPlaybook,
  type MarketChannel,
  type MarketPriorityTier,
  type ProductOfferingMode,
} from '@firefly/shared';
import { apiRequest } from '../api/client';
import '../styles/ai-dossiers.css';

type GlobalDiscoveryPlanView = {
  productName: string;
  offeringMode: ProductOfferingMode;
  industryLabel: string;
  countryCode: string;
  countryNameEn: string;
  countryNameZh: string;
  languageName: string;
  usePublicProcurement: boolean;
  recommendedChannels: Array<{ key: string; label: string; tier: BuyerSourceTier; rationale: string }>;
  entitySearchTerms: string[];
  localizedQueries: string[];
};

type GlobalSeedHarvestView = {
  plan: GlobalDiscoveryPlanView;
  seeds: Array<{
    legalName: string;
    countryCode: string;
    domain?: string;
    lei?: string;
    registrationId?: string;
    entityStatus: 'ACTIVE' | 'INACTIVE' | 'UNKNOWN';
    city?: string;
    industryHint?: string;
    sourceTier: BuyerSourceTier;
    sourceName: string;
    sourceUrl: string;
  }>;
  newsSignals: Array<{ title: string; publisher: string; publishedAt?: string; url: string }>;
  coverage: Array<{ sourceKey: string; sourceName: string; tier: BuyerSourceTier; status: string; hitCount: number; detail: string }>;
};

const splitComma = (text: string) =>
  text
    .split(/[,，、\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const splitLines = (text: string) =>
  text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

export function MarketAiPlaybookPanel({
  companyId,
  canWrite,
  refreshTrigger = 0,
  onActiveChange,
}: {
  companyId: string;
  canWrite: boolean;
  refreshTrigger?: number;
  onActiveChange?: (active: { countryCode: string; productName: string } | null) => void;
}) {
  const { message, modal } = App.useApp();
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  const hasLoadedOnceRef = useRef(false);
  const [playbooks, setPlaybooks] = useState<MarketAiPlaybook[]>([]);
  const [selectedKey, setSelectedKey] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [showPrompt, setShowPrompt] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [globalPlan, setGlobalPlan] = useState<GlobalDiscoveryPlanView | null>(null);
  const [globalHarvest, setGlobalHarvest] = useState<GlobalSeedHarvestView | null>(null);
  const [scanningSeeds, setScanningSeeds] = useState(false);

  const [tier, setTier] = useState<MarketPriorityTier>('P1_ACTIVE');
  const [weight, setWeight] = useState(70);
  const [strategy, setStrategy] = useState('');
  const [lang, setLang] = useState('English');
  const [channels, setChannels] = useState<MarketChannel[]>(['EMAIL', 'LINKEDIN']);
  const [localKw, setLocalKw] = useState('');
  const [negKw, setNegKw] = useState('');
  const [exclRoles, setExclRoles] = useState('');
  const [incoterm, setIncoterm] = useState('FOB');
  const [currency, setCurrency] = useState('USD');
  const [payment, setPayment] = useState('');
  const [certNote, setCertNote] = useState('');
  const [forbidden, setForbidden] = useState('');

  const load = useCallback(async () => {
    if (!hasLoadedOnceRef.current) setLoading(true);
    setLoadError('');
    try {
      const res = await apiRequest<{ playbooks: MarketAiPlaybook[] }>(`/companies/${encodeURIComponent(companyId)}/markets/playbooks`);
      const list = res.playbooks ?? [];
      setPlaybooks(list);
      setSelectedKey((prev) => (list.some((p) => p.playbookKey === prev) ? prev : (list[0]?.playbookKey ?? '')));
      hasLoadedOnceRef.current = true;
    } catch (cause) {
      setPlaybooks([]);
      setLoadError(cause instanceof Error ? cause.message : '加载分国 AI 作业打法失败');
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    hasLoadedOnceRef.current = false;
  }, [companyId]);

  useEffect(() => {
    void load();
  }, [load, refreshTrigger]);

  const active = playbooks.find((p) => p.playbookKey === selectedKey) ?? playbooks[0] ?? null;

  useEffect(() => {
    if (!active) return;
    onActiveChangeRef.current?.({ countryCode: active.countryCode, productName: active.productName });
  }, [active?.countryCode, active?.productName]);

  useEffect(() => {
    if (!active) {
      setGlobalPlan(null);
      setGlobalHarvest(null);
      return;
    }
    let cancelled = false;
    setGlobalHarvest(null);
    void apiRequest<{ plan: GlobalDiscoveryPlanView }>(`/companies/${encodeURIComponent(companyId)}/intelligence/global-discovery-plan`, {
      method: 'POST',
      body: { countryCode: active.countryCode, productName: active.productName, runLiveSeedScan: false },
    })
      .then((res) => {
        if (!cancelled) setGlobalPlan(res.plan ?? null);
      })
      .catch(() => {
        if (!cancelled) setGlobalPlan(null);
      });
    return () => {
      cancelled = true;
    };
  }, [companyId, active?.playbookKey, active?.countryCode, active?.productName]);

  const handleRunSeedScan = async () => {
    if (!active || scanningSeeds) return;
    setScanningSeeds(true);
    try {
      const res = await apiRequest<{ plan: GlobalDiscoveryPlanView; harvest: GlobalSeedHarvestView }>(
        `/companies/${encodeURIComponent(companyId)}/intelligence/global-discovery-plan`,
        {
          method: 'POST',
          body: { countryCode: active.countryCode, productName: active.productName, runLiveSeedScan: true },
        },
      );
      setGlobalPlan(res.plan);
      setGlobalHarvest(res.harvest);
      message.success(
        `已完成「${res.plan.countryNameZh}」跨行业权威种子扫描：命中 ${res.harvest.seeds.length} 家存续企业、${res.harvest.newsSignals.length} 条行业动态`,
      );
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '全球权威种子扫描失败');
    } finally {
      setScanningSeeds(false);
    }
  };

  const startEdit = () => {
    if (!active) return;
    setTier(active.priorityTier);
    setWeight(active.priorityWeight);
    setStrategy(active.entryStrategy);
    setLang(active.outreachLanguage);
    setChannels(active.channelOrder);
    setLocalKw(active.searchDirectives.localKeywords.join('、'));
    setNegKw(active.searchDirectives.negativeKeywords.join('、'));
    setExclRoles(active.searchDirectives.excludedBuyerTypes.join('、'));
    setIncoterm(active.commercialGuardrails.defaultIncoterm);
    setCurrency(active.commercialGuardrails.defaultCurrency);
    setPayment(active.commercialGuardrails.paymentTerms);
    setCertNote(active.commercialGuardrails.certDisclaimer);
    setForbidden(active.forbiddenClaims.join('\n'));
    setEditing(true);
  };

  const handleCompile = async () => {
    if (!active || !canWrite || compiling) return;
    setCompiling(true);
    try {
      const res = await apiRequest<{ playbooks: MarketAiPlaybook[]; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/markets/playbooks/compile`,
        { method: 'POST', body: { productName: active.productName, countryCode: active.countryCode } },
      );
      setPlaybooks(res.playbooks ?? []);
      message.success(res.message || '已完成分国 AI 作业打法编译');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '编译失败');
    } finally {
      setCompiling(false);
    }
  };

  const confirmRunSeedScan = () => {
    if (!active || scanningSeeds) return;
    modal.confirm({
      title: `确认联网试跑「${active.countryName}」多源买家种子？`,
      content: `将实时查询 ${active.countryName} 的全球法人库、公开招采及当地行业动态，验证「${active.productName}」找客通道命中效果。`,
      okText: '确认试跑',
      cancelText: '取消',
      onOk: () => handleRunSeedScan(),
    });
  };

  const confirmCompile = () => {
    if (!active || !canWrite || compiling) return;
    modal.confirm({
      title: `确认调用 AI 深度编译「${active.countryName}」分国打法？`,
      content: `将结合企业画像、产品说明书与最新市场情报重新生成「${active.countryName} · ${active.productName}」的语种、找客词组与红线打法（你手动锁定的字段会自动保留）。`,
      okText: '确认编译',
      cancelText: '取消',
      onOk: () => handleCompile(),
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!active || !canWrite || saving) return;
    const patch: Record<string, unknown> = {
      productName: active.productName,
      countryCode: active.countryCode,
    };
    if (tier !== active.priorityTier) patch.priorityTier = tier;
    if (weight !== active.priorityWeight) patch.priorityWeight = weight;
    if (strategy.trim() !== active.entryStrategy) patch.entryStrategy = strategy.trim();
    if (lang.trim() !== active.outreachLanguage) patch.outreachLanguage = lang.trim();
    if (JSON.stringify(channels) !== JSON.stringify(active.channelOrder)) patch.channelOrder = channels;
    const nextLocal = splitComma(localKw);
    const nextNeg = splitComma(negKw);
    const nextExcl = splitComma(exclRoles);
    if (
      JSON.stringify(nextLocal) !== JSON.stringify(active.searchDirectives.localKeywords) ||
      JSON.stringify(nextNeg) !== JSON.stringify(active.searchDirectives.negativeKeywords) ||
      JSON.stringify(nextExcl) !== JSON.stringify(active.searchDirectives.excludedBuyerTypes)
    ) {
      patch.searchDirectives = {
        localKeywords: nextLocal,
        negativeKeywords: nextNeg,
        excludedBuyerTypes: nextExcl,
      };
    }
    if (
      incoterm.trim() !== active.commercialGuardrails.defaultIncoterm ||
      currency.trim() !== active.commercialGuardrails.defaultCurrency ||
      payment.trim() !== active.commercialGuardrails.paymentTerms ||
      certNote.trim() !== active.commercialGuardrails.certDisclaimer
    ) {
      patch.commercialGuardrails = {
        defaultIncoterm: incoterm.trim(),
        defaultCurrency: currency.trim(),
        paymentTerms: payment.trim(),
        certDisclaimer: certNote.trim(),
      };
    }
    const nextForbidden = splitLines(forbidden);
    if (JSON.stringify(nextForbidden) !== JSON.stringify(active.forbiddenClaims)) patch.forbiddenClaims = nextForbidden;

    setSaving(true);
    try {
      const res = await apiRequest<{ playbooks: MarketAiPlaybook[]; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/markets/playbooks`,
        { method: 'PUT', body: patch },
      );
      setPlaybooks(res.playbooks ?? []);
      setEditing(false);
      message.success(res.message || '已保存并锁定分国 AI 作业打法');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <section className="aid-panel" aria-label="全球市场分国 AI 作业打法">
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
        </div>
      </section>
    );
  }
  if (loadError) {
    return (
      <section className="aid-panel" aria-label="全球市场分国 AI 作业打法">
        <div className="aid-head">
          <div className="aid-title-group">
            <h2>全球市场 · 分国 AI 作业打法</h2>
            <p className="aid-subtitle">{loadError}</p>
          </div>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
            重试加载
          </button>
        </div>
      </section>
    );
  }
  if (!playbooks.length || !active) {
    return (
      <section className="aid-panel" aria-label="全球市场分国 AI 作业打法">
        <div className="aid-head">
          <div className="aid-title-group">
            <h2>全球市场 · 分国 AI 作业打法</h2>
            <p className="aid-subtitle">
              选定目标开发国家或在上方探索器启动 AI 市场推演后，系统将自动为每个国家生成专属语种、开发渠道与准入红线打法。
            </p>
          </div>
        </div>
      </section>
    );
  }

  const toggleChannel = (ch: MarketChannel) => {
    setChannels((prev) => {
      if (prev.includes(ch)) return prev.length > 1 ? prev.filter((x) => x !== ch) : prev;
      return [...prev, ch];
    });
  };

  return (
    <section className="aid-panel" aria-label="全球市场分国 AI 作业打法">
      <div className="aid-head">
        <div className="aid-title-group">
          <div className="aid-title-row">
            <h2>全球市场 · 给 AI 用的分国作业打法</h2>
            <span className="aid-badge aid-badge-indigo">
              {active.countryName} ({active.countryCode}) · {active.productName}
            </span>
            <span
              className={`aid-badge ${
                active.targetState === 'ACTIVE' ? 'aid-badge-ok' : active.targetState === 'PAUSED' ? 'aid-badge-warn' : ''
              }`}
            >
              {active.targetState === 'ACTIVE' ? '已选定开发' : active.targetState === 'PAUSED' ? '已暂停' : '报告候选'}
            </span>
            <span className="aid-badge">
              {MARKET_PRIORITY_TIER_LABELS[active.priorityTier]} · 权重 {active.priorityWeight}
            </span>
          </div>
          <p className="aid-subtitle">
            直接驱动下游 AI 找买家排程权重、语种、渠道顺序、防偏排除词与报价条款；重跑市场报告后人工锁定项自动保留。
          </p>
        </div>
        <div className="aid-actions">
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => setShowPrompt((v) => !v)}>
            {showPrompt ? '收起 AI 原文' : '查看 AI 读取原文'}
          </button>
          {canWrite && !editing ? (
            <>
              <button type="button" className="rg-btn rg-btn-sm" onClick={startEdit}>
                编辑修订并锁定
              </button>
              <button type="button" className="rg-btn rg-btn-sm rg-btn-primary" disabled={compiling} onClick={confirmCompile}>
                {compiling ? '编译中…' : 'AI 深度编译'}
              </button>
            </>
          ) : null}
        </div>
      </div>

      <div className="aid-playbook-tabs">
        {playbooks.map((pb) => (
          <button
            key={pb.playbookKey}
            type="button"
            className={`aid-playbook-pill${pb.playbookKey === active.playbookKey ? ' active' : ''}`}
            onClick={() => {
              setSelectedKey(pb.playbookKey);
              setEditing(false);
            }}
          >
            <span
              className={`aid-dot ${pb.targetState === 'ACTIVE' ? 'aid-dot-active' : pb.targetState === 'PAUSED' ? 'aid-dot-paused' : ''}`}
            />
            <span>
              {pb.countryName} ({pb.countryCode})
            </span>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>{pb.priorityWeight}</span>
          </button>
        ))}
      </div>

      {showPrompt && active.aiPromptPreview ? (
        <div className="aid-prompt-box">
          <div className="aid-prompt-head">
            <span>所见即 AI 所读（{active.countryName} 分国打法的完整原文）</span>
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              onClick={() => {
                void navigator.clipboard.writeText(active.aiPromptPreview ?? '');
                message.success('已复制分国 AI 打法原文');
              }}
            >
              复制全文
            </button>
          </div>
          <pre className="aid-prompt-pre">{active.aiPromptPreview}</pre>
        </div>
      ) : null}

      {editing ? (
        <form className="aid-form" onSubmit={(e) => void handleSave(e)}>
          <div className="aid-grid-2">
            <label className="aid-field">
              开发优先级
              <select value={tier} onChange={(e) => setTier(e.target.value as MarketPriorityTier)}>
                {MARKET_PRIORITY_TIERS.map((t) => (
                  <option key={t} value={t}>
                    {MARKET_PRIORITY_TIER_LABELS[t]}
                  </option>
                ))}
              </select>
            </label>
            <label className="aid-field">
              托管排程权重（1–100，越高越优先自动找买家）
              <input type="number" min={1} max={100} value={weight} onChange={(e) => setWeight(Number(e.target.value) || 70)} />
            </label>
          </div>
          <div className="aid-grid-2">
            <label className="aid-field">
              触达与回复目标语种（覆盖系统默认语种映射）
              <input value={lang} onChange={(e) => setLang(e.target.value)} placeholder="如 Portuguese / Spanish / English / Arabic" />
            </label>
            <div className="aid-field">
              <span>优先触达通道顺序</span>
              <div className="aid-check-row" style={{ paddingTop: 6 }}>
                {MARKET_CHANNELS.map((ch) => (
                  <label key={ch}>
                    <input type="checkbox" checked={channels.includes(ch)} onChange={() => toggleChannel(ch)} />
                    {MARKET_CHANNEL_LABELS[ch]}
                  </label>
                ))}
              </div>
            </div>
          </div>
          <label className="aid-field">
            该国切入打法（给 AI 的执行策略）
            <textarea value={strategy} onChange={(e) => setStrategy(e.target.value)} />
          </label>
          <div className="aid-grid-2">
            <label className="aid-field">
              当地检索关键词（逗号分隔）
              <textarea value={localKw} onChange={(e) => setLocalKw(e.target.value)} />
            </label>
            <label className="aid-field">
              负向排除词（逗号分隔，搜客严禁混入）
              <textarea value={negKw} onChange={(e) => setNegKw(e.target.value)} />
            </label>
          </div>
          <div className="aid-grid-2">
            <label className="aid-field">
              剔除买家类型（逗号分隔）
              <input value={exclRoles} onChange={(e) => setExclRoles(e.target.value)} />
            </label>
            <label className="aid-field">
              默认条款与币种（如 FOB / USD）
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <input value={incoterm} onChange={(e) => setIncoterm(e.target.value)} placeholder="FOB" />
                <input value={currency} onChange={(e) => setCurrency(e.target.value)} placeholder="USD" />
              </div>
            </label>
          </div>
          <div className="aid-grid-2">
            <label className="aid-field">
              该国付款底线
              <input value={payment} onChange={(e) => setPayment(e.target.value)} />
            </label>
            <label className="aid-field">
              准入合规免责口径
              <input value={certNote} onChange={(e) => setCertNote(e.target.value)} />
            </label>
          </div>
          <label className="aid-field">
            该国禁说红线（每行一条）
            <textarea value={forbidden} onChange={(e) => setForbidden(e.target.value)} />
          </label>
          <div className="aid-actions aid-sticky-actions">
            <button type="submit" className="rg-btn rg-btn-sm rg-btn-primary" disabled={saving}>
              {saving ? '保存中…' : '保存并锁定该国打法'}
            </button>
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </form>
      ) : (
        <div className="aid-grid-2">
          <div className="aid-block">
            <h4>
              <span>切入打法与语种通道</span>
              <span className="aid-badge">{active.outreachLanguage}</span>
            </h4>
            <p>{active.entryStrategy}</p>
            <div className="aid-tags">
              {active.channelOrder.map((ch, idx) => (
                <span key={ch} className="aid-tag">
                  {idx + 1}. {MARKET_CHANNEL_LABELS[ch]}
                </span>
              ))}
            </div>
          </div>
          <div className="aid-block">
            <h4>搜客关键词与防偏排除</h4>
            <div className="aid-tags">
              {active.searchDirectives.localKeywords.slice(0, 6).map((k) => (
                <span key={k} className="aid-tag aid-tag-mono">
                  {k}
                </span>
              ))}
              {active.searchDirectives.negativeKeywords.slice(0, 5).map((k) => (
                <span key={k} className="aid-tag aid-tag-danger">
                  排除：{k}
                </span>
              ))}
            </div>
          </div>
          <div className="aid-block">
            <h4>准入门槛与商务护栏</h4>
            <p style={{ fontSize: 12.5 }}>
              <strong>
                {active.commercialGuardrails.defaultIncoterm} · {active.commercialGuardrails.defaultCurrency}
              </strong>{' '}
              ｜ {active.commercialGuardrails.paymentTerms}
            </p>
            {active.complianceGates.length ? (
              <ul className="aid-list">
                {active.complianceGates.slice(0, 4).map((g, i) => (
                  <li key={i}>
                    [{g.status === 'VERIFIED' ? '已具备' : g.status === 'GAP' ? '缺口' : '待核'}] {g.standard}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <div className="aid-block aid-block-redline">
            <h4>该国严禁触碰红线</h4>
            <ul className="aid-list aid-list-danger">
              {active.forbiddenClaims.length ? (
                active.forbiddenClaims.slice(0, 5).map((r, i) => <li key={i}>{r}</li>)
              ) : (
                <li>不得承诺未经核准的目的国当地认证或违约条款。</li>
              )}
            </ul>
          </div>

          {globalPlan ? (
            <details className="bi-checks-details bi-span-2">
              <summary>
                查看该国 AI 底层检索词组与推荐通道（{PRODUCT_OFFERING_MODE_LABELS[globalPlan.offeringMode]} · {globalPlan.languageName} ·{' '}
                {globalPlan.recommendedChannels.length} 条通道）
              </summary>
              <div className="gd-panel" style={{ marginTop: 10 }}>
                <div className="gd-head">
                  <div className="aid-tags">
                    <span className="aid-badge aid-badge-indigo">{PRODUCT_OFFERING_MODE_LABELS[globalPlan.offeringMode]}</span>
                    <span className="aid-badge">{globalPlan.industryLabel}</span>
                    <span className="aid-badge">当地语种：{globalPlan.languageName}</span>
                    <span className="aid-badge">
                      {globalPlan.usePublicProcurement ? '启用公开招采 + 商业通道' : '纯商业渠道优先（跳过无效政采）'}
                    </span>
                  </div>
                  <button type="button" className="rg-btn rg-btn-sm" disabled={scanningSeeds} onClick={confirmRunSeedScan}>
                    {scanningSeeds ? '正在快速验证…' : '快速试跑多源种子'}
                  </button>
                </div>

                <div className="gd-columns">
                  <div className="gd-col">
                    <div className="gd-label">自动适配的该国找客通道</div>
                    <ul className="bi-item-list">
                      {globalPlan.recommendedChannels.map((ch) => (
                        <li key={ch.key}>
                          <span className="aid-badge">{BUYER_SOURCE_TIER_LABELS[ch.tier]}</span> <strong>{ch.label}</strong>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="gd-col">
                    <div className="gd-label">当地语种检索词组</div>
                    <ul className="gd-query-list">
                      {globalPlan.localizedQueries.map((q, idx) => (
                        <li key={idx}>
                          <code>{q}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>

                {globalHarvest ? (
                  <div className="gd-harvest">
                    <div className="gd-coverage-strip">
                      {globalHarvest.coverage.map((c) => (
                        <span
                          key={c.sourceKey}
                          className={`aid-badge ${c.status === 'HIT' ? 'aid-badge-ok' : c.status === 'ERROR' ? 'aid-badge-warn' : ''}`}
                        >
                          {c.sourceName}：{c.status === 'HIT' ? `命中 ${c.hitCount}` : c.detail}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            </details>
          ) : null}
        </div>
      )}
    </section>
  );
}
