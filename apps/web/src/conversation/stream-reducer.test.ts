/**
 * stream-reducer 契约测试——防抖动基石：
 * 1. ui 块原地替换（同 id）必须保持 item.key 不变——key 稳定 React 才走 DOM diff
 *    而非整卡重挂载（折叠态/交互态/滚动锚定全依赖它）；
 * 2. replaceBlockId 命中保位替换，未命中追加；
 * 3. 纯替换不产生新 key 序列——滚动语义分层（结构变化才强制跟随）依赖此结构信号。
 */
import { describe, expect, it } from 'vitest';
import { applyAgentEvent, initialStreamState, type StreamState } from './stream-reducer';
import type { UiBlock } from '../contracts/types';

function claimBlock(id: string, statuses: string[], claimNs = ''): UiBlock {
  return {
    id,
    component: 'ClaimReviewList',
    intent: '展示待核对的企业画像',
    props: {
      claims: statuses.map((status, i) => ({
        claimId: `${claimNs}c${i}`,
        field: '主营产品',
        value: `事实${i}`,
        status,
      })),
    },
  } as unknown as UiBlock;
}

function feedUiBlock(state: StreamState, block: UiBlock, replaceBlockId?: string): StreamState {
  return applyAgentEvent(state, { type: 'ui.block', block, ...(replaceBlockId ? { replaceBlockId } : {}) } as never);
}

describe('stream-reducer · ui 块替换契约', () => {
  it('同 id 块原地替换后 item.key 逐字符不变（remount 防线）', () => {
    let state = initialStreamState();
    state = feedUiBlock(state, claimBlock('stable-block-id', ['pending', 'pending']));
    const before = state.items.find((item) => item.kind === 'ui');
    expect(before?.key).toBe('block:stable-block-id');

    state = feedUiBlock(state, claimBlock('stable-block-id', ['approved', 'pending']), 'stable-block-id');
    const after = state.items.find((item) => item.kind === 'ui');
    expect(after?.key).toBe('block:stable-block-id');
    expect(after?.key).toBe(before?.key);
    // 内容确实更新为最新事实状态
    const claims = (after as Extract<NonNullable<typeof after>, { kind: 'ui' }>).block.props['claims'] as { status: string }[];
    expect(claims[0]?.status).toBe('approved');
  });

  it('replaceBlockId 命中保位替换；未命中追加末尾', () => {
    let state = initialStreamState();
    state = feedUiBlock(state, claimBlock('block-a', ['pending']));
    state = feedUiBlock(state, {
      id: 'other',
      component: 'Notice',
      intent: 'x',
      props: { title: 't', content: 'c' },
    } as unknown as UiBlock);
    expect(state.items.map((i) => i.key)).toEqual(['block:block-a', 'block:other']);
    // 命中替换 block-a：位置保持首位
    state = feedUiBlock(state, claimBlock('block-a', ['approved']), 'block-a');
    expect(state.items.map((i) => i.key)).toEqual(['block:block-a', 'block:other']);
    // 未命中（ghost id）：追加末尾
    state = feedUiBlock(state, claimBlock('block-c', ['pending'], 'z'), 'ghost-not-exist');
    expect(state.items.at(-1)?.key).toBe('block:block-c');
  });

  it('纯替换后 key 序列指纹不变（滚动分层依赖的结构信号）', () => {
    let state = initialStreamState();
    state = feedUiBlock(state, claimBlock('x', ['pending', 'pending']));
    const fingerprint = state.items.map((i) => i.key).join('');
    state = feedUiBlock(state, claimBlock('x', ['approved', 'pending']), 'x');
    expect(state.items.map((i) => i.key).join('')).toBe(fingerprint);
    // 对照：真实追加必然改变指纹
    state = feedUiBlock(state, claimBlock('y', ['pending']));
    expect(state.items.map((i) => i.key).join('')).not.toBe(fingerprint);
  });
});
