import { z } from 'zod';
import type { CommercialEntry, SupplyCandidate, SupplyTrace, ProcurementClue, ChannelWindow } from '@firefly/shared';
import { normalizedFactText as norm } from '../db/profile-facts.js';
import type { Claim } from '../db/types.js';
import { commercialReadiness, profileReadiness, profileProducts } from './profile-readiness.js';
import { assessBuyer } from './buyer-assessment.js';
import { candidatePurchases } from './supplier-opportunity.js';
import { contractWindows, comparableCycle } from './purchase-history.js';

const day = 86400000;
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);

// product ⊂ family (or equal): normalized containment, Han substring or word boundary.
export function familyOf(family: string, product: string): boolean {
  const label = norm(family);
  const term = norm(product);
  if (term === label) return true;
  if (label.length < 3) return false;
  return /\p{Script=Han}/u.test(label) ? term.includes(label) : (' ' + term + ' ').includes(' ' + label + ' ');
}

export function relatedProduct(a: string, b: string): boolean {
  return familyOf(a, b) || familyOf(b, a);
}

// A market report may cover a product family. Suggest an explicit choice without
// transferring the capabilities of a variant to the whole family.
export function sellerScope(facts: Claim[], product: string, market: boolean) {
  const readiness = commercialReadiness(facts, product, market, false);
  const variants = readiness.research
    ? []
    : profileProducts(facts.filter((f) => !f.sensitive))
        .filter((name) => {
          if (norm(name) === norm(product) || !familyOf(product, name)) return false;
          const r = profileReadiness(facts, name);
          return r.hasProduct && r.hasUse;
        })
        .slice(0, 5);
  const blockers = [
    ...(!readiness.research && variants.length ? ['请确认本次具体型号或服务范围，可选 ' + variants.join('、') + '，也可稍后补充。'] : []),
    ...readiness.beforePricing,
  ];
  return { ready: readiness.research, market, blockers, variants };
}

export function channelWindows(t: SupplyTrace, signals: ProcurementClue[], today: string): ChannelWindow[] {
  const found = new Map<string, ChannelWindow>();
  for (const n of signals) {
    if (
      !n.noticeId ||
      !n.buyer?.trim() ||
      n.country !== t.country ||
      n.reportId !== t.reportId ||
      n.product !== t.product ||
      n.stage === 'closed' ||
      (!n.pendingReview && n.stage !== 'deadline') ||
      !/^https:\/\//i.test(n.url) ||
      !z.iso.date().safeParse(n.checked).success ||
      n.checked > today ||
      Date.parse(today) - Date.parse(n.checked) > 2 * day ||
      !z.iso.date().safeParse(n.deadline).success ||
      n.deadline <= today
    )
      continue;
    const k = JSON.stringify([norm(n.buyer), n.noticeId]);
    found.set(k, {
      buyer: n.buyer,
      noticeId: n.noticeId,
      url: n.url,
      checked: n.checked,
      deadline: n.deadline,
      domestic: n.bidScope === 'DOMESTIC',
    });
  }
  return [...found.values()].sort((a, b) => a.deadline.localeCompare(b.deadline)).slice(0, 40);
}

type Scope = ReturnType<typeof sellerScope> & { customerFit: boolean };
type Angle = Omit<CommercialEntry, 'blockers' | 'qualified'>;

// Recompute at read time. Neither a plausible sales angle nor a review date grants contact permission.
export function commercialEntry(c: SupplyCandidate, scope: Scope, now: number, windows: ChannelWindow[] = []): CommercialEntry | undefined {
  const today = iso(now),
    op = c.opportunity,
    audit = c.decisionChain?.audit;
  const assessment = c.sourcingReview ?? assessBuyer(c.company, c, scope.ready, now);
  if (
    c.priority === 'HOLD' ||
    c.review?.fit === 'HOLD' ||
    op?.stage === 'HOLD' ||
    assessment.route === 'PAUSE' ||
    c.review?.demand === 'CONFLICT'
  )
    return;
  const blockers = [...scope.blockers, ...(!scope.customerFit ? ['核实实际买方类型是否符合目标市场'] : [])];
  const finish = (angle: Angle): CommercialEntry => ({
    ...angle,
    blockers,
    qualified:
      angle.kind === 'INQUIRY' &&
      scope.market &&
      scope.ready &&
      !blockers.length &&
      !!audit?.matched &&
      !!c.identityChecked &&
      !!c.buyerLink?.contactable &&
      c.decisionChain?.authority?.scope !== 'DENIED',
  });
  const current = op?.stage === 'OPEN' && c.review?.demand === 'CURRENT';
  const deadline = c.sourcing?.signals.find(
    (s) => s.kind === 'RFQ' && s.scope === 'PRODUCT' && s.url === op?.refs[0] && s.deadline && s.deadline > today,
  )?.deadline;
  if (current) {
    const inbound = c.buyerLink?.evidence === 'INQUIRY';
    return finish({
      kind: 'INQUIRY',
      title: inbound ? '原询盘跟进' : '核对在期询价',
      basis: op.why,
      investigate: inbound ? '沿原会话核对采购范围、交付承诺和未答问题。' : '先对照强制条款、资质和指定提交渠道，确认是否有时间完成响应。',
      trigger: inbound
        ? '核对最后一封客户来信和约定回复时间。'
        : deadline
          ? '在 ' + deadline + ' 前核对时区及澄清截止时间。'
          : '查原文和截止时间。',
      stop: '已答复、撤标、过期或不满足强制条件时停止本轮推进。',
      deadline: inbound ? undefined : deadline,
      source: inbound ? undefined : c.buyerLink?.evidenceUrl,
    });
  }
  if (c.priorConversation || c.replyConfirmed)
    return finish({
      kind: 'RETURN',
      title: '延续原会话',
      basis: '已有往来，未核实新的同产品询价。',
      investigate: '核对最近反馈、未完成事项与客户约定，避免重新首联。',
      trigger: '以客户约定和新来信为准。',
      stop: '尊重暂缓及停止联系要求。',
    });
  if (assessment.source && assessment.route === 'RESEARCH')
    return finish({
      kind: 'SCOPE',
      title: '查自制与外采边界',
      basis: assessment.reason,
      source: assessment.source,
      investigate: assessment.question,
      trigger: '发现分包清单、产能缺口或外包公告后再核对。',
      stop: '明确完全自供或禁止分包时停止同范围开发。',
    });
  const purchases = candidatePurchases(c, today);
  const trades = purchases.filter(
    (r) =>
      r.origin !== 'DOCUMENT' &&
      !r.period &&
      !r.contractBasis &&
      r.scope === 'PRODUCT' &&
      r.kind !== 'AWARD' &&
      op?.refs.includes(r.ref) &&
      op.suppliers.includes(r.supplier.trim()),
  );
  const award = purchases.find(
    (r) => r.kind === 'AWARD' && r.origin === 'PUBLIC' && r.scope === 'PRODUCT' && !r.period && Date.parse(r.date) >= now - 365 * day,
  );
  const renewal = contractWindows(trades, today)[0];
  const cycle = comparableCycle(trades, now);
  if (renewal && (renewal.due || !cycle?.reviewAt || cycle.state === 'EXPIRED' || renewal.at <= cycle.reviewAt)) {
    return finish({
      kind: 'CONTRACT',
      title: '续约前核对准入',
      basis: renewal.row.supplier + ' 的合同列明 ' + renewal.end + ' 到期。',
      source: renewal.row.url,
      investigate: '核对自动续期、提前通知期限、重新招标及预算归属。',
      reviewAt: renewal.at,
      trigger: '到期前 ' + renewal.days + ' 天内部查验合同变更与续约安排。',
      stop: '已续签或有适用排他条款时等待新窗口。',
    });
  }
  if (cycle && cycle.state !== 'EXPIRED')
    return finish({
      kind: 'REPLENISH',
      title: cycle.kind === 'SHIPMENT' ? '核对补货节奏' : '核对重复签约',
      basis: cycle.why,
      investigate: cycle.kind === 'SHIPMENT' ? '确认订单是否独立、库存覆盖期和补货提前期。' : '核实履约批次和下一次预算评审。',
      reviewAt: cycle.reviewAt,
      trigger: '按可比记录安排内部复核，发现新单后重算。',
      stop: '同单分批、合同变更或节奏失效时停止预测。',
    });
  if (assessment.route === 'ENTRY')
    return finish({
      kind: 'ACCESS',
      title: '查备选供方准入',
      basis: assessment.reason,
      source: assessment.source,
      investigate: assessment.question,
      trigger: '跟踪品类开放、资质预审、样品验证和名录更新。',
      stop: '品类不开放或强制资质不满足时暂缓。',
    });
  if (trades.length && op?.stage === 'ALTERNATE')
    return finish({
      kind: 'ALTERNATE',
      title: '核实第二供应商机会',
      basis: op.why,
      investigate: op.next + '。按相同范围比较总成本、交付可靠性和切换成本。',
      source: trades[0]?.url,
      trigger: '出现扩容、交付风险或新增供方征集时核实采购意向。',
      stop: '没有新信号时仅观察，不推断现供方失效。',
    });
  if (award && !trades.length)
    return finish({
      kind: 'AWARD',
      title: '从授标追签约与供货',
      basis: award.date + ' · ' + award.ref + ' · 仅有授标，履约待核。',
      source: award.url,
      investigate: '查正式合同和实际供货范围，沿' + (award.supplier || '中标方') + '核对上游采购与替代条件。',
      trigger: '合同公示、采购变更或补充招标时复查。',
      stop: '撤销授标或已锁定供货范围时停止本轮。',
    });
  // Group by registration, buyer and original project. An amendment or an
  // additional result page for the same project is not a second tender.
  const links = c.evidence
    .filter(
      (e) =>
        !!c.companyId &&
        e.companyId === c.companyId &&
        norm(e.company) === norm(c.company) &&
        (e.origin === 'PUBLIC' || e.origin === 'DOCUMENT') &&
        (e.role === 'WINNER' || e.role === 'BIDDER') &&
        (e.path === 'PROJECT' || e.path === 'BUYER') &&
        Date.parse(e.date) <= now &&
        now - Date.parse(e.date) <= 730 * day,
    )
    .sort((a, b) => b.date.localeCompare(a.date) || Number(b.role === 'WINNER') - Number(a.role === 'WINNER'));
  const last = links.find((e) => now - Date.parse(e.date) <= 365 * day);
  if (last) {
    const related = links.filter((e) => norm(e.buyer) === norm(last.buyer));
    const projects = new Set(related.map((e) => e.noticeId.replace(/^(IB\d{10})-\d\d$/, '$1'))).size;
    const imported = purchases.some(
      (r) =>
        r.kind === 'SHIPMENT' &&
        r.buyerId === c.companyId &&
        r.country === last.companyCountry &&
        !r.period &&
        Date.parse(r.date) >= now - 730 * day,
    );
    const won = last.role === 'WINNER';
    const since = Date.parse(last.date);
    const elapsed = Math.floor((Date.parse(today) - since) / day);
    const step = (won ? [7, 30, 90] : [7, 21, 45]).find((n) => n >= elapsed);
    const nearby = windows
      .filter(
        (v) =>
          norm(v.buyer) === norm(last.buyer) &&
          v.deadline > today &&
          v.checked <= today &&
          Date.parse(today) - Date.parse(v.checked) <= day * 2 &&
          !related.some((e) => e.noticeId.replace(/^(IB\d{10})-\d\d$/, '$1') === v.noticeId.replace(/^(IB\d{10})-\d\d$/, '$1')),
      )
      .slice(0, 3);
    const window = nearby[0];
    const prompt = window
      ? '同一采购方另有在期项目。' +
        (window.domestic ? '先核实当地投标主体和境外供货条件。' : '先核对参与资格。') +
        '未确认该企业参与新项目。'
      : '';
    const checkpoint = window ? [3, 7, 14].find((n) => Date.parse(window.deadline) - Date.parse(today) <= n * day) : undefined;
    const dates = [
      ...(step === undefined ? [] : [iso(since + step * day)]),
      ...(window ? [iso(Date.parse(window.deadline) - (checkpoint ?? 14) * day)] : []),
    ];

    return finish({
      kind: won ? 'AWARD' : 'BID',
      title: won ? '沿中标方查实际供货' : imported ? '交叉核对投标与进口记录' : projects > 1 ? '优先核对重复投标商' : '跟踪开标后结果',
      projects,
      source: last.url,
      basis:
        last.date +
        ' · ' +
        last.noticeId +
        ' · ' +
        (last.origin === 'DOCUMENT' ? '补充原文待复核，' : '') +
        '同一采购方 ' +
        projects +
        ' 个项目。' +
        (last.match === 'CATEGORY' ? '仅匹配品类。' : '') +
        (won ? '授标后签约和实际采购均待核。' : '参与投标，结果及自身外采需求待核。'),
      investigate:
        imported && !won
          ? '查授标结果，核对同一登记号的运输原单、物料编码和实际下单方。不同项目分开核实。'
          : won
            ? '查已签合同、实际供货品牌、外采清单及允许替代的条件。'
            : '先查授标或废标结果，再核实品牌是否锁定、谁负责外采及是否接受备选方案。',
      trigger: prompt + (won ? '发现合同、变更或新一轮招标时复查。' : '发布结果或重新招标时复查，未中标只跟踪下一轮。'),
      windows: nearby.length ? nearby : undefined,
      reviewAt: dates.sort()[0],
      deadline: window?.deadline,
      stop: '已锁定供方、项目取消或采购主体外采范围不符时停止本轮。',
    });
  }
  return finish({
    kind: 'VERIFY',
    title: '先确认采购主体',
    basis: assessment.reason,
    investigate: assessment.question,
    trigger: '出现同品类采购原文或准入更新时复查。',
    stop: '仅为转运、代理且无采购权时转查实际下单方。',
  });
}
