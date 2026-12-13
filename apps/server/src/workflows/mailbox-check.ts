import { eligibleAddresses, eligibleDomains } from '@firefly/shared';
import type { MailboxCheck, SupplyTrace } from '@firefly/shared';

export function hunterVerifier(key: string, fetcher: typeof fetch = fetch) {
  return async (email: string): Promise<MailboxCheck> => {
    const result = (status: MailboxCheck['status']): MailboxCheck => ({ provider: 'Hunter', checkedAt: new Date().toISOString(), status });
    if (!key) return result('UNKNOWN');
    try {
      const url = new URL('https://api.hunter.io/v2/email-verifier');
      url.searchParams.set('email', email);
      url.searchParams.set('api_key', key);
      const response = await fetcher(url, { signal: AbortSignal.timeout(22000), redirect: 'error', cache: 'no-store' });
      if (response.status !== 200) return result('UNKNOWN');
      const { data } = (await response.json()) as { data: Record<string, unknown> };
      if (typeof data.email !== 'string' || data.email.toLowerCase() !== email.toLowerCase()) return result('UNKNOWN');
      if (data.status === 'invalid') return result('INVALID');
      if (
        data.status === 'valid' &&
        data.mx_records === true &&
        data.smtp_check === true &&
        data.accept_all === false &&
        data.block === false &&
        data.disposable === false &&
        data.webmail === false
      )
        return result('VALID');
      return result(
        ['accept_all', 'disposable', 'webmail'].includes(String(data.status)) || data.accept_all === true ? 'RISKY' : 'UNKNOWN',
      );
    } catch {
      return result('UNKNOWN');
    }
  };
}

export { eligibleAddresses };

export async function verifyAddresses(traces: SupplyTrace[], approved: string[], verify: (email: string) => Promise<MailboxCheck>) {
  const allowed = eligibleAddresses(traces);
  const unique = [...new Set(approved)].filter((email) => allowed.has(email)).slice(0, 5);
  const results = new Map(await Promise.all(unique.map(async (email) => [email, await verify(email)] as const)));
  return results;
}

export async function lookupDomains(
  traces: SupplyTrace[],
  approved: string[],
  find: (domain: string) => Promise<{ rows: import('@firefly/shared').DirectoryContact[]; gaps: string[] }>,
) {
  const allowed = eligibleDomains(traces);
  const matches = new Map<string, import('@firefly/shared').DirectoryContact[]>(),
    gaps: string[] = [];
  for (const domain of [...new Set(approved)].slice(0, 3)) {
    if (!allowed.has(domain)) {
      gaps.push('部分域名未能重新核实归属，已跳过');
      continue;
    }
    const result = await find(domain).catch(() => ({ rows: [], gaps: ['商业联系人查询失败'] }));
    matches.set(domain, result.rows.filter((r) => r.email.split('@')[1] === domain).slice(0, 5));
    gaps.push(...result.gaps.map((g) => domain + ' · ' + g));
  }
  return { matches, gaps };
}
