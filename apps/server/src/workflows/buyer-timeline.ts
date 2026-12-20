import { createHash } from 'node:crypto';
import { currentPurchasingHead, type BuyerEvent, type BuyerMemory, type ProcurementWatch } from '@firefly/shared';
import { candidatePurchases } from './supplier-opportunity.js';

export const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
export const identity = (country: string, name: string, registration?: string) =>
  country + '|' + (registration ? 'reg:' + norm(registration) : 'name:' + norm(name));
export function publicLink(url?: string) {
  try {
    const u = new URL(url ?? '');
    if (u.protocol === 'https:' && !u.username && !u.password && !u.hostname.endsWith('.invalid')) return u.href;
  } catch {
    /* Keep the observation without an unsafe link. */
  }
}
export function mergeEvents(events: BuyerEvent[], limit = 30) {
  const ordered = [...events].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const unique = new Map<string, BuyerEvent>();
  for (const e of ordered) if (!unique.has(e.id)) unique.set(e.id, e);
  return [...unique.values()].reverse().slice(0, limit);
}

// Store changes with the watch result. Poll times are not evidence identities.
export function buyerTimeline(watch: ProcurementWatch, previous: BuyerMemory[] = []): BuyerMemory[] {
  const at = watch.checkedAt;
  if (!at) return previous;
  const today = at.slice(0, 10);
  const rows = new Map(previous.map((m) => [identity(m.country, m.name, m.registration), { ...m, events: [...m.events] }]));
  function collect(country: string, name: string, registration: string | undefined, product: string, seen: string) {
    const key = identity(country, name, registration);
    const m = rows.get(key) ?? { country, name, registration, firstSeen: seen, lastSeen: seen, events: [] as BuyerEvent[] };
    if (m.lastSeen <= seen) {
      m.lastSeen = seen;
      m.name = name;
    }
    rows.set(key, m);
    return (kind: BuyerEvent['kind'], text: string, link?: string, ref = '') => {
      const url = publicLink(link);
      const id = digest(kind, product, text, url, ref);
      if (!m.events.some((e) => e.id === id)) m.events.push({ id, kind, text, at: seen, product, url });
    };
  }
  for (const trace of [...(watch.history ?? []), ...(watch.supply ?? [])]) {
    if (trace.stale) continue;
    for (const c of trace.candidates) {
      if (!c.company.trim()) continue;
      const add = collect(c.country || trace.country, c.company, c.companyId, trace.product, trace.checkedAt);
      for (const row of candidatePurchases(c, today)) {
        if (row.origin === 'DOCUMENT') {
          add('SOURCE', row.date + ' · 补充的交易资料，待核原件', undefined, row.ref);
          continue;
        }
        const kind =
          row.period === 'YEAR'
            ? '年度进口商名录，未披露单据'
            : row.period
              ? '月度汇总，不能推算订单数'
              : row.orderLine
                ? '公开采购单行'
                : row.kind === 'AWARD'
                  ? '授标'
                  : row.kind === 'SHIPMENT'
                    ? '发货'
                    : '合同';
        add(
          row.period ? 'SOURCE' : row.kind === 'AWARD' ? 'AWARD' : 'TRADE',
          [
            row.date,
            kind,
            row.scope === 'PRODUCT' ? '产品相关' : '仅品类相关',
            row.supplier,
            row.quantity && row.unit ? row.quantity + ' ' + row.unit : '',
            row.kind === 'AWARD' && row.awardLine ? '授标单价 ' + row.currency + ' ' + row.awardLine.unitPrice : '',
            row.contractEnd ? '公告到期日 ' + row.contractEnd : '',
            row.amount != null && row.currency ? row.currency + ' ' + row.amount : '',
          ]
            .filter(Boolean)
            .join(' · '),
          row.origin === 'PUBLIC' ? row.url : undefined,
          row.ref,
        );
      }
      for (const edge of c.evidence) {
        const label = edge.origin === 'PUBLIC' ? '公开项目关系' : '待核供应链线索';
        add(
          edge.role === 'WINNER' && edge.origin === 'PUBLIC' ? 'AWARD' : 'SOURCE',
          [
            label,
            edge.noticeId,
            edge.date,
            edge.role === 'BIDDER'
              ? '投标记录，不代表成交'
              : edge.role === 'WINNER' && edge.origin === 'PUBLIC'
                ? '中标供货，是否独立外采待核'
                : '不代表该企业有采购意向',
          ]
            .filter(Boolean)
            .join(' · '),
          edge.origin === 'PUBLIC' ? edge.url : undefined,
          edge.noticeId,
        );
      }
      for (const page of c.supplierPages ?? []) add('ACCESS', '采购与准入 · ' + page.label, page.url);
      const heads = c.findings.filter((f) => currentPurchasingHead(f, today));
      for (const f of heads) {
        const url = publicLink(f.sourceUrl);
        if (url) add('CONTACT', '核对官网采购岗位目录', url, digest(f.name, f.role));
      }
      if (heads.length)
        add(
          'CONTACT',
          '公开目录列出采购负责人，需复核职责、任职和联系渠道',
          undefined,
          digest(heads.map((f) => [f.name, f.role].join('|')).sort()),
        );
      if (c.assurance?.length)
        add(
          'CONTACT',
          '岗位与邮箱核验状态 · ' +
            [...new Set(c.assurance.map((a) => [a.job, a.mail, a.verification?.status].filter(Boolean).join('/')))].sort().join('、'),
          undefined,
          digest(c.assurance.map((a) => [a.name, a.role, a.email].join('|')).sort()),
        );
      if (!c.evidence.length && !c.purchases?.rows.length) add('SOURCE', '识别到候选企业，采购关系待核实');
    }
  }
  for (const n of watch.signals) {
    if (!n.buyer) continue;
    if (!(n.pendingReview || n.stage === 'deadline') || n.deadline <= today) {
      const earlier = rows.get(identity(n.country, n.buyer));
      if (n.stage === 'closed' && earlier?.events.some((e) => e.kind === 'DEMAND' && e.url && e.url === publicLink(n.url))) {
        collect(n.country, n.buyer, undefined, n.product, at)('DEMAND', n.title + ' · 已结束，仅供研究采购历史', n.url, n.noticeId);
      }
      continue;
    }
    collect(
      n.country,
      n.buyer,
      undefined,
      n.product,
      n.checked === today ? at : n.checked + 'T00:00:00.000Z',
    )('DEMAND', [n.title, n.deadline + ' 截止', n.note].join(' · '), n.url, n.noticeId);
  }
  return [...rows.values()]
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
    .slice(0, 200)
    .map((m) => ({ ...m, events: mergeEvents(m.events) }));
}
