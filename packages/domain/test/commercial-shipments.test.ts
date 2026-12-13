import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commercialShipments } from '../src/intelligence/commercial-shipments.js';

const config = { url: 'https://api.panjiva.com/latest/shipments/search', key: 'private-token' };
const input = { country: 'VN', product: 'Glass disc insulator', keyword: 'insulator', signal: new AbortController().signal };
// 合成的协议样本。测试不访问服务商，不使用真实凭据。
const record = {
  record_id: 'VN-123',
  record_date: '2026-01-15',
  trade_direction: 'import',
  consignee: { name: 'City Grid Ltd', country: 'Vietnam', ccn_id: 9999, profile_url: 'https://panjiva.com/City-Grid/12345' },
  shipper: { name: 'Electric Works Ltd', ccn_id: 1234, country: 'China' },
  description: '200 GLASS DISC INSULATORS, 70 kN',
  value_usd: 54900,
};
const payload = (records: unknown[], total = records.length) => ({ record_count: { total, returned: records.length }, records });
const run = (records: unknown[]) => commercialShipments(config, async () => Response.json(payload(records)))(input);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-10T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Panjiva 授权货运查询', () => {
  it('仅向官方入口发送一次货描、国家和 HS 筛选，不回填查询条件、内部编号或估值', async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json(payload([record, record], 158)));
    const result = await commercialShipments(config, request)({ ...input, hsCode: '8546.10.90' });
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe(config.url);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer private-token' } });
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      data_source: 'global',
      size: 100,
      offset: 0,
      query: { custom_group: ['commodity_description'], text: '"glass disc insulator" | "insulator"' },
      filters: { trade_direction: 'import', hs_codes_6: '854610', record_date: { gte: '2021-09-10', lte: '2026-09-10' } },
      sort: [{ field: 'record_date', order: 'desc' }],
    });
    expect(body.filters.consignee_country).toContain('Vietnam');
    expect(body.filters.destination_countries).toEqual(body.filters.consignee_country);
    expect(result.rows).toMatchObject([
      {
        origin: 'LICENSED',
        kind: 'SHIPMENT',
        scope: 'PRODUCT',
        ref: record.record_id,
        date: record.record_date,
        buyer: record.consignee.name,
        supplier: record.shipper.name,
        country: 'VN',
        product: record.description,
        url: record.consignee.profile_url,
      },
    ]);
    for (const field of ['buyerId', 'supplierId', 'amount', 'currency', 'hsCode', 'website'])
      expect(result.rows[0]).not.toHaveProperty(field);
    expect(result.gaps.join()).toMatch(/未覆盖全部历史/);
    expect(result.gaps.join()).toMatch(/代理/);
    expect(JSON.stringify(result)).not.toContain(config.key);
  });
  it('商品名分明细校验，零件、关键词或同类货描不升级，单号不重复计次', async () => {
    const result = await run([
      { ...record, record_id: 'R1', items: [{ description: 'glass disc' }, { description: 'Porcelain insulators' }] },
      { ...record, record_id: 'R2', description: 'spare parts for glass disc insulators' },
      { ...record, record_id: 'R3', description: 'metal clamps excluding glass disc insulators' },
      { ...record, record_id: 'R4', items: [{ description: 'mounts' }, { description: 'Glass disc insulator 100 kN' }] },
      { ...record, record_id: 'R5', description: 'Wooden pallets' },
    ]);
    expect(result.rows).toMatchObject([
      { ref: 'R1', scope: 'CATEGORY', product: 'Porcelain insulators' },
      { ref: 'R2', scope: 'CATEGORY' },
      { ref: 'R4', scope: 'PRODUCT', product: 'Glass disc insulator 100 kN' },
    ]);
  });
  it('可以不提供 HS，保留其他行业原文，外部链接不充当交易证明', async () => {
    const request = vi.fn<typeof fetch>(async () =>
      Response.json(
        payload([
          {
            ...record,
            consignee: { ...record.consignee, country: 'United States', profile_url: 'https://panjiva.com.evil.invalid/leak?key=123' },
            description: 'Submersible water pump 240V',
            record_id: 13579,
          },
        ]),
      ),
    );
    const result = await commercialShipments(config, request)({ ...input, country: 'US', product: 'water pump', keyword: '' });
    const body = JSON.parse(String(request.mock.calls[0]![1]?.body));
    expect(body.filters).not.toHaveProperty('hs_codes_6');
    expect(result.rows).toMatchObject([
      { ref: '13579', country: 'US', scope: 'PRODUCT', url: 'https://panjiva.com/api-guide/retrieving-records/shipments' },
    ]);
    expect(result.rows[0]?.sourceName).toContain('授权账户按记录号核验');
  });
  it('排除反向、跨国、未知主体、货代、历史越界、虚构日期、同号冲突和自我交易，保留有效明细', async () => {
    const rejected = [
      { trade_direction: 'export' },
      { record_date: '2026-02-29' },
      { record_date: '2020-01-01' },
      { record_date: '2026-09-11' },
      { consignee: { name: 'To order of City Bank', country: 'Vietnam' } },
      { consignee: { name: 'City Grid Ltd', country: 'Brazil' } },
      { consignee: { name: 'City Grid Ltd' } },
      { shipper: { name: 'Unknown' } },
      { shipper: { name: 'Electric Freight Forwarder Ltd' } },
      { shipper: { name: 'CITY GRID LTD.' } },
      { shipper: { ccn_id: 12 } },
    ];
    const result = await run([
      ...rejected.map((fields, i) => ({ ...record, record_id: 'X' + i, ...fields })),
      record,
      { ...record, record_date: '2026-02-13' },
      { ...record, record_id: 'valid-5' },
    ]);
    expect(result.rows).toMatchObject([{ ref: 'valid-5' }]);
    expect(result.gaps.join()).toContain('主体冲突');
  });
  it('无令牌、可疑地址、无效范围或任务已取消时不消耗额度', async () => {
    const request = vi.fn<typeof fetch>();
    for (const [cfg, query] of [
      [{ ...config, key: '' }, input],
      [{ ...config, url: config.url + '?token=abc' }, input],
      [{ ...config, url: 'https://api.panjiva.com.evil.invalid' }, input],
      [config, { ...input, country: 'XX' }],
      [config, { ...input, hsCode: '12' }],
      [config, { ...input, signal: AbortSignal.abort() }],
    ] as const)
      expect((await commercialShipments(cfg, request)(query)).rows).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });
  it.each([401, 403, 429, 500])('HTTP %i 不重试，不回显服务商原始错误或凭据', async (status) => {
    const request = vi.fn<typeof fetch>(async () => new Response(config.key, { status }));
    const result = await commercialShipments(config, request)(input);
    expect(request).toHaveBeenCalledOnce();
    expect(result.rows).toEqual([]);
    expect(result.gaps.join()).not.toContain(config.key);
    expect(result.gaps.join()).toMatch(status === 429 ? /限额/ : status === 500 ? /未成功/ : /授权/);
  });
  it('拒绝厂商异常响应、未对齐条数、过大响应和原始异常消息', async () => {
    const broken = [
      async () => Response.json({ records: [record] }),
      async () => Response.json(payload([record], 0)),
      async () => Response.json(payload([record]), { headers: { 'Content-Length': '2000001' } }),
      async () => new Response('x'.repeat(2_000_001)),
      async () => {
        throw new Error(config.key);
      },
    ];
    for (const request of broken) {
      const result = await commercialShipments(config, request)(input);
      expect(result.rows).toEqual([]);
      expect(result.gaps.join()).not.toContain(config.key);
      expect(result.gaps.join()).toContain('Panjiva');
    }
  });
});

it('并发市场复用短期令牌，过期前换新，只向授权端点提交客户端密钥', async () => {
  let issued = 0;
  const fetcher = vi.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url).endsWith('/auth/token')) {
      expect(JSON.parse(String(init?.body))).toEqual({
        grant_type: 'client_credentials',
        client_id: 'client',
        client_secret: 'private-secret',
      });
      return Response.json({ token: 'issued-' + ++issued, expires_at: new Date(Date.now() + 120000).toISOString() });
    }
    expect(JSON.stringify(init)).not.toContain('private-secret');
    expect(new Headers(init?.headers).get('Authorization')).toEqual('Bearer issued-' + issued);
    return Response.json(payload([record]));
  });
  const inspect = commercialShipments({ ...config, key: '', clientId: 'client', clientSecret: 'private-secret' }, fetcher);
  const results = await Promise.all([inspect(input), inspect(input)]);
  expect(results.every((r) => r.rows.length === 1)).toBe(true);
  expect(issued).toBe(1);
  vi.setSystemTime(Date.now() + 90000);
  expect((await inspect(input)).rows.length).toBe(1);
  expect(issued).toBe(2);
  expect(fetcher).toHaveBeenCalledTimes(5);
});
it('令牌过期时不发送货运请求，不回显授权细节', async () => {
  const fetcher = vi.fn(async () => Response.json({ token: 'expired-token', expires_at: new Date(Date.now() - 1000).toISOString() }));
  const result = await commercialShipments({ ...config, key: '', clientId: 'id', clientSecret: 'private-secret' }, fetcher)(input);
  expect(result.rows).toHaveLength(0);
  expect(JSON.stringify(result)).not.toMatch(/private-secret|expired-token/);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
