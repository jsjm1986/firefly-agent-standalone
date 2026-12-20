import { analyzeTenderScopeAndConditions, supplierSelectionTerms } from '@firefly/domain';
import type { SupplyTrace, ProcurementClue } from '@firefly/shared';
import { z } from 'zod';
import { currentPurchasingHead, readProcurementFindings, type Principal, type PurchaseRecord } from '@firefly/shared';
import type { LeadCompany, Repository } from '../db/types.js';
import { digest, norm, publicLink } from './buyer-timeline.js';
import { comparableCycle } from './purchase-history.js';
import { tradeConflicts } from './procurement-audit.js';
import { domainKey } from '../db/customer-intake.js';

export const trailKind = 'PURCHASE_RESEARCH';
const text = z.string().trim().min(2).max(350);
const link = z
  .string()
  .max(2048)
  .refine((u) => !!publicLink(u));
const common = {
  country: z.string().regex(/^[A-Z]{2}$/),
  product: text,
  buyer: text,
  url: link,
  date: z.iso.date(),
  ref: text,
  detail: text,
};
export const trailSchema = z
  .object({
    ...common,
    kind: z.enum(['NOTICE', 'AWARD', 'CONTRACT', 'SHIPMENT', 'PREVIEW', 'DIRECTORY', 'ENTRY', 'CONDITION', 'PROJECT_ROLE', 'BID']),
    supplier: text.optional(),
    project: text.optional(),
    contractEnd: z.iso.date().optional(),
    gate: z.enum(['PRIOR_CONSENT', 'EXCLUSIVE', 'QUALIFICATION', 'REPRESENTATIVE', 'ALTERNATIVES', 'NO_BUY', 'TECHNICAL']).optional(),
    buyerId: z.string().optional(),
    supplierId: z.string().optional(),
    hsCode: z.string().optional(),
    deadline: z.iso.date().optional(),
    domestic: z.boolean().optional(),
    seriesConfirmed: z.boolean().default(false),
    department: text.optional(),
    verifiedHost: z.string().optional(),
    contactName: text.optional(),
    contactRole: text.optional(),
    contactTier: z.enum(['SIGNER', 'EXECUTIVE', 'PROCUREMENT', 'TECHNICAL', 'DEPARTMENT']).optional(),
    contactEmail: z.string().trim().max(200).optional(),
    contactPhone: z.string().trim().max(120).optional(),
    mxStatus: z.enum(['FOUND', 'MISSING', 'UNKNOWN']).optional(),
    channelScope: z
      .enum(['NAMED_EMAIL', 'DEPARTMENT_EMAIL', 'CORPORATE_EMAIL', 'WEBMAIL_PUBLIC', 'PHONE', 'PORTAL', 'PROJECT_RESTRICTED'])
      .optional(),
    volumeSummary: text.optional(),
    bundledPackage: z.boolean().optional(),
    researchOnly: z.boolean().optional(),
    capabilityNote: text.optional(),
  })
  .refine((r) => r.kind !== 'NOTICE' || (!!r.deadline && r.deadline >= r.date))
  .refine((r) => !r.contractEnd || (r.kind === 'CONTRACT' && r.contractEnd >= r.date))
  .refine((r) => (r.kind === 'CONDITION') === !!r.gate)
  .refine((r) => !r.supplier || ['CONTRACT', 'SHIPMENT', 'AWARD'].includes(r.kind))
  .refine((r) => !r.buyerId || r.buyerId !== r.supplierId)
  .refine((r) => !r.supplier || norm(r.buyer) !== norm(r.supplier));
export type Trail = z.output<typeof trailSchema>;
export function leadTrails(leads: LeadCompany[], product: string, now: string): Trail[] {
  const records: Trail[] = [];
  for (const l of leads) {
    if (l.status === 'REJECTED' || !l.domain) continue;
    const host = domainKey(l.domain);
    const verified = l.evidence.filter((e) => !!e.verifiedAt && !!publicLink(e.sourceUrl) && e.verifiedAt.slice(0, 10) <= now);
    const local = (url: string) => !!host && !!publicLink(url) && domainKey(new URL(url).hostname) === host;
    if (!verified.some((e) => e.evidenceType === 'ENTITY_IDENTITY' && local(e.sourceUrl))) continue;
    for (const f of readProcurementFindings(l.profile['procurementResearch'])) {
      const date = f.checkedAt.slice(0, 10);
      if (
        f.countryCode !== l.countryCode ||
        date > now ||
        !local(f.anchorUrl) ||
        !local(f.sourceUrl) ||
        !verified.some((e) => e.sourceUrl === f.anchorUrl)
      )
        continue;
      const head = currentPurchasingHead(f, now),
        dept = f.kind === 'ROLE_EMAIL' && f.mx === 'FOUND' && !f.purpose && !!f.email && domainKey(f.email.split('@')[1]) === host;
      if (!head && !dept && (f.kind !== 'PORTAL' || f.purpose)) continue;
      const parsed = trailSchema.safeParse({
        country: l.countryCode,
        buyer: l.legalName,
        product,
        kind: head ? 'DIRECTORY' : 'ENTRY',
        url: f.sourceUrl,
        date,
        verifiedHost: host,
        ref: digest(f.kind, f.sourceUrl, f.name, f.role),
        detail: head ? '官网采购负责人目录，授权需另核' : dept ? '官网职能邮箱，域名有邮件路由，地址待核' : '供应商准入入口，核对开放品类',
        department: head ? [f.name, f.role].join(' · ') : dept ? '部门转接，需核对收件人' : undefined,
      });
      if (parsed.success) records.push(parsed.data);
    }
  }
  return records;
}

// Internal observations only. Never creates a CRM customer, a market selection or an outbound task.
export async function saveTrails(repo: Repository, p: Principal, companyId: string, reportId: string, observations: unknown[]) {
  const rows = new Map<string, Trail>();
  for (const raw of observations) {
    const t = trailSchema.safeParse(raw);
    if (!t.success || t.data.date > new Date().toISOString().slice(0, 10)) continue;
    const v = t.data,
      k = digest(reportId, v.country, norm(v.product), norm(v.buyer), v.kind, v.ref);
    rows.set(k, v);
  }
  for (const [k, v] of rows) await repo.updateWorkspaceRecord(p, companyId, trailKind, k, { reportId, observation: v });
  return rows.size;
}
// Rebuild project-specific leads from this watch. A supplied award copy remains research-only.
export function supplyTrails(t: SupplyTrace, notices: ProcurementClue[], today: string) {
  const rows: Trail[] = [];
  const checked = t.checkedAt.slice(0, 10);
  if (t.stale || checked > today || checked < shift(today, -7)) return rows;
  const push = (v: unknown) => {
    const parsed = trailSchema.safeParse(v);
    if (parsed.success) rows.push(parsed.data);
  };
  for (const c of t.candidates) {
    if (!c.companyId || c.country !== t.country || c.priority === 'HOLD' || c.review?.fit === 'HOLD' || c.opportunity?.stage === 'HOLD')
      continue;
    for (const e of c.evidence ?? []) {
      if (
        !['PUBLIC', 'DOCUMENT'].includes(e.origin) ||
        e.role !== 'WINNER' ||
        e.companyId !== c.companyId ||
        norm(e.company) !== norm(c.company) ||
        (e.path !== 'BUYER' && e.path !== 'PROJECT') ||
        norm(e.buyer) !== norm(t.buyer) ||
        e.date > today ||
        e.date < shift(today, -730)
      )
        continue;
      push({
        kind: 'AWARD',
        country: t.country,
        product: t.product,
        ref: e.noticeId,
        date: e.date,
        buyer: e.buyer,
        supplier: c.company,
        supplierId: c.companyId,
        url: e.url,
        detail: e.title.slice(0, 340),
        researchOnly: e.origin !== 'PUBLIC' || e.match !== 'PRODUCT',
      });
    }
  }
  if (!rows.length) return rows;
  for (const n of notices) {
    if (
      n.reportId !== t.reportId ||
      n.country !== t.country ||
      norm(n.product) !== norm(t.product) ||
      norm(n.buyer) !== norm(t.buyer) ||
      !n.noticeId ||
      !t.demands.some((d) => d.noticeId === n.noticeId && d.deadline === n.deadline && d.url === n.url) ||
      !(n.stage === 'deadline' || n.pendingReview) ||
      n.stage === 'closed' ||
      n.checked > today ||
      n.checked < shift(today, -2) ||
      n.deadline <= today
    )
      continue;
    const source = [n.title, n.excerpt].join(' ').slice(0, 3000);
    const tender = analyzeTenderScopeAndConditions(source);
    const base = { country: t.country, product: t.product, buyer: t.buyer, date: n.checked, url: n.url, researchOnly: !!n.pendingReview };
    push({
      ...base,
      ref: n.noticeId,
      kind: 'NOTICE',
      deadline: n.deadline,
      detail: n.title.slice(0, 340),
      domestic: n.bidScope === 'DOMESTIC',
      bundledPackage: tender.bundledPackage,
    });
    const terms = supplierSelectionTerms(source);
    if (terms.reference)
      push({
        ...base,
        ref: n.noticeId + '-reference',
        kind: 'CONDITION',
        project: n.noticeId,
        gate: 'TECHNICAL',
        detail: '查最终用户证明的品项范围、签发日期与答疑结论',
      });
    for (const hit of tender.conditions)
      push({ ...base, ref: n.noticeId + '-' + hit.gate, kind: 'CONDITION', project: n.noticeId, gate: hit.gate, detail: hit.excerpt });
  }
  return rows;
}

export function observationsForTrade(product: string, rows: PurchaseRecord[]) {
  const conflicts = tradeConflicts(rows);
  return rows.flatMap((r) => {
    if (
      r.period ||
      r.origin === 'DOCUMENT' ||
      r.laterDisclosure ||
      r.contractBasis ||
      conflicts.has(r) ||
      !r.supplier ||
      !r.buyer ||
      !r.ref ||
      !publicLink(r.url)
    )
      return [];
    const parsed = trailSchema.safeParse({
      country: r.country,
      product,
      buyer: r.buyer,
      supplier: r.supplier,
      buyerId: r.buyerId,
      supplierId: r.supplierId,
      hsCode: r.hsCode,
      contractEnd: r.contractEnd,
      ref: r.ref,
      url: r.url,
      date: r.date,
      kind: r.kind,
      detail: r.product.slice(0, 350),
      seriesConfirmed: r.scope === 'PRODUCT' && norm(r.product) === norm(product),
    });
    return parsed.success ? [parsed.data] : [];
  });
}
const shift = (day: string, n: number) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
export function purchaseAgenda(records: Trail[], today: string) {
  const grouped = new Map<string, { name: string; country: string; product: string; rows: Trail[]; out: Trail[] }>();
  for (const r of records) {
    if (r.date > today) continue;
    for (const name of [r.buyer, r.supplier]) {
      if (!name) continue;
      const key = digest(r.country, norm(r.product), norm(name));
      const a = grouped.get(key) ?? { country: r.country, name, product: r.product, rows: [] as Trail[], out: [] as Trail[] };
      if (name === r.buyer) a.rows.push(r);
      else a.out.push(r);
      grouped.set(key, a);
    }
  }
  return [...grouped.values()].map((a) => {
    const sort = (x: Trail, y: Trail) => y.date.localeCompare(x.date) || x.ref.localeCompare(y.ref);
    a.rows.sort(sort);
    a.out.sort(sort);
    const evidence = [...a.rows, ...a.out].sort(sort);
    const open = (r: Trail) => r.date <= today && r.kind === 'NOTICE' && r.deadline! > today && r.date >= shift(today, -2);
    const byDeadline = (x: Trail, y: Trail) => x.deadline!.localeCompare(y.deadline!);
    const direct = a.rows.filter(open).sort(byDeadline)[0];
    const relatedNotices = records
      .filter(
        (r) =>
          open(r) &&
          r.country === a.country &&
          norm(r.product) === norm(a.product) &&
          a.out.some(
            (o) =>
              o.date >= shift(today, -730) &&
              o.date < r.date &&
              norm(o.buyer) === norm(r.buyer) &&
              (!o.buyerId || !r.buyerId || o.buyerId === r.buyerId) &&
              norm(o.ref) !== norm(r.ref),
          ),
      )
      .sort(byDeadline);
    const related = relatedNotices[0];
    // 同国同品类的在期公开招标（未核实本期是否参标，严格与同业主 related 分开存放，绝不虚报为已参标）
    const marketNotices = records.filter((r) => open(r) && r.country === a.country && norm(r.product) === norm(a.product)).sort(byDeadline);
    const trade = a.rows.filter((r) => r.kind === 'CONTRACT' || r.kind === 'SHIPMENT');
    const exact: PurchaseRecord[] = trade
      .filter((t) => t.seriesConfirmed && t.supplier)
      .map((t) => ({ ...t, kind: t.kind as 'CONTRACT' | 'SHIPMENT', supplier: t.supplier!, scope: 'PRODUCT', origin: 'PUBLIC' }));
    const conflicts = tradeConflicts(exact);
    const cycle = comparableCycle(
      exact.filter((t) => !conflicts.has(t)),
      Date.parse(today),
    );
    const current = exact
      .filter((t) => !conflicts.has(t) && t.kind === 'CONTRACT' && t.contractEnd && t.contractEnd >= today)
      .sort((a, b) => a.contractEnd!.localeCompare(b.contractEnd!))[0];
    const end = current?.contractEnd;
    const listing = a.rows.find((t) => t.kind === 'PREVIEW');
    const award = a.rows.find((t) => t.kind === 'AWARD');
    const head = a.rows.find((t) => t.kind === 'DIRECTORY' && t.date >= shift(today, -30));
    const desk = a.rows.find((t) => t.kind === 'ENTRY' && t.date >= shift(today, -7));
    const window = [direct, related].filter((r): r is Trail => !!r).sort(byDeadline)[0];
    const via = window && window === related;
    const upstreamTerms = records.filter(
      (t) =>
        t.kind === 'CONDITION' &&
        t.date <= today &&
        t.project &&
        t.country === a.country &&
        norm(t.product) === norm(a.product) &&
        a.out.some(
          (o) =>
            norm(o.ref) === norm(t.project!) && norm(o.buyer) === norm(t.buyer) && (!t.buyerId || !o.buyerId || t.buyerId === o.buyerId),
        ),
    );
    // 另一个项目中的历史条款不推断为本次准入条件，关联公告仅作为调查依据。
    const windowTerms = records.filter(
      (t) =>
        t.kind === 'CONDITION' &&
        t.project &&
        t.date <= today &&
        t.country === a.country &&
        norm(t.product) === norm(a.product) &&
        relatedNotices.some(
          (n) =>
            norm(n.ref) === norm(t.project!) && norm(n.buyer) === norm(t.buyer) && (!n.buyerId || !t.buyerId || n.buyerId === t.buyerId),
        ),
    );
    const terms = [...a.rows.filter((t) => t.kind === 'CONDITION'), ...upstreamTerms].sort(sort);
    const roles = a.rows.filter((t) => t.kind === 'PROJECT_ROLE').sort(sort);
    const role =
      direct && !via
        ? '在期采购公告'
        : related
          ? '同一业主再次招标，历史供货方参与待查'
          : cycle
            ? '同系列采购复核'
            : trade.length
              ? '历史买方'
              : listing
                ? '进口摘要待核'
                : award
                  ? '历史授标方'
                  : a.out.length
                    ? '历史供货方'
                    : '采购或准入线索';
    const deadline = window?.deadline;
    const first = window ?? trade[0] ?? listing ?? award ?? a.out[0] ?? evidence[0]!;
    const lead = [
      deadline && window ? shift(deadline, -7) : undefined,
      window ? shift(window.date, 2) : undefined,
      cycle?.reviewAt,
      end ? shift(end, -45) : undefined,
    ]
      .filter((x): x is string => !!x)
      .sort()[0];
    const stale = a.rows.some((r) => r.kind === 'NOTICE' && r.deadline! > today && !open(r));
    const planned = stale && !window ? today : (lead ?? shift(first.date, listing ? 14 : 30));
    const at = planned < today ? today : planned;
    const next =
      direct && !via
        ? direct.domestic
          ? '确认本地投标方、境外供货条件与分包权限。'
          : '核对投标资格、采购原文与提交时区。'
        : related
          ? '核实是否参与本期项目、是否外采、供应商是否已锁定。'
          : cycle
            ? '提前核对采购计划、在供合同和替换条件。'
            : listing
              ? '核实原始单号、实际收货人、制造商及当前采购计划。'
              : a.out.length && !trade.length
                ? '追查该供货商的进口、分包或询价，确认谁向上游下单。'
                : '核实最新需求、准入要求和品类采购授权。';
    return {
      ...a,
      head,
      desk,
      role,
      cycle,
      deadline,
      direct,
      related,
      relatedNotices,
      marketNotices,
      at,
      terms,
      windowTerms,
      roles,
      end,
      tradeDates: new Set(exact.filter((t) => !conflicts.has(t)).map((t) => t.date)).size,
      evidence: [...evidence, ...upstreamTerms, ...windowTerms, ...relatedNotices],
      rank: window ? 3 : cycle || end ? 4 : listing || trade.length ? 5 : 7,
      why:
        (stale && !window ? '公告需重新核对' : role) +
        ' · ' +
        first.detail +
        (cycle ? ' · ' + cycle.why : '') +
        (end ? ' · 合同到期 ' + end : '') +
        (deadline ? ' · ' + deadline + ' 截止' : ''),
      next:
        (stale && !window ? '重新读取原公告、截止日期和变更。' : next) +
        (head ? '核实目录人员在本项目的审批权。' : '查官网采购目录与项目授权原文。'),
    };
  });
}
