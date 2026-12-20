import {
  buyerNext,
  buyerStage,
  buyerStages,
  type SupplyCandidate,
  type SupplyTrace,
  type Principal,
  type ProcurementWatch,
  AppError,
} from '@firefly/shared';
import { createHash } from 'node:crypto';
import type { Customer, CustomerChannel, Repository, Claim, Opportunity } from '../db/types.js';
import { linkedProducts, normalizedFactText as norm } from '../db/profile-facts.js';
import { domainKey } from '../db/customer-intake.js';
import { commercialReadiness, profileProducts } from './profile-readiness.js';
import { researchState } from './business-state.js';
import { supplyView } from './supply-chain.js';
import { familyOf, relatedProduct } from './commercial-entry.js';

export type SalesContext = {
  blockedCountries?: string[];
  explorationCountries?: string[];
  outcomes?: (Partial<Pick<Opportunity, 'id'>> &
    Pick<Opportunity, 'customerId' | 'status' | 'title' | 'demandSummary' | 'lostReason' | 'updatedAt'>)[];
  registered?: { product: string; country: string }[];
  facts: Claim[];
  targets: { product: string; country: string; reportId: string }[];
  eligible?: { product: string; country: string; reportId: string }[];
  traces: SupplyTrace[];
};
export async function salesContext(repo: Repository, p: Principal, companyId: string): Promise<SalesContext> {
  const [state, sources, watches, outcomes] = await Promise.all([
    researchState(repo, p, companyId),
    repo.listSourceIndex(p, companyId),
    repo.listWorkspaceRecords(p, companyId, 'PROCUREMENT_WATCH'),
    repo.listOpportunities(p, companyId),
  ]);
  const ids = new Set(
    sources.filter((s) => s.status === 'READY' && !['case-index', '客户研究', '项目与报价'].includes(s.kind)).map((s) => s.id),
  );
  const targets = state.progress.markets.flatMap((m) => m.active.map((country) => ({ product: m.product, country, reportId: m.reportId })));
  const eligible = state.progress.markets
    .filter((m) => m.current)
    .flatMap((m) => m.eligible.map((country) => ({ product: m.product, country, reportId: m.reportId })));
  const raw = watches.flatMap((row) => {
    const watch = row.data as ProcurementWatch;
    return [...(watch.history ?? []), ...(watch.supply ?? [])]
      .filter((t) => t.reportId === row.recordKey)
      .map((t) => ({ ...t, stale: !!t.stale || !['ACTIVE', 'COMPLETED'].includes(watch.status) }));
  });
  return {
    blockedCountries: state.blockedCountries,
    explorationCountries: state.globalActiveCountries,
    outcomes: outcomes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    registered: state.targets.map((t) => ({ country: String(t.data['countryCode'] ?? ''), product: String(t.data['product'] ?? '') })),
    facts: state.facts.filter((f) => ids.has(f.evidenceSourceId ?? '')),
    targets,
    eligible,
    traces: raw.length ? await supplyView(repo, p, companyId, raw) : [],
  };
}

export type SalesTender = { noticeId: string; title: string; url: string; deadline: string; owner: string };
export type SalesEvidence = { basis: string[]; tenders: SalesTender[] };
export type SalesBlock =
  | 'MARKET_BLOCKED'
  | 'CUSTOMER_EXCLUDED'
  | 'CUSTOMER_VERIFYING'
  | 'PRODUCT_UNCLEAR'
  | 'MARKET_NOT_CONFIRMED'
  | 'OPPORTUNITY_ON_HOLD'
  | 'IDENTITY_CONFLICT'
  | 'DEMAND_CONFLICT'
  | 'SELLER_EVIDENCE_GAP'
  | 'RESEARCH_HOLD'
  | 'RFQ_INCOMPLETE'
  | 'MARKET_RESEARCH_OUTDATED'
  | 'PROFILE_NOT_READY'
  | 'OUTCOME_NURTURE';
export type SalesDecision = {
  route: 'HOLD' | 'REVIEW' | 'PROSPECT' | 'RFQ' | 'NURTURE';
  reason: string;
  block?: SalesBlock;
  address?: string;
  product?: string;
  evidence?: SalesEvidence;
};
type BuyerIdentity = Pick<Customer, 'legalName' | 'countryCode' | 'domain' | 'profile'>;
// 只归一常见法律形式和排版，保留集团、分支和法律形式本身。
export function companyKey(name: string) {
  return norm(name)
    .replace(/\b(limited|ltd)\b/g, 'ltd')
    .replace(/\bincorporated\b/g, 'inc')
    .replace(/\bcorporation\b/g, 'corp')
    .replace(/\bcompany\b/g, 'co')
    .replace(/[\s.,，。·、()（）]+/gu, '');
}
function sameName(a: string, b: string) {
  return !!companyKey(a) && companyKey(a) === companyKey(b);
}
function matchingBuyers(ctx: SalesContext, customer: BuyerIdentity) {
  const linked = linkedProducts(customer);
  const country = customer.countryCode;
  return ctx.traces.flatMap((t) =>
    t.candidates
      .filter(
        (c) =>
          (c.country ?? t.country) === country &&
          (sameName(c.company, customer.legalName) ||
            (!!domainKey(customer.domain) && domainKey(c.website) === domainKey(customer.domain))) &&
          (!linked.length || linked.some((l) => relatedProduct(t.product, l))),
      )
      .map((c) => ({ t, c })),
  );
}

// 每个市场版本单独展示，不拼接同名主体、其他产品或不同项目的需求和联系人。
export function purchaseChecks(ctx: SalesContext, customer: BuyerIdentity) {
  const domain = domainKey(customer.domain);
  return matchingBuyers(ctx, customer).map(({ t, c }) => {
    const active =
      !ctx.blockedCountries?.includes(customer.countryCode) &&
      !t.stale &&
      ctx.targets.some((m) => m.country === customer.countryCode && relatedProduct(t.product, m.product));
    const same = sameName(c.company, customer.legalName) && !!domain && c.identityChecked && domainKey(c.website) === domain;
    const trusted = active && same && buyerStage(c) !== 'HOLD';
    const people = trusted ? (c.buyerLink?.people ?? []) : [];
    const stage = buyerStage(c, !trusted);
    const evidence = c.buyerLink?.evidenceUrl;
    return {
      reportId: t.reportId,
      product: t.product,
      checkedAt: t.checkedAt,
      stage: buyerStages[stage],
      reason: !active ? '市场或采购记录已失效，请重新核实' : !same ? '核对客户官网和买方主体' : buyerNext(c),
      source: trusted ? evidence : undefined,
      basis:
        trusted && c.buyerLink
          ? {
              RFQ: '公开询价',
              INQUIRY: '客户询盘',
              TRADE: '历史交易',
              IMPORT_LIST: '品类进口名录',
              SOURCING: '外采信号',
              ENTRY: '供应商入口',
              NONE: '暂无外采证明',
            }[c.buyerLink.evidence]
          : '待核验',
      // 总机与公共邮箱仅提供出处和转接路径，不用于挑选采购人或决定自动触达。
      decisionChain: trusted ? c.decisionChain : undefined,
      switchboards: trusted
        ? (c.findings ?? [])
            .flatMap((f) => {
              if (
                !['COMPANY_EMAIL', 'PUBLIC_INBOX'].includes(f.kind) ||
                f.purpose ||
                !f.email ||
                f.countryCode !== customer.countryCode ||
                f.mx !== 'FOUND' ||
                f.email.trim().toLowerCase().split('@')[1] !== domain ||
                domainKey(f.sourceUrl) !== domain ||
                domainKey(f.anchorUrl) !== domain ||
                !(Date.parse(f.checkedAt) <= Date.now() && Date.parse(f.checkedAt) >= Date.now() - 7 * 86400000)
              )
                return [];
              return [{ address: f.email, source: f.sourceUrl, checkedAt: f.checkedAt, usage: '仅供核对转接部门，尚未验证收件或采购权限' }];
            })
            .slice(0, 3)
        : [],
      access: trusted
        ? (c.supplierPages ?? [])
            .filter(
              (page) =>
                domainKey(page.url) === domain &&
                Date.parse(page.checkedAt) <= Date.now() &&
                Date.parse(page.checkedAt) >= Date.now() - 7 * 86400000,
            )
            .map(({ label, url, checkedAt }) => ({ label, url, checkedAt }))
        : [],
      missing: trusted ? (c.review?.missing ?? []) : [],
      reviewAt: trusted
        ? (c.commercialEntry?.reviewAt ??
          c.opportunity?.reviewAt ??
          (c.purchases?.cycle?.state !== 'EXPIRED' ? c.purchases?.cycle?.reviewAt : undefined))
        : undefined,
      commercialEntry: trusted ? c.commercialEntry : undefined,
      strategy: trusted ? c.opportunity?.next : undefined,
      stakeholders: trusted
        ? (c.buyerLink?.team ?? []).map((m) => ({ name: m.name, role: m.role, source: m.sourceUrl, area: responsibility(m.role) }))
        : [],
      demand:
        trusted && c.review?.demand === 'CURRENT'
          ? '有在期依据'
          : trusted && (c.buyerLink?.evidence === 'IMPORT_LIST' || c.review?.demand === 'HISTORY')
            ? '仅历史记录'
            : '待核验',
      people: people.map((person) => ({
        area: responsibility(person.role),
        name: person.name,
        role: person.role,
        source: person.sourceUrl,
        checkedAt: person.checkedAt,
        employment: person.job === 'CORROBORATED' ? '任职有交叉依据' : person.job === 'LISTED' ? '公开列名' : '任职待复核',
        mail: {
          REPLIED: '有本人回复',
          CHECKED: '技术核验通过，收件待核',
          DOMAIN: '仅域名可收信',
          RISK: '有风险，暂停使用',
          NO_ADDRESS: '具名邮箱待核验',
        }[person.mail],
      })),
    };
  });
}

const EVIDENCE_BASIS_ORDER = ['历史交易', '历史投标/授标', '品类进口名录', '外采信号', '供应商入口', '历史采购记录'];
function evidenceBasis(c: SupplyCandidate): string[] {
  const basis: string[] = [];
  const linkEvidence = c.buyerLink?.evidence;
  if (linkEvidence === 'TRADE') basis.push('历史交易');
  else if (linkEvidence === 'IMPORT_LIST') basis.push('品类进口名录');
  else if (linkEvidence === 'SOURCING') basis.push('外采信号');
  else if (linkEvidence === 'ENTRY') basis.push('供应商入口');
  const kind = c.commercialEntry?.kind;
  if (kind === 'BID' || kind === 'AWARD') basis.push('历史投标/授标');
  else if (kind === 'CONTRACT' || kind === 'REPLENISH') basis.push('历史交易');
  else if (kind === 'ACCESS') basis.push('供应商入口');
  for (const row of c.purchases?.rows ?? []) {
    if (row.origin === 'DOCUMENT') continue;
    if (row.kind === 'AWARD') basis.push('历史投标/授标');
    else if (row.period) basis.push('品类进口名录');
    else if ((row.kind === 'CONTRACT' || row.kind === 'SHIPMENT') && row.scope === 'PRODUCT') basis.push('历史交易');
  }
  for (const e of c.evidence ?? []) if (e.origin === 'PUBLIC' || e.origin === 'REFERENCE') basis.push('历史投标/授标');
  if (!basis.length && c.review?.demand === 'HISTORY') basis.push('历史采购记录');
  return basis;
}
function salesTenders(ctx: SalesContext, customer: BuyerIdentity, product: string, now: Date): SalesTender[] {
  const today = now.toISOString().slice(0, 10);
  const tenders = new Map<string, SalesTender>();
  for (const t of ctx.traces) {
    if (t.stale || t.country !== customer.countryCode || !relatedProduct(t.product, product)) continue;
    if (sameName(t.buyer ?? '', customer.legalName)) continue;
    for (const d of t.demands ?? []) {
      const deadline = String(d.deadline ?? '').slice(0, 10);
      if (Number.isNaN(Date.parse(deadline)) || deadline < today || tenders.has(d.noticeId)) continue;
      tenders.set(d.noticeId, { noticeId: d.noticeId, title: d.title || d.noticeId, url: d.url ?? '', deadline, owner: t.buyer ?? '' });
    }
  }
  return [...tenders.values()].sort((a, b) => a.deadline.localeCompare(b.deadline) || a.noticeId.localeCompare(b.noticeId)).slice(0, 3);
}
export function salesDraftHint(decision: SalesDecision): string {
  if (decision.route === 'RFQ') return '先核对项目条件和范围，不承诺投标或报价。';
  let hint = '只了解需求，不得声称对方正在采购。';
  const basis = decision.evidence?.basis;
  if (basis?.length) hint += ' 可以说明我方从公开记录了解到对方有' + basis.join('、') + '，但不得据此推断当前需求。';
  const tenders = decision.evidence?.tenders;
  if (tenders?.length)
    hint +=
      ' 可以提及公开招标' +
      tenders.map((t) => '「' + t.title.slice(0, 80) + '」（' + (t.owner ? t.owner + '，' : '') + '截止 ' + t.deadline + '）').join('、') +
      '，询问对方是否参与以及需要哪些型号；不得声称我方产品已满足该项目规格，也不得声称对方参与投标或负责该项目。';
  return hint;
}
// 买方证据随产品族流向已确认系列；映射不到目标时保留原标签。
export function projectProducts(ctx: SalesContext, country: string, products: string[]): string[] {
  const out = products.flatMap((p) => {
    const mapped = ctx.targets.filter((m) => m.country === country && familyOf(p, m.product)).map((m) => norm(m.product));
    return mapped.length ? mapped : [norm(p)];
  });
  return [...new Set(out)];
}
export function decideSales(ctx: SalesContext, customer: Customer, now: Date = new Date()): SalesDecision {
  const linked = linkedProducts(customer);
  const country = customer.countryCode;
  const candidates = matchingBuyers(ctx, customer);
  const products = new Set(
    projectProducts(
      ctx,
      country,
      linked.length ? linked : candidates.length ? candidates.map(({ t }) => norm(t.product)) : profileProducts(ctx.facts).map(norm),
    ),
  );
  const review = (reason: string, block: SalesBlock, product?: string): SalesDecision => ({ route: 'REVIEW', reason, block, product });
  const hold = (reason: string, block: SalesBlock, product?: string): SalesDecision => ({ route: 'HOLD', reason, block, product });
  if (ctx.blockedCountries?.includes(country)) return hold('该国家已暂停或排除，请先在全球市场核对授权', 'MARKET_BLOCKED');
  if (customer.status === 'DISQUALIFIED') return hold('客户已排除', 'CUSTOMER_EXCLUDED');
  if (candidates.some(({ c }) => c.excludedByRule)) return hold('该客户在排除、暂缓或限制联系名单中，请核对后再联系', 'CUSTOMER_EXCLUDED');
  if (products.size !== 1)
    return candidates.length
      ? hold('请核对本次采购对应的产品和项目', 'PRODUCT_UNCLEAR')
      : review('先明确本次开发的产品或服务', 'PRODUCT_UNCLEAR');
  const product = [...products][0]!;
  const targets = ctx.targets.filter((m) => norm(m.product) === product && m.country === country);
  const matches = candidates.filter(({ t }) => t.country === country && relatedProduct(t.product, product));
  if (!targets.length && ctx.explorationCountries?.includes(country)) {
    const eligible = ctx.eligible?.some((t) => t.country === country && norm(t.product) === product);
    return hold(
      country +
        ' 已选。' +
        (eligible ? '请确认「' + product + '」的开发范围。' : '请为「' + product + '」补查或更新该国市场依据，完成后确认开发范围。'),
      eligible ? 'MARKET_NOT_CONFIRMED' : 'MARKET_RESEARCH_OUTDATED',
      product,
    );
  }
  if ((ctx.registered?.some((m) => norm(m.product) === product && m.country === country) || candidates.length) && !targets.length) {
    if (ctx.eligible && !ctx.eligible.some((e) => e.country === country && relatedProduct(e.product, product)))
      return hold('该国家的市场研究已失效或未覆盖本产品，请先更新研究', 'MARKET_RESEARCH_OUTDATED', product);
    return hold('目标市场未启用或依据已变化，请重新确认', 'MARKET_NOT_CONFIRMED', product);
  }
  if (customer.status === 'VERIFYING') return review('客户核验未完成，完成核验后采购证据即可生效', 'CUSTOMER_VERIFYING', product);
  const outcome = latestOutcome(ctx, customer, product);
  if (outcome?.status === 'ON_HOLD') return hold('商机已暂停，核对客户约定后再继续', 'OPPORTUNITY_ON_HOLD', product);
  if (outcome?.status === 'LOST' || outcome?.status === 'WON') {
    const newRequest = matches.some(
      ({ t, c }) => !t.stale && buyerStage(c) === 'FIRST' && t.demands?.some((d) => d.url === c.buyerLink?.evidenceUrl),
    );
    if (!newRequest) return { route: 'NURTURE', product, reason: outcomeAction(outcome), block: 'OUTCOME_NURTURE' };
  }
  const readiness = commercialReadiness(ctx.facts, product, !!targets.length, false);
  const active = matches.filter(({ t }) => !t.stale);
  const consistent = ({ c }: { c: SupplyCandidate }) =>
    sameName(c.company, customer.legalName) && !(c.website && customer.domain && domainKey(c.website) !== domainKey(customer.domain));
  const valid = active.filter(consistent);
  if (active.some((m) => !consistent(m) && ['FIRST', 'DEMAND', 'REPLIED'].includes(buyerStage(m.c))))
    return hold('名称或官网不一致，请核对买方主体及分支机构', 'IDENTITY_CONFLICT', product);
  const explicitConflict = valid.find(({ c }) => c.review?.demand === 'CONFLICT');
  if (explicitConflict) return hold('发现暂不采购或相互冲突的证据，请复核范围', 'DEMAND_CONFLICT', product);
  const blocked = valid.find(({ c }) => buyerStage(c) === 'HOLD');
  if (blocked)
    return hold(
      buyerNext(blocked.c) || '采购证据存在冲突',
      blocked.c.sourcingReview?.sellerReady === false ? 'SELLER_EVIDENCE_GAP' : 'RESEARCH_HOLD',
      product,
    );
  const demand = valid.filter(({ c }) => ['FIRST', 'DEMAND', 'REPLIED'].includes(buyerStage(c)));
  if (demand.length) {
    const checked = demand.filter(({ c }) => buyerStage(c) === 'FIRST');
    if (!checked.length) return hold(buyerNext(demand[0]!.c) || '核对项目和负责人', 'RFQ_INCOMPLETE', product);
    if (demand.length !== 1) return hold('存在多个采购项目，请按项目分别核对负责人和联系方式', 'RFQ_INCOMPLETE', product);
    const host = domainKey(customer.domain);
    if (!host || checked.some(({ c }) => domainKey(c.website) !== host))
      return hold('买方官网与客户域名不一致，请核对主体', 'RFQ_INCOMPLETE', product);
    const emails = new Set(
      checked.flatMap(({ c }) =>
        c.buyerLink!.people.filter((p) => p.mail === 'CHECKED' && p.email).map((p) => p.email!.trim().toLowerCase()),
      ),
    );
    const address = [...emails][0];
    if (emails.size !== 1 || !address || address.split('@')[1] !== host)
      return hold('请确认本次项目的唯一采购负责人和工作邮箱', 'RFQ_INCOMPLETE', product);
    if (!readiness.outreach) return hold(readiness.next, 'PROFILE_NOT_READY', product);
    return { route: 'RFQ', address, product, reason: '在期需求与负责人邮箱已关联，请复核项目授权并审批首封' };
  }
  if (valid.length) {
    if (!readiness.outreach) return review(readiness.next, 'PROFILE_NOT_READY', product);
    const basis = EVIDENCE_BASIS_ORDER.filter((b) => valid.some(({ c }) => evidenceBasis(c).includes(b)));
    if (basis.length)
      return {
        route: 'PROSPECT',
        product,
        evidence: { basis, tenders: salesTenders(ctx, customer, product, now) },
        reason: '有' + basis.join('、') + '的公开记录，可主动联系。只询问采购意向，不得声称客户正在采购',
      };
  }
  if (!readiness.outreach) return review(readiness.next, 'PROFILE_NOT_READY', product);
  return { route: 'PROSPECT', product, reason: '主动开发。只询问采购意向，不得声称客户正在采购' };
}
export function chooseSalesChannel(decision: SalesDecision, channels: CustomerChannel[], priorId?: string) {
  const available = channels.filter((c) => c.type === 'EMAIL' && ['OPERATOR_CONFIRMED', 'VERIFIED'].includes(c.verificationStatus));
  if (priorId) return available.find((c) => c.id === priorId && (!decision.address || c.address.trim().toLowerCase() === decision.address));
  if (decision.address) return available.find((c) => c.address.trim().toLowerCase() === decision.address);
  return available.length === 1 ? available[0] : undefined;
}
export function assertSalesRecipient(decision: SalesDecision, address: string) {
  if (decision.route === 'HOLD' || decision.route === 'NURTURE') throw new AppError(409, 'SALES_REVIEW_REQUIRED', decision.reason);
  if (decision.address && address.trim().toLowerCase() !== decision.address)
    throw new AppError(409, 'PROCUREMENT_RECIPIENT_CHANGED', '本次采购的负责人或地址已变化，请重新核对');
}

function responsibility(title: string = '') {
  if (/采购|寻源|sourc|procur|buyer|purchas|compras|achat|einkauf/i.test(title)) return '采购';
  if (/技术|工程|研发|engineer|technical|quality|研发|cto\b/i.test(title)) return '技术与验收';
  if (/财务|预算|finance|budget|cfo\b/i.test(title)) return '财务';
  if (/项目|运营|project|operations/i.test(title)) return '项目与使用';
  if (/总经理|总裁|ceo\b|managing director/i.test(title)) return '管理';
  return '职责待核';
}
export function productMention(text: string, product: string) {
  const literal = norm(product).replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
  return !!literal && new RegExp('(?<![a-z0-9_-])' + literal + '(?![a-z0-9_-])', 'iu').test(norm(text));
}
function latestOutcome(ctx: SalesContext, c: Customer, product: string) {
  if (!c.id || !product) return;
  return ctx.outcomes?.find((o) => o.customerId === c.id && productMention(o.title + ' ' + o.demandSummary, product));
}
function outcomeAction(o: NonNullable<SalesContext['outcomes']>[number]) {
  if (o.status === 'WON') return '已有成交，先核对履约、验收和复购窗口';
  if (/价格|预算|price|budget|cost/i.test(o.lostReason ?? '')) return '上次因价格或预算失单，先核实数量、费用口径及新预算窗口';
  if (/规格|技术|认证|spec|certif|technical/i.test(o.lostReason ?? '')) return '上次存在技术或准入差距，先核对新规格及可证明的改进';
  return '已失单，复盘原因，出现新采购信号后再评估';
}
export function customerSalesPlan(ctx: SalesContext, customer: Customer, now: Date = new Date()) {
  const checks = purchaseChecks(ctx, customer);
  const links = linkedProducts(customer);
  const names = projectProducts(
    ctx,
    customer.countryCode,
    links.length ? links : checks.length ? checks.map((x) => norm(x.product)) : profileProducts(ctx.facts).map(norm),
  );
  const decision = decideSales(ctx, customer, now);
  const products = names.map((product) => {
    const row =
      names.length === 1
        ? decision
        : decideSales(
            ctx,
            {
              ...customer,
              profile: { ...customer.profile, linkedProducts: [product], researchOrigins: [], aiLinkedProducts: [] },
            },
            now,
          );
    const reviewAt = checks
      .filter((check) => norm(check.product) === product)
      .flatMap((check) => (check.reviewAt ? [check.reviewAt] : []))
      .sort()[0];
    const o = latestOutcome(ctx, customer, product);
    return {
      product: ctx.targets.find((t) => norm(t.product) === product)?.product ?? product,
      route: row.route,
      next: row.reason,
      reviewAt,
      previous: o && ['WON', 'LOST'].includes(o.status) ? outcomeAction(o) : undefined,
    };
  });
  return { decision, checks, products };
}
export function salesBasis(ctx: SalesContext, customer: Customer, decision: SalesDecision, channel: CustomerChannel) {
  const proof = matchingBuyers(ctx, customer)
    .filter(({ t }) => !t.stale)
    .map(({ t, c }) =>
      JSON.stringify([
        t.reportId,
        t.product,
        c.company,
        c.website,
        c.review?.demand,
        c.buyerLink?.evidence,
        c.buyerLink?.evidenceUrl,
        t.demands?.map((d) => [d.noticeId, d.deadline]),
        c.buyerLink?.people,
      ]),
    )
    .sort();
  const targets = ctx.targets
    .filter((t) => t.country === customer.countryCode && (!decision.product || norm(t.product) === decision.product))
    .map((t) => t.reportId)
    .sort();
  return createHash('sha256')
    .update(
      JSON.stringify([
        decision,
        customer.countryCode,
        customer.legalName,
        channel.id,
        channel.address,
        channel.verificationStatus,
        targets,
        proof,
      ]),
    )
    .digest('hex');
}
