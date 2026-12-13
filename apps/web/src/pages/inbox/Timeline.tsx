import { parseMessage } from '../../api/inbox';
import { apiRequest } from '../../api/client';
/**
 * 沟通时间线：中英文对照、方向、渠道、时间。
 * 默认正序（最早的在上），可切换倒序；消息超过 6 条时较早的折叠收起。
 * 本地回声（服务端读取未落地）以「待同步」如实标注。
 */
import { useMemo, useState } from 'react';
import type { InboxMessage } from '../../api/inbox';
import { formatFullTime } from '../../utils/time';
import { channelZh, directionZh } from './inbox-common';

const COLLAPSE_THRESHOLD = 6;
const RECENT_COUNT = 4;
const DUPLICATE_WINDOW_MS = 30 * 60 * 1000;

type TimelineMessage = InboxMessage & {
  duplicateCount?: number;
  duplicateTimes?: string[];
  duplicateMessages?: InboxMessage[];
};

function formatTimelineTime(input: string): string {
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return input;
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return time;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() && date.getMonth() === yesterday.getMonth() && date.getDate() === yesterday.getDate();
  if (isYesterday) return `昨天 ${time}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

function normalizeDuplicateText(message: InboxMessage): string {
  return (message.chineseText || message.originalText).replace(/\s+/g, ' ').trim().toLowerCase();
}

function formatDuplicateRange(times: string[]): string {
  const formatted = times.map(formatTimelineTime);
  if (formatted.length <= 2) return formatted.join('、');
  const first = formatted[0]!;
  const last = formatted[formatted.length - 1]!;
  const firstParts = first.split(' ');
  const lastParts = last.split(' ');
  if (firstParts.length === 1 && lastParts.length === 1) return `${first}–${last}`;
  if (firstParts.length > 1 && firstParts[0] === lastParts[0]) return `${firstParts[0]} ${firstParts[1]}–${lastParts[1]}`;
  return `${first} 至 ${last}`;
}

function consolidateExactDuplicates(messages: InboxMessage[]): TimelineMessage[] {
  const out: TimelineMessage[] = [];
  const byKey = new Map<string, TimelineMessage & { lastDuplicateTime: number }>();
  for (const message of [...messages].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))) {
    const text = normalizeDuplicateText(message);
    const at = Date.parse(message.occurredAt);
    const key = [message.direction, message.channelType, text].join('|');
    const existing = text ? byKey.get(key) : undefined;
    if (existing && Number.isFinite(at) && at - existing.lastDuplicateTime <= DUPLICATE_WINDOW_MS) {
      existing.duplicateCount = (existing.duplicateCount ?? 1) + 1;
      existing.duplicateTimes = [...(existing.duplicateTimes ?? [existing.occurredAt]), message.occurredAt];
      existing.duplicateMessages = [...(existing.duplicateMessages ?? [{ ...existing }]), message];
      existing.lastDuplicateTime = at;
      continue;
    }
    const copy: TimelineMessage & { lastDuplicateTime: number } = { ...message, lastDuplicateTime: Number.isFinite(at) ? at : 0 };
    byKey.set(key, copy);
    out.push(copy);
  }
  return out;
}

function MessageCard({ message }: { message: TimelineMessage }) {
  const [showOriginal, setShowOriginal] = useState(false);
  const inbound = message.direction !== 'OUTBOUND';
  const chinese = message.chineseText || message.originalText;
  const hasDistinctOriginal = Boolean(message.originalText) && message.originalText !== chinese;
  return (
    <article className={`inbox-msg ${inbound ? 'inbox-msg-in' : 'inbox-msg-out'}`}>
      <header className="inbox-msg-meta">
        <span className="inbox-msg-direction">{directionZh(message.direction)}</span>
        {message.channelType ? <span className="inbox-msg-channel">{channelZh(message.channelType)}</span> : null}
        {message.pending ? <span className="inbox-msg-pending">待同步</span> : null}
        <time dateTime={message.occurredAt} title={formatFullTime(message.occurredAt)}>
          {formatTimelineTime(message.occurredAt)}
        </time>
      </header>
      <p className="inbox-msg-text">{chinese || '（无文本内容）'}</p>
      {(message.duplicateCount ?? 1) > 1 ? (
        <details className="inbox-msg-dup-details">
          <summary>
            同一内容在 {formatDuplicateRange(message.duplicateTimes ?? [message.occurredAt])} 重复记录 {message.duplicateCount} 次
          </summary>
          <ul>
            {(message.duplicateMessages ?? [message]).map((copy) => (
              <li key={copy.id}>
                <time>{formatFullTime(copy.occurredAt)}</time>
                <span>{copy.origin || '未知来源'}</span>
                {copy.externalReference ? <code>{copy.externalReference}</code> : <code>{copy.id.slice(0, 8)}</code>}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {hasDistinctOriginal ? (
        <div className="inbox-msg-original">
          {showOriginal ? (
            <>
              <p lang="en">{message.originalText}</p>
              <button type="button" className="inbox-text-action" onClick={() => setShowOriginal(false)}>
                收起原文
              </button>
            </>
          ) : (
            <button type="button" className="inbox-text-action" onClick={() => setShowOriginal(true)}>
              查看原文
            </button>
          )}
        </div>
      ) : null}
    </article>
  );
}

export function Timeline({
  messages,
  total = 0,
  customerId,
  probing,
}: {
  messages: InboxMessage[];
  total?: number;
  customerId?: string;
  /** 服务端是否提供消息读取；false 时如实说明读取未落地而非「没有消息」。 */
  readAvailable: boolean;
  probing: boolean;
}) {
  const [reversed, setReversed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const [older, setOlder] = useState<InboxMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const rawRows = useMemo(() => Array.from(new Map([...older, ...messages].map((row) => [row.id, row])).values()), [older, messages]);
  const rows = useMemo(() => consolidateExactDuplicates(rawRows), [rawRows]);
  const mergedDuplicateCount = rawRows.length - rows.length;
  const loadEarlier = async () => {
    if (!customerId || !rows[0] || loading) return;
    setLoading(true);
    setError('');
    try {
      const data = await apiRequest<{ messages: unknown[] }>('/customers/' + customerId + '/messages?before=' + rows[0].id);
      const added = data.messages.map((row) => parseMessage(row, customerId)).filter((m): m is InboxMessage => !!m);
      if (!added.length) throw new Error('往来记录已变化，请刷新');
      // 自动收件可能让原先第 50 条滑出首页。保留已加载的记录，按服务端编号去重。
      setOlder((current) =>
        Array.from(new Map([...added, ...current, ...messages.filter((m) => !m.pending)].map((m) => [m.id, m])).values()),
      );
      setExpanded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取失败，请重试');
    } finally {
      setLoading(false);
    }
  };
  const ordered = useMemo(() => {
    const sorted = [...rows];
    if (reversed) sorted.reverse();
    return sorted;
  }, [rows, reversed]);

  if (probing && !messages.length) {
    return (
      <div className="context-skeleton">
        <span />
        <span />
        <span />
      </div>
    );
  }

  if (!messages.length) {
    return (
      <div className="inbox-timeline-empty">
        <p>还没有往来。可录入第一条消息、上传截图，或连接企业邮箱同步来信。</p>
      </div>
    );
  }

  // 折叠逻辑：超过阈值时收起较早的（不渲染），保留靠新的 RECENT_COUNT 条可见；展开后 visible 即全量。
  const foldable = ordered.length > COLLAPSE_THRESHOLD && !expanded;
  const hiddenCount = foldable ? ordered.length - RECENT_COUNT : 0;
  const visible = foldable ? (reversed ? ordered.slice(0, RECENT_COUNT) : ordered.slice(hiddenCount)) : ordered;

  const foldButton = foldable ? (
    <button type="button" className="inbox-fold" onClick={() => setExpanded(true)}>
      展开更早的 {hiddenCount} 条往来
    </button>
  ) : null;

  return (
    <div className="inbox-timeline">
      <div className="inbox-timeline-tools">
        <span className="inbox-timeline-count">
          共 {Math.max(total, rawRows.length)} 条往来 · 已加载 {rawRows.length} 条
          {mergedDuplicateCount > 0 ? ` · 合并展示重复 ${mergedDuplicateCount} 条` : ''}
        </span>
        {total > rawRows.length && customerId && (
          <button type="button" disabled={loading} className="inbox-text-action" onClick={loadEarlier}>
            {loading ? '正在加载…' : '加载更早的往来'}
          </button>
        )}
        {error && <small role="alert">{error}</small>}
        <button type="button" className="inbox-text-action" aria-pressed={reversed} onClick={() => setReversed((value) => !value)}>
          {reversed ? '正序查看' : '倒序查看'}
        </button>
      </div>
      {!reversed ? (
        <>
          {foldButton}
          {visible.map((message) => (
            <MessageCard key={message.id} message={message} />
          ))}
        </>
      ) : (
        <>
          {visible.map((message) => (
            <MessageCard key={message.id} message={message} />
          ))}
          {foldButton}
        </>
      )}
    </div>
  );
}
