/**
 * 询盘意向评估——会话级 AI 派生事实。
 *
 * 设计纪律：
 * - 只在「有更新来信未被评估」时才花一次模型钱（staleness 闸门），评估失败绝不影响消息写入主链；
 * - 意向是派生事实而非业务状态：模型只读会话内容，结论落 customer_conversations.inquiry_* 五字段；
 * - 无 INBOUND 来信不评估（没有客户信号可判），礼貌性回复不算高意向的纪律写在提示词里。
 */
import type { ModelGateway } from '@firefly/domain';
import type { Conversation, Principal, Repository } from '../db/types.js';

export type InquiryAssessOutcome =
  | { assessed: true; inquiryType: string; heat: string }
  | { assessed: false; reason: 'NO_CONVERSATION' | 'NO_INBOUND' | 'FRESH' | 'CUSTOMER_NOT_FOUND' };

/** 评估保鲜判定：评估时刻不早于最新一封 INBOUND 来信时刻即为新鲜。 */
export function inquiryAssessmentFresh(conversation: Conversation): boolean {
  if (!conversation.inquiryAssessedAt) return false;
  if (!conversation.latestInboundAt) return true;
  return Date.parse(conversation.inquiryAssessedAt) >= Date.parse(conversation.latestInboundAt);
}

export async function assessConversationInquiry(
  repository: Repository,
  gateway: ModelGateway,
  principal: Principal,
  customerId: string,
  options: { force?: boolean } = {},
): Promise<InquiryAssessOutcome> {
  const conversation = await repository.getCustomerConversation(principal, customerId);
  if (!conversation) return { assessed: false, reason: 'NO_CONVERSATION' };
  if (!options.force && inquiryAssessmentFresh(conversation)) return { assessed: false, reason: 'FRESH' };
  const customer = await repository.getCustomer(principal, customerId);
  if (!customer) return { assessed: false, reason: 'CUSTOMER_NOT_FOUND' };
  const messages = (await repository.listConversationMessages(principal, conversation.id)).slice(-30);
  if (!messages.some((m) => m.direction === 'INBOUND')) return { assessed: false, reason: 'NO_INBOUND' };
  const active = await repository.getActiveCustomerOpportunity(principal, customerId);
  const result = await gateway.assessInquiry({
    customer: { legalName: customer.legalName, countryCode: customer.countryCode, buyerType: customer.buyerType },
    channelType: messages.at(-1)?.channelType ?? 'EMAIL',
    messages: messages.map((m) => ({
      direction: m.direction,
      originalText: (m.originalText ?? '').slice(0, 2_000),
      chineseText: m.chineseText ? m.chineseText.slice(0, 2_000) : null,
      occurredAt: m.occurredAt,
    })),
    activeOpportunity: Boolean(active && ['ACTIVE', 'ON_HOLD'].includes(active.status)),
  });
  await repository.updateConversation(principal, conversation.id, {
    inquiryType: result.inquiryType,
    inquiryHeat: result.heat,
    inquirySummary: result.summary,
    inquirySignals: result.signals,
    inquiryAssessedAt: new Date().toISOString(),
  });
  return { assessed: true, inquiryType: result.inquiryType, heat: result.heat };
}

/** 钩子点统一入口：意向评估失败永远不得拖累消息写入/同步主链。 */
export function assessConversationInquiryBestEffort(
  repository: Repository,
  gateway: ModelGateway,
  principal: Principal,
  customerId: string,
): void {
  void assessConversationInquiry(repository, gateway, principal, customerId).catch(() => undefined);
}
