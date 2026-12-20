import type { Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { businessDate, businessZone } from '../routes/trade-orders.js';
import type { EnrichmentClient } from './enrichment-pipeline.js';

// Paid budget is in companies (domains), not pages scanned or provider credits.
// All callers, including deferred intelligence refreshes, share the same CAS.
export async function paidLookup(
  repo: Repository,
  p: Principal,
  companyId: string,
  client: EnrichmentClient,
  domain: string,
  name: string,
) {
  const key = businessDate(new Date(), await businessZone(repo, p, companyId));
  const host = domain
    .trim()
    .toLowerCase()
    .replace(/^www[.]/, '')
    .replace(/[.]$/, '');
  const policy = (await repo.listWorkspaceRecords(p, companyId, 'AUTOPILOT_POLICY', 'primary')).find((x) => x.recordKey === 'primary');
  const cap = Number(policy?.data['dailyEnrichCap'] ?? 20);
  const kind = 'ENRICHMENT_USAGE';
  if (!host || !Number.isInteger(cap) || cap < 1) return { items: [], note: '商业找人已关闭' };

  for (let retry = 0; retry < 12; retry++) {
    const row = (await repo.listWorkspaceRecords(p, companyId, kind, key)).find((x) => x.recordKey === key);
    const entries = (row?.data['entries'] ?? []) as Entry[];
    const revision = Number(row?.data['revision'] ?? 0);
    if (entries.some((e) => e.host === host) || entries.length >= cap)
      return {
        items: [],
        note: (entries.length >= cap ? '今日商业找人额度用完' : '该域名今日已查') + '，已用 ' + entries.length + '/' + cap + ' 家。',
      };
    const entry = { host, at: new Date().toISOString() };
    const reserved = await repo.writeWorkspaceRevision(p, companyId, kind, key, revision, { entries: [...entries, entry] });
    if (!reserved) continue;
    let count: number | undefined;
    try {
      const items = await client.enrichDomain(host, name);
      count = items.length;
      return { items, note: '今日商业找人已用 ' + (entries.length + 1) + '/' + cap + ' 家，本次返回 ' + count + ' 条。' };
    } catch {
      return { items: [], note: '商业找人调用失败，今日保留额度记录，改查公开来源。' };
    } finally {
      // Even empty or uncertain lookups retain their slot until the next business day.
      for (let n = 0; n < 12; n++) {
        const latest = (await repo.listWorkspaceRecords(p, companyId, kind, key)).find((x) => x.recordKey === key);
        if (!latest) break;
        const next = (latest.data['entries'] as Entry[]).map((e) =>
          e.host === host ? { ...e, ...(count === undefined ? { failed: true } : { count }) } : e,
        );
        if (await repo.writeWorkspaceRevision(p, companyId, kind, key, Number(latest.data['revision']), { entries: next })) break;
      }
    }
  }
  return { items: [], note: '商业找人额度正在更新，暂缓查询。' };
}

type Entry = { host: string; at: string; count?: number; failed?: boolean };
export async function enrichmentUsage(repo: Repository, p: Principal, companyId: string, key: string, cap: number) {
  const row = (await repo.listWorkspaceRecords(p, companyId, 'ENRICHMENT_USAGE', key)).find((x) => x.recordKey === key);
  const entries = (row?.data['entries'] ?? []) as Entry[];
  return {
    companies: new Set(entries.map((e) => e.host)).size,
    lookups: entries.length,
    results: entries.reduce((n, e) => n + (e.count ?? 0), 0),
    failed: entries.filter((e) => e.failed).length,
    remaining: Math.max(0, cap - entries.length),
  };
}
