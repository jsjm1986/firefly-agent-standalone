import type { CarePlan, RelationshipReview } from '@firefly/shared';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest } from '../api/client';

type Result = { plan: CarePlan; enabled: boolean; preview: RelationshipReview };
const labels = { IDLE: '未开启', ACTIVE: '复查中', PAUSED: '已暂停', CANCELLED: '已结束', BLOCKED: '复查中断', COMPLETED: '已完成' };
const actions = { start: '开启复查', resume: '恢复', pause: '暂停', cancel: '结束计划' };
type Action = keyof typeof actions;
const path = '/workspace/relationship-care';
const when = (value: string) => new Date(value).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

export function RelationshipCare({ companyId, canWrite, refresh }: { companyId: string; canWrite: boolean; refresh: number }) {
  const [data, setData] = useState<Result>();
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(1);
  const [confirm, setConfirm] = useState<{ action: Action; revision: number }>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [version, reload] = useState(0);
  useEffect(() => {
    if (!open || saving) return;
    const ctrl = new AbortController();
    let timeout: number | undefined;
    void apiRequest<Result>(path + '?companyId=' + companyId + '&preview=1', { signal: ctrl.signal })
      .then((result) => {
        if (ctrl.signal.aborted) return;
        setData(result);
        setConfirm((prev) => (prev?.revision === result.plan.revision ? prev : undefined));
        if (result.plan.status === 'ACTIVE') {
          const delay = Date.parse(result.plan.nextAt ?? '') - Date.now();
          timeout = window.setTimeout(() => reload((n) => n + 1), Math.max(3000, Math.min(60000, delay || 0)));
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setError('未能读取最新复查记录，请重试。');
          setData(undefined);
        }
      });
    return () => {
      ctrl.abort();
      window.clearTimeout(timeout);
    };
  }, [open, companyId, refresh, version, saving]);
  async function save() {
    if (!confirm || saving) return;
    setSaving(true);
    setError('');
    try {
      await apiRequest(path, {
        method: 'POST',
        body: { companyId, ...confirm, ...(confirm.action === 'start' ? { days, limit: 20 } : {}) },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新失败，请核对当前进度。');
    } finally {
      setSaving(false);
      setConfirm(undefined);
      setData(undefined);
    }
  }
  const plan = data?.plan;
  const button = (action: Action) => (
    <button className="rg-btn rg-btn-sm" disabled={saving} onClick={() => plan && setConfirm({ action, revision: plan.revision })}>
      {actions[action]}
    </button>
  );
  return (
    <details
      className="daily-result"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        setConfirm(undefined);
        setError('');
      }}
    >
      <summary>客户长期跟进{plan ? ' · ' + labels[plan.status] : ''}</summary>
      <p>
        根据客户来信、约定和上次联系时间安排内部待办。老客户新发布匹配的询价时，提前提醒核对。未回复时逐步延长间隔，跳过已暂停或已有待办的客户。不会发信。
      </p>
      {error && (
        <p role="alert">
          {error}{' '}
          <button
            className="rg-btn rg-btn-sm"
            onClick={() => {
              setError('');
              reload((n) => n + 1);
            }}
          >
            重新读取
          </button>
        </p>
      )}
      {!data && !error && <p role="status">正在读取跟进计划…</p>}
      {plan && data && (
        <>
          {plan.status !== 'IDLE' && (
            <p>
              已完成 {plan.completed}/{plan.days} 次，累计新增 {plan.created} 条待办
              {plan.status === 'ACTIVE' && plan.nextAt && ' · 下次 ' + when(plan.nextAt)}
            </p>
          )}
          {plan.status === 'BLOCKED' && <p>请核对发起人权限和任务服务，再恢复复查。</p>}
          {plan.last && plan.checkedAt && (
            <p>
              上次复查 {when(plan.checkedAt)} · 检查 {plan.last.checked} 家，新增 {plan.last.created} 条，跳过 {plan.last.skipped} 家。
            </p>
          )}
          <p>现在复查预计新增 {data.preview.items.length} 条待办，实际安排会再次核对最新来信和联系限制。</p>
          {!!data.preview.skipReasons?.length && (
            <p>本次跳过 · {data.preview.skipReasons.map((r) => r.reason + ' ' + r.count + ' 家').join('，')}</p>
          )}
          {(
            [
              [data.preview, '预览本次安排'],
              [plan.last, '上次新增待办'],
            ] as const
          ).map(([result, label]) => {
            const rows = result?.items;
            if (!rows?.length) return null;
            return (
              <details key={String(label)}>
                <summary>{String(label)}</summary>
                {rows.map((r) => (
                  <p key={r.customerId}>
                    <Link to={'/inbox?' + new URLSearchParams({ company: companyId, customerId: r.customerId })}>{r.name}</Link>
                    {' · ' + when(r.dueAt) + ' · ' + r.why}
                    <br />
                    {r.next}
                  </p>
                ))}
              </details>
            );
          })}
          {canWrite && (
            <div className="rg-action-bar">
              {confirm ? (
                <>
                  <span>
                    {actions[confirm.action]}
                    {confirm.action === 'start'
                      ? (days === 1 ? '一次' : '，每天一次，共 ' + days + ' 天') + '，每次最多新增 20 条内部待办'
                      : '，保留已有待办'}
                    ？
                  </span>
                  <button className="rg-btn rg-btn-sm" disabled={saving} onClick={() => void save()}>
                    确认{actions[confirm.action]}
                  </button>
                  <button className="rg-btn rg-btn-sm" disabled={saving} onClick={() => setConfirm(undefined)}>
                    返回
                  </button>
                </>
              ) : plan.status === 'ACTIVE' ? (
                <>
                  {button('pause')}
                  {button('cancel')}
                </>
              ) : ['PAUSED', 'BLOCKED'].includes(plan.status) ? (
                <>
                  {button('resume')}
                  {button('cancel')}
                </>
              ) : (
                <>
                  <select aria-label="复查周期" value={days} onChange={(e) => setDays(Number(e.target.value))}>
                    <option value={1}>只查一次</option>
                    {data.enabled &&
                      [30, 90, 180, 365].map((n) => (
                        <option key={n} value={n}>
                          每天复查，共 {n} 天
                        </option>
                      ))}
                  </select>
                  {button('start')}
                </>
              )}
            </div>
          )}
        </>
      )}
    </details>
  );
}
