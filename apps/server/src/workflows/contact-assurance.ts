import {
  directoryPage,
  gradeRole,
  historicalPage,
  publicSubpage,
  type SafeWebsiteSourceFetcher,
  type WebsiteFetchResult,
} from '@firefly/domain';
import { currentPurchasingHead, type ContactAssurance, type ProcurementFinding, type SupplyCandidate } from '@firefly/shared';
import type { CustomerChannel, ConversationMessage } from '../db/types.js';
import { confirmedOutreachChannel } from '../db/customer-verification.js';
import type { WebsiteSourceFetcherLike } from '../routes/sources.js';
import { inboundText } from './response-strategy.js';

const day = 86400000;
const fold = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const addr = (s?: string) => s?.trim().toLowerCase() ?? '';
const host = (u: URL) => u.hostname.replace(/^www\./i, '');
const obsolete =
  /\b(?:former|previous|retired|resigned|departed|left (?:our|the) company|no longer (?:works|employed|with|responsible)|replaced by|da nghi viec|cuu truong phong|ehemalig\w*|ancien\w*|aposentad[oa]|renuncio)\b|前任|原采购|离职|离任|退休|卸任|不再担任|退職/u;
const team =
  /\b(?:corporate structure|organizational structure|leadership|our people|our team|management|staff|purchasing|procurement|responsibility|personnel|team|about us|ve chung toi|ban lanh dao|trach nhiem|einkauf|achats|compras|former|departures)\b|团队|采购|人事变动|组织架构/u;
const roleTitle = /^(?:(?:purchasing|sourcing|procurement) manager|manager (?:of )?(?:purchasing|procurement|sourcing))$/;
const domainOnly = '仅核实域名有收件服务器，未验证具体邮箱或送达。';
const mailUnknown = '没有该邮箱近期可信来信的依据。';

function rootOf(c: SupplyCandidate) {
  if (!c.identityChecked || !c.website || c.priority === 'HOLD') return;
  try {
    const root = new URL(c.website);
    if (publicSubpage(root.href, root)) return root;
  } catch {
    /* unavailable official origin */
  }
}

function people(c: SupplyCandidate, root: URL) {
  return c.findings.filter(
    (f) =>
      (f.kind === 'PERSON' || f.kind === 'PERSON_EMAIL') &&
      f.name &&
      f.role &&
      (!c.country || f.countryCode === c.country) &&
      !f.purpose &&
      f.authority !== 'PROJECT_CONTACT' &&
      publicSubpage(f.sourceUrl, root) &&
      publicSubpage(f.anchorUrl, root) &&
      fold(f.sourceExcerpt).includes(fold(f.name)) &&
      fold(f.sourceExcerpt).includes(fold(f.role)),
  );
}

function personal(f: ProcurementFinding, root: URL) {
  const email = addr(f.email);
  if (
    f.kind !== 'PERSON_EMAIL' ||
    email.split('@')[1] !== host(root) ||
    !/^[\w.+-]+@[\w.-]+\.[a-z]{2,63}$/.test(email) ||
    !addr(f.sourceExcerpt)
      .match(/[\w.%+-]+@[\w.-]+\.[a-z]{2,63}/g)
      ?.includes(email) ||
    /^(?:sales|info|support|admin|procure|purchas|sourcing|tender|supplier|vendor|contact|office|compras|einkauf)/.test(email)
  )
    return;
  return email;
}

// Resolve explicit same-site directory links, including a single language landing
// page. No guessed URLs, search results or unrelated domains can add a second vote.
async function evidencePages(reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>, root: URL, rows: ProcurementFinding[], signal: AbortSignal) {
  const visited = new Set<string>();
  const pages = new Map<string, WebsiteFetchResult>();
  const add = async (raw: string, entry = false) => {
    const safe = publicSubpage(raw, root);
    if (!safe || signal.aborted || visited.has(safe.href) || visited.size >= 7) return;
    visited.add(safe.href);
    try {
      const page = await reader.fetch(safe.href, signal, entry ? { allowPdf: true } : { publicParent: root.href });
      const end = publicSubpage(page.canonicalUrl, root);
      if (end && !signal.aborted) pages.set(end.href.replace(/\/$/, ''), page);
    } catch {
      /* a missing page cannot establish tenure */
    }
  };
  await Promise.all([add(root.href, true), ...rows.slice(0, 4).map((f) => add(f.sourceUrl))]);
  for (let pass = 0; pass < 2 && !signal.aborted; pass++) {
    const targets = [...pages.values()]
      .flatMap((page) => page.links ?? [])
      .flatMap((l) => {
        const url = publicSubpage(l.url, root);
        if (!url || visited.has(url.href)) return [];
        const locale = /^\/[a-z]{2}(?:-[a-z]{2})?\/?$/i.test(url.pathname);
        const relevant = team.test(fold(url.pathname + ' ' + l.label)) || directoryPage({ title: l.label, canonicalUrl: url.href });
        return relevant || (pass === 0 && locale) ? [{ url: url.href, locale }] : [];
      });
    if (!targets.length) break;
    await Promise.all(targets.sort((a, b) => Number(a.locale) - Number(b.locale)).map((t) => add(t.url, t.locale)));
  }
  return [...pages.values()];
}

function assessPage(page: WebsiteFetchResult, name: string, role: string) {
  const lines = page.text
    .slice(0, 250000)
    .replace(/(?:e-?mail\s*:\s*)?[\w.%+-]+@[\w.-]+\.[a-z]{2,63}/gi, ' ')
    .split(/[\r\n]+/)
    .map(fold)
    .filter(Boolean);
  const directory = directoryPage(page) || team.test(fold(new URL(page.canonicalUrl).pathname + ' ' + page.title));
  const archive = historicalPage(page) || /\b(?:news|blog|press|archive|events?|20\d\d)\b/.test(fold(page.canonicalUrl + ' ' + page.title));
  let listed = false;
  let conflict = false;
  const person = fold(name);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!(' ' + line + ' ').includes(' ' + person + ' ') || line.length > 240) continue;
    const plain = line.replace(/^(?:mr|mrs|ms|dr) /, '');
    const adjacent = plain === person ? (lines[i + 1] ?? '') : '';
    const title =
      plain === person
        ? adjacent
        : plain
            .replace(person, '')
            .trim()
            .replace(/^is (?:our |the )?/, '');
    const prev = lines[i - 1] ?? '';
    if (
      obsolete.test(line) ||
      (plain === person && (obsolete.test(adjacent) || /^(?:former staff|former team|past employees|离职人员)$/.test(prev)))
    )
      conflict = true;
    if (!directory || archive || title.length > 100) continue;
    // A translated manager title can corroborate a known head, never create one.
    const matches = (job: string) => job === fold(role) || gradeRole(job, job, true).authority === 'PURCHASING_HEAD' || roleTitle.test(job);
    if (matches(title) || (plain === person && matches(title + ' ' + (lines[i + 2] ?? '')))) listed = true;
  }
  return { listed, conflict };
}

export async function inspectContactAssurance(
  c: SupplyCandidate,
  reader: WebsiteSourceFetcherLike,
  signal: AbortSignal,
): Promise<ContactAssurance[]> {
  const root = rootOf(c);
  if (!root || signal.aborted) return [];
  const rows = people(c, root);
  const names = new Set(rows.filter((f) => f.authority === 'PURCHASING_HEAD').map((f) => fold(f.name!)));
  if (!names.size) return [];
  const pages = await evidencePages(reader, root, rows, signal);
  const now = Date.now(),
    checkedAt = new Date(now).toISOString();
  const results: ContactAssurance[] = [];
  for (const key of [...names].slice(0, 8)) {
    const same = rows.filter((f) => fold(f.name!) === key);
    const current = same.filter(
      (f) =>
        currentPurchasingHead(f) &&
        Date.parse(f.checkedAt) <= now &&
        gradeRole(f.role!, f.sourceExcerpt, true).authority === 'PURCHASING_HEAD',
    );
    const primary = current.find((f) => personal(f, root)) ?? current[0] ?? same[0]!;
    const name = primary.name!,
      role = primary.role!;
    const email = personal(primary, root);
    const clash = email && rows.some((f) => personal(f, root) === email && fold(f.name!) !== key);
    const historical = same.filter((f) => f.tenure === 'HISTORICAL' || obsolete.test(fold(f.sourceExcerpt)));
    const urls = new Set<string>([...current, ...historical].map((f) => f.sourceUrl));
    let conflict = !!clash || historical.length > 0 || new Set(current.map((f) => personal(f, root)).filter(Boolean)).size > 1;
    const copies = new Set<string>();
    let listed = false;
    for (const page of pages) {
      const result = assessPage(page, name, role);
      if (result.conflict) conflict = true;
      if (result.listed || result.conflict) urls.add(page.canonicalUrl);
      if (result.listed) {
        if (current.some((f) => f.sourceUrl.replace(/\/$/, '') === page.canonicalUrl.replace(/\/$/, ''))) listed = true;
        copies.add(fold(page.text));
      }
    }
    const job = conflict ? 'CONFLICT' : !listed ? 'UNVERIFIED' : copies.size > 1 ? 'CORROBORATED' : 'LISTED';
    const mail = email && primary.mx === 'FOUND' ? 'DOMAIN' : 'UNKNOWN';
    const reasons = {
      CONFLICT: '存在历史任职、离职或邮箱归属冲突，先人工核实。',
      UNVERIFIED: '官网未能重新核实当前任职。',
      CORROBORATED: '官网不同页面均列出该人员的采购职责，项目授权仍需确认。',
      LISTED: '一处官网目录列出该采购负责人，项目授权仍需确认。',
    };
    results.push({
      name,
      role,
      ...(email && !clash ? { email } : {}),
      job,
      mail: clash ? 'UNKNOWN' : mail,
      urls: [...urls],
      checkedAt,
      reasons: [reasons[job], mail === 'DOMAIN' && !clash ? domainOnly : mailUnknown],
    });
  }
  return results;
}

type MailContext = {
  customerId: string;
  companyId: string;
  tenantId: string;
  channels: CustomerChannel[];
  messages: ConversationMessage[];
};
const bounced =
  /\b(?:undeliverable|delivery (?:failed|failure|status notification)|mail delivery (?:failed|subsystem)|recipient address rejected|address not found|unknown user|user unknown|mailbox unavailable|no such (?:user|mailbox)|5[.]1[.]1|550[ -]5\.)\b|退信|投递失败|收件人不存在|邮件无法送达/iu;

// CRM evidence is evaluated afresh, never carried into the next review as permission.
export function assessContactMail(c: SupplyCandidate, ctx: MailContext, now: number): ContactAssurance[] {
  const root = rootOf(c);
  if (!root) return [];
  const rows = people(c, root);
  const scoped = (r: { companyId: string; tenantId: string }) => r.tenantId === ctx.tenantId && r.companyId === ctx.companyId;
  return (c.assurance ?? []).map((a) => {
    const address = addr(a.email);
    const finding = rows.find(
      (f) =>
        fold(f.name!) === fold(a.name) &&
        personal(f, root) === address &&
        currentPurchasingHead(f, new Date(now).toISOString().slice(0, 10)),
    );
    const age = now - Date.parse(a.checkedAt);
    const fresh = rows.some(
      (f) =>
        fold(f.name!) === fold(a.name) &&
        fold(f.role!) === fold(a.role) &&
        currentPurchasingHead(f, new Date(now).toISOString().slice(0, 10)) &&
        Date.parse(f.checkedAt) <= now &&
        a.urls.includes(f.sourceUrl),
    );
    const job = a.job === 'CONFLICT' ? a.job : fresh && age >= 0 && age <= 30 * day ? a.job : 'UNVERIFIED';
    let mail: ContactAssurance['mail'] = finding?.mx === 'FOUND' ? 'DOMAIN' : 'UNKNOWN';
    const matched = ctx.channels.filter((ch) => scoped(ch) && ch.type === 'EMAIL' && addr(ch.address) === address);
    const channel = matched[0];
    if (
      finding &&
      address &&
      matched.length === 1 &&
      channel &&
      channel.customerId === ctx.customerId &&
      confirmedOutreachChannel(channel) &&
      !/(?:@|\.)(?:invalid|example|test|example\.(?:org|com|net))$/.test(address)
    ) {
      const inbound = ctx.messages
        .filter(
          (m) =>
            scoped(m) &&
            m.customerId === ctx.customerId &&
            m.channelId === channel.id &&
            m.channelType === 'EMAIL' &&
            m.direction === 'INBOUND' &&
            Date.parse(m.occurredAt) >= Date.parse(channel.createdAt),
        )
        .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
      const latest = inbound[0];
      const sync = (m: ConversationMessage) => m.origin === 'ZOHO_API_SYNC' && /^zoho:\S+$/.test(m.externalReference ?? '');
      const stamp = Date.parse(latest?.occurredAt ?? '');
      const bounce = inbound.find(
        (m) =>
          (sync(m) || m.origin === 'MANUAL_IMPORT') &&
          Date.parse(m.occurredAt) <= now &&
          bounced.test(m.originalText.split(/^\s*(?:>|On .+wrote:|From:|发件人[:：])/im, 1)[0]!),
      );
      if (
        bounce &&
        (!latest || stamp > now || Date.parse(bounce.occurredAt) >= stamp || !sync(latest) || !inboundText(latest.originalText))
      )
        mail = 'BOUNCED';
      else if (
        latest &&
        stamp <= now &&
        stamp >= now - 90 * day &&
        sync(latest) &&
        inboundText(latest.originalText) &&
        (job === 'CORROBORATED' || job === 'LISTED') &&
        !inbound.slice(1).some((m) => Date.parse(m.occurredAt) === stamp)
      )
        mail = 'REPLIED';
    }
    const note =
      mail === 'BOUNCED'
        ? '该地址出现退信，暂停使用并核对新地址。'
        : mail === 'REPLIED'
          ? '近 90 天该邮箱有可信同步来信，仍需确认联系人及本次联络权限。'
          : mail === 'DOMAIN'
            ? domainOnly
            : mailUnknown;
    return { ...a, job, mail, reasons: [job === 'UNVERIFIED' ? '当前任职待重新核实。' : (a.reasons[0] ?? ''), note].filter(Boolean) };
  });
}
