import {
  currentPurchasingHead,
  type MailboxCheck,
  type TeamContact,
  type ProcurementClue,
  type SupplyCandidate,
  type SupplyTrace,
} from '@firefly/shared';
import { sharedMailbox } from '@firefly/domain';
import { domainKey } from '../db/customer-intake.js';
import { candidatePurchases } from './supplier-opportunity.js';

const key = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const day = 86400000;
type Link = NonNullable<SupplyCandidate['buyerLink']>;
const fresh = (date: string, now: number, days: number) => Date.parse(date) <= now && Date.parse(date) >= now - days * day;

// Only combine independent observations of the same corporate buyer. A supplier that won
// a contract never inherits the customer's open tender, personnel or delivery receipts.
export function linkBuyer(c: SupplyCandidate, country: string, now = Date.now(), confirmedAddress?: string): Link | undefined {
  if (c.priority === 'HOLD' || c.review?.fit === 'HOLD' || !c.identityChecked || !c.website || (c.country && c.country !== country)) return;
  const host = domainKey(c.website);
  if (!host) return;
  const today = new Date(now).toISOString().slice(0, 10);
  const rows = candidatePurchases(c, today).filter(
    (r) => r.country === country && r.origin !== 'DOCUMENT' && fresh(r.lastObserved ?? c.purchases?.checkedAt ?? '', now, 7),
  );
  const months = new Set(rows.filter((r) => r.period === 'MONTH').map((r) => r.date)).size;
  const years = new Set(rows.filter((r) => r.period === 'YEAR').map((r) => r.date)).size;
  const sources = (c.sourcing?.signals ?? []).filter(
    (s) =>
      fresh(s.checkedAt, now, 2) &&
      (!s.published || s.published <= today) &&
      ((s.origin === 'WEBSITE' && domainKey(s.url) === host) ||
        (s.origin === 'NOTICE' && s.buyerWebsite && domainKey(s.buyerWebsite) === host)),
  );
  const rfq = sources.find((s) => s.kind === 'RFQ' && s.scope === 'PRODUCT' && s.deadline && s.deadline > today);
  const purchase = rows.find((r) => !r.period && r.scope === 'PRODUCT' && r.kind !== 'AWARD' && fresh(r.date, now, 1096));
  const request = sources.find((s) => s.scope === 'PRODUCT' && ['IMPORT', 'OUTSOURCE'].includes(s.kind));
  const portal = sources.find((s) => s.kind === 'SUPPLIER_ENTRY');
  const record = rows.find((r) => r.period);
  const inquiry = c.review?.fit === 'REPLIED' && c.replyConfirmed;
  const evidence: Link['evidence'] = inquiry
    ? 'INQUIRY'
    : rfq
      ? 'RFQ'
      : purchase
        ? 'TRADE'
        : request
          ? 'SOURCING'
          : record
            ? 'IMPORT_LIST'
            : portal
              ? 'ENTRY'
              : 'NONE';
  const evidenceUrl = inquiry ? undefined : (rfq?.url ?? purchase?.url ?? request?.url ?? record?.url ?? portal?.url);
  const people: Link['people'] = [];
  for (const a of c.assurance ?? []) {
    if (!['LISTED', 'CORROBORATED'].includes(a.job) || !fresh(a.checkedAt, now, 30)) continue;
    const findings = c.findings.filter(
      (f) =>
        f.countryCode === country &&
        currentPurchasingHead(f, today) &&
        fresh(f.checkedAt, now, 30) &&
        f.name &&
        key(f.name) === key(a.name) &&
        f.role &&
        key(f.role) === key(a.role) &&
        domainKey(f.sourceUrl) === host &&
        domainKey(f.anchorUrl) === host &&
        a.urls.includes(f.sourceUrl),
    );
    const personal = findings.find(
      (f) =>
        f.kind === 'PERSON_EMAIL' &&
        f.email &&
        f.email.toLowerCase() === a.email?.toLowerCase() &&
        f.mx === 'FOUND' &&
        f.email.split('@')[1] === host &&
        !sharedMailbox(f.email),
    );
    const f = personal ?? findings[0];
    if (!f || people.some((p) => key(p.name) === key(a.name))) continue;
    const email = personal?.email?.toLowerCase();
    const ambiguous =
      email && c.findings.some((o) => o.email?.toLowerCase() === email && (!o.name || key(o.name) !== key(a.name) || o.purpose));
    const check = a.verification && fresh(a.verification.checkedAt, now, 30) ? a.verification.status : undefined;
    const mail = !email
      ? 'NO_ADDRESS'
      : ambiguous || a.mail === 'BOUNCED' || check === 'INVALID' || check === 'RISKY'
        ? 'RISK'
        : a.mail === 'REPLIED' && c.replyConfirmed && email === confirmedAddress
          ? 'REPLIED'
          : check === 'VALID'
            ? 'CHECKED'
            : 'DOMAIN';
    people.push({
      name: a.name,
      role: a.role,
      checkedAt: a.checkedAt,
      job: a.job === 'CORROBORATED' ? 'CORROBORATED' : 'LISTED',
      sourceUrl: f.sourceUrl,
      email: mail === 'RISK' ? undefined : email,
      mail,
    });
  }
  const team: NonNullable<Link['team']> = [];
  for (const f of c.findings) {
    const email = f.email?.toLowerCase();
    if (
      f.kind !== 'PERSON_EMAIL' ||
      !email ||
      f.mx !== 'FOUND' ||
      !f.name ||
      !f.role ||
      f.purpose ||
      f.authority !== 'PROCUREMENT_ROLE' ||
      f.tenure !== 'CURRENT_DIRECTORY' ||
      !fresh(f.checkedAt, now, 30) ||
      f.countryCode !== country ||
      sharedMailbox(email) ||
      email.split('@')[1] !== host ||
      domainKey(f.sourceUrl) !== host ||
      domainKey(f.anchorUrl) !== host ||
      team.some((r) => r.email === email) ||
      people.some((p) => p.email === email) ||
      c.findings.some((o) => o.email?.toLowerCase() === email && (o.name !== f.name || o.purpose || o.role !== f.role))
    )
      continue;
    const member = { name: f.name, role: f.role, email, sourceUrl: f.sourceUrl };
    const verification = c.teamChecks?.find((m) => sameContact(m, member) && fresh(m.verification.checkedAt, now, 30))?.verification;
    team.push({ ...member, ...(verification ? { verification } : {}) });
  }
  const reached = people.some((p) => p.mail === 'REPLIED');
  const current = evidence === 'INQUIRY' || evidence === 'RFQ';
  const contactable = current && reached && c.review?.demand === 'CURRENT' && ['POTENTIAL', 'REPLIED'].includes(c.review.fit);
  const note = contactable
    ? '已有同一采购负责人的可信来信，仍需核对项目权限与联络授权'
    : !current
      ? '待确认该产品当前采购需求'
      : !people.length
        ? '待核实本企业的采购负责人'
        : !people.some((p) => p.email)
          ? '待核实负责人工作邮箱'
          : !reached
            ? '尚未匹配该采购负责人近期有效来信'
            : '待核对目标市场、客户类型和产品适配';
  return { evidence, evidenceUrl, months, years, people, ...(team.length ? { team } : {}), contactable, note };
}

function sameContact(a: TeamContact, b: TeamContact) {
  return a.email === b.email && a.name === b.name && a.role === b.role && a.sourceUrl === b.sourceUrl;
}

// Recompute membership from the directory. A changed individual, role or listing
// must never inherit an earlier verification, including during an approved run.
export function bindTeamChecks(traces: SupplyTrace[], previous: SupplyTrace[], checks: Map<string, MailboxCheck>, now = Date.now()) {
  for (const t of traces) {
    const prior = previous.find(
      (s) => !s.stale && s.reportId === t.reportId && s.country === t.country && s.product === t.product && s.basis === t.basis,
    );
    for (const c of t.candidates) {
      delete c.teamChecks;
      if (t.stale || !c.identityChecked) continue;
      const old = prior?.candidates.find(
        (o) =>
          o.website === c.website && o.companyId === c.companyId && o.company === c.company && o.identityChecked && o.priority !== 'HOLD',
      );
      if (!old) continue;
      for (const member of c.researchStaff ?? []) {
        const address = member.email;
        const original = old.researchStaff?.find(
          (r) =>
            r.email === address &&
            r.source === member.source &&
            r.method === member.method &&
            r.role === member.role &&
            r.name === member.name &&
            r.mx === 'FOUND',
        );
        delete member.verification;
        if (!address || !original || !fresh(original.checkedAt, now, 7) || !fresh(member.checkedAt, now, 7) || member.mx !== 'FOUND')
          continue;
        const verification = checks.get(address) ?? original.verification;
        if (verification && fresh(verification.checkedAt, now, 30)) member.verification = verification;
      }
      const previousMembers = linkBuyer(old, t.country, now)?.team ?? [];
      const team = linkBuyer(c, t.country, now)?.team ?? [];
      for (const m of team) {
        const original = previousMembers.find((o) => sameContact(m, o));
        if (!original) continue;
        const verification = checks.get(m.email) ?? original.verification;
        if (verification && fresh(verification.checkedAt, now, 30)) (c.teamChecks ??= []).push({ ...m, verification });
      }
    }
  }
}
export function connectNoticePeople(live: ProcurementClue[], history: SupplyTrace[], now = Date.now()) {
  for (const n of live) {
    if (
      n.stage !== 'deadline' ||
      n.bidScope === 'DOMESTIC' ||
      !n.noticeId ||
      !['TED', 'UK', 'WORLD_BANK', 'COMPRAS_BR', 'PNCP'].includes(n.provider ?? '') ||
      !/^https:\/\//.test(n.url) ||
      !(n.deadline > new Date(now).toISOString().slice(0, 10)) ||
      n.pendingReview ||
      n.reviewReasons?.length ||
      !n.buyerWebsite ||
      !n.buyer ||
      !fresh(n.checked, now, 3)
    )
      continue;
    const matches = history
      .filter(
        (t) => !t.stale && t.country === n.country && t.product === n.product && t.reportId === n.reportId && fresh(t.checkedAt, now, 7),
      )
      .flatMap((t) => t.candidates.filter((c) => key(c.company) === key(n.buyer)));
    const c = matches[0];
    if (matches.length !== 1 || !c || !c.website || domainKey(c.website) !== domainKey(n.buyerWebsite)) continue;
    const link = linkBuyer(c, n.country, now);
    if (!link) continue;
    n.websiteChecked = true;
    const rows = (n.details ??= []);
    for (const f of c.findings) {
      if (
        !currentPurchasingHead(f, new Date(now).toISOString().slice(0, 10)) ||
        f.countryCode !== n.country ||
        domainKey(f.anchorUrl) !== domainKey(c.website) ||
        !link.people.some(
          (person) =>
            person.name === f.name &&
            person.role === f.role &&
            person.sourceUrl === f.sourceUrl &&
            (f.kind === 'PERSON' || (person.email && person.email === f.email?.toLowerCase())),
        )
      )
        continue;
      if (!rows.some((o) => o.sourceUrl === f.sourceUrl && o.name === f.name && o.email === f.email && o.role === f.role))
        rows.push({ ...f });
    }
  }
}
