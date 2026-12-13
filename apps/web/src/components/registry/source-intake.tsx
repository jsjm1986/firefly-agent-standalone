import { PROFILE_FACTS_CHANGED, refreshBusinessGuide } from '../../utils/business-guide-events';
import { ProfileClarificationBlock } from './profile-clarification';
import { useEffect, useId, useState } from 'react';
import { ApiError, apiRequest, apiUpload } from '../../api/client';
import { downloadSourceOriginal } from '../../api/workspace';
import { COMPANY_CREATED_EVENT } from '../../conversation/CompanyCreateForm';
import { UiActionContext, useUiAction } from './context';
import { ClaimReviewListBlock, CompanyProfileSummaryBlock } from './profile';
import { BlockShell } from './shared';

type SourceEntry = {
  id: number;
  name: string;
  state: 'ready' | 'duplicate' | 'failed' | 'skipped';
  detail?: string;
};
type IntakeState = {
  status: 'queued' | 'running' | 'sleeping' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  phase: string;
  error?: string;
  editable: boolean;
  review?: { revision: number; suggestedNames: string[]; entries: SourceEntry[] };
  companies?: Array<{ id: string; name: string; legalName: string }>;
  boundCompanyId?: string;
  companyId?: string;
  clarificationRunId?: string;
  warnings?: string[];
  sources?: Array<{ id: string; title: string }>;
  summary?: { props: Parameters<typeof CompanyProfileSummaryBlock>[0] };
  claims?: { props: Parameters<typeof ClaimReviewListBlock>[0] } | null;
  canReview?: boolean;
};
const fileStatus: Record<SourceEntry['state'], string> = { ready: '已读取', duplicate: '重复', failed: '待补交', skipped: '已跳过' };
const terminal = (status: IntakeState['status']) => ['completed', 'failed', 'cancelled'].includes(status);
const messageFor = (error: unknown) => (error instanceof Error ? error.message : '操作失败，请稍后重试');

export function SourceIntakeBlock({ runId, filename }: { runId: string; filename: string }) {
  const context = useUiAction();
  const endpoint = '/threads/' + encodeURIComponent(context.threadId) + '/materials/' + encodeURIComponent(runId);
  const [task, setTask] = useState<IntakeState>();
  const [problem, setProblem] = useState('');
  const [impactText, setImpactText] = useState('');
  const [loadingError, setLoadingError] = useState('');
  const [busy, setBusy] = useState(false);
  const [submittedRevision, setSubmittedRevision] = useState<number>();
  const [reload, setReload] = useState(0);
  const heading = useId();
  const nameSuggestions = useId();
  const formId = useId();

  useEffect(() => {
    if (!context.threadId) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const next = await apiRequest<IntakeState>(endpoint, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setTask(next);
        setLoadingError('');
        if (next.status === 'completed') {
          window.dispatchEvent(new CustomEvent(COMPANY_CREATED_EVENT, { detail: { company: { id: next.companyId } } }));
        }
        if (!terminal(next.status)) timeout = setTimeout(() => void refresh(), next.status === 'waiting' ? 4000 : 1000);
      } catch (error) {
        if (controller.signal.aborted) return;
        setLoadingError(messageFor(error));
        if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
          timeout = setTimeout(() => void refresh(), 3500);
        }
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [context.threadId, endpoint, reload]);

  useEffect(() => {
    if (task?.status) refreshBusinessGuide();
  }, [task?.status]);

  useEffect(() => {
    const refresh = () => setReload((count) => count + 1);
    window.addEventListener(PROFILE_FACTS_CHANGED, refresh);
    return () => window.removeEventListener(PROFILE_FACTS_CHANGED, refresh);
  }, []);

  const review = task?.review;
  const revision = review?.revision;
  const companies = task?.companies ?? [];
  const defaultTarget = task?.boundCompanyId ?? (companies.length === 1 ? companies[0]?.id : undefined) ?? (companies.length ? '' : 'new');
  const [selectedTarget, setSelectedTarget] = useState<string>();
  const target = task?.boundCompanyId ?? selectedTarget ?? defaultTarget;
  const awaitingReview = task?.status === 'waiting' && submittedRevision !== revision;
  const canChange = awaitingReview && task?.editable && !busy;
  const readyCount = review?.entries.filter((entry) => entry.state === 'ready').length ?? 0;
  const multipleNames = (review?.suggestedNames.length ?? 0) > 1;

  async function changeTask(action: () => Promise<unknown>) {
    if (!canChange || revision === undefined) return;
    setBusy(true);
    setProblem('');
    try {
      await action();
      setSubmittedRevision(revision);
    } catch (error) {
      setProblem(messageFor(error));
    } finally {
      setBusy(false);
      setReload((count) => count + 1);
    }
  }

  const confirm = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const entryIds = multipleNames ? fields.getAll('entryIds').map(Number) : undefined;
    if (entryIds?.length === 0) {
      setProblem('识别到多个企业名称，请勾选属于本企业的文件。');
      return;
    }
    const selected =
      target === 'new' ? { type: 'new', legalName: String(fields.get('legalName') ?? '').trim() } : { type: 'existing', companyId: target };
    void changeTask(() => apiRequest(endpoint + '/confirm', { method: 'POST', body: { revision, target: selected, entryIds } }));
  };

  return (
    <>
      <BlockShell title={<span id={heading}>整理企业资料 · {filename}</span>}>
        {loadingError ? (
          <p role="alert">
            {loadingError}{' '}
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setReload((count) => count + 1)}>
              重新读取
            </button>
          </p>
        ) : null}
        {task?.warnings?.map((w) => (
          <p key={w} role="status">
            {w}
          </p>
        ))}
        {problem ? (
          <p className="rg-material-error" role="alert">
            {problem}
          </p>
        ) : null}
        <p role="status">{impactText}</p>
        {!task || (!terminal(task.status) && !awaitingReview) ? (
          <div className="rg-material-progress">
            <span role="status">{task?.status === 'waiting' ? '已提交，正在继续处理' : (task?.phase ?? '正在读取资料任务')}</span>
            <progress aria-label="企业资料处理进度" />
          </div>
        ) : null}
        {task?.status === 'failed' ? <p role="alert">{task.error ?? '资料任务失败，请重新上传资料'}</p> : null}
        {task?.status === 'cancelled' ? <p role="status">资料任务已取消</p> : null}
        {task?.status === 'completed' ? <p role="status">画像草稿已生成，请复核下方的事实。</p> : null}

        {review && task?.status !== 'cancelled' ? (
          <details className="rg-material-files" open={awaitingReview && (multipleNames || readyCount < review.entries.length)}>
            <summary>
              {review.entries.length} 份文件 · {readyCount} 份已读取
            </summary>
            <ul className="rg-plain-list">
              {review.entries.map((entry) => (
                <li key={entry.id}>
                  {awaitingReview && task?.editable && multipleNames && entry.state === 'ready' ? (
                    <label>
                      <input type="checkbox" form={formId} name="entryIds" value={entry.id} disabled={busy} /> <strong>{entry.name}</strong>
                    </label>
                  ) : (
                    <strong>{entry.name}</strong>
                  )}{' '}
                  <span>· {fileStatus[entry.state]}</span>
                  {entry.detail ? <small>{entry.detail}</small> : null}
                  {canChange && (entry.state === 'failed' || entry.state === 'skipped') ? (
                    <label className="rg-material-replace">
                      <span>补交 {entry.name}</span>
                      <input
                        type="file"
                        name={'replacement-' + entry.id}
                        accept=".pdf,.docx,.xlsx,.txt,.md,.csv,.tsv,.png,.jpg,.jpeg,.webp"
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          event.target.value = '';
                          if (!file) return;
                          const form = new FormData();
                          form.append('file', file, file.name);
                          void changeTask(() => apiUpload(endpoint + '/review/' + revision + '/files/' + entry.id, form));
                        }}
                      />
                    </label>
                  ) : null}
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        {awaitingReview && task ? (
          <p role="status">
            {readyCount === 0
              ? '请补交至少一份可读资料。'
              : multipleNames
                ? '识别到多个企业名称，请勾选属于本企业的文件并确认归属。'
                : task.boundCompanyId
                  ? '请核对以下企业是否与资料一致，确认后会沿用本方档案。'
                  : '请确认资料属于哪家企业。'}
          </p>
        ) : null}
        {awaitingReview && task?.editable ? (
          <form
            id={formId}
            className="rg-material-confirm"
            aria-labelledby={heading}
            action={endpoint + '/confirm'}
            method="post"
            onSubmit={confirm}
          >
            {readyCount > 0 && !task.boundCompanyId && companies.length > 0 ? (
              <label>
                <span>归属企业</span>
                <select name="companyId" required value={target} onChange={(event) => setSelectedTarget(event.target.value)}>
                  <option value="">请选择企业</option>
                  {companies.map((company) => (
                    <option key={company.id} value={company.id}>
                      {company.legalName}
                    </option>
                  ))}
                  <option value="new">建立新企业档案</option>
                </select>
              </label>
            ) : null}
            {readyCount > 0 && task.boundCompanyId ? (
              <p>{companies.find((company) => company.id === task.boundCompanyId)?.legalName ?? '当前会话企业'}</p>
            ) : null}
            {readyCount > 0 && target === 'new' ? (
              <label>
                <span>企业法定名称（必填）</span>
                <input
                  name="legalName"
                  autoComplete="organization"
                  minLength={2}
                  maxLength={200}
                  required
                  list={nameSuggestions}
                  defaultValue={review?.suggestedNames.length === 1 ? review.suggestedNames[0] : undefined}
                />
                <datalist id={nameSuggestions}>{review?.suggestedNames.map((name) => <option key={name} value={name} />)}</datalist>
              </label>
            ) : null}
            <div className="rg-action-bar">
              {readyCount > 0 ? (
                <button className="rg-btn rg-btn-primary" type="submit" disabled={busy}>
                  确认归属，生成画像
                </button>
              ) : null}
              <button
                className="rg-btn"
                type="button"
                disabled={busy}
                onClick={() => void changeTask(() => apiRequest(endpoint + '/cancel', { method: 'POST', body: { revision } }))}
              >
                取消资料任务
              </button>
            </div>
          </form>
        ) : null}

        {task?.status === 'completed' && task.companyId && task.sources?.length ? (
          <details className="rg-material-files">
            <summary>查看已入库原件</summary>
            <ul className="rg-plain-list">
              {task.sources.map((source) => (
                <li key={source.id}>
                  <button
                    className="rg-btn rg-btn-sm"
                    type="button"
                    onClick={() => {
                      setProblem('');
                      const base = '/companies/' + encodeURIComponent(task.companyId!) + '/sources';
                      void downloadSourceOriginal(base, source.id, source.title).catch((error) => setProblem(messageFor(error)));
                    }}
                  >
                    {source.title}
                  </button>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </BlockShell>
      {task?.summary ? <CompanyProfileSummaryBlock {...task.summary.props} /> : null}
      {task?.claims ? (
        <UiActionContext.Provider
          value={{
            ...context,
            send: async (action, payload) => {
              setProblem('');
              try {
                const response = await apiRequest<{
                  data?: { impact?: { product: string | null; reports: unknown[]; customers: unknown[] } };
                }>('/ui-actions', { method: 'POST', body: { action, payload, threadId: context.threadId, inlineReview: true } });
                const impact = response.data?.impact;
                if (impact?.reports.length)
                  setImpactText(
                    `${impact.product ?? '企业通用事实'}涉及 ${impact.reports.length} 份报告和 ${impact.customers.length} 家关联客户。`,
                  );
                setReload((count) => count + 1);
                window.dispatchEvent(new Event(PROFILE_FACTS_CHANGED));
                refreshBusinessGuide();
                return true;
              } catch (error) {
                setProblem(messageFor(error));
                return false;
              }
            },
          }}
        >
          <ClaimReviewListBlock {...task.claims.props} readOnly={!task.canReview} />
        </UiActionContext.Provider>
      ) : null}
      {task?.clarificationRunId ? <ProfileClarificationBlock runId={task.clarificationRunId} /> : null}
    </>
  );
}
