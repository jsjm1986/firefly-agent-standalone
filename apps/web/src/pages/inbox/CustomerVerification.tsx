import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../../api/client';
import { updateCustomer } from '../../api/inbox';
import { refreshBusinessGuide } from '../../utils/business-guide-events';

type Verification = {
  tasks: Array<{ id: string; title: string; type: string; status: string }>;
  unverifiedChannels?: Array<{ id: string; type: string; address: string; displayName: string; sourceUrl: string | null }>;
  hasConfirmedChannel: boolean;
  pendingTasks: number;
  canReview: boolean;
  canWrite: boolean;
};

const channelTypeLabels: Record<string, string> = {
  EMAIL: '邮箱',
  WHATSAPP: 'WhatsApp',
  LINKEDIN: 'LinkedIn',
  FACEBOOK: 'Facebook',
};

const taskButtonLabels: Record<string, string> = {
  COMPANY_REVIEW: '企业信息我已核对',
  CONTACT_ENRICH: '联系人我已核对',
  CHANNEL_VERIFY: '渠道入口我已核对',
};

const taskHints: Record<string, string> = {
  COMPANY_REVIEW: '核对公司全名、官网和它经营的业务。',
  CONTACT_ENRICH: '核对已有联系人或公开的采购联系入口。',
  CHANNEL_VERIFY:
    '确认下方找到的联系方式归属，或登记一个确定属于该客户的渠道。手里没有可靠地址时，可让外贸大脑「深研这家客户，找采购联系入口」。',
};

export function CustomerVerification({
  customerId,
  revision,
  onRegisterChannel,
  onReady,
  onChannelsChanged,
  onStateChange,
}: {
  customerId: string;
  revision: number;
  onRegisterChannel: () => void;
  onReady: () => void;
  onChannelsChanged?: () => void;
  onStateChange?: (summary: { pendingTasks: number; pendingTitles: string[]; hasConfirmedChannel: boolean }) => void;
}) {
  const [data, setData] = useState<Verification>();
  // 仅在用户动作链(核对/确认渠道)之后允许自动收口——页面静默加载不触发写操作。
  const actedRef = useRef(false);
  const autoReadyRef = useRef(false);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void apiRequest<Verification>(`/customers/${encodeURIComponent(customerId)}/verification`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setData(result);
          setError('');
          onStateChange?.({
            pendingTasks: result.pendingTasks,
            pendingTitles: result.tasks.filter((task) => !['DONE', 'CANCELLED'].includes(task.status)).map((task) => task.title),
            hasConfirmedChannel: result.hasConfirmedChannel,
          });
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '暂时无法读取核验事项');
      });
    return () => controller.abort();
  }, [customerId, revision, refresh]); // eslint-disable-line react-hooks/exhaustive-deps -- onStateChange 由父级稳定传入,加入依赖会反复重取

  const complete = async (taskId: string) => {
    if (busy) return;
    actedRef.current = true;
    setBusy(taskId);
    try {
      await apiRequest('/ui-actions', { method: 'POST', body: { action: 'complete-task', payload: { taskId } } });
      setData((previous) =>
        previous
          ? {
              ...previous,
              pendingTasks: Math.max(0, previous.pendingTasks - 1),
              tasks: previous.tasks.map((task) => (task.id === taskId ? { ...task, status: 'DONE' } : task)),
            }
          : previous,
      );
      setError('');
      setRefresh((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法完成核验，请重试');
    } finally {
      setBusy('');
    }
  };

  const confirmChannel = async (channel: { type: string; address: string }) => {
    if (busy) return;
    actedRef.current = true;
    setBusy(`channel:${channel.address}`);
    try {
      // 同址同型登记在服务端幂等：已有未验证行原位升格为人工确认，不产生重复渠道。
      await apiRequest('/ui-actions', {
        method: 'POST',
        body: { action: 'register-channel', payload: { customerId, type: channel.type, value: channel.address, confirmOwnership: true } },
      });
      setError('');
      setRefresh((value) => value + 1);
      // 渠道归属确认改变的是客户级事实（可发信邮箱集合）——通知页级刷新，
      // 否则拟稿区等下游仍持过期快照，出现「刚确认完却说无已确认邮箱」。
      onChannelsChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法确认渠道，请重试');
    } finally {
      setBusy('');
    }
  };

  // 自动收口:用户在链(刚点过核对/确认)且核验条件齐备时,直接放行,省掉满屏找终裁键的一步。
  useEffect(() => {
    if (!actedRef.current || autoReadyRef.current || busy) return;
    if (!data || !data.canWrite || !data.hasConfirmedChannel || data.pendingTasks > 0) return;
    autoReadyRef.current = true;
    void markReady();
  });

  const markReady = async () => {
    if (busy || !data?.hasConfirmedChannel || data.pendingTasks) return;
    setBusy(customerId);
    try {
      await updateCustomer(customerId, { status: 'READY_FOR_OUTREACH' });
      refreshBusinessGuide();
      onReady();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法更新客户，请重试');
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="inbox-ops-card inbox-verification">
      <h3>联系前先核对这几项</h3>
      {!data && !error ? <p role="status">正在读取核验事项…</p> : null}
      {data && !data.tasks.length && !data.hasConfirmedChannel ? (
        <p className="inbox-verification-empty">
          系统尚未列出具体核对事项。请先确认下方渠道归属（或手动登记一个确定属于该客户的联系渠道），核对无误后即可放行联系。找不到可靠联系方式时，可让外贸大脑深研这家客户。
        </p>
      ) : null}
      {data?.tasks.length ? (
        <ul className="inbox-verification-tasks">
          {data.tasks.map((task) => {
            const done = ['DONE', 'CANCELLED'].includes(task.status);
            return (
              <li key={task.id}>
                <strong>{task.title}</strong>
                {done ? (
                  <p>{task.status === 'DONE' ? '已核对' : '已取消'}</p>
                ) : (
                  <>
                    {taskHints[task.type] ? <p>{taskHints[task.type]}</p> : null}
                    {data.canReview ? (
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm"
                        aria-label={`已核对 ${task.title}`}
                        disabled={Boolean(busy) || (task.type === 'CHANNEL_VERIFY' && !data.hasConfirmedChannel)}
                        onClick={() => void complete(task.id)}
                      >
                        {busy === task.id ? '保存中…' : (taskButtonLabels[task.type] ?? '我已核对')}
                      </button>
                    ) : null}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {data ? (
        <div className="inbox-verification-channel">
          <p>{data.hasConfirmedChannel ? '已登记可用的联系渠道。' : '还缺一个已确认的联系渠道。'}</p>
          {!data.hasConfirmedChannel && data.unverifiedChannels?.length ? (
            <ul className="inbox-verification-candidates">
              {data.unverifiedChannels.map((channel) => (
                <li key={channel.id}>
                  <span>
                    <strong>{channel.address}</strong>
                    {` · ${channelTypeLabels[channel.type] ?? channel.type}`}
                    {channel.sourceUrl ? ' · 出自客户官网' : ''}
                  </span>
                  {data.canWrite ? (
                    <button
                      type="button"
                      className="rg-btn rg-btn-sm"
                      aria-label={`确认归属 ${channel.address}`}
                      disabled={Boolean(busy)}
                      onClick={() => void confirmChannel(channel)}
                    >
                      {busy === `channel:${channel.address}` ? '保存中…' : '确认归属'}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {!data.hasConfirmedChannel && data.canWrite ? (
            <>
              <button type="button" className="rg-btn rg-btn-sm" onClick={onRegisterChannel}>
                登记客户渠道
              </button>
              {!data.unverifiedChannels?.length ? (
                <p className="inbox-verification-empty">
                  系统暂未找到该客户的联系入口。可自行核实后登记，或让外贸大脑「深研这家客户，找采购联系入口」。
                </p>
              ) : null}
            </>
          ) : null}
          {data.canWrite ? (
            <button
              type="button"
              className="rg-btn rg-btn-primary rg-btn-sm"
              disabled={Boolean(busy) || !data.hasConfirmedChannel || data.pendingTasks > 0}
              onClick={() => void markReady()}
            >
              {busy === customerId ? '保存中…' : '核验完成，可以准备联系'}
            </button>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => setRefresh((value) => value + 1)}>
            重新读取核验事项
          </button>
        </div>
      ) : null}
    </section>
  );
}
