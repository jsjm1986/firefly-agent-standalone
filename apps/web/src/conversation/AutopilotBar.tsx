/**
 * 托管总控条与《今日批示包》（挂在对话主界面顶部）。
 *
 * 遵循 DESIGN.md「靛蓝印泥·单证室」：6px 方点状态、tabular-nums 数据、
 * 仅在人拍板一键放行时使用朱砂印（#b7392f）细边印章按钮。
 * 零经验友好：支持直接在对话中开启托管与审阅放行，无需跳出主对话流。
 */
import { CheckOutlined, PlayCircleOutlined, SettingOutlined } from '@ant-design/icons';
import { App } from 'antd';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { AutopilotApprovalItem, AutopilotDashboard } from '@firefly/shared';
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
  onDataChange,
  onPrompt,
}: {
  companyId?: string;
  data: AutopilotDashboard | null;
  canWrite: boolean;
  onDataChange: (next: AutopilotDashboard) => void;
  onPrompt?: (text: string, autoSend?: boolean) => void;
}) {
  const { message } = App.useApp();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<'run' | 'decide' | null>(null);

  if (!companyId || !data) return null;

  const pending = data.pendingApprovals;
  const l2Ids = pending.filter((item) => item.riskTier === 'L2_BATCH').map((item) => item.id);
  const redlineCount = pending.filter((item) => item.riskTier === 'L3_REDLINE').length;

  const runOnce = async () => {
    if (busy) return;
    setBusy('run');
    try {
      const res = await apiRequest<{
        summary: { syncedInbound: number; sequencesAdvanced: number; autoSent: number; queuedForApproval: number };
        dashboard: AutopilotDashboard;
      }>(`/companies/${encodeURIComponent(companyId)}/autopilot/run-once`, { method: 'POST', body: {} });
      onDataChange(res.dashboard);
      if (res.dashboard.pendingApprovals.length > 0) setExpanded(true);
      message.success(
        `巡检完成：新来信 ${res.summary.syncedInbound}、推进跟进 ${res.summary.sequencesAdvanced}、自动外发 ${res.summary.autoSent}、待拍板 ${res.summary.queuedForApproval}`,
      );
    } catch (err) {
      message.error(err instanceof Error ? err.message : '托管巡检失败');
    } finally {
      setBusy(null);
    }
  };

  const decide = async (ids: string[], decision: 'APPROVE' | 'REJECT') => {
    if (!ids.length || busy) return;
    setBusy('decide');
    try {
      const res = await apiRequest<{
        result: { executed: number; approved: number; rejected: number; failed: Array<{ customerName: string; error: string }> };
        dashboard: AutopilotDashboard;
      }>(`/companies/${encodeURIComponent(companyId)}/autopilot/approvals/decide`, {
        method: 'POST',
        body: { ids, decision },
      });
      onDataChange(res.dashboard);
      const { executed, approved, rejected, failed } = res.result;
      if (decision === 'REJECT') {
        message.info(`已驳回 ${rejected} 项`);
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
  const statusText = data.circuitOpen
    ? '发信保护暂停'
    : !data.policy.enabled
      ? '自动托管未开启'
      : data.policy.mode === 'FULL_AUTOPILOT'
        ? '自动托管 · 全自动'
        : '自动托管 · 稳健批示';

  return (
    <section className="ap-bar" aria-label="外贸自动托管状态">
      <div className="ap-bar-row">
        <div className="ap-status-group">
          <span className="ap-status-pill">
            <span className={dotClass} aria-hidden="true" />
            {statusText}
          </span>
          <div className="ap-metrics">
            <span
              title={
                data.effectiveDailyCap < data.policy.dailySendCap
                  ? `新邮箱安全预热爬坡中：今日上限 ${data.effectiveDailyCap} 封，目标设定为 ${data.policy.dailySendCap} 封/天（可在「设置 → 托管策略」调整预热）`
                  : `每日发信上限 ${data.effectiveDailyCap} 封`
              }
            >
              今日发信{' '}
              <strong>
                {data.sentToday}/{data.effectiveDailyCap}
              </strong>
              {data.effectiveDailyCap < data.policy.dailySendCap ? `（预热中 · 目标 ${data.policy.dailySendCap}）` : ''}
            </span>
            <span>
              跟进中 <strong>{data.sequences.active}</strong>
            </span>
            <span>
              待拍板 <strong>{pending.length}</strong>
              {redlineCount > 0 ? `（含询盘 ${redlineCount}）` : ''}
            </span>
          </div>
        </div>

        <div className="ap-actions">
          {pending.length > 0 ? (
            <button type="button" className="ap-seal-btn" onClick={() => setExpanded((v) => !v)}>
              {expanded ? '收起批示包' : `拍板放行（${pending.length}）`}
            </button>
          ) : canWrite && !data.policy.enabled && onPrompt ? (
            <button
              type="button"
              className="rg-btn rg-btn-sm rg-btn-primary"
              onClick={() => onPrompt('帮我开启自动托管，采用稳健批示模式，每天最多发 20 封', true)}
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

      {expanded && pending.length > 0 ? (
        <div className="ap-drawer">
          <div className="ap-drawer-head">
            <h2>今日批示包（{pending.length} 项待您拍板）</h2>
            <div className="ap-actions">
              {onPrompt ? (
                <button
                  type="button"
                  className="rg-btn rg-btn-sm"
                  onClick={() => {
                    setExpanded(false);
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
            </div>
          </div>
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
                    >
                      去确认报价
                    </Link>
                  ) : null}
                  <Link
                    className="rg-btn rg-btn-sm"
                    to={`/inbox?company=${encodeURIComponent(companyId)}&customerId=${encodeURIComponent(item.customerId)}`}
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
                        onClick={() => void decide([item.id], 'REJECT')}
                      >
                        驳回
                      </button>
                    </>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
