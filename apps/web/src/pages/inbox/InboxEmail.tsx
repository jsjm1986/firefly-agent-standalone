import { postUiAction } from '../../api/inbox';
import { channelZh } from './inbox-common';
import { App, Button, Space, Input } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { apiRequest, getToken } from '../../api/client';
import { ReviewedEmailButton } from '../../components/ReviewedEmailButton';

type Mailbox = {
  senders?: { address: string; count: number }[];
  incomplete?: boolean;
  connected: boolean;
  enabled: boolean;
  available: boolean;
  canManage: boolean;
  canSync: boolean;
};
type ReplyDraft = {
  kind: 'outreach' | 'reply';
  channelType: string;
  updatedAt: string;
  /** FE-07④ 来源：AI 人工触发拟稿 / AUTO 托管自动 / MANUAL 人工修订。 */
  origin?: string;
  from?: string;
  to?: string;
  id: string;
  subject?: string;
  localizedText: string;
  chineseText: string;
  status: string;
  rationale?: string[];
  warnings?: string[];
  missingInformation?: string[];
  recommendedNextAction?: string;
  attachmentSourceIds?: string[];
  quoteAttachment?: { quoteVersionId: string; documentType?: 'QUOTATION' | 'PI' } | null;
  /** 服务端一次解析的附件显示信息——复核人据此判断带单内容，不对裸 id 猜。 */
  attachmentDisplay?: {
    sources: Array<{ id: string; title: string }>;
    quote: { documentType: 'QUOTATION' | 'PI'; revision: number | null; missing: boolean } | null;
  } | null;
};
type Triage = {
  status: string;
  output?: {
    imported: number;
    drafts: ReplyDraft[];
    unmatched: number;
    failed: number;
    dueFollowUps: number;
    skipped: { message: string }[];
  };
  error?: string;
};

export function InboxEmailControls({ companyId, onChanged }: { companyId: string; onChanged: () => void }) {
  const { message, modal } = App.useApp();
  const [state, setState] = useState<Mailbox>();
  const [runId, setRunId] = useState('');
  const [starting, setStarting] = useState(false);
  const [result, setResult] = useState('');
  const base = `/companies/${encodeURIComponent(companyId)}/email-connection`;
  const load = useCallback(
    () =>
      apiRequest<Mailbox>(`${base}/automation`)
        .then(setState)
        .catch(() => setState(undefined)),
    [base],
  );

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!state?.connected || !state.enabled) return;
    const timer = setInterval(() => {
      if (!document.hidden) onChanged();
    }, 30_000);
    return () => clearInterval(timer);
  }, [state?.connected, state?.enabled, onChanged]);
  useEffect(() => {
    if (!runId) return;
    let closed = false;
    let timeout: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const run = await apiRequest<Triage>(`${base}/triage/${encodeURIComponent(runId)}`);
        if (closed) return;
        if (run.status === 'completed' && run.output) {
          const { imported, drafts, unmatched, failed, dueFollowUps, skipped } = run.output;
          setResult(
            `导入 ${imported} 封，生成 ${drafts.length} 份草稿，${dueFollowUps} 项跟进到期。${unmatched ? ` ${unmatched} 封未匹配客户。` : ''}${failed ? ` ${failed} 封读取失败。` : ''}${skipped?.[0] ? ` ${skipped[0].message}` : ''}`,
          );
          setRunId('');
          void load();
          onChanged();
        } else if (['failed', 'cancelled'].includes(run.status)) {
          setRunId('');
          setResult(run.error || '邮件同步任务未完成');
        } else {
          timeout = setTimeout(() => void check(), 1200);
        }
      } catch (error) {
        if (closed) return;
        setResult(error instanceof Error ? error.message : '暂时无法读取邮件任务状态');
        setRunId('');
      }
    };
    void check();
    return () => {
      closed = true;
      clearTimeout(timeout);
    };
  }, [runId, base, onChanged]);

  if (!state?.connected) return null;
  const start = async () => {
    setStarting(true);
    setResult('正在同步来信并准备回复草稿');
    try {
      setRunId((await apiRequest<{ runId: string }>(`${base}/triage`, { method: 'POST' })).runId);
    } catch (error) {
      setResult(error instanceof Error ? error.message : '邮件同步未能开始');
    } finally {
      setStarting(false);
    }
  };
  const toggle = () =>
    modal.confirm({
      title: state.enabled ? '停止自动收件' : '启用自动收件和拟稿',
      content: state.enabled
        ? '你仍可手动同步来信。'
        : '每 15 分钟检查企业邮箱。匹配到已确认渠道的来信会进入客户会话，草稿需人工复核后发送。',
      okText: state.enabled ? '停止自动收件' : '启用',
      cancelText: '取消',
      onOk: async () => {
        try {
          await apiRequest(`${base}/automation`, { method: 'PUT', body: { enabled: !state.enabled } });
          await load();
        } catch (error) {
          message.error(error instanceof Error ? error.message : '自动收件设置失败');
        }
      },
    });
  return (
    <section aria-label="企业邮箱" className="inbox-queue-tools inbox-email-controls">
      <Space wrap>
        {state.canSync ? (
          <Button size="small" loading={starting || Boolean(runId)} onClick={() => void start()}>
            同步邮件并拟稿
          </Button>
        ) : null}
        {state.available && state.canManage ? (
          <Button size="small" onClick={toggle}>
            {state.enabled ? '停止自动收件' : '启用自动收件'}
          </Button>
        ) : null}
        {state.enabled && !state.canManage ? <small>自动收件已启用</small> : null}
      </Space>
      {state.incomplete && <p role="alert">上次同步只读到部分邮件。请再次同步，系统会从保留的进度继续。</p>}
      {!!state.senders?.length && (
        <details className="inbox-email-unmatched">
          <summary>{state.senders.length} 个发件地址待认领</summary>
          <p>请先核对发件人身份，在对应客户下登记并确认邮箱，再同步。多个客户共用的地址需要人工核对。</p>
          {state.senders.map((s) => (
            <p key={s.address}>
              {s.address} · {s.count} 封
            </p>
          ))}
        </details>
      )}
      {result ? <small role="status">{result}</small> : null}
    </section>
  );
}

export type ComposerDraftPayload = {
  id: string;
  kind: 'outreach' | 'reply';
  subject: string;
  localizedText: string;
  chineseText: string;
  /** 附件选择随草稿存续——载入编辑器时恢复原选，不外发不丢单。 */
  attachmentSourceIds?: string[];
  quoteAttachment?: { quoteVersionId: string; documentType?: 'QUOTATION' | 'PI' } | null;
};

/** 鉴权拉取附件字节转 blob 新页签打开——浏览器的 PDF 阅读器自带另存，一站解决预览与取件。
 *  失败路径由调用方吐司呈报（原声 alert 与单证室视觉语言断裂，已退役）。 */
async function openAttachmentInTab(url: string, onError?: (text: string) => void): Promise<void> {
  try {
    const token = getToken();
    const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error(`附件打开失败（${res.status}）`);
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    window.open(href, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
  } catch {
    onError?.('附件打开失败，请稍后重试或载入编辑器处理。');
  }
}

export function InboxReplyDrafts({
  channel,
  customerId,
  companyId,
  revision,
  onChanged,
  blocked,
  onLoadIntoComposer,
}: {
  channel?: string;
  blocked?: boolean;
  customerId: string;
  companyId?: string;
  revision: number;
  onChanged: () => void;
  onLoadIntoComposer?: (draft: ComposerDraftPayload) => void;
}) {
  const { message, modal } = App.useApp();
  const [rights, setRights] = useState({ canWrite: false, canReview: false });
  const [drafts, setDrafts] = useState<ReplyDraft[]>([]);
  const [busy, setBusy] = useState('');
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const payload = await apiRequest<{ items: ReplyDraft[]; canWrite: boolean; canReview: boolean }>(
        `/customers/${encodeURIComponent(customerId)}/email-reply-drafts`,
        { signal },
      );
      if (!signal?.aborted) {
        setDrafts(channel ? payload.items.filter((d) => d.channelType === channel) : payload.items);
        setRights(payload);
      }
    },
    [customerId, channel],
  );
  useEffect(() => {
    const pending = new AbortController();
    void load(pending.signal).catch(() => {
      if (!pending.signal.aborted) setDrafts([]);
    });
    return () => pending.abort();
  }, [load, revision]);
  const action = async (draft: ReplyDraft, name: string, sent?: boolean, evidence?: string) => {
    setBusy(draft.id);
    try {
      if (name === 'resolve') {
        await apiRequest('/' + draft.kind + '-drafts/' + draft.id + '/resolve-email', {
          method: 'POST',
          body: { sent, evidence, updatedAt: draft.updatedAt },
        });
      } else {
        await postUiAction(name, { draftId: draft.id });
        if (name === 'mark-copied') {
          const hasAttachments = Boolean(draft.attachmentSourceIds?.length || draft.quoteAttachment);
          try {
            await navigator.clipboard.writeText(draft.localizedText);
            if (hasAttachments) {
              // 诚实降级：二进制附件不可能穿过剪贴板——明示并指引附件区取件，杜绝「见附件」无附件事故。
              message.warning('已复制正文。附件不会随复制外发——请在下方附件区打开 PDF 另存后，在邮箱客户端手动附加。', 6);
            } else {
              message.success('已复制。请确认站外发送后再登记。');
            }
          } catch {
            message.warning('浏览器未允许复制，请手动选择正文复制并在发送后登记。');
          }
        }
      }
      await load();
      onChanged();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '操作未完成，请重试');
    } finally {
      setBusy('');
    }
  };
  const resolve = (draft: ReplyDraft, sent: boolean) => {
    let evidence = '';
    modal.confirm({
      title: sent ? '确认邮箱中已有这封邮件' : '确认邮箱没有发出这封邮件',
      content: (
        <>
          <p>请先核对已发送文件夹和收件地址。本次只登记结果，不会发送邮件。</p>
          <Input
            placeholder={sent ? '填写邮件回执编号' : '填写核对依据'}
            maxLength={500}
            onChange={(e) => {
              evidence = e.target.value.trim();
            }}
          />
        </>
      ),
      okText: '确认登记',
      cancelText: '取消',
      onOk: async () => {
        if (evidence.length < 2) {
          message.warning('请填写核对依据');
          throw new Error('缺少核对依据');
        }
        await action(draft, 'resolve', sent, evidence);
      },
    });
  };
  if (!drafts.length) return null;
  return (
    <section className="inbox-queue-tools mc-drafts-section" aria-label="客户沟通草稿">
      <div className="mc-drafts-head">
        <strong>待复核 / 已保存草稿（{drafts.length}）</strong>
        <span>邮件可载入编辑器，社媒草稿复核后可复制，站外发送后请登记。</span>
      </div>
      {drafts.map((draft, index) => (
        <details key={draft.id} className="rg-draft" open={index === 0}>
          <summary>
            <span
              className="tag"
              style={{
                marginRight: 6,
                background:
                  draft.origin === 'AUTO' ? 'var(--accent-faint)' : draft.origin === 'MANUAL' ? '#f0fdf4' : 'var(--slate-100, #f1f5f9)',
                color: draft.origin === 'AUTO' ? 'var(--accent)' : draft.origin === 'MANUAL' ? '#15803d' : 'var(--slate-600, #475569)',
                border: 'none',
              }}
              title={
                draft.origin === 'AUTO' ? '托管巡检自动拟稿' : draft.origin === 'MANUAL' ? '邮件中心人工修订保存' : '人工触发的 AI 拟稿'
              }
            >
              {draft.origin === 'AUTO' ? '托管自动' : draft.origin === 'MANUAL' ? '人工修订' : 'AI 拟稿'}
            </span>
            {channelZh(draft.channelType)} · {draft.subject || (draft.kind === 'outreach' ? '首次联系' : '回复草稿')} ·{' '}
            {draft.status === 'REVIEWED'
              ? '已复核'
              : draft.status === 'SENDING'
                ? '等待发送回执'
                : draft.status === 'COPIED'
                  ? '待登记站外发送'
                  : '待复核'}
          </summary>
          <p>
            {draft.from ? `${draft.from} 至 ` : '收件人：'}
            {draft.to || '客户确认邮箱'}
          </p>
          <div className="rg-draft-body">{draft.localizedText}</div>
          {draft.chineseText !== draft.localizedText && <p className="mc-draft-zh">{draft.chineseText}</p>}
          {draft.warnings?.length ? (
            <div style={{ fontSize: 12, color: 'var(--seal-red)', marginBottom: 6 }}>
              <strong>AI 风险提醒：</strong>
              {draft.warnings.join('；')}
            </div>
          ) : null}
          {draft.missingInformation?.length ? (
            <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 6 }}>
              <strong>待补信息：</strong>
              {draft.missingInformation.join('；')}
            </div>
          ) : null}
          {draft.rationale?.length ? (
            <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
              <strong>AI 拟稿依据：</strong>
              {draft.rationale.slice(0, 3).join('；')}
            </div>
          ) : null}
          {draft.attachmentDisplay && (draft.attachmentDisplay.quote || draft.attachmentDisplay.sources.length > 0) ? (
            <div className="rg-draft-attachments">
              <strong>随信附件：</strong>
              {draft.attachmentDisplay.quote ? (
                <button
                  type="button"
                  className="rg-draft-attachment"
                  disabled={!companyId || draft.attachmentDisplay.quote.missing}
                  title={
                    draft.attachmentDisplay.quote.missing
                      ? '报价版本已不存在，请载入编辑器重新选择'
                      : '在新页签打开 PDF（发送件同一份内容），可另存后手动附加'
                  }
                  onClick={() =>
                    companyId &&
                    draft.quoteAttachment &&
                    void openAttachmentInTab(
                      `/api/v1/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(
                        draft.quoteAttachment.quoteVersionId,
                      )}/documents/preview?type=${draft.attachmentDisplay!.quote!.documentType}`,
                      (text) => message.error(text),
                    )
                  }
                >
                  {draft.attachmentDisplay.quote.documentType === 'PI' ? '形式发票 PI' : '正式报价单'}
                  {draft.attachmentDisplay.quote.revision ? ` V${draft.attachmentDisplay.quote.revision}` : ''} PDF
                  {draft.attachmentDisplay.quote.missing ? '（版本已失效）' : ''}
                </button>
              ) : null}
              {draft.attachmentDisplay.sources.map((src) => (
                <button
                  key={src.id}
                  type="button"
                  className="rg-draft-attachment"
                  disabled={!companyId}
                  title="在新页签打开原始文件，可另存后手动附加"
                  onClick={() =>
                    companyId &&
                    void openAttachmentInTab(
                      `/api/v1/companies/${encodeURIComponent(companyId)}/sources/${encodeURIComponent(src.id)}/original`,
                      (text) => message.error(text),
                    )
                  }
                >
                  {src.title}
                </button>
              ))}
              <span className="rg-draft-attachment-note">复制外发时附件不随剪贴板，请逐件打开另存后手动附加</span>
            </div>
          ) : null}
          <Space wrap size={6}>
            {draft.channelType === 'EMAIL' && onLoadIntoComposer && !blocked && draft.status !== 'SENDING' ? (
              <Button
                size="small"
                type="primary"
                ghost
                onClick={() =>
                  onLoadIntoComposer({
                    id: draft.id,
                    kind: draft.kind,
                    subject: draft.subject || '',
                    localizedText: draft.localizedText,
                    chineseText: draft.chineseText,
                    attachmentSourceIds: draft.attachmentSourceIds,
                    quoteAttachment: draft.quoteAttachment,
                  })
                }
              >
                载入编辑器修改
              </Button>
            ) : null}
            {!blocked && draft.status === 'DRAFT' && rights.canReview && (
              <Button size="small" loading={busy === draft.id} onClick={() => void action(draft, 'review-draft')}>
                复核通过
              </Button>
            )}
          </Space>
          {!rights.canWrite && <p>请交给运营或管理员继续发送。</p>}
          {rights.canWrite && (!blocked || draft.status === 'SENDING') && (
            <Space wrap>
              {draft.status === 'REVIEWED' && draft.channelType === 'EMAIL' && (
                <ReviewedEmailButton kind={draft.kind} draftId={draft.id} onSent={onChanged} onError={onChanged} />
              )}
              {draft.status === 'REVIEWED' && <Button onClick={() => action(draft, 'mark-copied')}>复制到站外发送</Button>}
              {draft.status === 'COPIED' && (
                <Button
                  onClick={() =>
                    modal.confirm({
                      title: '确定已在站外发出这封消息？',
                      okText: '登记已发送',
                      cancelText: '取消',
                      onOk: () => action(draft, 'mark-executed'),
                    })
                  }
                >
                  我已在站外发送
                </Button>
              )}
              {draft.status === 'SENDING' && (
                <>
                  <p>请核对企业邮箱的已发送记录，结果未明时请勿重发。</p>
                  <Button onClick={() => resolve(draft, true)}>已发送，补记回执</Button>
                  <Button onClick={() => resolve(draft, false)}>确认未发出</Button>
                </>
              )}
            </Space>
          )}
        </details>
      ))}
    </section>
  );
}
