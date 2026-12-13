import { describe, expect, it, vi } from 'vitest';
import { hunterDirectory } from '../src/workflows/commercial-contact.js';

const token = 'fake-secret-123',
  domain = 'example.org';
const day = (back: number) => new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
const source = { domain, uri: 'https://example.org/team', last_seen_on: day(1), still_on_page: true };
const record = {
  value: 'ana.lima@example.org',
  type: 'personal',
  provenance: 'found',
  first_name: 'Ana',
  last_name: 'Lima',
  position: 'Gerente de Compras',
  department: 'procurement',
  sources: [source],
  decision_maker: true,
  verification: { status: 'valid' },
};
async function run(emails: unknown[], host = domain) {
  const fetcher = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) =>
    Response.json({ data: { domain: host, emails } }),
  );
  const result = await hunterDirectory(token, fetcher)(domain);
  return { ...result, fetcher };
}
describe('授权后的 Hunter 采购岗位候选', () => {
  it('仅提交域名及固定过滤参数，密钥只入请求头，不继承投递或决策人标记', async () => {
    const result = await run([record, { ...record, sources: [{ ...source, last_seen_on: day(8) }] }]);
    const [raw, init] = result.fetcher.mock.calls[0]!;
    const url = new URL(String(raw));
    expect(url.origin + url.pathname).toBe('https://api.hunter.io/v2/domain-search');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      domain,
      department: 'procurement',
      type: 'personal',
      provenance: 'found',
      required_field: 'full_name,position',
      limit: '10',
    });
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('X-API-KEY')).toBe(token);
    expect(result.rows).toEqual([
      { email: record.value, role: record.position, name: 'Ana Lima', source: source.uri, lastSeen: day(1), checkedAt: expect.any(String) },
    ]);
    expect(result.fetcher).toHaveBeenCalledTimes(1);
  });
  it('拒绝跨域、共用地址、推测值、前任和非采购岗位', async () => {
    const bad = [
      { value: 'ana@other.org' },
      { value: 'procurement@example.org' },
      { type: 'generic' },
      { provenance: 'inferred' },
      { position: 'Former Procurement Director' },
      { position: 'CEO' },
      { first_name: null },
      { verification: { status: 'invalid' } },
    ];
    expect((await run(bad.map((v) => ({ ...record, ...v })))).rows).toEqual([]);
    expect((await run([record], 'other.org')).rows).toEqual([]);
    expect((await run([record, { ...record, first_name: 'Sue' }])).rows).toEqual([]);
  });
  it('来源必须可公开复查并且近 90 天仍可见', async () => {
    const bad = [
      { last_seen_on: day(91) },
      { last_seen_on: day(-1) },
      { uri: 'https://example.org/?token=unsafe' },
      { still_on_page: false },
      { uri: 'https://other.org/team' },
      { uri: 'http://example.org/' },
    ];
    expect((await run([{ ...record, sources: bad.map((v) => ({ ...source, ...v })) }])).rows).toEqual([]);
  });
  it('无凭据和非法目标不请求，外部错误不回显', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error(token);
    });
    await hunterDirectory('', fetcher)(domain);
    for (const invalid of ['https://example.org/path', 'user@example.org', '127.0.0.1', 'localhost', 'gmail.com'])
      await hunterDirectory(token, fetcher)(invalid);
    expect(fetcher).not.toHaveBeenCalled();
    expect(JSON.stringify(await hunterDirectory(token, fetcher)(domain))).not.toContain(token);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
