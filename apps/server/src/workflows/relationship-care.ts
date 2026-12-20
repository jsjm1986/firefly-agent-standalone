import { reviewDate } from './response-strategy.js';
import { createHash } from 'node:crypto';
import { AppError, type Principal, type RelationshipReview, type ProcurementWatch, type SupplyTrace } from '@firefly/shared';
import { contactPolicies, requestsNoContact } from '../db/contact-policy.js';
import { confirmedOutreachChannel } from '../db/customer-verification.js';
import type { Conversation, ConversationMessage, Customer, CustomerChannel, FollowUpPlan, Repository } from '../db/types.js';
import { domainKey } from '../db/customer-intake.js';
import { contractWindows, orderCycles } from './purchase-history.js';
import { listTradeOrders } from '../routes/trade-orders.js';
import { supplyView } from './supply-chain.js';
import { conversationForWork } from './customer-queue.js';
import { inboundText, responseStrategy } from './response-strategy.js';

type Review = RelationshipReview['items'][number];
type Options = { apply?: boolean; now?: number; limit?: number; active?: () => Promise<boolean> };
const day = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const cadence = [7, 14, 30, 60, 90];
const model = 'relationship-care';
const simulated =
  /(?:^|[\s_:-])(?:demo|example|exercise|simulated|fake|fixture|mock|test|archived-public)(?:$|[\s_:-])|演练|示例|模拟|测试数据/i;
const sampleAddress = /(?:^|[.@/])(?:example\.(?:org|net|com)|example|invalid|test|localhost)(?:$|[/:])/i;

export function exampleCustomer(c: Customer) {
  return (
    !!c.profile['exercise'] ||
    sampleAddress.test(c.domain ?? '') ||
    [c.legalName, c.profile['sourceType'], c.profile['dataStatus'], c.profile['modelMode']].some((v) => simulated.test(String(v)))
  );
}
function eligible(c: Customer) {
  const quality = c.profile['sourceQuality'] as { identity?: string } | undefined;
  return ['ACTIVE', 'NURTURING', 'READY_FOR_OUTREACH'].includes(c.status) && !exampleCustomer(c) && quality?.identity !== 'TO_CONFIRM';
}

function verifiedChannels(channels: CustomerChannel[]) {
  const owner = new Map<string, string>();
  const key = (c: CustomerChannel) => c.type + ':' + c.address.trim().toLowerCase();
  for (const c of channels) {
    const prior = owner.get(key(c));
    owner.set(key(c), prior === undefined || prior === c.customerId ? c.customerId : '');
  }
  return new Map(
    channels
      .filter(
        (c) => confirmedOutreachChannel(c) && c.address.trim() && !sampleAddress.test(c.address) && owner.get(key(c)) === c.customerId,
      )
      .map((c) => [c.id, c]),
  );
}

// Only an explicit, unambiguous return date counts. A quote deadline or a date
// buried in a signature cannot become permission to resume contact.
// Only a newly published, still open request from this verified customer may interrupt a quiet period.
export function latestPurchase(c: Customer, traces: SupplyTrace[], now: number) {
  const name = (s: string) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  const today = new Date(now).toISOString().slice(0, 10);
  const domain = domainKey(c.domain);
  if (!domain) return;
  return traces
    .flatMap((t) =>
      t.stale || t.country !== c.countryCode
        ? []
        : t.candidates.flatMap((row) => {
            if (
              row.priority === 'HOLD' ||
              row.review?.fit !== 'POTENTIAL' ||
              !row.identityChecked ||
              domainKey(row.website) !== domain ||
              name(row.company) !== name(c.legalName)
            )
              return [];
            return (row.sourcing?.signals ?? []).flatMap((s) =>
              s.kind === 'RFQ' &&
              s.scope === 'PRODUCT' &&
              s.deadline &&
              s.deadline > today &&
              s.published &&
              Date.parse(s.published) <= now &&
              Date.parse(s.checkedAt) <= now &&
              Date.parse(s.checkedAt) >= now - 2 * day
                ? [{ at: Date.parse(s.published), product: t.product, deadline: s.deadline }]
                : [],
            );
          }),
    )
    .sort((a, b) => b.at - a.at || a.deadline.localeCompare(b.deadline))[0];
}

function decide(
  c: Customer,
  conversation: Conversation,
  recent: ConversationMessage[],
  history: FollowUpPlan[],
  now: number,
  traces: SupplyTrace[],
  orders: ReturnType<typeof orderCycles>,
): Review | null {
  const last = recent.at(-1);
  if (
    !last ||
    conversationForWork(conversation, last).state === 'CHECK_HISTORY' ||
    !conversation.lastMessageAt ||
    Date.parse(conversation.lastMessageAt) !== Date.parse(last.occurredAt) ||
    !(Date.parse(last.occurredAt) <= now) ||
    history.some((plan) => plan.status === 'OPEN')
  )
    return null;
  const sent = Date.parse(last.occurredAt);
  // Recording a new message automatically cancels the old open plan. Its
  // cancellation timestamp must not silence the customer's new request.
  const previous = history
    .filter((plan) => Date.parse(plan.updatedAt) >= Math.max(sent, Date.parse(last.createdAt)))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  if (previous[0]?.status === 'CANCELLED' && Date.parse(previous[0].createdAt) > Date.parse(last.createdAt)) return null;
  const completed = previous.filter((plan) => plan.status === 'COMPLETED');
  const done = completed[0] ? Date.parse(completed[0].completedAt ?? completed[0].updatedAt) : 0;
  const promise = Math.max(...[c.nextActionAt, conversation.followUpAt].map((v) => (v ? Date.parse(v) : 0)));
  if (!Number.isFinite(promise)) return null;
  const inbound = last.direction === 'INBOUND';
  const incoming = recent.findLast((m) => m.direction === 'INBOUND');
  const feedback = responseStrategy(incoming);
  if (incoming && (requestsNoContact(incoming.originalText) || feedback?.action === 'check')) return null;
  const explicit = incoming && reviewDate(incoming.originalText, incoming.occurredAt);
  const registeredDelay =
    feedback?.action === 'wait' &&
    promise > sent &&
    incoming &&
    /联系|再谈|复查|check back|follow up|reconnect|reach out|contact (?:us|me)/i.test(incoming.originalText);
  if (incoming && feedback?.action === 'wait' && !explicit && !registeredDelay) return null;
  const agreed = Math.max(promise, explicit ?? 0);
  const review = (kind: Review['kind'], why: string, next: string, at: number): Review | null =>
    at <= now ? { kind, why, next, customerId: c.id, name: c.legalName, dueAt: new Date(at).toISOString() } : null;
  if (
    inbound &&
    (!['MANUAL_IMPORT', 'ZOHO_API_SYNC', 'IMAP_SYNC', 'WHATSAPP_CLOUD'].includes(last.origin) || conversation.state !== 'NEEDS_REPLY')
  )
    return null;
  if (inbound && !done && feedback?.action === 'reply' && now - sent <= 30 * day) {
    return review('REPLY', feedback.why, '复核最新来信。' + feedback.next, sent);
  }
  if (agreed > done && agreed >= sent) {
    return review(
      'PROMISE',
      explicit ? '客户来信中有明确复查日期' : '客户档案或会话中登记的约定已到期',
      '核对上次约定、客户最新消息和履约进度，判断是否需要人工答复',
      agreed,
    );
  }
  if (inbound) {
    if (done || explicit) return null;
    if (feedback?.action === 'reply' && now - sent > 30 * day)
      return review('CHECK', '来信已超过 30 天', '先核对站外答复、历史报价和需求时效，避免把旧请求当作新询盘', sent);
    if (!inboundText(last.originalText)) return null;
    return review('CHECK', '有尚未处理的客户来信', '核对客户原意、责任人和已有答复，确认是否需要处理', sent);
  }
  if (last.direction !== 'OUTBOUND' || !['WAITING_CUSTOMER', 'NURTURING', 'FOLLOW_UP_DUE'].includes(conversation.state)) return null;
  if (incoming && (feedback?.action === 'wait' || explicit)) return null;
  if (agreed > now) return null;
  const priority = purchasePriority(c, now, traces, orders, sent, done);
  if (priority) return priority;
  let consecutive = 0;
  for (let i = recent.length - 1; i >= 0 && recent[i]?.direction === 'OUTBOUND'; i--) consecutive++;
  const level = Math.min(cadence.length - 1, completed.length + consecutive - 1);
  const days = Math.max(cadence[level]!, c.status === 'NURTURING' || conversation.state === 'NURTURING' ? 30 : 0);
  const next =
    completed.length >= 2 || consecutive >= 3
      ? '查采购周期、项目变更和负责人调整。有新依据再评估，无变化继续低频观察'
      : '核对送达记录、客户近期项目和待解决的问题，无新增依据不催促';
  return review(
    'REVIEW',
    '最近连续外发 ' + consecutive + ' 次未见回复，自' + (done ? '上次复核' : '最近外发') + '起已满 ' + days + ' 天',
    next,
    Math.max(done, sent) + days * day,
  );
}

function reviewId(message: ConversationMessage, item: Review) {
  const h = createHash('sha256')
    .update(JSON.stringify([model, message.tenantId, message.companyId, message.customerId, message.id, item.kind, item.dueAt]))
    .digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-');
}

/** Daily internal review only. No draft generation, channel changes, or contact. */
export async function reviewRelationships(
  repo: Repository,
  p: Principal,
  companyId: string,
  options: Options = {},
): Promise<RelationshipReview> {
  if (!(await repo.getCompany(p, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '本方企业不存在');
  const now = options.now ?? Date.now();
  const limit = Math.min(100, Math.max(0, Math.floor(options.limit ?? 20)));
  const owned = (row: { tenantId: string; companyId: string }) => row.tenantId === p.tenantId && row.companyId === companyId;
  const [customers, conversations, channels, plans, policies, drafts, opportunities] = await Promise.all([
    repo.listCustomers(p, companyId),
    repo.listConversations(p, companyId),
    repo.listCompanyChannels(p, companyId),
    repo.listFollowUpPlans(p, companyId),
    contactPolicies(repo, p, companyId),
    repo.openDrafts(p, companyId),
    repo.listOpportunities(p, companyId),
  ]);
  const byCustomer = new Map(customers.filter(owned).map((c) => [c.id, c]));
  const unavailable = new Set([
    ...policies.blocked.keys(),
    ...drafts.map((d) => d.customerId),
    ...opportunities.filter((o) => owned(o) && ['ACTIVE', 'ON_HOLD'].includes(o.status)).map((o) => o.customerId),
  ]);
  const history = new Map<string, FollowUpPlan[]>();
  for (const plan of plans.filter(owned)) {
    const list = history.get(plan.customerId) ?? [];
    list.push(plan);
    history.set(plan.customerId, list);
  }
  const verified = verifiedChannels(channels.filter(owned));
  const reasons = new Map<string, string>();
  const hasConversation = new Set(conversations.filter(owned).map((c) => c.customerId));
  for (const c of byCustomer.values()) {
    reasons.set(
      c.id,
      exampleCustomer(c)
        ? '演练或示例资料'
        : policies.blocked.has(c.id)
          ? '暂停或停止联系'
          : !eligible(c)
            ? '主体或客户状态待核实'
            : unavailable.has(c.id) || history.get(c.id)?.some((plan) => plan.status === 'OPEN')
              ? '已有任务、草稿或商机'
              : !hasConversation.has(c.id)
                ? '尚无历史往来'
                : '来信或渠道尚待核对',
    );
  }
  const scope = conversations.filter((c) => owned(c) && byCustomer.has(c.customerId) && !unavailable.has(c.customerId));
  const messages = await repo.listRecentConversationMessages(
    p,
    scope.map((c) => c.id),
    12,
  );
  const waiting = scope.some(
    (c) => eligible(byCustomer.get(c.customerId)!) && messages.get(c.id)?.messages.at(-1)?.direction === 'OUTBOUND',
  );
  const traces = waiting
    ? (await repo.listWorkspaceRecords(p, companyId, 'PROCUREMENT_WATCH'))
        .flatMap(({ data }) => {
          const watch = data as ProcurementWatch;
          return ['ACTIVE', 'COMPLETED'].includes(watch.status) ? [...(watch.supply ?? []), ...(watch.history ?? [])] : [];
        })
        .filter(
          (t) =>
            !t.stale &&
            t.candidates.some(
              (row) =>
                row.purchases?.cycle ||
                row.purchases?.rows.some((r) => r.contractEnd) ||
                row.sourcing?.signals.some((s) => s.kind === 'RFQ' && s.published),
            ),
        )
    : [];
  const signals = await supplyView(repo, p, companyId, traces);
  const orders = waiting ? await listTradeOrders(repo, p, companyId, isoDay(now)) : [];
  const cycles = orderCycles(orders, now);
  const scheduled = new Set(orders.filter((o) => o.repurchaseAt && !o.repurchase).map((o) => o.customerId));
  const rank = { REPLY: 0, PROMISE: 1, CHECK: 2, REVIEW: 3 };
  const candidates = scope
    .flatMap((conversation) => {
      const customer = byCustomer.get(conversation.customerId)!;
      const recent = messages.get(conversation.id)?.messages ?? [];
      if (
        !eligible(customer) ||
        !recent.length ||
        recent.some(
          (m) =>
            !owned(m) ||
            m.conversationId !== conversation.id ||
            m.customerId !== customer.id ||
            simulated.test(m.origin) ||
            simulated.test(m.externalReference ?? ''),
        )
      )
        return [];
      const last = recent.at(-1)!;
      const channel = verified.get(last.channelId);
      if (
        !channel ||
        channel.customerId !== customer.id ||
        channel.type !== last.channelType ||
        recent.some((m) => m.direction !== last.direction && Date.parse(m.occurredAt) === Date.parse(last.occurredAt)) ||
        !last.originalText.trim() ||
        (last.origin === 'WHATSAPP_CLOUD' && (channel.type !== 'WHATSAPP' || !last.externalReference?.startsWith('wa:'))) ||
        (last.origin === 'IMAP_SYNC' && (channel.type !== 'EMAIL' || !last.externalReference?.startsWith('imap:'))) ||
        (last.origin === 'ZOHO_API_SYNC' && (channel.type !== 'EMAIL' || !last.externalReference?.startsWith('zoho:')))
      )
        return [];
      if (last.direction === 'OUTBOUND' && scheduled.has(customer.id)) {
        reasons.set(customer.id, '已有订单复购计划');
        return [];
      }
      const item = decide(customer, conversation, recent, history.get(customer.id) ?? [], now, signals, cycles);
      if (!history.get(customer.id)?.some((plan) => plan.status === 'OPEN'))
        reasons.set(customer.id, item ? '超出本轮上限或复查中止' : '未到约定日期或暂无可安排事项');
      return item ? [{ item, customer, conversation, last, channel }] : [];
    })
    .sort(
      (a, b) =>
        rank[a.item.kind] - rank[b.item.kind] || a.item.dueAt.localeCompare(b.item.dueAt) || a.customer.id.localeCompare(b.customer.id),
    );

  const items: Review[] = [];
  for (const { item, customer, conversation, last, channel } of candidates) {
    if (!reasons.has(customer.id)) continue;
    if (items.length >= limit || (options.active && !(await options.active()))) break;
    reasons.set(customer.id, '已有其他安排或最新状态待核实');
    const id = reviewId(last, item);
    const process = async (): Promise<Review | null> => {
      // Write-time checks run on one pg transaction client, in order.
      const current = await repo.getCustomer(p, customer.id);
      const tasks = await repo.listCustomerTasks(p, customer.id);
      const outreach = await repo.listOutreachDrafts(p, customer.id);
      const replies = await repo.listReplyDrafts(p, conversation.id);
      const existing = await repo.getFollowUpPlan(p, id);
      const deal = await repo.getActiveCustomerOpportunity(p, customer.id);
      const policy = await contactPolicies(repo, p, companyId, customer.id);
      const targets = await repo.listCustomerChannels(p, customer.id);
      const thread = await repo.getConversation(p, conversation.id);
      if (
        !current ||
        !owned(current) ||
        !eligible(current) ||
        current.updatedAt !== customer.updatedAt ||
        !thread ||
        thread.followUpAt !== conversation.followUpAt ||
        !thread.lastMessageAt ||
        Date.parse(thread.lastMessageAt) !== Date.parse(last.occurredAt) ||
        thread.state !== conversation.state ||
        current.nextActionAt !== customer.nextActionAt ||
        existing ||
        deal ||
        policy.blocked.has(customer.id) ||
        tasks.some((t) => !['DONE', 'CANCELLED'].includes(t.status)) ||
        !targets.some((t) => t.id === channel.id && t.address === channel.address && confirmedOutreachChannel(t))
      )
        return null;
      const all = [...outreach, ...replies];
      if (
        all.some(
          (d) =>
            ['DRAFT', 'REVIEWED', 'COPIED', 'SENDING'].includes(d.status) ||
            (d.status === 'EXECUTED' && d.executedAt && Date.parse(d.executedAt) > Date.parse(last.occurredAt)),
        )
      )
        return null;
      if (last.direction === 'OUTBOUND' && last.origin !== 'MANUAL_IMPORT') {
        if (
          !['ZOHO_API', 'SMTP_API', 'REPLY_EXECUTION', 'OUTREACH_EXECUTION'].includes(last.origin) ||
          !all.some(
            (d) =>
              owned(d) &&
              d.status === 'EXECUTED' &&
              d.channelId === last.channelId &&
              d.executedAt &&
              Date.parse(d.executedAt) === Date.parse(last.occurredAt) &&
              !simulated.test(d.modelMode) &&
              !simulated.test(d.modelProvider) &&
              (d.localizedText === last.originalText ||
                (last.origin === 'SMTP_API' &&
                  d.externalReference === last.externalReference &&
                  last.originalText === 'Subject: ' + d.subject + '\n\n' + d.localizedText)),
          )
        )
          return null;
      }
      if (!options.apply) return item;
      if (options.active && !(await options.active())) return null;
      const plan = await repo.replaceOpenFollowUpPlan(p, {
        id,
        skipIfOpen: true,
        expectedMessageId: last.id,
        expectedConversationState: conversation.state,
        companyId,
        customerId: customer.id,
        conversationId: conversation.id,
        ownerUserId: customer.ownerUserId,
        reason: item.kind === 'REPLY' ? 'REPLY_ACTION' : item.kind === 'REVIEW' ? 'NURTURE_WAKE' : 'SIGNAL_REVIEW',
        priority: item.kind === 'REVIEW' ? 'LOW' : item.kind === 'CHECK' ? 'MEDIUM' : 'HIGH',
        dueAt: item.dueAt,
        suggestedChannelId: null,
        suggestedChannelType: null,
        communicationSummary: item.why,
        enterpriseSignalSummary: '',
        enterpriseSignalObservedAt: null,
        missingInformation: [],
        riskAssessment: '仅供内部复核，未获准发送',
        recommendedAction: item.next,
        messageGoal: '核对已有往来和客户意向',
        rationale: [item.why, '最近往来时间 ' + last.occurredAt],
        modelProvider: 'system',
        modelName: model,
        modelMode: 'live',
      });
      if (plan.id !== id || plan.status !== 'OPEN') return null;
      await repo.appendAudit(p, {
        action: 'follow_up.relationship_review',
        entityType: 'follow_up_plan',
        entityId: id,
        requestId: 'relationship-care:' + id,
        after: { companyId, customerId: customer.id, messageId: last.id, kind: item.kind, dueAt: item.dueAt },
      });
      return { ...item, planId: id };
    };
    try {
      const result = options.apply ? await repo.atomic(p, 'delivery:' + customer.id, process) : await process();
      if (result) {
        items.push(result);
        reasons.delete(customer.id);
      }
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'FOLLOWUP_CONTEXT_CHANGED') throw error;
    }
  }
  const totals = new Map<string, number>();
  for (const reason of reasons.values()) totals.set(reason, (totals.get(reason) ?? 0) + 1);
  const skipReasons = [...totals].map(([reason, count]) => ({ reason, count }));
  return { checked: byCustomer.size, created: options.apply ? items.length : 0, skipped: reasons.size, skipReasons, items };
}

/** Read-only priority check shared with sequence preparation and final dispatch. */
export function purchasePriority(
  c: Customer,
  now: number,
  traces: SupplyTrace[],
  orders: ReturnType<typeof orderCycles>,
  sent: number,
  done: number,
): Review | null {
  const review = (kind: Review['kind'], why: string, next: string, at: number): Review | null =>
    at <= now ? { kind, why, next, customerId: c.id, name: c.legalName, dueAt: new Date(at).toISOString() } : null;
  const signal = latestPurchase(c, traces, now);
  if (signal && signal.at > Math.max(sent, done))
    return review(
      'CHECK',
      '客户新发布了「' + signal.product + '」询价，截止 ' + signal.deadline,
      '先查看供应链追查中的原文，核对规格、当地准入和客户约定，不自动联系',
      signal.at,
    );
  const cycles = orders.filter((o) => o.customerId === c.id).map(({ product, cycle }) => ({ product, cycle }));
  for (const t of traces) {
    if (t.stale || t.country !== c.countryCode || !domainKey(c.domain)) continue;
    for (const row of t.candidates) {
      if (
        !row.purchases ||
        !row.identityChecked ||
        row.priority === 'HOLD' ||
        row.review?.fit === 'HOLD' ||
        row.company.trim().toLowerCase() !== c.legalName.trim().toLowerCase() ||
        domainKey(row.website) !== domainKey(c.domain)
      )
        continue;
      if (row.review?.missing.some((gap) => /目标市场|本方产品|客户类型/.test(gap))) continue;
      const renewal = contractWindows(
        row.purchases.rows.filter(
          (r) =>
            r.country === t.country &&
            r.buyer.toLowerCase().trim() === c.legalName.toLowerCase().trim() &&
            (!r.buyerId || !row.companyId || r.buyerId === row.companyId),
        ),
        isoDay(now),
      ).find((w) => w.due && Date.parse(w.at) > Math.max(sent, done));
      if (renewal)
        return review(
          'CHECK',
          '「' + t.product.slice(0, 100) + '」原合同列明 ' + renewal.end + ' 到期',
          '核实合同是否延期或重新采购、当前采购负责人及上一轮沟通意向。仅安排内部复核',
          Date.parse(renewal.at),
        );
      if (row.purchases.cycle) cycles.push({ product: t.product, cycle: row.purchases.cycle });
    }
  }
  const due = cycles
    .filter(
      ({ cycle }) => cycle.reviewAt <= isoDay(now) && isoDay(now) <= cycle.latest && Date.parse(cycle.reviewAt) > Math.max(sent, done),
    )
    .sort((a, b) => a.cycle.latest.localeCompare(b.cycle.latest))[0];
  if (due)
    return review(
      'CHECK',
      '「' + due.product.slice(0, 100) + '」进入预计复购复核期，历史间隔约 ' + due.cycle.intervalDays + ' 天',
      '预计窗口 ' + due.cycle.earliest + ' 至 ' + due.cycle.latest + '，先核实消耗、库存、预算和上次交付反馈，不能视为新询价',
      Date.parse(due.cycle.reviewAt),
    );
  return null;
}
