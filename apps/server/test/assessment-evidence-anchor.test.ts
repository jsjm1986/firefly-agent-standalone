/**
 * 评估报告摘录逐字锚定（安全终审 Wave 2）。
 *
 * 事故背景：找客车道证据有严格逐字锚定（source-check matchedEvidence），
 * 评估车道「原文参考」却零校验——模型可捏造看似真实的「原文」冒充企业资料
 * 证据，报告读者无法分辨。同一诚实原则的不一致执行即是漏洞。
 */
import { describe, expect, it } from 'vitest';
import { anchorAssessmentOverlayEvidence } from '../src/workflows/trade-assessment.js';

const baseIndicator = {
  code: 'PT1' as never,
  score: 80,
  rationale: '企业具备多年经验',
};

describe('评估报告逐字锚定', () => {
  const corpus = ['遂宁宏明华瓷科技有限公司专业生产 PTC 热敏电阻，产品用于新能源汽车空调、座椅加热系统。'];

  it('逐字命中语料的摘录保留 EVIDENCE 与原文参考', () => {
    const result = anchorAssessmentOverlayEvidence(
      {
        indicators: [
          {
            ...baseIndicator,
            status: 'EVIDENCE' as const,
            evidenceExcerpt: '产品用于新能源汽车空调、座椅加热系统',
            evidenceSourceTitle: '企业官网',
          },
        ],
      } as never,
      corpus,
    );
    expect(result.downgraded).toBe(0);
    expect(result.anchored.indicators[0]?.status).toBe('EVIDENCE');
    expect(result.anchored.indicators[0]?.evidenceExcerpt).toBeTruthy();
  });

  it('空白差异不误杀（语料与摘录双侧空白归一化后命中）', () => {
    // 语料含换行/多重空白（PDF 抽取常态），摘录为单空白——归一化后应命中
    const messyCorpus = ['遂宁宏明华瓷科技有限公司专业生产 PTC 热敏电阻，\n\n产品用于新能源汽车空调、   座椅加热系统。'];
    const result = anchorAssessmentOverlayEvidence(
      {
        indicators: [
          {
            ...baseIndicator,
            status: 'EVIDENCE' as const,
            evidenceExcerpt: '产品用于新能源汽车空调、 座椅加热系统',
            evidenceSourceTitle: '官网',
          },
        ],
      } as never,
      messyCorpus,
    );
    expect(result.downgraded).toBe(0);
    expect(result.anchored.indicators[0]?.status).toBe('EVIDENCE');
  });

  it('全角字符 NFKC 归一后命中（PDF 全角英文常态）', () => {
    const fullwidthCorpus = ['专业生产ＰＴＣ热敏电阻器用于新能源汽车空调系统'];
    const result = anchorAssessmentOverlayEvidence(
      {
        indicators: [
          {
            ...baseIndicator,
            status: 'EVIDENCE' as const,
            evidenceExcerpt: '生产ＰＴＣ热敏电阻器用于新能源汽车空调',
            evidenceSourceTitle: '官网',
          },
        ],
      } as never,
      fullwidthCorpus,
    );
    expect(result.downgraded).toBe(0);
  });

  it('捏造摘录降级 INFERENCE 并撤下原文参考+如实标注', () => {
    const result = anchorAssessmentOverlayEvidence(
      {
        indicators: [
          {
            ...baseIndicator,
            status: 'EVIDENCE' as const,
            evidenceExcerpt: '企业已通过 ISO9001 与 IATF16949 双认证并拥有十二条全自动产线',
            evidenceSourceTitle: '认证页',
          },
        ],
      } as never,
      corpus,
    );
    expect(result.downgraded).toBe(1);
    const indicator = result.anchored.indicators[0]!;
    expect(indicator.status).toBe('INFERENCE');
    expect(indicator.evidenceExcerpt).toBeNull();
    expect(indicator.rationale).toContain('锚定校验');
  });

  it('短于 16 字的摘录不按证据采纳（低成本捏造面）', () => {
    const result = anchorAssessmentOverlayEvidence(
      {
        indicators: [
          {
            ...baseIndicator,
            status: 'EVIDENCE' as const,
            evidenceExcerpt: 'PTC 热敏电阻',
            evidenceSourceTitle: '官网',
          },
        ],
      } as never,
      corpus,
    );
    expect(result.downgraded).toBe(1);
  });

  it('INFERENCE/MISSING 状态不经锚定（语义不变）', () => {
    const result = anchorAssessmentOverlayEvidence(
      {
        indicators: [{ ...baseIndicator, status: 'INFERENCE' as const, evidenceExcerpt: null, evidenceSourceTitle: null }],
      } as never,
      corpus,
    );
    expect(result.downgraded).toBe(0);
    expect(result.anchored.indicators[0]?.status).toBe('INFERENCE');
  });
});
