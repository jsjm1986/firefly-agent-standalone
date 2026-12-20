import { describe, it, expect, vi } from 'vitest';
import { discoverInBatches } from '../src/gateways/discovery-batches.js';
import { providerOutputError, ModelProviderError } from '../src/gateways/model-provider-error.js';
import { demandWindow, evidenceRank } from '../src/research/demand-window.js';
import { responseContext, renderCopy, scheduledAction, inquiryContext } from '../src/outreach/copy-context.js';
const request = {
  targetCount: 15,
  company: {},
  profile: { profile: {} },
  criteria: { countries: ['GB', 'DE', 'FR'], product: 'translation services' },
  publicEvidence: ['GB', 'DE', 'FR'].map((countryCode) => ({
    countryCode,
    title: 'proof',
    url: 'https://example.org/',
    excerpt: 'example',
  })),
};
describe('项目研究恢复', () => {
  it('按国分批并缩小失败范围，保留成功结果和缺口', async () => {
    const run = vi.fn(async (x: typeof request) => {
      const country = x.criteria.countries[0]!;
      expect(x.publicEvidence.map((e) => e.countryCode)).toEqual([country]);
      if (country === 'DE' || (country === 'FR' && x.targetCount > 3)) throw providerOutputError('a', 'buyer', 'invalid');
      const lead = { legalName: 'Services', buyerType: 'agency', countryCode: country };
      return { mode: 'live', provider: 'a', model: 'a', leads: [lead, lead, { ...lead, countryCode: 'NZ' }] };
    });
    const out = await discoverInBatches(request, run as never);
    expect(run).toHaveBeenCalledTimes(5);
    expect(out.leads.map((l) => l.countryCode)).toEqual(['GB', 'FR']);
    expect(out.sourceWarning).toContain('DE');
    expect(out.sourceWarning).toContain('缩小');
  });
  it('单国异常自动恢复，认证失败直接返回', async () => {
    const args = { ...request, criteria: { countries: ['GB'] } };
    const pass = vi
      .fn()
      .mockRejectedValueOnce(providerOutputError('a', 'buyer', 'invalid'))
      .mockResolvedValueOnce({ leads: [] });
    await discoverInBatches(args, pass);
    expect(pass.mock.calls[1]![0].targetCount).toBe(3);
    const error = new ModelProviderError('a', 'buyer', 'authentication', false, 'denied');
    const failed = vi.fn().mockRejectedValue(error);
    await expect(discoverInBatches(args, failed)).rejects.toBe(error);
    expect(failed).toHaveBeenCalledOnce();
  });
  it('明确询价后移除首封开发目标，保留人工边界和来信', () => {
    const messages = [{ direction: 'INBOUND' as const, originalText: 'Please quote 1200 pcs of E21 AB, CIF Da Nang.' }];
    const aiExecutionDirectives = { strictRedlinesMustObey: '不得承诺日期' };
    const result = responseContext({
      messages,
      profile: { outreachContext: '找买家', profile: { outreachContext: '找部门', aiExecutionDirectives } },
    });
    expect(result.profile).toEqual({ profile: { aiExecutionDirectives } });
    expect(result.messages).toEqual(messages);
  });
  it('历史、冲突、无依据均不能成为在期采购', () => {
    const now = Date.parse('2026-12-20');
    const row = {
      claim: 'Em andamento',
      sourceUrl: 'https://example.org',
      evidenceType: 'PURCHASE_SIGNAL',
      publishedAt: '2026-12-12',
      sourceExcerpt: 'Data de Abertura: 13.08.2025',
    };
    expect(demandWindow(row, now)).toBe('CONFLICT');
    expect(evidenceRank(95, [], now).score).toBe(0);
    expect(evidenceRank(95, [row], now)).toMatchObject({ score: 49, demandSignals: [] });
    expect(demandWindow({ ...row, publishedAt: null, sourceExcerpt: 'Thời điểm đóng thầu\n14:00\n26/11/2026' }, now)).toBe('HISTORY');
    expect(evidenceRank(91, [{ ...row, sourceExcerpt: 'Closing date 2027-01-30' }], now).score).toBe(91);
  });
  it('保留法人和客户型号，跟进不把计划日当今天', () => {
    const r = renderCopy({ subject: '{{BUYER}}', chineseText: '{{SELLER}}', localizedText: 'We are {{SELLER}}', warnings: [] }, {
      company: { legalName: '品牌甲' },
      customer: { legalName: 'Client Ltd' },
    } as never);
    expect(r.localizedText).toBe('We are 品牌甲');
    expect(r.subject).toBe('Client Ltd');
    expect(
      inquiryContext([{ direction: 'INBOUND', originalText: 'Quote 1200 pcs of E21 AB, CIF Da Nang.' }]).verbatimIdentifiers,
    ).toContain('E21 AB');
    expect(
      scheduledAction({ deterministicContext: { now: '2026-12-20', dueAt: '2026-12-21' } } as never, '今日（12-21 到期日）核实范围'),
    ).toBe('计划日期 2026-12-21。核实范围');
  });
});
