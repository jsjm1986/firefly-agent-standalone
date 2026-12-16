import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { eligibleAddresses, eligibleDomains } from '@firefly/shared';
import type { MailboxCheck, SupplyTrace, ProcurementClue } from '@firefly/shared';

export function hunterVerifier(key: string, fetcher: typeof fetch = fetch) {
  return async (email: string): Promise<MailboxCheck> => {
    const result = (status: MailboxCheck['status']): MailboxCheck => ({ provider: 'Hunter', checkedAt: new Date().toISOString(), status });
    if (!key.trim() || key.trim() === 'test-api-key' || !z.email().safeParse(email).success) return result('UNKNOWN');
    try {
      const url = new URL('https://api.hunter.io/v2/email-verifier');
      url.searchParams.set('email', email);
      const signal = AbortSignal.timeout(22000);
      const request = () => fetcher(url, { signal, headers: { 'X-API-KEY': key.trim() }, redirect: 'error', cache: 'no-store' });
      let response = await request();
      for (let pass = 0; response.status === 202 && pass < 2; pass++) {
        await response.body?.cancel();
        await delay(800 * (pass + 1), undefined, { signal });
        response = await request();
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        return result('UNKNOWN');
      }
      const { data } = (await response.json()) as { data: Record<string, unknown> };
      if (typeof data.email !== 'string' || data.email.toLowerCase() !== email.toLowerCase()) return result('UNKNOWN');
      if (data.status === 'invalid') return result('INVALID');
      if (
        data.accept_all === true ||
        data.webmail === true ||
        data.disposable === true ||
        ['accept_all', 'disposable', 'webmail'].includes(String(data.status))
      )
        return result('RISKY');
      const proof = z.object({ date: z.iso.date(), status: z.literal('valid') }).safeParse(data.verification);
      if (!proof.success) return result('UNKNOWN');
      const checkedAt = new Date(proof.data.date).toISOString();
      const age = Date.now() - Date.parse(checkedAt);
      if (age < 0 || age > 30 * 86400000) return result('UNKNOWN');
      if (
        data.status === 'valid' &&
        data.mx_records === true &&
        data.smtp_server === true &&
        data.regexp !== false &&
        data.gibberish !== true &&
        data.smtp_check === true &&
        data.accept_all === false &&
        data.block === false &&
        data.disposable === false &&
        data.webmail === false
      )
        return { ...result('VALID'), checkedAt };
      return result('UNKNOWN');
    } catch {
      return result('UNKNOWN');
    }
  };
}

export { eligibleAddresses };

export async function verifyAddresses(
  traces: SupplyTrace[],
  approved: string[],
  verify: (email: string) => Promise<MailboxCheck>,
  signals: ProcurementClue[] = [],
) {
  const allowed = eligibleAddresses(traces, signals);
  const unique = [...new Set(approved)].filter((email) => allowed.has(email)).slice(0, 5);
  const results = new Map(
    await Promise.all(
      unique.map(
        async (email) =>
          [
            email,
            await verify(email).catch((): MailboxCheck => ({ status: 'UNKNOWN', provider: 'Hunter', checkedAt: new Date().toISOString() })),
          ] as const,
      ),
    ),
  );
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
