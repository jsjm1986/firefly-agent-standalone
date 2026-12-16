import { WhatsAppAccounts } from '../workbench/WhatsAppAccounts';
import { useBench } from '../workbench/state';
/**
 * 邮件中心（/inbox）：简洁优雅高效的 B2B 外贸邮件收发与双语回复工作台。
 *
 * 布局结构（统一暖白纸面 + 1px 极细纵线分栏）：
 * - 顶部：紧凑主标题 + 36px 邮箱状态细带（发件账号/配额/同步/绑定/写新邮件）；
 * - 左栏：搜索 + 仅邮件切换 + 3×2 极简邮件夹 + 3 行清爽客户列表（极简圆点状态，去 Tag 堆砌）；
 * - 中栏：精简客户头（含右栏收起开关）+ 单证信笺式双语往来阅读器 + 底部直写中文快捷回复栏 / 可展开双语编辑器；
 * - 右栏：双 Tab（客户速览 / AI 档案与情报），支持一键收起拓宽阅读写信区。
 */
import {
  CheckCircleOutlined,
  EditOutlined,
  FileTextOutlined,
  InboxOutlined,
  MailOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
  TranslationOutlined,
  UpOutlined,
} from '@ant-design/icons';
import { App, Button, Drawer, Input, Select } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { OutreachSequenceRecord } from '@firefly/shared';
import { useWorkspace, conversationUrl } from '../WorkspaceScope';
import {
  loadInboxData,
  type ImportMessageLine,
  type InboxConversation,
  type InboxCustomer,
  type InboxData,
  type InboxMessage,
} from '../api/inbox';
import {
  getMailCenterStatus,
  mailPreviewSnippet,
  reconcileConversationState,
  type MailCenterEmailChannel,
  type MailCenterStatus,
} from '../api/mail-center';
import { formatSmartTime } from '../utils/time';
import { asArray, asString, isRecord, pick } from '../utils/parse';
import { ContactPreference } from './inbox/ContactPreference';
import { ImportDrawer } from './inbox/ImportDrawer';
import { OpsPanel, ChannelDialog, CustomerEditDialog, MemoryDialog, memberNameOf } from './inbox/OpsPanel';
import { Timeline } from './inbox/Timeline';
import { InboxReplyDrafts, type ComposerDraftPayload } from './inbox/InboxEmail';
import { MailCenterBar } from './inbox/MailCenterBar';
import { MailComposer } from './inbox/MailComposer';
import { CONVERSATION_STATE_ZH, channelZh, customerDisplayName, mergeMessageSources } from './inbox/inbox-common';
import { PageShell } from './PageShell';

type FolderKey = 'all' | 'inbox' | 'reply' | 'sent' | 'drafts' | 'closed';

const FOLDER_TABS: Array<{ key: FolderKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'inbox', label: '收件箱' },
  { key: 'reply', label: '待回复' },
  { key: 'sent', label: '已发' },
  { key: 'drafts', label: '草稿' },
  { key: 'closed', label: '停联' },
];

function followUpDueSet(data: InboxData | null): Set<string> {
  const due = new Set<string>();
  if (!data) return due;
  const now = Date.now();
  for (const plan of data.followUps) {
    if (plan.status !== 'OPEN' || plan.reason === 'REPLY_ACTION') continue;
    if (plan.dueAt && Date.parse(plan.dueAt) <= now) due.add(plan.customerId);
  }
  for (const customer of data.customers) {
    if (Date.parse(customer.nextActionAt) <= now) due.add(customer.id);
  }
  for (const deal of data.opportunities ?? []) {
    if (['ACTIVE', 'ON_HOLD'].includes(deal.status) && Date.parse(deal.date) <= now) due.add(deal.customerId);
  }
  return due;
}

function matchesFolder(
  customer: InboxCustomer,
  conversation: InboxConversation | null,
  messages: InboxMessage[],
  folder: FolderKey,
  sequence: OutreachSequenceRecord | undefined,
  openDraftCount: number,
): boolean {
  if (folder === 'all') return true;
  if (folder === 'closed') return customer.status === 'DISQUALIFIED' || Boolean(customer.restriction);
  if (customer.status === 'DISQUALIFIED' || customer.restriction) return false;
  if (folder === 'reply') return conversation?.state === 'NEEDS_REPLY';
  if (folder === 'inbox') {
    return (
      conversation?.state === 'NEEDS_REPLY' || Boolean(conversation?.latestInboundAt) || messages.some((m) => m.direction === 'INBOUND')
    );
  }
  if (folder === 'sent') {
    return (
      Boolean(conversation?.latestOutboundAt) ||
      messages.some((m) => m.direction === 'OUTBOUND') ||
      sequence?.status === 'ACTIVE' ||
      sequence?.status === 'PAUSED'
    );
  }
  if (folder === 'drafts') {
    return openDraftCount > 0;
  }
  return true;
}

function rowStatusMeta(
  customer: InboxCustomer,
  conversation: InboxConversation | null,
  isDue: boolean,
  openDrafts: number,
  sequence?: OutreachSequenceRecord,
): { tone: 'alert' | 'accent' | 'warn' | 'muted'; text: string } {
  if (customer.restriction) return { tone: 'muted', text: customer.restriction.until ? '暂停联系' : '停止联系' };
  if (customer.status === 'DISQUALIFIED') return { tone: 'muted', text: '已排除' };
  if (conversation?.state === 'NEEDS_REPLY') return { tone: 'warn', text: '待回复' };
  if (conversation?.state === 'CHECK_HISTORY') return { tone: 'warn', text: '待核对往来' };
  if (conversation?.state === 'FOLLOW_UP_DUE' || isDue) return { tone: 'alert', text: '跟进到期' };
  if (openDrafts > 0) return { tone: 'accent', text: `草稿 ${openDrafts}` };
  if (sequence?.status === 'ACTIVE') return { tone: 'accent', text: `序列 ${sequence.currentStep}/${sequence.maxSteps}` };
  if (conversation?.state) return { tone: 'muted', text: CONVERSATION_STATE_ZH[conversation.state] ?? conversation.state };
  return { tone: 'muted', text: '未开局' };
}

export function InboxPage() {
  const { message: feedback } = App.useApp();
  const { role } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const companyParam = params.get('company') ?? undefined;

  const [data, setData] = useState<InboxData | null>(null);
  const [mailStatus, setMailStatus] = useState<MailCenterStatus | null>(null);
  const [loadingMailStatus, setLoadingMailStatus] = useState(false);
  const [boot, setBoot] = useState<'loading' | 'ready' | 'error'>('loading');
  const [bootError, setBootError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [emailRevision, setEmailRevision] = useState(0);
  const [verificationRevision, setVerificationRevision] = useState(0);

  const [search, setSearch] = useState('');
  const [folder, setFolder] = useState<FolderKey>('all');
  const [emailOnly, setEmailOnly] = useState(false);
  const [waNumber, setWaNumber] = useState('');
  const [social, setSocial] = useState('');
  const bench = useBench();
  const [railVisible, setRailVisible] = useState(true);

  const [echoByCustomer, setEchoByCustomer] = useState<Record<string, InboxMessage[]>>({});

  // 弹窗与抽屉态
  const [importOpen, setImportOpen] = useState(false);
  const [importFocusShot, setImportFocusShot] = useState(false);
  const [channelOpen, setChannelOpen] = useState(false);
  const [channelTargetId, setChannelTargetId] = useState<string>('');
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [newMailOpen, setNewMailOpen] = useState(false);
  const [newMailCustomerId, setNewMailCustomerId] = useState<string>('');

  // 底部写信区折叠态 + 快捷直写中文输入 + 外部种子
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [quickIntent, setQuickIntent] = useState('');
  const [reconciling, setReconciling] = useState(false);
  const [composerSeed, setComposerSeed] = useState<{
    nonce: number;
    draft?: ComposerDraftPayload;
    replySubject?: string | null;
    autoAiDraft?: boolean;
    chineseIntent?: string;
    autoTranslateIntent?: boolean;
  } | null>(null);
  const threadScrollRef = useRef<HTMLDivElement | null>(null);

  // 移动端单栏切换：list / thread / ops
  const [mobilePane, setMobilePane] = useState<'list' | 'thread' | 'ops'>(() =>
    params.get('panel') === 'ops' ? 'ops' : params.has('customerId') ? 'thread' : 'list',
  );

  const generation = useRef(0);

  /* ---------- 数据加载 ---------- */
  const load = useCallback(
    async (silent = false) => {
      const run = ++generation.current;
      if (!silent) setBoot((current) => (current === 'ready' ? current : 'loading'));
      if (silent) setRefreshing(true);
      try {
        const inbox = await loadInboxData(companyParam);
        if (run !== generation.current) return;
        setData(inbox);
        setBoot('ready');
        setBootError('');
      } catch (cause) {
        if (run !== generation.current) return;
        setBootError(cause instanceof Error ? cause.message : '邮件中心加载失败');
        setBoot('error');
      } finally {
        if (run === generation.current) setRefreshing(false);
      }
    },
    [companyParam],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!data?.companyId) return;
    let cancelled = false;
    setLoadingMailStatus(true);
    void getMailCenterStatus(data.companyId)
      .then((res) => {
        if (!cancelled) setMailStatus(res);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingMailStatus(false);
      });
    return () => {
      cancelled = true;
    };
  }, [data?.companyId, emailRevision]);

  const refreshAll = useCallback(() => {
    setEmailRevision((value) => value + 1);
    void load(true);
  }, [load]);

  /* ---------- 索引与聚合 ---------- */
  const customerMap = useMemo(() => new Map((data?.customers ?? []).map((customer) => [customer.id, customer])), [data]);
  const conversationMap = useMemo(
    () => new Map((data?.conversations ?? []).map((conversation) => [conversation.customerId, conversation])),
    [data],
  );
  const sequencesByCustomer = useMemo(() => new Map((mailStatus?.sequences ?? []).map((seq) => [seq.customerId, seq])), [mailStatus]);
  const emailChannelsByCustomer = useMemo(() => {
    const map = new Map<string, MailCenterEmailChannel[]>();
    for (const ch of mailStatus?.emailChannels ?? []) {
      const bucket = map.get(ch.customerId) ?? [];
      bucket.push(ch);
      map.set(ch.customerId, bucket);
    }
    return map;
  }, [mailStatus]);

  const messagesFor = useCallback(
    (customerId: string): InboxMessage[] => mergeMessageSources(data?.messagesByCustomer[customerId], echoByCustomer[customerId]),
    [data, echoByCustomer],
  );

  const dueSet = useMemo(() => followUpDueSet(data), [data]);

  type Row = {
    customer: InboxCustomer;
    conversation: InboxConversation | null;
    messages: InboxMessage[];
    lastMessage: InboxMessage | null;
    channelTypes: string[];
    primaryEmail: string | null;
    openDrafts: number;
    sequence?: OutreachSequenceRecord;
  };

  const allRows = useMemo<Row[]>(() => {
    const list: Row[] = [];
    for (const customer of data?.customers ?? []) {
      const conversation = conversationMap.get(customer.id) ?? null;
      const messages = messagesFor(customer.id);
      const lastMessage = messages.at(-1) ?? null;
      const channelTypes = [...new Set(messages.map((message) => message.channelType).filter(Boolean))];
      const emails = emailChannelsByCustomer.get(customer.id) ?? [];
      const confirmedEmail = emails.find((c) => ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus)) ?? emails[0];
      const openDrafts = mailStatus?.openDraftCountByCustomer[customer.id] ?? 0;
      const sequence = sequencesByCustomer.get(customer.id);
      list.push({
        customer,
        conversation,
        messages,
        lastMessage,
        channelTypes,
        primaryEmail: confirmedEmail?.address ?? null,
        openDrafts,
        sequence,
      });
    }
    list.sort((a, b) => {
      const replyDiff = Number(b.conversation?.state === 'NEEDS_REPLY') - Number(a.conversation?.state === 'NEEDS_REPLY');
      if (replyDiff) return replyDiff;
      const timeA = a.lastMessage?.occurredAt || a.conversation?.lastMessageAt || '';
      const timeB = b.lastMessage?.occurredAt || b.conversation?.lastMessageAt || '';
      if (timeA !== timeB) return timeB.localeCompare(timeA);
      return a.customer.legalName.localeCompare(b.customer.legalName, 'zh-CN');
    });
    return list;
  }, [data, conversationMap, messagesFor, emailChannelsByCustomer, mailStatus, sequencesByCustomer]);

  const rows = useMemo<Row[]>(() => {
    const term = search.trim().toLowerCase();
    return allRows.filter((row) => {
      if (waNumber && !row.messages.some((m) => m.origin === 'WHATSAPP_CLOUD' && m.externalReference?.startsWith('wa:' + waNumber + ':')))
        return false;
      if (social && !row.channelTypes.includes(social)) return false;
      if (emailOnly && !row.primaryEmail && !row.channelTypes.includes('EMAIL')) return false;
      if (!matchesFolder(row.customer, row.conversation, row.messages, folder, row.sequence, row.openDrafts)) return false;
      if (!term) return true;
      const haystack = [
        row.customer.legalName,
        row.customer.countryCode,
        row.primaryEmail ?? '',
        row.lastMessage?.chineseText ?? '',
        row.lastMessage?.originalText ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(term);
    });
  }, [allRows, search, folder, emailOnly, social, waNumber]);

  const folderCounts = useMemo(() => {
    const counts: Record<FolderKey, number> = { all: 0, inbox: 0, reply: 0, sent: 0, drafts: 0, closed: 0 };
    for (const row of allRows) {
      if (waNumber && !row.messages.some((m) => m.origin === 'WHATSAPP_CLOUD' && m.externalReference?.startsWith('wa:' + waNumber + ':')))
        continue;
      if (social && !row.channelTypes.includes(social)) continue;
      if (emailOnly && !row.primaryEmail && !row.channelTypes.includes('EMAIL')) continue;
      for (const tab of FOLDER_TABS) {
        if (matchesFolder(row.customer, row.conversation, row.messages, tab.key, row.sequence, row.openDrafts)) {
          counts[tab.key] += 1;
        }
      }
    }
    return counts;
  }, [allRows, emailOnly, social, waNumber]);

  /* ---------- 选中客户（默认选中首位） ---------- */
  const selectedId = params.get('customerId') ?? '';
  const selected = selectedId ? (customerMap.get(selectedId) ?? null) : null;

  const chooseCustomer = useCallback(
    (customerId: string, replace = false) => {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.set('customerId', customerId);
          return next;
        },
        { replace },
      );
      setMobilePane('thread');
    },
    [setParams],
  );

  useEffect(() => {
    if (boot !== 'ready') return;
    if (selectedId && customerMap.has(selectedId)) return;
    const first = rows[0] ?? allRows[0];
    if (first) {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.set('customerId', first.customer.id);
          return next;
        },
        { replace: true },
      );
    }
  }, [boot, selectedId, customerMap, rows, allRows, setParams]);

  /* ---------- 回调处理 ---------- */
  const handleImported = useCallback(
    (customerId: string, lines: ImportMessageLine[], response: unknown) => {
      const serverMessages: InboxMessage[] = [];
      const payload = isRecord(response) ? pick(response, 'data') : undefined;
      for (const raw of asArray(pick(payload, 'messages'))) {
        if (!isRecord(raw)) continue;
        serverMessages.push({
          id: asString(raw.id) || `srv-${crypto.randomUUID()}`,
          customerId,
          direction: asString(raw.direction, 'INBOUND'),
          channelType: asString(raw.channelType),
          originalText: asString(raw.originalText),
          chineseText: asString(raw.chineseText),
          occurredAt: asString(raw.occurredAt),
          externalReference: asString(raw.externalReference),
          origin: asString(raw.origin, 'MANUAL_IMPORT'),
        });
      }
      const echoes: InboxMessage[] = serverMessages.length
        ? serverMessages
        : lines.map((line) => ({
            id: `echo-${line.externalReference ?? crypto.randomUUID()}`,
            customerId,
            direction: line.direction,
            channelType: line.channelType,
            originalText: line.originalText,
            chineseText: line.chineseText ?? '',
            occurredAt: line.sentAt,
            externalReference: line.externalReference ?? '',
            origin: 'MANUAL_IMPORT',
            pending: true,
          }));
      setEchoByCustomer((current) => ({ ...current, [customerId]: [...(current[customerId] ?? []), ...echoes] }));
      feedback.success(`已保存 ${lines.length} 条往来`);
      void load(true);
    },
    [feedback, load],
  );

  const handleActionSaved = useCallback(
    (successText: string) => {
      feedback.success(successText);
      setVerificationRevision((value) => value + 1);
      setEmailRevision((value) => value + 1);
      void load(true);
    },
    [feedback, load],
  );

  const handleTranslated = useCallback((customerId: string, items: Array<{ id: string; chineseText: string }>) => {
    if (!items.length) return;
    const byId = new Map(items.map((i) => [i.id, i.chineseText]));
    setData((prev) => {
      if (!prev) return prev;
      const list = prev.messagesByCustomer[customerId];
      if (!list) return prev;
      return {
        ...prev,
        messagesByCustomer: {
          ...prev.messagesByCustomer,
          [customerId]: list.map((m) => (byId.has(m.id) ? { ...m, chineseText: byId.get(m.id)! } : m)),
        },
      };
    });
  }, []);

  const openInlineComposer = useCallback(() => {
    setComposerExpanded(true);
  }, []);

  const handleLoadDraftIntoComposer = useCallback((draft: ComposerDraftPayload) => {
    setComposerExpanded(true);
    setComposerSeed({ nonce: Date.now(), draft });
  }, []);

  const handleQuickReply = useCallback((subject: string | null) => {
    setComposerExpanded(true);
    setComposerSeed({ nonce: Date.now(), replySubject: subject });
  }, []);

  const handleQuickAiDraft = useCallback(() => {
    setComposerExpanded(true);
    setComposerSeed({ nonce: Date.now(), autoAiDraft: true });
  }, []);

  const handleQuickTranslateSubmit = useCallback(() => {
    const trimmed = quickIntent.trim();
    setComposerExpanded(true);
    if (trimmed) {
      setComposerSeed({ nonce: Date.now(), chineseIntent: trimmed, autoTranslateIntent: true });
      setQuickIntent('');
    }
  }, [quickIntent]);

  const handleReconcileConversation = async (customerId: string, state: 'WAITING_CUSTOMER' | 'NEEDS_REPLY') => {
    setReconciling(true);
    try {
      await reconcileConversationState(customerId, state);
      feedback.success(state === 'WAITING_CUSTOMER' ? '已更新为「等待客户」' : '已更新为「待回复」');
      refreshAll();
    } catch (error) {
      feedback.error(error instanceof Error ? error.message : '更新会话状态失败');
    } finally {
      setReconciling(false);
    }
  };

  const openNewMailDrawer = () => {
    const defaultCustomer = selected?.id || allRows[0]?.customer.id || '';
    setNewMailCustomerId(defaultCustomer);
    setNewMailOpen(true);
  };

  /* ---------- 链接构造 ---------- */
  const scopedSettingsUrl = useMemo(() => {
    const next = new URLSearchParams({ tab: 'mail' });
    if (data?.companyId) next.set('company', data.companyId);
    if (params.get('thread')) next.set('thread', params.get('thread')!);
    return `/settings?${next.toString()}`;
  }, [data?.companyId, params]);

  const scopedApprovalsUrl = useMemo(() => {
    const next = new URLSearchParams({ tab: 'autopilot' });
    if (data?.companyId) next.set('company', data.companyId);
    if (params.get('thread')) next.set('thread', params.get('thread')!);
    return `/settings?${next.toString()}`;
  }, [data?.companyId, params]);

  const quotationUrlForSelected = useMemo(() => {
    if (!data?.companyId || !selected) return '/quotation';
    const next = new URLSearchParams({ company: data.companyId, customerId: selected.id });
    if (params.get('thread')) next.set('thread', params.get('thread')!);
    return `/quotation?${next.toString()}`;
  }, [data?.companyId, selected, params]);

  /* ---------- 视图状态 ---------- */
  const selectedMessages = selected ? messagesFor(selected.id) : [];

  useEffect(() => {
    setComposerExpanded(false);
    setQuickIntent('');
  }, [selected?.id]);

  useEffect(() => {
    if (!selected?.id || selectedMessages.length < 2) return;
    const el = threadScrollRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    });
  }, [selected?.id, selectedMessages.length]);

  const selectedConversation = selected ? conversationMap.get(selected.id) : undefined;
  const selectedEmailChannels = selected ? (emailChannelsByCustomer.get(selected.id) ?? []) : [];
  const selectedPrimaryEmail =
    selectedEmailChannels.find((c) => ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus))?.address ??
    selectedEmailChannels[0]?.address;
  const selectedSequence = selected ? sequencesByCustomer.get(selected.id) : undefined;
  const readAvailable = Boolean(data?.messageReadAvailable);
  const canWrite = !['VIEWER', 'REVIEWER'].includes(role);

  const blocked =
    selected?.status === 'DISQUALIFIED'
      ? '已排除该客户，仅保留往来记录。'
      : selected?.restriction
        ? (selected.restriction.until ? '暂停联系至 ' + new Date(selected.restriction.until).toLocaleString('zh-CN') : '已停止联系') +
          '。' +
          selected.restriction.reason
        : selected?.status === 'VERIFYING'
          ? '请先核对企业和联系渠道，核验完成后再联系。'
          : '';

  const selectedIsExercise = Boolean(selected && (selected.isExercise || selectedPrimaryEmail?.toLowerCase().endsWith('.invalid')));
  const selectedLastMsg = selectedMessages.at(-1);

  /* ---------- 左栏：清爽邮件列表 ---------- */
  const listPane = (
    <section className={`inbox-queue mc-queue${mobilePane === 'list' ? ' inbox-pane-active' : ''}`} aria-label="邮件会话列表">
      <div className="mc-queue-head">
        <div className="mc-search-row">
          <Input
            allowClear
            size="small"
            placeholder="搜索客户、邮箱或内容"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label="搜索邮件往来"
          />
          <button
            type="button"
            className={`mc-email-filter-btn ${emailOnly ? 'is-active' : ''}`}
            aria-pressed={emailOnly}
            title={emailOnly ? '当前仅看邮件往来，点击查看全部渠道' : '点击仅筛选含邮箱或邮件往来的客户'}
            onClick={() => {
              setWaNumber('');
              setSocial('');
              setEmailOnly((v) => !v);
            }}
          >
            <MailOutlined />
            <span>仅邮件</span>
          </button>
        </div>

        <nav className="mc-folders" aria-label="邮件夹分类">
          {FOLDER_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              aria-pressed={folder === tab.key}
              className={folder === tab.key ? 'is-active' : ''}
              onClick={() => setFolder(tab.key)}
            >
              <span>{tab.label}</span>
              <small className="mc-tabular">{folderCounts[tab.key]}</small>
            </button>
          ))}
        </nav>
      </div>

      <ul className="mc-list">
        {rows.map((row) => {
          const preview = row.lastMessage ? mailPreviewSnippet(row.lastMessage) : null;
          const isDemo = Boolean(row.customer.isExercise || row.primaryEmail?.toLowerCase().endsWith('.invalid'));
          const statusInfo = rowStatusMeta(row.customer, row.conversation, dueSet.has(row.customer.id), row.openDrafts, row.sequence);
          const snippetLine = preview
            ? preview.subject
              ? `${preview.subject} — ${preview.snippet}`
              : preview.snippet || '（空正文）'
            : row.conversation?.lastMessageAt
              ? '点击查看最新往来'
              : '暂无邮件往来';

          return (
            <li key={row.customer.id}>
              <button
                type="button"
                className={`mc-row${selectedId === row.customer.id ? ' is-active' : ''}`}
                onClick={() => chooseCustomer(row.customer.id)}
              >
                <div className="mc-row-top">
                  <span className="mc-row-name">
                    <strong>{customerDisplayName(row.customer)}</strong>
                    {isDemo ? <span className="mc-demo-mark">示例</span> : null}
                  </span>
                  {row.lastMessage || row.conversation?.lastMessageAt ? (
                    <time className="mc-row-time mc-tabular">
                      {formatSmartTime(row.lastMessage?.occurredAt || row.conversation?.lastMessageAt || '')}
                    </time>
                  ) : null}
                </div>

                <p className="mc-row-preview">{snippetLine}</p>

                <div className="mc-row-foot">
                  <span className={`mc-row-status is-${statusInfo.tone}`}>
                    <i aria-hidden="true" />
                    <span>{statusInfo.text}</span>
                  </span>
                  <span className="mc-row-right">
                    {preview?.needsTranslation ? <span className="mc-row-untr">待译</span> : null}
                    {row.channelTypes.length ? (
                      <span className="mc-row-ch">{row.channelTypes.slice(0, 2).map(channelZh).join(' / ')}</span>
                    ) : row.primaryEmail ? (
                      <span className="mc-row-ch">邮箱</span>
                    ) : null}
                  </span>
                </div>
              </button>
            </li>
          );
        })}
      </ul>

      {!rows.length && boot === 'ready' ? (
        <div className="inbox-empty">
          <InboxOutlined />
          <p>{search || folder !== 'all' || emailOnly ? '当前筛选暂无往来' : '还没有客户往来'}</p>
          <small>可通过顶部「同步收件箱」拉取来信，或在对话中寻找潜在买家。</small>
        </div>
      ) : null}
    </section>
  );

  /* ---------- 中栏：往来阅读 + 底部直写回复 ---------- */
  const threadPane = (
    <section className={`inbox-thread mc-thread${mobilePane === 'thread' ? ' inbox-pane-active' : ''}`} aria-label="邮件往来与回复">
      {selected ? (
        <>
          <header className="mc-thread-head">
            <div className="mc-thread-customer">
              <div className="mc-thread-customer-title">
                <h2>{customerDisplayName(selected)}</h2>
                {selectedIsExercise ? <span className="mc-demo-mark">演练示例</span> : null}
                {selectedPrimaryEmail ? (
                  <span className="mc-head-email" title={selectedPrimaryEmail}>
                    {selectedPrimaryEmail}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="inbox-text-action"
                    onClick={() => {
                      setChannelTargetId(selected.id);
                      setChannelOpen(true);
                    }}
                  >
                    + 登记邮箱
                  </button>
                )}
              </div>
              <p className="mc-head-sub">
                {[
                  selected.countryCode,
                  selected.buyerType,
                  selectedSequence?.status === 'ACTIVE' ? `托管序列第 ${selectedSequence.currentStep}/${selectedSequence.maxSteps} 步` : '',
                ]
                  .filter(Boolean)
                  .join(' · ') || '客户档案'}
              </p>
            </div>

            <div className="mc-head-actions">
              {data && canWrite && selected.status !== 'DISQUALIFIED' ? (
                <ContactPreference key={selected.id} companyId={data.companyId} customer={selected} onChange={refreshAll} />
              ) : null}
              <Link to={quotationUrlForSelected} className="rg-btn rg-btn-sm">
                <FileTextOutlined /> 报价
              </Link>
              <button
                type="button"
                className="mc-icon-toggle"
                title={railVisible ? '收起右侧客户栏（拓宽阅读与写信区）' : '展开右侧客户栏'}
                aria-pressed={railVisible}
                onClick={() => setRailVisible((v) => !v)}
              >
                {railVisible ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              </button>
            </div>
          </header>

          <div ref={threadScrollRef} className="inbox-thread-scroll mc-thread-scroll">
            {!blocked && selectedConversation?.state === 'CHECK_HISTORY' ? (
              <section className="mc-reconcile-card" role="status">
                <div className="mc-reconcile-text">
                  <strong>会话状态待核对</strong>
                  <span>最新记录为「{selectedLastMsg?.direction === 'OUTBOUND' ? '我方发出' : '客户发来'}」，核对后可一键确认：</span>
                </div>
                {canWrite ? (
                  <div className="mc-reconcile-actions">
                    <Button
                      size="small"
                      type={selectedLastMsg?.direction === 'OUTBOUND' ? 'primary' : 'default'}
                      icon={<CheckCircleOutlined />}
                      loading={reconciling}
                      onClick={() => void handleReconcileConversation(selected.id, 'WAITING_CUSTOMER')}
                    >
                      等待客户
                    </Button>
                    <Button
                      size="small"
                      type={selectedLastMsg?.direction === 'INBOUND' ? 'primary' : 'default'}
                      loading={reconciling}
                      onClick={() => void handleReconcileConversation(selected.id, 'NEEDS_REPLY')}
                    >
                      仍需回复
                    </Button>
                  </div>
                ) : null}
              </section>
            ) : null}

            {blocked ? (
              <div className="mc-reconcile-card is-blocked">
                <span>{blocked}</span>
                {selected.status === 'VERIFYING' && canWrite ? (
                  <button type="button" className="rg-btn rg-btn-sm" onClick={() => setMobilePane('ops')}>
                    查看核验
                  </button>
                ) : null}
              </div>
            ) : null}

            {!blocked &&
              data?.followUps
                .filter(
                  (plan) =>
                    plan.customerId === selected.id &&
                    plan.status === 'OPEN' &&
                    plan.reason !== 'REPLY_ACTION' &&
                    Date.parse(plan.dueAt) <= Date.now(),
                )
                .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))
                .map((plan) => (
                  <section key={plan.id} className="mc-followup-strip">
                    <strong>到期跟进</strong> · {plan.recommendedAction || '核对上次沟通'} ·{' '}
                    <span className="mc-tabular">{new Date(plan.dueAt).toLocaleString('zh-CN')}</span>
                  </section>
                ))}

            {!blocked &&
              data?.opportunities
                ?.filter((o) => o.customerId === selected.id && ['ACTIVE', 'ON_HOLD'].includes(o.status))
                .sort((a, b) =>
                  a.id === params.get('opportunityId') ? -1 : b.id === params.get('opportunityId') ? 1 : a.date.localeCompare(b.date),
                )
                .map((o) => (
                  <section key={o.id} className="mc-opp-strip">
                    <div>
                      <strong>{o.title}</strong>
                      <div className="mc-opp-meta">
                        {o.action} · {o.date && new Date(o.date).toLocaleString('zh-CN')} · {memberNameOf(data.members, o.owner)}
                      </div>
                    </div>
                    <Link
                      className="rg-btn rg-btn-sm"
                      to={
                        '/quotation?' +
                        new URLSearchParams({
                          company: data.companyId,
                          customerId: selected.id,
                          opportunityId: o.id,
                          ...(params.get('thread') ? { thread: params.get('thread')! } : {}),
                        })
                      }
                    >
                      为此商机报价
                    </Link>
                  </section>
                ))}

            <Timeline
              key={`timeline-${selected.id}`}
              messages={selectedMessages}
              total={conversationMap.get(selected.id)?.messageCount ?? 0}
              customerId={selected.id}
              customerName={customerDisplayName(selected)}
              customerEmail={selectedPrimaryEmail}
              senderEmail={mailStatus?.mailbox.senderEmail}
              readAvailable={readAvailable}
              probing={false}
              canTranslate={canWrite}
              onTranslated={(items) => handleTranslated(selected.id, items)}
              onQuickReply={canWrite && !blocked ? handleQuickReply : undefined}
            />

            <InboxReplyDrafts
              blocked={Boolean(blocked)}
              key={`drafts-${selected.id}`}
              customerId={selected.id}
              revision={emailRevision}
              onChanged={refreshAll}
              onLoadIntoComposer={canWrite ? handleLoadDraftIntoComposer : undefined}
            />
          </div>

          {data && canWrite ? (
            <div className={`mc-composer-dock ${composerExpanded ? 'is-expanded' : 'is-collapsed'}`}>
              {composerExpanded ? (
                <MailComposer
                  companyId={data.companyId}
                  customer={selected}
                  hasHistory={selectedMessages.length > 0}
                  emailChannels={selectedEmailChannels}
                  mailbox={mailStatus?.mailbox ?? null}
                  attachableSources={mailStatus?.attachableSources ?? []}
                  quotes={mailStatus?.quotes ?? []}
                  scopedSettingsUrl={scopedSettingsUrl}
                  blocked={Boolean(blocked)}
                  isExercise={selectedIsExercise}
                  externalSeed={composerSeed}
                  onCollapse={() => setComposerExpanded(false)}
                  onRegisterEmail={() => {
                    setChannelTargetId(selected.id);
                    setChannelOpen(true);
                  }}
                  onSentOrSaved={() => refreshAll()}
                />
              ) : (
                <div className="mc-quick-reply">
                  <Input
                    size="small"
                    variant="borderless"
                    className="mc-quick-input"
                    disabled={Boolean(blocked)}
                    value={quickIntent}
                    onChange={(e) => setQuickIntent(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !blocked) {
                        e.preventDefault();
                        handleQuickTranslateSubmit();
                      }
                    }}
                    placeholder={
                      blocked ? '当前客户受限，暂不可写信' : `直接输入中文给 ${customerDisplayName(selected)} 回信，按 ⌘+Enter 一键转外语…`
                    }
                  />
                  <div className="mc-quick-actions">
                    {quickIntent.trim() ? (
                      <Button
                        size="small"
                        type="primary"
                        icon={<TranslationOutlined />}
                        disabled={Boolean(blocked)}
                        onClick={handleQuickTranslateSubmit}
                      >
                        AI 转外语
                      </Button>
                    ) : (
                      <Button size="small" icon={<ThunderboltOutlined />} disabled={Boolean(blocked)} onClick={handleQuickAiDraft}>
                        {selectedMessages.length > 0 ? 'AI 拟回复' : 'AI 拟开发信'}
                      </Button>
                    )}
                    <Button size="small" type="text" icon={<UpOutlined />} disabled={Boolean(blocked)} onClick={openInlineComposer}>
                      展开
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </>
      ) : (
        <div className="inbox-empty inbox-thread-empty">
          <InboxOutlined />
          <p>暂无客户往来记录</p>
          <small>可通过顶部「写新邮件」或前往对话寻找潜在买家后开始沟通。</small>
        </div>
      )}
    </section>
  );

  /* ---------- 右栏：客户速览 / AI 档案双 Tab ---------- */
  const opsPane =
    selected && (railVisible || mobilePane === 'ops') ? (
      <div className={`inbox-ops-wrap mc-rail-wrap${mobilePane === 'ops' ? ' inbox-pane-active' : ''}`}>
        <OpsPanel
          companyId={data?.companyId}
          customer={selected}
          members={data?.members ?? []}
          ownerName={memberNameOf(data?.members ?? [], selected.ownerUserId)}
          emailChannels={selectedEmailChannels}
          sequence={selectedSequence}
          quotationUrl={quotationUrlForSelected}
          onImport={() => {
            setImportFocusShot(false);
            setImportOpen(true);
          }}
          onScreenshot={() => {
            setImportFocusShot(true);
            setImportOpen(true);
          }}
          onRegisterChannel={() => {
            setChannelTargetId(selected.id);
            setChannelOpen(true);
          }}
          onAddMemory={() => setMemoryOpen(true)}
          onEditCustomer={() => setEditOpen(true)}
          onSequenceChanged={refreshAll}
          verificationRevision={verificationRevision}
          onVerificationReady={() => {
            handleActionSaved('客户已通过核验，可以开始邮件触达');
            setMobilePane('thread');
          }}
        />
      </div>
    ) : null;

  const newMailCustomer = newMailCustomerId ? (customerMap.get(newMailCustomerId) ?? null) : null;

  return (
    <PageShell
      page={selected ? { page: 'inbox', customerId: selected.id } : undefined}
      title="全渠道沟通中心"
      wide
      fixedViewport
      actions={
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => refreshAll()} disabled={refreshing || boot === 'loading'}>
          <ReloadOutlined spin={refreshing} /> 刷新
        </button>
      }
    >
      {boot === 'loading' ? (
        <div className="context-skeleton page-skeleton">
          <span />
          <span />
          <span />
        </div>
      ) : null}

      {boot === 'error' ? (
        <div className="page-error">
          <InboxOutlined />
          <p>{bootError}</p>
          <small>邮件中心依附于企业工作区。</small>
          <Link to={conversationUrl(companyParam)} className="rg-btn rg-btn-sm">
            返回对话
          </Link>
        </div>
      ) : null}

      {boot === 'ready' && data?.companyId ? (
        <>
          <div className="wb-ui flex flex-wrap items-center gap-2 border-b pb-2">
            <select
              aria-label="按沟通渠道筛选客户"
              className="btn-outline"
              value={emailOnly ? 'EMAIL' : social}
              onChange={(e) => {
                setWaNumber('');
                setEmailOnly(e.target.value === 'EMAIL');
                setSocial(e.target.value === 'EMAIL' ? '' : e.target.value);
              }}
            >
              <option value="">全部渠道</option>
              <option value="EMAIL">邮件</option>
              <option value="WHATSAPP">WhatsApp</option>
              <option value="LINKEDIN">LinkedIn</option>
              <option value="FACEBOOK">Facebook</option>
            </select>
            <WhatsAppAccounts
              key={bench.id}
              compact
              selected={waNumber}
              onChanged={() => {
                void load(true);
                bench.refresh();
              }}
              onFilter={(v) => {
                setWaNumber(v);
                setEmailOnly(false);
                setSocial('WHATSAPP');
                setFolder('all');
              }}
            />
            {waNumber && (
              <button className="btn-outline" onClick={() => setWaNumber('')}>
                业务号 {waNumber} ×
              </button>
            )}
            <button className="btn-outline" onClick={() => bench.go('/settings?tab=mail')}>
              邮箱管理
            </button>
            <button
              className="btn-outline"
              disabled={!selected || !bench.write}
              onClick={() => {
                setImportFocusShot(true);
                setImportOpen(true);
              }}
            >
              导入社媒截图
            </button>
            <button
              className="btn-outline"
              disabled={!selected || !bench.data?.customers.some((c) => c.id === selected.id)}
              onClick={() => {
                const c = bench.data?.customers.find((c) => c.id === selected?.id);
                if (c) bench.open(c);
              }}
            >
              客户全景画像
            </button>
          </div>
          <MailCenterBar
            companyId={data.companyId}
            status={mailStatus}
            loadingStatus={loadingMailStatus}
            customers={data.customers}
            scopedSettingsUrl={scopedSettingsUrl}
            scopedApprovalsUrl={scopedApprovalsUrl}
            onComposeNew={openNewMailDrawer}
            onSynced={refreshAll}
            onClaimedCustomer={(cid) => chooseCustomer(cid)}
          />

          <nav className="inbox-mobile-tabs" aria-label="邮件中心分区切换">
            {(
              [
                ['list', '列表'],
                ['thread', '邮件往来'],
                ['ops', '客户档案'],
              ] as const
            ).map(([pane, label]) => (
              <button
                key={pane}
                type="button"
                className={mobilePane === pane ? 'active' : ''}
                aria-pressed={mobilePane === pane}
                onClick={() => setMobilePane(pane)}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className={`inbox-layout mc-workbench${selected ? '' : ' inbox-layout-idle'}${!railVisible ? ' is-rail-collapsed' : ''}`}>
            {listPane}
            {threadPane}
            {opsPane}
          </div>
        </>
      ) : null}

      {selected ? (
        <>
          <ImportDrawer
            open={importOpen}
            customerId={selected.id}
            customerName={customerDisplayName(selected)}
            focusScreenshot={importFocusShot}
            onClose={() => setImportOpen(false)}
            onImported={handleImported}
          />
          <ChannelDialog
            open={channelOpen}
            customer={(channelTargetId ? customerMap.get(channelTargetId) : null) ?? selected}
            onClose={() => {
              setChannelOpen(false);
              setChannelTargetId('');
            }}
            onSaved={() => handleActionSaved('联系渠道已保存')}
          />
          <MemoryDialog
            open={memoryOpen}
            customer={selected}
            messages={selectedMessages}
            onClose={() => setMemoryOpen(false)}
            onSaved={() => handleActionSaved('客户记忆已保存')}
          />
          <CustomerEditDialog
            open={editOpen}
            customer={selected}
            members={data?.members ?? []}
            onClose={() => setEditOpen(false)}
            onSaved={() => handleActionSaved('客户状态已更新')}
          />
        </>
      ) : null}

      <Drawer title="写新邮件" open={newMailOpen} onClose={() => setNewMailOpen(false)} size={680} destroyOnHidden>
        <div className="mc-new-mail-drawer">
          <div className="mc-new-mail-picker">
            <label>选择收件客户</label>
            <Select
              showSearch
              optionFilterProp="label"
              placeholder="从企业客户工作库选择收件客户"
              style={{ width: '100%' }}
              value={newMailCustomerId || undefined}
              onChange={setNewMailCustomerId}
              options={(data?.customers ?? []).map((c) => {
                const em = emailChannelsByCustomer
                  .get(c.id)
                  ?.find((ch) => ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(ch.verificationStatus))?.address;
                return {
                  value: c.id,
                  label: `${c.legalName}${c.countryCode ? ` (${c.countryCode})` : ''}${em ? ` · ${em}` : ' · 未登记邮箱'}`,
                };
              })}
            />
          </div>

          {data && newMailCustomer ? (
            <MailComposer
              variant="drawer"
              companyId={data.companyId}
              customer={newMailCustomer}
              hasHistory={messagesFor(newMailCustomer.id).length > 0}
              emailChannels={emailChannelsByCustomer.get(newMailCustomer.id) ?? []}
              mailbox={mailStatus?.mailbox ?? null}
              attachableSources={mailStatus?.attachableSources ?? []}
              quotes={mailStatus?.quotes ?? []}
              scopedSettingsUrl={scopedSettingsUrl}
              blocked={
                newMailCustomer.status === 'DISQUALIFIED' || Boolean(newMailCustomer.restriction) || newMailCustomer.status === 'VERIFYING'
              }
              isExercise={Boolean(
                newMailCustomer.isExercise ||
                  emailChannelsByCustomer.get(newMailCustomer.id)?.some((ch) => ch.address.toLowerCase().endsWith('.invalid')),
              )}
              onRegisterEmail={() => {
                setChannelTargetId(newMailCustomer.id);
                setChannelOpen(true);
              }}
              onSentOrSaved={({ sent }) => {
                refreshAll();
                if (sent) {
                  chooseCustomer(newMailCustomer.id);
                  setNewMailOpen(false);
                }
              }}
            />
          ) : (
            <div className="inbox-empty">
              <p>请先选择一位客户，或先在对话中查找并入库潜在买家。</p>
            </div>
          )}
        </div>
      </Drawer>
    </PageShell>
  );
}

export { EditOutlined };
