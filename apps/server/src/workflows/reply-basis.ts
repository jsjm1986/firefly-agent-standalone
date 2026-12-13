import { createHash } from 'node:crypto';
import { AppError, type Principal } from '@firefly/shared';
import { assertCurrentClaimBasis } from '../db/profile-facts.js';
import type { ConversationMessage, ReplyDraft, Repository } from '../db/types.js';

export function replyDraftId(runId: string, conversationId: string): string {
  const hash = createHash('sha256').update(`reply:${runId}:${conversationId}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function draftMatchesLatest(draft: ReplyDraft, latest: ConversationMessage | undefined): boolean {
  if (draft.basisMessageId) return draft.basisMessageId === latest?.id;
  if (!latest) return true;
  return draft.createdAt >= latest.createdAt && draft.createdAt >= latest.occurredAt;
}

export async function assertReplyCurrent(repository: Repository, principal: Principal, draft: ReplyDraft): Promise<void> {
  const latest = (await repository.listRecentConversationMessages(principal, [draft.conversationId], 1))
    .get(draft.conversationId)
    ?.messages.at(-1);
  if (!draftMatchesLatest(draft, latest)) throw new AppError(409, 'REPLY_OUTDATED', '会话已有新的往来，请根据最新消息重新拟稿');
}

export async function reusableReply(
  repository: Repository,
  principal: Principal,
  drafts: ReplyDraft[],
  latest: ConversationMessage,
  channelId: string,
  targetLanguage?: string,
): Promise<ReplyDraft | undefined> {
  for (const draft of drafts) {
    if (
      draft.channelId !== channelId ||
      (targetLanguage && draft.targetLanguage !== targetLanguage) ||
      !['DRAFT', 'REVIEWED', 'COPIED'].includes(draft.status) ||
      !draftMatchesLatest(draft, latest)
    )
      continue;
    try {
      await assertCurrentClaimBasis(repository, principal, draft.companyId, draft.evidenceClaimIds ?? [], true);
      return draft;
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'DRAFT_EVIDENCE_CHANGED') throw error;
    }
  }
}
