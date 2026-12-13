import { describe, expect, it } from 'vitest';
import { FakeModelGateway } from '../src/gateways/fake-model-gateway.js';
import { OpenAiModelGateway } from '../src/gateways/openai-model-gateway.js';
import { providerHttpError } from '../src/gateways/model-provider-error.js';

describe('获客公开联系人证据核验', () => {
  it('只保留原文可核实的联系地址，企业证据不会把其他邮箱抬升为可用渠道', async () => {
    const contactSource = 'https://buyer.example/team';
    const evidenceSource = 'https://buyer.example/procurement';
    const confirmed = 'Alex Buyer, Buyer, alex@buyer.example';
    const called: string[] = [];
    const fetcher = {
      async fetch(url: string) {
        called.push(url);
        return {
          canonicalUrl: url,
          text: 'Public procurement team. ' + confirmed + '. Alex Buyer, Buyer, procurement@buyer.example',
          title: 'Team',
          warnings: [],
        };
      },
    };
    const mock = new OpenAiModelGateway(
      'fixture-token',
      'fixture',
      'fixture',
      'https://api.example',
      'fixture',
      'openai',
      'OpenAI',
      fetcher,
    );
    const fake = await new FakeModelGateway().discoverBuyers({ company: {}, profile: { profile: {} }, targetCount: 1 });
    const result = {
      leads: [
        {
          ...fake.leads[0],
          evidence: [
            {
              evidenceType: 'COMPANY',
              claim: '示例采购资料',
              sourceUrl: evidenceSource,
              sourceTitle: '采购资料',
              sourceTier: 'PRIMARY',
              confidence: 1,
              publishedAt: null,
            },
          ],
          contacts: [
            {
              fullName: 'Alex Buyer',
              jobTitle: 'Buyer',
              email: 'alex@buyer.example',
              linkedinUrl: 'https://linkedin.example/in/incorrect',
              facebookUrl: null,
              whatsapp: null,
              verificationStatus: 'VERIFIED',
              sourceUrl: contactSource,
              sourceExcerpt: confirmed,
            },
            {
              fullName: 'Alex Buyer',
              jobTitle: 'Buyer',
              email: 'other@buyer.example',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
              verificationStatus: 'VERIFIED',
              sourceUrl: contactSource,
              sourceExcerpt: confirmed,
            },
            {
              fullName: 'Another Buyer',
              jobTitle: 'Buyer',
              email: 'not-on-site@buyer.example',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
              verificationStatus: 'VERIFIED',
              sourceUrl: contactSource,
              sourceExcerpt: 'Another Buyer, Buyer, not-on-site@buyer.example',
            },
            {
              fullName: 'Alex Buyer',
              jobTitle: 'Buyer',
              email: 'lex@buyer.example',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
              verificationStatus: 'VERIFIED',
              sourceUrl: contactSource,
              sourceExcerpt: confirmed,
            },
            {
              fullName: 'Alex Buyer',
              jobTitle: 'Buyer',
              email: 'procurement@buyer.example',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
              verificationStatus: 'VERIFIED',
              sourceUrl: contactSource,
              sourceExcerpt: 'Alex Buyer, Buyer, procurement@buyer.example',
            },
            {
              fullName: 'Missing Source',
              jobTitle: 'Buyer',
              email: 'missing@buyer.example',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
              verificationStatus: 'VERIFIED',
              sourceUrl: 'https://not-in-search.example',
              sourceExcerpt: 'Missing Source, Buyer, missing@buyer.example',
            },
          ],
        },
      ],
    };
    mock.research = async () => ({ outputText: JSON.stringify(result), sourceUrls: new Set([contactSource, evidenceSource]) });
    const research = await mock.discoverBuyers({ company: {}, profile: { profile: {} }, targetCount: 1 });
    expect(called).toEqual([contactSource]);
    expect(research.leads[0]?.['contacts']).toEqual([
      expect.objectContaining({
        fullName: 'Alex Buyer',
        email: 'alex@buyer.example',
        linkedinUrl: null,
        verificationStatus: 'PUBLIC_SOURCE',
        sourceUrl: contactSource,
        sourceExcerpt: confirmed,
      }),
    ]);
    expect(research.leads[0]?.['evidence']).toHaveLength(1);
  });

  it('按官网原文核实带简称的法律主体，同时降级与候选无关的证据', async () => {
    const official = 'https://buyer.example/about';
    const other = 'https://other.example/about';
    const fake = await new FakeModelGateway().discoverBuyers({ company: {}, profile: { profile: {} }, targetCount: 1 });
    const activity = 'Responsável pela distribuição de energia na cidade.';
    const unrelated = 'Outra Distribuição S.A. é a fornecedora do município.';
    const mock = new OpenAiModelGateway('fixture-token', 'fixture', 'fixture', 'https://api.example', 'fixture', 'openai', 'OpenAI', {
      async fetch(url) {
        return {
          canonicalUrl: url,
          text: url === official ? 'Vale Distribuição S.A. ' + activity : unrelated,
          title: 'Sobre nós',
          warnings: [],
        };
      },
    });
    const item = {
      evidenceType: 'ENTITY_IDENTITY',
      claim: '公开主体资料',
      sourceTitle: '关于公司',
      sourceTier: 'PRIMARY',
      publishedAt: null,
      confidence: 0.9,
    };
    mock.research = async () => ({
      sourceUrls: new Set([official, other]),
      outputText: JSON.stringify({
        leads: [
          {
            ...fake.leads[0],
            legalName: 'Vale Distribuição S.A. - VDIS',
            domain: 'buyer.example',
            evidence: [
              { ...item, sourceUrl: official, sourceExcerpt: activity },
              { ...item, sourceUrl: other, sourceExcerpt: unrelated },
            ],
            contacts: [],
          },
        ],
      }),
    });
    const [lead] = (await mock.discoverBuyers({ company: {}, profile: { profile: {} }, targetCount: 1 })).leads;
    expect(lead?.['profile']).toMatchObject({ sourceQuality: { identity: 'SOURCE_CHECKED' } });
    expect(lead?.['evidence']).toEqual([
      expect.objectContaining({ evidenceType: 'ENTITY_IDENTITY', sourceUrl: official, verifiedAt: expect.any(String) }),
      expect.objectContaining({ evidenceType: 'MARKET_CONTEXT', sourceUrl: other, sourceExcerpt: null, confidence: 0.49 }),
    ]);
  });

  it('市场排名只把网页原文支持的国家列为已核对，私有资料不进入搜索输入', async () => {
    const es = 'https://public.example/notice-es';
    const br = 'https://public.example/notice-br';
    const excerpt = 'Notice issued for glass insulator maintenance in Spain';
    const mock = new OpenAiModelGateway('fixture-token', 'fixture', 'fixture', 'https://api.example', 'fixture', 'openai', 'OpenAI', {
      async fetch(url) {
        if (url === br) throw new Error('来源暂时不可访问');
        return { canonicalUrl: url, text: excerpt, title: '采购公告', warnings: [] };
      },
    });
    const input = {
      company: { legalName: '示例制造', internalNotes: 'PRIVATE-COMPANY' },
      profile: { profile: { approvedFacts: ['PRIVATE-FACTS'] } },
      approvedClaims: [{ claimText: 'PRIVATE-CLAIM' }],
      scope: { product: '玻璃绝缘子', countries: ['ES', 'BR'], costSheet: 'PRIVATE-COST' },
    };
    const sample = await new FakeModelGateway().generateMarketAnalysis(input);
    mock.research = async (request) => {
      expect(JSON.stringify(request.user)).not.toContain('PRIVATE-');
      const evidence = [
        {
          evidenceType: 'PURCHASE_SIGNAL',
          claim: '采购线索',
          sourceTitle: '采购公告',
          publishedAt: null,
          sourceTier: 'PRIMARY',
          confidence: 0.9,
          sourceExcerpt: excerpt,
        },
      ];
      return {
        outputText: JSON.stringify({
          ...sample,
          evidence: [
            { ...evidence[0], sourceUrl: es, countryCode: 'ES' },
            { ...evidence[0], sourceUrl: br, countryCode: 'BR' },
          ],
        }),
        sourceUrls: new Set([es, br]),
      };
    };
    const result = await mock.generateMarketAnalysis(input);
    expect(result.evidence).toEqual([
      expect.objectContaining({ countryCode: 'ES', sourceExcerpt: excerpt, verifiedAt: expect.any(String) }),
      expect.objectContaining({ countryCode: 'BR', sourceExcerpt: null, confidence: 0.49 }),
    ]);
    expect(result.analysis['priorityCountries']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ countryCode: 'ES', evidenceStatus: 'SOURCE_CHECKED' }),
        expect.objectContaining({ countryCode: 'BR', evidenceStatus: 'TO_CONFIRM', demandSignals: [] }),
      ]),
    );
  });

  it('来源记录和建议逐项校验，某一行无效不会丢失其他可查的来源', async () => {
    const url = 'https://company.example/news';
    const excerpt = 'This is the full verified excerpt of the source document.';
    const gateway = new OpenAiModelGateway('test', 'test', 'test', 'https://api.example', 'test', 'openai', 'OpenAI', {
      async fetch() {
        return { canonicalUrl: url, text: excerpt, title: '企业官网', warnings: [] };
      },
    });
    const input = { company: {}, profile: { profile: {} }, approvedClaims: [], scope: { product: '软件本地化服务', countries: ['DE'] } };
    const sample = await new FakeModelGateway().generateMarketAnalysis(input);
    const row = {
      evidenceType: 'MARKET_CONTEXT',
      countryCode: 'de',
      sourceExcerpt: excerpt,
      claim: '应用背景',
      sourceUrl: url,
      sourceTitle: '德语案例',
      publishedAt: '2019',
      sourceTier: 'PRIMARY',
      confidence: 0.8,
    };
    gateway.research = async () => ({
      sourceUrls: new Set([url]),
      outputText: JSON.stringify({
        analysis: { ...sample.analysis, acquisitionPlan: [{ market: 'DE', targetCount: 0, firstAction: '', channels: [] }] },
        evidence: [row, { ...row, sourceTier: 'INVALID' }, { ...row, sourceExcerpt: 'x'.repeat(701) }],
      }),
    });
    const result = await gateway.generateMarketAnalysis(input);
    expect(result.analysis.acquisitionPlan).toEqual([]);
    expect(result.analysis.limitations.join('')).toContain('2 项');
    expect(result.evidence).toMatchObject([
      { countryCode: 'DE', sourceExcerpt: excerpt },
      { sourceExcerpt: null, confidence: 0.49 },
    ]);
    expect(result.analysis.priorityCountries[0]).toMatchObject({ countryCode: 'DE', evidenceStatus: 'SOURCE_CHECKED', demandSignals: [] });
  });

  it('供应商 402 计费问题不会被建议连续重试', () => {
    const failure = providerHttpError({ provider: 'DeepSeek', operation: '拟稿', status: 402, responseBody: 'Insufficient Balance' });
    expect(failure.message).toContain('余额不足');
    expect(failure.retryable).toBe(false);
  });

  it('只在供应商明确不支持推理参数时重试同一公开检索请求', async () => {
    const gateway = new OpenAiModelGateway('fixture-token', 'fixture', 'fixture', 'https://api.example');
    const requests: Array<Record<string, unknown>> = [];
    gateway.postResponses = async (body) => {
      requests.push(body);
      if (body['reasoning'])
        throw providerHttpError({
          provider: 'OpenAI',
          operation: '研究',
          status: 400,
          responseBody: JSON.stringify({ error: { code: 'unsupported_parameter', param: 'reasoning.effort' } }),
        });
      return { output_text: '{}', output: [{ type: 'web_search_call', action: { sources: [{ url: 'https://fixture.example/source' }] } }] };
    };
    const response = await gateway.research({ name: 'test', schema: {}, system: '检索公开采购材料', user: {} });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.['reasoning']).toBeUndefined();
    expect(requests[1]?.['tools']).toEqual(requests[0]?.['tools']);
    expect(response.sourceUrls.has('https://fixture.example/source')).toBe(true);
  });

  it('供应商没有返回来源时，只保留待核实状态和可继续的研究方向', async () => {
    const gateway = new OpenAiModelGateway('fixture-token', 'fixture', 'fixture', 'https://api.example');
    gateway.research = async () => ({ outputText: '{"evidence":[{"sourceUrl":""}]}', sourceUrls: new Set() });
    const report = await gateway.generateMarketAnalysis({
      company: {},
      profile: { profile: {} },
      approvedClaims: [],
      scope: { product: '玻璃绝缘子', countries: ['BR'] },
    });
    expect(report.evidence).toEqual([]);
    expect(report.analysis).toMatchObject({ sourceStatus: 'TO_CONFIRM', priorityCountries: [], limitations: expect.any(Array) });
  });

  it('恢复旧版采购条件与公开报告出处，混入一条无效引用仍保留其余有效买家信息', async () => {
    const valid = 'https://buyer.example/procurement';
    const invalid = '无出处';
    const gateway = new OpenAiModelGateway('fixture-token', 'fixture', 'fixture', 'https://api.example');
    const fake = new FakeModelGateway();
    const input = {
      company: { internal: '内部内容' },
      profile: { profile: { note: '高敏商务内容' } },
      targetCount: 1,
      criteria: { countries: ['ES'], requiredSignals: ['公开招标项目'], internal: '内部内容' },
      publicEvidence: [{ url: valid, title: '已核对的采购公告', excerpt: '公开采购实例' }],
    };
    const result = await fake.discoverBuyers(input);
    gateway.research = async (request) => {
      expect(request.user).toMatchObject({
        criteria: { requiredSignals: ['公开招标项目'] },
        publicEvidence: [{ url: valid, excerpt: '公开采购实例' }],
      });
      expect(JSON.stringify(request.user)).not.toMatch(/内部内容|高敏商务内容/);
      const lead = result.leads[0]!;
      return {
        sourceUrls: new Set([valid]),
        outputText: JSON.stringify({
          leads: [
            {
              ...lead,
              evidence: [
                {
                  evidenceType: 'MARKET_CONTEXT',
                  claim: '合法来源',
                  sourceUrl: valid,
                  sourceTitle: '公告',
                  sourceTier: 'PRIMARY',
                  confidence: 0.9,
                  publishedAt: null,
                },
                {
                  evidenceType: 'MARKET_CONTEXT',
                  claim: '无效地址',
                  sourceUrl: invalid,
                  sourceTitle: '无效记录',
                  sourceTier: 'SECONDARY',
                  confidence: 0.9,
                  publishedAt: null,
                },
              ],
            },
          ],
        }),
      };
    };
    expect((await gateway.discoverBuyers(input)).leads).toEqual([
      expect.objectContaining({
        evidence: [expect.objectContaining({ sourceUrl: valid })],
      }),
    ]);
  });
});
