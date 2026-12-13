import { useEffect, useState } from 'react';
import { apiRequest } from '../../api/client';
import { updateCustomer } from '../../api/inbox';
import { refreshBusinessGuide } from '../../utils/business-guide-events';

type Verification = {
  tasks: Array<{ id: string; title: string; type: string; status: string }>;
  hasConfirmedChannel: boolean;
  pendingTasks: number;
  canReview: boolean;
  canWrite: boolean;
};

const taskHints: Record<string, string> = {
  COMPANY_REVIEW: '核对公司全名、官网和它经营的业务。',
  CONTACT_ENRICH: '核对已有联系人或公开的采购联系入口。',
  CHANNEL_VERIFY: '登记一个确定属于该客户的联系渠道，再标记本项完成。',
};

export function CustomerVerification({
  customerId,
  revision,
  onRegisterChannel,
  onReady,
}: {
  customerId: string;
  revision: number;
  onRegisterChannel: () => void;
  onReady: () => void;
}) {
  const [data, setData] = useState<Verification>();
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
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '暂时无法读取核验事项');
      });
    return () => controller.abort();
  }, [customerId, revision, refresh]);

  const complete = async (taskId: string) => {
    if (busy) return;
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
                        {busy === task.id ? '保存中…' : '我已核对'}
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
          {!data.hasConfirmedChannel && data.canWrite ? (
            <button type="button" className="rg-btn rg-btn-sm" onClick={onRegisterChannel}>
              登记客户渠道
            </button>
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
