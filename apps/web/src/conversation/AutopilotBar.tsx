/**
 * 托管总控条与《今日批示包》（挂在对话主界面顶部）。
 *
 * 遵循 DESIGN.md「靛蓝印泥·单证室」：6px 方点状态、tabular-nums 数据、
 * 仅在人拍板一键放行时使用朱砂印（#b7392f）细边印章按钮。
 * 零经验友好：支持直接在对话中开启托管与审阅放行，无需跳出主对话流。
 */
import {
  CheckOutlined,
  CloseOutlined,
  ExclamationCircleOutlined,
  PlayCircleOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { App } from 'antd';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import type { AutopilotApprovalItem, AutopilotDashboard, AutopilotMode } from '@firefly/shared';
import { apiRequest } from '../api/client';

const KIND_ZH: Record<AutopilotApprovalItem['kind'], string> = {
  OUTREACH_FIRST: '首次开发信',
  SEQUENCE_FOLLOWUP: '自动跟进',
  ROUTINE_REPLY: '常规资料回复',
  RFQ_RESPONSE: '高意向询盘',
};

export function AutopilotBar({
  companyId,
  data,
  canWrite,
  isAdmin = true,
  onDataChange,
  onPrompt,
}: {
  companyId?: string;
  data: AutopilotDashboard | null;
  canWrite: boolean;
  isAdmin?: boolean;
  onDataChange: (next: AutopilotDashboard) => void;
  onPrompt?: (text: string, autoSend?: boolean) => void;
}) {
  const { message } = App.useApp();
  const [activeOverlay, setActiveOverlay] = useState<'readiness' | 'approvals' | null>(null);
  const [busy, setBusy] = useState<'run' | 'decide' | 'mode' | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const barRef = useRef<HTMLElement | null>(null);
  const [sheetMaxH, setSheetMaxH] = useState<number | null>(null);

  const readinessOpen = activeOverlay === 'readiness';
  const expanded = activeOverlay === 'approvals';

  const closeOverlays = useCallback(() => {
    setActiveOverlay(null);
  }, []);

  useEffect(() => {
    if (!activeOverlay) return;
    const measure = () => {
      const bottom = barRef.current?.getBoundingClientRect().bottom ?? 136;
      const available = Math.max(220, Math.floor(window.innerHeight - bottom - 16));
      setSheetMaxH(Math.min(available, Math.floor(window.innerHeight * 0.72)));
    };
    measure();
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') closeOverlays();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', measure);
    };
  }, [activeOverlay, closeOverlays]);

  if (!companyId || !data) return null;

  const pending = data.pendingApprovals;
  const l2Ids = pending.filter((item) => item.riskTier === 'L2_BATCH').map((item) => item.id);
  const redlineCount = pending.filter((item) => item.riskTier === 'L3_REDLINE').length;
  const readiness = data.autonomyReadiness;
  const conflicts = readiness?.conflicts ?? [];
  const highConflicts = conflicts.filter((c) => c.severity === 'HIGH');

  const switchMode = async (nextMode: AutopilotMode) => {
    if (busy || data.policy.mode === nextMode) return;
    if (nextMode === 'FULL_AUTOPILOT' && readiness && !readiness.eligibleForFullAuto) {
      setActiveOverlay('readiness');
      message.warning(readiness.headline);
      return;
    }
    setBusy('mode');
    try {
      const res = await apiRequest<{
        dashboard: AutopilotDashboard;
        message: string;
      }>(`/companies/${encodeURIComponent(companyId)}/autopilot/mode`, {
        method: 'POST',
        body: { mode: nextMode },
      });
      onDataChange(res.dashboard);
      if (res.dashboard.pendingApprovals.length === 0 && activeOverlay === 'approvals') setActiveOverlay(null);
      message.success(res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '当前尚未满足全自动切换条件';
      if (!/无权|权限|403|管理员/.test(msg)) setActiveOverlay('readiness');
      message.warning(msg);
    } finally {
      setBusy(null);
    }
  };

  const runOnce = async () => {
    if (busy) return;
    setBusy('run');
    try {
      const res = await apiRequest<{
        summary: { syncedInbound: number; sequencesAdvanced: number; autoSent: number; queuedForApproval: number };
        dashboard: AutopilotDashboard;
      }>(`/companies/${encodeURIComponent(companyId)}/autopilot/run-once`, { method: 'POST', body: {} });
      onDataChange(res.dashboard);
      if (res.dashboard.pendingApprovals.length > 0) setActiveOverlay('approvals');
      else if (activeOverlay === 'approvals') setActiveOverlay(null);
      message.success(
        `巡检完成：新来信 ${res.summary.syncedInbound}、推进跟进 ${res.summary.sequencesAdvanced}、自动外发 ${res.summary.autoSent}、待拍板 ${res.summary.queuedForApproval}`,
      );
    } catch (err) {
      message.error(err instanceof Error ? err.message : '托管巡检失败');
    } finally {
      setBusy(null);
    }
  };

  const decide = async (ids: string[], decision: 'APPROVE' | 'REJECT', reason?: string) => {
    if (!ids.length || busy) return;
    setBusy('decide');
    try {
      const res = await apiRequest<{
        result: {
          executed: number;
          approved: number;
          rejected: number;
          learnedCount?: number;
          failed: Array<{ customerName: string; error: string }>;
        };
        dashboard: AutopilotDashboard;
      }>(`/companies/${encodeURIComponent(companyId)}/autopilot/approvals/decide`, {
        method: 'POST',
        body: { ids, decision, ...(reason?.trim() ? { reason: reason.trim() } : {}) },
      });
      onDataChange(res.dashboard);
      if (res.dashboard.pendingApprovals.length === 0) setActiveOverlay(null);
      const { executed, approved, rejected, learnedCount, failed } = res.result;
      if (decision === 'REJECT') {
        setRejectingId(null);
        setRejectReason('');
        message.info(
          learnedCount && learnedCount > 0 ? `已驳回 ${rejected} 项，并已将驳回经验自动沉淀至单客红线/企业记忆` : `已驳回 ${rejected} 项`,
        );
      } else if (failed.length > 0) {
        message.warning(`已发 ${executed}、复核 ${approved}、失败 ${failed.length}（${failed[0]!.customerName}：${failed[0]!.error}）`);
      } else {
        message.success(executed > 0 ? `已拍板并外发 ${executed} 封` : `已批示复核通过 ${approved} 项`);
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '批示处理失败');
    } finally {
      setBusy(null);
    }
  };

  const dotClass = data.circuitOpen ? 'ap-dot ap-dot-err' : data.policy.enabled ? 'ap-dot ap-dot-on' : 'ap-dot';
  const statusText = data.circuitOpen ? '发信保护暂停' : data.policy.enabled ? '托管运行中' : '未开启巡检';
  const capHint =
    data.assessmentDailyCap && data.assessmentDailyCap < data.policy.dailySendCap
      ? `外贸评估产能护栏已限速至 ${data.assessmentDailyCap} 封/天（原设 ${data.policy.dailySendCap} 封）`
      : data.effectiveDailyCap < data.policy.dailySendCap
        ? `新邮箱安全预热爬坡中：今日上限 ${data.effectiveDailyCap} 封，目标设定为 ${data.policy.dailySendCap} 封/天`
        : `每日发信上限 ${data.effectiveDailyCap} 封`;

  const barStyle = sheetMaxH ? ({ '--ap-sheet-max-h': `${sheetMaxH}px` } as CSSProperties) : undefined;

  return (
    <section ref={barRef} className="ap-bar" style={barStyle} aria-label="外贸自动托管状态">
      <div className="ap-bar-row">
        <div className="ap-status-group">
          <span className="ap-status-pill">
            <span className={dotClass} aria-hidden="true" />
            {statusText}
          </span>
          <div className="ap-mode-seg" role="group" aria-label="半自动与全自动模式切换">
            <button
              type="button"
              className={`ap-mode-opt${data.policy.mode === 'SUPERVISED_BATCH' ? ' active' : ''}`}
              disabled={!isAdmin || busy !== null}
              onClick={() => void switchMode('SUPERVISED_BATCH')}
              title={!isAdmin ? '仅企业负责人或管理员可切换托管模式' : '半自动：AI 自动找客、收信、拟稿，由你在批示包一键确认发出'}
            >
              半自动 · 人工批示
            </button>
            <button
              type="button"
              className={`ap-mode-opt${data.policy.mode === 'FULL_AUTOPILOT' ? ' active' : ''}${readiness && !readiness.eligibleForFullAuto ? ' locked' : ''}`}
              disabled={!isAdmin || busy !== null}
              onClick={() => void switchMode('FULL_AUTOPILOT')}
              title={
                !isAdmin
                  ? '仅企业负责人或管理员可切换托管模式'
                  : readiness?.eligibleForFullAuto
                    ? '全自动：资料齐备后自动发出常规开发信与跟进，询盘/报价与 VIP 仍由你拍板'
                    : '尚有前置资料或高危冲突未齐备，点击查看解锁条件'
              }
            >
              全自动托管
              {readiness && !readiness.eligibleForFullAuto ? ' · 待解锁' : ''}
            </button>
          </div>
          {readiness ? (
            <button
              type="button"
              className={`ap-readiness-trigger${highConflicts.length > 0 ? ' has-err' : conflicts.length > 0 ? ' has-warn' : readiness.eligibleForFullAuto ? ' is-ready' : ''}${readinessOpen ? ' is-open' : ''}`}
              aria-expanded={readinessOpen}
              onClick={() => setActiveOverlay((cur) => (cur === 'readiness' ? null : 'readiness'))}
            >
              {highConflicts.length > 0 ? (
                <>
                  <ExclamationCircleOutlined /> {highConflicts.length} 项冲突 · 就绪 {readiness.score}%
                </>
              ) : (
                <>
                  <SafetyCertificateOutlined /> 全自动就绪 {readiness.score}%{conflicts.length > 0 ? ` · ${conflicts.length} 提示` : ''}
                </>
              )}
            </button>
          ) : null}
          <div className="ap-metrics">
            <span title={capHint}>
              今日发信{' '}
              <strong>
                {data.sentToday}/{data.effectiveDailyCap}
              </strong>
              {data.assessmentDailyCap && data.assessmentDailyCap < data.policy.dailySendCap
                ? '（限速）'
                : data.effectiveDailyCap < data.policy.dailySendCap
                  ? '（预热）'
                  : ''}
            </span>
            <span>
              跟进 <strong>{data.sequences.active}</strong>
            </span>
            <span>
              待拍板 <strong>{pending.length}</strong>
              {redlineCount > 0 ? `（含询盘 ${redlineCount}）` : ''}
            </span>
          </div>
        </div>

        <div className="ap-actions">
          {pending.length > 0 ? (
            <button
              type="button"
              className={`ap-seal-btn${expanded ? ' is-open' : ''}`}
              aria-expanded={expanded}
              onClick={() => setActiveOverlay((cur) => (cur === 'approvals' ? null : 'approvals'))}
            >
              {expanded ? '收起批示包' : `拍板放行（${pending.length}）`}
            </button>
          ) : canWrite && !data.policy.enabled && onPrompt ? (
            <button
              type="button"
              className="rg-btn rg-btn-sm rg-btn-primary"
              onClick={() => onPrompt('帮我开启自动托管，采用半自动人工批示模式，每天最多发 20 封', true)}
            >
              对话开启托管
            </button>
          ) : null}
          {canWrite ? (
            <button type="button" className="rg-btn rg-btn-sm" disabled={busy !== null} onClick={() => void runOnce()}>
              <PlayCircleOutlined /> {busy === 'run' ? '巡检中…' : '立即巡检'}
            </button>
          ) : null}
          <Link className="rg-btn rg-btn-sm" to={`/settings?tab=autopilot&company=${encodeURIComponent(companyId)}`}>
            <SettingOutlined /> 设置
          </Link>
        </div>
      </div>

      {data.circuitOpen && data.circuitReason ? (
        <div className="hs-alert-circuit ap-circuit-inline">
          <span>{data.circuitReason}</span>
          <Link className="rg-btn rg-btn-sm" to={`/settings?tab=mail&company=${encodeURIComponent(companyId)}`}>
            核查发信邮箱
          </Link>
        </div>
      ) : null}

      {(readinessOpen && readiness) || (expanded && pending.length > 0) ? (
        <div className="ap-overlay-mask" aria-hidden="true" onClick={closeOverlays} />
      ) : null}

      {readinessOpen && readiness ? (
        <div className="ap-overlay-sheet ap-readiness-sheet" role="dialog" aria-label="半自动与全自动托管模式说明与就绪体检">
          <div className="ap-overlay-head">
            <div className="ap-overlay-title-wrap">
              <h2>半自动 / 全自动模式说明与就绪体检（{readiness.score}%）</h2>
              <p className="ap-readiness-headline">{readiness.headline}</p>
            </div>
            <button
              type="button"
              className="rg-btn rg-btn-sm ap-overlay-close"
              onClick={closeOverlays}
              title="按 Esc 或点击空白遮罩也可收起"
            >
              <CloseOutlined /> 收起
            </button>
          </div>

          <div className="ap-overlay-body">
            {conflicts.length > 0 ? (
              <div className="ap-conflict-block">
                <div className="ap-conflict-head">
                  <strong>跨档案口径冲突体检（{conflicts.length} 项）</strong>
                  <span>不同档案对同一事实/区域/条款说法打架时，先定调再开全自动可避免 AI 写错。</span>
                </div>
                <ul className="ap-conflict-list">
                  {conflicts.map((conflict) => (
                    <li key={conflict.id} className={`ap-conflict-row severity-${conflict.severity.toLowerCase()}`}>
                      <div className="ap-conflict-body">
                        <div className="ap-conflict-title">
                          <span className={conflict.severity === 'HIGH' ? 'ap-tag ap-tag-redline' : 'ap-tag'}>
                            {conflict.severity === 'HIGH' ? '高危阻断' : '口径提示'}
                          </span>
                          <strong>{conflict.title}</strong>
                        </div>
                        <p>{conflict.detail}</p>
                      </div>
                      <div className="ap-actions">
                        <Link className="rg-btn rg-btn-sm" to={conflict.fixRoute} onClick={closeOverlays}>
                          去核对
                        </Link>
                        {onPrompt ? (
                          <button
                            type="button"
                            className="rg-btn rg-btn-sm rg-btn-primary"
                            onClick={() => {
                              closeOverlays();
                              onPrompt(conflict.fixPrompt, true);
                            }}
                          >
                            去对话定调
                          </button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <ul className="ap-check-grid">
              {readiness.checks.map((item) => (
                <li key={item.key} className="ap-check-item">
                  <span
                    className={`ap-dot ${item.passed ? 'ap-dot-on' : item.requiredForFullAuto ? 'ap-dot-warn' : ''}`}
                    aria-hidden="true"
                  />
                  <div className="ap-check-body">
                    <div className="ap-check-title">
                      <strong>{item.label}</strong>
                      <span className="ap-tag">{item.passed ? '已就绪' : item.requiredForFullAuto ? '全自动必需' : '建议补齐'}</span>
                    </div>
                    <p>{item.summary}</p>
                  </div>
                  {!item.passed ? (
                    <Link className="rg-btn rg-btn-sm" to={item.fixRoute} onClick={closeOverlays}>
                      {item.fixLabel}
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>

            <details className="ap-mode-details" open={conflicts.length === 0}>
              <summary className="ap-mode-details-summary">半自动与全自动模式说明 · 3 类事项永远由您亲自拍板</summary>
              <div className="ap-mode-details-body">
                <div className="ap-mode-compare">
                  <div className={`ap-mode-card${data.policy.mode === 'SUPERVISED_BATCH' ? ' is-current' : ''}`}>
                    <div className="ap-mode-card-head">
                      <strong>半自动 · 人工批示</strong>
                      {data.policy.mode === 'SUPERVISED_BATCH' ? <span className="ap-tag ap-tag-ok">当前使用</span> : null}
                    </div>
                    <p>{readiness.modeComparison.semiAutoSummary}</p>
                  </div>
                  <div className={`ap-mode-card${data.policy.mode === 'FULL_AUTOPILOT' ? ' is-current' : ''}`}>
                    <div className="ap-mode-card-head">
                      <strong>全自动托管</strong>
                      {data.policy.mode === 'FULL_AUTOPILOT' ? (
                        <span className="ap-tag ap-tag-ok">当前使用</span>
                      ) : readiness.eligibleForFullAuto ? (
                        <span className="ap-tag ap-tag-ok">条件齐备 · 可一键切换</span>
                      ) : (
                        <span className="ap-tag">补齐上方硬门槛解锁</span>
                      )}
                    </div>
                    <p>{readiness.modeComparison.fullAutoSummary}</p>
                  </div>
                </div>

                <div className="ap-guardrail-strip">
                  <strong>无论半自动还是全自动，以下 3 类事项永远由您亲自拍板：</strong>
                  <ul>
                    {readiness.modeComparison.alwaysHumanGuardrails.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </details>
          </div>
        </div>
      ) : null}

      {expanded && pending.length > 0 ? (
        <div className="ap-overlay-sheet" role="dialog" aria-label="今日批示包">
          <div className="ap-overlay-head">
            <h2>今日批示包（{pending.length} 项待您拍板）</h2>
            <div className="ap-actions">
              {onPrompt ? (
                <button
                  type="button"
                  className="rg-btn rg-btn-sm"
                  onClick={() => {
                    closeOverlays();
                    onPrompt('查看今日托管进展和待拍板邮件详情', true);
                  }}
                >
                  在对话中查看
                </button>
              ) : null}
              {canWrite && l2Ids.length > 0 ? (
                <button type="button" className="ap-seal-btn" disabled={busy !== null} onClick={() => void decide(l2Ids, 'APPROVE')}>
                  <CheckOutlined /> 一键放行常规批次（{l2Ids.length}）
                </button>
              ) : null}
              <button
                type="button"
                className="rg-btn rg-btn-sm ap-overlay-close"
                onClick={closeOverlays}
                title="按 Esc 或点击空白遮罩也可收起"
              >
                <CloseOutlined /> 收起
              </button>
            </div>
          </div>
          <div className="ap-overlay-body">
            <ul className="ap-batch-list">
              {pending.map((item) => (
                <li key={item.id} className="ap-batch-item">
                  <div>
                    <div className="ap-batch-meta">
                      <strong>{item.customerName}</strong>
                      <span className={item.riskTier === 'L3_REDLINE' ? 'ap-tag ap-tag-redline' : 'ap-tag'}>
                        {KIND_ZH[item.kind]}
                        {item.sequenceStep ? ` · 第 ${item.sequenceStep} 封` : ''}
                      </span>
                      <span className="ap-tag">{item.toEmail}</span>
                    </div>
                    <p className="ap-batch-summary">
                      主题：{item.subject} · {item.chineseSummary}
                    </p>
                    {item.prefillQuote ? (
                      <p className="ap-batch-quote">
                        自动报价试算：{item.prefillQuote.product} × {item.prefillQuote.quantity} {item.prefillQuote.unit} ·{' '}
                        {item.prefillQuote.term} {item.prefillQuote.currency} {item.prefillQuote.estimatedTotal ?? '待补全'}
                      </p>
                    ) : null}
                  </div>
                  <div className="ap-batch-btns">
                    {item.prefillQuote ? (
                      <Link
                        className="rg-btn rg-btn-sm"
                        to={`/quotation?company=${encodeURIComponent(companyId)}&customerId=${encodeURIComponent(item.customerId)}&approvalId=${encodeURIComponent(item.id)}`}
                        onClick={closeOverlays}
                      >
                        去确认报价
                      </Link>
                    ) : null}
                    <Link
                      className="rg-btn rg-btn-sm"
                      to={`/inbox?company=${encodeURIComponent(companyId)}&customerId=${encodeURIComponent(item.customerId)}`}
                      onClick={closeOverlays}
                    >
                      查看来往
                    </Link>
                    {canWrite ? (
                      <>
                        <button
                          type="button"
                          className="ap-seal-btn"
                          disabled={busy !== null}
                          onClick={() => void decide([item.id], 'APPROVE')}
                        >
                          批准发出
                        </button>
                        <button
                          type="button"
                          className="rg-btn rg-btn-sm"
                          disabled={busy !== null}
                          onClick={() => {
                            if (rejectingId === item.id) {
                              setRejectingId(null);
                              setRejectReason('');
                            } else {
                              setRejectingId(item.id);
                              setRejectReason('');
                            }
                          }}
                        >
                          {rejectingId === item.id ? '取消' : '驳回'}
                        </button>
                      </>
                    ) : null}
                  </div>
                  {rejectingId === item.id ? (
                    <div className="ap-reject-row">
                      <input
                        type="text"
                        className="ap-reject-input"
                        value={rejectReason}
                        maxLength={200}
                        placeholder="可选填写驳回原因（如：该客户不报 FOB / 语气太生硬），AI 会自动记入红线避免再犯"
                        onChange={(e) => setRejectReason(e.target.value)}
                      />
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm rg-btn-primary"
                        disabled={busy !== null}
                        onClick={() => void decide([item.id], 'REJECT', rejectReason)}
                      >
                        确认驳回
                      </button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </section>
  );
}
