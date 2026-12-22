import { refreshBusinessGuide, PROFILE_FACTS_CHANGED } from '../../utils/business-guide-events';
import { useEffect, useState } from 'react';
import { apiRequest, apiUpload } from '../../api/client';
import { UiActionContext, useUiAction } from './context';
import { ClaimReviewListBlock } from './profile';
import { BlockShell } from './shared';

type Task = {
  status: string;
  question?: { revision: number; question: string; impact: string; error?: string };
  outcome?: string;
  error?: string;
  continuation?: boolean;
  continued?: boolean;
  editable: boolean;
  canReview: boolean;
  claims?: { props: Parameters<typeof ClaimReviewListBlock>[0] } | null;
};
const terminal = (status: string) => ['completed', 'failed', 'cancelled'].includes(status);
const outcomeText: Record<string, string> = {
  DEFERRED: '已保存，其他工作可以继续。',
  NOT_APPLICABLE: '已记录本次不适用。',
  REVIEW_REQUIRED: '资料已补充，请复核下方新增事实。',
};
export function ProfileClarificationBlock({ runId }: { runId: string }) {
  const context = useUiAction();
  const base = '/threads/' + encodeURIComponent(context.threadId) + '/profile-clarifications';
  const endpoint = base + '/' + encodeURIComponent(runId);
  const [task, setTask] = useState<Task>();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revisitDays, setRevisitDays] = useState(7);
  const [sent, setSent] = useState<number>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const reload = () => setRefresh((count) => count + 1);
    window.addEventListener(PROFILE_FACTS_CHANGED, reload);
    return () => window.removeEventListener(PROFILE_FACTS_CHANGED, reload);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let cleanupVis: (() => void) | undefined;
    let polls = 0;
    async function load() {
      try {
        const next = await apiRequest<Task>(endpoint, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setTask(next);
        polls += 1;
        if (!terminal(next.status)) {
          const delay = next.status === 'waiting' ? 4000 : Math.min(3000, 1500 + polls * 250);
          timer = setTimeout(() => {
            if (controller.signal.aborted) return;
            if (!document.hidden) void load();
            else {
              const onVis = () => {
                if (!document.hidden) {
                  document.removeEventListener('visibilitychange', onVis);
                  cleanupVis = undefined;
                  if (!controller.signal.aborted) void load();
                }
              };
              document.addEventListener('visibilitychange', onVis);
              cleanupVis = () => document.removeEventListener('visibilitychange', onVis);
            }
          }, delay);
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '无法读取画像澄清');
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      cleanupVis?.();
    };
  }, [endpoint, refresh]);

  useEffect(() => {
    if (task?.outcome) refreshBusinessGuide();
  }, [task?.outcome]);

  async function submit(operation: () => Promise<unknown>) {
    if (!task?.question || busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
      setSent(task.question.revision);
      setText('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally {
      setBusy(false);
      setRefresh((count) => count + 1);
    }
  }
  const reply = (type: 'answer' | 'defer' | 'not_applicable') => {
    void submit(() =>
      apiRequest(endpoint + '/reply', {
        method: 'POST',
        body: {
          type,
          revision: task?.question?.revision,
          ...(type === 'answer' ? { text } : {}),
          ...(type === 'defer' ? { revisitDays } : {}),
        },
      }),
    );
  };
  const outcome = task?.outcome === 'no_question' && !task.continuation ? undefined : task?.outcome;
  // 待答状态上报——主指挥框据以前置告示「有澄清问题等待回复」（答错框被当新任务
  // 的 UX 陷阱治理）。卸载/状态消亡时清零，多卡并存由 runId 区分。
  // 注意：必须在上方 early return 之前注册，hook 纪律不允许条件调用。
  const waitingNow = Boolean(task?.question && !terminal(task.status) && task.editable && task.status === 'waiting');
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('profile-clarification-state', {
        detail: {
          threadId: context.threadId,
          runId,
          waiting: waitingNow,
          question: waitingNow ? (task?.question?.question ?? '') : '',
        },
      }),
    );
    return () => {
      window.dispatchEvent(
        new CustomEvent('profile-clarification-state', { detail: { threadId: context.threadId, runId, waiting: false, question: '' } }),
      );
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingNow, context.threadId, runId]);
  if (!task?.question && !error && !task?.error && !outcome) return null;
  const question = task?.question;
  // 待答状态上报——主指挥框据以前置告示「有澄清问题等待回复」（答错框被当新任务
  // 的 UX 陷阱治理）。卸载/状态消亡时清零，多卡并存由 runId 区分。
  function continueClarification(resume: boolean) {
    setBusy(true);
    setError('');
    void apiRequest(base, { method: 'POST', body: { previousRunId: runId, resume } })
      .then(() => {
        setTask((previous) => (previous ? { ...previous, continued: true } : previous));
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '无法读取待补信息'))
      .finally(() => setBusy(false));
  }
  return (
    <div data-clarification-card={runId}>
      <BlockShell title="补充企业画像">
        {outcome ? <p role="status">{outcomeText[outcome] ?? '当前没有其他待澄清的问题。'}</p> : null}
        {error || question?.error || task?.error ? <p role="alert">{error || task?.error || question?.error}</p> : null}
        {question && !terminal(task!.status) ? (
          <div className="rg-material-confirm">
            <p>{question.question}</p>
            <p>{question.impact}</p>
            {task?.editable && task.status === 'waiting' && sent !== question.revision ? (
              <>
                <label>
                  <span>直接回复</span>
                  <textarea
                    value={text}
                    maxLength={1800}
                    placeholder="仅针对上方问题的回复——吩咐新任务请用底部主输入框"
                    onChange={(event) => setText(event.target.value)}
                  />
                </label>
                <div className="rg-action-bar">
                  <button
                    type="button"
                    className="rg-btn rg-btn-primary"
                    disabled={busy || text.trim().length < 2}
                    onClick={() => reply('answer')}
                  >
                    提交回复
                  </button>
                  <label>
                    延期多久
                    <select value={revisitDays} onChange={(event) => setRevisitDays(Number(event.target.value))}>
                      <option value={1}>1 天</option>
                      <option value={7}>7 天</option>
                      <option value={30}>30 天</option>
                    </select>
                  </label>
                  <button type="button" className="rg-btn" disabled={busy} onClick={() => reply('defer')}>
                    下次补充
                  </button>
                  <button type="button" className="rg-btn" disabled={busy} onClick={() => reply('not_applicable')}>
                    本次不适用
                  </button>
                </div>
                <label className="rg-material-replace">
                  <span>补交文件</span>
                  <input
                    type="file"
                    disabled={busy}
                    accept=".pdf,.docx,.xlsx,.txt,.md,.csv,.tsv,.png,.jpg,.jpeg,.webp"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      if (!file) return;
                      const form = new FormData();
                      form.append('file', file, file.name);
                      void submit(() => apiUpload(endpoint + '/files/' + question.revision, form));
                    }}
                  />
                </label>
              </>
            ) : task?.editable ? (
              <p role="status">正在整理补充资料。</p>
            ) : null}
          </div>
        ) : null}
        {task?.editable &&
        !task.continued &&
        ((task.outcome && task.outcome !== 'no_question') || task.status === 'failed' || task.status === 'cancelled') ? (
          <div className="rg-action-bar">
            <button type="button" className="rg-btn" disabled={busy} onClick={() => continueClarification(false)}>
              查看下一项待补信息
            </button>
            {question && task.outcome !== 'NOT_APPLICABLE' ? (
              <button type="button" className="rg-btn" disabled={busy} onClick={() => continueClarification(true)}>
                继续补充这一项
              </button>
            ) : null}
          </div>
        ) : null}
        {task?.claims ? (
          <UiActionContext.Provider
            value={{
              ...context,
              send: async (action, payload) => {
                try {
                  await apiRequest('/ui-actions', {
                    method: 'POST',
                    body: { action, payload, threadId: context.threadId, inlineReview: true },
                  });
                  setRefresh((count) => count + 1);
                  window.dispatchEvent(new Event(PROFILE_FACTS_CHANGED));
                  refreshBusinessGuide();
                  return true;
                } catch (cause) {
                  setError(cause instanceof Error ? cause.message : '复核保存失败');
                  return false;
                }
              },
            }}
          >
            <ClaimReviewListBlock {...task.claims.props} readOnly={!task.canReview} />
          </UiActionContext.Provider>
        ) : null}
      </BlockShell>
    </div>
  );
}
