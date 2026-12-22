import { contactPolicies } from './contact-policy.js';
import { AppError, type Principal } from '@firefly/shared';
import type { CustomerChannel, Repository } from './types.js';

export function confirmedOutreachChannel(channel: CustomerChannel): boolean {
  return channel.type !== 'WEBSITE' && ['OPERATOR_CONFIRMED', 'VERIFIED'].includes(channel.verificationStatus);
}

export async function customerVerification(repository: Repository, principal: Principal, customerId: string) {
  const [tasks, channels] = await Promise.all([
    repository.listCustomerTasks(principal, customerId),
    repository.listCustomerChannels(principal, customerId),
  ]);
  const hasConfirmedChannel = channels.some(confirmedOutreachChannel);
  const pendingTasks = tasks.filter((task) => !['DONE', 'CANCELLED'].includes(task.status)).length;
  return { tasks, channels, hasConfirmedChannel, pendingTasks };
}

export async function assertOutreachReady(repository: Repository, principal: Principal, customerId: string): Promise<void> {
  const { pendingTasks, hasConfirmedChannel } = await customerVerification(repository, principal, customerId);
  if (pendingTasks) throw new AppError(409, 'CUSTOMER_TASKS_PENDING', `仍有 ${pendingTasks} 项核验任务未完成，不能进入触达`);
  if (!hasConfirmedChannel)
    throw new AppError(409, 'CONFIRMED_CHANNEL_REQUIRED', '至少需要一个经运营确认的邮箱、LinkedIn、Facebook或WhatsApp渠道');
}

/** 重新读取客户和指定渠道；历史审批不能替代执行时检查。 */
export async function assertContact(
  repository: Repository,
  principal: Principal,
  target: { companyId: string; customerId: string; channelId: string },
  kind: 'outreach' | 'reply' | 'quotation' | 'template',
  ownSendingId?: string,
  opts?: { preparation?: boolean },
) {
  const { companyId, customerId, channelId } = target;
  const customer = await repository.getCustomer(principal, customerId);
  if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
  if (customer.status === 'DISQUALIFIED') throw new AppError(409, 'CUSTOMER_DISQUALIFIED', '客户已排除。请先确认是否恢复联系。');
  const rule = (await contactPolicies(repository, principal, companyId, customerId)).blocked.get(customerId);
  if (rule)
    throw new AppError(
      409,
      rule.action === 'stop' ? 'CONTACT_STOPPED' : 'CONTACT_PAUSED',
      (rule.until ? '已暂停联系至 ' + rule.until : '已停止联系') + '。' + rule.reason,
    );
  const conversation = await repository.getCustomerConversation(principal, customerId);
  // 培育节奏闸只约束真实联络（执行/复制外发），不约束内部准备（拟稿/复核）——
  // 拟稿不联络客户：预先备好稿件恰是培育期结束即发的正确姿势；若连准备都闸，
  // 与「依据过期须重拟」合成用户死锁（批不准×拟不出，仿真实测复现）。
  if (
    !opts?.preparation &&
    customer.status === 'NURTURING' &&
    customer.nextActionAt &&
    Date.parse(customer.nextActionAt) > Date.now() &&
    conversation?.state !== 'NEEDS_REPLY'
  )
    throw new AppError(409, 'CONTACT_PAUSED', '客户仍在培育期，请到约定日期再联系。');
  if (kind === 'outreach') {
    if (conversation?.lastMessageAt) throw new AppError(409, 'EXISTING_CONVERSATION', '客户已有沟通记录，请在统一会话继续联系');
    // NURTURING 属核验后状态（全库惯例：buyer-feedback-learning/relationship-care/supply-chain
    // 均以 READY/ACTIVE/NURTURING 为可作业集）——核验未完成态只有 VERIFYING（下方统一闸）与
    // DISQUALIFIED（顶部闸）。培育客户的联络时机由上方节奏闸（nextActionAt）管教，readiness
    // 闸管「能不能」不管「什么时候」；若把 NURTURING 当未核验拦截，消息「请先完成客户核验」
    // 还是事实错误（核验早已完成）。
    if (!['READY_FOR_OUTREACH', 'ACTIVE', 'NURTURING'].includes(customer.status))
      throw new AppError(409, 'CUSTOMER_NOT_READY', '请先完成客户核验');
  }
  const { pendingTasks, channels } = await customerVerification(repository, principal, customerId);
  if (pendingTasks) throw new AppError(409, 'CUSTOMER_TASKS_PENDING', '仍有 ' + pendingTasks + ' 项核验任务未完成，请先核对客户信息');
  if (customer.status === 'VERIFYING')
    throw new AppError(409, 'CUSTOMER_NOT_READY', '请先核对客户身份并确认可以联系，已验证的邮箱仍可接收来信。');
  const channel = channels.find((item) => item.id === channelId && item.companyId === companyId && confirmedOutreachChannel(item));
  if (!channel) throw new AppError(409, 'CHANNEL_NOT_READY', '请重新核对该客户的联系渠道');
  if (kind === 'outreach' || kind === 'template') {
    const { salesContext, decideSales, assertSalesRecipient } = await import('../workflows/sales-decision.js');
    const sales = decideSales(await salesContext(repository, principal, companyId), customer);
    assertSalesRecipient(sales, channel.address);
    if (sales.address && channel.type !== 'EMAIL')
      throw new AppError(409, 'PROCUREMENT_RECIPIENT_CHANGED', '本次需求需通过已核对的工作邮箱联系');
  }
  // 模板语义注解：模板是主动触达营销向量，不是对具体来信的回复——
  // 故不套用 EXISTING_CONVERSATION（可为仅有邮件往来的客户首开 WhatsApp 通道），
  // 也不套用 REPLY_CHANNEL_CHANGED（跨渠道主动触达属合规营销动作）；
  // 但销售收件人规则始终执行（kind 纳入上方 outreach 同一分支），不因已有会话豁免。
  // 冷启动状态闸（无 WhatsApp 来信时要求 READY/ACTIVE）在端点层按通道往来判定。
  if (kind === 'reply' && conversation?.lastMessageAt) {
    const latest = (await repository.listRecentConversationMessages(principal, [conversation.id], 1)).get(conversation.id)?.messages.at(-1);
    if (latest?.direction === 'INBOUND' && latest.channelId !== channelId)
      throw new AppError(409, 'REPLY_CHANNEL_CHANGED', '收件人和最新来信渠道不一致，请按原渠道重新拟稿');
  }
  // 首封未收到回执时，客户可能已经来信。换渠道或切换到回复仍须先核对上次发送。
  const [outreach, replies] = await Promise.all([
    repository.listOutreachDrafts(principal, customerId),
    conversation ? repository.listReplyDrafts(principal, conversation.id) : [],
  ]);
  if (
    outreach.some((d) => d.status === 'SENDING' && (kind !== 'outreach' || d.id !== ownSendingId)) ||
    replies.some((d) => d.status === 'SENDING' && (kind !== 'reply' || d.id !== ownSendingId))
  ) {
    throw new AppError(409, 'ALREADY_DISPATCHING', '上一封邮件的发送结果还未确认，请先在客户会话核对发送记录。');
  }
  return channel;
}
