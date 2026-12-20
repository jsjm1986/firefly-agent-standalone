import { supplierSelectionTerms } from '@firefly/domain';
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
    const selection = s.scope === 'PRODUCT' ? supplierSelectionTerms(s.excerpt) : undefined;
    const gate =
      s.kind === 'NO_PURCHASE' && s.scope === 'PRODUCT'
        ? 'NO_BUY'
        : selection?.status === 'CLOSED' || selection?.status === 'CONFLICT'
          ? 'NO_BUY'
          : selection?.conditional
            ? 'PRIOR_CONSENT'
            : selection?.reference
              ? 'TECHNICAL'
              : selection?.status === 'INVITED'
                ? 'ALTERNATIVES'
                : selection?.lockDate || selection?.ambiguous
                  ? 'QUALIFICATION'
                  : s.kind === 'SUPPLIER_ENTRY'
                    ? 'QUALIFICATION'
                    : s.scope === 'PRODUCT' && s.kind === 'IN_HOUSE'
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
      detail:
        selection && s.excerpt.length <= 350 && !s.excerpt.includes('@')
          ? s.excerpt
          : s.registrationWarning
            ? '准入限制待复核'
            : '核对官网采购条件',
      gate,
    });
    if (r.success) out.push(r.data);
  }
  return out;
}
export function purchaseCheck(a: Agenda, candidates: DatedCandidate[], today: string): PurchaseCheck {
  const ids = new Set([...a.rows.map((r) => r.buyerId), ...a.out.map((r) => r.supplierId)].filter(Boolean));
  const current = candidates.filter(
    (x) =>
      x.c.priority !== 'HOLD' &&
      ids.size <= 1 &&
      (!ids.size || !x.c.companyId || ids.has(x.c.companyId)) &&
      norm(x.c.company) === norm(a.name) &&
      (!x.c.country || x.c.country === a.country) &&
      fresh(x.checked, today, 2),
  );
  const gated = a.terms.filter(
    (t) =>
      fresh(t.date, today, 30) &&
      (!t.project ||
        !a.deadline ||
        [a.direct, ...a.relatedNotices].some(
          (n) =>
            n &&
            norm(n.ref) === norm(t.project!) &&
            norm(n.buyer) === norm(t.buyer) &&
            (!n.buyerId || !t.buyerId || n.buyerId === t.buyerId),
        )) &&
      (!t.project ||
        a.evidence.some(
          (e) => ['AWARD', 'CONTRACT', 'NOTICE'].includes(e.kind) && norm(e.ref) === norm(t.project!) && norm(e.buyer) === norm(t.buyer),
        )),
  );
  const has = (gate: Trail['gate']) => gated.some((t) => t.gate === gate);
  const restrictions = gated.map((r) => supplierSelectionTerms(r.detail));
  const ownTerms = restrictions.filter((t, i) => t.status !== 'UNKNOWN' && norm(gated[i]!.buyer) === norm(a.name));
  const dated = [...new Set(restrictions.flatMap((t, i) => (t.lockDate && norm(gated[i]!.buyer) === norm(a.name) ? [t.lockDate] : [])))];
  const uncertain = dated.length > 1 || restrictions.some((t) => t.ambiguous) || !!(a.direct && dated[0] && dated[0] > a.direct.deadline!);
  const lock = uncertain ? undefined : dated[0];
  const blocked = ownTerms.some((t) => t.status === 'CLOSED' || t.status === 'CONFLICT');
  const invited = ownTerms.some((t) => t.status === 'INVITED' || t.status === 'CONFLICT');
  const inherited = a.windowTerms.filter((t) => fresh(t.date, today, 30));
  const unverifiedWindow =
    !!a.related && (a.related.researchOnly || a.out.filter((o) => norm(o.buyer) === norm(a.related!.buyer)).every((o) => o.researchOnly));
  const sellerPending = current.some(({ c }) => c.sourcingReview?.sellerReady === false);
  const conflict =
    blocked ||
    has('NO_BUY') ||
    has('EXCLUSIVE') ||
    current.some(
      ({ c }) => c.review?.demand === 'CONFLICT' || c.sourcingReview?.route === 'PAUSE' || c.decisionChain?.authority?.scope === 'DENIED',
    );
  const restricted =
    conflict ||
    uncertain ||
    sellerPending ||
    !!a.direct?.researchOnly ||
    inherited.length > 0 ||
    !!lock ||
    unverifiedWindow ||
    restrictions.some((t) => t.conditional || t.reference) ||
    has('REPRESENTATIVE') ||
    has('PRIOR_CONSENT') ||
    has('TECHNICAL') ||
    has('QUALIFICATION');
  const access =
    blocked && invited
      ? '备选准入说法冲突，暂停并核对最新书面条款'
      : blocked
        ? '发现不接受新增或备选供应商的限制，暂停本轮开发'
        : conflict
          ? '存在采购、授权或独家限制，暂停换供判断'
          : uncertain
            ? '选厂日期冲突或不明确，先查最新版补遗'
            : invited
              ? '有征集备选供应商的表述，须核对登记、样品或试用要求及书面批准'
              : restrictions.some((t) => t.reference)
                ? '查最终用户证明的品项范围、签发日期和答疑结论'
                : has('REPRESENTATIVE')
                  ? '先核实当地代表及代理权限'
                  : has('PRIOR_CONSENT')
                    ? '原项目存在事先同意条件，先核实换厂与分包的区别'
                    : has('TECHNICAL')
                      ? '核对验收标准、试样及替换审批'
                      : has('QUALIFICATION')
                        ? '有准入条件，核对开放品类与有效期'
                        : has('ALTERNATIVES')
                          ? '等效品或替代条款不能证明开放第二供应商，需单独核实'
                          : '未证实接受换供，核对独家条款、切换成本及备选准入';
  const freshHeads = current.flatMap(({ c }) => c.findings.filter((f) => currentPurchasingHead(f, today)));
  // The public supply view removes raw disclosures after reviewProof. Only the exact matched grant may survive.
  const grants = (c: SupplyCandidate) => (c.decisionChain?.audit?.signer ? [c.decisionChain.audit.signer] : (c.buyerDisclosures ?? []));
  const approved = current.filter(
    ({ c }) =>
      c.identityChecked &&
      c.decisionChain?.audit?.approval &&
      grants(c).some(
        (s) =>
          s.kind === 'SIGNER' &&
          (!a.direct || (s.project && norm(s.project) === norm(a.direct.ref))) &&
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
      grants(verified).some(
        (s) =>
          s.kind === 'SIGNER' &&
          (!a.direct || (s.project && norm(s.project) === norm(a.direct.ref))) &&
          s.person === p.name &&
          (!s.email || s.email === p.email?.toLowerCase()) &&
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
    uncertain
      ? '选厂日期待澄清'
      : lock
        ? lock + ' 选厂节点' + (lock <= today ? '已到，复查名单或下期准入' : '，提前核对材料')
        : a.deadline || a.out.length
          ? '原厂或服务商锁定日未公开，不能用投标截止日替代'
          : null,
    a.end ? a.end + ' 合同到期，提前 45 天核验续约' : null,
    a.cycle ? a.cycle.why : a.tradeDates + ' 个同系列有效交易日，未形成可靠周期',
  ]
    .filter(Boolean)
    .join(' · ');
  const evaluation = evaluateSourcingStrategy(a, current, { matched, conflict, restricted, risky }, today);
  const strategy = evaluation.outreachStrategy;
  const admission = '查采购方是否允许新增或备选供方，确认评审标准、试用或样品要求和书面审批人';
  const timingQuestion = '向投标或项目负责人核实选厂、入围和变更截止日，由采购确认谁可签发订单';
  if (a.deadline || a.out.length || gated.length) {
    strategy.verifyFirst = [...new Set([timingQuestion, admission, ...strategy.verifyFirst])];
  }
  const lockReview = lock ? new Date(Date.parse(lock) - 7 * 86400000).toISOString().slice(0, 10) : undefined;
  const reviewAt = uncertain || (lockReview && lockReview < today) ? today : lockReview && lockReview < a.at ? lockReview : a.at;
  if (lock || uncertain) {
    strategy.followUpMilestones = strategy.followUpMilestones.filter((m) => !m.stage.includes('首联') && !m.stage.includes('选型'));
    strategy.followUpMilestones.unshift({
      when: reviewAt,
      stage: '内部核对选厂与准入',
      objective: uncertain
        ? '核查最新补遗与有效日期'
        : lock! <= today
          ? '查已选供方及下期备选准入，不追发本轮报价'
          : '核对提名、试样和原厂授权期限，核实后再评估',
    });
  }
  const notes = [...inherited, ...gated, ...a.terms, ...a.roles, ...a.rows.filter((t) => t.kind === 'BID')];
  const origins = current.flatMap(({ c }) =>
    c.priority === 'HOLD'
      ? []
      : (c.evidence ?? []).flatMap((e) => {
          if (
            !e.companyId ||
            e.companyId !== c.companyId ||
            e.role !== 'WINNER' ||
            e.path === 'RELATED' ||
            (e.origin !== 'PUBLIC' && e.origin !== 'DOCUMENT') ||
            !publicLink(e.url)
          )
            return [];
          const line = e.itemOrigins?.find((x) => x.origin.includes('+')) ?? e.itemOrigins?.[0];
          return line
            ? [
                {
                  url: e.url,
                  note:
                    (e.origin === 'DOCUMENT' ? '补充材料待核' : '公开清单') +
                    ' · ' +
                    e.noticeId +
                    ' 第' +
                    line.item +
                    '项 ' +
                    line.quantity +
                    ' ' +
                    line.unit +
                    ' · ' +
                    line.origin +
                    '。需核对上游采购方和换厂条件。',
                },
              ]
            : [];
        }),
  );
  const sources = [
    ...new Map(
      [
        ...notes.map((t) => ({
          url: t.url,
          note:
            (inherited.includes(t)
              ? '关联业主项目 ' + t.project + '，参与及适用性待核 · '
              : t.kind === 'CONDITION' && !gated.includes(t)
                ? '历史或范围待核 · '
                : '') + t.detail,
        })),
        ...origins,
      ].map((t) => [t.url + '|' + t.note, t]),
    ).values(),
  ].slice(0, 8);
  return {
    product: a.product,
    sourcing: a.role,
    access,
    authority,
    contact,
    timing,
    reviewAt,
    sources,
    status: matched ? 'REVIEW' : 'RESEARCH',
    next: matched
      ? '提交人工评审，复查签批额度、供货范围及联系许可。'
      : conflict
        ? access
        : lock && lock <= today
          ? '选厂节点已到，查已选供方、例外变更审批及下次入围时间。'
          : a.related
            ? '先核对是否参标及选厂锁定日，再查谁能批准第二供方。' + (inherited.length ? '核对该项目技术附件和最新答疑。' : '')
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
