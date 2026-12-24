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
    // 复制态只是便利中间态而非执行前提：用户明示「已在站外发送」即为执行证据，
    // 允许 REVIEWED 直达 EXECUTED——浏览器剪贴板权限等环境因素不得再造成登记死结。
    if (!['REVIEWED', 'COPIED'].includes(current.status))
      throw new AppError(
        409,
        reply ? 'INVALID_DRAFT_TRANSITION' : 'INVALID_OUTREACH_STATE',
        '仅可登记已复核通过、尚未确认发送的草稿。若草稿仍为待复核状态，请先请用户复核通过。',
      );
    if ('conversationId' in current) await assertReplyCurrent(repository, principal, current);
    await assertCurrentClaimBasis(repository, principal, current.companyId, current.evidenceClaimIds ?? [], true);
    await assertContact(repository, principal, current, reply ? 'reply' : 'outreach');
    const patch = { externalReference: input.externalReference ?? null, executionNote: input.executionNote ?? null };
    const fromStatus = current.status as 'REVIEWED' | 'COPIED';
    const draft = reply
      ? await repository.transitionReplyDraft(principal, draftId, fromStatus, 'EXECUTED', patch)
      : await requireOutreachDraftTransition<OutreachDraft>(repository, principal, draftId, fromStatus, 'EXECUTED', patch);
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
