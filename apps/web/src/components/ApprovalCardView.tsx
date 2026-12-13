/**
 * 审批卡视图：流内审批项（approval.request 事件）与注册表 ApprovalCard 组件共用。
 *
 * 决策走契约 REST：POST /api/v1/approvals/:id/decision { decision, edits? }。
 * 风险级别 external（对外副作用）使用更强的警示呈现。
 */
import { CheckOutlined, CloseOutlined, ExclamationCircleOutlined, SafetyOutlined } from '@ant-design/icons';
import { App } from 'antd';
import { useState } from 'react';
import { ApiError, apiRequest } from '../api/client';
import { RISK_ZH, TOOL_ZH } from '../utils/zh';

export type ApprovalCardViewProps = {
  approvalId: string;
  title?: string;
  tool?: string;
  description: string;
  args?: unknown;
  riskLevel: 'write' | 'external';
  payloadPreview?: string;
  decision?: 'approved' | 'rejected' | 'edited';
  /** 决策成功后的回调（流内用于乐观更新）。 */
  onDecided?: (decision: 'approved' | 'rejected') => void;
};

function summarizeArgs(args: unknown): string {
  if (args === undefined || args === null) return '';
  try {
    const text = JSON.stringify(args, null, 2);
    return text.length > 600 ? `${text.slice(0, 600)}…` : text;
  } catch {
    return '';
  }
}

const DECISION_ZH: Record<string, string> = {
  approved: '已批准',
  rejected: '已拒绝',
  edited: '已修改后批准',
};

export function ApprovalCardView({
  approvalId,
  title,
  tool,
  description,
  args,
  riskLevel,
  payloadPreview,
  decision,
  onDecided,
}: ApprovalCardViewProps) {
  const { message } = App.useApp();
  const [busy, setBusy] = useState<'approved' | 'rejected' | null>(null);
  const [localDecision, setLocalDecision] = useState<'approved' | 'rejected'>();
  const currentDecision = decision ?? localDecision;
  const resolved = currentDecision !== undefined;
  const argsSummary = summarizeArgs(args);
  const heading = title ?? ((tool && TOOL_ZH[tool]) || '确认操作');

  const decide = async (next: 'approved' | 'rejected') => {
    if (busy || resolved) return;
    setBusy(next);
    try {
      await apiRequest(`/approvals/${encodeURIComponent(approvalId)}/decision`, {
        method: 'POST',
        body: { decision: next },
      });
      setLocalDecision(next);
      onDecided?.(next);
      message.success(next === 'approved' ? '已批准，操作将继续执行' : '已拒绝，原因将反馈给助手');
    } catch (cause) {
      const text = cause instanceof ApiError ? cause.message : '操作失败，请稍后重试';
      message.error(text);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      className={`rg-block approval-card${riskLevel === 'external' ? ' approval-external' : ''}${resolved ? ' approval-resolved' : ''}`}
    >
      <header className="approval-head">
        <span className={`approval-risk approval-risk-${riskLevel}`}>
          {riskLevel === 'external' ? <ExclamationCircleOutlined /> : <SafetyOutlined />}
          {resolved ? (riskLevel === 'external' ? '对外操作' : '写入操作') : (RISK_ZH[riskLevel] ?? riskLevel)}
        </span>
        {resolved ? (
          <span className={`approval-result approval-result-${currentDecision}`}>
            {DECISION_ZH[currentDecision ?? ''] ?? currentDecision}
          </span>
        ) : (
          <span className="approval-pending-dot">等待审批</span>
        )}
      </header>
      <h5 className="approval-title">{heading}</h5>
      <p className="approval-desc">{description}</p>
      {payloadPreview ? <pre className="approval-preview">{payloadPreview}</pre> : null}
      {!payloadPreview && argsSummary ? (
        <details className="approval-args">
          <summary>查看操作详情</summary>
          <pre>{argsSummary}</pre>
        </details>
      ) : null}
      {!resolved ? (
        <div className="approval-actions">
          {riskLevel === 'write' && <small>也可以回复“确认执行”或“拒绝执行”</small>}
          <button type="button" className="rg-btn rg-btn-primary" disabled={busy !== null} onClick={() => void decide('approved')}>
            <CheckOutlined aria-hidden="true" /> {busy === 'approved' ? '正在批准…' : '批准执行'}
          </button>
          <button type="button" className="rg-btn rg-btn-ghost-danger" disabled={busy !== null} onClick={() => void decide('rejected')}>
            <CloseOutlined aria-hidden="true" /> {busy === 'rejected' ? '正在拒绝…' : '拒绝'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
