import { checkMailDomains, publicSubpage, type SafeWebsiteSourceFetcher } from '@firefly/domain';
import type { CompanyDesk, DecisionChain, ProcurementFinding, RegistryOfficers, SupplyCandidate } from '@firefly/shared';
import { z } from 'zod';
import { inboundText, hasCustomerReply } from './response-strategy.js';
import type { ConversationMessage } from '../db/types.js';
import { domainKey } from '../db/customer-intake.js';

const norm = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim()
    .replace(/\blimited$/, 'ltd');
const ukNumber = /^(?:\d{8}|[A-Z]{2}\d{6})$/;
export const registerUrl = (number: string) => 'https://find-and-update.company-information.service.gov.uk/company/' + number + '/officers';
type Reader = Pick<SafeWebsiteSourceFetcher, 'fetch'>;
type Page = Pick<Awaited<ReturnType<Reader['fetch']>>, 'text' | 'title' | 'canonicalUrl'>;

// The officer register only confirms a corporate office. Retain neither home
// addresses, dates of birth nor links to the individual's other appointments.
export async function activeDirectors(c: SupplyCandidate, home: Page, reader: Reader, signal: AbortSignal, hints: string[]) {
  if (
    c.country !== 'GB' ||
    !c.identityChecked ||
    c.priority === 'HOLD' ||
    !c.website ||
    domainKey(c.website) !== domainKey(home.canonicalUrl)
  )
    return;
  const printed = [
    ...home.text.matchAll(/\b(?:registered )?company (?:registration )?(?:number|no\.?)\s*[:#]?\s*([A-Z]{2}\d{6}|\d{6,8})\b/gi),
  ].map((m) => m[1]!.toUpperCase().padStart(8, '0'));
  const numbers = [...new Set([...printed, ...hints])];
  const id = numbers[0];
  if (numbers.length !== 1 || !id || !ukNumber.test(id)) return;
  const url = registerUrl(id);
  const page = await reader.fetch(url, signal).catch(() => null);
  if (
    !page ||
    page.canonicalUrl !== url ||
    norm(page.title.split(/ people - /i)[0]!) !== norm(c.company) ||
    !page.text.replace(/\s+/g, ' ').includes('Company number ' + id)
  )
    return;
  const lines = page.text
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  const directors: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const name = /^([\p{Lu}'’ -]{2,65}), ([\p{L}'’ -]{2,85})(?:, (?:Mr|Mrs|Ms|Dr)\.?)?$/u.exec(lines[i]!);
    if (!name || lines[i + 1] !== 'Correspondence address') continue;
    const j = lines.indexOf('Role', i + 2);
    if (j < i + 2 || j > i + 4 || lines[j + 1] !== 'Active' || lines[j + 2] !== 'Director') continue;
    directors.push(name[2] + ' ' + name[1]);
  }
  if (directors.length)
    return {
      number: id,
      checkedAt: new Date().toISOString(),
      url,
      directors: [...new Set(directors)].slice(0, 8),
    } satisfies RegistryOfficers;
}

// A multinational's own site may display a different domain in each branch.
// Match a single generic desk in an exact legal-name block on two separate pages.
function branchAddresses(text: string, company: string) {
  const lines = text
    .split(/\r?\n/)
    .map((v) => v.trim())
    .filter(Boolean);
  const found = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    if (norm(lines[i]!) !== norm(company)) continue;
    for (const v of lines.slice(i + 1, i + 7)) {
      if (v.includes('@')) {
        const email = v.toLowerCase();
        if (/^(?:info|contact|office|enquiries|general)@/.test(email) && z.email().safeParse(email).success) found.add(email);
        break;
      }
      if (/^company (?:registration )?(?:number|no\.?)\s*[:#]?\s*[a-z\d-]+$/i.test(v)) continue;
      if (/\b(?:ltd|limited|inc|llc|corp|gmbh|sarl|company|branch|subsidiary)\b|总部|公司|分部/iu.test(v)) break;
    }
  }
  return [...found];
}
export async function branchDesk(
  c: SupplyCandidate,
  home: Page,
  contact: Page,
  check = checkMailDomains,
): Promise<CompanyDesk | undefined> {
  const root = URL.parse(c.website ?? '');
  if (
    !root ||
    !c.identityChecked ||
    c.priority === 'HOLD' ||
    !c.country ||
    !publicSubpage(home.canonicalUrl, root) ||
    !publicSubpage(contact.canonicalUrl, root) ||
    home.canonicalUrl.replace(/\/$/, '') === contact.canonicalUrl.replace(/\/$/, '')
  )
    return;
  const a = branchAddresses(home.text, c.company),
    b = branchAddresses(contact.text, c.company);
  const email = a[0];
  if (!email || a.length !== 1 || b.length !== 1 || b[0] !== email || email.split('@')[1] === domainKey(c.website)) return;
  const checkedAt = new Date().toISOString();
  const entry: ProcurementFinding = {
    kind: 'EXTERNAL_EMAIL',
    email,
    sourceUrl: contact.canonicalUrl,
    anchorUrl: home.canonicalUrl,
    checkedAt,
    countryCode: c.country,
    sourceExcerpt: c.company + ' ' + email,
  };
  await check([entry]);
  if (entry.mx === 'FOUND') return { email, checkedAt, home: home.canonicalUrl, contact: contact.canonicalUrl };
}

export type BuyerReply = { address: string; product: string; message: ConversationMessage };
// Scope is a statement by a verified correspondent, never evidence of legal
// signing authority. No content from the email is persisted or returned here.
export function reportedAuthority(c: SupplyCandidate, reply: BuyerReply | undefined, now: number): DecisionChain['authority'] {
  if (!reply || !c.replyConfirmed || !c.identityChecked || c.priority === 'HOLD' || c.review?.fit === 'HOLD') return;
  const { address, product, message } = reply;
  const person = c.buyerLink?.people.find((p) => p.mail === 'REPLIED' && p.email === address);
  const age = now - Date.parse(message.occurredAt);
  const item = product.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!person || item.length < 2 || item.length > 240 || !(age >= 0 && age <= 30 * 86400000) || !hasCustomerReply(message, address)) return;
  const body = inboundText(message.originalText.replace(/^\[[^\n]*\]\r?\n/, '').replace(/^subject:[^\n]*(?:\n|$)/i, ''));
  if (!body) return;
  const statements = body.split(/[\n。！？!?;；]|\.(?:\s+|$)/u).map((v) => v.trim());
  const escaped = item.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const explicit = new RegExp(
    '^(?:i (?:have final (?:purchase |purchasing )?approval authority for|am the final (?:purchasing |purchase )?approver for|give final approval for)|我(?:负责|有权)(?:最终审批|最终批准)) *' +
      escaped +
      '(?:的采购)?$',
    'iu',
  );
  const noAuthority =
    /\b(?:no authority|no (?:final )?approval|not (?:the |a )?(?:final )?approver|cannot approve|can.t approve|subject to|requires? (?:additional |further )?approval|only recommend|if|unless|no longer|only for|up to|pending|formerly|except)\b|无权|仅负责|不负责|不能批准|还需|须经|除非|仅限|不再|如果|预算上限/iu.test(
      body,
    );
  const negative = new RegExp(
    '^(?:i (?:am not the final approver for|have no authority to approve|cannot approve)|我(?:无权审批|不负责最终审批)) *' +
      escaped +
      '(?:的采购)?$',
    'iu',
  );
  const disclaimed =
    /\b(?:i (?:have no authority to approve|cannot approve|am not the final approver)|não tenho (?:autoridade|poder) para aprovar|não sou (?:o |a )?aprovador(?:a)? final|tôi không có (?:quyền|thẩm quyền) phê duyệt)\b|我(?:无权审批|不负责最终审批)|لا أملك صلاحية الموافقة/iu.test(
      body,
    );
  const scope =
    (disclaimed && body.toLowerCase().includes(item.toLowerCase())) || statements.some((s) => negative.test(s))
      ? 'DENIED'
      : !noAuthority &&
          !/[?？]|(?:^|\s)(?:hypothetical|example|sample|draft|template|quoted|fictional|training|scenario|proposed|suppose|conditional|would|could|previously|used to|pending|acting|delegated|denied)\b|举例|示例|假设|转发|草稿|此前|曾经|代为/iu.test(
            body,
          ) &&
          statements.some((s) => explicit.test(s))
        ? 'SELF_REPORTED'
        : undefined;
  if (scope) return { name: person.name, sourceId: message.id, at: message.occurredAt, scope };
}
