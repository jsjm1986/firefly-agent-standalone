import type { ImportReview, SourceReview, SupplyCandidate, SupplyTrace, PublicBill } from '@firefly/shared';
import { purchaseCycle } from './purchase-history.js';
import { domainKey } from '../db/customer-intake.js';

const day = 86400000;
const clean = (s: string) => s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toUpperCase();
const distinct = (s: string[]) => [...new Set(s)].sort();
const recent = (at: string, now: number, n: number) => Date.parse(at) <= now && Date.parse(at) >= now - n * day;

// An invitation to register is a route to ask about qualification, not evidence of displacement.
// Keep the buyer-side evidence independent from our own ability to fulfil the requirement.
export function assessBuyer(subject: string, c: SupplyCandidate | undefined, ready: boolean, now: number): SourceReview {
  const op = c?.opportunity;
  const pause = c?.priority === 'HOLD' || op?.stage === 'HOLD' || c?.review?.fit === 'HOLD' || c?.review?.demand === 'CONFLICT';
  if (pause) c = undefined;
  const site = c?.identityChecked ? c.website : undefined;
  const audit = c?.decisionChain?.audit;
  const staff = c?.decisionChain?.staff ?? [];
  const people = c?.buyerLink?.people.filter((p) => p.mail !== 'RISK') ?? [];
  const emailSet = (items: (string | undefined)[]) => new Set(items.filter((s): s is string => !!s).map((s) => s.toLowerCase())).size;
  const evidence = {
    listed: distinct([...staff, ...people].map((a) => clean(a.name))).length,
    namedEmails: emailSet([...staff, ...people].map((a) => a.email)),
    technical: emailSet(
      [
        ...staff.filter((r) => r.verification?.status === 'VALID' && recent(r.verification.checkedAt, now, 30)),
        ...people.filter((p) => p.mail === 'CHECKED'),
      ].map((r) => r.email),
    ),
    replied: emailSet([
      ...staff.filter((r) => r.receiptAt && recent(r.receiptAt, now, 90)).map((r) => r.email),
      ...people.filter((p) => p.mail === 'REPLIED' && c?.decisionChain?.replyLink?.recipientMatched).map((p) => p.email),
    ]),
    approval: !!audit?.approval,
    current: !!audit?.demand,
  };
  const missing = [
    ...(!site ? ['买方主体与官网'] : []),
    ...(!evidence.current ? ['本次外采需求'] : []),
    ...(!ready ? ['我方产品或服务及应用依据'] : []),
    ...(!evidence.listed ? ['在职采购岗位'] : []),
    ...(!audit?.approval ? ['本次签批权限'] : []),
    ...(!audit?.recipient ? ['本次询价的同址回复'] : []),
    ...(audit?.approval && audit.recipient && !audit.matched ? ['回复、授权与适配一致性'] : []),
  ];
  const base = { sellerReady: ready, subject, website: site, missing, evidence };
  if (pause) return { ...base, route: 'PAUSE', reason: '主体、客户反馈或开发条件存在限制', question: '先复核限制原因，暂停开发。' };
  const signal =
    c?.sourcing?.signals.filter(
      (s) =>
        site &&
        s.origin === 'WEBSITE' &&
        domainKey(s.url) === domainKey(site) &&
        recent(s.checkedAt, now, 2) &&
        (!s.deadline || s.deadline >= new Date(now).toISOString().slice(0, 10)),
    ) ?? [];
  const closed = signal.find((s) => s.kind === 'SUPPLIER_ENTRY' && s.registrationWarning);
  const entry = signal.find((s) => s.kind === 'SUPPLIER_ENTRY' && !s.registrationWarning);
  const own = signal.find((s) => s.kind === 'IN_HOUSE' && s.scope === 'PRODUCT');
  if (op?.stage === 'OPEN' && evidence.current)
    return { ...base, route: 'INQUIRY', reason: op.why, question: op.next, source: c?.buyerLink?.evidenceUrl };
  if (closed)
    return { ...base, route: 'PAUSE', reason: '官网提示供应商注册受限', question: '先确认开放日期与适用范围。', source: closed.url };
  if (op?.stage === 'RENEWAL') return { ...base, route: 'RENEWAL', reason: op.why, question: op.next, reviewAt: op.reviewAt };
  if (own)
    return {
      ...base,
      route: 'RESEARCH',
      reason: '官网提到自行生产或交付，外采边界不清',
      question: '哪些环节自行完成，哪些接受外部供方或分包？',
      source: own.url,
    };
  if (entry)
    return {
      ...base,
      route: 'ENTRY',
      reason: '有准入入口，未确认接受替换',
      question: '本品类是否开放备选供方？由谁评审，需提供哪些资质和交付验证？',
      source: entry.url,
    };
  return {
    ...base,
    route: 'RESEARCH',
    reviewAt: op?.reviewAt,
    reason: site ? '未确认替换意愿或准入条件' : '待确认实际采购及签约主体',
    question: !site
      ? '谁实际下单和付款，是否由集团或代理集中采购？'
      : evidence.listed
        ? '谁负责选型、评审和最终签批？续约限制和第二供方条件是什么？'
        : '哪个部门负责该品类？是否允许第二供方，何时评审？',
  };
}

function compareReceipts(bills: PublicBill[], now: number) {
  const group = new Map<string, PublicBill[]>();
  for (const b of bills) {
    if (!b.shipper || /\b(?:freight|logistics|forwarding|unknown|undisclosed|not available)\b/i.test(b.shipper)) continue;
    const text = clean(b.commodity).replace(/[. ]+$/, '');
    // Strip only a trailing tariff/packing annotation. Preserve qualifiers and models.
    const description = text.split(/\s+HS\s*(?:CODE)?\s*[:#]?\s*\d{6,}/)[0]!;
    if (!description || /\b(?:parts?|accessories|mixed|assorted|samples?|fittings?)\b|[+;/]|\bAND\b/.test(description)) continue;
    const key = JSON.stringify([clean(b.shipper), description]);
    const list = group.get(key) ?? [];
    list.push(b);
    group.set(key, list);
  }
  const lanes: ImportReview['lanes'] = [];
  for (const [key, items] of group) {
    const [shipper, description] = JSON.parse(key) as [string, string];
    const dates = distinct(items.map((b) => b.arrival));
    const last = dates.length - 1;
    const gapDays = last > 0 ? (Date.parse(dates[last]!) - Date.parse(dates[last - 1]!)) / day : undefined;
    const cycle =
      dates.length >= 4 && new Set(items.map((b) => b.master)).size === items.length ? purchaseCycle('SHIPMENT', dates, now) : undefined;
    const valid = cycle && cycle.state !== 'EXPIRED' ? cycle : undefined;
    lanes.push({ shipper, description, dates, gapDays, intervalDays: valid?.intervalDays, reviewAt: valid?.reviewAt });
  }
  return lanes.sort((a, b) => b.dates.length - a.dates.length);
}

// Run after contact policies, conflicts and mailbox evidence are applied.
// Never transfer a shipment, authorization or contact right to another buyer.
export function assessImports(t: SupplyTrace, ready: boolean, now: number) {
  delete t.importReviews;
  if (t.stale || !t.importLeads?.length || t.basis !== 'HISTORY') return;
  const reviews: ImportReview[] = [];
  for (const subject of distinct(t.importLeads.map((a) => clean(a.subject)))) {
    const group = t.importLeads.filter((a) => clean(a.subject) === subject);
    const matches = t.candidates.filter((c) => clean(c.company) === subject && (!c.country || c.country === t.country));
    if (matches.length > 1 || matches.some((c) => c.priority === 'HOLD' || c.review?.fit === 'HOLD')) continue;
    const c = matches[0];
    const verified = c?.identityChecked && c.siteCheckedAt && recent(c.siteCheckedAt, now, 7) ? c : undefined;
    const base = assessBuyer(group[0]!.subject, verified, ready, now);
    const bills = group.flatMap((a) => a.bills);
    const dates = distinct(bills.map((b) => b.arrival));
    const lanes = compareReceipts(bills, now);
    const repeat = lanes.find((l) => l.dates.length > 1);
    const result: ImportReview = {
      ...base,
      shipments: bills.length,
      dates,
      lanes,
      previous: group.reduce((n, a) => n + a.bills.filter((b) => a.retained || (b.observedAt && b.observedAt !== a.checkedAt)).length, 0),
    };
    if (result.route === 'RESEARCH' && !result.source) {
      const review = lanes
        .map((l) => l.reviewAt)
        .filter((d): d is string => !!d)
        .sort()[0];
      if (result.previous === result.shipments)
        for (const l of result.lanes) {
          delete l.reviewAt;
          delete l.intervalDays;
        }
      if (review && result.previous !== result.shipments && !result.reviewAt) result.reviewAt = review;
      if (repeat) {
        result.reason = '同一发货名和货描有重复到港，可能为分批交付';
        result.question = verified
          ? '能否核实独立订单、库存覆盖期和补货提前期？当前是否开放备选供方？'
          : '先核对收货人和实际采购方，再确认多次到港是否属于不同订单。';
      } else if (dates.length === 1 && bills.length > 1) {
        result.reason = '同日多票，仅有一个到港日';
        result.question = '请先核实是否同一订单拆票、谁负责采购及验收。';
      } else if (!lanes.length) {
        result.reason = '货描或发货方无法单独归组';
        result.question = '先核对分项清单、实际采购主体和目标产品规格。';
      }
    }
    reviews.push(result);
  }
  if (reviews.length) t.importReviews = reviews;
}
