import { currentPurchasingHead, type PurchaseCheck, type SupplyCandidate } from '@firefly/shared';
import { norm, publicLink } from './buyer-timeline.js';
import { purchaseAgenda, trailSchema, type Trail } from './purchase-trails.js';
import { evaluateSourcingStrategy } from './sourcing-strategy.js';

type Agenda = ReturnType<typeof purchaseAgenda>[number];
export type DatedCandidate = { c: SupplyCandidate; checked: string };
const fresh = (date: string, today: string, days: number) =>
  date.slice(0, 10) <= today && Date.parse(date.slice(0, 10)) >= Date.parse(today) - days * 86400000;

// These are leads for review, never a promise that an alternative source is accepted.
export function candidateConditions(c: SupplyCandidate, country: string, product: string, today: string) {
  const out: Trail[] = [];
  for (const s of c.sourcing?.signals ?? []) {
    if (!c.identityChecked || s.origin !== 'WEBSITE' || !fresh(s.checkedAt, today, 30) || !publicLink(s.url)) continue;
    const gate =
      s.kind === 'SUPPLIER_ENTRY'
        ? 'QUALIFICATION'
        : s.scope === 'PRODUCT' && (s.kind === 'NO_PURCHASE' || s.kind === 'IN_HOUSE')
          ? 'NO_BUY'
          : undefined;
    if (!gate) continue;
    const r = trailSchema.safeParse({
      kind: 'CONDITION',
      buyer: c.company,
      buyerId: c.companyId,
      country,
      product,
      date: s.checkedAt.slice(0, 10),
      url: s.url,
      ref: s.kind,
      detail: s.registrationWarning ? '准入限制待复核' : '核对官网采购条件',
      gate,
    });
    if (r.success) out.push(r.data);
  }
  return out;
}
export function purchaseCheck(a: Agenda, candidates: DatedCandidate[], today: string): PurchaseCheck {
  const current = candidates.filter(
    (x) => norm(x.c.company) === norm(a.name) && (!x.c.country || x.c.country === a.country) && fresh(x.checked, today, 2),
  );
  const gated = a.terms.filter(
    (t) =>
      fresh(t.date, today, 30) &&
      (!t.project ||
        a.evidence.some(
          (e) => ['AWARD', 'CONTRACT', 'NOTICE'].includes(e.kind) && norm(e.ref) === norm(t.project!) && norm(e.buyer) === norm(t.buyer),
        )),
  );
  const has = (gate: Trail['gate']) => gated.some((t) => t.gate === gate);
  const conflict =
    has('NO_BUY') ||
    has('EXCLUSIVE') ||
    current.some(
      ({ c }) =>
        c.review?.demand === 'CONFLICT' ||
        c.sourcingReview?.route === 'PAUSE' ||
        c.sourcingReview?.sellerReady === false ||
        c.decisionChain?.authority?.scope === 'DENIED',
    );
  const restricted = conflict || has('REPRESENTATIVE') || has('PRIOR_CONSENT') || has('TECHNICAL') || has('QUALIFICATION');
  const access = conflict
    ? '存在采购、授权或独家限制，暂停换供判断'
    : has('REPRESENTATIVE')
      ? '先核实当地代表及代理权限'
      : has('PRIOR_CONSENT')
        ? '原项目存在事先同意条件，先核实换厂与分包的区别'
        : has('TECHNICAL')
          ? '核对验收标准、试样及替换审批'
          : has('QUALIFICATION')
            ? '有准入条件，核对开放品类与有效期'
            : has('ALTERNATIVES')
              ? '发现备选来源条款，核对适用品类和生效范围'
              : '未证实接受换供，核对独家条款、切换成本及备选准入';
  const freshHeads = current.flatMap(({ c }) => c.findings.filter((f) => currentPurchasingHead(f, today)));
  const approved = current.filter(
    ({ c }) =>
      c.identityChecked &&
      c.decisionChain?.audit?.approval &&
      c.buyerDisclosures?.some(
        (s) =>
          s.kind === 'SIGNER' &&
          s.buyer === c.company &&
          s.product === a.product &&
          s.from <= today &&
          s.until >= today &&
          fresh(s.checkedAt, today, 2) &&
          c.findings.some((f) => currentPurchasingHead(f, today) && f.name === s.person),
      ),
  );
  const verified = approved.length === 1 ? approved[0]!.c : undefined;
  const risky = current.some(
    ({ c }) =>
      c.assurance?.some(
        (x) => x.job === 'CONFLICT' || x.mail === 'BOUNCED' || x.verification?.status === 'INVALID' || x.verification?.status === 'RISKY',
      ) || c.buyerLink?.people.some((p) => p.mail === 'RISK'),
  );
  const confirmed = verified?.buyerLink?.people.filter(
    (p) =>
      p.mail === 'REPLIED' &&
      p.email &&
      verified.findings.some((f) => currentPurchasingHead(f, today) && f.name === p.name && f.email === p.email) &&
      verified.buyerDisclosures?.some(
        (s) =>
          s.kind === 'SIGNER' &&
          s.person === p.name &&
          s.product === a.product &&
          s.buyer === a.name &&
          s.from <= today &&
          s.until >= today &&
          fresh(s.checkedAt, today, 2),
      ),
  );
  const matched =
    confirmed?.length === 1 &&
    !!verified?.decisionChain?.audit?.matched &&
    verified.decisionChain.audit.recipient &&
    verified.decisionChain.audit.demand &&
    verified.review?.demand === 'CURRENT' &&
    verified.opportunity?.stage === 'OPEN' &&
    verified.buyerLink?.contactable === true &&
    !!verified.sourcingReview?.sellerReady &&
    verified.decisionChain.replyLink?.recipientMatched === true &&
    fresh(verified.decisionChain.replyLink.at, today, 90) &&
    !risky &&
    !restricted;
  const role = a.roles.find((r) => fresh(r.date, today, 30));
  const authority =
    verified && !conflict
      ? '有对应项目授权，核实最终额度及会签规则'
      : a.head || freshHeads.length
        ? '官网采购岗位，缺本次采购签批依据'
        : role
          ? '仅查到项目职责，未核实签批权'
          : '在职、品类权限和签批额度均待核';
  const contact = risky
    ? '存在退信、地址或任职冲突，暂停使用'
    : matched
      ? '本人原址有回信，仍需人工复核'
      : role
        ? '项目专用渠道不可转为营销联系'
        : a.desk
          ? '仅有公开入口或部门线索，未核实本人可达'
          : '缺少与获授权人对应的有效直联证据';
  const timing = [
    a.deadline ? a.deadline + ' 截止' : null,
    a.end ? a.end + ' 合同到期，提前 45 天核验续约' : null,
    a.cycle ? a.cycle.why : a.tradeDates + ' 个同系列有效交易日，未形成可靠周期',
  ]
    .filter(Boolean)
    .join(' · ');
  const evaluation = evaluateSourcingStrategy(a, current, { matched, conflict, restricted, risky }, today);
  const notes = [...a.terms, ...a.roles, ...a.rows.filter((t) => t.kind === 'BID')];
  const sources = [...new Map(notes.map((t) => [t.url + '|' + t.detail, { url: t.url, note: t.detail }])).values()].slice(0, 8);
  return {
    product: a.product,
    sourcing: a.role,
    access,
    authority,
    contact,
    timing,
    reviewAt: a.at,
    sources,
    status: matched ? 'REVIEW' : 'RESEARCH',
    next: matched
      ? '提交人工评审，复查签批额度、供货范围及联系许可。'
      : restricted
        ? access + '。' + (a.deadline ? '同时复核公告时限。' : '核实前仅跟踪。')
        : a.end && !a.deadline
          ? '核对续约选项、通知期和重新招采安排。'
          : a.next,
    priorityTier: evaluation.priorityTier,
    priorityScore: evaluation.priorityScore,
    priorityReasons: evaluation.priorityReasons,
    opportunityStage: evaluation.opportunityStage,
    buyerArchetype: evaluation.buyerArchetype,
    ...(evaluation.demandSummary ? { demandSummary: evaluation.demandSummary } : {}),
    ...(evaluation.decisionMakers.length ? { decisionMakers: evaluation.decisionMakers } : {}),
    ...(evaluation.verifiedChannels.length ? { verifiedChannels: evaluation.verifiedChannels } : {}),
    outreachStrategy: evaluation.outreachStrategy,
  };
}
