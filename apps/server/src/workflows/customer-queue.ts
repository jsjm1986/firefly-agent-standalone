import { salesContext, customerSalesPlan } from './sales-decision.js';
import { responseStrategy } from './response-strategy.js';
import { contactPolicies } from '../db/contact-policy.js';
import { accountAction } from '@firefly/domain';
import type { Conversation, ConversationMessage, Customer, FollowUpPlan, Opportunity, Principal, Repository } from '../db/types.js';

// 部分旧会话在导入历史消息后仍留有先前状态。保留原始记录，只在呈现待办时要求核对。
export function conversationForWork(c: Conversation, last: ConversationMessage | undefined): Conversation {
  const mismatch =
    (c.state === 'NEEDS_REPLY' && last?.direction === 'OUTBOUND') || (c.state === 'WAITING_CUSTOMER' && last?.direction === 'INBOUND');
  return mismatch ? { ...c, state: 'CHECK_HISTORY' } : c;
}

export async function workConversations(repo: Repository, p: Principal, companyId: string) {
  const list = await repo.listConversations(p, companyId);
  const candidates = list.filter((c) => c.state === 'NEEDS_REPLY' || c.state === 'WAITING_CUSTOMER');
  if (!candidates.length) return list;
  const latest = await repo.listRecentConversationMessages(
    p,
    candidates.map((c) => c.id),
    1,
  );
  return list.map((c) => conversationForWork(c, latest.get(c.id)?.messages.at(-1)));
}

/** 看板、对话与客户卡共用相同的客户下一步和时间。一次批量取回最新消息。 */
export async function loadCustomerQueue(
  repository: Repository,
  principal: Principal,
  companyId: string,
): Promise<
  (customer: Customer) => {
    conversation: Conversation | null;
    lastMessage: ConversationMessage | null;
    opportunity: Opportunity | null;
    followUp: FollowUpPlan | null;
    action: ReturnType<typeof accountAction>;
    salesDecision: ReturnType<typeof customerSalesPlan>['decision'] | undefined;
    feedback: ReturnType<typeof responseStrategy>;
    now: number;
    restriction: import('../db/contact-policy.js').Restriction | null;
  }
> {
  const [conversations, opportunities, followUps, reachableIds, policies, sales] = await Promise.all([
    repository.listConversations(principal, companyId),
    repository.listOpportunities(principal, companyId),
    repository.listFollowUpPlans(principal, companyId),
    repository.listReachableCustomerIds(principal, companyId),
    contactPolicies(repository, principal, companyId),
    salesContext(repository, principal, companyId),
  ]);
  const reachable = new Set(reachableIds);
  const byCustomer = new Map(conversations.map((conversation) => [conversation.customerId, conversation] as const));
  const recent = await repository.listRecentConversationMessages(
    principal,
    conversations.map((c) => c.id),
    1,
  );
  // 优先展示最早到期的在办商机，避免新建的远期事项遮住已到期承诺。
  const opportunityByCustomer = new Map<string, Opportunity>();
  const priority = (o: Opportunity) =>
    !['ACTIVE', 'ON_HOLD'].includes(o.status) ? Infinity : o.nextStepAt ? Date.parse(o.nextStepAt) : Number.MAX_SAFE_INTEGER;
  for (const opportunity of opportunities) {
    const current = opportunityByCustomer.get(opportunity.customerId);
    if (
      !current ||
      priority(opportunity) < priority(current) ||
      (priority(opportunity) === priority(current) && opportunity.updatedAt > current.updatedAt)
    ) {
      opportunityByCustomer.set(opportunity.customerId, opportunity);
    }
  }
  // 每客户取「最优先」跟进计划：OPEN 优先；同状态 OPEN 取最早到期，其余取最近更新（旧比较器原样）。
  const followUpByCustomer = new Map<string, FollowUpPlan>();
  for (const plan of followUps) {
    if (plan.reason === 'REPLY_ACTION' && byCustomer.get(plan.customerId)?.state === 'WAITING_CUSTOMER') continue;
    const current = followUpByCustomer.get(plan.customerId);
    if (
      !current ||
      (plan.status === 'OPEN' && current.status !== 'OPEN') ||
      (plan.status === current.status &&
        (plan.status === 'OPEN' ? Date.parse(plan.dueAt) < Date.parse(current.dueAt) : current.updatedAt < plan.updatedAt))
    ) {
      followUpByCustomer.set(plan.customerId, plan);
    }
  }
  const now = Date.now();
  return (customer: Customer) => {
    const original = byCustomer.get(customer.id);
    const lastMessage = original ? recent.get(original.id)?.messages.at(-1) : undefined;
    const conversation = original ? conversationForWork(original, lastMessage) : null;
    const opportunity = opportunityByCustomer.get(customer.id) ?? null;
    const followUp = followUpByCustomer.get(customer.id) ?? null;
    const action = accountAction({
      customer,
      conversation,
      lastMessage,
      opportunity,
      followUp,
      reachable: reachable.has(customer.id),
      now,
    });
    const restriction = policies.blocked.get(customer.id) ?? null;
    if (restriction && customer.status !== 'DISQUALIFIED') {
      action.queue = restriction.until ? 'ENGAGED' : 'CLOSED';
      action.text = (restriction.until ? '暂停联系，到期复查' : '停止联系') + '。' + restriction.reason;
      action.dueAt = restriction.until;
      action.action = 'RECORD';
    }
    if (!restriction && customer.status !== 'DISQUALIFIED' && conversation?.state === 'CHECK_HISTORY') {
      action.queue = 'VERIFY';
      action.text = '上次往来与记录状态不一致，请先核对时间线和草稿';
      action.dueAt = null;
      action.action = 'INBOX';
    }
    let salesDecision;
    if (!restriction && !conversation?.lastMessageAt && ['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status)) {
      const { decision: plan, products } = customerSalesPlan(sales, customer);
      salesDecision = plan;
      if (plan.route === 'HOLD' || plan.route === 'NURTURE') {
        action.queue = plan.route === 'HOLD' ? 'VERIFY' : 'ENGAGED';
        action.action = 'RECORD';
        action.text = plan.reason;
        action.dueAt = customer.nextActionAt ?? (plan.route === 'NURTURE' ? products[0]?.reviewAt : undefined) ?? null;
      }
    }
    const feedback =
      !restriction &&
      customer.status !== 'DISQUALIFIED' &&
      customer.status !== 'VERIFYING' &&
      conversation?.state === 'NEEDS_REPLY' &&
      reachable.has(customer.id)
        ? responseStrategy(lastMessage)
        : undefined;
    if (feedback) {
      action.text = feedback.why + '。' + feedback.next;
      if (feedback.action === 'reply' && lastMessage) action.dueAt = lastMessage.occurredAt;
      if (feedback.action !== 'reply') {
        action.queue = feedback.action === 'check' ? 'VERIFY' : 'ENGAGED';
        action.action = 'INBOX';
        action.dueAt = feedback.dueAt ?? null;
      }
    }
    return { salesDecision, conversation, lastMessage: lastMessage ?? null, opportunity, followUp, action, now, restriction, feedback };
  };
}
