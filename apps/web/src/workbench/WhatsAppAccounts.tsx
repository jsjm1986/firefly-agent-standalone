import { App, Modal, Input } from 'antd';
import { useEffect, useState } from 'react';
import { renderWhatsAppTemplateBody, whatsAppTemplateParamViolation } from '@firefly/shared';
import { apiRequest } from '../api/client';
import { useWorkspace } from '../WorkspaceScope';
import { useBench } from './state';
type Account = { name?: string; pageUrl?: string; accountId?: string; resourceId?: string; prepared: boolean };
type CloudHealth = { state: string | null; lastError: string | null; lastSuccessAt: string | null; checkedAt: string | null } | null;
type Cloud = {
  accounts: { name: string; phoneNumberId: string; displayPhone: string; health?: CloudHealth }[];
  pending: { from: string; phoneNumberId: string; key: string; at: string }[];
};
export function WhatsAppAccounts({
  compact = false,
  selected = '',
  onFilter,
  onChanged,
}: {
  compact?: boolean;
  selected?: string;
  onFilter?: (v: string) => void;
  onChanged?: () => void;
}) {
  const [cloud, configure] = useState<Cloud>({ accounts: [], pending: [] });
  const { id } = useBench();
  const { role } = useWorkspace();
  const { message } = App.useApp();
  const [manual, set] = useState<Account[]>([]);
  const [name, rename] = useState('');
  const [phone, number] = useState('');
  const [show, edit] = useState(false);
  const [busy, working] = useState(false);
  const [version, reload] = useState(0);
  const [error, report] = useState('');
  const path = '/companies/' + id + '/whatsapp-accounts';
  const official = '/companies/' + id + '/whatsapp-cloud';
  const accounts = manual.filter((a) => !cloud.accounts.some((c) => a.pageUrl?.replace(/\D/g, '') === c.displayPhone.slice(1)));
  const total = accounts.length + cloud.accounts.length;
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const { signal } = controller;
    report('');
    set([]);
    configure({ accounts: [], pending: [] });
    void Promise.all([apiRequest<{ items: Account[] }>(path, { signal }), apiRequest<Cloud>(official, { signal })])
      .then(([v, c]) => {
        if (!signal.aborted) {
          set(v.items);
          configure(c);
        }
      })
      .catch((e) => {
        if (!signal.aborted) report(e.message);
      });
    return () => controller.abort();
  }, [path, official, id, version]);
  async function save() {
    working(true);
    try {
      await apiRequest(path, { method: 'PUT', body: { phone: phone.replace(/[ ()-]/g, ''), name } });
      reload((n) => n + 1);
      edit(false);
      rename('');
      number('');
      message.success('已登记 WhatsApp 业务号，尚未授权自动发送');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      working(false);
    }
  }
  const configured = (
    <>
      {cloud.accounts.map((c) => {
        const health = c.health;
        const badge = !health?.state ? (
          <span className="tag">未探测</span>
        ) : health.state === 'OK' ? (
          <span className="tag tag-green">通道正常</span>
        ) : health.state === 'AUTH_ERROR' ? (
          <span className="tag tag-red" title={health.lastError ?? ''}>
            授权失效
          </span>
        ) : (
          <span className="tag tag-amber" title={health.lastError ?? ''}>
            探测不可达
          </span>
        );
        return (
          <div className="flex flex-wrap gap-2 justify-between items-center" key={c.phoneNumberId}>
            <strong>{c.name}</strong>
            {c.displayPhone}
            <span className="tag tag-green">Cloud API 已配置</span>
            {badge}
            {health?.lastSuccessAt ? (
              <small className="text-tertiary">最近连通 {new Date(health.lastSuccessAt).toLocaleString()}</small>
            ) : null}
            {['ADMIN', 'OWNER', 'OPERATOR'].includes(role) ? (
              <button
                className="btn-outline"
                disabled={busy}
                onClick={async () => {
                  working(true);
                  try {
                    const res = await apiRequest<{ results: Record<string, string> }>(official + '/probe', { method: 'POST', body: {} });
                    const state = res.results[c.phoneNumberId];
                    reload((n) => n + 1);
                    if (state === 'OK') message.success('通道正常');
                    else if (state === 'AUTH_ERROR') message.error('授权失效——请更新访问令牌并重启服务');
                    else message.warning('官方接口暂不可达，请稍后重试');
                  } catch (e) {
                    message.error((e as Error).message);
                  } finally {
                    working(false);
                  }
                }}
              >
                测试连接
              </button>
            ) : null}
            {['ADMIN', 'OWNER', 'OPERATOR'].includes(role) ? (
              <button
                className="btn-outline"
                disabled={busy}
                onClick={async () => {
                  working(true);
                  try {
                    const res = await apiRequest<{ results: Record<string, { synced: number; error?: string }> }>(
                      official + '/templates/sync',
                      {
                        method: 'POST',
                        body: {},
                      },
                    );
                    const r = res.results[c.phoneNumberId];
                    reload((n) => n + 1);
                    if (r?.error) message.error('同步失败：' + r.error);
                    else message.success('已同步 ' + (r?.synced ?? 0) + ' 个模板（仅已审批可发送）');
                  } catch (e) {
                    message.error((e as Error).message);
                  } finally {
                    working(false);
                  }
                }}
              >
                同步模板
              </button>
            ) : null}
          </div>
        );
      })}
      {cloud.pending.length > 0 && (
        <details>
          <summary className="cursor-pointer">待匹配来信 ({cloud.pending.length})</summary>
          <p>在客户池核实号码归属并登记到唯一客户，再重新匹配。不会自动发送。</p>
          {cloud.pending.map((m) => (
            <div key={m.key} className="flex flex-wrap gap-2 items-center">
              +{m.from} → {cloud.accounts.find((a) => a.phoneNumberId === m.phoneNumberId)?.displayPhone || m.phoneNumberId} ·{' '}
              {new Date(m.at).toLocaleString()}
              <button
                className="btn-outline"
                disabled={busy || !['ADMIN', 'OWNER', 'OPERATOR'].includes(role)}
                onClick={async () => {
                  working(true);
                  try {
                    await apiRequest(official + '/reconcile', { method: 'POST', body: { key: m.key } });
                    reload((n) => n + 1);
                    onChanged?.();
                    message.success('已归入客户会话');
                  } catch (e) {
                    message.error((e as Error).message);
                  } finally {
                    working(false);
                  }
                }}
              >
                重新匹配
              </button>
            </div>
          ))}
        </details>
      )}
    </>
  );
  const hint =
    error ||
    (cloud.accounts.length ? '官方号仅在核实客户并确认回复后发出。登记号请使用站外沟通。' : '仅登记，未授权收发。可复制草稿到站外沟通。');
  const add = (
    <button className="btn-outline" disabled={!['ADMIN', 'OWNER'].includes(role)} onClick={() => edit(true)}>
      + 登记业务号
    </button>
  );
  return (
    <section className={compact ? 'wb-ui flex gap-2 items-center' : 'wb-ui lg:col-span-5 panel overflow-auto'}>
      {compact ? (
        <details>
          <summary className="cursor-pointer text-green-700">WhatsApp ({total})</summary>
          <div className="absolute z-20 panel p-3 space-y-3" style={{ maxHeight: '55vh', maxWidth: 'min(90vw,400px)', overflow: 'auto' }}>
            {configured}
            {cloud.accounts.length > 0 && onFilter && (
              <label>
                近期会话业务号
                <select
                  aria-label="按近期 WhatsApp 业务号筛选"
                  className="btn-outline"
                  value={selected}
                  onChange={(e) => onFilter(e.target.value)}
                >
                  <option value="">全部业务号</option>
                  {cloud.accounts.map((c) => (
                    <option key={c.phoneNumberId} value={c.phoneNumberId}>
                      {c.name} {c.displayPhone}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {accounts.map((a, i) => (
              <p key={i}>
                {a.name} {a.pageUrl || a.accountId}
              </p>
            ))}
            {hint} {add}
          </div>
        </details>
      ) : (
        <>
          <div className="px-5 py-3.5 border-b flex justify-between items-center">
            <h2 className="text-[14.5px] font-bold">WhatsApp 业务号 ({total})</h2>
            {add}
          </div>
          <div className="p-4 space-y-3">
            {configured}
            {accounts.map((a, i) => (
              <div key={i} className="flex flex-wrap gap-2 justify-between">
                <strong>{a.name || 'WhatsApp Business'}</strong>
                {a.pageUrl || a.accountId || a.resourceId}
                <span className="tag tag-gray">仅登记</span>
              </div>
            ))}
            <p className="wb-muted">{hint}</p>
          </div>
        </>
      )}
      <Modal
        open={show}
        title="登记 WhatsApp Business 业务号"
        onCancel={() => edit(false)}
        onOk={save}
        confirmLoading={busy}
        okText="登记"
        cancelText="取消"
      >
        <p>重复登记同一号码会更新名称。</p>
        <label>
          账号名称
          <Input value={name} onChange={(e) => rename(e.target.value)} />
        </label>
        <label>
          含国家码的号码
          <Input type="tel" value={phone} onChange={(e) => number(e.target.value)} />
        </label>
      </Modal>
    </section>
  );
}
type Session = {
  available: boolean;
  latestId?: string;
  to?: string;
  phoneNumberId?: string;
  displayPhone?: string;
  expiresAt?: number;
  direction?: string;
  receipt?: string;
  body?: string;
};
export function CloudReply({ customerId, eligible }: { customerId: string; eligible: boolean }) {
  const { id, refresh } = useBench();
  const { modal, message } = App.useApp();
  const [s, show] = useState<Session>();
  const [text, edit] = useState('');
  const [tick, bump] = useState(0);
  const [error, report] = useState('');
  const path = '/companies/' + id + '/whatsapp-cloud/' + customerId;
  useEffect(() => {
    const c = new AbortController();
    void apiRequest<Session>(path, { signal: c.signal })
      .then((res) => {
        if (!c.signal.aborted) {
          show(res);
          report('');
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          report(e.message);
          show(undefined);
        }
      });
    return () => c.abort();
  }, [path, tick]);
  if (error)
    return (
      <p role="alert">
        {error}{' '}
        <button className="btn-outline" onClick={() => bump((n) => n + 1)}>
          重试
        </button>
      </p>
    );
  const receipt: Record<string, string> = { sent: '已发出', read: '已读', delivered: '已送达', failed: '发送失败，请检查官方通道' };
  // 无会话历史（冷启动）时自由回复区不存在，但模板触达正是冷启动的合规路径——不提前返回。
  if (!s?.latestId)
    return eligible ? (
      <section className="space-y-2 border-y py-3">
        <strong>官方业务号</strong>
        <p className="wb-muted">尚无官方通道往来——首次触达须走已审批模板（Meta 合规要求）。</p>
        <TemplateSend
          customerId={customerId}
          onSent={() => {
            refresh();
            bump((n) => n + 1);
          }}
        />
      </section>
    ) : null;
  const canReply = eligible && s.available && s.to && s.expiresAt && s.expiresAt > Date.now();
  return (
    <section className="space-y-2 border-y py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>官方业务号 {s.displayPhone}</strong>
        <button className="btn-outline" onClick={() => bump((n) => n + 1)}>
          刷新回执
        </button>
      </div>
      <p>
        {s.direction === 'INBOUND' ? '最近来信' : receipt[s.receipt || ''] || '已提交，等待回执'} · {s.body}
      </p>
      {canReply ? (
        <>
          <label>
            回复 +{s.to} · 窗口截至 {new Date(s.expiresAt!).toLocaleString()}
            <Input.TextArea value={text} maxLength={4096} onChange={(e) => edit(e.target.value)} rows={3} />
          </label>
          <button
            className="btn-wa"
            disabled={!text.trim()}
            onClick={() =>
              modal.confirm({
                title: '确认通过 WhatsApp 官方业务号发送？',
                content: (
                  <>
                    <p>
                      {s.displayPhone} → +{s.to}
                    </p>
                    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text.trim()}</p>
                  </>
                ),
                okText: '确认发送',
                cancelText: '取消',
                onOk: async () => {
                  try {
                    await apiRequest(path + '/reply', {
                      method: 'POST',
                      body: { latestId: s.latestId, phoneNumberId: s.phoneNumberId, to: s.to, text: text.trim(), confirmed: true },
                    });
                    edit('');
                    message.success('已提交，请核对回执');
                    refresh();
                  } catch (e) {
                    message.error((e as Error).message);
                  } finally {
                    bump((n) => n + 1);
                  }
                },
              })
            }
          >
            核对并回复
          </button>
        </>
      ) : (
        <>
          {s.direction === 'INBOUND' && (
            <p>
              {s.expiresAt && s.expiresAt <= Date.now()
                ? '已超过 24 小时回复窗口——可走已审批模板合规触达。'
                : '请先核实客户、联系方式和联系权限。'}
            </p>
          )}
          {eligible ? (
            <TemplateSend
              customerId={customerId}
              onSent={() => {
                refresh();
                bump((n) => n + 1);
              }}
            />
          ) : null}
        </>
      )}
    </section>
  );
}

type Template = { name: string; language: string; category: string; bodyText: string; bodyParamCount: number; phoneNumberId: string };

/** BE-07 模板发送：合规主动触达唯一官方路径。逐条人工确认、变量绑定、发送落会话。 */
function TemplateSend({ customerId, onSent }: { customerId: string; onSent: () => void }) {
  const { id } = useBench();
  const { modal, message } = App.useApp();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [selected, setSelected] = useState('');
  const [params, setParams] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const base = '/companies/' + id + '/whatsapp-cloud';
  useEffect(() => {
    const c = new AbortController();
    void apiRequest<{ templates: Template[] }>(base + '/templates', { signal: c.signal })
      .then((res) => {
        if (!c.signal.aborted) setTemplates(res.templates);
      })
      .catch(() => undefined);
    return () => c.abort();
  }, [base]);
  if (templates.length === 0)
    return <p className="wb-muted">无可用已审批模板——请先在 Meta 商务管理平台创建并审批模板，然后到业务号区「同步模板」。</p>;
  const templateKeyOf = (t: Template) => t.phoneNumberId + '/' + t.name + '/' + t.language;
  const current = templates.find((t) => templateKeyOf(t) === selected);
  // 与后端 canonical 渲染器严格同源：单遍替换——变量值含 {{n}} 字面文本不被二次替换，
  // 预览所见即实发所得（旧逐段 split/join 递归替换腐蚀下预览与实发可不一致）。
  const rendered = current ? renderWhatsAppTemplateBody(current.bodyText, params) : '';
  return (
    <div className="wa-template-send space-y-2 border-t pt-2">
      <strong>模板触达</strong>
      <label>
        已审批模板
        <select
          className="input"
          value={selected}
          onChange={(e) => {
            setSelected(e.target.value);
            const t = templates.find((x) => templateKeyOf(x) === e.target.value);
            setParams(Array.from({ length: t?.bodyParamCount ?? 0 }, () => ''));
          }}
        >
          <option value="">选择模板…</option>
          {templates.map((t) => (
            <option key={templateKeyOf(t)} value={templateKeyOf(t)}>
              {t.name}（{t.language} · {t.category}）
            </option>
          ))}
        </select>
      </label>
      {current ? (
        <>
          <p className="wb-muted" style={{ whiteSpace: 'pre-wrap' }}>
            {current.bodyText}
          </p>
          {params.map((value, index) => {
            const violation = value ? whatsAppTemplateParamViolation(value) : null;
            return (
              <label key={index}>
                变量 {'{{' + (index + 1) + '}}'}
                <Input
                  value={value}
                  maxLength={1000}
                  status={violation ? 'error' : undefined}
                  onChange={(e) => setParams((prev) => prev.map((v, i) => (i === index ? e.target.value : v)))}
                />
                {violation ? <small style={{ color: '#b7392f' }}>{violation}</small> : null}
              </label>
            );
          })}
          {params.every((v) => v.trim()) || params.length === 0 ? (
            <p style={{ whiteSpace: 'pre-wrap' }}>
              <small>发送预览：</small>
              <br />
              {rendered}
            </p>
          ) : null}
          <button
            className="btn-wa"
            disabled={busy || params.some((v) => !v.trim() || whatsAppTemplateParamViolation(v))}
            onClick={() =>
              modal.confirm({
                title: '确认发送模板消息？',
                content: (
                  <>
                    <p>模板 {current.name} → 客户唯一已确认 WhatsApp 号码</p>
                    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{rendered}</p>
                    <p>
                      <small>模板消息经 Meta 按条计费（记入贵司 Meta 账户）；相同内容重复发送会被系统拦截。</small>
                    </p>
                  </>
                ),
                okText: '确认发送',
                cancelText: '取消',
                onOk: async () => {
                  setBusy(true);
                  try {
                    await apiRequest(base + '/' + customerId + '/send-template', {
                      method: 'POST',
                      body: {
                        phoneNumberId: current.phoneNumberId,
                        templateName: current.name,
                        language: current.language,
                        bodyParams: params,
                        confirmed: true,
                      },
                    });
                    message.success('模板已提交，请核对回执');
                    setSelected('');
                    setParams([]);
                    onSent();
                  } catch (e) {
                    message.error((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                },
              })
            }
          >
            核对并发送模板
          </button>
        </>
      ) : null}
    </div>
  );
}
