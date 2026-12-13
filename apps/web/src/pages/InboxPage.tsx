import { useWorkspace, conversationUrl } from '../WorkspaceScope';
/**
 * 统一会话页（/inbox）：客户沟通的确定性载体。
 *
 * 布局：左栏会话列表（搜索 + 按客户筛选 + 状态视图），中栏沟通时间线（中英文对照），
 * 右栏客户信息摘要与操作（录入往来 / 截图导入 / 登记渠道 / 记记忆 / 编辑状态）。
 * 移动端 <768px 单栏，顶部分段切换「列表 / 时间线 / 操作」。
 *
 * 数据：POST /workspace/open 聚合快照为事实来源；会话 REST 与时间线读取为联调期探测增强；
 * 写路径一律 POST /ui-actions，录入成功后本地回声先行、刷新后真实数据替换。
 */
import { InboxOutlined, ReloadOutlined } from '@ant-design/icons';
import { App, Input, Select, Tag } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { AutopilotDashboard, OutreachSequenceRecord } from '@firefly/shared';
import { apiRequest } from '../api/client';
import {
  loadInboxData,
  type ImportMessageLine,
  type InboxConversation,
  type InboxCustomer,
  type InboxData,
  type InboxMessage,
} from '../api/inbox';
import { formatSmartTime } from '../utils/time';
import { asArray, asString, isRecord, pick } from '../utils/parse';
import { ContactPreference } from './inbox/ContactPreference';
import { ImportDrawer } from './inbox/ImportDrawer';
import { OpsPanel, ChannelDialog, CustomerEditDialog, MemoryDialog, memberNameOf } from './inbox/OpsPanel';
import { Timeline } from './inbox/Timeline';
import { InboxEmailControls, InboxReplyDrafts } from './inbox/InboxEmail';
import { CONVERSATION_STATE_ZH, channelZh, customerDisplayName, mergeMessageSources } from './inbox/inbox-common';
import { PageShell } from './PageShell';

type ViewKey = 'reply' | 'hosting' | 'attention' | 'closed' | 'all';

const VIEW_TABS: Array<{ key: ViewKey; label: string }> = [
  { key: 'reply', label: '询盘' },
  { key: 'hosting', label: '托管中' },
  { key: 'attention', label: '需处理' },
  { key: 'closed', label: '停联' },
  { key: 'all', label: '全部' },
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

/** 列表行匹配托管状态视图。 */
function matchesView(
  customer: InboxCustomer,
  conversation: InboxConversation | null,
  view: ViewKey,
  due: Set<string>,
  hasActiveSequence: boolean,
): boolean {
  if (view === 'all') return true;
  if (view === 'closed') return customer.status === 'DISQUALIFIED' || Boolean(customer.restriction);
  if (customer.status === 'DISQUALIFIED' || customer.restriction) return false;
  if (view === 'reply') return conversation?.state === 'NEEDS_REPLY';
  if (view === 'attention') {
    return (
      customer.status === 'VERIFYING' ||
      conversation?.state === 'CHECK_HISTORY' ||
      conversation?.state === 'FOLLOW_UP_DUE' ||
      due.has(customer.id)
    );
  }
  // hosting：正在由多步序列推进、等待客户回应或待首封发送
  return (
    hasActiveSequence ||
    conversation?.state === 'WAITING_CUSTOMER' ||
    customer.status === 'READY_FOR_OUTREACH' ||
    customer.status === 'ACTIVE'
  );
}

export function InboxPage() {
  const { message: feedback } = App.useApp();
  const [params, setParams] = useSearchParams();
  const companyParam = params.get('company') ?? undefined;
  const [data, setData] = useState<InboxData | null>(null);
  const [boot, setBoot] = useState<'loading' | 'ready' | 'error'>('loading');
  const [bootError, setBootError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [emailRevision, setEmailRevision] = useState(0);
  const [verificationRevision, setVerificationRevision] = useState(0);

  const [search, setSearch] = useState('');
  const [customerFilter, setCustomerFilter] = useState('');
  const [view, setView] = useState<ViewKey>('all');
  const [sequencesByCustomer, setSequencesByCustomer] = useState<Map<string, OutreachSequenceRecord>>(new Map());

  // 本地回声：录入提交成功后的时间线数据（服务端时间线读取 REST 尚未落地，
  // 回执中的真实写入副本是会话内最可靠来源；workspace/open 一旦内嵌消息即被归并替换）。
  const [echoByCustomer, setEchoByCustomer] = useState<Record<string, InboxMessage[]>>({});

  // 弹窗态：录入抽屉（手工/截图两个入口）+ 三个操作弹窗。
  const [importOpen, setImportOpen] = useState(false);
  const [importFocusShot, setImportFocusShot] = useState(false);
  const [channelOpen, setChannelOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);

  // 移动端单栏切换：list / thread / ops。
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
        setBootError(cause instanceof Error ? cause.message : '统一会话加载失败');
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
    void apiRequest<AutopilotDashboard>(`/companies/${encodeURIComponent(data.companyId)}/autopilot/dashboard`)
      .then((res) => {
        if (!cancelled) setSequencesByCustomer(new Map(res.sequences.items.map((item) => [item.customerId, item])));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [data?.companyId, emailRevision]);
  const refreshEmail = useCallback(() => {
    setEmailRevision((value) => value + 1);
    void load(true);
  }, [load]);

  /* ---------- 行装配：客户 × 会话 × 消息 ---------- */
  const customerMap = useMemo(() => new Map((data?.customers ?? []).map((customer) => [customer.id, customer])), [data]);
  const conversationMap = useMemo(
    () => new Map((data?.conversations ?? []).map((conversation) => [conversation.customerId, conversation])),
    [data],
  );

  const messagesFor = useCallback(
    (customerId: string): InboxMessage[] => mergeMessageSources(data?.messagesByCustomer[customerId], echoByCustomer[customerId]),
    [data, echoByCustomer],
  );

  const dueSet = useMemo(() => followUpDueSet(data), [data]);

  type Row = {
    customer: InboxCustomer;
    conversation: InboxConversation | null;
    lastMessage: InboxMessage | null;
    channelTypes: string[];
  };

  const rows = useMemo<Row[]>(() => {
    const term = search.trim().toLowerCase();
    const list: Row[] = [];
    for (const customer of data?.customers ?? []) {
      if (customerFilter && customer.id !== customerFilter) continue;
      const conversation = conversationMap.get(customer.id) ?? null;
      const messages = messagesFor(customer.id);
      const lastMessage = messages.at(-1) ?? null;
      const channelTypes = [...new Set(messages.map((message) => message.channelType).filter(Boolean))];
      const haystack = `${customer.legalName} ${lastMessage?.chineseText ?? ''} ${lastMessage?.originalText ?? ''}`.toLowerCase();
      if (term && !haystack.includes(term)) continue;
      const seq = sequencesByCustomer.get(customer.id);
      if (!matchesView(customer, conversation, view, dueSet, seq?.status === 'ACTIVE')) continue;
      list.push({ customer, conversation, lastMessage, channelTypes });
    }
    // 待回复优先，其余按最近往来倒序；无消息的按客户名排列在后。
    list.sort((a, b) => {
      const replyDiff = Number(b.conversation?.state === 'NEEDS_REPLY') - Number(a.conversation?.state === 'NEEDS_REPLY');
      if (replyDiff) return replyDiff;
      const timeA = a.lastMessage?.occurredAt || a.conversation?.lastMessageAt || '';
      const timeB = b.lastMessage?.occurredAt || b.conversation?.lastMessageAt || '';
      if (timeA !== timeB) return timeB.localeCompare(timeA);
      return a.customer.legalName.localeCompare(b.customer.legalName, 'zh-CN');
    });
    return list;
  }, [data, search, customerFilter, view, dueSet, conversationMap, messagesFor, sequencesByCustomer]);

  /* ---------- 选中客户 ---------- */
  const selectedId = params.get('customerId') ?? '';
  const selected = selectedId ? (customerMap.get(selectedId) ?? null) : null;

  const chooseCustomer = useCallback(
    (customerId: string) => {
      setParams((current) => {
        const next = new URLSearchParams(current);
        next.set('customerId', customerId);
        return next;
      }, undefined);
      setMobilePane('thread');
    },
    [setParams],
  );

  /* ---------- 动作收尾 ---------- */
  const handleImported = useCallback(
    (customerId: string, lines: ImportMessageLine[], response: unknown) => {
      // 优先使用服务端返回的真实写入副本（import-messages data.messages）；缺失时退回本地回声。
      const serverMessages: InboxMessage[] = [];
      const data = isRecord(response) ? pick(response, 'data') : undefined;
      for (const raw of asArray(pick(data, 'messages'))) {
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
      void load(true);
    },
    [feedback, load],
  );

  /* ---------- 渲染 ---------- */
  const selectedMessages = selected ? messagesFor(selected.id) : [];
  const readAvailable = Boolean(data?.messageReadAvailable);

  const listPane = (
    <section className={`inbox-queue${mobilePane === 'list' ? ' inbox-pane-active' : ''}`} aria-label="会话列表">
      <div className="inbox-queue-tools">
        <Input.Search
          allowClear
          placeholder="搜索客户或最近消息"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          aria-label="搜索会话"
        />
        <div className="inbox-queue-filters">
          <Select
            showSearch
            allowClear
            optionFilterProp="label"
            placeholder="按客户筛选"
            aria-label="按客户筛选"
            value={customerFilter || undefined}
            onChange={(value) => setCustomerFilter(value ?? '')}
            options={(data?.customers ?? []).map((customer) => ({ value: customer.id, label: customerDisplayName(customer) }))}
          />
        </div>
        <nav className="inbox-views">
          {VIEW_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              aria-pressed={view === tab.key}
              className={view === tab.key ? 'active' : ''}
              onClick={() => setView(tab.key)}
            >
              {tab.label}
              <small>
                {
                  (data?.customers ?? []).filter((customer) =>
                    matchesView(
                      customer,
                      conversationMap.get(customer.id) ?? null,
                      tab.key,
                      dueSet,
                      sequencesByCustomer.get(customer.id)?.status === 'ACTIVE',
                    ),
                  ).length
                }
              </small>
            </button>
          ))}
        </nav>
      </div>
      <ul className="inbox-row-list">
        {rows.map((row) => (
          <li key={row.customer.id}>
            <button
              type="button"
              className={`inbox-row${selectedId === row.customer.id ? ' inbox-row-active' : ''}`}
              onClick={() => chooseCustomer(row.customer.id)}
            >
              <span className="inbox-row-head">
                <strong>{customerDisplayName(row.customer)}</strong>
                {row.lastMessage || row.conversation?.lastMessageAt ? (
                  <time>{formatSmartTime(row.lastMessage?.occurredAt || row.conversation?.lastMessageAt || '')}</time>
                ) : null}
              </span>
              <span className="inbox-row-snippet">
                {row.lastMessage
                  ? row.lastMessage.chineseText || row.lastMessage.originalText
                  : row.conversation?.lastMessageAt
                    ? '点击查看最新往来记录'
                    : '暂无消息'}
              </span>
              <span className="inbox-row-meta">
                {row.customer.restriction ? (
                  <Tag>{row.customer.restriction.until ? '暂停联系' : '停止联系'}</Tag>
                ) : row.conversation?.state ? (
                  <Tag
                    color={
                      row.conversation.state === 'NEEDS_REPLY'
                        ? 'warning'
                        : row.conversation.state === 'FOLLOW_UP_DUE'
                          ? 'error'
                          : 'default'
                    }
                  >
                    {CONVERSATION_STATE_ZH[row.conversation.state] ?? row.conversation.state}
                  </Tag>
                ) : (
                  <Tag>未开局</Tag>
                )}
                {!row.customer.restriction && row.conversation?.state !== 'FOLLOW_UP_DUE' && dueSet.has(row.customer.id) ? (
                  <Tag color="#96621c">跟进到期</Tag>
                ) : null}
                {sequencesByCustomer.get(row.customer.id)?.status === 'ACTIVE' ? (
                  <Tag color="#2f3e8f">
                    序列 {sequencesByCustomer.get(row.customer.id)!.currentStep}/{sequencesByCustomer.get(row.customer.id)!.maxSteps}
                  </Tag>
                ) : null}
                {row.channelTypes.length ? <small>{row.channelTypes.map(channelZh).join(' / ')}</small> : null}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {!rows.length && boot === 'ready' ? (
        <div className="inbox-empty">
          <InboxOutlined />
          <p>{search || customerFilter || view !== 'all' ? '当前筛选没有会话' : '还没有客户会话'}</p>
          <small>客户由萤火助手在获客与名录录入后进入工作区。</small>
        </div>
      ) : null}
    </section>
  );

  const { role } = useWorkspace();
  const selectedConversation = selected ? conversationMap.get(selected.id) : undefined;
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
  const guideTask =
    selectedConversation?.state === 'NEEDS_REPLY'
      ? 'prepare-reply'
      : selected?.status === 'READY_FOR_OUTREACH' && !selectedConversation?.lastMessageAt
        ? 'prepare-outreach'
        : undefined;
  const taskLink =
    selected && data && guideTask && !blocked && !['VIEWER', 'REVIEWER'].includes(role)
      ? conversationUrl(data.companyId) + '&' + new URLSearchParams({ customer: selected.id, task: guideTask })
      : undefined;
  const threadPane = (
    <section className={`inbox-thread${mobilePane === 'thread' ? ' inbox-pane-active' : ''}`} aria-label="沟通时间线">
      {selected ? (
        <>
          <header className="inbox-thread-head">
            <div>
              <h2>{customerDisplayName(selected)}</h2>
              <p>{[selected.countryCode, selected.buyerType].filter(Boolean).join(' · ') || '客户档案'}</p>
            </div>
            <div className="rg-action-bar">
              {data && ['OWNER', 'ADMIN', 'OPERATOR'].includes(role) && selected.status !== 'DISQUALIFIED' && (
                <ContactPreference key={selected.id} companyId={data.companyId} customer={selected} onChange={refreshEmail} />
              )}
              {taskLink ? (
                <Link to={taskLink} className="rg-btn rg-btn-primary">
                  {guideTask === 'prepare-reply' ? '准备回复' : '准备联系草稿'}
                </Link>
              ) : null}
            </div>
          </header>
          <div className="inbox-thread-scroll">
            {!blocked && selectedConversation?.state === 'CHECK_HISTORY' && (
              <div className="inbox-queue-tools">最新消息和原会话状态不一致，请核对谁最后回复、是否已在站外联系，再决定下一步。</div>
            )}
            {blocked && (
              <div className="inbox-queue-tools">
                {blocked}
                {selected.status === 'VERIFYING' && !['VIEWER', 'REVIEWER'].includes(role) && (
                  <button className="rg-btn" onClick={() => setMobilePane('ops')}>
                    查看客户核验
                  </button>
                )}
              </div>
            )}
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
                  <section key={plan.id} className="inbox-queue-tools">
                    <strong>到期跟进</strong> · {plan.recommendedAction || '核对上次沟通'} · {new Date(plan.dueAt).toLocaleString('zh-CN')}
                  </section>
                ))}
            {!blocked &&
              data?.opportunities
                ?.filter((o) => o.customerId === selected.id && ['ACTIVE', 'ON_HOLD'].includes(o.status))
                .sort((a, b) =>
                  a.id === params.get('opportunityId') ? -1 : b.id === params.get('opportunityId') ? 1 : a.date.localeCompare(b.date),
                )
                .map((o) => (
                  <section key={o.id} className="inbox-queue-tools">
                    <strong>{o.title}</strong>
                    <div>
                      {o.action} · {o.date && new Date(o.date).toLocaleString('zh-CN')} · {memberNameOf(data.members, o.owner)}
                    </div>
                    <Link
                      className="rg-btn"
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
              readAvailable={readAvailable}
              probing={false}
            />
            <InboxReplyDrafts
              blocked={!!blocked}
              key={`drafts-${selected.id}`}
              customerId={selected.id}
              revision={emailRevision}
              onChanged={refreshEmail}
            />
          </div>
        </>
      ) : (
        <div className="inbox-empty inbox-thread-empty">
          <InboxOutlined />
          <p>从左侧选择一位客户查看沟通时间线</p>
          <small>时间线展示中英文对照、方向、渠道与时间。</small>
        </div>
      )}
    </section>
  );

  const opsPane = selected ? (
    <div className={`inbox-ops-wrap${mobilePane === 'ops' ? ' inbox-pane-active' : ''}`}>
      <OpsPanel
        companyId={data?.companyId}
        customer={selected}
        members={data?.members ?? []}
        ownerName={memberNameOf(data?.members ?? [], selected.ownerUserId)}
        onImport={() => {
          setImportFocusShot(false);
          setImportOpen(true);
        }}
        onScreenshot={() => {
          setImportFocusShot(true);
          setImportOpen(true);
        }}
        onRegisterChannel={() => setChannelOpen(true)}
        onAddMemory={() => setMemoryOpen(true)}
        onEditCustomer={() => setEditOpen(true)}
        verificationRevision={verificationRevision}
        onVerificationReady={() => {
          handleActionSaved('客户已通过核验，可以准备联系草稿');
          setMobilePane('thread');
        }}
      />
    </div>
  ) : null;

  return (
    <PageShell
      page={selected ? { page: 'inbox', customerId: selected.id } : undefined}
      title="客户与询盘"
      subtitle="集中查看高意向询盘、托管多步序列进度、沟通时间线与报价直达。"
      wide
      fixedViewport
      actions={
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load(true)} disabled={refreshing || boot === 'loading'}>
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
          <small>统一会话依附于企业工作区。</small>
          <Link to={conversationUrl(companyParam)} className="rg-btn rg-btn-sm">
            返回对话
          </Link>
        </div>
      ) : null}
      {data?.companyId ? <InboxEmailControls key={data.companyId} companyId={data.companyId} onChanged={refreshEmail} /> : null}

      {boot === 'ready' ? (
        <>
          <nav className="inbox-mobile-tabs" aria-label="会话页分区切换">
            {(
              [
                ['list', '会话列表'],
                ['thread', '时间线'],
                ['ops', '客户操作'],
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
          <div className={`inbox-layout${selected ? '' : ' inbox-layout-idle'}`}>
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
            customer={selected}
            onClose={() => setChannelOpen(false)}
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
    </PageShell>
  );
}
