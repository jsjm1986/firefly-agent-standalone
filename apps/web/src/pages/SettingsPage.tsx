/**
 * 设置页（/settings）：成员 / 账单 / 审计 三个 tab。
 *
 * API：GET /api/v1/tenant/members、GET /api/v1/billing/summary、GET /api/v1/audit-events。
 * 响应形状联调期间可能漂移，全部防御性渲染。
 */
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { apiRequest } from '../api/client';
import { useWorkspace } from '../WorkspaceScope';
import { asArray, asNumber, asString, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';
import { QUOTA_ZH, ROLE_ZH } from '../utils/zh';
import { MiniTable } from '../components/registry/shared';
import { PageShell } from './PageShell';
import { AutopilotPolicyTab, NotificationsAndDataTab, QuickProfileConfirmTab, UnifiedMailTab } from './HostingSettingsPanels';
import { CompanyMemoryTab } from './CompanyMemoryTab';

const invitationRoles = ['OPERATOR', 'REVIEWER', 'VIEWER', 'ADMIN'] as const;

function MemberInvitation() {
  const [role, setRole] = useState<(typeof invitationRoles)[number]>('OPERATOR');
  const [email, setEmail] = useState('');
  const [result, setResult] = useState<{ link: string; expiresAt: string }>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState(false);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    setCopied(false);
    try {
      const response = await apiRequest<{ invitationToken: string; invitation: { expiresAt: string } }>('/tenant/invitations', {
        method: 'POST',
        body: { email: email.trim(), role },
      });
      const link = new URL('/', window.location.origin);
      link.hash = new URLSearchParams({ invite: response.invitationToken }).toString();
      setResult({ link: link.href, expiresAt: response.invitation.expiresAt });
      setEmail('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法创建邀请链接');
    } finally {
      setPending(false);
    }
  };

  const copy = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.link);
      setCopied(true);
    } catch {
      setError('无法自动复制，请选择链接手动复制。');
    }
  };

  return (
    <div className="settings-invite">
      <h2>邀请成员</h2>
      <form className="rg-material-confirm" onSubmit={(event) => void create(event)}>
        <label>
          受邀工作邮箱
          <input
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            autoComplete="off"
            disabled={pending}
            required
          />
        </label>
        <label>
          工作区角色
          <select value={role} onChange={(event) => setRole(event.target.value as typeof role)} disabled={pending}>
            {invitationRoles.map((key) => (
              <option key={key} value={key}>
                {ROLE_ZH[key]}
              </option>
            ))}
          </select>
        </label>
        <div>
          <button className="rg-btn rg-btn-primary" type="submit" disabled={pending}>
            {pending ? '正在生成…' : '生成邀请链接'}
          </button>
        </div>
      </form>
      {result ? (
        <div className="rg-material-confirm">
          <label>
            邀请链接
            <input value={result.link} onFocus={(event) => event.target.select()} readOnly />
          </label>
          <div>
            <button className="rg-btn" type="button" onClick={() => void copy()}>
              {copied ? '已复制' : '复制邀请链接'}
            </button>
          </div>
          <p className="settings-note">有效期至 {formatFullTime(result.expiresAt)}。请私下转发给受邀成员。</p>
        </div>
      ) : null}
      {error ? (
        <p className="login-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ---------- 成员 ---------- */
function MembersTab() {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');
  const [canInvite, setCanInvite] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [payload, me] = await Promise.all([apiRequest('/tenant/members'), apiRequest<{ principal: { role: string } }>('/me')]);
        if (cancelled) return;
        setCanInvite(['OWNER', 'ADMIN'].includes(me.principal.role));
        const list = Array.isArray(payload) ? payload : asArray(pick(payload, 'members'));
        setRows(
          list.filter(isRecord).map((member) => ({
            name: asString(member.displayName) || asString(member.name) || '—',
            email: asString(member.email),
            role: ROLE_ZH[asString(member.role)] ?? asString(member.role, '—'),
            status: { ACTIVE: '在用', INVITED: '已邀请', DISABLED: '已停用' }[asString(member.status, 'ACTIVE')] ?? '在用',
            createdAt: member.createdAt ? formatFullTime(asString(member.createdAt)) : '—',
          })),
        );
        setState('ready');
      } catch (cause) {
        if (cancelled) return;
        setErrorText(cause instanceof Error ? cause.message : '成员列表加载失败');
        setState('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (state === 'loading')
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
      </div>
    );
  if (state === 'error')
    return (
      <div className="page-error">
        <p>{errorText}</p>
      </div>
    );
  return (
    <div className="settings-section">
      {canInvite ? <MemberInvitation /> : null}
      <MiniTable
        columns={[
          { key: 'name', title: '姓名' },
          { key: 'email', title: '邮箱' },
          { key: 'role', title: '角色' },
          { key: 'status', title: '状态' },
          { key: 'createdAt', title: '加入时间' },
        ]}
        rows={rows}
        emptyText="暂无成员记录"
      />
    </div>
  );
}

/* ---------- 账单 ---------- */
type QuotaRow = { kind: string; used: number; limit: number };

function BillingTab() {
  const [planName, setPlanName] = useState('');
  const [planDesc, setPlanDesc] = useState('');
  const [memberLimit, setMemberLimit] = useState<number | null>(null);
  const [quotas, setQuotas] = useState<QuotaRow[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const payload = await apiRequest('/billing/summary');
        if (cancelled) return;
        const root = isRecord(payload) ? payload : {};
        const plan = pick(root, 'plan');
        setPlanName(asString(pick(plan, 'nameZh')) || asString(pick(plan, 'code')) || '当前套餐');
        setPlanDesc(asString(pick(plan, 'descriptionZh')));
        const limit = pick(plan, 'memberLimit');
        setMemberLimit(typeof limit === 'number' ? limit : null);

        // 用量：优先 usage 数组，兜底 quotas/consumed 双映射合并。
        const rows: QuotaRow[] = [];
        for (const entry of asArray(pick(root, 'usage'))) {
          if (!isRecord(entry)) continue;
          rows.push({
            kind: asString(entry.kind, 'AI_ACTION'),
            used: asNumber(entry.used),
            limit: asNumber(entry.limit),
          });
        }
        if (rows.length === 0 && isRecord(root.quotas)) {
          const consumed = isRecord(root.consumed) ? root.consumed : {};
          for (const [kind, quota] of Object.entries(root.quotas)) {
            rows.push({ kind, used: asNumber(consumed[kind]), limit: asNumber(quota) });
          }
        }
        setQuotas(rows);
        setState('ready');
      } catch (cause) {
        if (cancelled) return;
        setErrorText(cause instanceof Error ? cause.message : '账单信息加载失败');
        setState('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (state === 'loading')
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
      </div>
    );
  if (state === 'error')
    return (
      <div className="page-error">
        <p>{errorText}</p>
      </div>
    );
  return (
    <div className="settings-section">
      <div className="billing-plan">
        <div>
          <strong className="billing-plan-name">{planName}</strong>
          {planDesc ? <p>{planDesc}</p> : null}
        </div>
        {memberLimit !== null ? <span className="billing-members">成员上限 {memberLimit} 人</span> : null}
      </div>
      <span className="rg-section-label">本期用量</span>
      <ul className="billing-quotas">
        {quotas.map((quota) => {
          const ratio = quota.limit > 0 ? Math.min(100, Math.round((quota.used / quota.limit) * 100)) : 0;
          return (
            <li key={quota.kind}>
              <div className="billing-quota-head">
                <span>{QUOTA_ZH[quota.kind] ?? quota.kind}</span>
                <span className="billing-quota-num">
                  {quota.used} / {quota.limit}
                </span>
              </div>
              <div className="billing-quota-track">
                <span className={`billing-quota-fill${ratio >= 90 ? ' billing-quota-hot' : ''}`} style={{ width: `${ratio}%` }} />
              </div>
            </li>
          );
        })}
        {quotas.length === 0 ? <li className="rg-empty">暂无用量数据。</li> : null}
      </ul>
      <p className="settings-note">套餐升级采用销售协助模式，请联系服务顾问。</p>
    </div>
  );
}

/* ---------- 审计 ---------- */
function AuditTab() {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');

  const load = useCallback(async () => {
    setState('loading');
    try {
      const payload = await apiRequest('/audit-events');
      const list = Array.isArray(payload) ? payload : asArray(pick(payload, 'events'));
      setRows(
        list.filter(isRecord).map((event) => ({
          time: event.createdAt ? formatFullTime(asString(event.createdAt)) : '—',
          actor: asString(event.actorEmail) || asString(event.actorName) || '系统',
          action: asString(event.action, '—'),
          target: [asString(event.targetType), asString(event.targetId)].filter(Boolean).join(' · ') || '—',
          detail: asString(event.detail, ''),
        })),
      );
      setState('ready');
    } catch (cause) {
      setErrorText(cause instanceof Error ? cause.message : '审计记录加载失败');
      setState('error');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (state === 'loading')
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
      </div>
    );
  if (state === 'error')
    return (
      <div className="page-error">
        <p>{errorText}</p>
      </div>
    );
  return (
    <div className="settings-section">
      <p className="settings-note">审计记录覆盖登录、审批、写操作与集成变更，按时间倒序。</p>
      <MiniTable
        columns={[
          { key: 'time', title: '时间' },
          { key: 'actor', title: '操作人' },
          { key: 'action', title: '动作' },
          { key: 'target', title: '对象' },
          { key: 'detail', title: '说明' },
        ]}
        rows={rows}
        emptyText="暂无审计记录"
      />
    </div>
  );
}

/* ---------- 页面装配 ---------- */
const TABS = [
  { key: 'autopilot', label: '托管策略' },
  { key: 'profile', label: '企业档案' },
  { key: 'memory', label: 'AI 经营记忆' },
  { key: 'mail', label: '邮箱与发信' },
  { key: 'notify', label: '推送与数据源' },
  { key: 'team', label: '团队与套餐' },
] as const;

type TabKey = (typeof TABS)[number]['key'];

function resolveTab(raw: string | null): TabKey {
  if (raw === 'members' || raw === 'billing' || raw === 'audit') return 'team';
  if (raw === 'notifications' || raw === 'notification' || raw === 'datasource') return 'notify';
  const matched = TABS.find((item) => item.key === raw);
  return matched ? matched.key : 'autopilot';
}

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { role, companies } = useWorkspace();
  const isAdmin = ['OWNER', 'ADMIN'].includes(role);
  const canReview = ['OWNER', 'ADMIN', 'REVIEWER'].includes(role);
  const companyParam = searchParams.get('company');
  const companyId = companyParam || (companies.length >= 1 ? companies[0]!.id : '');
  const tab = resolveTab(searchParams.get('tab'));

  const switchTab = (next: TabKey) => {
    const params = new URLSearchParams(searchParams);
    params.set('tab', next);
    setSearchParams(params, { replace: true });
  };

  return (
    <PageShell title="托管设置" subtitle="集中管理自动托管策略、企业档案确认、通用企业邮箱、推送告警与工作区团队。">
      <div className="settings-tabs" role="tablist">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            className={tab === item.key ? 'active' : ''}
            onClick={() => switchTab(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {tab === 'autopilot' ? (
        companyId ? (
          <AutopilotPolicyTab companyId={companyId} isAdmin={isAdmin} />
        ) : (
          <p className="settings-note">请先在对话中上传资料建立企业档案，再开启托管。</p>
        )
      ) : null}
      {tab === 'profile' ? (
        companyId ? (
          <QuickProfileConfirmTab companyId={companyId} canReview={canReview} />
        ) : (
          <p className="settings-note">尚未建立企业档案。</p>
        )
      ) : null}
      {tab === 'memory' ? (
        companyId ? (
          <CompanyMemoryTab companyId={companyId} canWrite={['OWNER', 'ADMIN', 'OPERATOR'].includes(role)} />
        ) : (
          <p className="settings-note">请先在对话中上传资料建立企业档案，再管理 AI 长期经营记忆。</p>
        )
      ) : null}
      {tab === 'mail' ? (
        companyId ? (
          <UnifiedMailTab companyId={companyId} isAdmin={isAdmin} />
        ) : (
          <p className="settings-note">请先建立企业档案再配置企业邮箱。</p>
        )
      ) : null}
      {tab === 'notify' ? (
        companyId ? (
          <NotificationsAndDataTab companyId={companyId} isAdmin={isAdmin} />
        ) : (
          <p className="settings-note">请先建立企业档案再配置推送通知。</p>
        )
      ) : null}
      {tab === 'team' ? (
        <div className="hs-grid">
          <MembersTab />
          <BillingTab />
          <details className="hs-details">
            <summary>查看操作审计记录</summary>
            <div style={{ marginTop: 12 }}>
              <AuditTab />
            </div>
          </details>
        </div>
      ) : null}
    </PageShell>
  );
}
