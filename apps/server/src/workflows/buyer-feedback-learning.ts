import { inboundText, quoteRequest } from './response-strategy.js';
import { buyerTypeIsUnverified, buyerTypeMatches } from '@firefly/domain';
import type { Principal } from '@firefly/shared';
import type { z } from 'zod';
import { contactPolicies } from '../db/contact-policy.js';
import { domainKey } from '../db/customer-intake.js';
import { confirmedOutreachChannel } from '../db/customer-verification.js';
import { normalizedFactText as normalize } from '../db/profile-facts.js';
import type { Customer, JsonObject, Opportunity, Repository, WorkspaceRecord } from '../db/types.js';
import type { buyerStrategy } from './buyer-feedback.js';

export function buyerIdentity(countryCode: string, legalName: string): string {
  return countryCode + ':' + normalize(legalName).replace(/[^\p{L}\p{N}]+/gu, '');
}

const weights = { replies: 1, qualified: 2, rfqs: 4, opportunities: 5, won: 8, noFit: -3 };
type Signal = keyof typeof weights;
type Example = { countryCode: string; buyerType: string; signal: Signal };
export type BuyerLearning = Omit<Example, 'signal'> &
  Record<Signal, number> & {
    score: number;
    priority: 'PREFER' | 'NEUTRAL' | 'EXCLUDED';
  };
type Scope = {
  product: string;
  countries: Set<string>;
  newest: Map<string, WorkspaceRecord>;
  excludedBuyers: Set<string>;
  strategies: Map<string, z.infer<typeof buyerStrategy>>;
};

export function usableBuyerType(value: string): boolean {
  return value.length <= 150 && !/@|https?:|www\.|[\r\n]|(?:\d[\s()+.-]*){7}/iu.test(value.normalize('NFKC'));
}

function summarize(examples: Iterable<Example>, { strategies, product }: Scope) {
  const groups = new Map<string, BuyerLearning>();
  for (const { countryCode, buyerType, signal } of examples) {
    const key = countryCode + ':' + normalize(buyerType);
    const row: BuyerLearning = groups.get(key) ?? {
      countryCode,
      buyerType,
      score: 0,
      qualified: 0,
      replies: 0,
      rfqs: 0,
      opportunities: 0,
      won: 0,
      noFit: 0,
      priority: 'NEUTRAL',
    };
    row[signal]++;
    row.score += weights[signal];
    groups.set(key, row);
  }
  const learning = [...groups.values()].sort((a, b) => b.score - a.score || a.buyerType.localeCompare(b.buyerType));
  // 人工策略始终排在前面。自动偏好只影响排序，不扩大范围或自动排除整类买家。
  for (const strategy of strategies.values()) {
    strategy.preferBuyerTypes = strategy.preferBuyerTypes.filter(
      (type) => !strategy.excludeBuyerTypes.some((excluded) => buyerTypeMatches(type, excluded)),
    );
  }
  for (const row of learning) {
    const { buyerType, countryCode } = row;
    const strategy = strategies.get(countryCode) ?? { product, countryCode, preferBuyerTypes: [], excludeBuyerTypes: [] };
    const matches = (type: string) => buyerTypeMatches(buyerType, type);
    if (strategy.excludeBuyerTypes.some(matches)) row.priority = 'EXCLUDED';
    else if (strategy.preferBuyerTypes.some(matches)) row.priority = 'PREFER';
    else {
      const strong = row.qualified + row.rfqs + row.opportunities + row.won;
      const positive = strong + row.replies;
      if (strong && positive >= 2 && positive > row.noFit && row.score >= 4 && strategy.preferBuyerTypes.length < 8) {
        row.priority = 'PREFER';
        strategy.preferBuyerTypes.push(buyerType);
        strategies.set(countryCode, strategy);
      }
    }
  }
  return { learning, strategy: [...strategies.values()] };
}

// 拉丁字母、数字型号须完整匹配，避免将 A1 归给 A10。中文允许产品名位于连续语句中。
function productPattern(product: string) {
  const escaped = product.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  return new RegExp('(?<![a-z0-9])' + escaped + '(?![a-z0-9])', 'iu');
}

function origins(customer: Customer) {
  const data = customer.profile['researchOrigins'];
  return Array.isArray(data) ? data.filter((row): row is JsonObject => row && typeof row === 'object') : [];
}

/** 每次读取当前记录重新计算。客户名单、渠道、正文和备注不进入学习汇总。 */
export async function learnFromBuyers(repository: Repository, p: Principal, companyId: string, scope: Scope) {
  const { countries, newest, excludedBuyers } = scope;
  const product = normalize(scope.product);
  const excludedDomains = new Set<string>();
  const examples = new Map<string, Example>();
  const aliases = new Map<string, string>();
  const canonical = (data: JsonObject, key: string) => aliases.get(data['countryCode'] + ':' + data['leadId']) ?? key;
  const result = () => {
    // 历史人工结果也会进入下一轮研究。它们与自动排序共用相同的正向信号限制。
    const positiveBuyers = new Set(
      [...newest].flatMap(([key, { data }]) => {
        const evidence = examples.get(canonical(data, key));
        if (!evidence || evidence.signal === 'noFit' || excludedBuyers.has(key)) return [];
        const strategy = scope.strategies.get(evidence.countryCode);
        return strategy?.excludeBuyerTypes.some((type) => buyerTypeMatches(String(data['buyerType']), type)) ? [] : [key];
      }),
    );
    return { positiveBuyers, excludedDomains, excludedBuyers, ...summarize(examples.values(), scope) };
  };
  if (!countries.size || !product) return result();
  const owned = (row: { tenantId: string; companyId: string }) => row.tenantId === p.tenantId && row.companyId === companyId;
  const [customers, policies, jobs] = await Promise.all([
    repository.listCustomers(p, companyId),
    contactPolicies(repository, p, companyId),
    repository.listCompanyDiscoveryJobs(p, companyId),
  ]);
  const actualJobs = jobs.filter(
    (job) =>
      owned(job) &&
      job.status === 'COMPLETED' &&
      !job.criteria['exercise'] &&
      !['curated-demo', 'simulated', 'fake'].includes(job.modelMode),
  );
  const sources = new Map(
    actualJobs
      .filter((job) => !job.criteria['product'] || normalize(String(job.criteria['product'])) === product)
      .map((job) => [job.id, job]),
  );
  const target = productPattern(product);
  const otherProducts = [...new Set(actualJobs.map((job) => normalize(String(job.criteria['product'] ?? ''))))]
    .filter((name) => name && name !== product && !product.includes(name))
    .map(productPattern);
  const validSource = (data: JsonObject, country: string) => {
    const job = sources.get(String(data['jobId']));
    return (
      job &&
      data['leadId'] &&
      (!data['reportId'] || data['reportId'] === job.marketAnalysisId) &&
      (!Array.isArray(job.criteria['countries']) || job.criteria['countries'].includes(country))
    );
  };
  const candidates = customers.filter((customer) => owned(customer) && countries.has(customer.countryCode));
  const domainOwners = new Map<string, Set<string>>();
  const restricted = new Set<string>();
  for (const customer of candidates) {
    const id = buyerIdentity(customer.countryCode, customer.legalName);
    const host = domainKey(customer.domain);
    if (host) {
      const owners = domainOwners.get(host) ?? new Set();
      owners.add(id);
      domainOwners.set(host, owners);
    }
    const paused = customer.status === 'NURTURING' && customer.nextActionAt && Date.parse(customer.nextActionAt) > Date.now();
    if (policies.blocked.has(customer.id) || paused) {
      excludedBuyers.add(id);
      if (host) excludedDomains.add(host);
    }
    if (customer.status === 'DISQUALIFIED') excludedBuyers.add(id);
    const quality = customer.profile['sourceQuality'] as JsonObject | undefined;
    if (
      customer.profile['sourceType'] === 'EXERCISE' ||
      customer.profile['dataStatus'] === 'CURATED_DEMO' ||
      quality?.['identity'] === 'TO_CONFIRM' ||
      host.endsWith('.invalid')
    )
      restricted.add(id);
    // 同一线索改名后仍继承原来的人工判断。相同域名可能属于多个法人，不能直接据此合并。
    if (customer.sourceLeadId) aliases.set(customer.countryCode + ':' + customer.sourceLeadId, id);
  }
  for (const [host, owners] of domainOwners) if (owners.size > 1) excludedDomains.delete(host);
  for (const [key, { data }] of newest) {
    const id = canonical(data, key);
    if (excludedBuyers.has(key)) excludedBuyers.add(id);
    if (data['outcome'] === 'BAD_CONTACT') restricted.add(id);
  }
  const record = (id: string, countryCode: string, buyerType: string, signal: Signal) => {
    if (restricted.has(id) || (excludedBuyers.has(id) && signal !== 'noFit')) return;
    if (buyerTypeIsUnverified(buyerType) || !usableBuyerType(buyerType)) return;
    const previous = examples.get(id);
    if (!previous || weights[signal] > weights[previous.signal]) examples.set(id, { countryCode, buyerType, signal });
  };
  for (const [key, { data }] of newest) {
    const id = canonical(data, key);
    if (excludedBuyers.has(id)) excludedBuyers.add(key);
    const country = String(data['countryCode']);
    if (!validSource(data, country) || typeof data['buyerType'] !== 'string') continue;
    const outcome = data['outcome'];
    if (outcome === 'RFQ' || outcome === 'QUALIFIED' || outcome === 'NO_FIT') {
      record(id, country, data['buyerType'], outcome === 'RFQ' ? 'rfqs' : outcome === 'QUALIFIED' ? 'qualified' : 'noFit');
    }
  }
  const eligible = new Map(
    candidates.flatMap((customer) => {
      const id = buyerIdentity(customer.countryCode, customer.legalName);
      if (excludedBuyers.has(id) || restricted.has(id) || !['READY_FOR_OUTREACH', 'ACTIVE', 'NURTURING'].includes(customer.status))
        return [];
      const history = origins(customer);
      const linked = history.filter(
        (row) =>
          row['countryCode'] === customer.countryCode &&
          normalize(String(row['product'] ?? '')) === product &&
          validSource(row, customer.countryCode),
      );
      if (!linked.length && (history.length || customer.profile['sourceType'] !== 'OWN')) return [];
      const ambiguous = history.length !== linked.length;
      // 自有客户及多产品客户必须在正文或人工确认的商机中明确提及本产品。不能仅凭国家猜测。
      const attributable = (text: string) => {
        if (otherProducts.some((pattern) => pattern.test(text))) return false;
        return (linked.length > 0 && !ambiguous) || target.test(text);
      };
      return [[customer.id, { customer, id, attributable }] as const];
    }),
  );
  if (!eligible.size) return result();
  const conversations = (await repository.listConversations(p, companyId)).filter(
    (c) => owned(c) && eligible.has(c.customerId) && c.latestInboundAt,
  );
  if (!conversations.length) return result();
  const [channels, messages, opportunities] = await Promise.all([
    repository.listCompanyChannels(p, companyId),
    repository.listRecentConversationMessages(
      p,
      conversations.map((c) => c.id),
      12,
    ),
    repository.listOpportunities(p, companyId),
  ]);
  const verified = new Map(
    channels
      .filter((channel) => owned(channel) && confirmedOutreachChannel(channel) && !channel.address.toLowerCase().endsWith('.invalid'))
      .map((channel) => [channel.id, channel]),
  );
  const byConversation = new Map<string, Opportunity[]>();
  for (const opportunity of opportunities) {
    if (
      !owned(opportunity) ||
      !opportunity.demandConfirmed ||
      !opportunity.customerWillingNextStep ||
      ['simulated', 'curated-demo', 'fake'].includes(opportunity.modelMode)
    )
      continue;
    const list = byConversation.get(opportunity.conversationId) ?? [];
    list.push(opportunity);
    byConversation.set(opportunity.conversationId, list);
  }
  for (const conversation of conversations) {
    const { customer, id, attributable } = eligible.get(conversation.customerId)!;
    const opportunity = byConversation
      .get(conversation.id)
      ?.filter((item) => item.customerId === customer.id && attributable(normalize(item.title + ' ' + item.demandSummary)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (opportunity && ['LOST', 'ON_HOLD'].includes(opportunity.status)) {
      // 已失单或暂挂时，不让同一客户更早的合格标记继续提高排序。
      if ((newest.get(id)?.updatedAt ?? '') <= opportunity.updatedAt) examples.delete(id);
      continue;
    }
    // 回复一句“收到”不应抹掉前一封询盘。倒序读取，遇到拒绝或无法核实的来信便停止回看。
    const recent = messages.get(conversation.id)?.messages ?? [];
    for (const inbound of recent.filter((message) => message.direction === 'INBOUND').reverse()) {
      if (
        !owned(inbound) ||
        inbound.conversationId !== conversation.id ||
        inbound.customerId !== customer.id ||
        !['MANUAL_IMPORT', 'ZOHO_API_SYNC', 'IMAP_SYNC', 'WHATSAPP_CLOUD'].includes(inbound.origin) ||
        !(Date.parse(inbound.occurredAt) <= Date.now())
      )
        break;
      const channel = verified.get(inbound.channelId);
      if (!channel || channel.customerId !== customer.id || channel.type !== inbound.channelType) break;
      if (inbound.origin === 'WHATSAPP_CLOUD' && (channel.type !== 'WHATSAPP' || !inbound.externalReference?.startsWith('wa:'))) break;
      if (inbound.origin === 'IMAP_SYNC' && (channel.type !== 'EMAIL' || !inbound.externalReference?.startsWith('imap:'))) break;
      if (inbound.origin === 'ZOHO_API_SYNC' && (channel.type !== 'EMAIL' || !inbound.externalReference?.startsWith('zoho:'))) break;
      const own = inboundText(inbound.originalText);
      if (!own) break;
      if (opportunity && ['ACTIVE', 'WON'].includes(opportunity.status)) {
        record(id, customer.countryCode, customer.buyerType, opportunity.status === 'WON' ? 'won' : 'opportunities');
        break;
      }
      if (!attributable(own)) continue;
      record(id, customer.countryCode, customer.buyerType, quoteRequest.test(own) ? 'rfqs' : 'replies');
    }
  }
  return result();
}
