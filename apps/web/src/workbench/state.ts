import { createContext, useContext } from 'react';
import type { AutopilotDashboard, ProspectPoolItem, ProcurementFinding } from '@firefly/shared';

export type Contact = {
  fullName: string;
  jobTitle?: string;
  email?: string;
  linkedinUrl?: string;
  facebookUrl?: string;
  whatsapp?: string;
  verificationStatus?: string;
  sourceUrl?: string;
};
import { CUSTOMER_STAGES, normalizeCustomerStage } from '@firefly/shared';

export type Buyer = {
  id: string;
  legalName: string;
  countryCode: string;
  domain?: string;
  buyerType: string;
  contacts: Contact[];
  salesProducts?: { product: string; route: string; next: string; reviewAt?: string; previous?: string }[];
  checks?: {
    basis?: string;
    decisionChain?: import('@firefly/shared').DecisionChain;
    switchboards?: { address: string; source: string; checkedAt: string; usage: string }[];
    access?: { label: string; url: string; checkedAt: string }[];
    missing?: string[];
    strategy?: string;
    commercialEntry?: import('@firefly/shared').CommercialEntry;
    stakeholders?: { name: string; role: string; area: string; source?: string }[];
    reportId: string;
    product: string;
    checkedAt?: string;
    stage: string;
    reason: string;
    source?: string;
    demand: string;
    people: { name: string; area?: string; role: string; source?: string; checkedAt?: string; employment?: string; mail: string }[];
  }[];
  procurement?: ProcurementFinding[];
  status: string;
  sourceLeadId?: string;
  source?: string;
  importStage?: string;
  importNote?: string;
  tags?: string[];
  nextAction?: string;
  nextActionAt?: string;
  restriction?: string;
  customerId?: string;
  jobId?: string;
  frontierKey?: string;
  product?: string;
  modelMode?: string;
  identityPending?: boolean;
  score?: number;
  /** 批次 B（方案 4.3）：服务端统一资格状态——四入口同一份事实。 */
  qualificationStatus?: string;
  qualificationLabel?: string;
  /** FE-09④：锚定链保证的需求研判与逐字证据摘录，缺失即无证据（获客页留空）。 */
  aiDemandReason?: string;
  aiEvidenceQuote?: string;
  isExercise?: boolean;
  lei?: string;
  /** F5：Stage-2 深抓完成时间——联系方式列「未深抓/已深抓未公开」分态的判定事实。 */
  enrichedAt?: string;
  /** F4：官网公开电话/Zalo 号码（越南等电话文化市场主联络通道）。 */
  discoveredPhones?: string[];
  websiteVerifiedAt?: string;
  sourceCount?: number;
  evidence?: {
    claim: string;
    sourceExcerpt?: string;
    sourceUrl?: string;
    sourceTitle?: string;
    verifiedAt?: string;
    publishedAt?: string;
  }[];
};
export type Snapshot = {
  company: { id: string; name: string; industry?: string; website?: string };
  customers: Buyer[];
  channels: { id?: string; customerId: string; type: string; address: string; verificationStatus: string; sourceUrl?: string }[];
  conversations: { customerId: string; lastMessageAt: string; state: string; channel: string; preview: string }[];
  leadTotal: number;
  leads: Buyer[];
  pools: { key: string; product: string; items: ProspectPoolItem[] }[];
  opportunities: { customerId: string; title: string; status: string }[];
  facts: { category: string; claimText: string; product?: string; evidenceSourceId?: string }[];
  sources: { id: string; kind: string; title: string; status: string }[];
  quotes: {
    id: string;
    customerId: string;
    revision: number;
    term: string;
    currency: string;
    total: string;
    createdAt: string;
    simulation?: boolean;
  }[];
  orders: { shipped?: boolean; customerId: string; orderNumber: string; total: string; currency: string }[];
  salesLoop?: {
    unlocks: {
      block: string;
      action: string;
      link: string;
      count: number;
      customers: number;
      candidates: number;
      sample: string[];
      product?: string;
      country?: string;
    }[];
    outcomes: { basis: string; sent: number; replied: number; bounced: number; opportunities: number; won: number }[];
  };
};
export const verified = (value?: string) => value === 'VERIFIED' || value === 'OPERATOR_CONFIRMED';
export function candidates(data: Snapshot): Buyer[] {
  const collected = new Map(data.customers.map((c) => [c.sourceLeadId, c.id]));
  const combined: Buyer[] = [
    ...data.leads.map((l) => ({ ...l, customerId: collected.get(l.id) })),
    ...data.pools.flatMap((group) =>
      group.items
        .filter((item) => item.status !== 'DISMISSED')
        .map((item) => ({
          id: item.id,
          lei: item.lei,
          websiteVerifiedAt: item.httpAlive === true ? item.enrichedAt : undefined,
          customerId: item.customerId,
          frontierKey: group.key,
          product: group.product,
          legalName: item.legalName,
          domain: item.domain,
          countryCode: item.countryCode,
          buyerType: item.aiBuyerCategory || item.buyerRole || item.sliceLabel,
          status: item.status,
          // 批次 B（方案 4.3）：分数以服务端统一资格视图为准——未研判 displayScore 为 null 不显示百分比；
          // 服务端未下发 qualification 的旧版响应回退裸分（兼容期，随部署推进自然消亡）
          score: item.qualification ? (item.qualification.displayScore ?? undefined) : item.matchScore,
          qualificationStatus: item.qualification?.status,
          qualificationLabel: item.qualification?.labelZh,
          evidence: [
            {
              sourceExcerpt: item.evidenceExcerpt,
              claim: item.evidenceExcerpt || item.summary,
              sourceUrl: item.sourceUrl,
              sourceTitle: item.sourceName,
            },
          ],
          nextAction: item.aiOutreachAngle,
          enrichedAt: item.enrichedAt,
          discoveredPhones: item.discoveredPhones,
          // 决策人优先上桌：结构化联系人（姓名+职位）在前，未被覆盖的裸邮箱殿后作「公开邮箱」——
          // 深抓/调查发现树名树姓的采购决策人必须在获客表即所见，而非入池后才浮现。
          contacts: (() => {
            const people = (item.discoveredContacts ?? [])
              .filter((c) => c.name || c.role)
              .map((c) => ({
                ...(c.kind === 'EMAIL' ? { email: c.value } : {}),
                ...(c.kind === 'WHATSAPP' ? { whatsapp: c.value } : {}),
                fullName: c.name || c.role || '公开联系人',
                ...(c.name && c.role ? { jobTitle: c.role } : {}),
                ...(c.sourceUrl ? { sourceUrl: c.sourceUrl } : {}),
              }));
            const covered = new Set(people.map((c) => c.email?.toLowerCase()).filter(Boolean));
            const bare = (item.discoveredEmails ?? [])
              .filter((email) => !covered.has(email.toLowerCase()))
              .map((email) => ({ email, fullName: '公开邮箱', sourceUrl: item.sourceUrl }));
            return [...people, ...bare];
          })(),
        })),
    ),
  ];
  const groups = new Map<string, Buyer[]>();
  for (const c of combined) {
    const k = JSON.stringify([
      subjectKey(c),
      normalize(c.product),
      c.modelMode === 'fake' || c.modelMode === 'simulated' || !!c.isExercise,
    ]);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(c);
  }
  return Array.from(groups.values()).flatMap((group) => {
    if (group.length === 1) return group;
    // An ambiguous registration or owner is never silently resolved by source order.
    if ([group.map((c) => c.customerId), group.map((c) => c.lei)].some((ids) => new Set(ids.filter(Boolean)).size > 1)) return group;
    const main = group.find((c) => c.customerId) ?? group.find((c) => c.status === 'COLLECTED' || c.status === 'PROMOTED') ?? group[0]!;
    const probe = group.find((c) => c.lei && c.websiteVerifiedAt);
    // F5 合并保留：leads 副本在数组序中优先成为 main 时，pool 副本的深抓事实
    // （frontierKey/enrichedAt/电话）不得随副本丢弃——否则补全入口在深抓型候选上系统性消失。
    const poolish = group.find((c) => c.frontierKey);
    return [
      {
        ...main,
        frontierKey: main.frontierKey ?? poolish?.frontierKey,
        enrichedAt: main.enrichedAt ?? group.map((c) => c.enrichedAt).find(Boolean),
        discoveredPhones: unique(group.flatMap((c) => c.discoveredPhones ?? [])).length
          ? unique(group.flatMap((c) => c.discoveredPhones ?? []))
          : undefined,
        lei: probe?.lei ?? main.lei,
        websiteVerifiedAt: probe?.websiteVerifiedAt ?? main.websiteVerifiedAt,
        sourceCount: group.length,
        evidence: unique(group.flatMap((c) => c.evidence ?? [])),
        procurement: unique(group.flatMap((c) => c.procurement ?? [])),
        contacts: unique(group.flatMap((c) => c.contacts)),
      },
    ];
  });
}
const unique = <T>(rows: T[]) => [...new Map(rows.map((r) => [JSON.stringify(r), r])).values()];
const normalize = (s?: string) => s?.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ') ?? '';
export function subjectKey(c: Buyer) {
  const name = normalize(c.legalName),
    country = normalize(c.countryCode);
  const domain = normalize(c.domain)
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '');
  return name && country && domain ? JSON.stringify([name, country, domain]) : c.customerId || c.id;
}
export function buyerCount(rows: Buyer[]) {
  const groups = new Map<string, Buyer[]>();
  for (const c of rows) {
    const k = JSON.stringify([subjectKey(c), c.modelMode === 'fake' || c.modelMode === 'simulated' || !!c.isExercise]);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(c);
  }
  return [...groups.values()].reduce(
    (n, g) => n + Math.max(1, new Set(g.map((c) => c.customerId).filter(Boolean)).size, new Set(g.map((c) => c.lei).filter(Boolean)).size),
    0,
  );
}
const SAMPLE_SIGNAL = /样品|打样|寄样|\bsamples?\b/i;

/**
 * FE-06：阶段推导统一引用共享五段枚举；存量 importStage 旧写法经 normalize 归一，
 * 样品阶段以导入标注或进行中商机标题的样品信号为据（报价投影无行项，不编造推断）。
 */
export function stage(c: Buyer, data: Snapshot) {
  const imported = normalizeCustomerStage(c.importStage);
  if (
    imported === '已成交复购' ||
    data.orders.some((o) => o.customerId === c.id) ||
    data.opportunities.some((o) => o.customerId === c.id && o.status === 'WON')
  )
    return CUSTOMER_STAGES[4];
  if (
    imported === '样品测试中' ||
    data.opportunities.some((o) => o.customerId === c.id && o.status === 'ACTIVE' && SAMPLE_SIGNAL.test(o.title))
  )
    return CUSTOMER_STAGES[3];
  if (
    imported === '高意向报价' ||
    data.quotes.some((q) => q.customerId === c.id && !q.simulation) ||
    data.opportunities.some((o) => o.customerId === c.id && o.status === 'ACTIVE')
  )
    return CUSTOMER_STAGES[2];
  return imported === '多渠道跟进中' || data.conversations.some((o) => o.customerId === c.id && o.lastMessageAt)
    ? CUSTOMER_STAGES[1]
    : CUSTOMER_STAGES[0];
}
export function buyerKey(c: Buyer) {
  return [c.frontierKey || c.jobId || 'crm', c.id].join(':');
}
export const country = (code: string) => {
  try {
    return new Intl.DisplayNames(['zh-CN'], { type: 'region' }).of(code) || code;
  } catch {
    return code;
  }
};
export type Bench = {
  id: string;
  data?: Snapshot;
  dashboard?: AutopilotDashboard;
  updateDashboard: (value: AutopilotDashboard | null) => void;
  error: string;
  refresh: () => void;
  go: (to: string, prefill?: string, runResearch?: boolean) => void;
  takeResearch?: (key: string, company: string, text: string) => boolean;
  open: (buyer: Buyer, studioTab?: string) => void;
  prospectCount: number;
  loadFailed?: boolean;
  prospects: Buyer[];
  write: boolean;
};
export const Context = createContext<Bench | null>(null);
export function useBench() {
  const b = useContext(Context);
  if (!b) throw new Error('请先进入工作台');
  return b;
}
