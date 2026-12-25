/**
 * 系统自检面板（BE-13）——待处理项聚合视图。
 * 全部异常来自服务端真实状态聚合（急停/死信/邮箱/社媒/数据源实测/网关余额），
 * 前端不做任何本地推断。
 */
import { App, Modal, Tag } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { CheckCircleOutlined, ReloadOutlined, WarningOutlined } from '@ant-design/icons';
import { apiRequest } from '../api/client';
import { useWorkspace } from '../WorkspaceScope';
import { asArray, asBoolean, asNumber, asRecord, asString, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';

type Deadletter = { runId: string; workflow: string; error: string; updatedAt: string | null };
type HealthItem = {
  key: string;
  severity: string;
  title: string;
  detail: string;
  actionHint: string;
  deadletters?: Deadletter[];
};

type HealthData = {
  generatedAt: string;
  ok: boolean;
  critical: number;
  warning: number;
  items: HealthItem[];
};

export function SystemHealthPanel({ companyId }: { companyId: string }) {
  const { message } = App.useApp();
  // 死信处置端点要求写角色（OWNER/ADMIN/OPERATOR）——VIEWER 渲染按钮必吃 403，
  // 按角色隐藏而非放任报错（与端点语义同源：writeRoles）。
  const { role } = useWorkspace();
  const canDismiss = ['OWNER', 'ADMIN', 'OPERATOR'].includes(role);
  const [data, setData] = useState<HealthData | null>(null);
  const [loading, setLoading] = useState(true);
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [dismissTarget, setDismissTarget] = useState<Deadletter | null>(null);
  const [dismissNote, setDismissNote] = useState('');

  const reload = useCallback(async () => {
    if (!companyId) return;
    setLoading(true);
    try {
      const res = await apiRequest(`/companies/${encodeURIComponent(companyId)}/system-health`);
      const summary = asRecord(pick(res, 'summary'));
      setData({
        generatedAt: asString(pick(res, 'generatedAt')),
        ok: asBoolean(pick(res, 'ok')),
        critical: asNumber(summary.critical),
        warning: asNumber(summary.warning),
        items: asArray(pick(res, 'items'))
          .filter(isRecord)
          .map((row) => ({
            key: asString(row.key),
            severity: asString(row.severity),
            deadletters: asArray(row.deadletters)
              .filter(isRecord)
              .map((dl) => ({
                runId: asString(dl.runId),
                workflow: asString(dl.workflow),
                error: asString(dl.error),
                updatedAt: asString(dl.updatedAt) || null,
              })),
            title: asString(row.title),
            detail: asString(row.detail),
            actionHint: asString(row.actionHint),
          })),
      });
    } catch {
      message.error('系统自检读取失败，请重试');
    } finally {
      setLoading(false);
    }
  }, [companyId, message]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 死信人工处置：备注留痕（审计要求）——单证式确认卡收集，默认备注覆盖常见历史遗留场景。
  const dismissDeadletter = async (dl: Deadletter, note: string) => {
    if (!note.trim()) return;
    setDismissing(dl.runId);
    try {
      await apiRequest(`/companies/${encodeURIComponent(companyId)}/system-health/deadletter/dismiss`, {
        method: 'POST',
        body: { runId: dl.runId, note: note.trim() },
      });
      message.success('已处置并不再警示，运行记录保留可查');
      setDismissTarget(null);
      await reload();
    } catch {
      message.error('处置失败，请重试');
    } finally {
      setDismissing(null);
    }
  };

  return (
    <div className="settings-section" data-testid="system-health-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
        <p className="settings-note" style={{ margin: 0 }}>
          通道连通、任务队列、社媒授权、数据源实测与网关余额的异常聚合——全部来自真实状态而非配置推断。
        </p>
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void reload()} disabled={loading}>
          <ReloadOutlined spin={loading} /> 重新自检
        </button>
      </div>
      {loading && !data ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
        </div>
      ) : null}
      {data?.ok ? (
        <div className="sh-ok">
          <CheckCircleOutlined style={{ color: '#2e6b3f', fontSize: 20 }} />
          <div>
            <strong>系统自检通过</strong>
            <p className="settings-note" style={{ margin: '4px 0 0' }}>
              无待处理异常 · 自检于 {formatFullTime(data.generatedAt)}
            </p>
          </div>
        </div>
      ) : null}
      {data && !data.ok ? (
        <>
          <p className="settings-note" style={{ marginBottom: 10 }}>
            {data.critical > 0 ? <Tag color="#b7392f">严重 {data.critical}</Tag> : null}
            {data.warning > 0 ? <Tag color="#96621c">预警 {data.warning}</Tag> : null}
            自检于 {formatFullTime(data.generatedAt)}
          </p>
          <ul className="sh-item-list">
            {data.items.map((item) => (
              <li key={item.key} className={`sh-item sh-${item.severity.toLowerCase()}`}>
                <WarningOutlined className="sh-item-icon" />
                <div className="sh-item-main">
                  <strong>{item.title}</strong>
                  <p>{item.detail}</p>
                  <small>处置：{item.actionHint}</small>
                  {item.key === 'deadletter' && item.deadletters?.length ? (
                    <ul className="sh-deadletter-list">
                      {item.deadletters.map((dl) => (
                        <li key={dl.runId}>
                          <span className="sh-deadletter-name">
                            {dl.workflow} <small>{dl.runId.slice(0, 8)}</small>
                          </span>
                          {canDismiss ? (
                            <button
                              type="button"
                              className="rg-btn rg-btn-sm"
                              disabled={dismissing === dl.runId}
                              onClick={() => {
                                setDismissNote('历史遗留死信，数据已清理，无需行动');
                                setDismissTarget(dl);
                              }}
                            >
                              {dismissing === dl.runId ? '处置中…' : '忽略此死信'}
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <Tag color={item.severity === 'CRITICAL' ? '#b7392f' : '#96621c'}>{item.severity === 'CRITICAL' ? '严重' : '预警'}</Tag>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <Modal
        open={Boolean(dismissTarget)}
        title="忽略此死信"
        okText="确认处置"
        cancelText="取消"
        confirmLoading={Boolean(dismissing)}
        onCancel={() => {
          if (!dismissing) setDismissTarget(null);
        }}
        onOk={() => {
          if (!dismissNote.trim()) {
            message.warning('处置备注必填——审计留痕需要。');
            return;
          }
          if (dismissTarget) void dismissDeadletter(dismissTarget, dismissNote);
        }}
      >
        <p style={{ marginTop: 0 }}>处置后不再警示，运行记录保留可查。备注将写入审计留痕（必填）：</p>
        <textarea
          aria-label="处置备注（必填）"
          rows={2}
          style={{ width: '100%', padding: 8, fontSize: 13, border: '1px solid var(--line)', borderRadius: 2 }}
          value={dismissNote}
          onChange={(e) => setDismissNote(e.target.value)}
        />
      </Modal>
    </div>
  );
}
