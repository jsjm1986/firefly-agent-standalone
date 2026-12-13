import {
  directoryPage,
  gradeRole,
  historicalPage,
  publicSubpage,
  type SafeWebsiteSourceFetcher,
  type WebsiteFetchResult,
} from '@firefly/domain';
import type { DirectoryContact, DirectoryReview, SupplyCandidate } from '@firefly/shared';
import { z } from 'zod';

type Reader = Pick<SafeWebsiteSourceFetcher, 'fetch'>;
const fold = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const contains = (s: string, term: string) => (' ' + s + ' ').includes(' ' + term + ' ');
const addresses = /[\w.%+-]+@[\w.-]+\.[a-z]{2,63}/gi;
const shared =
  /^(?:procure|purchas|sourcing|contact|info|office|sales|tender|support|admin|vendor|supplier|compras|einkauf|achats|noreply)/;
const people =
  /\b(?:team|staff|people|management|organization|leadership|directory|purchasing|procurement|compras|achats|einkauf|departures|former|mua hang)\b|采购|团队|架构|组织|人事/;
const past =
  /\b(?:former(?:ly)?|retired|resigned|departed|left (?:the |our )?company|no longer (?:works|employed|with|responsible)|replaced by|aposentad[oa]|renuncio|da nghi viec|ehemalig\w*|ancien(?:ne)?)\b|前任|曾任|原采购|离职|离任|卸任|退休|不再担任|退職/;
const project = /\b(?:tenders?|rfq|bids?|bidding|solicitation|project contact|edital|licitacao)\b|招标|投标|询价公告|项目联系人/;
const team = (title: string, u: URL) => directoryPage({ title, canonicalUrl: u.href }) || people.test(fold(title + ' ' + u.pathname));

function eligible(c: DirectoryContact, root: URL, now: number) {
  const [local, domain] = c.email.split('@'),
    checked = Date.parse(c.checkedAt);
  const grade = gradeRole(c.role, c.role, false);
  return (
    !!local &&
    !shared.test(local) &&
    domain === root.hostname.replace(/^www\./, '') &&
    fold(c.name).length >= 2 &&
    !/@|[\r\n]/.test(c.name + c.role) &&
    (grade.authority === 'PURCHASING_HEAD' || grade.authority === 'PROCUREMENT_ROLE') &&
    grade.tenure !== 'HISTORICAL' &&
    z.iso.date().safeParse(c.lastSeen).success &&
    Date.parse(c.lastSeen) <= checked &&
    checked <= now &&
    c.lastSeen >= new Date(now - 90 * 86400000).toISOString().slice(0, 10)
  );
}

function sameSite(raw: string, root: URL) {
  if (!/^https:\/\//i.test(raw)) return;
  const url = publicSubpage(raw, root);
  if (url && !/@|%(?:25)*40/i.test(url.href)) return url;
}

// 只读已核官网、同站出处与页面明确链接的目录。每次跳转都受官网域名约束。
async function officialPages(root: URL, contacts: DirectoryContact[], reader: Reader, signal: AbortSignal) {
  const pages = new Map<string, WebsiteFetchResult>(),
    seen = new Set<string>(),
    linked = new Set<string>();
  const load = async (url: URL) => {
    if (seen.has(url.href) || seen.size >= 8 || signal.aborted) return;
    seen.add(url.href);
    try {
      const page = await reader.fetch(url.href, signal, { publicParent: root.href, directoryLinks: true });
      const end = sameSite(page.canonicalUrl, root);
      if (end && !signal.aborted) pages.set(end.href, { ...page, canonicalUrl: end.href });
    } catch {
      /* 无法读取的页面不构成证据。 */
    }
  };
  const sources = contacts.flatMap((c) => sameSite(c.source, root)?.href ?? []);
  const seeds = [...new Set([root.href, ...sources])].slice(0, 5);
  await Promise.all(seeds.map((url) => load(new URL(url))));
  for (let depth = 0; depth < 2 && seen.size < 8 && !signal.aborted; depth++) {
    const links = [...pages.values()]
      .flatMap((page) => page.links ?? [])
      .flatMap((link) => {
        const u = sameSite(link.url, root);
        if (!u) return [];
        if (team(link.label, u)) {
          linked.add(u.href);
          return seen.has(u.href) ? [] : [{ url: u, locale: false }];
        }
        if (seen.has(u.href)) return [];
        return depth === 0 && /^\/[a-z]{2}(?:-[a-z]{2})?\/?$/i.test(u.pathname) ? [{ url: u, locale: true }] : [];
      });
    if (!links.length) break;
    await Promise.all(links.sort((a, b) => Number(a.locale) - Number(b.locale)).map((link) => load(link.url)));
  }
  return [...pages.values()].map((page) => ({
    url: page.canonicalUrl,
    team: linked.has(page.canonicalUrl) || team(page.title, new URL(page.canonicalUrl)),
    historical: historicalPage(page) || project.test(fold(page.title + ' ' + page.canonicalUrl)),
    departed: past.test(fold(page.title)),
    lines: page.text
      .slice(0, 200_000)
      .split(/\r?\n/)
      .map((s) => s.trim())
      .slice(0, 5000),
  }));
}

// 人名和职务必须独立于邮箱明确出现。只接受单一人员条目，不跨空行或拼接多人记录。
function assess(c: DirectoryContact, page: Awaited<ReturnType<typeof officialPages>>[number], root: URL) {
  const name = fold(c.name),
    role = fold(c.role);
  const active = !page.historical && (page.team || sameSite(c.source, root)?.href === page.url);
  let matched = false;
  for (let i = 0; i < page.lines.length; i++) {
    const line = page.lines[i]!;
    if (!line || line.length > 320) continue;
    const plain = fold(line.replace(addresses, ' '));
    if (!contains(plain, name)) continue;
    const previous = fold(page.lines[i - 1] ?? '');
    if (
      page.departed ||
      past.test(plain) ||
      (plain === name && past.test(fold(page.lines[i + 1] ?? ''))) ||
      /^(?:former(?: staff| employees)?|departures|retired|离职人员|历任人员)$/.test(previous)
    )
      return 'CONFLICT';
    if (!active) continue;
    for (let end = i + 1; end <= Math.min(i + 3, page.lines.length); end++) {
      const part = page.lines.slice(i, end);
      if (part.some((v) => !v) || part.join(' ').length > 320) break;
      if (!part.at(-1)!.toLowerCase().includes(c.email)) continue;
      const block = part.join(' '),
        emails = block.match(addresses) ?? [];
      if (emails.length !== 1 || emails[0]!.toLowerCase() !== c.email) continue;
      const fields = fold(block.replace(addresses, ' '));
      if (!contains(fields, role) || past.test(fields)) continue;
      const rest = (' ' + fields + ' ')
        .replace(' ' + name + ' ', ' ')
        .replace(' ' + role + ' ', ' ')
        .replace(/\b(?:mr|ms|mrs|dr|name|title|role|position|e mail|email|contact|nome|cargo)\b|姓名|职务|邮箱/g, '')
        .trim();
      if (!rest) matched = true;
    }
  }
  return matched ? 'MATCH' : 'UNCONFIRMED';
}

export async function reviewDirectory(c: SupplyCandidate, reader: Reader, signal: AbortSignal): Promise<DirectoryReview[]> {
  if (!c.identityChecked || !c.website || c.priority === 'HOLD' || !c.directory?.length) return [];
  const root = URL.canParse(c.website) ? sameSite(c.website, new URL(c.website)) : undefined;
  if (!root) return [];
  const now = Date.now(),
    candidates = new Map<string, DirectoryContact>(),
    ambiguous = new Set<string>();
  for (const item of c.directory.slice(0, 10)) {
    const email = item.email.trim().toLowerCase();
    if (!z.email().safeParse(email).success) continue;
    const prior = candidates.get(email);
    if (prior && (fold(item.name) !== fold(prior.name) || fold(item.role) !== fold(prior.role))) ambiguous.add(email);
    candidates.set(email, { ...item, email });
  }
  const active = [...candidates.values()].filter((item) => !ambiguous.has(item.email) && eligible(item, root, now));
  const pages = active.length && !signal.aborted ? await officialPages(root, active, reader, signal) : [];
  const checkedAt = new Date().toISOString();
  return [...candidates.values()].map((item) => {
    const email = item.email;
    const answer = (status: DirectoryReview['status'], reason: string, urls: string[] = []): DirectoryReview => ({
      email,
      status,
      reason,
      urls,
      checkedAt,
    });
    if (!active.includes(item)) return answer('UNCONFIRMED', '候选已过期、身份含混或与官网域名和采购岗位不符。');
    const checked = pages.map((page) => ({ url: page.url, status: assess(item, page, root) }));
    const conflicts = checked.filter((v) => v.status === 'CONFLICT').map((v) => v.url);
    if (conflicts.length) return answer('CONFLICT', '官网存在前任或离职信息，需人工核对。', conflicts);
    if (signal.aborted) return answer('UNCONFIRMED', '本次官网核对未完成。');
    const matches = checked.filter((v) => v.status === 'MATCH').map((v) => v.url);
    return matches.length
      ? answer('MATCH', '官网同一条人员记录列出姓名、采购岗位及邮箱，联系授权和可投递性待核实。', matches)
      : answer('UNCONFIRMED', '未从官网同一条记录核实姓名、采购岗位及邮箱。');
  });
}
