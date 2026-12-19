/**
 * 系统自检面板（BE-13）——待处理项聚合视图。
 * 全部异常来自服务端真实状态聚合（急停/死信/邮箱/社媒/数据源实测/网关余额），
 * 前端不做任何本地推断。
 */
import { App, Tag } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { CheckCircleOutlined, ReloadOutlined, WarningOutlined } from '@ant-design/icons';
import { apiRequest } from '../api/client';
import { asArray, asBoolean, asNumber, asRecord, asString, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';

type HealthItem = {
  key: string;
  severity: string;
  title: string;
  detail: string;
  actionHint: string;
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
  const [data, setData] = useState<HealthData | null>(null);
  const [loading, setLoading] = useState(true);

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
                </div>
                <Tag color={item.severity === 'CRITICAL' ? '#b7392f' : '#96621c'}>{item.severity === 'CRITICAL' ? '严重' : '预警'}</Tag>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
