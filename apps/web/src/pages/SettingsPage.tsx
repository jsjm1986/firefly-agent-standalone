/**
 * 设置页（/settings）：托管策略/档案/记忆/邮箱/推送/自检/模型/计量计费/团队 多 tab 装配。
 *
 * API：GET /api/v1/tenant/members、GET /api/v1/audit-events。账单视图已由「计量计费」页签承载（余额制）。
 * 响应形状联调期间可能漂移，全部防御性渲染。
 */
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { apiRequest } from '../api/client';
import { useWorkspace } from '../WorkspaceScope';
import { asArray, asString, isRecord, pick } from '../utils/parse';
import { formatFullTime } from '../utils/time';
import { ROLE_ZH } from '../utils/zh';
import { MiniTable } from '../components/registry/shared';
import { PageShell } from './PageShell';
import { SystemHealthPanel } from '../components/SystemHealthPanel';
import { ModelSlotsPanel } from '../components/ModelSlotsPanel';
import { BillingPanel } from '../components/BillingPanel';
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

/* ---------- 账号安全：自助改密 + 成员密码重置（安全终审 Wave 1） ---------- */
/** 密码规则与服务端 passwordSchema 对齐：至少 10 位、含字母与数字。 */
function validatePasswordRule(value: string): string {
  if (value.length < 10) return '新密码至少 10 位';
  if (!/[A-Za-z]/.test(value)) return '新密码需包含字母';
  if (!/\d/.test(value)) return '新密码需包含数字';
  return '';
}

function ChangePasswordSection() {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [pending, setPending] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setError('');
    setDone(false);
    const ruleError = validatePasswordRule(newPassword);
    if (ruleError) {
      setError(ruleError);
      return;
    }
    if (newPassword !== confirm) {
      setError('两次输入的新密码不一致');
      return;
    }
    setPending(true);
    try {
      await apiRequest('/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } });
      setDone(true);
      setCurrentPassword('');
      setNewPassword('');
      setConfirm('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '修改失败，请稍后重试');
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="settings-invite">
      <h2>修改我的密码</h2>
      <form className="rg-material-confirm" onSubmit={(event) => void submit(event)}>
        <label>
          当前密码
          <input
            type="password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            autoComplete="current-password"
            disabled={pending}
            required
          />
        </label>
        <label>
          新密码
          <input
            type="password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            autoComplete="new-password"
            disabled={pending}
            required
          />
        </label>
        <label>
          再输一遍新密码
          <input
            type="password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            autoComplete="new-password"
            disabled={pending}
            required
          />
        </label>
        <div>
          <button className="rg-btn rg-btn-primary" type="submit" disabled={pending}>
            {pending ? '正在提交…' : '确认修改'}
          </button>
        </div>
      </form>
      {done ? <p className="settings-note">密码已更新。下次登录请使用新密码。</p> : null}
      {error ? (
        <p className="login-error" role="alert">
          {error}
        </p>
      ) : null}
      <p className="settings-note">新密码至少 10 位，需同时包含字母和数字。忘记密码请联系平台运营方重置。</p>
    </div>
  );
}

function ResetMemberPasswordSection({ members }: { members: Array<Record<string, unknown>> }) {
  const actionable = members.filter((m) => typeof m.email === 'string');
  const [targetId, setTargetId] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [pending, setPending] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending || !targetId) return;
    setError('');
    setDone('');
    const ruleError = validatePasswordRule(password);
    if (ruleError) {
      setError(ruleError);
      return;
    }
    setPending(true);
    try {
      await apiRequest(`/tenant/members/${targetId}/reset-password`, { method: 'POST', body: { newPassword: password } });
      const email = actionable.find((m) => m.id === targetId)?.email ?? '';
      setDone(`已为 ${String(email)} 重置密码，请将新密码私下传达给本人。`);
      setPassword('');
      setTargetId('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重置失败，请稍后重试');
    } finally {
      setPending(false);
    }
  };

  if (actionable.length === 0) return null;
  return (
    <div className="settings-invite">
      <h2>重置成员密码</h2>
      <form className="rg-material-confirm" onSubmit={(event) => void submit(event)}>
        <label>
          成员
          <select value={targetId} onChange={(event) => setTargetId(event.target.value)} disabled={pending} required>
            <option value="">请选择成员</option>
            {actionable.map((m) => (
              <option key={String(m.id)} value={String(m.id)}>
                {String(m.displayName ?? m.email)}（{String(m.email)}）
              </option>
            ))}
          </select>
        </label>
        <label>
          新密码
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="off"
            disabled={pending}
            required
          />
        </label>
        <div>
          <button className="rg-btn rg-btn-primary" type="submit" disabled={pending || !targetId}>
            {pending ? '正在重置…' : '确认重置'}
          </button>
        </div>
      </form>
      {done ? <p className="settings-note">{done}</p> : null}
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
  const [members, setMembers] = useState<Array<Record<string, unknown>>>([]);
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
        setMembers(list.filter(isRecord));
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
      <ChangePasswordSection />
      {canInvite ? <MemberInvitation /> : null}
      {canInvite ? <ResetMemberPasswordSection members={members} /> : null}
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

const AUDIT_ACTION_ZH: Record<string, string> = {
  'auth.login': '账号登录',
  'auth.register': '注册账号',
  'company.created': '新建企业档案',
  'thread.created': '新建对话',
  'thread.archived': '归档对话',
  'thread.cancelled': '取消运行',
  'thread.compacted': '整理对话前情',
  'thread.approval_decided': '确认审批',
  'source.ingested': '导入文本资料',
  'source.website_ingested': '抓取官网资料',
  'source.file_ingested': '上传文件资料',
  'email_connection.inbox_synced': '同步企业收件箱',
  'outreach_draft.sent_by_company_email': '发送开发信',
  'reply_draft.sent_by_company_email': '发送客户回复',
  'trade_order.created': '登记外贸订单',
  CLAIM_APPROVED: '核准企业事实',
  CLAIM_REJECTED: '驳回企业事实',
  CLAIM_INLINE_UPDATED: '修订企业事实',
  PROFILE_QUICK_CONFIRMED: '一键确认企业资料',
  TRADE_CAPABILITY_ASSESSED: '生成外贸能力评估',
  QUOTATION_SENT_BY_EMAIL: '发送正式报价单',
  MAIL_CIRCUIT_TRIPPED: '触发发信自动停发保护',
  MAIL_CIRCUIT_RESET: '重置发信停发保护',
  AUTOPILOT_POLICY_UPDATED: '更新托管策略',
  AUTOPILOT_MODE_CHANGED: '切换托管模式',
};

const AUDIT_ENTITY_ZH: Record<string, string> = {
  company: '企业档案',
  thread: '对话',
  approval: '审批',
  claim: '企业事实',
  source_document: '企业资料',
  customer: '潜在客户',
  trade_order: '外贸订单',
  quote_version: '正式报价',
  outreach_draft: '开发信草稿',
  reply_draft: '回复草稿',
  email_connection: '企业邮箱',
  workspace_record: '工作区配置',
};

function summarizeAuditAfter(after: unknown): string {
  if (!isRecord(after)) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(after)) {
    if (value === null || value === undefined || value === '' || typeof value === 'object') continue;
    if (key.endsWith('Id') || key === 'id' || key === 'sha256') continue;
    parts.push(`${key}: ${String(value).slice(0, 40)}`);
    if (parts.length >= 3) break;
  }
  return parts.join('；');
}

/* ---------- 审计 ---------- */
function AuditTab() {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');

  const load = useCallback(async () => {
    setState('loading');
    try {
      const [payload, membersPayload] = await Promise.all([
        apiRequest('/audit-events'),
        apiRequest('/tenant/members').catch(() => ({ members: [] })),
      ]);
      const memberMap = new Map<string, string>();
      for (const m of asArray(pick(membersPayload, 'members'))) {
        if (!isRecord(m)) continue;
        const id = asString(m.id);
        const label = asString(m.name) || asString(m.email);
        if (id && label) memberMap.set(id, label);
      }
      const list = Array.isArray(payload) ? payload : asArray(pick(payload, 'items') ?? pick(payload, 'events'));
      setRows(
        list.filter(isRecord).map((event) => {
          const rawAction = asString(event.action, '—');
          const actorId = asString(event.actorUserId);
          const actor =
            asString(event.actorEmail) ||
            asString(event.actorName) ||
            (actorId ? (memberMap.get(actorId) ?? `成员 ${actorId.slice(0, 6)}`) : '系统自动');
          const rawEntityType = asString(event.entityType) || asString(event.targetType);
          const entityLabel = AUDIT_ENTITY_ZH[rawEntityType] ?? rawEntityType;
          const entityId = asString(event.entityId) || asString(event.targetId);
          const target = [entityLabel, entityId ? `#${entityId.slice(0, 6)}` : ''].filter(Boolean).join(' · ') || '—';
          const detail = asString(event.detail) || summarizeAuditAfter(event.after);
          return {
            time: event.createdAt ? formatFullTime(asString(event.createdAt)) : '—',
            actor,
            action: AUDIT_ACTION_ZH[rawAction] ?? rawAction,
            target,
            detail: detail || '—',
          };
        }),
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
  { key: 'health', label: '系统自检' },
  { key: 'models', label: '模型与能力' },
  { key: 'metering', label: '计量计费' },
  { key: 'team', label: '团队' },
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

  const switchCompany = (nextId: string) => {
    const params = new URLSearchParams(searchParams);
    params.set('company', nextId);
    setSearchParams(params, { replace: true });
  };

  return (
    <PageShell
      title="托管设置"
      subtitle="集中管理自动托管策略、企业档案确认、通用企业邮箱、推送告警与工作区团队。"
      actions={
        companies.length > 1 ? (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <span>当前企业：</span>
            <select className="rg-select" value={companyId} onChange={(e) => switchCompany(e.target.value)} aria-label="切换设置所属企业">
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        ) : undefined
      }
    >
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
          <QuickProfileConfirmTab companyId={companyId} canReview={canReview} canEditRegistry={isAdmin} />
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
      {tab === 'health' ? companyId ? <SystemHealthPanel companyId={companyId} /> : <p className="settings-note">请先选择企业。</p> : null}
      {tab === 'models' ? (
        companyId ? (
          <ModelSlotsPanel companyId={companyId} isAdmin={isAdmin} />
        ) : (
          <p className="settings-note">请先选择企业。</p>
        )
      ) : null}
      {tab === 'metering' ? <BillingPanel isAdmin={isAdmin} /> : null}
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
