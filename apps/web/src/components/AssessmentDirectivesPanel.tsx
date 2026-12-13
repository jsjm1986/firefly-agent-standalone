/**
 * 企业外贸能力评估 AI 执行护栏面板（嵌入 /assessment 顶部）：
 * 将《一企一档》评估结果转化为下游 AI 必须遵守的 4 类护栏，并支持：
 * 1. 「查看 AI 读取原文」（所见即 AI 所读）；
 * 2. 在线编辑并锁定护栏（合规强制人工批示、付款风控底线、认证提示、日发上限）；
 * 3. 一键将 8 题补充快答事实同步进企业 AI 经营记忆（COMPANY_MEMORY）。
 */
import { useCallback, useEffect, useState } from 'react';
import { App } from 'antd';
import type { AssessmentAiDirectives } from '@firefly/shared';
import { apiRequest } from '../api/client';
import '../styles/ai-dossiers.css';

const splitComma = (text: string) =>
  text
    .split(/[,，、\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export function AssessmentDirectivesPanel({
  companyId,
  canWrite,
  hasSupplement,
  versionKey,
  defaultCollapsed = false,
}: {
  companyId: string;
  canWrite: boolean;
  hasSupplement: boolean;
  versionKey?: number;
  defaultCollapsed?: boolean;
}) {
  const { message } = App.useApp();
  const [directives, setDirectives] = useState<AssessmentAiDirectives | null>(null);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [showPrompt, setShowPrompt] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [enforceApproval, setEnforceApproval] = useState(false);
  const [complianceNote, setComplianceNote] = useState('');
  const [priorityRegions, setPriorityRegions] = useState('');
  const [cautionMarkets, setCautionMarkets] = useState('');
  const [certGapNote, setCertGapNote] = useState('');
  const [paymentFloor, setPaymentFloor] = useState('');
  const [firstOrder, setFirstOrder] = useState('');
  const [dailyCap, setDailyCap] = useState(15);
  const [capNote, setCapNote] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await apiRequest<{ directives: AssessmentAiDirectives }>(
        `/companies/${encodeURIComponent(companyId)}/trade-assessment/directives`,
      );
      setDirectives(res.directives);
    } catch {
      setDirectives(null);
    }
  }, [companyId]);

  useEffect(() => {
    void load();
  }, [load, versionKey]);

  const startEdit = () => {
    if (!directives) return;
    setEnforceApproval(directives.complianceGate.enforceApprovalMode);
    setComplianceNote(directives.complianceGate.note);
    setPriorityRegions(directives.marketSteering.priorityRegions.join('、'));
    setCautionMarkets(directives.marketSteering.cautionMarkets.join('、'));
    setCertGapNote(directives.marketSteering.certGapNote);
    setPaymentFloor(directives.commercialGuardrails.paymentFloor);
    setFirstOrder(directives.commercialGuardrails.firstOrderStrategy);
    setDailyCap(directives.capacityThrottle.recommendedDailySendCap);
    setCapNote(directives.capacityThrottle.capacityNote);
    setEditing(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || saving) return;
    setSaving(true);
    try {
      const res = await apiRequest<{ directives: AssessmentAiDirectives; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/trade-assessment/directives`,
        {
          method: 'PUT',
          body: {
            complianceGate: {
              enforceApprovalMode: enforceApproval,
              note: complianceNote.trim(),
            },
            marketSteering: {
              priorityRegions: splitComma(priorityRegions),
              cautionMarkets: splitComma(cautionMarkets),
              certGapNote: certGapNote.trim(),
            },
            commercialGuardrails: {
              paymentFloor: paymentFloor.trim(),
              firstOrderStrategy: firstOrder.trim(),
            },
            capacityThrottle: {
              recommendedDailySendCap: Math.max(1, Math.min(200, Number(dailyCap) || 15)),
              capacityNote: capNote.trim(),
            },
          },
        },
      );
      setDirectives(res.directives);
      setEditing(false);
      message.success(res.message || '已保存并锁定评估 AI 执行护栏');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSyncMemory = async () => {
    if (!canWrite || syncing) return;
    setSyncing(true);
    try {
      const res = await apiRequest<{ message?: string }>(`/companies/${encodeURIComponent(companyId)}/trade-assessment/sync-memory`, {
        method: 'POST',
        body: {},
      });
      message.success(res.message || '已同步至企业 AI 经营记忆');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '同步失败');
    } finally {
      setSyncing(false);
    }
  };

  if (!directives) return null;

  return (
    <section className="aid-panel" aria-label="外贸能力评估 AI 执行护栏">
      <div className="aid-head">
        <div className="aid-title-group">
          <div className="aid-title-row">
            <h2>给 AI 用的评估执行护栏</h2>
            <span className={`aid-badge ${directives.complianceGate.enforceApprovalMode ? 'aid-badge-danger' : 'aid-badge-ok'}`}>
              {directives.complianceGate.enforceApprovalMode ? '合规闸门：强制人工批示再发' : '合规闸门：正常放行'}
            </span>
            <span className="aid-badge">建议日发上限 {directives.capacityThrottle.recommendedDailySendCap} 封</span>
            {directives.userEditedFields.length > 0 ? (
              <span className="aid-badge aid-badge-indigo">已人工锁定 {directives.userEditedFields.length} 项</span>
            ) : null}
          </div>
          <p className="aid-subtitle">
            评估结果不再只是给老板看的 PDF 报告，以下四类执行护栏实时注入主对话、市场调研、自动托管发信闸门与报价条款预填。
          </p>
        </div>
        <div className="aid-actions">
          <button
            type="button"
            className="rg-btn rg-btn-sm"
            onClick={() => {
              setCollapsed((v) => !v);
            }}
          >
            {collapsed && !editing ? '展开 4 类护栏明细' : '收起明细'}
          </button>
          <button
            type="button"
            className="rg-btn rg-btn-sm"
            onClick={() => {
              setCollapsed(false);
              setShowPrompt((v) => !v);
            }}
          >
            {showPrompt ? '收起 AI 原文' : '查看 AI 读取原文'}
          </button>
          {canWrite && hasSupplement ? (
            <button type="button" className="rg-btn rg-btn-sm" disabled={syncing} onClick={() => void handleSyncMemory()}>
              {syncing ? '同步中…' : '同步 8 题到 AI 经营记忆'}
            </button>
          ) : null}
          {canWrite && !editing ? (
            <button
              type="button"
              className="rg-btn rg-btn-sm rg-btn-primary"
              onClick={() => {
                setCollapsed(false);
                startEdit();
              }}
            >
              编辑并锁定护栏
            </button>
          ) : null}
        </div>
      </div>

      {showPrompt && directives.aiPromptPreview ? (
        <div className="aid-prompt-box">
          <div className="aid-prompt-head">
            <span>所见即 AI 所读（外贸评估执行护栏原文）</span>
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              onClick={() => {
                void navigator.clipboard.writeText(directives.aiPromptPreview ?? '');
                message.success('已复制 AI 执行护栏原文');
              }}
            >
              复制全文
            </button>
          </div>
          <pre className="aid-prompt-pre">{directives.aiPromptPreview}</pre>
        </div>
      ) : null}

      {editing ? (
        <form className="aid-form" onSubmit={(e) => void handleSave(e)}>
          <div className="aid-check-row">
            <label>
              <input type="checkbox" checked={enforceApproval} onChange={(e) => setEnforceApproval(e.target.checked)} />
              <strong>触发合规闸门：强制所有自动开发信与报价走人工批示，禁止全自动直发</strong>
            </label>
          </div>
          <label className="aid-field">
            合规红线指令
            <input value={complianceNote} onChange={(e) => setComplianceNote(e.target.value)} />
          </label>
          <div className="aid-grid-2">
            <label className="aid-field">
              优先拓展区域（逗号分隔）
              <input value={priorityRegions} onChange={(e) => setPriorityRegions(e.target.value)} />
            </label>
            <label className="aid-field">
              审慎/高壁垒市场（逗号分隔）
              <input value={cautionMarkets} onChange={(e) => setCautionMarkets(e.target.value)} />
            </label>
          </div>
          <label className="aid-field">
            认证与准入提示
            <input value={certGapNote} onChange={(e) => setCertGapNote(e.target.value)} />
          </label>
          <div className="aid-grid-2">
            <label className="aid-field">
              付款与风控底线（注入报价预填与询盘回复）
              <input value={paymentFloor} onChange={(e) => setPaymentFloor(e.target.value)} />
            </label>
            <label className="aid-field">
              建议托管日发信上限（封/日）
              <input type="number" min={1} max={200} value={dailyCap} onChange={(e) => setDailyCap(Number(e.target.value) || 15)} />
            </label>
          </div>
          <div className="aid-grid-2">
            <label className="aid-field">
              首单切入策略
              <input value={firstOrder} onChange={(e) => setFirstOrder(e.target.value)} />
            </label>
            <label className="aid-field">
              产能节流提示
              <input value={capNote} onChange={(e) => setCapNote(e.target.value)} />
            </label>
          </div>
          <div className="aid-actions">
            <button type="submit" className="rg-btn rg-btn-sm rg-btn-primary" disabled={saving}>
              {saving ? '保存中…' : '保存并锁定护栏'}
            </button>
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </form>
      ) : !collapsed ? (
        <div className="aid-grid-2">
          <div className={`aid-block${directives.complianceGate.enforceApprovalMode ? ' aid-block-redline' : ''}`}>
            <h4>1. 合规与托管发信闸门</h4>
            <p>{directives.complianceGate.note}</p>
          </div>
          <div className="aid-block">
            <h4>2. 市场选择与认证导向</h4>
            <p>{directives.marketSteering.certGapNote}</p>
            {directives.marketSteering.priorityRegions.length ? (
              <div className="aid-tags">
                {directives.marketSteering.priorityRegions.map((r) => (
                  <span key={r} className="aid-tag">
                    优先：{r}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          <div className="aid-block">
            <h4>3. 商务与首单底线</h4>
            <p>{directives.commercialGuardrails.paymentFloor}</p>
            <p style={{ fontSize: 12, color: 'var(--muted)' }}>首单路径：{directives.commercialGuardrails.firstOrderStrategy}</p>
          </div>
          <div className="aid-block">
            <h4>4. 产能与托管节流</h4>
            <p>{directives.capacityThrottle.capacityNote}</p>
          </div>
        </div>
      ) : null}
    </section>
  );
}
