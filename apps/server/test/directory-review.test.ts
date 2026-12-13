import { describe, expect, it, vi } from 'vitest';
import type { DirectoryContact, SupplyCandidate } from '@firefly/shared';
import { reviewDirectory } from '../src/workflows/directory-review.js';

const root = 'https://acme.org/',
  source = root + 'contacts',
  team = root + 'team';
const now = new Date().toISOString();
const entry: DirectoryContact = {
  name: 'Ana Lima',
  role: 'Gerente de Compras',
  email: 'ana.lima@acme.org',
  source,
  lastSeen: now.slice(0, 10),
  checkedAt: now,
};
const line = 'Ana Lima · Gerente de Compras · ana.lima@acme.org';
const client: SupplyCandidate = {
  company: 'ACME',
  identityChecked: true,
  website: root,
  directory: [entry],
  findings: [],
  evidence: [],
  priority: 'CHECK',
  reason: '',
  next: '',
};
function pages(text = line, staff = '', end = source, title = 'Contacts') {
  return {
    fetch: vi.fn(async (url: string, _signal?: AbortSignal, options?: { publicParent?: string }) => {
      if (options?.publicParent !== root) throw new Error('unsafe redirect');
      return {
        canonicalUrl: url === source ? end : url,
        title: url === source ? title : 'Company',
        warnings: [],
        text: url === source ? text : url === team ? staff : 'ACME',
        links:
          url === root
            ? [
                { url: team, label: 'Our Team' },
                { url: 'https://external.org/team', label: 'Team' },
                { url: root + 'staff?token=test', label: 'Staff' },
                { url: root + 'staff/ana%40acme.org', label: 'Staff' },
              ]
            : [],
      };
    }),
  };
}
const check = (reader = pages(), c = client, signal = new AbortController().signal) => reviewDirectory(c, reader, signal);
describe('采购名录官网复核', () => {
  it('只读已核官网、同站出处及明确团队链接，规范化人名但不改变联系资格', async () => {
    const reader = pages('Ána Lima\nGerente de Compras\nANA.LIMA@acme.org');
    expect(await check(reader)).toMatchObject([{ status: 'MATCH', email: entry.email, urls: [source] }]);
    expect(reader.fetch.mock.calls.map(([url]) => url)).toEqual([root, source, team]);
    expect(client.findings).toEqual([]);
  });
  it('第三方名录不能作为核实证据，可由官网公开目录独立复核', async () => {
    const c = { ...client, directory: [{ ...entry, source: 'https://other.org/team' }] };
    const reader = pages();
    expect(await check(reader, c)).toMatchObject([{ status: 'UNCONFIRMED' }]);
    expect(reader.fetch.mock.calls.map(([url]) => url)).toEqual([root, team]);
    expect(await check(pages('', line), c)).toMatchObject([{ status: 'MATCH', urls: [team] }]);
  });
  it.each(['Former Gerente de Compras · Ana Lima', 'Ana Lima has resigned', 'Ana Lima\nRetired'])(
    '离职冲突优先于正向记录 %s',
    async (departure) => {
      expect(await check(pages(line, departure))).toMatchObject([{ status: 'CONFLICT', urls: [team] }]);
    },
  );
  it.each([
    'Ana Lima · Gerente de Compras\n\nana.lima@acme.org',
    'Ana Lima · Gerente de Compras · Bob Song · ana.lima@acme.org',
    'Bob Song\nana.lima@acme.org\nAna Lima\nGerente de Compras\nbob@acme.org',
    'Ana Lima · Manager · ana.lima@acme.org',
    'Gerente de Compras · ana.lima@acme.org',
    'Ana Lima · Gerente de Compras · other@acme.org',
  ])('不跨人员、段落或职务匹配 %s', async (text) => expect(await check(pages(text))).toMatchObject([{ status: 'UNCONFIRMED' }]));
  it('忽略历史档案、项目公告与站外跳转', async () => {
    for (const reader of [
      pages(line, '', source, 'Press archive'),
      pages(line, '', source, 'Tender contacts'),
      pages(line, '', 'https://external.org/team'),
    ])
      expect(await check(reader)).toMatchObject([{ status: 'UNCONFIRMED' }]);
  });
  it('只采信明确链接的同站人员页面，页面标题缺失时保留链接的语义', async () => {
    const link = root + 'index-3';
    const reader = pages();
    reader.fetch.mockImplementation(async (url: string) => ({
      canonicalUrl: url,
      title: 'Company',
      warnings: [],
      text: url === link ? line : '',
      links: url === root ? [{ url: link, label: 'Our Team' }] : [],
    }));
    expect(await check(reader, { ...client, directory: [{ ...entry, source: 'https://external.org/staff' }] })).toMatchObject([
      { status: 'MATCH', urls: [link] },
    ]);
  });
  it('身份不明、暂停、过期、跨域、公邮、已取消均不查询', async () => {
    const reader = pages();
    for (const c of [
      { ...client, identityChecked: false },
      { ...client, priority: 'HOLD' as const },
      { ...client, directory: [] },
    ])
      expect(await check(reader, c)).toEqual([]);
    for (const changes of [{ email: 'procurement@acme.org' }, { email: 'ana@foreign.org' }, { role: 'CEO' }, { lastSeen: '2001-01-01' }]) {
      expect(await check(reader, { ...client, directory: [{ ...entry, ...changes }] })).toMatchObject([{ status: 'UNCONFIRMED' }]);
    }
    await check(reader, client, AbortSignal.abort());
    expect(reader.fetch).not.toHaveBeenCalled();
  });
});
