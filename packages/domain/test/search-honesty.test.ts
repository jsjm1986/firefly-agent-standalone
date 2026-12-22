import { describe, expect, it } from 'vitest';
import { createDeepSeekWebTools } from '../src/intelligence/deepseek-search.js';
import { executeFrontierExplorationRound } from '../src/intelligence/discovery-frontier.js';
import type { MarketDiscoveryFrontier, DiscoveryFrontierSlice } from '@firefly/shared';

/**
 * 搜索诚实化根治的行为锁：
 * 故障（余额耗尽/鉴权失败/限流/网络异常）必须区别于「真空无候选」——
 * 前者抛出传播并在轮级硬失败，后者才是唯一的空数组合法来源。
 */

function mockRes(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

describe('searchWeb 语义分界——故障绝不伪装成空结果', () => {
  const tools = (fetchFn: typeof fetch) => createDeepSeekWebTools({ apiKey: 'test-key', baseUrl: 'https://api.deepseek.test', fetchFn });

  it('HTTP 错误（余额耗尽 402 形态）抛出带状态的故障，不返回空数组', async () => {
    const t = tools((async () => mockRes(402, { error: { message: 'Insufficient Balance' } })) as unknown as typeof fetch);
    await expect(t.searchWeb({ query: 'test', count: 5 })).rejects.toThrow(/联网搜索失败（HTTP 402）/);
  });

  it('网络异常/超时包装传播——同是故障而非空结果', async () => {
    const t = tools((async () => {
      throw new Error('fetch failed: ECONNRESET');
    }) as unknown as typeof fetch);
    await expect(t.searchWeb({ query: 'test', count: 5 })).rejects.toThrow(/联网搜索异常/);
  });

  it('HTTP 200 空结果才是唯一合法的「无候选」——返回空数组', async () => {
    const t = tools((async () => mockRes(200, { results: [] })) as unknown as typeof fetch);
    const out = await t.searchWeb({ query: 'test', count: 5 });
    expect(out).toEqual([]);
  });
});

function makeSlice(id: string, dimension: DiscoveryFrontierSlice['dimension']): DiscoveryFrontierSlice {
  return {
    id,
    dimension,
    label: `切片-${id}`,
    sublabel: '',
    queryHint: `query-${id}`,
    status: 'PENDING',
    newProspectsFound: 0,
    totalHits: 0,
  };
}

function makeFrontier(slices: DiscoveryFrontierSlice[]): MarketDiscoveryFrontier {
  return {
    frontierKey: 'SA::测试品',
    productName: '测试品',
    offeringMode: 'STANDARD_GOODS',
    industryLabel: '电力设备',
    countryCode: 'SA',
    countryNameZh: '沙特阿拉伯',
    countryNameEn: 'Saudi Arabia',
    languageName: 'Arabic',
    totalRounds: 0,
    totalUniqueProspects: 0,
    verifiedDomainCount: 0,
    enrichedCount: 0,
    promotedCount: 0,
    gleifPageCursor: 1,
    slices,
    seenDomains: [],
    seenNames: [],
    recentRounds: [],
    updatedAt: new Date().toISOString(),
  };
}

const planInput = { productName: '测试品', countryCode: 'SA', offeringMode: 'STANDARD_GOODS' as const };

function hit(url: string) {
  return {
    title: 'Test Buyer Co',
    url,
    snippet: 'industrial buyer',
    summary: '',
    rerankScore: 0.9,
    authority: 1,
    date: null,
  };
}

describe('勘探轮搜索故障语义——全灭硬失败、部分降级如实记录', () => {
  it('全部搜索切片故障 → 整轮抛硬失败，绝不落库「零新增」误导市场判定', async () => {
    const frontier = makeFrontier([makeSlice('s1', 'ARCHETYPE'), makeSlice('s2', 'APPLICATION')]);
    const failingTools = {
      searchWeb: async () => {
        throw new Error('DeepSeek 联网搜索失败（HTTP 402）：Insufficient Balance');
      },
      fetchUrl: async () => null,
    };
    await expect(
      executeFrontierExplorationRound(frontier, [], planInput, {
        deepseekWebTools: failingTools as never,
        skipNetworkProbe: true,
        sliceCount: 2,
      }),
    ).rejects.toThrow(/检索链路故障/);
  });

  it('部分切片故障 → 轮次完成且 roundLog 如实留存降级记录', async () => {
    const frontier = makeFrontier([makeSlice('s1', 'ARCHETYPE'), makeSlice('s2', 'APPLICATION')]);
    let calls = 0;
    const halfTools = {
      searchWeb: async (opts: { query: string }) => {
        calls += 1;
        // s2 切片失败、s1 切片成功（查询串携带切片 id 可分辨）
        if (opts.query.includes('query-s2')) throw new Error('DeepSeek 联网搜索失败（HTTP 429）');
        return [hit('https://alh-test-buyer.example.com/')];
      },
      fetchUrl: async () => null,
    };
    const result = await executeFrontierExplorationRound(frontier, [], planInput, {
      deepseekWebTools: halfTools as never,
      skipNetworkProbe: true,
      sliceCount: 2,
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(result.roundLog.searchFailures?.length).toBe(1);
    expect(result.roundLog.searchFailures![0]).toContain('HTTP 429');
    // 成功切片的候选正常入池——降级不拖垮健康切片
    expect(result.newProspects.length).toBeGreaterThanOrEqual(1);
  });

  it('全部切片成功 → roundLog 无降级记录（健康路径不污染）', async () => {
    const frontier = makeFrontier([makeSlice('s1', 'ARCHETYPE')]);
    const okTools = {
      searchWeb: async () => [hit('https://healthy-buyer.example.com/')],
      fetchUrl: async () => null,
    };
    const result = await executeFrontierExplorationRound(frontier, [], planInput, {
      deepseekWebTools: okTools as never,
      skipNetworkProbe: true,
      sliceCount: 1,
    });
    expect(result.roundLog.searchFailures).toBeUndefined();
  });
});

describe('种子采集编排——DeepSeek 通道故障隔离不拖垮免费权威通道', () => {
  it('DeepSeek 检索全灭 → 采集完成且 coverage 如实记 ERROR（ Gleif 等通道照常）', async () => {
    const { harvestGlobalBuyerSeeds } = await import('../src/intelligence/global-buyer-discovery.js');
    // 免费通道全部返回空（离线夹具）——只验证故障隔离与覆盖度呈报语义
    const offNetFetch = (async () => mockRes(200, { data: [], results: [], query: { search: [] } })) as unknown as typeof fetch;
    const failingTools = {
      searchWeb: async () => {
        throw new Error('DeepSeek 联网搜索失败（HTTP 402）：Insufficient Balance');
      },
      fetchUrl: async () => null,
    };
    const result = await harvestGlobalBuyerSeeds(
      { productName: '测试品', countryCode: 'SA', offeringMode: 'STANDARD_GOODS' },
      { fetchFn: offNetFetch, deepseekWebTools: failingTools as never },
    );
    const dsCoverage = result.coverage.find((c) => c.sourceKey === 'deepseek_web_buyers');
    expect(dsCoverage?.status).toBe('ERROR');
    expect(dsCoverage?.detail).toContain('检索通道故障');
    // 编排未崩溃——故障被隔离而非传播
    expect(Array.isArray(result.seeds)).toBe(true);
  });
});
