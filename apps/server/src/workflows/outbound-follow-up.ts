import { responseStrategy } from './response-strategy.js';
import { deriveFollowUpSchedule } from '@firefly/domain';
import { AppError, type Principal } from '@firefly/shared';
import type { Conversation, ConversationMessage, Repository } from '../db/types.js';

export async function scheduleOutboundFollowUp(
  repository: Repository,
  principal: Principal,
  conversation: Conversation,
  message: ConversationMessage,
  draftId: string,
) {
  const existing = await repository.getFollowUpPlan(principal, message.id);
  if (existing?.conversationId === conversation.id) return existing;
  // 出站消息会清空会话的 followUpAt。从客户最近的原文恢复约定，避免默认三天覆盖客户指定日期。
  const recent = (await repository.listRecentConversationMessages(principal, [conversation.id], 8)).get(conversation.id)?.messages;
  const incoming = recent?.findLast((m) => m.direction === 'INBOUND' && Date.parse(m.occurredAt) <= Date.parse(message.occurredAt));
  const until = responseStrategy(incoming)?.dueAt;
  const agreed = until && Date.parse(until) > Date.parse(message.occurredAt) ? until : undefined;
  const schedule = deriveFollowUpSchedule({ state: 'WAITING_CUSTOMER', followUpAt: agreed }, Date.parse(message.occurredAt));
  const nextAction = agreed ? '按客户约定内部复查，先核对最新往来，不自动联系' : '等待客户回复，到期核对进展';
  try {
    const plan = await repository.replaceOpenFollowUpPlan(principal, {
      ...schedule,
      id: message.id,
      expectedMessageId: message.id,
      expectedConversationState: 'WAITING_CUSTOMER',
      reuseOpen: true,
      updateAfterOutbound: true,
      companyId: message.companyId,
      customerId: message.customerId,
      conversationId: conversation.id,
      ownerUserId: conversation.ownerUserId,
      suggestedChannelId: message.channelId,
      suggestedChannelType: message.channelType,
      communicationSummary: '已记录对外沟通',
      enterpriseSignalSummary: '',
      enterpriseSignalObservedAt: null,
      missingInformation: [],
      riskAssessment: '',
      recommendedAction: nextAction,
      messageGoal: '确认客户是否收到并回复',
      rationale: [agreed ? '客户来信指定了复查时间' : '按照实际外发时间安排后续跟进'],
      modelProvider: 'system',
      modelName: 'follow-up-schedule',
      modelMode: 'live',
    });
    if (plan.id === message.id && plan.status === 'OPEN')
      await repository.appendAudit(principal, {
        action: 'follow_up.scheduled_after_outbound',
        entityType: 'follow_up_plan',
        entityId: plan.id,
        requestId: `outbound-follow-up:${message.id}`,
        after: { dueAt: plan.dueAt, draftId, messageId: message.id },
      });
    return plan;
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'FOLLOWUP_CONTEXT_CHANGED') throw error;
    return null;
  }
}
