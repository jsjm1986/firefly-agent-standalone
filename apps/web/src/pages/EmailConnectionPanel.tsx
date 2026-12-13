/**
 * 企业邮箱（Zoho）连接配置面板。
 *
 * 对接确定性 API（apps/server routes/email-connections）：
 * - GET/PUT /api/v1/companies/:id/email-connection —— 读取 / 保存域名与发件身份；
 *   身份变更（域名或主发件邮箱变化）后端会重置授权令牌并回到 DOMAIN_PENDING，前端如实提示；
 * - POST …/dns-check —— MX/SPF/DKIM/DMARC/域名归属五项检查，中文报告原文呈现；
 * - POST …/oauth/start —— 返回 { authorizationUrl } 后整页跳转 Zoho 授权；
 *   回调落地 /email-settings?emailConnected=1 | ?emailError=…（本面板消费这两个参数）；
 * - POST …/sync —— 手动同步收件箱；POST …/disconnect —— 断开连接。
 *
 * 平台未配置 Zoho 授权参数（fake/dev 常态）时，providerReadiness.message 与端点中文错误
 * 原样展示，不做任何成功假象。
 */
import {
  CheckCircleFilled,
  CloseCircleFilled,
  CloudSyncOutlined,
  DisconnectOutlined,
  ExclamationCircleFilled,
  GlobalOutlined,
  LinkOutlined,
  LockOutlined,
  MailOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { Alert, App, Button, Form, Input, Popconfirm, Skeleton, Steps, Tag } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { apiRequest } from '../api/client';
import type { EmailConnectionPayload, EmailConnectionView, EmailDnsCheck, EmailSyncResult } from '../contracts/types';
import { asArray, asBoolean, asNumber, asString, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';
import { EMAIL_CONNECTION_STATUS_TONE, EMAIL_CONNECTION_STATUS_ZH } from '../utils/zh';

type FormValues = { domain: string; primarySender: string; replyAddress: string; dkimSelector: string };

/* ---------- 防御性解析（联调期间响应形状可能漂移） ---------- */

function parseDnsCheck(raw: unknown): EmailDnsCheck | null {
  if (!isRecord(raw)) return null;
  const code = asString(raw.code);
  if (!code) return null;
  const status = raw.status === 'PASS' || raw.status === 'WARN' || raw.status === 'FAIL' ? raw.status : 'FAIL';
  return {
    code,
    label: asString(raw.label, code),
    status,
    detail: asString(raw.detail),
    ...(typeof raw.value === 'string' && raw.value ? { value: raw.value } : {}),
  };
}

function parseConnection(raw: unknown): EmailConnectionView | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    domain: asString(raw.domain),
    primarySender: asString(raw.primarySender),
    replyAddress: typeof raw.replyAddress === 'string' ? raw.replyAddress : null,
    dkimSelector: asString(raw.dkimSelector, 'zmail'),
    status: asString(raw.status, 'DOMAIN_PENDING'),
    dnsChecks: asArray(raw.dnsChecks)
      .map(parseDnsCheck)
      .filter((item): item is EmailDnsCheck => item !== null),
    dnsCheckedAt: typeof raw.dnsCheckedAt === 'string' ? raw.dnsCheckedAt : null,
    connectedAt: typeof raw.connectedAt === 'string' ? raw.connectedAt : null,
    lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : null,
    lastInboundCount: typeof raw.lastInboundCount === 'number' ? raw.lastInboundCount : null,
    lastError: typeof raw.lastError === 'string' && raw.lastError ? raw.lastError : null,
    providerAccountId: typeof raw.providerAccountId === 'string' ? raw.providerAccountId : null,
  };
}

function parsePayload(raw: unknown): EmailConnectionPayload {
  const readiness = pick(raw, 'providerReadiness');
  return {
    connection: parseConnection(pick(raw, 'connection')),
    providerReadiness: isRecord(readiness)
      ? {
          configured: asBoolean(readiness.configured),
          message: asString(readiness.message),
          missing: asArray<string>(readiness.missing).filter((item): item is string => typeof item === 'string'),
        }
      : null,
  };
}

/* ---------- 状态机 → Steps 进度 ---------- */

const DOMAIN_PATTERN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i;

/**
 * 四步引导：配置域名 → DNS 验证 → OAuth 授权 → 可同步。
 * DISCONNECTED 后令牌已清空，需重新跑 DNS 检查回到 DNS_READY 才能再授权，故回到第 2 步。
 */
function currentStep(connection: EmailConnectionView | null): number {
  if (!connection) return 0;
  if (connection.status === 'CONNECTED') return 3;
  if (connection.status === 'DNS_READY' || connection.status === 'OAUTH_PENDING') return 2;
  return 1;
}

const DNS_TAG: Record<EmailDnsCheck['status'], { color: string; text: string }> = {
  PASS: { color: '#33704e', text: '正常' },
  WARN: { color: '#96621c', text: '复核' },
  FAIL: { color: '#a64436', text: '待配置' },
};

function dnsIcon(status: EmailDnsCheck['status']) {
  if (status === 'PASS') return <CheckCircleFilled className="em-dns-icon pass" />;
  if (status === 'WARN') return <ExclamationCircleFilled className="em-dns-icon warn" />;
  return <CloseCircleFilled className="em-dns-icon fail" />;
}

function errorText(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

export function EmailConnectionPanel({ companyId }: { companyId: string }) {
  const { message } = App.useApp();
  const [payload, setPayload] = useState<EmailConnectionPayload | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<'save' | 'dns' | 'oauth' | 'sync' | 'disconnect' | null>(null);
  const [saveError, setSaveError] = useState('');
  const [dnsError, setDnsError] = useState('');
  const [oauthError, setOauthError] = useState('');
  const [syncError, setSyncError] = useState('');
  const [identityReset, setIdentityReset] = useState(false);
  const [syncResult, setSyncResult] = useState<EmailSyncResult | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();

  const base = `/companies/${encodeURIComponent(companyId)}/email-connection`;

  // 表单仅在 loadState=ready 后挂载，initialValues 在挂载时一次取值，
  // 不做 setFieldsValue：既不触发 useForm 未连接警告，也不会在同步/回调刷新后覆盖用户未保存的编辑。
  const load = useCallback(async () => {
    try {
      const raw = await apiRequest(base);
      setPayload(parsePayload(raw));
      setLoadState('ready');
    } catch (cause) {
      setLoadError(errorText(cause, '企业邮箱状态读取失败'));
      setLoadState('error');
    }
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  // Zoho 授权回调落地参数：?emailConnected=1 / ?emailError=中文原因（后端原样返回）。
  // 守卫语义：StrictMode 双跑 effect（同一 searchParams 快照）只提示一次；
  // 参数清理后守卫复位，之后再次授权回调落地仍可正常提示。
  const callbackHandled = useRef(false);
  useEffect(() => {
    const connected = searchParams.get('emailConnected');
    const failed = searchParams.get('emailError');
    if (!connected && !failed) {
      callbackHandled.current = false;
      return;
    }
    if (!callbackHandled.current) {
      callbackHandled.current = true;
      if (connected === '1') {
        message.success('Zoho 企业邮箱授权成功，连接已建立');
        void load();
      }
      if (failed) setOauthError(failed);
    }
    const next = new URLSearchParams(searchParams);
    next.delete('emailConnected');
    next.delete('emailError');
    setSearchParams(next, { replace: true });
  }, [searchParams, load, message, setSearchParams]);

  /* ---------- 1. 保存域名与发件身份 ---------- */
  const save = async (values: FormValues) => {
    if (busy) return;
    setBusy('save');
    setSaveError('');
    setIdentityReset(false);
    try {
      const raw = await apiRequest(base, { method: 'PUT', body: { provider: 'ZOHO', ...values } });
      const next = parsePayload(raw);
      const prev = payload?.connection ?? null;
      const current = next.connection;
      // 后端语义：域名或主发件邮箱变更 → 授权令牌清空、状态回到 DOMAIN_PENDING。原样呈现该后果。
      if (prev && current && (prev.domain !== current.domain || prev.primarySender !== current.primarySender)) {
        setIdentityReset(true);
      }
      setPayload(next);
      message.success('企业域名与邮箱配置已保存');
    } catch (cause) {
      setSaveError(errorText(cause, '保存失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  /* ---------- 2. DNS 五项检查 ---------- */
  const checkDns = async () => {
    if (busy) return;
    setBusy('dns');
    setDnsError('');
    try {
      const raw = await apiRequest(`${base}/dns-check`, { method: 'POST' });
      const next = parsePayload(raw);
      setPayload(next);
      const failed = next.connection?.dnsChecks.filter((item) => item.status === 'FAIL').length ?? 0;
      if (failed > 0) message.warning(`检查完成，还有 ${failed} 项需要处理`);
      else message.success('域名保护检查通过');
    } catch (cause) {
      setDnsError(errorText(cause, '域名检查失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  /* ---------- 3. OAuth 授权 / 重新授权 / 断开 ---------- */
  const connect = async () => {
    if (busy) return;
    setBusy('oauth');
    setOauthError('');
    try {
      const result = await apiRequest<{ authorizationUrl?: string }>(`${base}/oauth/start`, { method: 'POST' });
      const url = asString(pick(result, 'authorizationUrl'));
      if (!url) throw new Error('服务未返回授权地址，请稍后重试');
      window.location.assign(url);
    } catch (cause) {
      setOauthError(errorText(cause, '邮箱授权未能开始'));
      setBusy(null);
    }
  };

  const disconnect = async () => {
    if (busy) return;
    setBusy('disconnect');
    setOauthError('');
    try {
      const raw = await apiRequest(`${base}/disconnect`, { method: 'POST' });
      setPayload(parsePayload(raw));
      setSyncResult(null);
      message.success('已断开企业邮箱连接，历史会话记录保留');
    } catch (cause) {
      setOauthError(errorText(cause, '断开失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  /* ---------- 4. 手动同步 ---------- */
  const sync = async () => {
    if (busy) return;
    setBusy('sync');
    setSyncError('');
    setSyncResult(null);
    try {
      const raw = await apiRequest(`${base}/sync`, { method: 'POST' });
      const result: EmailSyncResult = {
        imported: asNumber(pick(raw, 'imported')),
        unmatched: asNumber(pick(raw, 'unmatched')),
        failed: asNumber(pick(raw, 'failed')),
        syncedAt: asString(pick(raw, 'syncedAt')),
      };
      setSyncResult(result);
      if (result.failed > 0) message.warning(`同步完成，${result.failed} 封邮件内容未能读取`);
      else message.success(`同步完成，新导入 ${result.imported} 封客户邮件`);
      await load();
    } catch (cause) {
      setSyncError(errorText(cause, '收件箱同步失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  const connection = payload?.connection ?? null;
  const readiness = payload?.providerReadiness ?? null;
  const step = useMemo(() => currentStep(connection), [connection]);
  const connected = connection?.status === 'CONNECTED';
  const oauthAllowed =
    Boolean(connection) && ['DNS_READY', 'OAUTH_PENDING', 'CONNECTED', 'DISCONNECTED'].includes(connection?.status ?? '');

  if (loadState === 'loading') {
    return (
      <section className="em-panel">
        <Skeleton active paragraph={{ rows: 6 }} title={{ width: '40%' }} />
      </section>
    );
  }

  if (loadState === 'error') {
    return (
      <section className="em-panel">
        <div className="page-error">
          <MailOutlined />
          <p>{loadError}</p>
          <button
            type="button"
            className="rg-btn rg-btn-sm"
            onClick={() => {
              setLoadState('loading');
              void load();
            }}
          >
            重试
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="em-panel">
      <div className="em-panel-head">
        <span className="int-zoho-icon">
          <MailOutlined />
        </span>
        <div className="em-panel-title">
          <strong>企业邮箱 · Zoho</strong>
          <p>登记企业域名、完成域名保护与邮箱授权后，邮件收发进入统一会话时间线。</p>
        </div>
        {connection ? (
          <span className={`int-status int-status-${EMAIL_CONNECTION_STATUS_TONE[connection.status] ?? 'off'}`}>
            {EMAIL_CONNECTION_STATUS_ZH[connection.status] ?? connection.status}
          </span>
        ) : (
          <span className="int-status int-status-off">未配置</span>
        )}
      </div>

      <div className="em-steps-card">
        <Steps
          size="small"
          current={step}
          items={[
            { title: '配置域名', content: '登记企业域名与发件邮箱', icon: <GlobalOutlined /> },
            { title: 'DNS 验证', content: '收信、签名与反冒用检查', icon: <SafetyCertificateOutlined /> },
            { title: 'OAuth 授权', content: '授权系统读取与发送邮件', icon: <LinkOutlined /> },
            { title: '可同步', content: '收件箱同步进统一会话', icon: <CloudSyncOutlined /> },
          ]}
        />
      </div>

      <div className="em-grid">
        {/* ---------- 1. 域名与发件身份 ---------- */}
        <section className="em-section">
          <header className="em-section-head">
            <h3>1. 企业域名与发件身份</h3>
          </header>
          <p className="em-section-note">每家企业单独保存；发件与回复邮箱必须属于该企业域名。</p>
          {identityReset ? (
            <Alert
              type="warning"
              showIcon
              closable
              className="em-alert"
              title="发件身份已变更"
              description="域名或主发件邮箱变化后，原邮箱授权令牌已由系统重置，请重新完成 DNS 检查与邮箱授权。"
              onClose={() => setIdentityReset(false)}
            />
          ) : null}
          {saveError ? (
            <Alert type="error" showIcon closable className="em-alert" title={saveError} onClose={() => setSaveError('')} />
          ) : null}
          <Form<FormValues>
            layout="vertical"
            initialValues={{
              domain: connection?.domain ?? '',
              primarySender: connection?.primarySender ?? '',
              replyAddress: connection?.replyAddress ?? '',
              dkimSelector: connection?.dkimSelector || 'zmail',
            }}
            onFinish={(values) => void save(values)}
            requiredMark="optional"
          >
            <Form.Item
              name="domain"
              label="企业独立站域名"
              extra="只填写域名，例如 example.com，不要带 https://"
              rules={[
                { required: true, message: '请输入企业域名' },
                { pattern: DOMAIN_PATTERN, message: '域名格式不正确' },
              ]}
            >
              <Input prefix={<GlobalOutlined />} placeholder="example.com" allowClear />
            </Form.Item>
            <Form.Item
              name="primarySender"
              label="主要发件邮箱"
              extra="客户收到的开发信由该邮箱发出"
              rules={[
                { required: true, message: '请输入发件邮箱' },
                { type: 'email', message: '邮箱格式不正确' },
              ]}
            >
              <Input prefix={<MailOutlined />} placeholder="sales@example.com" allowClear />
            </Form.Item>
            <Form.Item
              name="replyAddress"
              label="客户回复邮箱"
              extra="客户回复会进入统一会话时间线"
              rules={[
                { required: true, message: '请输入回复邮箱' },
                { type: 'email', message: '邮箱格式不正确' },
              ]}
            >
              <Input prefix={<MailOutlined />} placeholder="contact@example.com" allowClear />
            </Form.Item>
            <Form.Item
              name="dkimSelector"
              label="邮件签名名称（DKIM Selector）"
              extra="Zoho 默认为 zmail，仅在 Zoho 后台另行配置时才需要调整"
              rules={[{ required: true, message: '请输入签名名称' }]}
            >
              <Input prefix={<LockOutlined />} placeholder="zmail" />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={busy === 'save'}>
              保存企业邮箱配置
            </Button>
          </Form>
        </section>

        {/* ---------- 2. DNS 五项检查 ---------- */}
        <section className="em-section">
          <header className="em-section-head">
            <h3>2. 域名保护检查</h3>
            <Button size="small" icon={<ReloadOutlined />} disabled={!connection} loading={busy === 'dns'} onClick={() => void checkDns()}>
              {connection?.dnsChecks.length ? '重新检查' : '开始检查'}
            </Button>
          </header>
          <p className="em-section-note">系统只读取公开 DNS 记录，不会改动域名配置。MX、SPF、DKIM、DMARC 全部通过后才能授权邮箱。</p>
          {dnsError ? <Alert type="error" showIcon closable className="em-alert" title={dnsError} onClose={() => setDnsError('')} /> : null}
          {connection?.dnsChecks.length ? (
            <>
              <ul className="em-dns-list">
                {connection.dnsChecks.map((item) => (
                  <li key={item.code} className={`em-dns-item ${item.status.toLowerCase()}`}>
                    {dnsIcon(item.status)}
                    <div className="em-dns-main">
                      <div className="em-dns-head">
                        <strong>{item.label}</strong>
                        <Tag color={DNS_TAG[item.status].color}>{DNS_TAG[item.status].text}</Tag>
                      </div>
                      <p>{item.detail}</p>
                      {item.value ? <code className="em-dns-value">{item.value}</code> : null}
                    </div>
                  </li>
                ))}
              </ul>
              {connection.dnsCheckedAt ? <p className="em-meta">上次检查：{formatFullTime(connection.dnsCheckedAt)}</p> : null}
            </>
          ) : (
            <div className="em-empty">
              <SafetyCertificateOutlined />
              <p>{connection ? '尚未执行检查，点击「开始检查」读取域名 DNS 状态。' : '保存企业域名与邮箱后即可检查。'}</p>
            </div>
          )}
        </section>
      </div>

      {/* ---------- 3. OAuth 授权 ---------- */}
      <section className="em-section">
        <header className="em-section-head">
          <h3>3. 授权连接企业邮箱</h3>
        </header>
        <p className="em-section-note">授权在 Zoho 官方页面完成，不需要向系统提供邮箱密码；可随时在 Zoho 后台撤销。</p>
        {readiness && !readiness.configured ? (
          <Alert type="info" showIcon className="em-alert" title="邮箱连接器待平台配置" description={readiness.message} />
        ) : null}
        {oauthError ? (
          <Alert type="error" showIcon closable className="em-alert" title={oauthError} onClose={() => setOauthError('')} />
        ) : null}
        {connected && connection ? (
          <Alert
            type="success"
            showIcon
            className="em-alert"
            title="企业邮箱已连接"
            description={`当前发件身份：${connection.primarySender}${connection.connectedAt ? `，连接时间：${formatFullTime(connection.connectedAt)}` : ''}。系统发送的邮件自动进入客户会话记录。`}
          />
        ) : null}
        {connection?.status === 'DISCONNECTED' ? (
          <Alert
            type="warning"
            showIcon
            className="em-alert"
            title="连接已断开"
            description="域名配置仍然保留。重新授权前请先重新执行一次域名保护检查。"
          />
        ) : null}
        <div className="em-actions">
          <Button type="primary" icon={<LinkOutlined />} disabled={!connection} loading={busy === 'oauth'} onClick={() => void connect()}>
            {connected ? '重新授权 Zoho 邮箱' : '授权连接 Zoho 邮箱'}
          </Button>
          {connected || connection?.status === 'OAUTH_PENDING' ? (
            <Popconfirm
              title="断开企业邮箱连接？"
              description="断开后系统将停止邮件同步与发送，历史会话记录保留。"
              okText="断开连接"
              okButtonProps={{ danger: true }}
              cancelText="取消"
              onConfirm={() => void disconnect()}
            >
              <Button danger icon={<DisconnectOutlined />} loading={busy === 'disconnect'}>
                断开连接
              </Button>
            </Popconfirm>
          ) : null}
        </div>
        {!connection ? <p className="em-meta">请先完成第 1 步保存企业域名与邮箱。</p> : null}
        {connection && !oauthAllowed ? (
          <p className="em-meta">需先通过第 2 步域名保护检查，才能开始授权；点击按钮时系统也会如实提示当前阻塞原因。</p>
        ) : null}
      </section>

      {/* ---------- 4. 收件箱同步 ---------- */}
      <section className="em-section">
        <header className="em-section-head">
          <h3>4. 收件箱同步</h3>
          <Button size="small" icon={<SyncOutlined />} disabled={!connected} loading={busy === 'sync'} onClick={() => void sync()}>
            手动同步收件箱
          </Button>
        </header>
        <p className="em-section-note">同步 Zoho 收件箱新客户邮件，按客户邮箱渠道匹配进入统一会话；未匹配邮件不计入。</p>
        {syncError ? (
          <Alert type="error" showIcon closable className="em-alert" title={syncError} onClose={() => setSyncError('')} />
        ) : null}
        {syncResult ? (
          <Alert
            type={syncResult.failed > 0 ? 'warning' : 'success'}
            showIcon
            className="em-alert"
            title="本次同步结果"
            description={`新导入 ${syncResult.imported} 封，未匹配 ${syncResult.unmatched} 封，读取失败 ${syncResult.failed} 封。`}
          />
        ) : null}
        <dl className="em-sync-meta">
          <div>
            <dt>最近同步</dt>
            <dd>{connection?.lastSyncAt ? formatFullTime(connection.lastSyncAt) : '尚未同步'}</dd>
          </div>
          <div>
            <dt>上次导入</dt>
            <dd>{typeof connection?.lastInboundCount === 'number' ? `${connection.lastInboundCount} 封` : '—'}</dd>
          </div>
          {connection?.lastError ? (
            <div>
              <dt>最近异常</dt>
              <dd className="em-sync-error">{connection.lastError}</dd>
            </div>
          ) : null}
        </dl>
        {!connected ? <p className="em-meta">完成邮箱授权后，这里可以手动同步收件箱并查看同步状态。</p> : null}
      </section>
    </section>
  );
}
