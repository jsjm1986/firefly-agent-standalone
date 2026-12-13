/**
 * 客户队列七态计算 —— 逐行语义移植自旧系统 `系统文件/apps/api/dist/src/domain/account-queue.js`。
 *
 * 队列：VERIFY / FIRST_TOUCH / REPLY / FOLLOW / OPPORTUNITY / ENGAGED / CLOSED。
 * 纯函数：不读数据库，所有输入由调用方装配。
 */

export const accountQueues = ['VERIFY', 'FIRST_TOUCH', 'REPLY', 'FOLLOW', 'OPPORTUNITY', 'ENGAGED', 'CLOSED'] as const;
export type AccountQueue = (typeof accountQueues)[number];

export interface AccountActionInput {
  customer: {
    status?: string;
    nextActionAt?: string | null;
    nextAction?: string | null;
    ownerUserId?: string | null;
  };
  conversation?: { state?: string } | null;
  lastMessage?: unknown;
  opportunity?: { status?: string; nextStepAt?: string | null; sellerNextStep?: string | null } | null;
  followUp?: { status?: string; reason?: string; dueAt?: string | null; recommendedAction?: string | null } | null;
  reachable?: boolean;
  /** Date.now() 毫秒时间戳 */
  now: number;
}

export interface AccountAction {
  dueAt: string | null;
  ownerId: string | null;
  queue: AccountQueue;
  action: 'RECORD' | 'INBOX' | 'OPPORTUNITY' | 'OUTREACH' | 'VERIFY';
  text: string;
}

export function accountAction({
  customer,
  conversation,
  lastMessage,
  opportunity,
  followUp,
  reachable,
  now,
}: AccountActionInput): AccountAction {
  const plan =
    followUp?.status === 'OPEN' && !(followUp.reason === 'REPLY_ACTION' && conversation?.state === 'WAITING_CUSTOMER') ? followUp : null;
  const openOpportunity = ['ACTIVE', 'ON_HOLD'].includes(opportunity?.status ?? '') ? opportunity : null;
  const deadlines = [customer.nextActionAt, plan?.dueAt, openOpportunity?.nextStepAt]
    .filter((t): t is string => Number.isFinite(Date.parse(t as string)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const dueAt = deadlines[0] || null;
  const base = { dueAt, ownerId: customer.ownerUserId || null };
  if (customer.status === 'DISQUALIFIED') return { ...base, queue: 'CLOSED', action: 'RECORD', text: '查看归档记录' };
  if (conversation?.state === 'NEEDS_REPLY' && lastMessage) return { ...base, queue: 'REPLY', action: 'INBOX', text: '处理客户来信' };
  if ((dueAt && Date.parse(dueAt) <= now) || conversation?.state === 'FOLLOW_UP_DUE') {
    const action = lastMessage ? 'INBOX' : openOpportunity ? 'OPPORTUNITY' : 'RECORD';
    const text =
      dueAt && dueAt === plan?.dueAt
        ? plan.recommendedAction
        : dueAt && dueAt === openOpportunity?.nextStepAt
          ? openOpportunity.sellerNextStep
          : customer.nextAction;
    return { ...base, queue: 'FOLLOW', action, text: text || '处理到期跟进' };
  }
  if (openOpportunity)
    return { ...base, queue: 'OPPORTUNITY', action: 'OPPORTUNITY', text: openOpportunity.sellerNextStep || '推进当前商机' };
  if (lastMessage || customer.status === 'NURTURING')
    return {
      ...base,
      queue: 'ENGAGED',
      action: lastMessage ? 'INBOX' : 'RECORD',
      text: plan?.recommendedAction || customer.nextAction || '安排下一次联系',
    };
  if (reachable && ['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status ?? ''))
    return { ...base, queue: 'FIRST_TOUCH', action: 'OUTREACH', text: '准备首次联系' };
  return { ...base, queue: 'VERIFY', action: 'VERIFY', text: '核验企业与联系渠道' };
}
