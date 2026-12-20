import { Resolver } from 'node:dns/promises';
import { getDomain } from 'tldts';
import { z } from 'zod';
import type { Evidence } from '../schemas/market.js';
import { departmentPage, directoryPage, gradeRole, historicalPage } from './procurement-authority.js';

import type { ProcurementFinding } from '@firefly/shared';

type Page = { canonicalUrl: string; text: string; title: string };
type Proof = Evidence & { verifiedAt?: string };
type MailLookup = (host: string) => Promise<{ exchange: string }[]>;

const clean = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
const site = (s: string) => getDomain(s, { allowPrivateDomains: true });
const procurement =
  /procurement|purchasing|sourcing|buyer\b|tenders?|bidding|supplier|vendor|fornecedor|compras|suprimentos|pregoeir|licita[çc]|contrata[çc]|proveedor|abastecimiento|adquisici[oó]n|einkauf|beschaffung|lieferant|vergabe|ausschreib|bieterdatenbank|bieterkreis|bidders?|marchés publics|achats|fournisseur|appalt|acquisti|alım|tedarik|mua sắm|đấu thầu|nhà thầu|采购|採購|調達|供应商|招标|投标|入札|조달|закуп|المشتريات/iu;
const portal =
  /portal|register|registration|onboard|supplier|vendor|cadastro|cadastr|e-?compras|fornecedor|proveedor|lieferant|fournisseur|đăng ký|hệ thống|入库|注册|平台|准入|供应商/iu;
const mailbox = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}\b/gi;
const excluded =
  /^(?:no[-_.]?reply|donotreply|privacy|datenschutz|dpo|imprensa|press|careers?|jobs?|rh|marketing|abuse|webmaster|investor|denuncia|ouvidoria|compliance|reclamac|suggest|sugest|postmaster|payable|payment|pagamento|financeir|billing|invoice|helpdesk)/i;
const general = /^(?:mail|info|kontakt|contact|contato|anfrage|enquiries|inquiries|office|hello|contacto|accueil|lienhe)$/i;
const department =
  /procure|purchas|buying|tender|supplier|vendor|sourcing|einkauf|vergabe|beschaff|compr[aá]|pregao|licita|cadastr|suprim|fornecedor|proveedor|achats|appalt|acquisti|dauthau|muasam|zakup/i;
const unrelated =
  /privacy|press office|media inquiries|datenschutz|imprensa|recruiting|careers|helpdesk|customer service|invoice|payment|pagamento|financeir|faturamento|cobrança|comprovante|suporte|support|招聘|投诉|财务|缴费|付款|开票|客服/iu;
const personRole =
  /procurement|purchasing|sourcing|buyer\b|tender|contracting|supply chain|engineering|technical director|product manager|locali[sz]ation|category manager|vendor manager|diretor técnico|pregoeir|comprad|compras|suprimentos|licita[çc]|abastecimiento|adquisici[oó]n|einkauf|beschaffung|vergabe|achats|acquisti|đấu thầu|mua (?:sắm|hàng)|采购|招标|项目联系人|技术负责人|調達|採購|закуп|zakupow|satın alma|المشتريات/iu;

export const sharedMailbox = (address: string) => {
  const local = address.split('@')[0]!;
  return (
    general.test(local) ||
    department.test(local) ||
    /^(?:sales|help|support|finance|admin|team|customerservice|service|general|reception|suporte|sac)(?:[+._-]|$)/i.test(local)
  );
};

export function quotedEmails(text: string) {
  return [
    ...new Set((text.match(mailbox) ?? []).map((s) => s.toLowerCase()).filter((s) => z.email().safeParse(s).success && !excluded.test(s))),
  ];
}

// 两个名字相隔不远并不能说明邮箱归谁。限定一个联系人条目，移去姓名、岗位和地址后只允许剩下标点和字段名。
export function personEmailMatches(excerpt: string, name: string, role: string, email: string) {
  const line = clean(excerpt).toLowerCase();
  const person = clean(name).toLowerCase();
  const title = clean(role).toLowerCase();
  const address = email.trim().toLowerCase();
  if (
    line.length > 320 ||
    person.length < 2 ||
    !address ||
    sharedMailbox(address) ||
    (line.match(mailbox) ?? []).length !== 1 ||
    quotedEmails(line)[0] !== address
  )
    return false;
  const rest = line.replace(address, ' ');
  if (!rest.includes(person)) return false;
  const other = rest.replace(person, ' ');
  if (title && !other.includes(title)) return false;
  return !other
    .replace(title, ' ')
    .replace(/\b(?:e-?mail|contact|name|position|role|cargo|contato)\b|邮箱|姓名|职位/giu, '')
    .replace(/[\s:：,，·|/–—-]+/g, '')
    .replace(/\.$/, '');
}

// 子页只读显式标注的公开岗位；官网法定代表人单列，不能推断其采购权限。
const corporateRole =
  /^(?:vertretungsberechtigter geschäftsführer|geschäftsführer(?:in)?|managing director|chief (?:technical|technology|operating|executive) officer|director executivo|法定代表人|总经理|执行董事)$/iu;
const jobLabel = (role: string) =>
  personRole.test(role) &&
  /head|director|chief|officer|buyer|manager|leader|specialist|coordinator|supervisor|analyst|associate|assistant|president|\bvp\b|pregoeir|direto[r]|comprador|gerente|jefe|leiter|leitung|dyrektor|muduru|achats|acquisti|trưởng|giám đốc|رئيس|负责人|联系人|总监|经理|主管|部长|专员|主任|採購員|經理|總監|部長|руководитель|مدير/iu.test(
    role,
  ) &&
  (!/\bbuyer\b/i.test(role) ||
    /^(?:(?:senior|junior|technical|global|lead|category|strategic|project|international|regional|principal|chief)\s+)*buyer\b/i.test(
      role,
    ));
const plausibleName = (value: string) =>
  (/^\p{Lu}[\p{L}'’-]{1,28}(?: (?:de|da|dos|das|del|van|der|von|[A-Z]\.|\p{Lu}[\p{L}'’-]{1,28})){1,6}$/u.test(value) ||
    /^[\p{Script=Han}·]{2,6}$/u.test(value)) &&
  !/director|department|management|manager|head of|procurement|purchasing|sourcing|team|office|contact|information|customer|support|global|company|gmbh|leit(?:er|ung)|verwaltung|beschaffung|einkauf|achats|compras|acquisti|department|officer|professional services|human resources|business services|university|suppliers?|contracts?|modern slavery|college|institute|vacancy|\binc\.?\b|负责人|部门|联系|公司|采购|客服|調達|採購/iu.test(
    value,
  );
const portalAction =
  /registr(?:ation|ar)|\bregister\b|onboard|portal|sign up|cadastro|cadastramento|registrierung|anmeldung|aufnahme in (?:die |den )?bieter(?:datenbank|kreis)|đăng ký|入库|注册|平台|准入/iu;
// 纯文本没有卡片边界，分行地址还要能与署名交叉核对。不能靠姓名猜邮箱。
function matchesNameToken(name: string, address: string) {
  const local = address.split('@')[0]!.replace(/[._+-]/g, '');
  const words = name
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .split(/[^a-z]+/u);
  const german = name
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .split(/[^a-z]+/);
  return [...words, ...german].some(
    (word) => word.length >= 3 && !['van', 'der', 'von', 'dos', 'das', 'del'].includes(word) && local.includes(word),
  );
}
const formerHeading =
  /^(?:(?:former|past|retired|previous) (?:staff|team|members|leadership|employees|directors)|历任负责人|历届成员|离职人员|前任成员)[:：]?$/iu;
const qualification = (line = '') =>
  !formerHeading.test(line) &&
  /^(?:former|retired|resigned|not |without |no |ehemalig|ancien|离职|已离任|已退休|无权|无决策权|不负责|20\d{2}[-– ])/iu.test(line)
    ? line
    : '';

// 小企业可能在官网使用公共邮件服务。只保留带本企业全名的单一联系地址作为待查资料。
export function externalContact(page: Page, anchorUrl: string, countryCode: string, legalName: string): ProcurementFinding[] {
  const url = new URL(page.canonicalUrl);
  if (
    url.protocol !== 'https:' ||
    url.hostname.replace(/^www\./, '') !== new URL(anchorUrl).hostname.replace(/^www\./, '') ||
    !/\/(?:contact(?:-us)?|contacts|kontakt|contato|contacto|lien-he|联系我们)\/?$/iu.test(url.pathname) ||
    historicalPage(page) ||
    unrelated.test(page.title)
  )
    return [];
  const text = clean(page.text);
  const emails = [...new Set((text.match(mailbox) ?? []).map((s) => s.toLowerCase()))];
  const email = emails[0];
  if (
    !email ||
    emails.length !== 1 ||
    !/@(?:gmail|hotmail|outlook|yahoo|icloud|protonmail|163|126|qq)\.com$/i.test(email) ||
    !quotedEmails(email).length
  )
    return [];
  const name = clean(legalName).toLowerCase();
  const end = text.toLowerCase().indexOf(email);
  const start = text.toLowerCase().lastIndexOf(name, end);
  if (name.length < 5 || start < 0 || end - start > 320) return [];
  const block = text.slice(start, end);
  if (
    !/(?:\be-?mail|邮箱|電子郵件)\s*:\s*$/iu.test(block) ||
    unrelated.test(block) ||
    /whistleblow|complaint|khiếu nại|tuyển dụng|abuse|举报/iu.test(block)
  )
    return [];
  return [
    {
      kind: 'EXTERNAL_EMAIL',
      countryCode,
      sourceUrl: page.canonicalUrl,
      anchorUrl,
      email,
      sourceExcerpt: text.slice(start, end + email.length),
      checkedAt: new Date().toISOString(),
      role: '官网外部邮箱，核实归属前不用于触达',
    },
  ];
}

// 部门职责页常将岗位、姓名、职责和邮件拆到多行。仅限有完整边界的负责人卡片，不能越过下一个人。
function directoryCard(
  lines: string[],
  i: number,
  domain: string,
  base: Pick<ProcurementFinding, 'sourceUrl' | 'anchorUrl' | 'countryCode' | 'checkedAt'>,
) {
  if (!/^(?:trưởng phòng\b|giám đốc|gerente de|diretor de|مدير|رئيس قسم|head of\b|director of\b|采购)/iu.test(lines[i]!)) return [];
  for (let end = i; end <= i + 3 && end < lines.length; end++) {
    const header = lines.slice(i, end + 1).join(' ');
    const pair = header.split(/\s+[-–—]\s+/u);
    if (pair.length !== 2 || !plausibleName(pair[1]!) || !jobLabel(pair[0]!)) continue;
    const role = pair[0]!,
      name = pair[1]!;
    let j = end + 1;
    if (lines[j] === '×') j++;
    const duties = lines[j] ?? '';
    if (
      !/^(?:Trách nhiệm chính|Key responsibilities|Responsibilities|Responsabilidades|Responsabilidades principais|المسؤوليات|岗位职责|主要职责)\s*[:：]/iu.test(
        duties,
      ) ||
      duties.length > 320 ||
      /@|https?:|[|]|(?:trưởng phòng|director|manager|负责人)\s*[-–—]/iu.test(duties)
    )
      return [];
    const contacts = lines[j + 1] ?? '';
    const label = /^(?:e-?mail(?: liên hệ)?|contact e-?mail|البريد الإلكتروني|邮箱|电子邮件)\s*[:：]\s*/iu;
    if (!label.test(contacts) || contacts.length > 180 || unrelated.test(contacts)) return [];
    const sourceExcerpt = lines.slice(i, j + 2).join(' ');
    const grade = gradeRole(role, [qualification(lines[i - 1]), sourceExcerpt].join(' '), true);
    if (grade.tenure !== 'CURRENT_DIRECTORY' || grade.authority !== 'PURCHASING_HEAD') return [];
    const named = { ...base, ...grade, name, role, sourceExcerpt };
    const results: ProcurementFinding[] = [{ ...named, kind: 'PERSON' }];
    const emails = quotedEmails(contacts);
    if (
      !emails.length ||
      emails.length > 2 ||
      contacts
        .replace(label, '')
        .replace(mailbox, '')
        .replace(/[\s,;|/]+/g, '') ||
      emails.some((e) => e.split('@')[1] !== domain) ||
      emails.length !== (contacts.match(mailbox) ?? []).length
    )
      return results;
    const departments = emails.filter((e) => /^(?:procurement|purchase|purchasing|compras|sourcing|muahang)@/i.test(e));
    const people = emails.filter((e) => !sharedMailbox(e));
    if (people.length === 1 && people.length + departments.length === emails.length && matchesNameToken(name, people[0]!))
      results.push({ ...named, kind: 'PERSON_EMAIL', email: people[0] });
    for (const email of departments) results.push({ ...base, kind: 'ROLE_EMAIL', role: '官网列出的采购部门邮箱', sourceExcerpt, email });
    return results;
  }
  return [];
}

// 姓名在职务后时只接受同一条目内的明确联系方式。电话或传真可夹在中间，
// 遇到下一姓名、任意说明文字或多个可能归属个人的地址即停止。
function contactCard(
  lines: string[],
  i: number,
  directory: boolean,
  prior: boolean,
  sameHost: (s: string) => boolean,
  base: Pick<ProcurementFinding, 'sourceUrl' | 'anchorUrl' | 'countryCode' | 'checkedAt'>,
): ProcurementFinding[] {
  const line = lines[i]!;
  const inline = /^([^()]{2,90})\s+\(([^()]{3,85})\)$/u.exec(line);
  const next = lines[i + 1] ?? '';
  const reverse = !inline && jobLabel(line);
  if (reverse && plausibleName(lines[i - 1] ?? '')) return [];
  const role = inline?.[2] ?? (reverse ? line : next);
  const manager =
    directory &&
    !reverse &&
    !inline &&
    /^(?:(?:senior|category|strategic|regional|global) )?(?:procurement|purchasing|sourcing) manager$/i.test(role);
  const rawName = inline?.[1] ?? (reverse ? next : line);
  // Only strip an explicit professional designation on a current staff card.
  // Keep the complete original line in sourceExcerpt.
  const name = directory
    ? rawName
        .replace(/(?:,\s*|\s+)(?:MCIPS|FCIPS|CPSM|CIPS|MBA|MBA, MCIPS)(?:,\s*Chartered Procurement and Supply Professional)?$/iu, '')
        .trim()
    : rawName;
  const surnameFirst = directory && /^\p{Lu}[\p{L}'’-]{1,28}, \p{Lu}[\p{L}'’-]{1,28}$/u.test(name) && plausibleName(name.replace(',', ''));
  if (
    role.length > 85 ||
    (!surnameFirst && !plausibleName(name)) ||
    !jobLabel(role) ||
    (!manager && gradeRole(role, role, true).authority !== 'PURCHASING_HEAD')
  )
    return [];
  let end = i + (inline ? 1 : 2);
  if (directory && /^(?:procurement|purchasing|einkauf|achats|compras|采购部)$/iu.test(lines[end] ?? '')) end++;
  const phone = /^(?:tel(?:ephone|efon|efone)?|fax|telefax|phone|mobile|direct line|电话|传真)[.:：\s]+[+()\d ./–-]{5,36}$/iu;
  while (
    end < i + 4 &&
    (phone.test(lines[end] ?? '') ||
      (directory && /^(?=(?:\D*\d){8,15}\D*$)\(?\d{2,5}\)?[ -]\d{2,5}[ -]\d{3,6}$/.test(lines[end] ?? '')) ||
      /^\+\d{1,3} [0-9 -]{7,24}$/.test(lines[end] ?? ''))
  )
    end++;
  const label = /^(?:e-?mail|courriel|邮箱|电子邮件|correo electrónico|email address)\s*[:：]?\s*/iu;
  const field = directory ? (lines[end] ?? '').replace(/^\(?\d{2,5}\)?[ -]\d{2,5}[ -]\d{3,6}\s+(?=[^\s]+@)/u, '') : (lines[end] ?? '');
  const labelled = label.test(field);
  const separate = labelled && !field.replace(label, '');
  const address = (separate ? (lines[end + 1] ?? '') : field.replace(label, '')).toLowerCase();
  const hasAddress =
    quotedEmails(address)[0] === address && (labelled || directory || (sameHost(address) && matchesNameToken(name, address)));
  if (manager && (!hasAddress || !sameHost(address) || sharedMailbox(address) || !matchesNameToken(name, address))) return [];
  const section = /^(?:who to contact|contact(?: us)?|team|staff|einkauf|contacts|procurement team|ansprechpartner)$/iu;
  const atContact =
    section.test(lines[i - 1] ?? '') ||
    (section.test(lines[i - 2] ?? '') && quotedEmails(lines[i - 1] ?? '').some((e) => sameHost(e) && sharedMailbox(e)));
  if (!hasAddress && !inline && (reverse || directory || !(atContact || (end > i + 2 && labelled)))) return [];
  if (
    hasAddress &&
    (lines[end + (separate ? 2 : 1)] ?? '').includes('@') &&
    quotedEmails(lines[end + (separate ? 2 : 1)] ?? '').some((a) => !sharedMailbox(a))
  )
    return [];
  if (hasAddress) end += separate ? 2 : 1;
  const sourceExcerpt = lines.slice(i, end).join(' ');
  const grade = gradeRole(role, [qualification(lines[i - 1]), sourceExcerpt, qualification(lines[end])].join(' '), true, false, prior);
  const named = { ...base, ...grade, name, role, sourceExcerpt };
  const results: ProcurementFinding[] = [{ ...named, kind: 'PERSON' }];
  if (hasAddress && grade.tenure === 'CURRENT_DIRECTORY' && !sharedMailbox(address) && sameHost(address) && matchesNameToken(name, address))
    results.push({ ...named, kind: 'PERSON_EMAIL', email: address });
  return results;
}

// A departmental routing card is not an appointment. Keep these out of the
// purchasing-head, lead-generation and automatic outreach paths.
export function departmentCards(page: Page, anchorUrl: string, countryCode: string): ProcurementFinding[] {
  const root = URL.parse(anchorUrl),
    url = URL.parse(page.canonicalUrl);
  if (
    !root ||
    !url ||
    url.protocol !== 'https:' ||
    url.search ||
    root.hostname.replace(/^www\./, '') !== url.hostname.replace(/^www\./, '') ||
    historicalPage(page) ||
    !/(?:contact|team|staff|kontakt|contato|equipo|équipe|团队|联系)/iu.test(url.pathname + ' ' + page.title) ||
    /(?:career|job|vacanc|award|archive|news|blog|report|notice|招标|招聘|新闻)/iu.test(url.pathname + ' ' + page.title)
  )
    return [];
  const lines = page.text.split(/\r?\n/).map(clean).filter(Boolean).slice(0, 2000);
  const cards: ProcurementFinding[] = [];
  for (let i = 0; i < lines.length - 2; i++) {
    const role = lines[i]!,
      name = lines[i + 1]!,
      email = lines[i + 2]!.toLowerCase();
    if (formerHeading.test(role)) break;
    if (
      !/^(?:supply chain(?: manager)?|(?:senior )?buyer|procurement|purchasing|strategic sourcing|category manager|vendor management|supplier quality|einkauf|achats|compras|acquisti|suprimentos|供应链|采购部)$/iu.test(
        role,
      ) ||
      !plausibleName(name) ||
      qualification(lines[i - 1]) ||
      qualification(lines[i + 3]) ||
      lines[i + 3]?.includes('@') ||
      email.split('@')[1] !== url.hostname.replace(/^www\./, '') ||
      !matchesNameToken(name, email) ||
      sharedMailbox(email)
    )
      continue;
    const sourceExcerpt = lines.slice(i, i + 3).join(' ');
    if (!personEmailMatches(sourceExcerpt, name, role, email)) continue;
    cards.push({
      kind: 'PERSON_EMAIL',
      authority: 'OTHER',
      tenure: 'UNKNOWN',
      role,
      name,
      email,
      sourceExcerpt,
      sourceUrl: url.href,
      anchorUrl,
      countryCode,
      checkedAt: new Date().toISOString(),
    });
  }
  return cards.filter((c) => cards.filter((o) => o.email === c.email).length === 1).slice(0, 3);
}

export function linkedContactFindings(page: Page, anchorUrl: string, countryCode: string, buyer: boolean): ProcurementFinding[] {
  const base = { sourceUrl: page.canonicalUrl, anchorUrl, countryCode, checkedAt: new Date().toISOString() };
  const domain = new URL(page.canonicalUrl).hostname.replace(/^www\./i, '');
  const sameHost = (address: string) => address.split('@')[1] === domain;
  const directory = buyer && directoryPage(page);
  const departmentSite = buyer && departmentPage(page);
  const historical = historicalPage(page);
  const personalHost = (address: string) => sameHost(address) || (directory && address.split('@')[1] === site(domain));
  const results: ProcurementFinding[] = [];
  const lines = page.text.split(/\r?\n/).map(clean).filter(Boolean);
  const isChild = page.canonicalUrl.replace(/\/$/, '') !== anchorUrl.replace(/\/$/, '');
  let formerSection = false;
  for (let i = 0; i < Math.min(lines.length, 2000) && results.length < (directory ? 48 : 12); i++) {
    const line = lines[i]!;
    if (formerHeading.test(line)) formerSection = true;
    if (/^(?:current (?:staff|team|members|leadership|employees|directors)|现任负责人|现任成员|在职人员)[:：]?$/iu.test(line))
      formerSection = false;
    if ((directory || departmentSite) && line.length <= 180) {
      const card = contactCard(lines, i, directory, historical || formerSection, personalHost, base);
      if (card.length) {
        results.push(...card);
        continue;
      }
    }
    if (directory && !historical && !formerSection) results.push(...directoryCard(lines, i, domain, base));
    // 长段只按原句提取供应商登记说明，不拼接个人姓名、职务或验证状态。
    if (
      buyer &&
      isChild &&
      !historical &&
      !formerSection &&
      line.length > 380 &&
      line.length <= 5000 &&
      !results.some((r) => r.kind === 'PORTAL')
    ) {
      for (const sentence of line.split(/(?<=[.!?。！？])\s+/u)) {
        if (
          sentence.length > 380 ||
          sentence.length < 12 ||
          unrelated.test(sentence) ||
          !procurement.test(sentence) ||
          !portalAction.test(sentence)
        )
          continue;
        results.push({ ...base, kind: 'PORTAL', sourceExcerpt: sentence });
        break;
      }
    }
    if (line.length > 380 || line.length < (directory ? 2 : 4) || unrelated.test(line)) continue;
    if (
      isChild &&
      !historical &&
      !formerSection &&
      line.length >= 12 &&
      procurement.test(line) &&
      portalAction.test(line) &&
      !results.some((r) => r.kind === 'PORTAL')
    )
      results.push({ ...base, sourceExcerpt: line, kind: 'PORTAL' });
    const addresses = quotedEmails(line).filter(sameHost);
    if (
      buyer &&
      !historical &&
      !formerSection &&
      addresses.length === 1 &&
      /^(?:sales|comercial|ventas|vertrieb|export|pkd|tmdt|business|vendas)@/i.test(addresses[0]!) &&
      !results.some((f) => f.email === addresses[0])
    ) {
      results.push({ ...base, kind: 'PUBLIC_INBOX', email: addresses[0], sourceExcerpt: line, role: '官网商务联络 · 仅供核对转接部门' });
    }
    if (isChild) {
      for (const email of addresses) {
        const local = email.split('@')[0]!;
        if (department.test(local) && procurement.test(line.replace(mailbox, ''))) {
          results.push({ ...base, sourceExcerpt: line, kind: 'ROLE_EMAIL', email, role: '采购或供应商服务入口，需核对用途' });
        } else if (buyer && general.test(local)) {
          results.push({ ...base, sourceExcerpt: line, kind: 'COMPANY_EMAIL', email, role: '企业总联络，仅用于询问对接部门' });
        }
      }
    }
    // 仅在官网明确的人员目录读取连续的「姓名 / 职位 / 邮箱」三行，不逆向拼接下一个人的姓名。
    const next = lines[i + 1] ?? '';
    const third = lines[i + 2] ?? '';
    if (directory && plausibleName(line) && next.length <= 150 && !unrelated.test(next)) {
      const role = next
        .split(mailbox)[0]!
        .replace(/\s*(?:e-?mail\s*:)?\s*$/iu, '')
        .trim();
      if (role.length <= 72 && jobLabel(role) && !/[;|:：,，]/u.test(role)) {
        const excerpt = line + ' ' + next;
        const separate = !next.includes('@') && third.includes('@');
        const sourceExcerpt = separate ? excerpt + ' ' + third : excerpt;
        const address = quotedEmails(sourceExcerpt)[0];
        const context = [qualification(lines[i - 1]), sourceExcerpt, qualification(separate ? lines[i + 3] : third)].join(' ');
        const grade = gradeRole(role, context, true, false, historical || formerSection);
        const named = { ...base, ...grade, name: line, role, sourceExcerpt: excerpt };
        results.push({ ...named, kind: 'PERSON' });
        if (
          address &&
          grade.tenure === 'CURRENT_DIRECTORY' &&
          personalHost(address) &&
          matchesNameToken(line, address) &&
          personEmailMatches(sourceExcerpt, line, role, address)
        ) {
          results.push({ ...named, sourceExcerpt, kind: 'PERSON_EMAIL', email: address });
        }
        continue;
      }
    }
    const labeled = /[:：]$/.test(line) && lines[i + 1] && plausibleName(lines[i + 1]!);
    const excerpt = labeled ? line + ' ' + lines[i + 1] : line;
    const parts = excerpt
      .split(/\s*[,，|:：·]\s*|\s+[–—-]\s+/u)
      .map((s) => s.trim())
      .filter((s) => s && !s.includes('@') && !/^(?:e-?mail|contact|邮箱|姓名|职位)$/iu.test(s));
    if (parts.length !== 2) continue;
    for (const [name, role] of [
      [parts[0]!, parts[1]!],
      [parts[1]!, parts[0]!],
    ] as const) {
      if (!plausibleName(name) || role.length > 72 || role === name || (!jobLabel(role) && !(buyer && corporateRole.test(role)))) continue;
      if (!buyer && !procurement.test(role)) continue;
      const context = [qualification(lines[i - 1]), excerpt, qualification(labeled ? third : next)].join(' ');
      const grade = gradeRole(role, context, directory, false, historical || formerSection);
      const named = { ...base, ...grade, name, role, sourceExcerpt: excerpt };
      results.push({ ...named, kind: 'PERSON' });
      const email = quotedEmails(line).find(personalHost);
      if (
        email &&
        grade.tenure !== 'HISTORICAL' &&
        grade.authority !== 'OTHER' &&
        (!directory || matchesNameToken(name, email)) &&
        personEmailMatches(line, name, role, email)
      )
        results.push({ ...named, kind: 'PERSON_EMAIL', email });
      break;
    }
  }
  // Long personnel lists often place directors after category managers.
  if (results.length <= 12) return results;
  return results.sort((a, b) => Number(b.authority === 'PURCHASING_HEAD') - Number(a.authority === 'PURCHASING_HEAD')).slice(0, 12);
}

function deadlineIn(text: string) {
  // Never infer a deadline from a publication date or an unlabelled date.
  const match =
    /(?:fim (?:do )?envio (?:de )?propostas(?:\s*\/\s*início disputa)?|prazo (?:final )?para (?:recebimento|envio) (?:de |das )?propostas|fecha límite de presentación|thời điểm đóng thầu|投标截止(?:时间|日期)?|submission deadline|deadline for (?:submission|receipt) of (?:bids|tenders|offers))[\s:：-]{1,15}(\d{4}-\d\d-\d\d|\d\d[/.]\d\d[/.]\d{4})/iu.exec(
      text,
    );
  if (!match) return;
  const raw = match[1]!;
  if (!raw.includes('-') && /submission|deadline/i.test(match[0]) && Number(raw.slice(0, 2)) <= 12) return;
  const value = raw.includes('-') ? raw : raw.split(/[/.]/).reverse().join('-');
  if (z.iso.date().safeParse(value).success) return { value, at: match.index };
}

export async function checkMailDomains(findings: ProcurementFinding[], lookup?: MailLookup) {
  const resolver = new Resolver({ timeout: 1800, tries: 1 });
  const hosts = [...new Set(findings.flatMap((f) => (f.email ? [f.email.split('@')[1]!] : [])))].slice(0, 12);
  await Promise.all(
    hosts.map(async (host) => {
      let mx: ProcurementFinding['mx'] = 'UNAVAILABLE';
      try {
        const records = await (lookup ? lookup(host) : resolver.resolveMx(host));
        mx = records.some((r) => r.exchange && r.exchange !== '.') ? 'FOUND' : 'NONE';
      } catch (error) {
        if (['ENOTFOUND', 'ENODATA'].includes(String((error as NodeJS.ErrnoException).code))) mx = 'NONE';
      }
      for (const f of findings) if (f.email?.endsWith('@' + host)) f.mx = mx;
    }),
  );
}

// 同站只表示出处关联，集团下属企业、岗位决策权和邮箱可投递性仍需分别确认。
export function procurementFindings(
  items: Proof[],
  pageFor: (url: string) => Page | undefined,
  buyer?: { domain: string | null; countryCode: string },
): ProcurementFinding[] {
  const results = new Map<string, ProcurementFinding>();
  const put = (f: ProcurementFinding) => {
    const key = JSON.stringify([f.countryCode, f.kind, f.email || [f.name, f.role, f.sourceUrl]]);
    if (!results.has(key)) results.set(key, f);
  };
  const checked = items.filter((i) => i.verifiedAt && i.sourceExcerpt && site(i.sourceUrl));
  for (const i of checked) {
    const page = pageFor(i.sourceUrl);
    const host = site(i.sourceUrl);
    const countryCode = buyer?.countryCode || i.countryCode;
    if (!page || !countryCode || host !== site(page.canonicalUrl)) continue;
    // A named tender officer on a numbered notice is strictly a project contact.
    if (
      !buyer &&
      i.evidenceType === 'PROCUREMENT_ROLE' &&
      i.sourceName &&
      i.sourceRole &&
      /^(?:pregoeir[oa](?: responsável)?|contracting officer|project contact|responsable de contratación|đầu mối liên hệ|项目联系人|招标联系人|جهة الاتصال)$/iu.test(
        clean(i.sourceRole),
      ) &&
      plausibleName(clean(i.sourceName)) &&
      /(?:\b(?:PE|RFQ|RFP|IFB|IB|edital|licitação)\s*(?:n[º°o.]*)?|招标编号|询价编号|mã tbmt|رقم المناقصة)\s*[:#./-]?\s*[\p{L}\d._-]*\d{2,}/iu.test(
        page.title + ' ' + page.text.slice(0, 2000),
      )
    ) {
      const name = clean(i.sourceName),
        role = clean(i.sourceRole);
      const line = role + ': ' + name;
      const lines = page.text.split(/\r?\n/).map(clean).filter(Boolean);
      const hits = lines.filter((x) => x.startsWith(role + ':'));
      if (hits.length !== 1 || hits[0] !== line || !clean(i.sourceExcerpt!).includes(line)) continue;
      const base = {
        sourceUrl: i.sourceUrl,
        countryCode,
        anchorUrl: i.sourceUrl,
        checkedAt: i.verifiedAt!,
        sourceExcerpt: line,
        role,
        name,
        ...gradeRole(role, line, false, true),
      };
      put({ ...base, kind: 'PERSON' });
      const idx = lines.indexOf(line);
      const phone = /^(?:telefone de contato|phone|tel\.?|电话|điện thoại)\s*:/iu.test(lines[idx + 1] ?? '');
      const contact = lines[idx + (phone ? 2 : 1)] ?? '';
      const email = /^(?:e-?mail(?: de contato)?|邮箱|البريد الإلكتروني)\s*:\s*([^\s,;]+)$/iu.exec(contact)?.[1]?.toLowerCase();
      if (email && z.email().safeParse(email).success && site(email.split('@')[1]!) === host && !unrelated.test(contact))
        put({
          ...base,
          kind: 'PERSON_EMAIL',
          email,
          sourceExcerpt: lines
            .slice(idx, idx + (phone ? 3 : 2))
            .join(' ')
            .slice(0, 700),
        });
      continue;
    }
    const anchors = checked.filter(
      (a) =>
        (buyer || a.countryCode === countryCode) &&
        (buyer ? a.evidenceType === 'ENTITY_IDENTITY' : a.evidenceType === 'PURCHASE_SIGNAL') &&
        site(a.sourceUrl) === host &&
        site(pageFor(a.sourceUrl)?.canonicalUrl ?? '') === host,
    );
    const anchor = anchors.find((a) => a.sourceUrl === i.sourceUrl) ?? anchors[0];
    if (!anchor || (buyer && (!buyer.domain || host !== site(buyer.domain)))) continue;
    const text = clean(page.text);
    const quote = clean(i.sourceExcerpt!);
    const index = text.toLowerCase().indexOf(quote.toLowerCase());
    if (index < 0 || quote.length < 12) continue;
    const base = { sourceUrl: i.sourceUrl, countryCode, anchorUrl: anchor.sourceUrl, checkedAt: i.verifiedAt!, sourceExcerpt: quote };
    if (i.evidenceType === 'PURCHASE_SIGNAL') {
      const start = Math.max(0, index - 500);
      const nearby = text.slice(start, index + quote.length + 350);
      const due = deadlineIn(nearby);
      if (due && !deadlineIn(nearby.slice(due.at + 1)) && Math.abs(start + due.at - index) < 480) {
        const from = Math.min(start + due.at, index);
        put({ ...base, kind: 'NOTICE', deadline: due.value, sourceExcerpt: text.slice(from, from + 700) });
      }
      const officer =
        /\b(Pregoeir[oa](?:\(a\))?|Contracting Officer|Vergabestellenleiter|Responsable de contratación)\s*:\s*([\p{L}'’-]+(?:\s+[\p{L}'’-]+){1,7}?)(?=\s+(?:Extrato|Objeto|E-?mail|Tel\.?|Phone|Contato|Adresse|Cargo|Endereço)\b|[,;|])/iu.exec(
          nearby,
        );
      if (officer && !/\b(?:não informado|a definir|not stated|unknown)\b/iu.test(officer[2]!))
        put({
          ...base,
          ...gradeRole(officer[1]!, officer[0], false, true, !!due && due.value < new Date().toISOString().slice(0, 10)),
          kind: 'PERSON',
          role: officer[1],
          name: officer[2],
          sourceExcerpt: officer[0],
        });
    }
    const role = clean(i.sourceRole ?? '');
    const name = clean(i.sourceName ?? '');
    if (
      name.length >= 3 &&
      role.length >= 3 &&
      personRole.test(role) &&
      quote.length <= 340 &&
      quote.includes(name) &&
      quote.includes(role) &&
      name !== role &&
      !role.includes(name)
    ) {
      const gap =
        quote.indexOf(name) < quote.indexOf(role)
          ? quote.slice(quote.indexOf(name) + name.length, quote.indexOf(role))
          : quote.slice(quote.indexOf(role) + role.length, quote.indexOf(name));
      if (gap.length <= 25 && !/[;@|]/.test(gap) && !/\p{Lu}\p{Ll}{2}/u.test(gap)) {
        // 独立引文可能截掉「前任」等限定词，仅明示人员目录的逐条核实可提升为现任。
        const context = text.slice(Math.max(0, index - 35), index + quote.length + 30);
        put({
          ...base,
          ...gradeRole(role, context, false, i.evidenceType === 'PURCHASE_SIGNAL', historicalPage(page)),
          kind: 'PERSON',
          role,
          name,
        });
      }
    }
    if (
      i.evidenceType === 'SUPPLIER_PORTAL' &&
      !unrelated.test(quote) &&
      (procurement.test(quote) || /procurement|suppliers|fornecedores/i.test(i.sourceUrl)) &&
      portal.test(quote)
    )
      put({ ...base, kind: 'PORTAL' });
    if (
      ![
        'PURCHASE_SIGNAL',
        'SUPPLIER_PORTAL',
        'PROCUREMENT_CONTACT',
        'PROCUREMENT_ROLE',
        'PUBLIC_CONTACT',
        'CONTACT_CHANNEL',
        'ENTITY_IDENTITY',
      ].includes(i.evidenceType)
    )
      continue;
    for (const email of quotedEmails(text).slice(0, 40)) {
      const [local, domain] = email.split('@');
      if (host !== site(domain!)) continue;
      const pos = text.toLowerCase().indexOf(email);
      const excerpt = text.slice(Math.max(0, pos - 160), pos + email.length + 65);
      if (unrelated.test(excerpt)) continue;
      if (
        buyer &&
        general.test(local!) &&
        (domain === buyer.domain || domain === new URL(i.sourceUrl).hostname) &&
        i.evidenceType === 'ENTITY_IDENTITY'
      ) {
        put({ ...base, kind: 'COMPANY_EMAIL', email, role: '企业总联络，仅用于询问对接部门', sourceExcerpt: excerpt });
        continue;
      }
      if (!department.test(local!) || !procurement.test(excerpt.replace(new RegExp(mailbox), ''))) continue;
      put({ ...base, kind: 'ROLE_EMAIL', email, role: '采购或供应商服务入口，需核对用途', sourceExcerpt: excerpt });
    }
  }
  return [...results.values()].slice(0, 32);
}
