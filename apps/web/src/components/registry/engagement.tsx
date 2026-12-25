/**
 * 客户经营域组件：ConversationTimeline / OutreachDraftEditor / FollowUpList / TaskChecklist。
 */
import { CheckOutlined, ClockCircleOutlined, CopyOutlined, EditOutlined, MailOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { App } from 'antd';
import { apiRequest } from '../../api/client';
import { useWorkspace } from '../../WorkspaceScope';
import { useEffect, useState } from 'react';
import { formatMaybeTime } from '../../utils/time';
import { DRAFT_STATUS_ZH } from '../../utils/zh';
import { useUiAction } from './context';
import { ReviewedEmailButton } from '../ReviewedEmailButton';
import { asText, asTextList, BlockShell, DecisionButtons, languageZh, looseItemText, normalizeDecisions, WarningLines } from './shared';

/* ---------- ConversationTimeline（与客户的历史会话时间线） ---------- */
type TimelineMessage = {
  direction?: 'inbound' | 'outbound';
  content?: string;
  at?: string;
  channel?: string;
  status?: string;
  /** 扩展（additive optional）：原文（客户外语/我方外发语种）。 */
  originalText?: string;
  /** 扩展（additive optional）：中文对照（译文/中文原稿）。 */
  chineseText?: string;
};

const CHANNEL_ZH: Record<string, string> = {
  email: '邮件',
  whatsapp: 'WhatsApp',
  linkedin: 'LinkedIn',
  facebook: 'Messenger',
  instagram: 'Instagram',
  telegram: 'Telegram',
  wechat: '微信',
  website: '官网表单',
  manual: '人工录入',
  screenshot: '截图导入',
};

/** 单条消息的双语正文：中文对照为主读层，原文同时以小字呈现（对照旧 Inbox 中英文对照）。 */
function messageTexts(message: TimelineMessage): { primary: string; secondary?: string } {
  const chinese = asText(message.chineseText);
  const original = asText(message.originalText);
  const content = asText(message.content);
  const primary = chinese ?? original ?? content ?? '（无正文）';
  const secondary = [original, content].find((text) => text && text !== primary);
  return { primary, secondary };
}

function TimelineRow({ message }: { message: TimelineMessage }) {
  const inbound = message.direction !== 'outbound';
  const { primary, secondary } = messageTexts(message);
  return (
    <div className={`rg-tl-row ${inbound ? 'rg-tl-in' : 'rg-tl-out'}`}>
      <div className="rg-tl-meta-col">
        <span className="rg-tl-who">{inbound ? '客户' : '我方'}</span>
      </div>
      <div className="rg-tl-bubble-col">
        <div className="rg-tl-bubble">
          <span className="rg-tl-primary">{primary}</span>
          {secondary ? (
            <span className="rg-tl-secondary">
              <em className="rg-tl-secondary-mark">原文</em>
              {secondary}
            </span>
          ) : null}
        </div>
        <div className="rg-tl-meta">
          {message.channel ? <span className="rg-channel-mark">{CHANNEL_ZH[message.channel] ?? message.channel}</span> : null}
          <time>{formatMaybeTime(message.at)}</time>
          {message.status ? <span className="rg-tl-status">{message.status}</span> : null}
        </div>
      </div>
    </div>
  );
}

/** 时间线折叠阈值：超出后仅最近几条常驻，更早的折叠（对照旧 Inbox「查看更早的 N 条往来」）。 */
const TIMELINE_ALWAYS_VISIBLE = 4;

export function ConversationTimelineBlock(props: { customerName?: string; messages?: TimelineMessage[] }) {
  const messages = props.messages ?? [];
  const folded = messages.length > TIMELINE_ALWAYS_VISIBLE + 1 ? messages.slice(0, -TIMELINE_ALWAYS_VISIBLE) : [];
  const visible = folded.length > 0 ? messages.slice(-TIMELINE_ALWAYS_VISIBLE) : messages;
  return (
    <BlockShell title={props.customerName ? `与 ${props.customerName} 的会话` : '会话时间线'}>
      <div className="rg-timeline">
        {folded.length > 0 ? (
          <details className="rg-tl-fold">
            <summary>查看更早的 {folded.length} 条往来</summary>
            <div className="rg-timeline rg-timeline-folded">
              {folded.map((message, index) => (
                <TimelineRow key={index} message={message} />
              ))}
            </div>
          </details>
        ) : null}
        {visible.map((message, index) => (
          <TimelineRow key={folded.length + index} message={message} />
        ))}
      </div>
    </BlockShell>
  );
}

/* ---------- OutreachDraftEditor（草稿状态机 DRAFT→REVIEWED→COPIED→EXECUTED） ---------- */
type DraftStatus = 'DRAFT' | 'REVIEWED' | 'COPIED' | 'SENDING' | 'EXECUTED' | 'EXPIRED';

/** 草稿依据明细：schema 结构 { communicationSummary / missingInformation / recommendedNextAction / evidenceClaimIds }，宽松兜底其他形状。 */
function BasisDetail({ basis, draftId }: { basis: unknown; draftId?: string | undefined }) {
  const { threadId } = useUiAction();
  type Fact = { id: string; text: string; company: string; source?: string; part?: number };
  const [facts, setFacts] = useState<Fact[]>();
  const [error, setError] = useState('');
  const load = () => {
    if (!draftId || facts) return;
    void apiRequest<{ items: Fact[] }>('/drafts/' + draftId + '/evidence')
      .then((data) => setFacts(data.items))
      .catch(() => setError('暂时无法读取原文，请重新展开'));
  };
  if (typeof basis !== 'object' || basis === null || Array.isArray(basis)) {
    // 非schema形状（字符串/数组等）兜底为行文本。
    const lines = Array.isArray(basis)
      ? basis.map((item) => looseItemText(item)).filter((line) => line.length > 0)
      : asTextList([typeof basis === 'string' ? basis : undefined]);
    if (lines.length === 0) return null;
    return (
      <details className="rg-draft-basis">
        <summary>依据明细（{lines.length}）</summary>
        <ul className="rg-plain-list">
          {lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      </details>
    );
  }
  const row = basis as Record<string, unknown>;
  const summary = asText(row['communicationSummary']);
  const missing = asTextList(row['missingInformation']);
  const nextAction = asText(row['recommendedNextAction']);
  const claimIds = asTextList(row['evidenceClaimIds']);
  if (!summary && missing.length === 0 && !nextAction && claimIds.length === 0) return null;
  return (
    <div className="rg-draft-basis-detail">
      {summary ? (
        <p className="rg-draft-basis-line">
          <span className="rg-section-label">通信摘要</span>
          {summary}
        </p>
      ) : null}
      {nextAction ? (
        <p className="rg-draft-basis-line">
          <span className="rg-section-label">建议下一步</span>
          {nextAction}
        </p>
      ) : null}
      {missing.length > 0 ? (
        <p className="rg-draft-basis-line rg-draft-basis-missing">
          <span className="rg-section-label">仍缺信息</span>
          {missing.join('；')}
        </p>
      ) : null}
      {claimIds.length > 0 ? (
        <details
          className="rg-draft-basis"
          onToggle={(e) => {
            if (e.currentTarget.open) load();
          }}
        >
          <summary>引用画像事实（{claimIds.length}）</summary>
          <ul className="rg-plain-list">
            {!facts && <li>{error || '正在读取事实依据…'}</li>}
            {facts &&
              claimIds.map((id) => {
                const fact = facts.find((f) => f.id === id);
                return (
                  <li key={id}>
                    {fact?.text ?? '该事实已不可用，请重新核对'}
                    {fact?.source && (
                      <Link
                        to={
                          '/library?' +
                          new URLSearchParams({
                            company: fact.company,
                            ...(threadId ? { thread: threadId } : {}),
                            source: fact.source,
                            ...(fact.part !== undefined ? { part: String(fact.part) } : {}),
                          })
                        }
                      >
                        {' '}
                        查看原始依据
                      </Link>
                    )}
                  </li>
                );
              })}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

export function OutreachDraftEditorBlock(props: {
  draftId?: string;
  customerName?: string;
  subject?: string;
  body?: string;
  language?: string;
  status?: DraftStatus;
  purpose?: string;
  /** 扩展：生成依据（中文要点列表）。 */
  rationale?: string[];
  /** 扩展：复核警告（需人工注意的风险点）。 */
  warnings?: string[];
  /** 扩展：依据明细（schema 结构：通信摘要/缺失信息/建议下一步/引用事实）。 */
  basis?: unknown;
  /** 扩展：草稿版本号。 */
  version?: number;
  /** 扩展：渠道类型（EMAIL / LINKEDIN 等）。 */
  channelType?: string;
  /** 扩展：创建时间。 */
  createdAt?: string;
  emailKind?: 'outreach' | 'reply';
}) {
  const { send } = useUiAction();
  const { message, modal } = App.useApp();
  const { role } = useWorkspace();
  const canWrite = !['VIEWER', 'REVIEWER'].includes(role);
  const status = props.status ?? 'DRAFT';
  const isChinese = (props.language ?? '').toLowerCase().startsWith('zh');
  const editable = canWrite && status === 'DRAFT' && isChinese;
  const [editing, setEditing] = useState(false);
  const [draftBody, setDraftBody] = useState(props.body ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const [emailSent, setEmailSent] = useState(false);

  // replaceBlockId 原地刷新草稿正文后同步编辑器草稿态（非编辑中时）
  useEffect(() => {
    if (!editing) setDraftBody(props.body ?? '');
  }, [props.body, editing]);

  const act = async (action: string, payload?: Record<string, unknown>) => {
    if (!props.draftId || busy) return;
    setBusy(action);
    const ok = await send(action, {
      draftId: props.draftId,
      ...(props.customerName ? { customerName: props.customerName } : {}),
      ...payload,
    });
    if (ok) {
      if (action === 'mark-copied') await copyBody();
      if (action === 'edit-draft') {
        setEditing(false);
        message.success('修改已提交');
      }
    }
    setBusy(null);
  };

  const copyBody = async () => {
    try {
      await navigator.clipboard.writeText(props.body ?? '');
      message.success('草稿正文已复制到剪贴板');
    } catch {
      message.warning('复制失败，请手动选择正文复制');
    }
  };

  return (
    <BlockShell
      title={props.purpose ? `${props.purpose}草稿` : '触达草稿'}
      extra={
        <span className="rg-draft-head-extra">
          {asText(props.channelType) ? <span className="rg-tag rg-tag-soft">{asText(props.channelType)}</span> : null}
          {props.language ? <span className="rg-tag rg-tag-soft">{languageZh(props.language)}</span> : null}
          {typeof props.version === 'number' && props.version > 0 ? <span className="rg-content-version">v{props.version}</span> : null}
          <span className={`rg-draft-status rg-draft-${status.toLowerCase()}`}>
            {emailSent ? '已发送' : (DRAFT_STATUS_ZH[status] ?? status)}
          </span>
        </span>
      }
    >
      <div className="rg-draft">
        {props.customerName || props.createdAt ? (
          <div className="rg-draft-to">
            {props.customerName ? `发送至：${props.customerName}` : ''}
            {props.createdAt ? `${props.customerName ? ' · ' : ''}创建于 ${formatMaybeTime(props.createdAt)}` : ''}
          </div>
        ) : null}
        {props.subject ? (
          <div className="rg-draft-subject">
            <MailOutlined /> {props.subject}
          </div>
        ) : null}
        <WarningLines warnings={props.warnings} />
        {editing ? (
          <textarea
            className="rg-draft-editor"
            value={draftBody}
            rows={Math.min(14, Math.max(6, draftBody.split('\n').length + 1))}
            onChange={(event) => setDraftBody(event.target.value)}
          />
        ) : (
          <div className={`rg-draft-body${editable ? '' : ' rg-draft-body-readonly'}`}>{props.body ?? ''}</div>
        )}
        {!isChinese && status === 'DRAFT' ? (
          <p className="rg-draft-hint">目标语言稿件只读；如需调整，请在对话中说明修改方向，助手会重新起草。</p>
        ) : null}
        {asTextList(props.rationale).length > 0 ? (
          <div className="rg-draft-rationale">
            <span className="rg-section-label">生成依据</span>
            <ul className="rg-plain-list">
              {asTextList(props.rationale).map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <BasisDetail draftId={props.draftId} basis={props.basis} />
        <div className="rg-action-bar">
          {status === 'DRAFT' && role !== 'VIEWER' ? (
            <>
              {editing ? (
                <>
                  <button
                    type="button"
                    className="rg-btn rg-btn-primary"
                    disabled={busy !== null}
                    onClick={() => void act('edit-draft', { body: draftBody })}
                  >
                    {busy === 'edit-draft' ? '正在提交…' : '提交修改'}
                  </button>
                  <button
                    type="button"
                    className="rg-btn"
                    disabled={busy !== null}
                    onClick={() => {
                      setEditing(false);
                      setDraftBody(props.body ?? '');
                    }}
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="rg-btn rg-btn-primary" disabled={busy !== null} onClick={() => void act('review-draft')}>
                    <CheckOutlined /> {busy === 'review-draft' ? '正在复核…' : '复核通过'}
                  </button>
                  {editable ? (
                    <button type="button" className="rg-btn" disabled={busy !== null} onClick={() => setEditing(true)}>
                      <EditOutlined /> 编辑中文稿
                    </button>
                  ) : null}
                </>
              )}
            </>
          ) : null}
          {status === 'COPIED' && canWrite && !isChinese && (
            <button
              type="button"
              className="rg-btn rg-btn-primary"
              disabled={!!busy}
              onClick={() => {
                modal.confirm({
                  title: '登记站外发送',
                  content: '确认已在站外发送此稿？登记后会写入客户会话，作为后续跟进的依据。',
                  okText: '确认已发送',
                  cancelText: '取消',
                  onOk: () => void act('mark-executed'),
                });
              }}
            >
              我已在站外发送
            </button>
          )}
          {status === 'REVIEWED' && !canWrite && <p>交给运营或管理员确认发送。</p>}
          {status === 'REVIEWED' && canWrite && !isChinese && !emailSent ? (
            <>
              {props.draftId && props.emailKind && !isChinese ? (
                <ReviewedEmailButton kind={props.emailKind} draftId={props.draftId} onSent={() => setEmailSent(true)} />
              ) : null}
              <button type="button" className="rg-btn rg-btn-primary" disabled={busy !== null} onClick={() => void act('mark-copied')}>
                <CopyOutlined /> {busy === 'mark-copied' ? '正在核对…' : '复制正文到站外发送'}
              </button>
              <button
                type="button"
                className="rg-btn"
                disabled={!!busy}
                onClick={() => {
                  modal.confirm({
                    title: '登记站外发送',
                    content: '确认已在站外发送此稿？登记后会写入客户会话，作为后续跟进的依据。',
                    okText: '确认已发送',
                    cancelText: '取消',
                    onOk: () => void act('mark-executed'),
                  });
                }}
              >
                我已在站外发送
              </button>
            </>
          ) : null}
        </div>
      </div>
    </BlockShell>
  );
}

/* ---------- FollowUpList ---------- */
type FollowUp = {
  followUpId?: string;
  customerName?: string;
  dueAt?: string;
  suggestedAction?: string;
  status?: 'pending' | 'done' | 'overdue';
  note?: string;
};

function FollowUpRow({ item }: { item: FollowUp }) {
  const { send } = useUiAction();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(item.status === 'done');
  const status = done ? 'done' : (item.status ?? 'pending');

  const complete = async () => {
    if (!item.followUpId || busy) return;
    setBusy(true);
    const ok = await send('complete-followup', { followUpId: item.followUpId });
    if (ok) setDone(true);
    setBusy(false);
  };

  return (
    <li className={`rg-follow rg-follow-${status}`}>
      <span className="rg-follow-due">
        <ClockCircleOutlined />
        {formatMaybeTime(item.dueAt) || '待定'}
        {status === 'overdue' ? <em className="rg-overdue-mark">已逾期</em> : null}
      </span>
      <div className="rg-follow-main">
        <strong>{item.customerName ?? '客户'}</strong>
        {item.suggestedAction ? <p>{item.suggestedAction}</p> : null}
        {item.note ? <small>{item.note}</small> : null}
      </div>
      {status === 'done' ? (
        <span className="rg-follow-done">已完成</span>
      ) : (
        <button type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={() => void complete()}>
          {busy ? '处理中…' : '标记完成'}
        </button>
      )}
    </li>
  );
}

export function FollowUpListBlock(props: { followUps?: FollowUp[]; title?: string }) {
  const followUps = props.followUps ?? [];
  return (
    <BlockShell title={props.title ?? '跟进任务'}>
      <ul className="rg-follow-list">
        {followUps.map((item, index) => (
          <FollowUpRow key={item.followUpId ?? index} item={item} />
        ))}
      </ul>
    </BlockShell>
  );
}

/* ---------- TaskChecklist ---------- */
type Task = {
  id?: string;
  label?: string;
  done?: boolean;
  detail?: string;
  /** 扩展：商机/客户协同任务实体 id（存在则走 decide-opportunity-task 决策）。 */
  taskId?: string;
  /** 扩展：任务状态机（TODO / IN_PROGRESS / DONE / CANCELLED 或中文）。 */
  status?: string;
  /** 扩展：任务类型机器码（DECISION_CHAIN_ENRICH 等）。 */
  type?: string;
  /** 扩展：到期时间。 */
  dueAt?: string;
  /** 扩展：显式决策按钮配置（覆盖默认 完成/取消）。 */
  decisions?: unknown;
  /** 扩展：完成结果/备注（schema，随决策回传）。 */
  result?: string;
};

/** 协同任务类型 → 中文。 */
const TASK_TYPE_ZH: Record<string, string> = {
  DECISION_CHAIN_ENRICH: '决策链补全',
  TECHNICAL_REVIEW: '技术复核',
  COMMERCIAL_REVIEW: '商务复核',
  DOCUMENT_PREP: '单证准备',
  MEETING_PREP: '会议准备',
  COMPANY_REVIEW: '企业核验',
  CONTACT_ENRICH: '联系人补全',
  CHANNEL_VERIFY: '渠道核验',
  OUTREACH_PREP: '触达准备',
};

function TaskRow({ task, index, completeAction }: { task: Task; index: number; completeAction?: string }) {
  const { send } = useUiAction();
  const [done, setDone] = useState(Boolean(task.done));
  const [busy, setBusy] = useState(false);
  const [localDecision, setLocalDecision] = useState<string | null>(null);

  const machineStatus = asText(task.status)?.toUpperCase();
  const explicitButtons = normalizeDecisions(task.decisions);
  // 实体任务模式：schema 契约 completeAction（如 decide-opportunity-task）优先；
  // 无契约时按防御性标记兜底（显式 decisions / taskId / 类型 / TODO 状态码）。
  const actionName = asText(completeAction) ?? 'decide-opportunity-task';
  const isEntityTask =
    Boolean(asText(completeAction)) ||
    explicitButtons.length > 0 ||
    Boolean(asText(task.taskId)) ||
    Boolean(asText(task.type)) ||
    machineStatus === 'TODO' ||
    machineStatus === 'IN_PROGRESS';
  const entityId = asText(task.id) ?? asText(task.taskId);
  const settled: 'DONE' | 'CANCELLED' | null =
    done || machineStatus === 'DONE' || localDecision === 'DONE'
      ? 'DONE'
      : machineStatus === 'CANCELLED' || localDecision === 'CANCELLED'
        ? 'CANCELLED'
        : null;

  const toggle = async () => {
    if (busy || done) return;
    setBusy(true);
    const ok = await send('complete-task', { taskId: task.id ?? String(index), label: task.label });
    if (ok) setDone(true);
    setBusy(false);
  };

  const decide = async (decision: string): Promise<boolean> => {
    if (!entityId) return false;
    const ok = await send(actionName, { taskId: entityId, decision, ...(asText(task.result) ? { result: asText(task.result) } : {}) });
    if (ok) {
      const upper = decision.toUpperCase();
      if (upper === 'DONE') setDone(true);
      if (upper === 'DONE' || upper === 'CANCELLED') setLocalDecision(upper);
    }
    return ok;
  };

  if (isEntityTask && entityId) {
    const buttons =
      explicitButtons.length > 0
        ? explicitButtons
        : [
            { decision: 'DONE', label: '完成', style: 'primary' as const },
            { decision: 'CANCELLED', label: '取消' },
          ];
    return (
      <li
        className={`rg-task rg-task-entity${settled === 'DONE' ? ' rg-task-done' : ''}${settled === 'CANCELLED' ? ' rg-task-cancelled' : ''}`}
      >
        <div className="rg-task-entity-main">
          <div className="rg-task-entity-line">
            <span className="rg-task-label">{task.label ?? ''}</span>
            {asText(task.type) ? (
              <span className="rg-tag rg-tag-soft">{TASK_TYPE_ZH[asText(task.type) ?? ''] ?? asText(task.type)}</span>
            ) : null}
          </div>
          <div className="rg-task-entity-meta">
            {task.dueAt ? <span>到期 {formatMaybeTime(task.dueAt)}</span> : null}
            {task.detail ? <span>{task.detail}</span> : null}
          </div>
        </div>
        {settled ? (
          <span className={`rg-task-state rg-task-state-${settled.toLowerCase()}`}>{settled === 'DONE' ? '已完成' : '已取消'}</span>
        ) : (
          <DecisionButtons buttons={buttons} fire={decide} />
        )}
      </li>
    );
  }

  return (
    <li className={`rg-task${done ? ' rg-task-done' : ''}`}>
      <label>
        <input type="checkbox" checked={done} disabled={done || busy} onChange={() => void toggle()} />
        <span className="rg-task-label">{task.label ?? ''}</span>
      </label>
      {task.detail ? <small className="rg-task-detail">{task.detail}</small> : null}
    </li>
  );
}

export function TaskChecklistBlock(props: { title?: string; tasks?: Task[]; completeAction?: string }) {
  const tasks = props.tasks ?? [];
  return (
    <BlockShell title={props.title ?? '任务清单'}>
      <ul className="rg-task-list">
        {tasks.map((task, index) => (
          <TaskRow key={task.taskId ?? task.id ?? index} task={task} index={index} completeAction={props.completeAction} />
        ))}
      </ul>
    </BlockShell>
  );
}
