/**
 * 潜在客户单客 AI 作业档案面板（BUYER_AI_BRIEF）：
 * 复用于客户总表（/customers 抽屉）、收件箱右侧栏（/inbox）与正式报价页（/quotation）：
 * - 展示「所见即 AI 所读」完整喂模预览（单客判定、绑定产品、破冰角度、语种通道、VIP 托管层级、单客报价覆盖、客户记忆与红线）；
 * - 支持「AI 深度编译」与「在线编辑并锁定」，重跑发现或导入消息永不覆盖人工指令。
 */
import { useCallback, useEffect, useState } from 'react';
import { App } from 'antd';
import {
  BUYER_AUTONOMY_TIER_LABELS,
  BUYER_AUTONOMY_TIERS,
  BUYER_FIT_VERDICT_LABELS,
  BUYER_FIT_VERDICTS,
  BUYER_FRESHNESS_LABELS,
  BUYER_SOURCE_TIER_LABELS,
  MARKET_CHANNEL_LABELS,
  MARKET_CHANNELS,
  type BuyerAiBrief,
  type BuyerAutonomyTier,
  type BuyerFitVerdict,
  type BuyerIntelligenceDossier,
  type MarketChannel,
} from '@firefly/shared';
import { apiRequest } from '../api/client';
import '../styles/ai-dossiers.css';

type MemoryRecord = {
  id?: string;
  kind?: string;
  text?: string;
  author?: string;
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

export function BuyerAiBriefPanel({
  companyId,
  customerId,
  canWrite,
  compact = false,
  onUpdated,
  onIntelRefreshed,
}: {
  companyId: string;
  customerId: string;
  canWrite: boolean;
  compact?: boolean;
  onUpdated?: (brief: BuyerAiBrief) => void;
  onIntelRefreshed?: () => void;
}) {
  const { message } = App.useApp();
  const [brief, setBrief] = useState<BuyerAiBrief | null>(null);
  const [intel, setIntel] = useState<BuyerIntelligenceDossier | null>(null);
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [showPrompt, setShowPrompt] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [refreshingIntel, setRefreshingIntel] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  const [fitVerdict, setFitVerdict] = useState<BuyerFitVerdict>('MEDIUM');
  const [autonomyTier, setAutonomyTier] = useState<BuyerAutonomyTier>('FOLLOW_GLOBAL');
  const [linkedProducts, setLinkedProducts] = useState('');
  const [preferredLanguage, setPreferredLanguage] = useState('English');
  const [preferredChannel, setPreferredChannel] = useState<MarketChannel>('EMAIL');
  const [aiSummary, setAiSummary] = useState('');
  const [outreachAngle, setOutreachAngle] = useState('');
  const [hookPoints, setHookPoints] = useState('');
  const [humanNotes, setHumanNotes] = useState('');
  const [redlines, setRedlines] = useState('');
  const [incoterm, setIncoterm] = useState('');
  const [currency, setCurrency] = useState('');
  const [marginPct, setMarginPct] = useState('');
  const [paymentTerms, setPaymentTerms] = useState('');
  const [specialNote, setSpecialNote] = useState('');

  const load = useCallback(async () => {
    if (!companyId || !customerId) return;
    setLoading(true);
    setLoadError('');
    try {
      const [briefRes, intelRes] = await Promise.all([
        apiRequest<{ brief: BuyerAiBrief; communicationMemory: MemoryRecord[] }>(
          `/companies/${encodeURIComponent(companyId)}/customers/${encodeURIComponent(customerId)}/ai-brief`,
        ),
        apiRequest<{ dossier: BuyerIntelligenceDossier }>(
          `/companies/${encodeURIComponent(companyId)}/customers/${encodeURIComponent(customerId)}/intelligence`,
        ).catch(() => ({ dossier: null })),
      ]);
      setBrief(briefRes.brief);
      setMemories(briefRes.communicationMemory ?? []);
      setIntel(intelRes.dossier);
    } catch (cause) {
      setBrief(null);
      setIntel(null);
      setLoadError(cause instanceof Error ? cause.message : '加载单客 AI 作业档案失败');
    } finally {
      setLoading(false);
    }
  }, [companyId, customerId]);

  const handleRefreshIntel = async () => {
    if (!canWrite || refreshingIntel) return;
    setRefreshingIntel(true);
    try {
      const res = await apiRequest<{
        dossier: BuyerIntelligenceDossier;
        message?: string;
      }>(`/companies/${encodeURIComponent(companyId)}/customers/${encodeURIComponent(customerId)}/intelligence/refresh`, {
        method: 'POST',
        body: {},
      });
      setIntel(res.dossier);
      // 同步刷新单客 AI 作业档案，让自动反哺的新招采/新闻抓手与红线立刻可见
      const briefRes = await apiRequest<{ brief: BuyerAiBrief; communicationMemory: MemoryRecord[] }>(
        `/companies/${encodeURIComponent(companyId)}/customers/${encodeURIComponent(customerId)}/ai-brief`,
      ).catch(() => null);
      if (briefRes) {
        setBrief(briefRes.brief);
        setMemories(briefRes.communicationMemory ?? []);
        onUpdated?.(briefRes.brief);
      }
      onIntelRefreshed?.();
      message.success(res.message || '已完成多源权威情报刷新');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '权威情报刷新失败');
    } finally {
      setRefreshingIntel(false);
    }
  };

  useEffect(() => {
    setEditing(false);
    setShowPrompt(false);
    void load();
  }, [load]);

  const startEdit = () => {
    if (!brief) return;
    setFitVerdict(brief.fitVerdict);
    setAutonomyTier(brief.autonomyTier);
    setLinkedProducts(brief.linkedProducts.join('、'));
    setPreferredLanguage(brief.preferredLanguage);
    setPreferredChannel(brief.preferredChannel);
    setAiSummary(brief.aiSummary);
    setOutreachAngle(brief.outreachAngle);
    setHookPoints(brief.hookPoints.join('\n'));
    setHumanNotes(brief.humanReviewNotes);
    setRedlines(brief.riskRedlines.join('\n'));
    setIncoterm(brief.pricingOverride.incoterm ?? '');
    setCurrency(brief.pricingOverride.currency ?? '');
    setMarginPct(brief.pricingOverride.targetMarginPct ?? '');
    setPaymentTerms(brief.pricingOverride.paymentTerms ?? '');
    setSpecialNote(brief.pricingOverride.specialNote ?? '');
    setEditing(true);
  };

  const handleCompile = async () => {
    if (!canWrite || compiling) return;
    setCompiling(true);
    try {
      const res = await apiRequest<{ brief: BuyerAiBrief; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/customers/${encodeURIComponent(customerId)}/ai-brief/compile`,
        { method: 'POST', body: {} },
      );
      setBrief(res.brief);
      onUpdated?.(res.brief);
      message.success(res.message || '已完成单客 AI 作业档案编译');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '编译失败');
    } finally {
      setCompiling(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!brief || !canWrite || saving) return;
    const patch: Record<string, unknown> = {};
    if (fitVerdict !== brief.fitVerdict) patch.fitVerdict = fitVerdict;
    if (autonomyTier !== brief.autonomyTier) patch.autonomyTier = autonomyTier;
    const nextProds = splitComma(linkedProducts);
    if (JSON.stringify(nextProds) !== JSON.stringify(brief.linkedProducts)) patch.linkedProducts = nextProds;
    if (preferredLanguage.trim() !== brief.preferredLanguage) patch.preferredLanguage = preferredLanguage.trim();
    if (preferredChannel !== brief.preferredChannel) patch.preferredChannel = preferredChannel;
    if (aiSummary.trim() !== brief.aiSummary) patch.aiSummary = aiSummary.trim();
    if (outreachAngle.trim() !== brief.outreachAngle) patch.outreachAngle = outreachAngle.trim();
    const nextHooks = splitLines(hookPoints);
    if (JSON.stringify(nextHooks) !== JSON.stringify(brief.hookPoints)) patch.hookPoints = nextHooks;
    if (humanNotes.trim() !== brief.humanReviewNotes) patch.humanReviewNotes = humanNotes.trim();
    const nextRed = splitLines(redlines);
    if (JSON.stringify(nextRed) !== JSON.stringify(brief.riskRedlines)) patch.riskRedlines = nextRed;

    const nextPricing = {
      ...(incoterm.trim() ? { incoterm: incoterm.trim() } : {}),
      ...(currency.trim() ? { currency: currency.trim() } : {}),
      ...(marginPct.trim() ? { targetMarginPct: marginPct.trim() } : {}),
      ...(paymentTerms.trim() ? { paymentTerms: paymentTerms.trim() } : {}),
      ...(specialNote.trim() ? { specialNote: specialNote.trim() } : {}),
    };
    if (JSON.stringify(nextPricing) !== JSON.stringify(brief.pricingOverride)) {
      patch.pricingOverride = nextPricing;
    }

    if (!Object.keys(patch).length) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      const res = await apiRequest<{ brief: BuyerAiBrief; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/customers/${encodeURIComponent(customerId)}/ai-brief`,
        { method: 'PUT', body: patch },
      );
      setBrief(res.brief);
      onUpdated?.(res.brief);
      setEditing(false);
      message.success(res.message || '已保存并锁定单客 AI 作业档案');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="aid-panel aid-panel-compact">
        <span className="aid-subtitle">正在加载单客 AI 作业档案…</span>
      </div>
    );
  }
  if (!brief) {
    return (
      <div className="aid-panel aid-panel-compact">
        <div className="aid-head">
          <div className="aid-title-group">
            <h3>AI 作业档案</h3>
            <p className="aid-subtitle">{loadError || '暂未生成该客户的单客 AI 作业档案。'}</p>
          </div>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
            重试加载
          </button>
        </div>
      </div>
    );
  }

  return (
    <section className={`aid-panel${compact ? ' aid-panel-compact' : ''}`} aria-label="单客 AI 作业档案">
      <div className="aid-head">
        <div className="aid-title-group">
          <div className="aid-title-row">
            <h3>AI 作业档案</h3>
            <span
              className={`aid-badge ${
                brief.fitVerdict === 'HIGH' ? 'aid-badge-ok' : brief.fitVerdict === 'DISQUALIFIED' ? 'aid-badge-danger' : 'aid-badge-indigo'
              }`}
            >
              {BUYER_FIT_VERDICT_LABELS[brief.fitVerdict]}
            </span>
            <span className={`aid-badge ${brief.autonomyTier === 'FOLLOW_GLOBAL' ? '' : 'aid-badge-warn'}`}>
              {BUYER_AUTONOMY_TIER_LABELS[brief.autonomyTier]}
            </span>
          </div>
          <p className="aid-subtitle">
            {brief.preferredLanguage} · {MARKET_CHANNEL_LABELS[brief.preferredChannel]}
            {brief.linkedProducts.length ? ` · 绑定：${brief.linkedProducts.join('、')}` : ' · 未绑定产品'}
          </p>
        </div>
        <div className="aid-actions">
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => setShowPrompt((v) => !v)}>
            {showPrompt ? '收起原文' : 'AI 读取原文'}
          </button>
          {canWrite && !editing ? (
            <>
              <button type="button" className="rg-btn rg-btn-sm" onClick={startEdit}>
                修订锁定
              </button>
              <button type="button" className="rg-btn rg-btn-sm rg-btn-primary" disabled={compiling} onClick={() => void handleCompile()}>
                {compiling ? '编译中…' : 'AI 编译'}
              </button>
            </>
          ) : null}
        </div>
      </div>

      {showPrompt && brief.aiPromptPreview ? (
        <div className="aid-prompt-box">
          <div className="aid-prompt-head">
            <span>所见即 AI 所读（开发信 / 回复 / 托管 / 报价共享）</span>
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              onClick={() => {
                void navigator.clipboard.writeText(brief.aiPromptPreview ?? '');
                message.success('已复制单客 AI 作业档案');
              }}
            >
              复制
            </button>
          </div>
          <pre className="aid-prompt-pre">{brief.aiPromptPreview}</pre>
        </div>
      ) : null}

      {editing ? (
        <form className="aid-form" onSubmit={(e) => void handleSave(e)}>
          <div className={compact ? 'aid-form' : 'aid-grid-2'}>
            <label className="aid-field">
              匹配判定
              <select value={fitVerdict} onChange={(e) => setFitVerdict(e.target.value as BuyerFitVerdict)}>
                {BUYER_FIT_VERDICTS.map((v) => (
                  <option key={v} value={v}>
                    {BUYER_FIT_VERDICT_LABELS[v]}
                  </option>
                ))}
              </select>
            </label>
            <label className="aid-field">
              单客托管权限（VIP 可设为强制人工批示）
              <select value={autonomyTier} onChange={(e) => setAutonomyTier(e.target.value as BuyerAutonomyTier)}>
                {BUYER_AUTONOMY_TIERS.map((v) => (
                  <option key={v} value={v}>
                    {BUYER_AUTONOMY_TIER_LABELS[v]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="aid-field">
            绑定本方产品线（逗号分隔；确保手工/冷询盘客户也能精准匹配产品事实）
            <input value={linkedProducts} onChange={(e) => setLinkedProducts(e.target.value)} placeholder="如：钢化玻璃绝缘子 U120B" />
          </label>
          <div className={compact ? 'aid-form' : 'aid-grid-2'}>
            <label className="aid-field">
              沟通目标语种
              <input value={preferredLanguage} onChange={(e) => setPreferredLanguage(e.target.value)} />
            </label>
            <label className="aid-field">
              优先联系通道
              <select value={preferredChannel} onChange={(e) => setPreferredChannel(e.target.value as MarketChannel)}>
                {MARKET_CHANNELS.map((c) => (
                  <option key={c} value={c}>
                    {MARKET_CHANNEL_LABELS[c]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="aid-field">
            给 AI 的客户作业摘要
            <textarea value={aiSummary} onChange={(e) => setAiSummary(e.target.value)} />
          </label>
          <label className="aid-field">
            破冰/跟进切入角度
            <textarea value={outreachAngle} onChange={(e) => setOutreachAngle(e.target.value)} />
          </label>
          <label className="aid-field">
            有据可查的沟通抓手（每行一条）
            <textarea value={hookPoints} onChange={(e) => setHookPoints(e.target.value)} />
          </label>
          <label className="aid-field">
            人工批注与专项指令（AI 拟稿与托管必须遵守）
            <textarea
              value={humanNotes}
              onChange={(e) => setHumanNotes(e.target.value)}
              placeholder="如：对方是老客户转介绍，语气更直接，可主动提供 5 片免费样品"
            />
          </label>
          <div className={compact ? 'aid-form' : 'aid-grid-2'}>
            <label className="aid-field">
              单客条款与币种覆盖（留空则沿用市场默认）
              <div className="aid-subgrid-2">
                <input value={incoterm} onChange={(e) => setIncoterm(e.target.value)} placeholder="FOB / CIF" />
                <input value={currency} onChange={(e) => setCurrency(e.target.value)} placeholder="USD / EUR" />
              </div>
            </label>
            <label className="aid-field">
              单客目标毛利率 (%) 与付款覆盖
              <div className={compact ? 'aid-form' : 'aid-subgrid-margin'}>
                <input value={marginPct} onChange={(e) => setMarginPct(e.target.value)} placeholder="毛利率如 15" />
                <input value={paymentTerms} onChange={(e) => setPaymentTerms(e.target.value)} placeholder="30% T/T" />
              </div>
            </label>
          </div>
          <label className="aid-field">
            单客报价特殊说明
            <input value={specialNote} onChange={(e) => setSpecialNote(e.target.value)} placeholder="如：老客户可免首次样品模具费" />
          </label>
          <label className="aid-field">
            对该客户的严禁红线（每行一条）
            <textarea value={redlines} onChange={(e) => setRedlines(e.target.value)} />
          </label>
          <div className="aid-actions aid-sticky-actions">
            <button type="submit" className="rg-btn rg-btn-sm rg-btn-primary" disabled={saving}>
              {saving ? '保存中…' : '保存并锁定'}
            </button>
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </form>
      ) : (
        <div className={compact ? 'aid-form' : 'aid-grid-2'}>
          <div className="aid-block">
            <h4>切入角度与客户摘要</h4>
            <p>{brief.aiSummary}</p>
            <p style={{ fontSize: 12.5 }}>
              <strong>切入：</strong>
              {brief.outreachAngle}
            </p>
            {brief.hookPoints.length ? (
              <ul className="aid-list">
                {brief.hookPoints.slice(0, 4).map((h, i) => (
                  <li key={i}>{h}</li>
                ))}
              </ul>
            ) : null}
          </div>

          <div className="aid-block">
            {(() => {
              const dedupedMemories: Array<{ key: string; kind?: string; text: string; count: number }> = [];
              const memIndex = new Map<string, number>();
              for (const m of memories) {
                const text = (m.text ?? '').trim();
                if (!text) continue;
                const k = `${m.kind ?? ''}|${text}`;
                const existingIdx = memIndex.get(k);
                if (existingIdx !== undefined) {
                  dedupedMemories[existingIdx]!.count += 1;
                } else {
                  memIndex.set(k, dedupedMemories.length);
                  dedupedMemories.push({ key: m.id || k, kind: m.kind, text, count: 1 });
                }
              }
              return (
                <>
                  <h4>客户记忆与人工指令（{dedupedMemories.length} 条）</h4>
                  {brief.humanReviewNotes ? (
                    <p style={{ fontSize: 12.5, color: 'var(--accent)', fontWeight: 560 }}>[人工指令] {brief.humanReviewNotes}</p>
                  ) : null}
                  {dedupedMemories.length ? (
                    <ul className="aid-list">
                      {dedupedMemories.slice(-5).map((m) => (
                        <li key={m.key}>
                          {m.kind ? `[${m.kind}] ` : ''}
                          {m.text}
                          {m.count > 1 ? `（×${m.count}）` : ''}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="aid-subtitle">暂无往来沉淀记忆</p>
                  )}
                </>
              );
            })()}
          </div>

          {brief.pricingOverride.incoterm ||
          brief.pricingOverride.currency ||
          brief.pricingOverride.targetMarginPct ||
          brief.pricingOverride.paymentTerms ||
          brief.pricingOverride.specialNote ? (
            <div className="aid-block">
              <h4>单客报价覆盖口径</h4>
              <p style={{ fontSize: 12.5 }}>
                {[
                  brief.pricingOverride.incoterm && `条款 ${brief.pricingOverride.incoterm}`,
                  brief.pricingOverride.currency && `币种 ${brief.pricingOverride.currency}`,
                  brief.pricingOverride.targetMarginPct && `毛利 ${brief.pricingOverride.targetMarginPct}%`,
                  brief.pricingOverride.paymentTerms && `付款 ${brief.pricingOverride.paymentTerms}`,
                  brief.pricingOverride.specialNote,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
          ) : null}

          <div className="aid-block aid-block-redline">
            <h4>单客严禁红线</h4>
            <ul className="aid-list aid-list-danger">
              {brief.riskRedlines.length ? (
                brief.riskRedlines.slice(0, 5).map((r, i) => <li key={i}>{r}</li>)
              ) : (
                <li>遵循企业与国家默认红线，严禁虚构承诺。</li>
              )}
            </ul>
          </div>
        </div>
      )}

      {intel ? (
        <section className="bi-ledger" aria-label="多源权威情报与保鲜状态">
          <div className="bi-head">
            <div className="aid-title-group">
              <div className="aid-title-row">
                <h4>多源权威情报与保鲜</h4>
                <span
                  className={`aid-badge ${
                    intel.authorityScore >= 65 ? 'aid-badge-ok' : intel.authorityScore >= 35 ? 'aid-badge-indigo' : 'aid-badge-warn'
                  }`}
                >
                  权威分 {intel.authorityScore}/100
                </span>
                {intel.highestTier ? (
                  <span className="aid-badge aid-badge-indigo">{BUYER_SOURCE_TIER_LABELS[intel.highestTier]}</span>
                ) : null}
                <span
                  className={`aid-badge ${
                    intel.freshnessStatus === 'FRESH'
                      ? 'aid-badge-ok'
                      : intel.freshnessStatus === 'NEVER_CHECKED' || intel.freshnessStatus === 'STALE'
                        ? 'aid-badge-warn'
                        : ''
                  }`}
                >
                  {BUYER_FRESHNESS_LABELS[intel.freshnessStatus]}
                </span>
              </div>
              <p className="aid-subtitle">
                {intel.lastRefreshedAt
                  ? `上次核验：${intel.lastRefreshedAt.slice(0, 16).replace('T', ' ')} · 每 ${intel.refreshCadenceDays} 天自动保鲜${intel.nextRefreshAt ? `（下次 ${intel.nextRefreshAt.slice(0, 10)}）` : ''}`
                  : `尚未执行多源权威核验（策略：每 ${intel.refreshCadenceDays} 天自动保鲜）`}
              </p>
            </div>
            {canWrite ? (
              <button
                type="button"
                className="rg-btn rg-btn-sm rg-btn-primary"
                disabled={refreshingIntel}
                onClick={() => void handleRefreshIntel()}
              >
                {refreshingIntel ? '正在联网核验…' : '立即刷新权威档案'}
              </button>
            ) : null}
          </div>

          {intel.riskAlerts.length > 0 ? (
            <div className="bi-alert-box">
              <strong>权威风险预警</strong>
              <ul className="aid-list aid-list-danger">
                {intel.riskAlerts.map((alert, idx) => (
                  <li key={idx}>{alert}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className={compact ? 'aid-form' : 'bi-grid'}>
            <div className="aid-block">
              <h4>T1 法定主体与集团关系</h4>
              {intel.entity.lei || intel.entity.registrationId || intel.entity.secCik || intel.entity.wikidataId ? (
                <ul className="bi-item-list">
                  {intel.entity.officialLegalName ? (
                    <li>
                      <strong>法定全称：</strong>
                      {intel.entity.officialLegalName}（状态：
                      {intel.entity.entityStatus === 'ACTIVE' ? '存续' : intel.entity.entityStatus === 'INACTIVE' ? '异常/注销' : '待核实'}
                      ）
                    </li>
                  ) : null}
                  {intel.entity.lei ? (
                    <li>
                      <strong>全球 LEI：</strong>
                      <code>{intel.entity.lei}</code>
                    </li>
                  ) : null}
                  {intel.entity.registrationId ? (
                    <li>
                      <strong>工商注册号：</strong>
                      <code>{intel.entity.registrationId}</code>
                      {intel.entity.registrationAuthority ? `（${intel.entity.registrationAuthority}）` : ''}
                    </li>
                  ) : null}
                  {intel.entity.ultimateParent || intel.entity.parentEntity ? (
                    <li>
                      <strong>母公司/集团：</strong>
                      {intel.entity.ultimateParent || intel.entity.parentEntity}
                    </li>
                  ) : null}
                  {intel.entity.legalAddress ? (
                    <li>
                      <strong>法定地址：</strong>
                      {intel.entity.legalAddress}
                    </li>
                  ) : null}
                  {intel.entity.industryClassification || intel.entity.employeeCount || intel.entity.stockTicker ? (
                    <li>
                      <strong>行业与规模：</strong>
                      {[
                        intel.entity.industryClassification,
                        intel.entity.employeeCount,
                        intel.entity.stockTicker && `代码 ${intel.entity.stockTicker}`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </li>
                  ) : null}
                </ul>
              ) : (
                <p className="aid-subtitle">尚未匹配到官方注册记录（点击「立即刷新权威档案」实时检索全球法人库与公开企业注册信息）。</p>
              )}
              {intel.entity.sources.length > 0 ? (
                <div className="aid-tags">
                  {intel.entity.sources.map((src, i) => (
                    <a key={i} className="bi-source-link" href={src.url} target="_blank" rel="noreferrer">
                      {src.sourceName}
                    </a>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="aid-block">
              <h4>域名、企业邮局与官网入口体检</h4>
              {intel.domainHealth ? (
                <ul className="bi-item-list">
                  <li>
                    <strong>官网域名：</strong>
                    <code>{intel.domainHealth.domain}</code> · {intel.domainHealth.httpAlive ? '可访问' : '访问异常'}
                    {intel.domainHealth.domainAgeYears != null ? ` · 域龄 ${intel.domainHealth.domainAgeYears} 年` : ''}
                  </li>
                  <li>
                    <strong>企业邮局：</strong>
                    {intel.domainHealth.mailProvider || '暂未检测到可收信邮局记录'}（发信校验:{intel.domainHealth.hasSpf ? '有' : '无'} /
                    防仿冒:{intel.domainHealth.hasDmarc ? '有' : '无'}）
                  </li>
                  {intel.supplierPortals.length > 0 ? (
                    <li>
                      <strong>官方采购/供应商门户：</strong>
                      <div className="aid-tags" style={{ marginTop: 4 }}>
                        {intel.supplierPortals.slice(0, 3).map((portal, i) => (
                          <a key={i} className="bi-source-link" href={portal.url} target="_blank" rel="noreferrer">
                            {portal.label.slice(0, 32)}
                          </a>
                        ))}
                      </div>
                    </li>
                  ) : null}
                  {intel.discoveredContacts.length > 0 ? (
                    <li>
                      <strong>发现联系通道：</strong>
                      {intel.discoveredContacts
                        .slice(0, 3)
                        .map((c) => c.email || c.name)
                        .filter(Boolean)
                        .join('、')}
                    </li>
                  ) : null}
                </ul>
              ) : (
                <p className="aid-subtitle">尚未登记官网域名或未执行体检。</p>
              )}
            </div>

            {intel.procurementSignals.length > 0 || intel.recentNews.length > 0 ? (
              <div className="aid-block bi-span-2">
                <h4>招采项目与近期动态（自动反哺 AI 破冰抓手）</h4>
                <ul className="bi-item-list">
                  {intel.procurementSignals.slice(0, 4).map((sig) => (
                    <li key={sig.id}>
                      <span className="aid-badge aid-badge-indigo">{BUYER_SOURCE_TIER_LABELS[sig.tier]}</span>{' '}
                      <strong>[{sig.publishedAt}]</strong>{' '}
                      <a className="bi-source-link" href={sig.sourceUrl} target="_blank" rel="noreferrer">
                        {sig.title}
                      </a>{' '}
                      <small>
                        （{sig.provider} · {sig.stage}）
                      </small>
                    </li>
                  ))}
                  {intel.recentNews.slice(0, 4).map((news) => (
                    <li key={news.id}>
                      <span className="aid-badge">{BUYER_SOURCE_TIER_LABELS[news.tier]}</span>{' '}
                      {news.publishedAt ? <strong>[{news.publishedAt}]</strong> : null}{' '}
                      <a className="bi-source-link" href={news.url} target="_blank" rel="noreferrer">
                        {news.title}
                      </a>{' '}
                      <small>（{news.publisher}）</small>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          {intel.sourceChecks.length > 0 ? (
            <details className="bi-checks-details">
              <summary>
                查看本轮 {intel.sourceChecks.length} 项权威源核验回执（命中 {intel.sourceChecks.filter((s) => s.status === 'HIT').length}{' '}
                项）
              </summary>
              <ul className="bi-checks-list">
                {intel.sourceChecks.map((chk) => (
                  <li key={chk.key}>
                    <span
                      className={`aid-dot ${chk.status === 'HIT' ? 'aid-dot-active' : chk.status === 'ERROR' ? 'aid-dot-danger' : ''}`}
                    />
                    <strong>{chk.label}</strong>
                    <span className="aid-badge">{BUYER_SOURCE_TIER_LABELS[chk.tier]}</span>
                    <span>{chk.detail}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
