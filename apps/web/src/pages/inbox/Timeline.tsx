/**
 * 邮件中心单证信笺式双语往来阅读器（Timeline）：
 * - 去“箱中套箱”设计：每封邮件单层清透排版，中文译文作为主阅读正文，外语原文以极细虚线静默附于下方；
 * - 支持「双语 / 译文 / 原文」三态切换、单封与批量 AI 翻译、单封快捷回复与重复往来折叠；
 * - 严格按渠道展示收发身份（邮件显示邮箱，社媒/即时通讯显示渠道名）。
 */
import { RollbackOutlined, TranslationOutlined } from '@ant-design/icons';
import { App, Button } from 'antd';
import { useMemo, useState } from 'react';
import { apiRequest } from '../../api/client';
import { parseMessage, type InboxMessage } from '../../api/inbox';
import { parseBilingualMail, translateCustomerMessages } from '../../api/mail-center';
import { formatFullTime } from '../../utils/time';
import { channelZh } from './inbox-common';

const COLLAPSE_THRESHOLD = 8;
const RECENT_COUNT = 5;
const DUPLICATE_WINDOW_MS = 30 * 60 * 1000;

export type ReadingMode = 'bilingual' | 'zh' | 'original';

type TimelineMessage = InboxMessage & {
  duplicateCount?: number;
  duplicateTimes?: string[];
  duplicateMessages?: InboxMessage[];
};

const ORIGIN_ZH: Record<string, string> = {
  SMTP_API: '企业邮箱',
  IMAP_SYNC: '收件同步',
  ZOHO_API: 'Zoho',
  ZOHO_API_SYNC: 'Zoho 收信',
  AUTOPILOT_AUTO: '托管发出',
  MANUAL_IMPORT: '手动导入',
  SCREENSHOT_OCR: '截图识别',
};

function originZh(origin: string): string {
  if (!origin) return '';
  return ORIGIN_ZH[origin] ?? '';
}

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
  return (message.originalText || message.chineseText).replace(/\s+/g, ' ').trim().toLowerCase();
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

function MailMessageCard({
  message,
  readingMode,
  customerName,
  customerEmail,
  senderEmail,
  canTranslate,
  translatingId,
  onTranslateOne,
  onQuickReply,
}: {
  message: TimelineMessage;
  readingMode: ReadingMode;
  customerName?: string;
  customerEmail?: string;
  senderEmail?: string | null;
  canTranslate: boolean;
  translatingId: string;
  onTranslateOne: (messageId: string, force?: boolean) => void;
  onQuickReply?: (subject: string | null) => void;
}) {
  const inbound = message.direction !== 'OUTBOUND';
  const parsed = useMemo(() => parseBilingualMail(message), [message]);
  const isTranslating = translatingId === message.id;
  const originLabel = originZh(message.origin);
  const subjectPrimary =
    readingMode === 'original' ? parsed.originalSubject || parsed.chineseSubject : parsed.chineseSubject || parsed.originalSubject;
  const subjectSecondary =
    readingMode === 'bilingual' && parsed.chineseSubject && parsed.originalSubject && parsed.chineseSubject !== parsed.originalSubject
      ? parsed.originalSubject
      : null;

  const isEmailChannel = !message.channelType || message.channelType === 'EMAIL';
  const chLabel = channelZh(message.channelType || 'EMAIL');
  const actorName = inbound ? customerName || '客户' : '我方';
  const actorDetail = isEmailChannel ? (inbound ? customerEmail || '' : senderEmail || '') : chLabel;

  const canSingleTranslate = canTranslate && !message.pending && !parsed.isPredominantlyChinese;
  const showRetranslate = canSingleTranslate && !parsed.needsTranslation && inbound;

  return (
    <article className={`mc-letter ${inbound ? 'is-inbound' : 'is-outbound'}`}>
      <header className="mc-letter-head">
        <div className="mc-letter-who">
          <span className={`mc-who-dot ${inbound ? 'is-in' : 'is-out'}`} aria-hidden="true" />
          <strong className={`mc-who-name ${inbound ? 'is-in' : ''}`}>{actorName}</strong>
          {actorDetail ? <span className="mc-who-detail">{actorDetail}</span> : null}
          {isEmailChannel ? <span className="mc-who-meta">邮件</span> : null}
          {originLabel ? <span className="mc-who-meta">{originLabel}</span> : null}
          {message.pending ? <span className="mc-who-pending">待同步</span> : null}
        </div>

        <div className="mc-letter-actions">
          {canSingleTranslate && parsed.needsTranslation ? (
            <button
              type="button"
              className="mc-letter-btn is-accent"
              disabled={Boolean(translatingId)}
              onClick={() => onTranslateOne(message.id, false)}
            >
              <TranslationOutlined />
              <span>{isTranslating ? '翻译中…' : '译为中文'}</span>
            </button>
          ) : showRetranslate ? (
            <button
              type="button"
              className="mc-letter-btn is-subtle"
              disabled={Boolean(translatingId)}
              onClick={() => onTranslateOne(message.id, true)}
            >
              {isTranslating ? '翻译中…' : '重译'}
            </button>
          ) : null}
          {inbound && onQuickReply ? (
            <button
              type="button"
              className="mc-letter-btn is-subtle"
              onClick={() => onQuickReply(parsed.originalSubject || parsed.chineseSubject)}
            >
              <RollbackOutlined />
              <span>回复</span>
            </button>
          ) : null}
          <time className="mc-mail-time mc-tabular" dateTime={message.occurredAt} title={formatFullTime(message.occurredAt)}>
            {formatTimelineTime(message.occurredAt)}
          </time>
        </div>
      </header>

      {subjectPrimary ? (
        <div className="mc-letter-subject">
          <strong>{subjectPrimary}</strong>
          {subjectSecondary ? <span>{subjectSecondary}</span> : null}
        </div>
      ) : null}

      <div className="mc-letter-body">
        {readingMode === 'bilingual' ? (
          parsed.hasDistinctChinese ? (
            <>
              <p className="mc-mail-text">{parsed.chineseBody || '（无中文内容）'}</p>
              <p className="mc-letter-orig">{parsed.originalBody || '（无原文内容）'}</p>
            </>
          ) : parsed.needsTranslation ? (
            <>
              <p className="mc-mail-text">{parsed.originalBody || '（无文本内容）'}</p>
              {canSingleTranslate ? (
                <div className="mc-letter-untranslated">
                  <span>外语原文尚未翻译</span>
                  <button
                    type="button"
                    className="inbox-text-action"
                    disabled={Boolean(translatingId)}
                    onClick={() => onTranslateOne(message.id, false)}
                  >
                    {isTranslating ? '翻译中…' : '立即译为中文'}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <p className="mc-mail-text">{parsed.chineseBody || parsed.originalBody || '（无文本内容）'}</p>
          )
        ) : readingMode === 'zh' ? (
          parsed.needsTranslation ? (
            <>
              <p className="mc-mail-text">{parsed.originalBody || '（无文本内容）'}</p>
              {canSingleTranslate ? (
                <div className="mc-letter-untranslated">
                  <span>尚无中文译文</span>
                  <button
                    type="button"
                    className="inbox-text-action"
                    disabled={Boolean(translatingId)}
                    onClick={() => onTranslateOne(message.id, false)}
                  >
                    {isTranslating ? '翻译中…' : '立即翻译'}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <p className="mc-mail-text">{parsed.chineseBody || parsed.originalBody || '（无文本内容）'}</p>
          )
        ) : (
          <p className="mc-mail-text">{parsed.originalBody || parsed.chineseBody || '（无文本内容）'}</p>
        )}
      </div>

      {(message.duplicateCount ?? 1) > 1 ? (
        <details className="inbox-msg-dup-details">
          <summary>
            同内容在 {formatDuplicateRange(message.duplicateTimes ?? [message.occurredAt])} 重复记录 {message.duplicateCount} 次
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
    </article>
  );
}

export function Timeline({
  messages,
  total = 0,
  customerId,
  customerName,
  customerEmail,
  senderEmail,
  probing,
  canTranslate = true,
  onTranslated,
  onQuickReply,
}: {
  messages: InboxMessage[];
  total?: number;
  customerId?: string;
  customerName?: string;
  customerEmail?: string;
  senderEmail?: string | null;
  readAvailable: boolean;
  probing: boolean;
  canTranslate?: boolean;
  onTranslated?: (items: Array<{ id: string; chineseText: string }>) => void;
  onQuickReply?: (subject: string | null) => void;
}) {
  const { message: feedback } = App.useApp();
  const [reversed, setReversed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [readingMode, setReadingMode] = useState<ReadingMode>('bilingual');

  const [older, setOlder] = useState<InboxMessage[]>([]);
  const [localTranslations, setLocalTranslations] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [translatingId, setTranslatingId] = useState('');
  const [batchTranslating, setBatchTranslating] = useState(false);
  const [error, setError] = useState('');

  const rawRows = useMemo(() => {
    const merged = Array.from(new Map([...older, ...messages].map((row) => [row.id, row])).values());
    return merged.map((row) => (localTranslations[row.id] ? { ...row, chineseText: localTranslations[row.id]! } : row));
  }, [older, messages, localTranslations]);

  const rows = useMemo(() => consolidateExactDuplicates(rawRows), [rawRows]);
  const mergedDuplicateCount = rawRows.length - rows.length;
  const untranslatedCount = useMemo(() => rows.filter((m) => !m.pending && parseBilingualMail(m).needsTranslation).length, [rows]);

  const loadEarlier = async () => {
    if (!customerId || !rows[0] || loading) return;
    setLoading(true);
    setError('');
    try {
      const data = await apiRequest<{ messages: unknown[] }>('/customers/' + customerId + '/messages?before=' + rows[0].id);
      const added = data.messages.map((row) => parseMessage(row, customerId)).filter((m): m is InboxMessage => !!m);
      if (!added.length) throw new Error('往来记录已变化，请刷新');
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

  const applyTranslatedItems = (items: Array<{ id: string; chineseText: string }>) => {
    if (!items.length) return;
    setLocalTranslations((prev) => {
      const next = { ...prev };
      for (const item of items) next[item.id] = item.chineseText;
      return next;
    });
    onTranslated?.(items);
  };

  const handleTranslateOne = async (messageId: string, force = false) => {
    if (!customerId || translatingId || batchTranslating) return;
    setTranslatingId(messageId);
    try {
      const res = await translateCustomerMessages(customerId, { messageId, force });
      applyTranslatedItems(res.items);
      if (res.translatedCount > 0) feedback.success('已译为中文');
    } catch (e) {
      feedback.error(e instanceof Error ? e.message : '邮件翻译失败');
    } finally {
      setTranslatingId('');
    }
  };

  const handleTranslateAll = async () => {
    if (!customerId || batchTranslating || translatingId) return;
    setBatchTranslating(true);
    try {
      const res = await translateCustomerMessages(customerId, { force: false });
      applyTranslatedItems(res.items);
      if (res.translatedCount > 0) {
        feedback.success(`已完成 ${res.translatedCount} 封外语往来中文翻译`);
      } else {
        feedback.info('当前所有往来均已有中文译文');
      }
    } catch (e) {
      feedback.error(e instanceof Error ? e.message : '批量翻译失败');
    } finally {
      setBatchTranslating(false);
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
      <div className="mc-thread-empty-note">
        <p>暂无往来记录</p>
        <span>可在下方直接输入中文由 AI 生成首封开发信，或点击顶部「同步收件箱」拉取来信。</span>
      </div>
    );
  }

  const foldable = ordered.length > COLLAPSE_THRESHOLD && !expanded;
  const hiddenCount = foldable ? ordered.length - RECENT_COUNT : 0;
  const visible = foldable ? (reversed ? ordered.slice(0, RECENT_COUNT) : ordered.slice(hiddenCount)) : ordered;

  const foldButton = foldable ? (
    <button type="button" className="inbox-fold" onClick={() => setExpanded(true)}>
      展开更早的 {hiddenCount} 封往来
    </button>
  ) : null;

  return (
    <div className="mc-thread-list">
      <div className="mc-thread-bar">
        <div className="mc-thread-bar-left">
          <span className="mc-thread-count mc-tabular">
            {rows.length} 条往来
            {mergedDuplicateCount > 0 ? `（已合并 ${mergedDuplicateCount} 条重复）` : ''}
          </span>
          {total > rawRows.length && customerId ? (
            <button type="button" disabled={loading} className="inbox-text-action" onClick={loadEarlier}>
              {loading ? '加载中…' : '加载更早'}
            </button>
          ) : null}
          {error ? <small role="alert">{error}</small> : null}
        </div>

        <div className="mc-thread-bar-right">
          {untranslatedCount > 0 && customerId && canTranslate ? (
            <Button
              size="small"
              type="text"
              className="mc-translate-all-btn"
              icon={<TranslationOutlined />}
              loading={batchTranslating}
              disabled={Boolean(translatingId)}
              onClick={() => void handleTranslateAll()}
            >
              译全部未译 ({untranslatedCount})
            </Button>
          ) : null}

          <div className="mc-mode-switch" role="group" aria-label="邮件阅读模式">
            {(
              [
                ['bilingual', '双语'],
                ['zh', '译文'],
                ['original', '原文'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={readingMode === key ? 'is-active' : ''}
                aria-pressed={readingMode === key}
                onClick={() => setReadingMode(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <button type="button" className="inbox-text-action" aria-pressed={reversed} onClick={() => setReversed((value) => !value)}>
            {reversed ? '正序' : '倒序'}
          </button>
        </div>
      </div>

      {!reversed ? (
        <>
          {foldButton}
          {visible.map((message) => (
            <MailMessageCard
              key={message.id}
              message={message}
              readingMode={readingMode}
              customerName={customerName}
              customerEmail={customerEmail}
              senderEmail={senderEmail}
              canTranslate={canTranslate && Boolean(customerId)}
              translatingId={translatingId}
              onTranslateOne={(id, force) => void handleTranslateOne(id, force)}
              onQuickReply={onQuickReply}
            />
          ))}
        </>
      ) : (
        <>
          {visible.map((message) => (
            <MailMessageCard
              key={message.id}
              message={message}
              readingMode={readingMode}
              customerName={customerName}
              customerEmail={customerEmail}
              senderEmail={senderEmail}
              canTranslate={canTranslate && Boolean(customerId)}
              translatingId={translatingId}
              onTranslateOne={(id, force) => void handleTranslateOne(id, force)}
              onQuickReply={onQuickReply}
            />
          ))}
          {foldButton}
        </>
      )}
    </div>
  );
}
