/**
 * 统一资格状态推导（执行方案 4.3）测试。
 *
 * 红线验证：
 * - 未研判（无 qualificationId/verdict）不显示百分比——displayScore 必为 null；
 * - UNVERIFIED/锚定作废不显示百分比；
 * - 合作伙伴独立展示不计入直接买方；竞争/上游/无关入长期培育；
 * - 排序分系资格强度，永不解释成成交概率（nextStepHint 不含概率表述）。
 */
import { describe, expect, it } from 'vitest';
import { qualificationStatusOf } from '../src/workflows/qualification-status.js';

describe('统一资格状态（方案 4.3）', () => {
  it('未研判线索：无 qualificationId 的旧数据——不显示百分比', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', matchScore: 97 });
    expect(v.status).toBe('LEAD_PENDING');
    expect(v.displayScore).toBeNull();
    expect(v.labelZh).toBe('待研判线索');
  });

  it('UNVERIFIED 研判：维度全未知——不显示百分比', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: 'UNVERIFIED', matchScore: 0, qualificationId: 'q-1' });
    expect(v.status).toBe('LEAD_PENDING');
    expect(v.displayScore).toBeNull();
  });

  it('适配买方：QUALIFIED_BUYER 带研判 ID——展示资格强度分但不得称成交概率', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: 'QUALIFIED_BUYER', matchScore: 74, qualificationId: 'q-1' });
    expect(v.status).toBe('QUALIFIED_BUYER');
    expect(v.labelZh).toBe('适配买方');
    expect(v.displayScore).toBe(74);
    expect(v.nextStepHint).not.toMatch(/成交概率|概率/);
  });

  it('合作伙伴独立：POTENTIAL_PARTNER 不计入直接买方', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: 'POTENTIAL_PARTNER', matchScore: 55, qualificationId: 'q-1' });
    expect(v.status).toBe('PARTNER');
    expect(v.isDirectBuyer).toBe(false);
  });

  it('竞争/上游/无关入长期培育或暂不匹配——不展示机会分数', () => {
    for (const verdict of ['COMPETITOR', 'UPSTREAM_SUPPLIER', 'IRRELEVANT']) {
      const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: verdict, matchScore: 60, qualificationId: 'q-1' });
      expect(v.status).toBe('LONG_TERM_NURTURE');
      expect(v.displayScore).toBeNull();
      expect(v.isDirectBuyer).toBe(false);
    }
  });

  it('双轨兼容：旧勘探管道 AI 研判候选（无 qualificationId 有 stage）不误伤为待研判', () => {
    // 旧管道 WEBSITE_DEEP_AI 研判+锚定落库系持久化研判证据——语义等价新管道 qualificationId
    const v = qualificationStatusOf({
      legalName: 'X GmbH',
      aiVerdict: 'QUALIFIED_BUYER',
      matchScore: 68,
      aiQualificationStage: 'WEBSITE_DEEP_AI',
    });
    expect(v.status).toBe('QUALIFIED_BUYER');
    expect(v.displayScore).toBe(68);
    // 但 HEURISTIC 阶段（纯搜索启发式）即使误带 verdict 也不算研判——红线守住
    const h = qualificationStatusOf({
      legalName: 'Y GmbH',
      aiVerdict: 'QUALIFIED_BUYER',
      matchScore: 90,
      aiQualificationStage: 'HEURISTIC',
    });
    expect(h.status).toBe('LEAD_PENDING');
    expect(h.displayScore).toBeNull();
  });

  it('适配买方系唯一直接买方态（当前数据形态下）', () => {
    const v = qualificationStatusOf({ legalName: 'X GmbH', aiVerdict: 'QUALIFIED_BUYER', matchScore: 74, qualificationId: 'q-1' });
    expect(v.isDirectBuyer).toBe(true);
  });
});
