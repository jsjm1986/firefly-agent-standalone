/**
 * 集成目录页（/integrations）。
 *
 * - 企业邮箱配置区：Zoho 域名登记 → DNS 验证 → OAuth 授权 → 收件箱同步的完整状态机面板
 *   （EmailConnectionPanel，对接 email-connections REST），确定性配置在页面完成，不经对话代操作；
 * - 集成目录：GET /api/v1/companies/:id/integrations 分组展示模型/数据/渠道状态；
 * - 公司 id 取自 POST workspace/open 聚合快照；接口未就绪时展示结构化空态，不留白屏。
 */
import { ApiOutlined, ReloadOutlined } from '@ant-design/icons';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest } from '../api/client';
import { companyIdOfWorkspace } from '../api/workspace';
import type { IntegrationEntry } from '../contracts/types';
import { asArray, asString, isRecord, pick } from '../utils/parse';
import { INTEGRATION_STATUS_ZH } from '../utils/zh';
import { EmailConnectionPanel } from './EmailConnectionPanel';
import { PageShell } from './PageShell';

const GROUP_ZH: Record<string, string> = {
  model: '模型服务',
  data: '数据服务',
  channel: '触达渠道',
};

function parseIntegrations(payload: unknown): IntegrationEntry[] {
  const list = Array.isArray(payload) ? payload : asArray(pick(payload, 'integrations'));
  const entries: IntegrationEntry[] = [];
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const id = asString(raw.id) || asString(raw.key);
    if (!id) continue;
    entries.push({
      id,
      name: asString(raw.name, id),
      ...(asString(raw.group) ? { group: asString(raw.group) } : {}),
      ...(asString(raw.purpose) ? { purpose: asString(raw.purpose) } : {}),
      ...(asString(raw.status) ? { status: asString(raw.status) } : {}),
      ...(asString(raw.detail) ? { detail: asString(raw.detail) } : {}),
      operations: asArray<string>(raw.operations).filter((item): item is string => typeof item === 'string'),
      ...(asString(raw.docs) ? { docs: asString(raw.docs) } : {}),
    });
  }
  return entries;
}

const STATUS_CLASS: Record<string, string> = {
  CONNECTED: 'ok',
  CONFIGURED: 'ok',
  AVAILABLE: 'ok',
  REGISTERED: 'ok',
  SETUP: 'mid',
  PLANNED: 'off',
  NOT_CONFIGURED: 'off',
  ERROR: 'err',
};

export function IntegrationsPage() {
  const [entries, setEntries] = useState<IntegrationEntry[]>([]);
  const [showPlanned, setShowPlanned] = useState(false);
  const [zohoOpen, setZohoOpen] = useState(false);
  const [companyId, setCompanyId] = useState('');
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');

  const load = useCallback(async () => {
    setState('loading');
    try {
      // 公司 id 取自聚合快照（POST /workspace/open）；联调期间任一环节失败都落入错误态。
      const workspace = await apiRequest('/workspace/open', {
        method: 'POST',
        body: { companyId: new URLSearchParams(window.location.search).get('company') ?? undefined },
      });
      const id = companyIdOfWorkspace(workspace);
      if (!id) throw new Error('尚未建立企业工作区，请先在对话中完善企业资料');
      setCompanyId(id);
      const payload = await apiRequest(`/companies/${encodeURIComponent(id)}/integrations`);
      setEntries(parseIntegrations(payload));
      setState('ready');
    } catch (cause) {
      setErrorText(cause instanceof Error ? cause.message : '集成目录加载失败');
      setState('error');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activeEntries = entries.filter((entry) => (entry.status ?? 'PLANNED') !== 'PLANNED');
  const plannedEntries = entries.filter((entry) => (entry.status ?? 'PLANNED') === 'PLANNED');
  const visibleEntries = showPlanned ? entries : activeEntries;

  const groups: Array<{ group: string; items: IntegrationEntry[] }> = [];
  for (const entry of visibleEntries) {
    const group = entry.group ?? 'other';
    const bucket = groups.find((item) => item.group === group);
    if (bucket) bucket.items.push(entry);
    else groups.push({ group, items: [entry] });
  }

  return (
    <PageShell
      title="集成"
      subtitle="查看助手可以使用哪些数据和渠道。要收发邮件，请先核对企业和发件地址，再授权邮箱。"
      actions={
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
          <ReloadOutlined /> 刷新
        </button>
      }
    >
      {companyId ? (
        <section className="hs-block int-zoho-summary" aria-label="Zoho 企业邮箱 OAuth 配置">
          <div className="int-zoho-bar">
            <div>
              <strong>Zoho 企业邮箱 OAuth 专项连接</strong>
              <p className="int-purpose">
                如使用腾讯、阿里、网易、Microsoft 365 或 Gmail，请直接在「托管设置 → 发信邮箱」配置；使用 Zoho Mail 可在此展开配置。
              </p>
            </div>
            <div className="hs-actions">
              <button type="button" className="rg-btn rg-btn-sm" onClick={() => setZohoOpen((v) => !v)}>
                {zohoOpen ? '收起 Zoho 配置' : '展开 Zoho 配置'}
              </button>
              <Link className="rg-btn rg-btn-sm" to={`/email-settings?company=${encodeURIComponent(companyId)}`}>
                独立页打开
              </Link>
            </div>
          </div>
          {zohoOpen ? <EmailConnectionPanel companyId={companyId} /> : null}
        </section>
      ) : null}

      {state === 'loading' ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
          <span />
        </div>
      ) : null}

      {state === 'error' ? (
        <div className="page-error">
          <ApiOutlined />
          <p>{errorText}</p>
          <small>暂时无法确认连接状态。请稍后重试，已保存的设置会保留。</small>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : null}

      {state === 'ready' ? (
        <>
          {groups.map((group) => (
            <section key={group.group} className="int-group">
              <h2>{GROUP_ZH[group.group] ?? '其他'}</h2>
              <ul className="int-list">
                {group.items.map((entry) => {
                  const status = entry.status ?? 'PLANNED';
                  return (
                    <li key={entry.id} className="int-item">
                      <div className="int-item-main">
                        <div className="int-item-head">
                          <strong>{entry.name}</strong>
                          <span className={`int-status int-status-${STATUS_CLASS[status] ?? 'off'}`}>
                            {INTEGRATION_STATUS_ZH[status] ?? status}
                          </span>
                        </div>
                        {entry.purpose ? <p className="int-purpose">{entry.purpose}</p> : null}
                        {entry.detail ? <p className="int-detail">{entry.detail}</p> : null}
                      </div>
                      {entry.docs ? (
                        <a className="int-docs" href={entry.docs} target="_blank" rel="noreferrer noopener">
                          文档
                        </a>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {plannedEntries.length > 0 ? (
            <div className="hs-footer">
              <button type="button" className="rg-btn rg-btn-sm" onClick={() => setShowPlanned((v) => !v)}>
                {showPlanned ? '收起未接入规划项' : `查看待规划集成（${plannedEntries.length}）`}
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </PageShell>
  );
}
