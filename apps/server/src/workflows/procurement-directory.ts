import {
  checkMailDomains,
  differentEntity,
  directoryPage,
  historicalPage,
  publicSubpage,
  sharedMailbox,
  type SafeWebsiteSourceFetcher,
} from '@firefly/domain';
import type { DirectoryRole, ProcurementFinding, SupplyCandidate } from '@firefly/shared';
import { getDomain } from 'tldts';
import { z } from 'zod';

type Reader = Pick<SafeWebsiteSourceFetcher, 'fetch'>;
type Page = Awaited<ReturnType<Reader['fetch']>>;
const clean = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
const role =
  /^(?:(?:senior |deputy |global |regional )?(?:chief (?:procurement|purchasing|sourcing) officer|(?:purchasing|procurement|sourcing) (?:manager|director|head)|(?:head|director) of (?:the office of )?(?:purchasing|procurement|sourcing)(?: (?:and|&) (?:contracts|contracting|sourcing))?)|采购(?:部|中心)?(?:经理|负责人|总监)|trưởng phòng (?:vật tư|mua hàng|cung ứng|kế hoạch vật tư)|phó phòng (?:vật tư|mua hàng|cung ứng)|giám đốc (?:mua hàng|cung ứng|vật tư)|leiter einkauf|einkaufsleiter|responsable des achats|director de compras|gerente de compras|manajer pembelian|kepala pengadaan)$/iu;
// Directory evidence only. A title in a category or supply chain does not grant signing authority.
const categoryRole =
  /^(?:(?:global |senior |regional )?(?:category (?:buyer|manager|director)|strategic (?:buyer|sourcing manager)|sourcing lead|commodity manager|buyer|purchasing agent|procurement specialist|sourcing specialist|vendor manager|supplier quality manager)|(?:vice president|vp|director|head) (?:of |[-–—] )?(?:global |strategic )?(?:procurement|purchasing|sourcing|supply chain|category management)|品类采购(?:经理|总监)|战略采购(?:经理|总监)|供应链(?:总监|副总裁)|chuyên viên (?:mua hàng|vật tư|cung ứng)|trưởng phòng (?:dự án|quản lý công trình|kỹ thuật|kinh doanh))$/iu;
const name = /^(?:\p{Lu}[\p{L}'’-]{1,28}(?: (?:de|van|von|\p{Lu}\.|\p{Lu}[\p{L}'’-]{1,28})){1,5}|[\p{Script=Han}·]{2,6})$/u;
const reject =
  /\b(?:former|interim vacancy|vacant|resigned|retired|previous|former employees|past employees|no longer|employment opportunities)\b|已离职|卸任|历任|原采购|前任/iu;
const fold = (s: string) => clean(s).toLowerCase();
export function listedStaff(page: Page, root: URL, company: string) {
  const src = publicSubpage(page.canonicalUrl, root);
  // Some corporate "About us" pages are hosted on a recruiting site. Only read an
  // explicitly delimited leadership roster there, never vacancies or contact details.
  let lines = page.text.split(/\r?\n/).map(clean).filter(Boolean);
  const start = lines.findIndex((l) => /^(?:our |executive )?leadership(?: team)?$/i.test(l));
  const end = lines.findIndex((l, i) => i > start && /^(?:our divisions|our businesses|our locations|our brands|our offices)$/i.test(l));
  const roster = lines.slice(start + 1, end);
  const isolated =
    !!src &&
    /\/about(?:-us)?\/?$/i.test(src.pathname) &&
    fold(page.title).includes(fold(company)) &&
    start >= 0 &&
    end > start &&
    roster.length >= 4 &&
    roster.length <= 120 &&
    roster.filter((l) => /^(?:vice president|chief |president|assistant treasurer|director )/i.test(l)).length >= 2 &&
    !roster.some((l) => reject.test(l) || /\b(?:vacancy|hiring|job|apply|salary|openings|departed|retiring|until|20\d{2})\b/i.test(l));
  if (isolated) lines = roster;
  const title = page.title + ' ' + src?.pathname.replace(/[-_\/]/g, ' ');
  if (
    !src ||
    historicalPage(page) ||
    (differentEntity(page, company) &&
      (!/\s(?:ltd|limited)\.?$/i.test(company) ||
        differentEntity(
          page,
          company.replace(/\s(?:ltd|limited)\.?$/i, (m) => (/limited/i.test(m) ? ' Ltd' : ' Limited')),
        ))) ||
    page.warnings?.length ||
    /news|archive|privacy|tender|公告/i.test(title) ||
    (!isolated && /career|recruit|vacanc|jobs|招聘/i.test(title)) ||
    !(
      isolated ||
      directoryPage(page) ||
      /\b(?:department of procurement|procurement department|purchasing department|purchasing contracting contact|procurement contacts|purchasing staff|procurement staff)\b/i.test(
        title,
      )
    )
  )
    return [];

  const result: DirectoryRole[] = [];
  for (let i = 0; i < Math.min(lines.length, 2200); i++) {
    const line = lines[i]!;
    if (
      /^(?:former|former employees|past employees|previous staff|previous leadership|previous team|former staff|retired|历任|前任|已离职)[ :]*$/iu.test(
        line,
      )
    )
      break;
    if (reject.test(line)) continue;
    const [person, inline] = line.split(/\s*\|\s*/);
    if (
      !person ||
      !name.test(person) ||
      /team|director|procurement|purchasing|department|contact|company|resources|management|services|contract|经理|采购/i.test(person)
    )
      continue;
    const following = lines[i + 1] ?? '';
    const afterRole = lines[i + 2] ?? '';
    const addressLine = !inline && (role.test(following) || categoryRole.test(following)) ? afterRole : following;
    const visible = z.email().safeParse(addressLine).success ? addressLine.toLowerCase() : undefined;
    const job = inline ?? (visible && addressLine === following ? lines[i + 2] : following);
    if (!job || (!role.test(job) && !categoryRole.test(job)) || ((lines[i - 1]?.length ?? 0) < 95 && reject.test(lines[i - 1] ?? '')))
      continue;
    const links = (page.publishedMail ?? []).filter((l) => fold(l.label) === fold(person));
    const addresses = new Set([...links.map((l) => l.address), ...(visible ? [visible] : [])]);
    const entry: DirectoryRole = { name: person, role: job, source: src.href, checkedAt: new Date().toISOString() };
    const address = [...addresses][0],
      domain = address?.split('@')[1],
      local = address?.split('@')[0] ?? '';
    const surname = fold(person).split(' ').at(-1)!;
    if (
      !isolated &&
      address &&
      domain &&
      addresses.size === 1 &&
      z.email().safeParse(address).success &&
      !sharedMailbox(address) &&
      (domain === src.hostname.replace(/^www\./, '') || domain === getDomain(src.hostname, { allowPrivateDomains: true })) &&
      surname.length >= 3 &&
      local.replace(/[._+-]/g, '').includes(surname) &&
      !page.publishedMail?.some((l) => l.address === address && fold(l.label) !== fold(person))
    ) {
      entry.email = address;
      entry.method = links.length ? 'MAILTO' : 'PUBLISHED';
    }
    result.push(entry);
  }
  return result
    .filter(
      (f, i) =>
        result.findIndex((o) => fold(o.name) === fold(f.name)) === i &&
        !result.some(
          (o) =>
            (fold(o.name) === fold(f.name) && (o.role !== f.role || o.email !== f.email)) ||
            (f.email && o.email === f.email && o.name !== f.name),
        ),
    )
    .slice(0, 6);
}

// Keep directory facts out of the outbound list. Re-read the same public card
// before checking domain routing. No SMTP probes, guesses or third-party search.
export async function researchStaff(c: SupplyCandidate, reader: Reader, check = checkMailDomains) {
  delete c.researchStaff;
  const root = URL.parse(c.website ?? '');
  if (!root || !c.identityChecked || c.priority === 'HOLD' || !publicSubpage(root.href, root)) return;
  const signal = AbortSignal.timeout(10500);
  const urls = new Set([root.href, ...(c.researchRoutes ?? []).filter((r) => r.label === '管理团队').map((r) => r.url)]);
  const hits: DirectoryRole[] = [];
  for (const raw of [...urls].slice(0, 2)) {
    if (
      !publicSubpage(raw, root) ||
      !/(?:staff|team|about|management|procurement|purchasing|directory|leadership|people|contact|团队)/iu.test(raw)
    )
      continue;
    const fetch = () => reader.fetch(raw, signal, { publicParent: root.href, readStaffMail: true }).catch(() => undefined);
    const page = await fetch();
    if (!page || page.canonicalUrl !== raw) continue;
    const a = listedStaff(page, root, c.company);
    if (!a.length) continue;
    const second = await fetch();
    if (!second || second.canonicalUrl !== raw) continue;
    const b = listedStaff(second, root, c.company);
    hits.push(...a.filter((x) => b.some((y) => x.name === y.name && x.email === y.email && x.role === y.role && x.method === y.method)));
  }
  const verified = hits.filter(
    (r, i) =>
      hits.findIndex((o) => o.name === r.name) === i &&
      !hits.some(
        (o) =>
          (fold(o.name) === fold(r.name) && (o.role !== r.role || o.email !== r.email)) ||
          (r.email && o.email === r.email && o.name !== r.name),
      ),
  );
  const probes = verified
    .filter((r) => r.email)
    .map(
      (r) =>
        ({
          kind: 'PERSON_EMAIL',
          email: r.email,
          sourceUrl: r.source,
          anchorUrl: root.href,
          countryCode: c.country ?? '',
          sourceExcerpt: r.name + ' ' + r.role,
          checkedAt: r.checkedAt,
        }) satisfies ProcurementFinding,
    ) as ProcurementFinding[];
  if (probes.length) await check(probes);
  for (const r of verified) if (r.email) r.mx = probes.find((p) => p.email === r.email)?.mx;
  if (verified.length) c.researchStaff = verified;
}

export type ExecutiveOrDeskEntry = {
  kind: 'EXECUTIVE' | 'DEPARTMENT';
  name: string;
  role: string;
  email?: string;
  phone?: string;
  domainMatched?: boolean;
  source: string;
  checkedAt: string;
};

const EXEC_PREFIX_PATTERN =
  /^(tổng\s+giám\s+đốc|phó\s+tổng\s+giám\s+đốc|giám\s+đốc|phó\s+giám\s+đốc|chủ\s+tịch\s+hđqt|người\s+đại\s+diện(?:\s+theo\s+pháp\s+luật)?|managing\s+director|general\s+director|chief\s+executive\s+officer|diretor(?:\s+geral|\s+executivo)?|geschäftsführer|总经理|法定代表人|执行董事)\s*[:：\-]?\s*(?:ông|bà|mr\.?|ms\.?|mrs\.?|sr\.?|sra\.?)?\s*(.+)$/iu;

const DEPT_LINE_PATTERN =
  /(phòng\s+(?:kinh\s+doanh|dự\s+án(?:\s*(?:&|và)\s*kỹ\s+thuật)?|quản\s+lý\s+công\s+trình|vật\s+tư|cung\s+ứng|mua\s+hàng|kế\s+hoạch(?:\s+vật\s+tư)?|kỹ\s+thuật)|bộ\s+phận\s+(?:kinh\s+doanh|mua\s+hàng|vật\s+tư|dự\s+án)|(?:sales|procurement|purchasing|project(?:\s+management)?|supply\s+chain)\s+(?:department|dept\.?|team|office)|采购部|业务部|项目部|工程部)/iu;

const EXEC_NAME_VALID =
  /^(?:[\p{Lu}][\p{L}'’.-]{1,28}(?:\s+(?:de|da|do|dos|van|von|[\p{Lu}][\p{L}'’.-]{1,28})){1,5}|[\p{Script=Han}·]{2,6})$/u;

const PHONE_EXTRACT = /(?:\+\d{1,3}\s*|\(\+\d{1,3}\)\s*|0)\d[\d.\-\s()]{7,15}\d/g;
const EMAIL_EXTRACT = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/**
 * 跨语种 B2B 企业官网高管（法定代表人/总经理/总监）与职能部门（业务/项目/采购/工程部）提取器。
 * 与 listedStaff 严格分栏：仅用于标注企业公开决策人与部门转接入口，绝不自动升级为已核实个人签批权限或绕过审批直发。
 */
export function listedExecutivesAndDesks(page: Page, root: URL, company: string): ExecutiveOrDeskEntry[] {
  const src = publicSubpage(page.canonicalUrl, root);
  if (!src || historicalPage(page) || page.warnings?.length) return [];
  if (
    differentEntity(page, company) &&
    (!/\s(?:ltd|limited|jsc|co\.?,?\s*ltd)\.?$/i.test(company) ||
      differentEntity(page, company.replace(/\s(?:ltd|limited|jsc|co\.?,?\s*ltd)\.?$/i, '')))
  ) {
    return [];
  }
  const urlPath = src.pathname.toLowerCase();
  if (/\/(?:news|tin-tuc|blog|privacy|career|tuyen-dung|jobs)\b/i.test(urlPath)) return [];

  const rootDomain = getDomain(root.hostname, { allowPrivateDomains: true }) ?? root.hostname.replace(/^www\./, '');
  const lines = page.text.split(/\r?\n/).map(clean).filter(Boolean).slice(0, 1800);
  const now = new Date().toISOString();
  const results: ExecutiveOrDeskEntry[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (reject.test(line)) continue;

    // 1. Inline "Role: [Honorific] Full Name" (e.g. "Giám Đốc: Ông Hà Đức Trí", "TỔNG GIÁM ĐỐC NGUYỄN THỊ HỒNG NGA")
    const execMatch = EXEC_PREFIX_PATTERN.exec(line);
    if (execMatch) {
      const rawRole = clean(execMatch[1]!);
      // Trim trailing non-name sentence fragments if the line has multiple clauses
      let rawName = clean(execMatch[2]!);
      const stop = rawName.search(/\s+(?:công\s+ty|company|kết\s+nối|với|tầm\s+nhìn|giám\s+đốc|phó\s+giám\s+đốc|phone|tel|email)\b/iu);
      if (stop > 0) rawName = clean(rawName.slice(0, stop));
      // Normalize ALL-CAPS names (e.g. "NGUYỄN THỊ HỒNG NGA") to preserve valid Unicode word structure
      const words = rawName.split(/\s+/).filter(Boolean);
      if (words.length >= 2 && words.length <= 6 && EXEC_NAME_VALID.test(rawName)) {
        const k = 'EXEC|' + fold(rawName);
        if (!seen.has(k)) {
          seen.add(k);
          results.push({
            kind: 'EXECUTIVE',
            name: rawName,
            role: rawRole,
            source: src.href,
            checkedAt: now,
          });
        }
      }
    }

    // 2. Department desk line + nearby lines (within +2 lines) for email / phone
    const deptMatch = DEPT_LINE_PATTERN.exec(line);
    if (deptMatch) {
      const deptName = clean(deptMatch[1]!);
      const windowText = [line, lines[i + 1] ?? '', lines[i + 2] ?? ''].join(' ');
      const emails = [...new Set(windowText.match(EMAIL_EXTRACT) ?? [])].filter((e) => z.email().safeParse(e).success);
      const phones = [...new Set((windowText.match(PHONE_EXTRACT) ?? []).map((p) => clean(p)))];
      const email = emails[0]?.toLowerCase();
      const phone = phones[0];
      if (email || phone) {
        const domain = email?.split('@')[1];
        const domainMatched = domain ? domain === rootDomain || getDomain(domain, { allowPrivateDomains: true }) === rootDomain : undefined;
        const k = 'DEPT|' + fold(deptName) + '|' + (email ?? phone ?? '');
        if (!seen.has(k)) {
          seen.add(k);
          results.push({
            kind: 'DEPARTMENT',
            name: deptName,
            role: deptName,
            ...(email ? { email, domainMatched } : {}),
            ...(phone ? { phone } : {}),
            source: src.href,
            checkedAt: now,
          });
        }
      }
    }
  }
  return results.slice(0, 12);
}
