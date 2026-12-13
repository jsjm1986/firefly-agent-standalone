import { expect, it } from 'vitest';
import { applyHistoryEvents } from '../../conversation/stream-reducer';

it('恢复通知按澄清任务及复核事实去重，保留其他版本', () => {
  const card = (id: string, component: string, props: Record<string, unknown>) => ({ id, component, props });
  const cards = [
    card('old', 'ClaimReviewList', { claims: [{ claimId: 'prev' }] }),
    card('claims1', 'ClaimReviewList', { claims: [{ claimId: 'new', field: '服务' }] }),
    card('question1', 'ProfileClarification', { runId: 'current' }),
    card('claims2', 'ClaimReviewList', { claims: [{ claimId: 'new', field: '主营服务' }] }),
    card('question2', 'ProfileClarification', { runId: 'current' }),
  ];
  const result = applyHistoryEvents(
    cards.map((block, seq) => ({
      id: block.id,
      threadId: 'company',
      seq,
      type: 'ui_block' as const,
      payload: { block },
      createdAt: new Date().toISOString(),
    })),
  );
  expect(result.items.flatMap((item) => (item.kind === 'ui' ? [item.blockId] : []))).toEqual(['old', 'claims2', 'question2']);
});
