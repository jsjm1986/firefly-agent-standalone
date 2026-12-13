import { gradeRole, publicSubpage } from '@firefly/domain';
import type { DirectoryContact } from '@firefly/shared';
import { z } from 'zod';

type Lookup = { rows: DirectoryContact[]; gaps: string[] };
const empty = (message: string): Lookup => ({ rows: [], gaps: [message] });
const domainName = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const reserved = /(?:^|\.)(?:local|localhost|invalid|internal|test|example|lan|home|onion|arpa|nip\.io|sslip\.io|localtest\.me)$/;
const webmail = /^(?:gmail|hotmail|yahoo|outlook|icloud|protonmail|aol|live|qq|163|126)\.com$/;
const generic =
  /^(?:sales|marketing|contact|info|support|help|service|admin|procure(?:ment)?|purchas(?:ing|e|es)?|sourcing|tender|supplier|vendor|office|compras|einkauf|achats|buyer|team|orders?|hr|legal|privac[y]|noreply|donotreply|postmaster|mail|jobs|accounts)(?:\d+|team|dept|department|manager|office)?$/;
const namePart = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^\p{L}[\p{L}\p{M}'’ .-]*$/u);
const person = z.object({
  value: z.email().max(254),
  type: z.literal('personal'),
  provenance: z.literal('found'),
  first_name: namePart,
  last_name: namePart,
  position: z.string().trim().min(3).max(140),
  department: z.literal('procurement'),
  sources: z.array(z.unknown()),
  verification: z.object({ status: z.string().nullable().optional() }).nullish(),
});
const citation = z.object({
  domain: z.string(),
  uri: z.string().max(600),
  still_on_page: z.literal(true),
  last_seen_on: z.iso.date(),
  extracted_on: z.iso.date().optional(),
});

function latestSource(rows: unknown[], now: number) {
  const cutoff = new Date(now - 90 * 86400000).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  const sources = rows.slice(0, 20).flatMap((value) => {
    const record = citation.safeParse(value).data;
    if (
      !record ||
      record.last_seen_on < cutoff ||
      record.last_seen_on > today ||
      (record.extracted_on && record.extracted_on > record.last_seen_on)
    )
      return [];
    try {
      const url = new URL(record.uri);
      if (
        !domainName.test(url.hostname) ||
        reserved.test(url.hostname) ||
        url.hash ||
        url.href.includes('@') ||
        url.hostname.replace(/^www\./, '') !== record.domain.toLowerCase().replace(/^www\./, '') ||
        !publicSubpage(record.uri, url)
      )
        return [];
      return [{ source: url.href, lastSeen: record.last_seen_on }];
    } catch {
      return [];
    }
  });
  return sources.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))[0];
}

// 调用方先确认租户授权与官网归属。仅查询一个明确域名，不使用公司名推测域名，不跟随来源链接。
// https://hunter.io/api-documentation/v2#domain-search
export function hunterDirectory(key: string, fetcher: typeof fetch = fetch) {
  return async (domain: string): Promise<Lookup> => {
    const host = domain.trim().toLowerCase();
    const token = key.trim();
    if (!token || /\s/.test(token) || token === 'test-api-key') return empty('Hunter 尚未配置可用凭据。');
    if (!domainName.test(host) || reserved.test(host) || webmail.test(host)) return empty('缺少可核实的企业官网域名。');
    const params = new URLSearchParams({
      domain: host,
      department: 'procurement',
      type: 'personal',
      provenance: 'found',
      required_field: 'full_name,position',
      limit: '10',
    });
    try {
      const response = await fetcher('https://api.hunter.io/v2/domain-search?' + params, {
        headers: { 'X-API-KEY': token, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(7000),
      });
      if (!response.ok || Number(response.headers.get('content-length')) > 1_000_000) {
        await response.body?.cancel();
        return empty(
          [401, 403].includes(response.status)
            ? 'Hunter 认证或权限不足。'
            : [402, 429].includes(response.status)
              ? 'Hunter 配额或请求频率受限。'
              : 'Hunter 名录暂不可用。',
        );
      }
      const payload = await response.json();
      const data = payload?.data;
      if (
        typeof data?.domain !== 'string' ||
        data.domain.toLowerCase() !== host ||
        data.disposable ||
        data.webmail ||
        !Array.isArray(data.emails)
      )
        return empty('Hunter 未确认同一企业域名。');
      const now = Date.now(),
        checkedAt = new Date(now).toISOString();
      const candidates = new Map<string, DirectoryContact>(),
        conflicts = new Set<string>();
      for (const value of data.emails.slice(0, 10)) {
        const p = person.safeParse(value).data;
        if (!p || p.verification?.status === 'invalid') continue;
        const email = p.value.toLowerCase();
        const [local, suffix] = email.split('@');
        if (!local || suffix !== host || generic.test(local.split('+')[0]!.replace(/[^a-z0-9]/g, ''))) continue;
        const role = p.position.replace(/\s+/g, ' '),
          name = p.first_name + ' ' + p.last_name;
        const grade = gradeRole(role, role, false);
        if (
          grade.tenure === 'HISTORICAL' ||
          !['PROCUREMENT_ROLE', 'PURCHASING_HEAD'].includes(grade.authority ?? '') ||
          /@|https?:|[<>]|\b(?:talent|recruiting|retired|ex[- ]|outsourcing)\b/i.test(role) ||
          /^(?:unknown|procurement|purchasing|sales|team|department|office|contact)$/i.test(p.first_name) ||
          /^(?:unknown|team|department|office|contact)$/i.test(p.last_name)
        )
          continue;
        const page = latestSource(p.sources, now);
        if (!page || [role, name, email, page.source].some((s) => s.includes(token))) continue;
        const prior = candidates.get(email);
        if (prior && prior.name.toLowerCase() !== name.toLowerCase()) conflicts.add(email);
        if (!prior || prior.lastSeen < page.lastSeen) candidates.set(email, { name, role, email, ...page, checkedAt });
      }
      const rows = [...candidates.values()].filter((r) => !conflicts.has(r.email)).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
      return {
        rows,
        gaps: [
          rows.length
            ? 'Hunter 仅提供采购联系人候选，任职、邮箱可投递性及联系授权仍待核实。'
            : 'Hunter 首 10 条结果中未找到近 90 天仍有公开出处的同域采购个人邮箱。',
        ],
      };
    } catch {
      return empty('Hunter 名录查询超时或不可用。');
    }
  };
}
