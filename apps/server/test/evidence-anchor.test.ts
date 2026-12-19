/**
 * BE-03 证据逐字锚定：确定性子串校验 + 两条 AI 研判链路的端到端裁决。
 * 核心事故防线：AI 编造/转述/翻译的伪需求依据必须作废（诚实空缺），
 * 逐字摘抄的真依据放行并带 quote 上屏。
 */
import { describe, expect, it } from 'vitest';
import type { ChatProvider } from '../src/harness/types.js';
import { isVerbatimAnchor, normalizeForAnchor, verdictEvidenceAnchor } from '../src/workflows/evidence-anchor.js';
import { deepQualifyProspectWebsiteWithAi, qualifyProspectsWithAi } from '../src/workflows/ai-demand-discovery.js';
import type { ProspectPoolItem } from '@firefly/shared';

describe('evidence-anchor 确定性校验', () => {
  it('逐字切片放行（容忍空白与大小写差异）', () => {
    const material = 'Valsa LLP supplies glass insulators for 500kV transmission lines across Kazakhstan.';
    expect(isVerbatimAnchor('supplies glass insulators for 500kV', material)).toBe(true);
    expect(isVerbatimAnchor('SUPPLIES GLASS INSULATORS', material)).toBe(true);
    expect(normalizeForAnchor('a  \n\t b')).toBe('a b');
  });

  it('编造/转述/翻译拒绝', () => {
    const material = 'Valsa LLP supplies glass insulators for transmission lines.';
    expect(isVerbatimAnchor('they need our products urgently', material)).toBe(false); // 编造
    expect(isVerbatimAnchor('supplies glass insulators of transmission', material)).toBe(false); // 转述改写
    expect(isVerbatimAnchor('供应玻璃绝缘子', material)).toBe(false); // 翻译非逐字
  });

  it('过短与缺失不通过', () => {
    expect(verdictEvidenceAnchor(undefined, 'whatever').ok).toBe(false);
    expect(verdictEvidenceAnchor('short', 'whatever short').ok).toBe(false);
    expect(verdictEvidenceAnchor('', 'material').reason).toBe('missing');
  });
});

const baseProspect: ProspectPoolItem = {
  id: 'pr_test1',
  legalName: 'Valsa LLP',
  countryCode: 'KZ',
  domain: 'valsa.kz',
  status: 'NEW',
  discoveredAt: new Date().toISOString(),
  summary: 'Valsa LLP supplies glass insulators for 500kV transmission lines across Kazakhstan and Central Asia markets.',
  evidenceExcerpt: 'Our product range includes suspension glass insulators up to 500kV for utility customers.',
  sourceUrl: 'http://valsa.kz/catalog',
  matchScore: 50,
} as unknown as ProspectPoolItem;

const dossier = { digestText: '我方：钢化玻璃绝缘子制造厂' } as never;

function scriptedProvider(quote: string | undefined): ChatProvider {
  return {
    name: 'scripted',
    async chat() {
      return {
        content: JSON.stringify({
          evaluations: [
            {
              id: 'pr_test1',
              verdict: 'QUALIFIED_BUYER',
              matchScore: 78,
              buyerCategory: '电力器材经销商',
              demandReason: '主营 500kV 输电线路玻璃绝缘子，正是我方目标下游',
              ...(quote ? { evidenceQuote: quote } : {}),
              outreachAngle: '以 500kV 业绩切入',
            },
          ],
        }),
      } as never;
    },
  } as never;
}

describe('初筛链路锚定（SNIPPET_AI）', () => {
  it('逐字 quote → demandReason 放行且带锚', async () => {
    const result = await qualifyProspectsWithAi(
      scriptedProvider('supplies glass insulators for 500kV transmission lines'),
      dossier,
      undefined,
      [baseProspect],
    );
    expect(result.usedAi).toBe(true);
    const item = result.qualified.find((p) => p.id === 'pr_test1')!;
    expect(item.aiDemandReason).toContain('500kV');
    expect(item.aiEvidenceQuote).toBe('supplies glass insulators for 500kV transmission lines');
  });

  it('编造 quote → demandReason 作废（诚实空缺），裁决分数不受影响', async () => {
    const result = await qualifyProspectsWithAi(scriptedProvider('they desperately need Chinese suppliers'), dossier, undefined, [
      baseProspect,
    ]);
    const item = result.qualified.find((p) => p.id === 'pr_test1')!;
    expect(item.aiDemandReason).toBeUndefined();
    expect(item.aiEvidenceQuote).toBeUndefined();
    expect(item.aiVerdict).toBe('QUALIFIED_BUYER');
    expect(item.matchScore).toBe(78);
  });

  it('缺失 quote → 同样诚实空缺', async () => {
    const result = await qualifyProspectsWithAi(scriptedProvider(undefined), dossier, undefined, [baseProspect]);
    const item = result.qualified.find((p) => p.id === 'pr_test1')!;
    expect(item.aiDemandReason).toBeUndefined();
  });
});

describe('深挖链路锚定（WEBSITE_DEEP_AI）', () => {
  const websiteText =
    'Valsa LLP is a Kazakhstan-based distributor of electrical insulation products. ' +
    'Our product range includes suspension glass insulators up to 500kV for utility customers across Central Asia. ' +
    'We serve national grid operators and EPC contractors.';

  function deepProvider(quote: string | undefined): ChatProvider {
    return {
      name: 'scripted-deep',
      async chat() {
        return {
          content: JSON.stringify({
            verdict: 'QUALIFIED_BUYER',
            matchScore: 86,
            buyerCategory: '电力器材经销商',
            demandReason: '官网明示经营 500kV 悬式玻璃绝缘子并服务电网运营商',
            ...(quote ? { evidenceQuote: quote } : {}),
            outreachAngle: '强调对电网运营商的供货业绩',
          }),
        } as never;
      },
    } as never;
  }

  it('官网逐字 quote → 放行带锚', async () => {
    const result = await deepQualifyProspectWebsiteWithAi(
      deepProvider('suspension glass insulators up to 500kV for utility customers'),
      dossier,
      baseProspect,
      websiteText,
    );
    expect(result.aiDemandReason).toContain('官网明示');
    expect(result.aiEvidenceQuote).toContain('suspension glass insulators');
  });

  it('官网中不存在的 quote（编造）→ 作废', async () => {
    const result = await deepQualifyProspectWebsiteWithAi(
      deepProvider('they import from China regularly'),
      dossier,
      baseProspect,
      websiteText,
    );
    expect(result.aiDemandReason).toBeUndefined();
    expect(result.aiVerdict).toBe('QUALIFIED_BUYER');
  });
});
