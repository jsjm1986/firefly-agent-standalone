/**
 * 状态机守卫测试 —— 锁定旧 routes 移植语义：
 * 宽/窄双轨语言映射（outreach.js vs conversations.js）、草稿 parent/supersede 选择、
 * OUTREACH_STATE_CONFLICT 竞态守卫、商机创建前置资格门槛顺序、回复草稿专用不可变文案。
 */
import { describe, expect, it } from 'vitest';
import {
  inferOutreachLanguage,
  inferReplyLanguage,
  inferLanguage,
  latestReplaceableDraftId,
  latestReplaceableReplyDraftId,
  assertOutreachTransitionApplied,
  requireOutreachDraftTransition,
  assertOpportunityCreateEligible,
  assertReplyDraftMutable,
  assertDraftMutable,
  type OutreachDraftTransitionStore,
} from '../src/state-machines/index.js';

describe('国家→语言双轨映射（对照表）', () => {
  // [countryCode, 触达宽映射, 回复窄映射]
  const table: Array<[string, string, string]> = [
    ['ES', 'Spanish', 'Spanish'],
    ['MX', 'Spanish', 'English'], // 窄映射不推 Spanish
    ['AR', 'Spanish', 'English'],
    ['CL', 'Spanish', 'English'],
    ['CO', 'Spanish', 'English'],
    ['PE', 'Spanish', 'English'],
    ['BR', 'Portuguese', 'Portuguese'],
    ['PT', 'Portuguese', 'Portuguese'],
    ['SA', 'Arabic', 'Arabic'],
    ['AE', 'Arabic', 'Arabic'],
    ['QA', 'Arabic', 'Arabic'],
    ['EG', 'Arabic', 'Arabic'],
    ['FR', 'French', 'French'],
    ['SN', 'French', 'English'], // 窄映射不推 French
    ['CI', 'French', 'English'],
    ['MA', 'French', 'English'],
    ['US', 'English', 'English'],
    ['CN', 'English', 'English'],
    ['IN', 'English', 'English'],
  ];
  for (const [code, outreach, reply] of table) {
    it(`${code}：触达=${outreach} 回复=${reply}`, () => {
      expect(inferOutreachLanguage(code)).toBe(outreach);
      expect(inferReplyLanguage(code)).toBe(reply);
    });
  }
  it('inferLanguage 保留为宽映射别名', () => {
    expect(inferLanguage('MX')).toBe('Spanish');
    expect(inferLanguage).toBe(inferOutreachLanguage);
  });
  it('宽映射大小写归一（mx→Spanish）；窄映射不归一（旧行为原样保留）', () => {
    expect(inferOutreachLanguage('mx')).toBe('Spanish');
    expect(inferReplyLanguage('es')).toBe('English'); // 旧窄映射严格相等比较，小写不命中
  });
});

describe('草稿 parent/supersede 链选择', () => {
  const drafts = [
    { id: 'd1', channelId: 'ch1', status: 'EXECUTED' },
    { id: 'd2', channelId: 'ch1', status: 'DRAFT' },
    { id: 'd3', channelId: 'ch2', status: 'REVIEWED' },
    { id: 'd4', channelId: 'ch1', status: 'SUPERSEDED' },
  ];
  it('触达：取同渠道最新未执行且未替代草稿（否定清单）', () => {
    expect(latestReplaceableDraftId(drafts, 'ch1')).toBe('d2');
    expect(latestReplaceableDraftId(drafts, 'ch2')).toBe('d3');
    expect(latestReplaceableDraftId(drafts, 'chX')).toBeNull();
  });
  it('触达：全部 EXECUTED/SUPERSEDED 时返回 null', () => {
    expect(latestReplaceableDraftId([{ id: 'x', channelId: 'c', status: 'EXECUTED' }], 'c')).toBeNull();
  });
  it('回复：取同渠道 DRAFT/COPIED/REVIEWED 草稿（正向清单）', () => {
    expect(latestReplaceableReplyDraftId(drafts, 'ch1')).toBe('d2');
    expect(latestReplaceableReplyDraftId(drafts, 'ch2')).toBe('d3');
    expect(latestReplaceableReplyDraftId([{ id: 'x', channelId: 'c', status: 'EXECUTED' }], 'c')).toBeNull();
    expect(latestReplaceableReplyDraftId([{ id: 'x', channelId: 'c', status: 'SUPERSEDED' }], 'c')).toBeNull();
    expect(latestReplaceableReplyDraftId([{ id: 'x', channelId: 'c', status: 'COPIED' }], 'c')).toBe('x');
  });
});

describe('OUTREACH_STATE_CONFLICT 竞态守卫（outreach.js L340-342）', () => {
  it('条件更新落空（null）→ 409 OUTREACH_STATE_CONFLICT 旧文案', () => {
    expect(() => assertOutreachTransitionApplied(null)).toThrowError(
      expect.objectContaining({ statusCode: 409, code: 'OUTREACH_STATE_CONFLICT', message: '草稿状态已变化，请刷新后重试' }),
    );
    expect(() => assertOutreachTransitionApplied(undefined)).toThrowError(expect.objectContaining({ code: 'OUTREACH_STATE_CONFLICT' }));
  });
  it('条件更新命中 → 原样返回草稿', () => {
    const draft = { id: 'd', status: 'REVIEWED' };
    expect(assertOutreachTransitionApplied(draft)).toBe(draft);
  });
});

describe('requireOutreachDraftTransition 完整守卫链（outreach.js requireDraftTransition）', () => {
  function makeStore(before: { status: string } | null, transitionResult: unknown): OutreachDraftTransitionStore & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      async getOutreachDraft() {
        calls.push('get');
        return before;
      },
      async transitionOutreachDraft() {
        calls.push('transition');
        return transitionResult;
      },
    };
  }
  it('草稿不存在 → 404 NOT_FOUND', async () => {
    const store = makeStore(null, null);
    await expect(requireOutreachDraftTransition(store, {}, 'd1', 'DRAFT', 'REVIEWED')).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOT_FOUND',
    });
    expect(store.calls).toEqual(['get']);
  });
  it('状态不符 → 409 INVALID_OUTREACH_STATE，不执行条件更新', async () => {
    const store = makeStore({ status: 'COPIED' }, null);
    await expect(requireOutreachDraftTransition(store, {}, 'd1', 'DRAFT', 'REVIEWED')).rejects.toMatchObject({
      statusCode: 409,
      code: 'INVALID_OUTREACH_STATE',
    });
    expect(store.calls).toEqual(['get']);
  });
  it('条件更新落空 → 409 OUTREACH_STATE_CONFLICT', async () => {
    const store = makeStore({ status: 'DRAFT' }, null);
    await expect(requireOutreachDraftTransition(store, {}, 'd1', 'DRAFT', 'REVIEWED')).rejects.toMatchObject({
      statusCode: 409,
      code: 'OUTREACH_STATE_CONFLICT',
    });
    expect(store.calls).toEqual(['get', 'transition']);
  });
  it('正常流转 → 返回更新后草稿', async () => {
    const updated = { id: 'd1', status: 'REVIEWED' };
    const store = makeStore({ status: 'DRAFT' }, updated);
    await expect(requireOutreachDraftTransition(store, {}, 'd1', 'DRAFT', 'REVIEWED')).resolves.toBe(updated);
  });
});

describe('assertOpportunityCreateEligible 商机创建前置资格（门槛顺序锁定）', () => {
  const passing = {
    activeOpportunityExists: false,
    hasCompanyAndProfile: true,
    hasConversation: true,
    hasInboundMessage: true,
    approvedClaimCount: 1,
    customerCompanyId: 'co1',
    companyId: 'co1',
  };
  it('全部满足 → 不抛错', () => {
    expect(() => assertOpportunityCreateEligible(passing)).not.toThrow();
  });
  it('已有活跃商机 → 409 ACTIVE_OPPORTUNITY_EXISTS（优先级最高，先于画像检查）', () => {
    expect(() => assertOpportunityCreateEligible({ ...passing, activeOpportunityExists: true, hasCompanyAndProfile: false })).toThrowError(
      expect.objectContaining({ statusCode: 409, code: 'ACTIVE_OPPORTUNITY_EXISTS', message: '该客户已有活跃商机，请进入现有项目推进' }),
    );
  });
  it('无企业画像 → 409 PROFILE_REQUIRED', () => {
    expect(() => assertOpportunityCreateEligible({ ...passing, hasCompanyAndProfile: false })).toThrowError(
      expect.objectContaining({ statusCode: 409, code: 'PROFILE_REQUIRED', message: '请先完成企业画像' }),
    );
  });
  it('无会话 → 409 CONVERSATION_REQUIRED', () => {
    expect(() => assertOpportunityCreateEligible({ ...passing, hasConversation: false })).toThrowError(
      expect.objectContaining({ statusCode: 409, code: 'CONVERSATION_REQUIRED', message: '商机必须来自真实客户会话' }),
    );
  });
  it('无客户 INBOUND 回复 → 409 INBOUND_EVIDENCE_REQUIRED', () => {
    expect(() => assertOpportunityCreateEligible({ ...passing, hasInboundMessage: false })).toThrowError(
      expect.objectContaining({ statusCode: 409, code: 'INBOUND_EVIDENCE_REQUIRED', message: '至少需要一条客户真实回复才能评估商机' }),
    );
  });
  it('无已批准事实 → 409 APPROVED_CLAIM_REQUIRED', () => {
    expect(() => assertOpportunityCreateEligible({ ...passing, approvedClaimCount: 0 })).toThrowError(
      expect.objectContaining({ statusCode: 409, code: 'APPROVED_CLAIM_REQUIRED', message: '至少需要一条已批准企业事实' }),
    );
  });
  it('客户不属本企业 → 404 NOT_FOUND（在全部资源门槛之后核对，与旧顺序一致）', () => {
    expect(() => assertOpportunityCreateEligible({ ...passing, customerCompanyId: 'other' })).toThrowError(
      expect.objectContaining({ statusCode: 404, code: 'NOT_FOUND' }),
    );
    // 顺序验证：既有画像缺失又是归属不符时，先抛 PROFILE_REQUIRED 而非 404
    expect(() => assertOpportunityCreateEligible({ ...passing, hasCompanyAndProfile: false, customerCompanyId: 'other' })).toThrowError(
      expect.objectContaining({ code: 'PROFILE_REQUIRED' }),
    );
  });
  it('门槛链顺序：会话缺失优先于 INBOUND/事实缺失', () => {
    expect(() =>
      assertOpportunityCreateEligible({ ...passing, hasConversation: false, hasInboundMessage: false, approvedClaimCount: 0 }),
    ).toThrowError(expect.objectContaining({ code: 'CONVERSATION_REQUIRED' }));
    expect(() => assertOpportunityCreateEligible({ ...passing, hasInboundMessage: false, approvedClaimCount: 0 })).toThrowError(
      expect.objectContaining({ code: 'INBOUND_EVIDENCE_REQUIRED' }),
    );
  });
});

describe('回复草稿不可变专用文案（conversations.js L144-145）', () => {
  it('EXECUTED/SUPERSEDED → 409 DRAFT_IMMUTABLE「该版本不能修改」', () => {
    expect(() => assertReplyDraftMutable('EXECUTED')).toThrowError(
      expect.objectContaining({ statusCode: 409, code: 'DRAFT_IMMUTABLE', message: '该版本不能修改' }),
    );
    expect(() => assertReplyDraftMutable('SUPERSEDED')).toThrowError(expect.objectContaining({ message: '该版本不能修改' }));
  });
  it('DRAFT/REVIEWED/COPIED 可修改', () => {
    for (const status of ['DRAFT', 'REVIEWED', 'COPIED']) {
      expect(() => assertReplyDraftMutable(status)).not.toThrow();
    }
  });
  it('触达默认文案与回复专用文案有意区分', () => {
    expect(() => assertDraftMutable('EXECUTED')).toThrowError(expect.objectContaining({ message: '已执行或已被替代的版本不能修改' }));
  });
});
