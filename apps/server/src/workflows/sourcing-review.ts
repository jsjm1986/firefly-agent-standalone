import { currentPurchasingHead, type SourcingReview, type SupplyCandidate } from '@firefly/shared';
import { inboundText, quoteRequest } from './response-strategy.js';

export function productInquiry(text: string, product: string) {
  const phrase = product.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  if (phrase.length < 2) return false;
  const escaped = phrase.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const exact = /\p{Script=Han}/u.test(phrase)
    ? new RegExp(escaped, 'iu')
    : new RegExp('(?<![\\p{L}\\p{N}])' + escaped + '(?![\\p{L}\\p{N}])', 'iu');
  return inboundText(text)
    .split(/[。？！!?\n;；]|\.(?:\s+|$)/u)
    .some(
      (line) =>
        line.length <= 360 &&
        quoteRequest.test(line) &&
        exact.test(line) &&
        !/(?:\b(?:not|except|excluding|cancelled|no|without)\b|取消|不含|除外|不报价|无需)/iu.test(line),
    );
}

type Context = { market: boolean; ready: boolean; customerFit: boolean; directInquiry: boolean; holdReason?: string };
export function sourcingReview(c: SupplyCandidate, ctx: Context, now = Date.now()): SourcingReview {
  const today = new Date(now).toISOString().slice(0, 10);
  const reasons: string[] = [],
    missing: string[] = [];
  const signals = (c.sourcing?.signals ?? []).filter((s) => {
    const checked = Date.parse(s.checkedAt);
    return (
      checked <= now &&
      checked >= now - 2 * 86400000 &&
      (!s.published || s.published <= today) &&
      (s.origin === 'CONTRACT' || s.origin === 'NOTICE' || c.identityChecked)
    );
  });
  const product = signals.filter((s) => s.scope === 'PRODUCT');
  const negative = signals.some((s) => s.kind === 'NO_PURCHASE' && (!s.deadline || s.deadline >= today));
  const current = product.some((s) => s.kind === 'RFQ' && s.deadline && s.deadline > today && Number.isFinite(Date.parse(s.deadline)));
  const transactions =
    c.purchases?.rows.filter(
      (r) =>
        r.origin !== 'DOCUMENT' &&
        r.kind !== 'AWARD' &&
        r.scope === 'PRODUCT' &&
        Date.parse(r.date) <= now &&
        Date.parse(r.date) >= now - 1096 * 86400000,
    ) ?? [];
  const historic =
    transactions.length > 0 ||
    product.some((s) => ['IMPORT', 'OUTSOURCE'].includes(s.kind) && s.published && Date.parse(s.published) >= now - 1096 * 86400000);
  const head =
    c.identityChecked &&
    c.findings.some(
      (f) =>
        currentPurchasingHead(f, today) &&
        f.kind === 'PERSON_EMAIL' &&
        !!f.email &&
        f.mx === 'FOUND' &&
        (!c.assurance ||
          c.assurance.some(
            (a) => a.email?.toLowerCase() === f.email?.toLowerCase() && ['LISTED', 'CORROBORATED'].includes(a.job) && a.mail !== 'BOUNCED',
          )),
    );
  const asked = !!(head && c.replyConfirmed && ctx.directInquiry);
  if (asked) reasons.push('已核对采购负责人近期向我方询问该产品报价');
  if (current) reasons.push('企业自身有该产品的限期询价');
  if (c.purchases?.cycle?.state === 'REVIEW') reasons.push('已到预计复购复核期，需核实库存和预算');
  if (c.purchases?.rows.some((r) => r.origin === 'DOCUMENT' && r.kind === 'SHIPMENT'))
    reasons.push('有待核实的历史进口摘要，须对照申报记录和具体规格');
  if (historic)
    reasons.push(
      transactions.length && transactions.every((r) => r.contractBasis)
        ? '有历史采购协议，实际订单及履约待核'
        : '近三年有该产品的外采或进口记录',
    );
  if (signals.some((s) => s.kind === 'SUPPLIER_ENTRY')) reasons.push('有供应商入口，需核准入条件');
  if (signals.some((s) => s.kind === 'IN_HOUSE')) reasons.push('具备自主生产或交付能力，需区分自供和外包范围');
  if (negative) reasons.push('存在暂不采购的说明');
  if (!current && !asked) missing.push('查企业自己发布的在期询价或向我方提出的具体采购要求');
  if (!ctx.ready) missing.push('补齐本方产品和用途依据');
  if (!ctx.market) missing.push('确认最新目标市场和产品范围');
  if (!ctx.customerFit) missing.push('核实客户类型是否在目标范围内');
  if (!c.identityChecked) missing.push('核对企业官网和法人全称');
  if (!head) missing.push('查现任采购负责人及其公开的企业邮箱');
  if (head && !asked && !c.replyConfirmed && !c.assurance?.some((a) => a.verification?.status === 'VALID' && a.mail !== 'BOUNCED'))
    reasons.push('尚无具名邮箱的有效来信或独立可投递性核验');
  const demand = negative ? 'CONFLICT' : current || asked ? 'CURRENT' : historic ? 'HISTORY' : 'UNKNOWN';
  const hold = ctx.holdReason || (c.priority === 'HOLD' ? '核对暂停原因' : negative ? '复核暂不采购的范围和时效，先暂停开发' : '');
  const fit = hold ? 'HOLD' : missing.length ? 'REVIEW' : asked ? 'REPLIED' : 'POTENTIAL';
  return {
    demand,
    fit,
    reasons,
    missing,
    next: hold || missing[0] || (asked ? '按来信核实数量、规格、交期和授权后再报价' : '核对准入、技术条件和采购权限，再决定是否联系'),
  };
}
