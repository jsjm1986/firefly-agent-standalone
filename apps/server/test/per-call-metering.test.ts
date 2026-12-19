/**
 * 按次计费计量闭合（安全终审 Wave 2）。
 *
 * 事故背景：DeepSeek /tools/search 与 /tools/fetch 按次计费且无 token usage，
 * 找客循环批量调用却完全无余额闸无计量事件——零余额租户照烧平台资金。
 * 本测试锁死：单价簿按次折算、计量事件 call_count 落库往返、四处调用点闸接线不回潮。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { costCentsOf } from '../src/model/billing-hooks.js';
import { createMemoryMeteringStore } from '../src/model/metering.js';
import { createMemoryModelPriceBook } from '../src/model/price-book.js';

describe('按次计费计量闭合', () => {
  it('costCentsOf 按次折算：单价 0.01 美元/次 × 3 次 = 3 分', () => {
    const cents = costCentsOf(
      { provider: 'DeepSeek', model: 'deepseek-web-search', promptTokens: 0, completionTokens: 0, totalTokens: 0, callCount: 3 },
      { inputPricePerMillion: 0, outputPricePerMillion: 0, pricePerCall: 0.01, currency: 'USD' },
    );
    expect(cents).toBe(3);
  });

  it('costCentsOf 有调用即成本非零：单价微额不足 1 分按 1 分计', () => {
    const cents = costCentsOf(
      { provider: 'DeepSeek', model: 'deepseek-web-fetch', promptTokens: 0, completionTokens: 0, totalTokens: 0, callCount: 1 },
      { inputPricePerMillion: 0, outputPricePerMillion: 0, pricePerCall: 0.002, currency: 'USD' },
    );
    expect(cents).toBe(1);
  });

  it('costCentsOf 未登记按次单价如实零成本（不虚构）', () => {
    const cents = costCentsOf(
      { provider: 'DeepSeek', model: 'deepseek-web-search', promptTokens: 0, completionTokens: 0, totalTokens: 0, callCount: 1 },
      { inputPricePerMillion: 0, outputPricePerMillion: 0, currency: 'USD' },
    );
    expect(cents).toBe(0);
  });

  it('计量事件 call_count 落库往返（memory 实现契约）', async () => {
    const store = createMemoryMeteringStore();
    const { event } = await store.recordUsageWithDeduction({
      tenantId: 't1',
      capability: 'discovery',
      provider: 'DeepSeek',
      model: 'deepseek-web-search',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      callCount: 1,
      costCents: 2,
    });
    expect(event.callCount).toBe(1);
    const listed = await store.listEvents('t1');
    expect(listed[0]?.callCount).toBe(1);
    expect(listed[0]?.totalTokens).toBe(0);
  });

  it('单价簿按次单价登记往返（memory 实现契约）', async () => {
    const book = createMemoryModelPriceBook();
    await book.upsert({
      provider: 'deepseek',
      model: 'deepseek-web-search',
      inputPricePerMillion: 0,
      outputPricePerMillion: 0,
      pricePerCall: 0.01,
      currency: 'USD',
    });
    const rows = await book.list();
    expect(rows.find((r) => r.model === 'deepseek-web-search')?.pricePerCall).toBe(0.01);
  });

  it('接线守卫：search/fetch 四处调用点余额闸不回潮', () => {
    const search = readFileSync(join(__dirname, '../../../packages/domain/src/intelligence/deepseek-search.ts'), 'utf8');
    const gateway = readFileSync(join(__dirname, '../../../packages/domain/src/gateways/openai-model-gateway.ts'), 'utf8');
    // 四个按次计费端点各配一个闸（tools/search ×2、tools/fetch ×2 的调用面）
    const searchGates = (search.match(/assertModelCallAllowed\(\)/g) ?? []).length;
    const gatewayGates = (gateway.match(/assertModelCallAllowed\(\)/g) ?? []).length;
    expect(searchGates).toBeGreaterThanOrEqual(3);
    expect(gatewayGates).toBeGreaterThanOrEqual(4);
    // 按次计量事件发射必须存在于两处实现
    expect(search).toContain("model: 'deepseek-web-search'");
    expect(search).toContain("model: 'deepseek-web-fetch'");
    expect(gateway).toContain("model: 'deepseek-web-search'");
    expect(gateway).toContain("model: 'deepseek-web-fetch'");
  });

  it('官方法则对齐：空结果/无正文不计费——emit 必须在非空判定之后', () => {
    const search = readFileSync(join(__dirname, '../../../packages/domain/src/intelligence/deepseek-search.ts'), 'utf8');
    const gateway = readFileSync(join(__dirname, '../../../packages/domain/src/gateways/openai-model-gateway.ts'), 'utf8');
    // 次序契约：results 非空判定在 emit 之前（deepseek-search 车道）
    const searchResults = search.indexOf('(json.results ?? []).length > 0');
    const searchEmit = search.indexOf("model: 'deepseek-web-search'");
    expect(searchResults).toBeGreaterThan(-1);
    expect(searchResults).toBeLessThan(searchEmit);
    // fetch 车道：content 非空判定在 emit 之前
    const fetchContent = search.indexOf('if (content) {');
    const fetchEmit = search.indexOf("model: 'deepseek-web-fetch'");
    expect(fetchContent).toBeGreaterThan(-1);
    expect(fetchContent).toBeLessThan(fetchEmit);
    // gateway fallback 车道同契约
    const gwResults = gateway.indexOf('(json.results ?? []).length > 0');
    const gwEmit = gateway.indexOf("model: 'deepseek-web-search'");
    expect(gwResults).toBeGreaterThan(-1);
    expect(gwResults).toBeLessThan(gwEmit);
  });
});
