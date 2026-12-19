/**
 * 平台运营后台（/platform-admin）：跨租户账号管理。
 *
 * 安全语义（与服务端名册闸同构）：
 * - 仅 PLATFORM_OPERATOR_EMAILS 名册内账号可用；非名册访问时服务端 403，页面诚实呈现拒绝态；
 * - 只暴露元数据与计数——业务内容（邮件/对话明文）按设计永不进本页；
 * - 停用=认证吊销（30s 窗口内）+ 登录拒绝 + 托管轮次停发；在飞工作流自然完结。
 */
import { useCallback, useEffect, useState } from 'react';
import { App, Drawer, Input, Modal } from 'antd';
import { apiRequest } from '../api/client';
import { formatFullTime } from '../utils/time';
import { ROLE_ZH } from '../utils/zh';

type TenantRow = {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  status: string;
  statusNote: string | null;
  userCount: number;
  companyCount: number;
  balanceCents: number;
  spentCents: number;
  lastActiveAt: string | null;
};

type TenantDetail = {
  tenant: TenantRow;
  members: Array<{
    id: string;
    email: string;
    displayName: string;
    role: string;
    status: string;
    createdAt: string;
    lastLoginAt: string | null;
  }>;
  companies: Array<{ id: string; name: string; createdAt: string; customerCount: number }>;
  usageByCapability: Array<{ capability: string; totalTokens: number; costCents: number }>;
};

type UserRow = {
  id: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  tenantId: string;
  tenantName: string;
  tenantStatus: string;
  createdAt: string;
  lastLoginAt: string | null;
};

const cents = (v: number) => '$' + (v / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const time = (v: string | null) => (v ? formatFullTime(v) : '—');

function StatusTag({ status }: { status: string }) {
  return status === 'ACTIVE' ? <span className="tag tag-green">在用</span> : <span className="tag tag-red">已停用</span>;
}

export default function PlatformAdminPage() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<TenantRow[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'denied' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');
  const [detail, setDetail] = useState<TenantDetail | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<TenantDetail | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [view, setView] = useState<'tenants' | 'users'>('tenants');
  const [users, setUsers] = useState<UserRow[]>([]);
  const [usersBusy, setUsersBusy] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const [provisionOpen, setProvisionOpen] = useState(false);
  const [resetTarget, setResetTarget] = useState<UserRow | null>(null);
  const [userDeleteTarget, setUserDeleteTarget] = useState<UserRow | null>(null);
  const [userDeleteConfirm, setUserDeleteConfirm] = useState('');

  const load = useCallback(async () => {
    try {
      const payload = await apiRequest<{ tenants: TenantRow[] }>('/platform/tenants');
      setRows(payload.tenants);
      setState('ready');
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : '加载失败';
      setErrorText(text);
      setState(text.includes('平台操作员') || text.includes('PLATFORM') ? 'denied' : 'error');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openDetail = async (tenantId: string) => {
    setDetailBusy(true);
    try {
      setDetail(await apiRequest<TenantDetail>('/platform/tenants/' + tenantId));
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '租户详情加载失败');
    } finally {
      setDetailBusy(false);
    }
  };

  const flipTenant = (tenant: TenantRow, next: 'ACTIVE' | 'DISABLED') => {
    let note = '';
    Modal.confirm({
      title: (next === 'DISABLED' ? '停用租户 ' : '恢复租户 ') + tenant.name,
      content: (
        <div className="space-y-2 pt-2">
          <p className="text-[13px] text-slate-600">
            {next === 'DISABLED'
              ? '停用后该租户全部成员将在 30 秒内被吊销会话并拒绝登录，托管轮次停发；在飞任务自然完结。数据不删除，可随时恢复。'
              : '恢复后成员可重新登录，托管需在企业内重新开启。'}
          </p>
          <Input.TextArea rows={2} placeholder="操作原因（落审计备查）" onChange={(e) => (note = e.target.value)} />
        </div>
      ),
      okText: next === 'DISABLED' ? '确认停用' : '确认恢复',
      okButtonProps: next === 'DISABLED' ? { danger: true } : {},
      cancelText: '取消',
      onOk: async () => {
        await apiRequest('/platform/tenants/' + tenant.id + '/status', { method: 'POST', body: { status: next, note: note || undefined } });
        message.success(next === 'DISABLED' ? '租户已停用，认证吊销即刻生效' : '租户已恢复');
        setDetail(null);
        void load();
      },
    });
  };

  const flipUser = async (member: TenantDetail['members'][number], next: 'ACTIVE' | 'DISABLED') => {
    try {
      await apiRequest('/platform/users/' + member.id + '/status', { method: 'POST', body: { status: next } });
      message.success(next === 'DISABLED' ? '成员已停用' : '成员已恢复');
      if (detail) await openDetail(detail.tenant.id);
      void load();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '操作失败');
    }
  };

  const loadUsers = useCallback(
    async (search?: string) => {
      setUsersBusy(true);
      try {
        const query = search?.trim() ? '?search=' + encodeURIComponent(search.trim()) : '';
        const data = await apiRequest<{ users: UserRow[] }>('/platform/users' + query);
        setUsers(data.users);
      } catch (cause) {
        message.error(cause instanceof Error ? cause.message : '账号清单加载失败');
      } finally {
        setUsersBusy(false);
      }
    },
    [message],
  );

  useEffect(() => {
    if (view === 'users') void loadUsers(userSearch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const flipUserRow = async (user: UserRow, next: 'ACTIVE' | 'DISABLED') => {
    try {
      await apiRequest('/platform/users/' + user.id + '/status', { method: 'POST', body: { status: next } });
      message.success(next === 'DISABLED' ? '账号已停用' : '账号已恢复');
      void loadUsers(userSearch);
      void load();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '操作失败');
    }
  };

  const deleteUser = async () => {
    if (!userDeleteTarget) return;
    try {
      await apiRequest('/platform/users/' + userDeleteTarget.id, {
        method: 'DELETE',
        body: { confirmEmail: userDeleteConfirm.trim() },
      });
      message.success('账号已删除，审计快照留存');
      setUserDeleteTarget(null);
      setUserDeleteConfirm('');
      void loadUsers(userSearch);
      void load();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '删除失败');
    }
  };

  const deleteTenant = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    try {
      await apiRequest('/platform/tenants/' + deleteTarget.tenant.id, {
        method: 'DELETE',
        body: { confirmName: deleteConfirm.trim() },
      });
      message.success('租户已永久删除，审计快照留在操作员事件流');
      setDeleteTarget(null);
      setDeleteConfirm('');
      setDetail(null);
      void load();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '删除失败');
    } finally {
      setDeleteBusy(false);
    }
  };

  if (state === 'loading')
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
      </div>
    );
  if (state === 'denied')
    return (
      <main className="boot-screen">
        <section className="boot-inner">
          <h2>平台运营后台</h2>
          <p>仅平台操作员可达。当前账号不在 PLATFORM_OPERATOR_EMAILS 名册内。</p>
        </section>
      </main>
    );
  if (state === 'error')
    return (
      <main className="boot-screen">
        <section className="boot-inner">
          <h2>平台运营后台</h2>
          <p role="alert">{errorText}</p>
          <button className="rg-btn" onClick={() => void load()}>
            重试
          </button>
        </section>
      </main>
    );

  return (
    <div className="platform-admin">
      <header className="pa-head">
        <div>
          <h1>平台运营后台</h1>
          <p className="pa-sub">跨租户账号管理 · 仅元数据与计数，业务内容按设计不进本台</p>
        </div>
        <div className="pa-actions">
          <div className="pa-view-switch" role="tablist">
            <button
              role="tab"
              aria-selected={view === 'tenants'}
              className={view === 'tenants' ? 'on' : ''}
              onClick={() => setView('tenants')}
            >
              租户 <span className="num">{rows.length}</span>
            </button>
            <button role="tab" aria-selected={view === 'users'} className={view === 'users' ? 'on' : ''} onClick={() => setView('users')}>
              账号
            </button>
          </div>
          <button className="btn-primary text-[12.5px] py-1.5 px-3" onClick={() => setProvisionOpen(true)}>
            新增开户
          </button>
        </div>
      </header>

      {view === 'users' ? (
        <section>
          <div className="flex items-center gap-2 mb-3">
            <Input.Search
              placeholder="按邮箱或姓名搜索账号"
              style={{ maxWidth: 320 }}
              allowClear
              onSearch={(value) => void loadUsers(value)}
              onChange={(e) => setUserSearch(e.target.value)}
            />
            <span className="text-[12px] text-slate-400">{usersBusy ? '加载中…' : users.length + ' 个账号'}</span>
          </div>
          <div className="rg-table-wrap" role="region" aria-label="账号清单">
            <table className="rg-table">
              <thead>
                <tr>
                  <th>账号</th>
                  <th>所属租户</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th>最后登录</th>
                  <th>注册时间</th>
                  <th className="text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id}>
                    <td className="max-w-[220px]">
                      <div className="font-semibold">{user.displayName}</div>
                      <div className="text-[11.5px] text-slate-400 break-all">{user.email}</div>
                    </td>
                    <td>
                      <span className="text-[13px]">{user.tenantName}</span>
                      {user.tenantStatus !== 'ACTIVE' ? <span className="tag tag-red ml-1.5">租户已停</span> : null}
                    </td>
                    <td>{ROLE_ZH[user.role] ?? user.role}</td>
                    <td>
                      <StatusTag status={user.status} />
                    </td>
                    <td className="num text-[12px]">{time(user.lastLoginAt)}</td>
                    <td className="num text-[12px]">{time(user.createdAt)}</td>
                    <td className="text-right whitespace-nowrap">
                      <div className="flex justify-end gap-1.5">
                        {user.status === 'ACTIVE' ? (
                          <button
                            className="btn-outline text-[12px] py-1 px-2 text-red-600"
                            onClick={() => void flipUserRow(user, 'DISABLED')}
                          >
                            停用
                          </button>
                        ) : (
                          <button className="btn-outline text-[12px] py-1 px-2" onClick={() => void flipUserRow(user, 'ACTIVE')}>
                            恢复
                          </button>
                        )}
                        <button
                          className="btn-outline text-[12px] py-1 px-2"
                          onClick={() => {
                            setResetTarget(user);
                          }}
                        >
                          重置密码
                        </button>
                        <button
                          className="btn-outline text-[12px] py-1 px-2 text-red-600"
                          onClick={() => {
                            setUserDeleteTarget(user);
                            setUserDeleteConfirm('');
                          }}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {!usersBusy && users.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="text-center text-slate-400 py-8">
                      无匹配账号
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {view === 'tenants' ? (
        <div className="rg-table-wrap" role="region" aria-label="租户清单">
          <table className="rg-table">
            <thead>
              <tr>
                <th>租户</th>
                <th>状态</th>
                <th className="num">成员</th>
                <th className="num">企业</th>
                <th className="num">余额</th>
                <th className="num">累计消耗</th>
                <th>最后活跃</th>
                <th>注册时间</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>
                    <button className="buyer-link font-semibold text-left" onClick={() => void openDetail(row.id)}>
                      {row.name}
                    </button>
                    <div className="text-[11.5px] text-slate-400 num">{row.slug}</div>
                  </td>
                  <td>
                    <StatusTag status={row.status} />
                    {row.statusNote ? (
                      <div className="text-[11px] text-slate-400 mt-0.5 max-w-[160px] truncate" title={row.statusNote}>
                        {row.statusNote}
                      </div>
                    ) : null}
                  </td>
                  <td className="num">{row.userCount}</td>
                  <td className="num">{row.companyCount}</td>
                  <td className="num">{cents(row.balanceCents)}</td>
                  <td className="num">{cents(row.spentCents)}</td>
                  <td className="num text-[12px]">{time(row.lastActiveAt)}</td>
                  <td className="num text-[12px]">{time(row.createdAt)}</td>
                  <td className="text-right whitespace-nowrap">
                    <div className="flex justify-end gap-1.5">
                      <button className="btn-outline text-[12px] py-1 px-2.5" onClick={() => void openDetail(row.id)}>
                        详情
                      </button>
                      {row.status === 'ACTIVE' ? (
                        <button className="btn-outline text-[12px] py-1 px-2.5 text-red-600" onClick={() => flipTenant(row, 'DISABLED')}>
                          停用
                        </button>
                      ) : (
                        <button className="btn-primary text-[12px] py-1 px-2.5" onClick={() => flipTenant(row, 'ACTIVE')}>
                          恢复
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <Drawer
        open={Boolean(detail) || detailBusy}
        onClose={() => setDetail(null)}
        width={760}
        title={detail ? detail.tenant.name + ' · 租户详情' : '载入中…'}
      >
        {detail ? (
          <div className="space-y-5">
            <section className="panel p-4">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2">
                  <StatusTag status={detail.tenant.status} />
                  <span className="text-[12px] text-slate-500">
                    余额 <b className="num">{cents(detail.tenant.balanceCents)}</b> · 累计消耗{' '}
                    <b className="num">{cents(detail.tenant.spentCents)}</b>
                  </span>
                </div>
                {detail.tenant.status === 'ACTIVE' ? (
                  <button
                    className="btn-outline text-[12px] py-1 px-2.5 text-red-600"
                    onClick={() => flipTenant(detail.tenant, 'DISABLED')}
                  >
                    停用租户
                  </button>
                ) : (
                  <button className="btn-primary text-[12px] py-1 px-2.5" onClick={() => flipTenant(detail.tenant, 'ACTIVE')}>
                    恢复租户
                  </button>
                )}
              </div>
              {detail.tenant.statusNote ? <p className="text-[12px] text-slate-500 mt-2">状态备注：{detail.tenant.statusNote}</p> : null}
            </section>

            <section>
              <h3 className="font-bold mb-2">成员（{detail.members.length}）</h3>
              <div className="rg-table-wrap">
                <table className="rg-table">
                  <thead>
                    <tr>
                      <th>成员</th>
                      <th>角色</th>
                      <th>状态</th>
                      <th>最后登录</th>
                      <th className="text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.members.map((member) => (
                      <tr key={member.id}>
                        <td className="max-w-[200px]">
                          <div className="font-semibold">{member.displayName}</div>
                          <div className="text-[11.5px] text-slate-400 break-all">{member.email}</div>
                        </td>
                        <td>{ROLE_ZH[member.role] ?? member.role}</td>
                        <td>
                          <StatusTag status={member.status} />
                        </td>
                        <td className="num text-[12px]">{time(member.lastLoginAt)}</td>
                        <td className="text-right">
                          {member.status === 'ACTIVE' ? (
                            <button
                              className="btn-outline text-[12px] py-0.5 px-2 text-red-600"
                              onClick={() => void flipUser(member, 'DISABLED')}
                            >
                              停用
                            </button>
                          ) : (
                            <button className="btn-outline text-[12px] py-0.5 px-2" onClick={() => void flipUser(member, 'ACTIVE')}>
                              恢复
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section>
              <h3 className="font-bold mb-2">企业（{detail.companies.length}）</h3>
              {detail.companies.length ? (
                <ul className="space-y-1.5">
                  {detail.companies.map((company) => (
                    <li key={company.id} className="panel px-3 py-2 flex justify-between items-center gap-3">
                      <span className="font-semibold text-[13px] min-w-0 truncate">{company.name}</span>
                      <span className="text-[12px] text-slate-500 num shrink-0">
                        客户 {company.customerCount} · 注册 {time(company.createdAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[12.5px] text-slate-400">尚未建立企业</p>
              )}
            </section>

            <section>
              <h3 className="font-bold mb-2">AI 用量按能力分布</h3>
              {detail.usageByCapability.length ? (
                <div className="rg-table-wrap">
                  <table className="rg-table">
                    <thead>
                      <tr>
                        <th>能力</th>
                        <th className="num">tokens</th>
                        <th className="num">成本</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.usageByCapability.map((row) => (
                        <tr key={row.capability}>
                          <td>{row.capability}</td>
                          <td className="num">{row.totalTokens.toLocaleString()}</td>
                          <td className="num">{cents(row.costCents)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-[12.5px] text-slate-400">尚无计量消耗</p>
              )}
            </section>

            <section className="mt-2 rounded-md border border-red-200 bg-red-50/60 px-3 py-2.5">
              <h3 className="font-bold text-[13px] text-red-700 mb-1">危险操作</h3>
              {detail.tenant.status === 'DISABLED' ? (
                <div className="flex items-center justify-between gap-3">
                  <p className="text-[12px] text-slate-600 leading-relaxed">
                    永久删除该租户全部数据（成员/企业/邮件/客户/计量），不可恢复。删除事实与快照留存于操作员审计流。
                  </p>
                  <button
                    className="shrink-0 text-[12px] py-1 px-2.5 rounded border border-red-300 text-red-700 bg-white hover:bg-red-100"
                    onClick={() => {
                      setDeleteTarget(detail);
                      setDeleteConfirm('');
                    }}
                  >
                    永久删除租户
                  </button>
                </div>
              ) : (
                <p className="text-[12px] text-slate-500">删除仅对已停用租户开放——停用是删除的观察期，期间可反悔恢复。</p>
              )}
            </section>
          </div>
        ) : null}
      </Drawer>

      <Modal
        open={Boolean(deleteTarget)}
        title={deleteTarget ? '永久删除 ' + deleteTarget.tenant.name : ''}
        onCancel={() => {
          if (!deleteBusy) {
            setDeleteTarget(null);
            setDeleteConfirm('');
          }
        }}
        onOk={() => void deleteTenant()}
        okText="永久删除"
        okButtonProps={{
          danger: true,
          disabled: !deleteTarget || deleteConfirm.trim() !== deleteTarget.tenant.name || deleteBusy,
          loading: deleteBusy,
        }}
        cancelText="取消"
        cancelButtonProps={{ disabled: deleteBusy }}
      >
        <div className="space-y-2.5 pt-1">
          <p className="text-[13px] text-slate-600 leading-relaxed">
            此操作<b className="text-red-600">不可恢复</b>
            ：成员账号、企业、邮件往来、客户档案、报价单证、计量与余额记录全部销毁。在飞任务中断。
          </p>
          <p className="text-[13px] text-slate-600">
            输入租户全名 <b className="select-all">{deleteTarget?.tenant.name}</b> 确认：
          </p>
          <Input
            value={deleteConfirm}
            onChange={(e) => setDeleteConfirm(e.target.value)}
            placeholder={deleteTarget?.tenant.name}
            disabled={deleteBusy}
          />
        </div>
      </Modal>

      <ProvisionModal
        open={provisionOpen}
        onClose={() => setProvisionOpen(false)}
        onDone={() => {
          setProvisionOpen(false);
          void load();
          void loadUsers(userSearch);
        }}
      />

      {resetTarget ? <ResetPasswordModal user={resetTarget} onClose={() => setResetTarget(null)} /> : null}

      <Modal
        open={Boolean(userDeleteTarget)}
        title={userDeleteTarget ? '删除账号 ' + userDeleteTarget.email : ''}
        onCancel={() => {
          setUserDeleteTarget(null);
          setUserDeleteConfirm('');
        }}
        onOk={() => void deleteUser()}
        okText="永久删除"
        okButtonProps={{
          danger: true,
          disabled: !userDeleteTarget || userDeleteConfirm.trim().toLowerCase() !== userDeleteTarget.email.toLowerCase(),
        }}
        cancelText="取消"
      >
        <div className="space-y-2.5 pt-1">
          <p className="text-[13px] text-slate-600 leading-relaxed">
            删除后该账号立即无法登录，<b className="text-red-600">不可恢复</b>
            。其历史业务痕迹（审计/消息）保留于所属租户。若该账号是租户唯一在用负责人，服务端将拒绝——请改用租户级停用或删除。
          </p>
          <p className="text-[13px] text-slate-600">
            输入账号邮箱 <b className="select-all">{userDeleteTarget?.email}</b> 确认：
          </p>
          <Input value={userDeleteConfirm} onChange={(e) => setUserDeleteConfirm(e.target.value)} placeholder={userDeleteTarget?.email} />
        </div>
      </Modal>
    </div>
  );
}

function ProvisionModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { message } = App.useApp();
  const [tenantName, setTenantName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setTenantName('');
      setDisplayName('');
      setEmail('');
      setPassword('');
    }
  }, [open]);

  const submit = async () => {
    if (!tenantName.trim() || !displayName.trim() || !email.trim() || !password) {
      message.error('请填全四项');
      return;
    }
    setBusy(true);
    try {
      await apiRequest('/platform/tenants', {
        method: 'POST',
        body: { tenantName: tenantName.trim(), displayName: displayName.trim(), email: email.trim(), password },
      });
      message.success('开户成功：租户已建立，负责人账号可立即登录，种子额度已入账');
      onDone();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '开户失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      title="新增开户（租户 + 负责人账号）"
      onCancel={() => !busy && onClose()}
      onOk={() => void submit()}
      okText="创建账号"
      okButtonProps={{ loading: busy }}
      cancelText="取消"
    >
      <div className="space-y-2.5 pt-1">
        <p className="text-[12.5px] text-slate-500 leading-relaxed">
          与自助注册同链：自动建立企业工作区并入种子额度，不受公开注册开关影响。创建后请将初始密码安全传达给客户。
        </p>
        <label className="block text-[12.5px] font-semibold">
          租户/企业名
          <Input
            className="mt-1"
            value={tenantName}
            onChange={(e) => setTenantName(e.target.value)}
            placeholder="例如：苏州某某机械有限公司"
          />
        </label>
        <label className="block text-[12.5px] font-semibold">
          负责人姓名
          <Input className="mt-1" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="例如：王工" />
        </label>
        <label className="block text-[12.5px] font-semibold">
          登录邮箱
          <Input className="mt-1" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="owner@example.com" />
        </label>
        <label className="block text-[12.5px] font-semibold">
          初始密码（至少 10 位）
          <Input.Password className="mt-1" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="创建后可随时重置" />
        </label>
      </div>
    </Modal>
  );
}

function ResetPasswordModal({ user, onClose }: { user: UserRow; onClose: () => void }) {
  const { message } = App.useApp();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (password.length < 10) {
      message.error('密码至少 10 位');
      return;
    }
    setBusy(true);
    try {
      await apiRequest('/platform/users/' + user.id + '/password', { method: 'POST', body: { password } });
      message.success('密码已重置，新密码即时生效');
      onClose();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '重置失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title={'重置密码 · ' + user.email}
      onCancel={() => !busy && onClose()}
      onOk={() => void submit()}
      okText="确认重置"
      okButtonProps={{ loading: busy, disabled: password.length < 10 }}
      cancelText="取消"
    >
      <div className="space-y-2.5 pt-1">
        <p className="text-[12.5px] text-slate-500 leading-relaxed">
          重置即时生效，审计只记录操作事实（密码与散列均不落痕）。注意：已签发的会话令牌在到期前仍有效——若需立即逐出，请先停用该账号。
        </p>
        <Input.Password value={password} onChange={(e) => setPassword(e.target.value)} placeholder="新密码（至少 10 位）" autoFocus />
      </div>
    </Modal>
  );
}
