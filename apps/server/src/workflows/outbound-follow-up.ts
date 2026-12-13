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
  const schedule = deriveFollowUpSchedule({ state: 'WAITING_CUSTOMER' }, Date.parse(message.occurredAt));
  const nextAction = '等待客户回复，到期核对进展';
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
      rationale: ['按照实际外发时间安排后续跟进'],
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
