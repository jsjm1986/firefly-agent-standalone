import type { Principal } from '@firefly/shared';
import type { Customer, Repository } from '../db/types.js';
import { normalizedFactText as norm } from '../db/profile-facts.js';
import { domainKey } from '../db/customer-intake.js';
import { relatedProduct, sellerScope } from './commercial-entry.js';
import { companyKey, decideSales, salesContext, type SalesBlock, type SalesContext } from './sales-decision.js';

export type SalesUnlock = {
  block: SalesBlock | 'EVIDENCE_STALE';
  action: string;
  link: string;
  count: number;
  customers: number;
  candidates: number;
  sample: string[];
  product?: string;
  country?: string;
};
export type OutreachOutcome = { basis: string; sent: number; replied: number; bounced: number; opportunities: number; won: number };
export type SalesLoop = { unlocks: SalesUnlock[]; outcomes: OutreachOutcome[] };

const BLOCK_ORDER: SalesUnlock['block'][] = [
  'MARKET_BLOCKED',
  'CUSTOMER_EXCLUDED',
  'CUSTOMER_VERIFYING',
  'PRODUCT_UNCLEAR',
  'MARKET_NOT_CONFIRMED',
  'MARKET_RESEARCH_OUTDATED',
  'OPPORTUNITY_ON_HOLD',
  'IDENTITY_CONFLICT',
  'DEMAND_CONFLICT',
  'SELLER_EVIDENCE_GAP',
  'RESEARCH_HOLD',
  'RFQ_INCOMPLETE',
  'PROFILE_NOT_READY',
  'OUTCOME_NURTURE',
  'EVIDENCE_STALE',
];
const candidateKey = (t: { country: string; product: string }, c: { company: string; country?: string }) =>
  (c.country ?? t.country) + '|' + companyKey(c.company) + '|' + norm(t.product);

export function salesUnlocks(ctx: SalesContext, customers: Customer[], now = new Date(), known: Customer[] = customers): SalesUnlock[] {
  const entities: { entity: Customer; customer: boolean }[] = customers.map((entity) => ({ entity, customer: true }));
  const isKnown = (t: { country: string }, c: { company: string; country?: string; website?: string }) => {
    const country = c.country ?? t.country;
    const domain = domainKey(c.website) || undefined;
    return known.some(
      (cu) =>
        cu.countryCode === country && (companyKey(cu.legalName) === companyKey(c.company) || (domain && domainKey(cu.domain) === domain)),
    );
  };
  const seen = new Set<string>();
  for (const t of ctx.traces) {
    for (const c of t.candidates) {
      const key = candidateKey(t, c);
      if (seen.has(key) || isKnown(t, c)) continue;
      seen.add(key);
      entities.push({
        customer: false,
        entity: {
          legalName: c.company,
          countryCode: c.country ?? t.country,
          domain: domainKey(c.website) || undefined,
          status: 'READY_FOR_OUTREACH',
          profile: { linkedProducts: [t.product] },
        } as unknown as Customer,
      });
    }
  }
  const groups = new Map<
    string,
    {
      block: SalesBlock;
      product?: string;
      country?: string;
      reason: string;
      customers: number;
      candidates: number;
      names: string[];
      candidateNames: string[];
      firstCustomerId?: string;
    }
  >();
  for (const { entity, customer } of entities) {
    const d = decideSales(ctx, entity, now);
    if (!d.block || d.block === 'CUSTOMER_EXCLUDED' || d.block === 'OUTCOME_NURTURE') continue;
    const key =
      d.block +
      '|' +
      (d.product ?? '') +
      '|' +
      (['MARKET_NOT_CONFIRMED', 'MARKET_BLOCKED', 'MARKET_RESEARCH_OUTDATED'].includes(d.block) ? entity.countryCode : '') +
      '|' +
      (d.block === 'PROFILE_NOT_READY' ? d.reason : '');
    const g = groups.get(key) ?? {
      block: d.block,
      product: d.product,
      country: entity.countryCode,
      reason: d.reason,
      customers: 0,
      candidates: 0,
      names: [] as string[],
      candidateNames: [] as string[],
    };
    if (customer) {
      g.customers++;
      g.names.push(entity.legalName);
      if (!g.firstCustomerId) g.firstCustomerId = entity.id;
    } else {
      g.candidates++;
      g.candidateNames.push(entity.legalName);
    }
    groups.set(key, g);
  }
  const items: SalesUnlock[] = [...groups.values()].map((g) => {
    const variants =
      g.block === 'PROFILE_NOT_READY' || g.block === 'SELLER_EVIDENCE_GAP' ? sellerScope(ctx.facts, g.product ?? '', true).variants : [];
    const suffix = variants.length ? '，或改用已核准系列：' + variants.join('、') : '';
    const product = g.product ?? '';
    const eligibleProducts =
      g.block === 'MARKET_NOT_CONFIRMED'
        ? [
            ...new Set(
              (ctx.eligible ?? []).filter((e) => e.country === g.country && relatedProduct(e.product, product)).map((e) => e.product),
            ),
          ].slice(0, 2)
        : [];
    const [action, link]: [string, string] =
      g.block === 'MARKET_NOT_CONFIRMED'
        ? eligibleProducts.length
          ? [
              `确认目标市场 ${g.country}：在${eligibleProducts.map((x) => '「' + x + '」').join('（或')}${eligibleProducts.length > 1 ? '）' : ''}的市场研究中确认`,
              '/market?country=' + encodeURIComponent(g.country ?? ''),
            ]
          : [`确认目标市场 ${g.country}（${product}）`, '/market?country=' + encodeURIComponent(g.country ?? '')]
        : g.block === 'MARKET_RESEARCH_OUTDATED'
          ? [`先更新「${product}」在 ${g.country} 的市场研究`, '/market?country=' + encodeURIComponent(g.country ?? '')]
          : g.block === 'MARKET_BLOCKED'
            ? [`恢复已暂停或排除的国家 ${g.country}`, '/portfolio']
            : g.block === 'PROFILE_NOT_READY'
              ? [`${g.reason}（${product}）` + suffix, '/library?tab=profile']
              : g.block === 'SELLER_EVIDENCE_GAP'
                ? [`补齐 ${product} 的产品与用途依据` + suffix, '/library?tab=profile']
                : g.block === 'CUSTOMER_VERIFYING'
                  ? [
                      '完成客户核验（核对身份与联系方式），核验后证据即可生效',
                      g.firstCustomerId ? '/inbox?customerId=' + encodeURIComponent(g.firstCustomerId) : '/crm',
                    ]
                  : g.block === 'PRODUCT_UNCLEAR'
                    ? [
                        '为客户指定本次开发的产品',
                        g.firstCustomerId ? '/inbox?customerId=' + encodeURIComponent(g.firstCustomerId) : '/crm',
                      ]
                    : g.block === 'OPPORTUNITY_ON_HOLD'
                      ? [
                          '核对客户约定后恢复暂停的商机',
                          g.firstCustomerId ? '/inbox?customerId=' + encodeURIComponent(g.firstCustomerId) : '/crm',
                        ]
                      : g.block === 'IDENTITY_CONFLICT'
                        ? ['核对买方主体与官网', '/discovery?tab=procurement']
                        : g.block === 'DEMAND_CONFLICT'
                          ? ['复核“暂不采购”的范围和时效', '/discovery?tab=procurement']
                          : g.block === 'RESEARCH_HOLD'
                            ? ['复查研究暂停原因', '/discovery?tab=procurement']
                            : ['核对在期项目的负责人和联系方式', '/discovery?tab=procurement'];
    return {
      block: g.block,
      action,
      link,
      count: g.customers + g.candidates,
      customers: g.customers,
      candidates: g.candidates,
      sample: [...g.names, ...g.candidateNames].slice(0, 3),
      ...(product ? { product } : {}),
      ...(['MARKET_NOT_CONFIRMED', 'MARKET_BLOCKED', 'MARKET_RESEARCH_OUTDATED'].includes(g.block) ? { country: g.country } : {}),
    };
  });
  const stale = new Map<string, string>();
  for (const t of ctx.traces) {
    if (!t.stale) continue;
    for (const c of t.candidates) {
      const key = candidateKey(t, c);
      if (!stale.has(key) && !isKnown(t, c)) stale.set(key, c.company);
    }
  }
  if (stale.size)
    items.push({
      block: 'EVIDENCE_STALE',
      action: `刷新采购监测：${stale.size} 家的证据已过期，暂不作为联系依据`,
      link: '/discovery?tab=procurement',
      count: stale.size,
      customers: 0,
      candidates: stale.size,
      sample: [...stale.values()].slice(0, 3),
    });
  return items.sort((a, b) => b.count - a.count || BLOCK_ORDER.indexOf(a.block) - BLOCK_ORDER.indexOf(b.block)).slice(0, 8);
}

export async function outreachOutcomes(repo: Repository, p: Principal, companyId: string, now = new Date()): Promise<OutreachOutcome[]> {
  const [dispatches, conversations, opportunities, sequences] = await Promise.all([
    repo.listWorkspaceRecords(p, companyId, 'DISPATCH'),
    repo.listConversations(p, companyId),
    repo.listOpportunities(p, companyId),
    repo.listWorkspaceRecords(p, companyId, 'OUTREACH_SEQUENCE'),
  ]);
  const cutoff = now.getTime() - 180 * 86400000;
  const sent = dispatches.filter((r) => {
    const d = r.data;
    const startedAt = Date.parse(String(d['startedAt'] ?? ''));
    return !!d['sales'] && d['state'] === 'EXECUTED' && startedAt <= now.getTime() && startedAt >= cutoff;
  });
  const convByCustomer = new Map(conversations.map((c) => [c.customerId, c]));
  const involved = conversations.filter((c) => sent.some((r) => r.data['customerId'] === c.customerId));
  const messages = involved.length
    ? await repo.listRecentConversationMessages(
        p,
        involved.map((c) => c.id),
        30,
      )
    : new Map<string, never>();
  const bounced = sequences.filter((s) => s.data.status === 'STOPPED_BOUNCE');
  const channels = bounced.length ? await repo.listCompanyChannels(p, companyId) : [];
  const rows = new Map<string, OutreachOutcome>();
  for (const r of sent) {
    const sales = r.data['sales'] as { route?: string; basis?: string[] } | undefined;
    const basis = sales?.route === 'RFQ' ? '在期需求（RFQ）' : sales?.basis?.length ? sales.basis.join('、') : '无公开依据';
    const row = rows.get(basis) ?? { basis, sent: 0, replied: 0, bounced: 0, opportunities: 0, won: 0 };
    row.sent++;
    const customerId = String(r.data['customerId'] ?? '');
    const startedAt = String(r.data['startedAt'] ?? '');
    const conv = convByCustomer.get(customerId);
    if (conv && (messages.get(conv.id)?.messages ?? []).some((m) => m.direction === 'INBOUND' && m.occurredAt > startedAt)) row.replied++;
    const to = String(r.data.to ?? '')
      .trim()
      .toLowerCase();
    const channelId =
      r.data.channelId ??
      channels.find((c) => c.customerId === customerId && c.type === 'EMAIL' && c.address.trim().toLowerCase() === to)?.id;
    if (
      bounced.some(
        (s) =>
          String(s.data.customerId ?? s.recordKey) === customerId &&
          (channelId ? s.data.channelId === channelId : !to && !s.data.channelId) &&
          (!s.data.updatedAt || String(s.data.updatedAt) >= startedAt),
      )
    )
      row.bounced++;
    const opps = opportunities.filter((o) => o.customerId === customerId && (o.createdAt >= startedAt || o.updatedAt >= startedAt));
    if (opps.length) {
      row.opportunities++;
      if (opps.some((o) => o.status === 'WON')) row.won++;
    }
    rows.set(basis, row);
  }
  return [...rows.values()].sort((a, b) => b.sent - a.sent);
}

export async function salesLoop(repo: Repository, p: Principal, companyId: string, now = new Date()): Promise<SalesLoop> {
  const [ctx, customers, conversations] = await Promise.all([
    salesContext(repo, p, companyId),
    repo.listCustomers(p, companyId),
    repo.listConversations(p, companyId),
  ]);
  const contacted = new Set(conversations.filter((c) => !!c.lastMessageAt).map((c) => c.customerId));
  const pool = customers.filter((c) => c.status !== 'DISQUALIFIED' && !contacted.has(c.id));
  return { unlocks: salesUnlocks(ctx, pool, now, customers), outcomes: await outreachOutcomes(repo, p, companyId, now) };
}
