import { AppError, type Principal } from '@firefly/shared';
import { requireOutreachDraftTransition } from '@firefly/domain';
import { assertContact } from '../db/customer-verification.js';
import { assertCurrentClaimBasis } from '../db/profile-facts.js';
import type { OutreachDraft, Repository } from '../db/types.js';
import { scheduleOutboundFollowUp } from './outbound-follow-up.js';
import { assertReplyCurrent } from './reply-basis.js';

/** 对话工具、草稿卡和会话页共用一个登记操作，与企业邮箱提交按客户互斥。 */
export async function recordExternalDelivery(
  repository: Repository,
  principal: Principal,
  input: {
    draftId: string;
    kind?: 'outreach' | 'reply' | undefined;
    externalReference?: string | null | undefined;
    executionNote?: string | null | undefined;
  },
  companyId?: string | null,
) {
  const { draftId } = input;
  const missing = () => new AppError(404, 'DRAFT_NOT_FOUND', '草稿不存在');
  const target =
    (input.kind === 'reply' ? null : await repository.getOutreachDraft(principal, draftId)) ??
    (input.kind === 'outreach' ? null : await repository.getReplyDraft(principal, draftId));
  if (!target || (companyId && companyId !== target.companyId)) throw missing();

  return repository.atomic(principal, 'delivery:' + target.customerId, async () => {
    const reply = 'conversationId' in target;
    const current = reply ? await repository.getReplyDraft(principal, draftId) : await repository.getOutreachDraft(principal, draftId);
    if (!current || current.companyId !== target.companyId || current.customerId !== target.customerId) throw missing();
    if (current.status !== 'COPIED')
      throw new AppError(
        409,
        reply ? 'INVALID_DRAFT_TRANSITION' : 'INVALID_OUTREACH_STATE',
        '仅可登记已复制、尚未确认发送的草稿，请先核对发送记录。',
      );
    if ('conversationId' in current) await assertReplyCurrent(repository, principal, current);
    await assertCurrentClaimBasis(repository, principal, current.companyId, current.evidenceClaimIds ?? [], true);
    await assertContact(repository, principal, current, reply ? 'reply' : 'outreach');
    const patch = { externalReference: input.externalReference ?? null, executionNote: input.executionNote ?? null };
    const draft = reply
      ? await repository.transitionReplyDraft(principal, draftId, 'COPIED', 'EXECUTED', patch)
      : await requireOutreachDraftTransition<OutreachDraft>(repository, principal, draftId, 'COPIED', 'EXECUTED', patch);
    if (!draft) throw new AppError(409, 'INVALID_DRAFT_TRANSITION', '草稿已变化，请重新核对');
    const conversation =
      'conversationId' in draft
        ? await repository.getConversation(principal, draft.conversationId)
        : await repository.ensureConversation(principal, draft.companyId, draft.customerId);
    if (!conversation || conversation.customerId !== draft.customerId || conversation.companyId !== draft.companyId) throw missing();
    const message = await repository.createConversationMessage(principal, {
      companyId: draft.companyId,
      customerId: draft.customerId,
      conversationId: conversation.id,
      channelId: draft.channelId,
      channelType: draft.channelType,
      direction: 'OUTBOUND',
      origin: reply ? 'REPLY_EXECUTION' : 'OUTREACH_EXECUTION',
      externalReference: patch.externalReference,
      originalText: draft.localizedText,
      chineseText: draft.chineseText,
      occurredAt: draft.executedAt ?? new Date().toISOString(),
    });
    const followUp = await scheduleOutboundFollowUp(repository, principal, conversation, message, draft.id);
    await repository.appendAudit(principal, {
      action: reply ? 'REPLY_EXECUTED' : 'OUTREACH_EXECUTED',
      entityType: reply ? 'reply_draft' : 'outreach_draft',
      entityId: draft.id,
    });
    return { draft, conversationId: conversation.id, followUp };
  });
}
