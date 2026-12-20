import { candidateConditions, purchaseCheck, type DatedCandidate } from './purchase-check.js';
import { z } from 'zod';
import {
  AppError,
  currentPurchasingHead,
  type AccountReview,
  type Development,
  type BuyerEvent,
  type BuyerFile,
  type BuyerOpportunityFunnel,
  type PurchaseCheck,
  type BuyerFilePage,
  type BuyerMemory,
  type BuyerReviewRequest,
  type Principal,
  type ProcurementWatch,
  type SupplyCandidate,
} from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { domainKey } from '../db/customer-intake.js';
import { businessDate, businessZone, listTradeOrders } from '../routes/trade-orders.js';
import { customerDevelopment } from './customer-development.js';
import { exampleCustomer } from './relationship-care.js';
import { purchaseAgenda, trailKind, trailSchema, observationsForTrade, supplyTrails } from './purchase-trails.js';
import { candidatePurchases } from './supplier-opportunity.js';
import { orderCycles } from './purchase-history.js';
import { responseStrategy } from './response-strategy.js';
import { buyerTimeline, digest, identity, mergeEvents, norm, publicLink } from './buyer-timeline.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const buyerFileQuery = z.object({
  id: hash.optional(),
  query: z.string().trim().max(200).optional(),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  dueOnly: z.boolean().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(20).optional(),
});
export const buyerReviewSchema = z.object({
  id: hash,
  basis: hash,
  revision: z.number().int().nonnegative(),
  action: z.enum(['DEFER', 'REVIEWED']),
  reviewAt: z.iso.date().optional(),
  note: z.string().trim().min(1).max(500).optional(),
});
const kind = 'BUYER_FILE_REVIEW';
const day = 86400000;
const later = (s: string, days = 30) => new Date(Date.parse(s.slice(0, 10)) + days * day).toISOString().slice(0, 10);
const unique = (s: string[]) => [...new Set(s.filter(Boolean))].sort();
type Review = { revision: number; action: BuyerReviewRequest['action']; basis: string; reviewAt: string; events: BuyerEvent[] };
type Option = { rank: number; deadline?: string; why: string; next: string; value: string; date?: string };
type Group = BuyerMemory & {
  account?: AccountReview;
  checks: PurchaseCheck[];
  research: Map<string, DatedCandidate[]>;
  domains: Set<string>;
  pausedProducts: Map<string, string>;
  products: string[];
  contacts: string[];
  sources: string[];
  suppliers: string[];
  options: Option[];
  missing: string[];
  blocks: string[];
  signals: string[];
  live: boolean;
  restricted: boolean;
};
function candidate(g: Group, c: SupplyCandidate, product: string, today: string) {
  const o = c.opportunity;
  if (c.priority === 'HOLD' || o?.stage === 'HOLD' || c.review?.fit === 'HOLD') {
    g.blocks.push(product + ' · ' + (o?.why || c.reason || '企业身份或联系状态待核实'));
    g.restricted = true;
    return;
  }
  g.live = true;
  g.missing.push(...(c.review?.missing ?? []));
  const pages = c.supplierPages ?? [];
  const heads = c.findings.filter((f) => currentPurchasingHead(f, today));
  for (const f of heads) {
    g.contacts.push([f.name, f.role, '公开目录，采购权限待核'].join(' · '));
    const url = publicLink(f.sourceUrl);
    if (url) {
      const text = '核对官网采购岗位目录';
      const ref = digest(heads.map((h) => [h.name, h.role].join('|')).sort());
      const original = g.events.find(
        (e) => e.kind === 'CONTACT' && e.product === product && e.id === digest('CONTACT', product, e.text, undefined, ref),
      );
      g.events.push({
        kind: 'CONTACT',
        id: digest('CONTACT', product, text, url, digest(f.name, f.role)),
        url,
        product,
        at: original?.at ?? f.checkedAt,
        text,
      });
    }
  }
  for (const a of c.assurance ?? []) {
    if (a.job === 'CONFLICT' || a.mail === 'BOUNCED' || a.verification?.status === 'INVALID') continue;
    if (!heads.some((f) => f.name === a.name && f.role === a.role)) continue;
    g.contacts.push(
      a.name +
        ' · ' +
        (a.mail === 'REPLIED'
          ? '有往来，核实职责'
          : a.verification?.status === 'VALID'
            ? '邮箱服务核验通过，仍需确认本人'
            : a.mail === 'DOMAIN'
              ? '仅域名可收信'
              : '邮箱待核'),
    );
  }
  if (pages.length) g.contacts.push('供应商准入入口，仅用于资质核对');
  if (!heads.length && !g.missing.some((m) => m.includes('采购负责人'))) g.missing.push('在职采购负责人及决策权限');
  if (
    !c.assurance?.some(
      (a) => heads.some((f) => f.name === a.name && f.role === a.role) && (a.mail === 'REPLIED' || a.verification?.status === 'VALID'),
    )
  )
    g.missing.push('可用的本人联系方式');
  g.suppliers.push(...(o?.suppliers ?? []));
  const entry = c.commercialEntry;
  if (entry) {
    g.missing.push(...entry.blockers);
    g.signals.push(
      digest(
        product,
        entry.kind,
        entry.projects,
        entry.reviewAt,
        entry.deadline,
        entry.windows?.map((v) => [v.noticeId, v.deadline]),
        entry.basis,
        entry.blockers,
      ),
    );
  }
  const direct = o?.stage === 'OPEN',
    cycle = o?.stage === 'RENEWAL',
    backup = o?.stage === 'ALTERNATE';
  const rank = direct ? 2 : cycle ? 3 : pages.length ? 4 : heads.length ? 5 : backup ? 6 : 7;
  if (c.sourcingReview?.sellerReady === false || c.sourcingReview?.route === 'PAUSE') {
    const gap = c.sourcingReview.route === 'PAUSE' ? c.sourcingReview.reason : '我方缺少针对该选品的产品或用途依据';
    g.missing.push(product + ' · ' + gap);
    g.options.push({
      rank: 8,
      deadline: entry?.deadline,
      date: entry?.reviewAt ?? (rank < 4 || rank === 6 ? (o?.reviewAt ?? today) : rank <= 6 ? today : undefined),
      why: gap,
      next: entry?.blockers[0] || '仅作内部研究。先核对企业选品、供货依据和准入限制，不安排开发。',
      value: product + ' · 研究样本' + (entry ? ' · ' + entry.title + '。' + entry.investigate + ' ' + entry.trigger : ''),
    });
    g.signals.push(digest(product, 'RESEARCH', gap));
    return;
  }
  const value = direct
    ? '对照采购原文逐项整理可满足的规格、交付条件和差距。'
    : pages.length
      ? '先比对准入清单和我方已有资质，列出缺少的认证及证明文件。'
      : cycle || backup
        ? '准备交期、履约记录和替补供应方案，核实是否接受第二供应商。'
        : heads.length
          ? '核实该岗位负责的品类、采购流程和供应商登记渠道。'
          : '先确认对方是采购方、项目参与方还是转售渠道。';
  g.options.push({
    rank,
    deadline: entry?.deadline,
    why: o?.why || entry?.basis || c.reason,
    next: pages.length && rank === 4 ? '查看准入原文，核对资格和适用产品。' + (o?.next ?? '') : o?.next || c.next,
    value: product + ' · ' + (entry ? [entry.title, entry.investigate, entry.trigger, entry.stop].join(' ') : value),
    date: entry?.reviewAt ?? (rank < 4 || rank === 6 ? o?.reviewAt : undefined),
  });
  g.signals.push(
    digest(
      product,
      o?.stage,
      o?.reviewAt,
      o?.refs.slice().sort(),
      c.review?.demand,
      c.replyConfirmed,
      (c.assurance ?? []).map((a) => digest(a.name, a.job, a.mail, a.verification?.status)).sort(),
    ),
  );
}

// Translate status codes only at the presentation boundary. The stored event key stays stable.
function describeEvent(e: BuyerEvent) {
  if (e.kind !== 'CONTACT' || !e.text.startsWith('岗位与邮箱核验状态')) return e;
  const labels: Record<string, string> = {
    LISTED: '目录列名',
    CORROBORATED: '任职交叉印证',
    CONFLICT: '任职信息冲突',
    UNVERIFIED: '任职待核',
    UNKNOWN: '待核',
    DOMAIN: '仅域名可收信',
    REPLIED: '有往来',
    BOUNCED: '曾退信',
    VALID: '邮箱服务核验通过',
    INVALID: '邮箱无效',
    RISKY: '邮箱有风险',
  };
  return { ...e, text: e.text.replace(/[A-Z]+/g, (code) => labels[code] ?? code) };
}
function project(g: Group, id: string, today: string, review?: Review): BuyerFile {
  const a = g.account;
  const activeProduct = g.products.some((product) => !g.pausedProducts.has(norm(product)));
  const held = g.restricted || (!g.live && g.blocks.length > 0) || (!activeProduct && g.pausedProducts.size > 0);
  const paused = [...g.pausedProducts.values()];
  g.blocks.push(...paused);
  g.missing.push(...paused);
  const best = g.options.sort(
    (a, b) =>
      a.rank - b.rank ||
      (a.deadline ?? '9999').localeCompare(b.deadline ?? '9999') ||
      (a.date ?? '').localeCompare(b.date ?? '') ||
      a.value.localeCompare(b.value),
  )[0];
  const checks = held ? [] : g.checks.filter((r) => !g.pausedProducts.has(norm(r.product)));
  const facts = mergeEvents(g.events, 60);
  const visible = (event: BuyerEvent) =>
    !['ACCESS', 'CONTACT'].includes(event.kind) || (!held && !g.pausedProducts.has(norm(event.product ?? '')));
  const basis = digest(
    id,
    unique(facts.map((e) => e.id)),
    unique(g.signals),
    checks.map(({ reviewAt: _, outreachStrategy: __, ...check }) => check),
    unique(g.blocks),
    unique(g.contacts),
    unique(g.products),
    a?.action,
    a?.last?.at,
    a?.due,
    a?.deal?.due,
    a?.deal?.confirmed,
    best?.rank,
    best?.why,
    best?.next,
  );
  const events = mergeEvents([...facts.map(describeEvent), ...(review?.events ?? [])], 90);
  const evidence = new Map<string, string>();
  for (const e of facts) if (e.url && visible(e)) evidence.set(e.url, e.text);
  let why = best?.why || '仅保留历史资料，近期状态待核对';
  let next = best?.next || '重新核对市场报告和原始资料';
  let value = best?.value || '核实是否仍有相同产品的采购计划。';
  let reviewAt: string | null = best?.date?.slice(0, 10) || (best && best.rank <= 6 ? today : later(g.firstSeen));
  // A dated renewal must not hide a nearer filing deadline or a fresh inquiry.
  const deadline = g.options.flatMap((o) => (o.deadline ? [o.deadline] : [])).sort()[0];
  const reminders = g.options.flatMap((o) => (o.date ? [o.date.slice(0, 10)] : [])).filter((date) => date > today);
  if (deadline) reminders.push(later(deadline, -1) > today ? later(deadline, -1) : later(today, 1));
  if (g.sources.includes('采购链研究') && best?.rank === 3 && deadline) reminders.push(later(today, 1));
  const suggestedReviewAt = [later(today), ...reminders].sort()[0]!;
  let status: BuyerFile['status'] = reviewAt <= today ? 'DUE' : 'WATCH';
  const incoming = a && (a.action === 'reply' || a.action === 'receipt' || a.last?.inbound);
  const freshReply = incoming && a.last && review && a.last.at > review.events[0]!.at;
  if (held) {
    status = 'HOLD';
    reviewAt = null;
    why = unique(g.blocks).join('。');
    next = '暂缓推进，先核对限制原因。';
    value = '';
  } else if (review && (review.basis === basis || (review.action === 'DEFER' && !freshReply))) {
    reviewAt = review.reviewAt;
    status = reviewAt <= today ? 'DUE' : review.action === 'DEFER' ? 'DEFERRED' : 'WATCH';
    if (status !== 'DUE') {
      why = (status === 'DEFERRED' ? '按安排推迟复核。' : '已记录复核。') + why;
      next = '到期后再核对。' + next;
    }
  }
  const lastSeen = [g.lastSeen, events[0]?.at ?? ''].sort().at(-1)!;
  return {
    id,
    basis,
    suggestedReviewAt: held ? undefined : suggestedReviewAt,
    revision: review?.revision ?? 0,
    name: g.name,
    country: g.country,
    registration: g.registration,
    customerId: a?.id,
    firstSeen: g.firstSeen,
    lastSeen,
    reviewAt,
    status,
    why,
    next,
    value,
    products: unique(g.products),
    sources: unique(g.sources),
    suppliers: unique(g.suppliers),
    contacts: held ? [] : unique(g.contacts),
    ...(checks.length
      ? { checks: checks.map((check) => ({ ...check, ...(status === 'DEFERRED' ? { next: '已推迟复核，到期后再核对。' } : {}) })) }
      : {}),
    missing: unique(g.missing).slice(0, 8),
    events: events.filter(visible),
    evidence: [...evidence].map(([url, title]) => ({ url, title })).slice(0, 12),
  };
}

export async function buyerFiles(
  repo: Repository,
  p: Principal,
  companyId: string,
  filters: z.output<typeof buyerFileQuery> = {},
  snapshot?: Development,
): Promise<BuyerFilePage> {
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  const [dev, reports, watches, customers, orders, conversations, reviews, feedback, trailRows] = await Promise.all([
    snapshot ?? customerDevelopment(repo, p, companyId),
    repo.listMarketAnalyses(p, companyId),
    repo.listWorkspaceRecords(p, companyId, 'PROCUREMENT_WATCH'),
    repo.listCustomers(p, companyId),
    listTradeOrders(repo, p, companyId, today),
    repo.listConversations(p, companyId),
    repo.listWorkspaceRecords(p, companyId, kind),
    repo.listWorkspaceRecords(p, companyId, 'BUYER_REVIEW'),
    repo.listWorkspaceRecords(p, companyId, trailKind),
  ]);
  const messages = await repo.listRecentConversationMessages(
    p,
    conversations.map((c) => c.id),
    12,
  );
  const reviewMap = new Map(reviews.map((r) => [r.recordKey, r.data as Review]));
  const valid = new Set(
    reports.filter((r) => r.status === 'COMPLETED' && ['live', 'public-procurement'].includes(r.modelMode)).map((r) => r.id),
  );
  const active = new Set<string>(),
    paused = new Set<string>();
  const groups = new Map<string, Group>();
  const byProduct = new Map<string, (typeof feedback)[number]>();
  const feedbackKey = (country: string, name: string, product: string) => JSON.stringify([country, norm(name), norm(product)]);
  for (const record of feedback) {
    const { countryCode, name, product } = record.data;
    if (typeof countryCode !== 'string' || typeof name !== 'string' || typeof product !== 'string') continue;
    const key = feedbackKey(countryCode, name, product);
    if (!byProduct.has(key) || byProduct.get(key)!.updatedAt < record.updatedAt) byProduct.set(key, record);
  }
  function pausedProduct(g: Group, product: string) {
    const r = byProduct.get(feedbackKey(g.country, g.name, product));
    if (!r) return false;
    const outcome = String(r.data['outcome']);
    if (g.pausedProducts.has(norm(product))) return true;
    const deferred = (r.data['state'] ?? r.data['status']) === 'DEFERRED';
    const label = (
      { NO_FIT: '不匹配', BAD_CONTACT: '联系方式有误', NOT_NOW: '暂缓', QUALIFIED: '已初筛', RFQ: '询价待核' } as Record<string, string>
    )[outcome];
    const until = String(r.data['revisitOn'] ?? '');
    const postponed = outcome === 'NOT_NOW' ? !z.iso.date().safeParse(until).success || until > today : deferred;
    if (label || deferred)
      g.events.push({ id: digest(r.id, r.updatedAt), at: r.updatedAt, kind: 'FEEDBACK', product, text: '内部评估 · ' + (label ?? '暂缓') });
    if (outcome === 'BAD_CONTACT') g.restricted = true;
    if (postponed || outcome === 'NO_FIT' || outcome === 'BAD_CONTACT') {
      g.pausedProducts.set(
        norm(product),
        product + ' · ' + (postponed ? '已暂缓' : label) + (postponed && until ? '，' + until + ' 再核对' : ''),
      );
      return true;
    }
    return false;
  }
  function get(country: string, name: string, reg: string | undefined, at: string, key = identity(country, name, reg)) {
    let g = groups.get(key);
    if (!g) {
      g = {
        country,
        name,
        registration: reg,
        firstSeen: at,
        lastSeen: at,
        events: [],
        domains: new Set(),
        pausedProducts: new Map(),
        products: [],
        sources: [],
        contacts: [],
        suppliers: [],
        missing: [],
        options: [],
        checks: [],
        research: new Map(),
        blocks: [],
        signals: [],
        live: false,
        restricted: false,
      };
      groups.set(key, g);
    }
    if (at < g.firstSeen) g.firstSeen = at;
    if (at > g.lastSeen) g.lastSeen = at;
    return g;
  }
  for (const row of watches) {
    const w = row.data as ProcurementWatch & { buyerMemory?: BuyerMemory[] };
    if (!valid.has(w.reportId) || !w.checkedAt) continue;
    const enabled = ['ACTIVE', 'COMPLETED'].includes(w.status);
    (enabled ? active : paused).add(w.reportId);
    for (const m of w.buyerMemory ?? buyerTimeline(w)) {
      const g = get(m.country, m.name, m.registration, m.firstSeen);
      if (g.lastSeen <= m.lastSeen) {
        g.lastSeen = m.lastSeen;
        g.name = m.name;
      }
      g.events.push(...m.events);
      g.products.push(...m.events.map((e) => e.product ?? ''));
      g.sources.push('采购监测');
      if (!enabled) g.blocks.push('对应采购监测已暂停或结束跟踪');
    }
  }
  for (const t of [...(dev.history ?? []), ...(dev.supply ?? [])]) {
    if (!active.has(t.reportId)) continue;
    for (const c of t.candidates) {
      const g = get(c.country || t.country, c.company, c.companyId, t.checkedAt);
      g.products.push(t.product);
      g.sources.push(t.basis === 'HISTORY' ? '历史买家' : '供应链');
      if (pausedProduct(g, t.product) || t.stale) continue;
      if (c.identityChecked && c.website) g.domains.add(domainKey(c.website));
      const key = norm(t.product);
      g.research.set(key, [...(g.research.get(key) ?? []), { c, checked: t.checkedAt }]);
      candidate(g, c, t.product, today);
    }
  }
  for (const n of dev.signals) {
    if (!valid.has(n.reportId) || paused.has(n.reportId) || !n.buyer || n.deadline <= today || !(n.pendingReview || n.stage === 'deadline'))
      continue;
    const at = n.checked + 'T00:00:00.000Z';
    const g = get(n.country, n.buyer, undefined, at);
    g.products.push(n.product);
    g.sources.push('采购公告');
    if (pausedProduct(g, n.product)) continue;
    if (n.checked > today || n.checked < later(today, -2)) {
      g.missing.push('采购公告超过两天未核对，先刷新监测并核查原件');
      continue;
    }
    g.live = true;
    const text = [n.title, n.deadline + ' 截止', n.note].join(' · '),
      url = publicLink(n.url);
    g.events.push({ id: digest('DEMAND', n.product, text, url, n.noticeId ?? ''), kind: 'DEMAND', at, text, url, product: n.product });
    g.missing.push('采购原文、参与资格及指定渠道');
    g.options.push({
      rank: 2,
      deadline: n.deadline,
      why: n.deadline + ' 截止。' + n.note,
      next: n.reviewReasons?.length
        ? n.reviewReasons.join('。')
        : n.pendingReview
          ? '核实发布方、原文和本地参与资格，暂不列为可投标项目。'
          : '回到原文确认采购范围、截止时刻和更正公告。',
      value: n.product + ' · 对照技术要求、资格证明和交付条件列出差距。',
    });
  }

  const observations = (trailRows ?? []).flatMap((row) => {
    const reportId = String(row.data['reportId'] ?? '');
    if (!valid.has(reportId) || paused.has(reportId)) return [];
    const observation = trailSchema.safeParse(row.data['observation']);
    if (!observation.success) return [];
    const r = reports.find((r) => r.id === reportId);
    const countries = r?.scope['countries'];
    return r &&
      Array.isArray(countries) &&
      countries.includes(observation.data.country) &&
      norm(String(r.scope['product'] ?? '')) === norm(observation.data.product)
      ? [observation.data]
      : [];
  });
  const inTimeline = new Set<(typeof observations)[number]>();
  for (const t of [...(dev.history ?? []), ...(dev.supply ?? [])]) {
    if (t.stale || !active.has(t.reportId) || paused.has(t.reportId)) continue;
    for (const row of supplyTrails(t, dev.signals, today)) {
      const previous = observations.find(
        (r) =>
          r.country === row.country &&
          norm(r.product) === norm(row.product) &&
          norm(r.buyer) === norm(row.buyer) &&
          r.kind === row.kind &&
          r.ref === row.ref &&
          r.supplierId === row.supplierId,
      );
      if (!previous) observations.push(row);
      else if (row.date > previous.date && row.kind === 'NOTICE') Object.assign(previous, row);
    }
    for (const row of observationsForTrade(t.product, t.buyerPurchases?.rows ?? [])) {
      if (row.country === t.country && norm(row.buyer) === norm(t.buyer) && row.date <= today) {
        inTimeline.add(row);
        observations.push(row);
      }
    }
    for (const c of t.candidates) {
      if (c.priority === 'HOLD' || c.review?.fit === 'HOLD' || c.opportunity?.stage === 'HOLD') continue;
      observations.push(...candidateConditions(c, c.country || t.country, t.product, today));
      for (const row of observationsForTrade(t.product, candidatePurchases(c, today))) {
        if (norm(c.company) === norm(row.buyer)) inTimeline.add(row);
        observations.push(row);
      }
    }
  }
  // Use registered IDs within a country to resolve spelling variants without fuzzy name matching.
  for (const row of observations) {
    if (row.buyerId) row.buyer = groups.get(identity(row.country, row.buyer, row.buyerId))?.name ?? row.buyer;
    if (row.supplier && row.supplierId)
      row.supplier = groups.get(identity(row.country, row.supplier, row.supplierId))?.name ?? row.supplier;
  }
  for (const a of purchaseAgenda(observations, today)) {
    const matches = [...groups.values()].filter((g) => g.country === a.country && norm(g.name) === norm(a.name));
    const registrations = unique([...a.rows.map((r) => r.buyerId ?? ''), ...a.out.map((r) => r.supplierId ?? '')].filter(Boolean));
    const reg = registrations[0];
    if (matches.length > 1 || registrations.length > 1 || (reg && matches[0]?.registration && matches[0].registration !== reg)) continue;
    // A supplier from a buyer's history alone does not establish a separate prospect in that country.
    if (!matches.length && !a.rows.length && !a.deadline && a.out.every((row) => inTimeline.has(row))) continue;
    const g = matches[0] ?? get(a.country, a.name, reg, a.evidence.at(-1)!.date + 'T00:00:00.000Z');
    if (g.restricted || g.blocks.length) continue;
    g.products.push(a.product);
    if (pausedProduct(g, a.product)) continue;
    g.live = true;
    const check = purchaseCheck(a, g.research.get(norm(a.product)) ?? [], today);
    g.checks.push(check);
    g.sources.push('采购链研究');
    g.suppliers.push(
      ...a.rows.filter((t) => t.kind === 'SHIPMENT' || t.kind === 'CONTRACT').flatMap((t) => (t.supplier ? [t.supplier] : [])),
    );
    if (a.head?.department) g.contacts.push(a.head.department + ' · 目录列名，采购授权和个人邮箱待核');
    if (a.desk) g.contacts.push(a.desk.detail);
    for (const dm of check.decisionMakers ?? []) {
      g.contacts.push([dm.name, dm.role, dm.contact, dm.authorityStatus].filter(Boolean).join(' · '));
    }
    for (const ch of check.verifiedChannels ?? []) {
      if (ch.permittedForOutreach) g.contacts.push([ch.value, ch.mx === 'FOUND' ? 'MX正常' : '', ch.note].filter(Boolean).join(' · '));
    }
    if (check.status !== 'REVIEW')
      g.missing.push('该系列当前外采和签约主体', a.head ? '本项目签批权限' : '在职采购负责人及决策权限', '可用的本人联系方式');
    for (const r of a.evidence) {
      const own = norm(r.buyer) === norm(a.name);
      // The buyer timeline already tracks the original purchase, including its first-seen date.
      if (
        own &&
        inTimeline.has(r) &&
        g.events.some((e) => e.url === r.url && e.product === r.product && (e.kind === 'TRADE' || e.kind === 'AWARD'))
      )
        continue;
      const kind: BuyerEvent['kind'] =
        r.kind === 'DIRECTORY' || r.kind === 'PROJECT_ROLE'
          ? 'CONTACT'
          : r.kind === 'BID'
            ? 'SOURCE'
            : r.kind === 'ENTRY' || r.kind === 'CONDITION'
              ? 'ACCESS'
              : r.kind === 'AWARD'
                ? 'AWARD'
                : r.kind === 'NOTICE'
                  ? 'DEMAND'
                  : r.kind === 'PREVIEW'
                    ? 'SOURCE'
                    : 'TRADE';
      const text =
        (r.kind === 'CONDITION'
          ? '采购条件'
          : r.kind === 'BID'
            ? '历史投标，采购待核'
            : r.kind === 'PROJECT_ROLE'
              ? '项目职责待核'
              : r.kind === 'PREVIEW'
                ? '交易摘要待核'
                : r.kind === 'NOTICE'
                  ? own
                    ? r.researchOnly
                      ? '公告范围待核'
                      : '采购公告'
                    : '历史业主的新公告，参与待核'
                  : r.kind === 'AWARD'
                    ? r.researchOnly
                      ? '历史供货关联待核'
                      : own
                        ? '授标方'
                        : '历史中标，外采待核'
                    : !own
                      ? '对外供货'
                      : r.kind === 'CONTRACT'
                        ? '签约'
                        : r.kind === 'SHIPMENT'
                          ? '出运'
                          : '岗位与准入') +
        ' · ' +
        r.detail;
      g.events.push({
        id: digest(a.product, r.kind, r.ref, r.url, r.deadline, text),
        kind,
        text,
        product: a.product,
        url: r.url,
        at: r.date + 'T00:00:00.000Z',
      });
    }
    g.signals.push(digest(a.product, a.role, a.deadline, a.cycle?.dates, a.head?.ref, a.desk?.ref));
    g.options.push({
      rank: a.rank,
      deadline: a.deadline,
      date: check.reviewAt,
      why: a.why,
      next: check.next,
      value: a.product + ' · 仅供内部复核，先确认采购主体、采购分工和替换条件。',
    });
  }
  const byName = new Map<string, Group[]>();
  for (const g of groups.values()) {
    const key = identity(g.country, g.name);
    byName.set(key, [...(byName.get(key) ?? []), g]);
  }
  const real = customers.filter((c) => !exampleCustomer(c));
  const customerMap = new Map(real.map((c) => [c.id, c]));
  const names = new Map<string, number>();
  for (const c of real) {
    const name = identity(c.countryCode, c.legalName);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const cycles = orderCycles(orders);
  for (const a of dev.accounts) {
    const c = customerMap.get(a.id);
    if (!c || a.example) continue;
    const name = identity(a.country, a.name);
    const matches = byName.get(name) ?? [];
    const domain = domainKey(c.domain);
    const link =
      matches.length === 1 && domain && matches[0]!.domains.size === 1 && matches[0]!.domains.has(domain) && names.get(name) === 1;
    const g = link ? matches[0]! : get(a.country, a.name, undefined, c.createdAt, 'crm:' + a.id);
    if (c.createdAt < g.firstSeen) g.firstSeen = c.createdAt;
    if (c.updatedAt > g.lastSeen) g.lastSeen = c.updatedAt;
    g.account = a;
    g.sources.push('客户库');
    g.contacts.push(...a.roles.map((role) => role + ' · 客户档案登记，任职待核'));
    g.missing.push(...a.research.missing);
    if (a.action === 'blocked') {
      for (const other of new Set([g, ...matches])) {
        other.blocks.unshift(a.why);
        other.restricted = true;
      }
    } else g.live = true;
    if (matches.length && !link) g.missing.push('同名采购方与客户的主体关系');
    g.events.push({ id: digest('crm', c.id), at: c.createdAt, kind: 'FIRST', text: '建立客户记录' });
    for (const thread of conversations.filter((r) => r.customerId === c.id)) {
      for (const m of messages.get(thread.id)?.messages ?? []) {
        if (m.direction !== 'INBOUND' || !['MANUAL_IMPORT', 'ZOHO_API_SYNC', 'IMAP_SYNC', 'WHATSAPP_CLOUD'].includes(m.origin)) continue;
        const advice = responseStrategy(m);
        g.events.push({ id: digest(m.id), at: m.occurredAt, kind: 'FEEDBACK', text: advice?.why ?? '收到来信，需对照原文核实' });
      }
    }
    const high = ['receipt', 'reply', 'follow'].includes(a.action) || a.last?.inbound;
    const waiting = a.action === 'wait' && (!!a.due || !!a.last?.inbound);
    g.options.push({
      rank: high || waiting ? 0 : a.action === 'wait' ? 7 : 6,
      why: a.why,
      next: a.next,
      date: waiting ? (a.due ?? later(a.last?.at ?? g.firstSeen)) : high ? undefined : (a.due ?? undefined),
      value: a.research.requirements.length
        ? '需对照的采购要求 · ' + a.research.requirements.join('、')
        : a.deal?.confirmed
          ? '按已确认的需求准备材料，核实交付条件。'
          : '先核对最近沟通和已答复的内容，避免重复开发。',
    });
    for (const order of orders.filter((o) => o.customerId === a.id && o.shipped)) {
      const shipment = order.entries.find((e) => e.type === 'SHIPMENT' && e.final);
      if (!shipment || shipment.occurredOn > today) continue;
      g.sources.push('本企业履约');
      g.products.push(...order.goods.map((line) => line.description));
      g.events.push({
        id: digest('shipment', order.id),
        at: shipment.occurredOn + 'T00:00:00.000Z',
        kind: 'TRADE',
        text: '已登记完成发货，待确认实际使用及补货计划',
      });
    }
    for (const { product, cycle } of cycles.filter((v) => v.customerId === a.id && v.cycle.state !== 'EXPIRED')) {
      g.options.push({
        rank: 3,
        why: cycle.why,
        date: cycle.reviewAt,
        next: '核对是否分批交货，以及下一轮用量和交期。',
        value: product + ' · 整理上次交付情况和补货备选方案。',
      });
    }
  }
  const files: BuyerFile[] = [];
  const priorities = new Map<string, number>();
  const q = norm(filters.query ?? '');
  let totalDue = 0;
  for (const [key, g] of groups) {
    const id = digest(companyId, key);
    if (filters.id && filters.id !== id) continue;
    for (const product of unique(g.products)) pausedProduct(g, product);
    const file = project(g, id, today, reviewMap.get(id));
    if (file.status === 'DUE') totalDue++;
    if (
      (filters.country && filters.country !== g.country) ||
      (q && ![g.name, g.registration ?? '', ...g.products].some((s) => norm(s).includes(q)))
    )
      continue;
    files.push(file);
    priorities.set(id, g.options[0]?.rank ?? 9);
  }
  const rank = { DUE: 0, WATCH: 1, DEFERRED: 2, HOLD: 3 };
  const items = files
    .filter((f) => !filters.dueOnly || f.status === 'DUE')
    .sort(
      (a, b) =>
        rank[a.status] - rank[b.status] ||
        (a.reviewAt ?? '').localeCompare(b.reviewAt ?? '') ||
        priorities.get(a.id)! - priorities.get(b.id)! ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
  const { offset = 0, limit = 8 } = filters;
  const stageRank = { QUALIFIED_REVIEW: 0, ACTIONABLE_OUTREACH: 1, ACTIVE_INVESTIGATION: 2, WATCH_ONLY: 3 } as const;
  const tierRank = { A: 0, B: 1, C: 2 } as const;
  const funnel: BuyerOpportunityFunnel = {
    qualifiedReview: 0,
    actionableOutreach: 0,
    activeInvestigation: 0,
    watchOnly: 0,
    tierA: 0,
    tierB: 0,
    tierC: 0,
  };
  for (const f of files) {
    if (f.status === 'HOLD' || !f.checks?.length) continue;
    const bestStage = f.checks
      .map((c) => c.opportunityStage ?? (c.status === 'REVIEW' ? 'QUALIFIED_REVIEW' : 'WATCH_ONLY'))
      .sort((x, y) => stageRank[x] - stageRank[y])[0]!;
    if (bestStage === 'QUALIFIED_REVIEW') funnel.qualifiedReview++;
    else if (bestStage === 'ACTIONABLE_OUTREACH') funnel.actionableOutreach++;
    else if (bestStage === 'ACTIVE_INVESTIGATION') funnel.activeInvestigation++;
    else funnel.watchOnly++;
    const bestTier = f.checks.map((c) => c.priorityTier ?? 'C').sort((x, y) => tierRank[x] - tierRank[y])[0]!;
    if (bestTier === 'A') funnel.tierA++;
    else if (bestTier === 'B') funnel.tierB++;
    else funnel.tierC++;
  }
  return {
    items: items.slice(offset, offset + limit),
    totalDue: filters.id ? undefined : totalDue,
    tomorrow: later(today, 1),
    funnel,
    offset,
    nextOffset: offset + limit < items.length ? offset + limit : null,
    total: items.length,
    due: files.filter((f) => f.status === 'DUE').length,
    held: files.filter((f) => f.status === 'HOLD').length,
  };
}

const changed = () => new AppError(409, 'BUYER_FILE_CHANGED', '档案或复核安排已变化，请重新读取后确认。');
export async function prepareBuyerReview(repo: Repository, p: Principal, companyId: string, input: BuyerReviewRequest) {
  if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(p.role)) throw new AppError(403, 'BUYER_FILE_ROLE', '没有档案复核权限。');
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  if ((input.action === 'DEFER' && !input.reviewAt) || (input.reviewAt && input.reviewAt <= today))
    throw new AppError(422, 'BUYER_FILE_DATE', '请选择明天或之后的复核日期。');
  const item = (await buyerFiles(repo, p, companyId, { id: input.id })).items[0];
  if (!item) throw new AppError(404, 'BUYER_FILE_MISSING', '当前企业下没有这份档案。');
  if (item.status === 'HOLD' || item.revision !== input.revision || item.basis !== input.basis) throw changed();
  return item;
}
export async function reviewBuyerFile(repo: Repository, p: Principal, companyId: string, input: BuyerReviewRequest) {
  return repo.atomic(p, 'buyer-file:' + input.id, async () => {
    const item = await prepareBuyerReview(repo, p, companyId, input);
    const now = new Date(),
      today = businessDate(now, await businessZone(repo, p, companyId));
    const reviewAt = input.reviewAt ?? item.suggestedReviewAt ?? later(today);
    const event: BuyerEvent = {
      id: digest(item.id, item.revision),
      at: now.toISOString(),
      kind: 'REVIEW',
      text:
        (input.action === 'DEFER' ? '推迟复核' : '已复核') + '，下次 ' + reviewAt + (input.note ? ' · 内部备注「' + input.note + '」' : ''),
    };
    const events = [event, ...item.events.filter((e) => e.kind === 'REVIEW')].slice(0, 30);
    const row = await repo.writeWorkspaceRevision(p, companyId, kind, item.id, item.revision, {
      basis: item.basis,
      action: input.action,
      reviewAt,
      events,
    });
    if (!row) throw changed();
    await repo.appendAudit(p, {
      action: 'BUYER_FILE_REVIEWED',
      entityType: 'workspace_record',
      entityId: row.id,
      after: { id: item.id, action: input.action, revision: item.revision + 1, reviewAt },
    });
    return {
      ...item,
      status: reviewAt <= today ? ('DUE' as const) : input.action === 'DEFER' ? ('DEFERRED' as const) : ('WATCH' as const),
      revision: item.revision + 1,
      reviewAt,
      lastSeen: event.at,
      events: [event, ...item.events].slice(0, 90),
    };
  });
}
