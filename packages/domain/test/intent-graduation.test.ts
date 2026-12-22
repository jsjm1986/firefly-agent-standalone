import { describe, expect, it } from 'vitest';
import { FakeModelGateway } from '../src/gateways/fake-model-gateway.js';
import { OpenAiModelGateway } from '../src/gateways/openai-model-gateway.js';

/**
 * 意向分阶梯核验行为锁——根治「悬崖归零」：
 * recent 已核验近期信号→全额采信；有信号但未标注日期/历史性→减半表达「意向不明」；
 * 全无信号→归零。杜绝「无法核验」被错当成「无意向」（TNB/DMED 深研买家 intent 全灭事故）。
 */

const SRC = 'https://volterra-grid.example/tender';
const EXCERPT = 'Volterra Grid Solutions tender for glass insulators published January 2026';

async function probeIntent(observedAt: string | null, withSignal: boolean) {
  const fake = await new FakeModelGateway().discoverBuyers({ company: {}, profile: { profile: {} }, targetCount: 1 });
  const lead = fake.leads[0]!;
  const recent = new Date(Date.now() - 30 * 86400000).toISOString();
  const result = {
    leads: [
      {
        ...lead,
        intentScore: 80,
        evidence: [
          {
            evidenceType: 'PURCHASE_SIGNAL',
            claim: 'buyer tendered glass insulators',
            sourceUrl: SRC,
            sourceTitle: 'Tender',
            sourceTier: 'PRIMARY',
            confidence: 1,
            publishedAt: recent,
            sourceExcerpt: EXCERPT,
          },
        ],
        contacts: [],
        profile: {
          ...lead.profile,
          projectAndPurchaseSignals: withSignal
            ? [{ signal: 'tendering insulators', signalType: 'TENDER', observedAt, sourceUrl: SRC }]
            : [],
        },
      },
    ],
  };
  const mock = new OpenAiModelGateway('fixture-token', 'fixture', 'fixture', 'https://api.example', 'fixture', 'openai', 'OpenAI', {
    async fetch(url: string) {
      return { canonicalUrl: url, text: 'Procurement notice from Volterra Grid Solutions. ' + EXCERPT, title: 'Tender', warnings: [] };
    },
  } as never);
  (mock as { research: unknown }).research = async () => ({ outputText: JSON.stringify(result), sourceUrls: new Set([SRC]) });
  const out = await mock.discoverBuyers({ company: {}, profile: { profile: {} }, targetCount: 1 });
  return out.leads[0]!;
}

describe('意向分阶梯核验——悬崖归零根治', () => {
  it('已核验近期信号 → AI 意向分全额采信', async () => {
    const lead = await probeIntent(new Date(Date.now() - 30 * 86400000).toISOString(), true);
    expect(lead.intentScore).toBe(80);
    expect((lead.profile as { sourceQuality?: { procurement?: string } }).sourceQuality?.procurement).toBe('RECENT');
  });

  it('信号未标注日期（真实世界采购证据常态）→ 减半表达意向不明而非归零', async () => {
    const lead = await probeIntent(null, true);
    expect(lead.intentScore).toBe(40);
  });

  it('全无采购信号 → 归零语义正确', async () => {
    const lead = await probeIntent(null, false);
    expect(lead.intentScore).toBe(0);
  });
});
