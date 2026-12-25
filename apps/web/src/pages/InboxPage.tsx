import { WhatsAppAccounts } from '../workbench/WhatsAppAccounts';
import { useBench } from '../workbench/state';
/**
 * 全渠道沟通中心（/inbox）：全渠道客户往来与双语触达工作台。
 *
 * 布局结构（原型信息架构 × 靛蓝印泥单证室视觉）：
 * - 渠道一级导航行：全部/企业邮箱/WhatsApp/LinkedIn/Facebook/未归属各带实时计数，
 *   未归属为专属视图（陌生发件人队列+认领建档）；右侧为业务号选择/邮箱管理/导入截图/全景画像；
 * - 邮箱状态细带（发件账号/配额/同步/绑定/写新邮件）；
 * - 左栏：搜索 + 3×2 邮件夹（工作流状态次级筛选）+ 客户往来列表；
 * - 中栏：客户头 + 单证信笺式双语往来 + 会话内 AI 推进顾问（真实信号组构：实况判断+编号步骤+快捷动作）
 *   + 底部直写中文快捷回复 / 可展开双语编辑器；
 * - 右栏：双 Tab（客户速览 / AI 档案与情报）+ 全渠道触达台胶囊（深链千人千面话术触达台对应渠道页签）。
 */
import {
  CheckCircleOutlined,
  EditOutlined,
  FacebookOutlined,
  FileTextOutlined,
  GlobalOutlined,
  InboxOutlined,
  LinkedinOutlined,
  MailOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
  TranslationOutlined,
  UpOutlined,
  WhatsAppOutlined,
} from '@ant-design/icons';
import { App, Button, Drawer, Input, Select, type InputRef } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest } from '../api/client';
import { Link, useSearchParams } from 'react-router-dom';
import type { OutreachSequenceRecord } from '@firefly/shared';
import { useWorkspace, conversationUrl } from '../WorkspaceScope';
import {
  INQUIRY_TYPE_LABELS,
  loadInboxData,
  markConversationRead,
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
import { ClaimSenderDialog } from './inbox/ClaimSenderDialog';
import { MailCenterBar } from './inbox/MailCenterBar';
import { NbaAdvisor, deriveNba, type NbaAction } from './inbox/NbaAdvisor';
import { MailComposer } from './inbox/MailComposer';
import { CONVERSATION_STATE_ZH, channelZh, customerDisplayName, mergeMessageSources } from './inbox/inbox-common';

/** 专注台时间格式——本地时区，与会话时间线同一事实源（occurredAt 是 UTC ISO，
 * 裸切字符串会差出整个时区；withYear 控制精度，早前往来省年份降噪）。 */
function formatFocusTime(iso: string, withYear: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return withYear
    ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`
    : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
}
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

type ChannelKey = 'ALL' | 'EMAIL' | 'WHATSAPP' | 'LINKEDIN' | 'FACEBOOK' | 'UNCLAIMED';

const CHANNEL_TABS: Array<{ key: ChannelKey; label: string }> = [
  { key: 'ALL', label: '全部渠道' },
  { key: 'EMAIL', label: '企业邮箱' },
  { key: 'WHATSAPP', label: 'WhatsApp' },
  { key: 'LINKEDIN', label: 'LinkedIn' },
  { key: 'FACEBOOK', label: 'Facebook' },
  { key: 'UNCLAIMED', label: '未归属' },
];

/** 渠道归属判定：EMAIL 含已登记邮箱地址即可，社媒须确有该渠道往来/登记。 */

/** 列表行渠道图标徽章（原型神韵）：渠道身份图形化一眼可辨。 */
function ChannelBadge({ type }: { type: string }) {
  const t = type.toUpperCase();
  if (t === 'WHATSAPP')
    return (
      <span className="mc-row-chbadge is-wa">
        <WhatsAppOutlined /> WhatsApp
      </span>
    );
  if (t === 'LINKEDIN')
    return (
      <span className="mc-row-chbadge is-li">
        <LinkedinOutlined /> LinkedIn
      </span>
    );
  if (t === 'FACEBOOK')
    return (
      <span className="mc-row-chbadge is-fb">
        <FacebookOutlined /> Facebook
      </span>
    );
  if (t === 'EMAIL')
    return (
      <span className="mc-row-chbadge is-email">
        <MailOutlined /> 企业邮箱
      </span>
    );
  return (
    <span className="mc-row-chbadge is-web">
      <GlobalOutlined /> {channelZh(type)}
    </span>
  );
}

function matchesChannel(row: { channelTypes: string[]; primaryEmail: string | null }, channel: ChannelKey): boolean {
  if (channel === 'ALL') return true;
  if (channel === 'UNCLAIMED') return false; // 未归属不是客户行——由专属视图承载
  if (channel === 'EMAIL') return Boolean(row.primaryEmail) || row.channelTypes.includes('EMAIL');
  return row.channelTypes.includes(channel);
}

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
  return { tone: 'muted', text: '暂无往来' };
}

export function InboxPage() {
  const { message: feedback } = App.useApp();
  const { role } = useWorkspace();
  const canWrite = !['VIEWER', 'REVIEWER'].includes(role);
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
  const [verifySummary, setVerifySummary] = useState<{
    pendingTasks: number;
    pendingTitles: string[];
    hasConfirmedChannel: boolean;
  } | null>(null);

  const [search, setSearch] = useState('');
  const [folder, setFolder] = useState<FolderKey>('all');
  const [channel, setChannel] = useState<ChannelKey>('ALL');
  const [waNumber, setWaNumber] = useState('');
  const bench = useBench();
  const [railVisible, setRailVisible] = useState(true);
  // 「查看核验」聚焦信号——桌面端核验台多半已在屏，纯开栏无任何可见反馈（12-24 用户实证死按钮），
  // 须借 nonce 驱动 OpsPanel 滚动到位+闪烁引眼球；递增值保证连击也重播。
  const [verifyFocusNonce, setVerifyFocusNonce] = useState(0);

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
  const [claimSenderEmail, setClaimSenderEmail] = useState('');

  // 底部写信区折叠态 + 快捷直写中文输入 + 外部种子
  const [composerExpanded, setComposerExpanded] = useState(false);
  /* 回复专注台：展开即全幅。Esc 退出——与收起按钮同一语义，键盘路径是
   * 写信场景的高频逃生舱（手不离盘）。 */
  useEffect(() => {
    if (!composerExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setComposerExpanded(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [composerExpanded]);
  const [quickIntent, setQuickIntent] = useState('');
  const [reconciling, setReconciling] = useState(false);
  const [composerSeed, setComposerSeed] = useState<{
    customerId: string;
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
  const sequencesByCustomer = useMemo(
    () =>
      new Map(
        [...(mailStatus?.sequences ?? [])]
          .sort(
            (a, b) =>
              Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') ||
              String(a.nextStepAt ?? '~').localeCompare(b.nextStepAt ?? '~'),
          )
          .reverse()
          .map((seq) => [seq.customerId, seq]),
      ),
    [mailStatus],
  );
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
      if (!matchesChannel(row, channel)) return false;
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
  }, [allRows, search, folder, channel, waNumber]);

  const folderCounts = useMemo(() => {
    const counts: Record<FolderKey, number> = { all: 0, inbox: 0, reply: 0, sent: 0, drafts: 0, closed: 0 };
    for (const row of allRows) {
      if (waNumber && !row.messages.some((m) => m.origin === 'WHATSAPP_CLOUD' && m.externalReference?.startsWith('wa:' + waNumber + ':')))
        continue;
      if (!matchesChannel(row, channel)) continue;
      for (const tab of FOLDER_TABS) {
        if (matchesFolder(row.customer, row.conversation, row.messages, tab.key, row.sequence, row.openDrafts)) {
          counts[tab.key] += 1;
        }
      }
    }
    return counts;
  }, [allRows, channel, waNumber]);

  /** 渠道计数：全局口径（不受搜索/邮件夹影响），未归属取自邮箱状态真实队列。 */
  const channelCounts = useMemo<Record<ChannelKey, number>>(() => {
    const counts: Record<ChannelKey, number> = { ALL: allRows.length, EMAIL: 0, WHATSAPP: 0, LINKEDIN: 0, FACEBOOK: 0, UNCLAIMED: 0 };
    for (const row of allRows) {
      for (const key of ['EMAIL', 'WHATSAPP', 'LINKEDIN', 'FACEBOOK'] as const) {
        if (matchesChannel(row, key)) counts[key] += 1;
      }
    }
    counts.UNCLAIMED = mailStatus?.unmatchedSenders?.length ?? 0;
    return counts;
  }, [allRows, mailStatus]);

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

  const handleLoadDraftIntoComposer = useCallback(
    (draft: ComposerDraftPayload) => {
      setComposerExpanded(true);
      setComposerSeed({ customerId: selectedId, nonce: Date.now(), draft });
    },
    [selectedId],
  );

  const handleQuickReply = useCallback(
    (subject: string | null) => {
      setComposerExpanded(true);
      setComposerSeed({ customerId: selectedId, nonce: Date.now(), replySubject: subject });
    },
    [selectedId],
  );

  const handleQuickAiDraft = useCallback(() => {
    setComposerExpanded(true);
    setComposerSeed({ customerId: selectedId, nonce: Date.now(), autoAiDraft: true });
  }, [selectedId]);

  const handleQuickTranslateSubmit = useCallback(() => {
    const trimmed = quickIntent.trim();
    setComposerExpanded(true);
    if (trimmed) {
      setComposerSeed({ customerId: selectedId, nonce: Date.now(), chineseIntent: trimmed, autoTranslateIntent: true });
    }
  }, [quickIntent, selectedId]);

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
  const hasScreenshotArchive = selectedMessages.some((m) => m.origin === 'MANUAL_IMPORT' && m.channelType !== 'EMAIL');

  // 同一会话一旦开始编辑，即使收起，迟到的草稿也不能覆盖手写内容。
  const startedEditing = useRef(false);
  useEffect(() => {
    if (composerExpanded || quickIntent) startedEditing.current = true;
  }, [composerExpanded, quickIntent]);

  useEffect(() => {
    startedEditing.current = false;
    setComposerExpanded(false);
    setComposerSeed(null);
    setQuickIntent('');
    setResumeDraft(null);
  }, [selected?.id]);

  // 每次切换客户时只探测本客户的待审草稿，离开后忽略未完成的请求。
  // 草稿续写不再强制全屏接管（12-26 实证：点开带草稿的客户即被作曲台劫持视线，
  // 想读往来/做别的事都得先手动收起——Nielsen 用户控制权原则赤字）。
  // 改为底部 slim 续写条：可一键续写，可忽略，不挡路。
  const [resumeDraft, setResumeDraft] = useState<{
    customerId: string;
    id: string;
    kind: 'outreach' | 'reply';
    subject: string;
    localizedText: string;
    chineseText: string;
  } | null>(null);
  useEffect(() => {
    if (!selected?.id || !canWrite) return;
    const customerId = selected.id;
    let cancelled = false;
    void apiRequest<{
      items: {
        id: string;
        kind: 'outreach' | 'reply';
        subject: string | null;
        localizedText: string;
        chineseText: string;
        status: string;
      }[];
    }>(`/customers/${encodeURIComponent(customerId)}/email-reply-drafts`)
      .then((payload) => {
        if (cancelled || startedEditing.current) return;
        const draft = (payload.items ?? []).find((d) => ['DRAFT', 'REVIEWED', 'COPIED'].includes(d.status) && d.localizedText?.trim());
        if (!draft) return;
        setResumeDraft({
          customerId,
          id: draft.id,
          kind: draft.kind,
          subject: draft.subject || '',
          localizedText: draft.localizedText,
          chineseText: draft.chineseText,
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selected?.id, canWrite]);

  /* 打开会话即读：选中客户且有未读 INBOUND 时幂等打点；本地乐观消除蓝点，回源后以服务端为准。 */
  useEffect(() => {
    if (!selected?.id) return;
    const unread = messagesFor(selected.id).some((m) => m.direction === 'INBOUND' && !m.readAt && !m.pending);
    if (!unread) return;
    const customerId = selected.id;
    const nowIso = new Date().toISOString();
    void markConversationRead(customerId)
      .then(() => {
        setData((current) => {
          if (!current) return current;
          const bucket = current.messagesByCustomer[customerId];
          if (!bucket) return current;
          return {
            ...current,
            messagesByCustomer: {
              ...current.messagesByCustomer,
              [customerId]: bucket.map((m) => (m.direction === 'INBOUND' && !m.readAt ? { ...m, readAt: nowIso } : m)),
            },
          };
        });
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  /* 会话内推进顾问：真实信号组构，无信号即隐藏 */
  const nbaModel = useMemo(() => {
    if (!selected || !data) return null;
    return deriveNba({
      customer: selected,
      conversation: selectedConversation ?? null,
      messages: selectedMessages,
      data,
      blocked: Boolean(blocked),
      hasEmailChannel: selectedEmailChannels.length > 0,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selectedConversation?.state, selectedMessages.length, data, blocked, selectedEmailChannels.length]);

  const quickInputRef = useRef<InputRef | null>(null);

  const handleNbaAction = useCallback(
    (action: NbaAction) => {
      if (action.kind === 'reply') {
        /* C 类链路缩短：回复动作直达 AI 预填——用户审核/编辑/发出，而非面对空输入框。
         * composer 依据往来有无自动选择 reply_thread/new_outreach 模式；手工快速输入框始终在场备用。 */
        setComposerExpanded(true);
        setComposerSeed({ customerId: selectedId, nonce: Date.now(), autoAiDraft: true });
      } else if (action.kind === 'compose') {
        setComposerExpanded(true);
        setComposerSeed({ customerId: selectedId, nonce: Date.now(), autoAiDraft: true });
      } else if (action.kind === 'quote') {
        const url = action.opportunityId
          ? quotationUrlForSelected + `&opportunityId=${encodeURIComponent(action.opportunityId)}`
          : quotationUrlForSelected;
        bench.go(url);
      } else if (action.kind === 'verify') {
        setRailVisible(true);
        setMobilePane('ops');
        // 与横幅「查看核验」同一聚焦链——桌面端核验台多半已在屏，无闪烁引导即形同无反应。
        setVerifyFocusNonce((n) => n + 1);
      }
    },
    [bench, quotationUrlForSelected, selectedId],
  );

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
        </div>

        {channel !== 'UNCLAIMED' ? (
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
        ) : null}
      </div>

      {channel === 'UNCLAIMED' ? (
        <div className="mc-unclaimed-view">
          <p className="mc-unclaimed-intro">
            这些发件人的来信已同步到收件箱，但尚未归入任何客户档案。认领后系统自动补全历史往来并译为中文。
          </p>
          {(mailStatus?.unmatchedSenders ?? []).length ? (
            <ul className="mc-unclaimed-cards">
              {(mailStatus?.unmatchedSenders ?? [])
                .filter((sender) => !search.trim() || sender.address.toLowerCase().includes(search.trim().toLowerCase()))
                .map((sender) => (
                  <li key={sender.address} className="mc-unclaimed-card">
                    <div className="mc-unclaimed-card-main">
                      <strong>{sender.address}</strong>
                      <span className="mc-tabular mc-unclaimed-count">{sender.count} 封来信</span>
                    </div>
                    {bench.write ? (
                      <button type="button" className="rg-btn rg-btn-sm" onClick={() => setClaimSenderEmail(sender.address)}>
                        认领建档
                      </button>
                    ) : null}
                  </li>
                ))}
            </ul>
          ) : (
            <div className="inbox-empty">
              <InboxOutlined />
              <p>所有来信均已归属客户</p>
              <small>新的陌生发件人来信会在下次同步收件箱后出现在这里。</small>
            </div>
          )}
        </div>
      ) : null}

      {channel !== 'UNCLAIMED' ? (
        <ul className="mc-list">
          {rows.map((row) => {
            const preview = row.lastMessage ? mailPreviewSnippet(row.lastMessage) : null;
            const isDemo = Boolean(row.customer.isExercise || row.primaryEmail?.toLowerCase().endsWith('.invalid'));
            const primaryContact =
              row.customer.contacts.find((c) => c.fullName && c.email) ?? row.customer.contacts.find((c) => c.fullName) ?? null;
            const hasUnread = row.messages.some((m) => m.direction === 'INBOUND' && !m.readAt && !m.pending);
            const inquiryLabel = row.conversation?.inquiryType ? INQUIRY_TYPE_LABELS[row.conversation.inquiryType] : null;
            const inquiryHot = row.conversation?.inquiryHeat === 'HIGH';
            const inquiryWarm = row.conversation?.inquiryHeat === 'MEDIUM';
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
                      {hasUnread ? <i className="mc-row-unread-dot" aria-label="有未读来信" /> : null}
                      {primaryContact ? <strong>{primaryContact.fullName}</strong> : <strong>{customerDisplayName(row.customer)}</strong>}
                      {isDemo ? <span className="mc-demo-mark">示例</span> : null}
                    </span>
                    {row.lastMessage || row.conversation?.lastMessageAt ? (
                      <time className="mc-row-time mc-tabular">
                        {formatSmartTime(row.lastMessage?.occurredAt || row.conversation?.lastMessageAt || '')}
                      </time>
                    ) : null}
                  </div>

                  {primaryContact?.jobTitle ? <div className="mc-row-title-role">{primaryContact.jobTitle}</div> : null}
                  {primaryContact ? <div className="mc-row-company">{customerDisplayName(row.customer)}</div> : null}

                  <p className="mc-row-preview" title={snippetLine}>
                    {snippetLine}
                  </p>

                  <div className="mc-row-foot">
                    {inquiryLabel && (inquiryHot || inquiryWarm) ? (
                      <span
                        className={`mc-row-inquiry${inquiryHot ? ' is-hot' : ''}`}
                        title={row.conversation?.inquirySummary || undefined}
                      >
                        {inquiryHot ? `高意向·${inquiryLabel}` : inquiryLabel}
                      </span>
                    ) : null}
                    <span className={`mc-row-status is-${statusInfo.tone}`}>
                      <i aria-hidden="true" />
                      <span>{statusInfo.text}</span>
                    </span>
                    <span className="mc-row-right">
                      {preview?.needsTranslation ? <span className="mc-row-untr">待译</span> : null}
                      {row.lastMessage?.origin === 'MANUAL_IMPORT' && row.lastMessage.channelType !== 'EMAIL' ? (
                        <span className="mc-row-archive">
                          {row.channelTypes[0] === row.lastMessage.channelType ? '' : channelZh(row.lastMessage.channelType)}
                          截图归档
                        </span>
                      ) : null}
                      {row.channelTypes.length ? (
                        <ChannelBadge type={row.channelTypes[0]!} />
                      ) : row.primaryEmail ? (
                        <ChannelBadge type="EMAIL" />
                      ) : null}
                    </span>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      {channel !== 'UNCLAIMED' && !rows.length && boot === 'ready' ? (
        <div className="inbox-empty">
          <InboxOutlined />
          <p>{search || folder !== 'all' || channel !== 'ALL' ? '当前筛选暂无往来' : '还没有客户往来'}</p>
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
                {selectedIsExercise ? <span className="mc-demo-mark">演示示例</span> : null}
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

            {hasScreenshotArchive ? (
              <div className="mc-archive-card">
                <span className="mc-archive-fact">社媒对话截图已自动归档至客户名下</span>
                <span className="mc-archive-ai">AI 已提取原文与意图</span>
              </div>
            ) : null}

            {blocked ? (
              <div className="mc-reconcile-card is-blocked">
                <span>{blocked}</span>
                {selected.status === 'VERIFYING' && canWrite ? (
                  <div className="mc-gate-steps" aria-label="解锁写信的步骤">
                    <p className="mc-gate-steps-mnemonic">先验人、再磨刀、后写信——按顺序解锁，完成后写信区自动开放。</p>
                    <ol className="mc-gate-steps-list">
                      {(() => {
                        const step1Done = verifySummary ? verifySummary.pendingTasks === 0 : false;
                        return (
                          <li className={step1Done ? 'is-done' : 'is-pending'}>
                            <span className="mc-gate-no" aria-hidden="true">
                              1
                            </span>
                            <span className="mc-gate-label">核对企业和联系渠道</span>
                            <span className="mc-gate-state">{step1Done ? '已完成' : '待办'}</span>
                            {step1Done ? (
                              <span className="mc-gate-tick" aria-hidden="true">
                                ✓
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="rg-btn rg-btn-sm"
                                onClick={() => {
                                  // 三件套缺一不可：栏收起要先展开、移动端切单栏、桌面端须闪烁引导——
                                  // 只切 mobilePane 在桌面端零可见变化（核验台本就在屏），用户即报「点击没有反应」。
                                  setRailVisible(true);
                                  setMobilePane('ops');
                                  setVerifyFocusNonce((n) => n + 1);
                                }}
                              >
                                去核验
                              </button>
                            )}
                            {!step1Done && verifySummary?.pendingTitles.length ? (
                              <span className="mc-gate-remaining">还差：{verifySummary.pendingTitles.join('、')}</span>
                            ) : null}
                          </li>
                        );
                      })()}
                      {(() => {
                        const emailConfirmed = selectedEmailChannels.some((c) =>
                          ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus),
                        );
                        return (
                          <li className={emailConfirmed ? 'is-done' : 'is-pending'}>
                            <span className="mc-gate-no" aria-hidden="true">
                              2
                            </span>
                            <span className="mc-gate-label">确认一个联系邮箱</span>
                            <span className="mc-gate-state">{emailConfirmed ? '已完成' : '待办'}</span>
                            {emailConfirmed ? (
                              <span className="mc-gate-tick" aria-hidden="true">
                                ✓
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="rg-btn rg-btn-sm"
                                onClick={() => {
                                  setRailVisible(true);
                                  setMobilePane('ops');
                                  setVerifyFocusNonce((n) => n + 1);
                                }}
                              >
                                去确认
                              </button>
                            )}
                          </li>
                        );
                      })()}
                      {(() => {
                        const mailboxBound = Boolean(mailStatus?.mailbox?.connected);
                        return (
                          <li className={mailboxBound ? 'is-done' : 'is-optional'}>
                            <span className="mc-gate-no" aria-hidden="true">
                              3
                            </span>
                            <span className="mc-gate-label">绑定企业邮箱</span>
                            <span className="mc-gate-state">{mailboxBound ? '已完成' : '可跳过'}</span>
                            {mailboxBound ? (
                              <span className="mc-gate-tick" aria-hidden="true">
                                ✓
                              </span>
                            ) : (
                              <Link className="rg-btn rg-btn-sm" to={scopedSettingsUrl}>
                                去绑定
                              </Link>
                            )}
                          </li>
                        );
                      })()}
                    </ol>
                    <p className="mc-gate-steps-note">邮箱未绑也能先用「复制全文」到自己邮箱发；绑定后即可一键直发。</p>
                  </div>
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
              companyId={data?.companyId}
              revision={emailRevision}
              onChanged={refreshAll}
              onLoadIntoComposer={canWrite ? handleLoadDraftIntoComposer : undefined}
            />
            {nbaModel && canWrite ? (
              <div className="mc-nba-dock">
                <NbaAdvisor model={nbaModel} onAction={handleNbaAction} />
              </div>
            ) : null}
          </div>

          {data && canWrite ? (
            <div className={`mc-composer-dock ${composerExpanded ? 'is-expanded is-focus' : 'is-collapsed'}`}>
              {/* 收起只切换可见性。同一客户的主题、正文和附件继续留在编辑器中。 */}
              <div hidden={!composerExpanded} className="mc-focus-body">
                {composerExpanded ? (
                  <aside className="mc-focus-context" aria-label="回复上下文">
                    <div className="mc-focus-context-head">
                      <strong>回复上下文</strong>
                      <span className="mc-focus-context-sub">{customerDisplayName(selected)}</span>
                    </div>
                    {(() => {
                      const latestInbound = [...selectedMessages].reverse().find((m) => m.direction === 'INBOUND');
                      const earlier = selectedMessages
                        .filter((m) => m !== latestInbound)
                        .slice(-6)
                        .reverse();
                      return (
                        <>
                          {latestInbound ? (
                            <section className="mc-focus-inbound" aria-label="最新来信">
                              <div className="mc-focus-inbound-head">
                                <span className="mc-focus-chip is-in">最新来信</span>
                                <time className="mc-tabular">{formatFocusTime(latestInbound.occurredAt, true)}</time>
                              </div>
                              <p className="mc-focus-inbound-text">{latestInbound.originalText}</p>
                              {latestInbound.chineseText && latestInbound.chineseText !== latestInbound.originalText ? (
                                <details className="mc-focus-zh">
                                  <summary>中文译文</summary>
                                  <p>{latestInbound.chineseText}</p>
                                </details>
                              ) : null}
                            </section>
                          ) : (
                            <p className="mc-focus-empty">尚无来信——本台用于首发开发信。</p>
                          )}
                          {earlier.length ? (
                            <section className="mc-focus-earlier" aria-label="早前往来">
                              <div className="mc-focus-earlier-head">早前往来</div>
                              {earlier.map((m) => (
                                <div key={m.id} className="mc-focus-earlier-row">
                                  <span className={`mc-focus-chip ${m.direction === 'INBOUND' ? 'is-in' : 'is-out'}`}>
                                    {m.direction === 'INBOUND' ? '客户' : '我方'}
                                  </span>
                                  <time className="mc-tabular">{formatFocusTime(m.occurredAt, false)}</time>
                                  <p>{(m.chineseText || m.originalText).slice(0, 140)}</p>
                                </div>
                              ))}
                            </section>
                          ) : null}
                        </>
                      );
                    })()}
                  </aside>
                ) : null}
                <div className="mc-focus-composer">
                  <MailComposer
                    key={selected.id}
                    inlineIntent={quickIntent}
                    onInlineIntentChange={setQuickIntent}
                    companyId={data.companyId}
                    customer={selected}
                    hasHistory={selectedMessages.length > 0}
                    emailChannels={selectedEmailChannels}
                    mailbox={mailStatus?.mailbox ?? null}
                    attachableSources={mailStatus?.attachableSources ?? []}
                    quotes={mailStatus?.quotes ?? []}
                    scopedSettingsUrl={scopedSettingsUrl}
                    blocked={Boolean(blocked)}
                    blockedReason={blocked || undefined}
                    isExercise={selectedIsExercise}
                    externalSeed={composerSeed?.customerId === selected.id ? composerSeed : null}
                    onCollapse={() => setComposerExpanded(false)}
                    onRegisterEmail={() => {
                      setChannelTargetId(selected.id);
                      setChannelOpen(true);
                    }}
                    onSentOrSaved={() => refreshAll()}
                  />
                </div>
              </div>
              {!composerExpanded && resumeDraft && resumeDraft.customerId === selected.id ? (
                <div className="mc-resume-strip" role="status">
                  <span className="mc-resume-text">有一份未完成的草稿{resumeDraft.subject ? `：${resumeDraft.subject}` : ''}</span>
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm rg-btn-primary"
                    onClick={() => {
                      setComposerSeed({
                        customerId: selected.id,
                        nonce: Date.now(),
                        draft: {
                          id: resumeDraft.id,
                          kind: resumeDraft.kind,
                          subject: resumeDraft.subject,
                          localizedText: resumeDraft.localizedText,
                          chineseText: resumeDraft.chineseText,
                        },
                      });
                      setComposerExpanded(true);
                    }}
                  >
                    继续编辑
                  </button>
                  <button type="button" className="mc-resume-dismiss" aria-label="忽略此草稿提示" onClick={() => setResumeDraft(null)}>
                    ×
                  </button>
                </div>
              ) : null}
              {!composerExpanded && (
                <div className="mc-quick-reply">
                  <Input
                    size="small"
                    variant="borderless"
                    aria-label="快捷回复"
                    className="mc-quick-input"
                    ref={quickInputRef}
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
                      blocked
                        ? '当前客户受限，暂不可写信'
                        : `直接输入中文给 ${customerDisplayName(selected)} 回信，按 Ctrl+Enter（Mac 按 ⌘+Enter）一键转外语…`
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
          sequences={mailStatus?.sequences?.filter((s) => s.customerId === selected?.id) ?? []}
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
          verificationFocusNonce={verifyFocusNonce}
          onVerificationReady={() => {
            handleActionSaved('客户已通过核验，已为你备好第一封草稿');
            // 接力不断链：核验完成即展开拟稿区并 AI 预填首轮草稿——
            // 用户复核/编辑/发出，而非面对空输入框（与 quick-action compose 同一链路缩短哲学）。
            if (selectedId) {
              setComposerExpanded(true);
              setComposerSeed({ customerId: selectedId, nonce: Date.now(), autoAiDraft: true });
            }
            setMobilePane('thread');
          }}
          onChannelsChanged={refreshAll}
          onVerificationStateChange={setVerifySummary}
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
          {/* 渠道一级导航（原型意图）：全部/邮箱/WA/LinkedIn/FB/未归属 各带实时计数 */}
          <div className="mc-channelbar">
            <nav className="mc-channeltabs" aria-label="按沟通渠道筛选">
              {CHANNEL_TABS.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  aria-pressed={channel === tab.key}
                  className={`mc-chtab${channel === tab.key ? ' is-active' : ''}${tab.key === 'UNCLAIMED' && channelCounts.UNCLAIMED > 0 ? ' has-unclaimed' : ''}`}
                  onClick={() => {
                    setWaNumber('');
                    setChannel(tab.key);
                    if (tab.key === 'UNCLAIMED') setFolder('all');
                  }}
                >
                  <span>{tab.label}</span>
                  <span className="mc-tabular mc-chtab-count">{channelCounts[tab.key]}</span>
                </button>
              ))}
            </nav>
            <div className="mc-channelbar-actions">
              {(channel === 'ALL' || channel === 'WHATSAPP') && (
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
                    setChannel('WHATSAPP');
                    setFolder('all');
                  }}
                />
              )}
              {waNumber && (
                <button type="button" className="mc-chtab is-wanum" onClick={() => setWaNumber('')} title="清除业务号过滤">
                  业务号 {waNumber} ×
                </button>
              )}
              <button type="button" className="mc-chbar-btn" onClick={() => bench.go('/settings?tab=mail')}>
                邮箱管理
              </button>
              <button
                type="button"
                className="mc-chbar-btn"
                disabled={!selected || !bench.write}
                onClick={() => {
                  setImportFocusShot(true);
                  setImportOpen(true);
                }}
              >
                导入社媒截图
              </button>
              <button
                type="button"
                className="mc-chbar-btn"
                disabled={!selected || !bench.data?.customers.some((c) => c.id === selected.id)}
                onClick={() => {
                  const c = bench.data?.customers.find((c) => c.id === selected?.id);
                  if (c) bench.open(c);
                }}
              >
                客户全景画像
              </button>
            </div>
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
            onClaimedCustomer={(cid) => {
              setChannel('ALL');
              chooseCustomer(cid);
            }}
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
          <ClaimSenderDialog
            companyId={data?.companyId ?? ''}
            email={claimSenderEmail}
            customers={data?.customers ?? []}
            onClose={() => setClaimSenderEmail('')}
            onClaimed={(customerId) => {
              refreshAll();
              setChannel('ALL');
              chooseCustomer(customerId);
            }}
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
