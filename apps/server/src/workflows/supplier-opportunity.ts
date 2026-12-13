import type { PurchaseRecord, SupplierOpportunity, SupplyCandidate } from '@firefly/shared';
import { z } from 'zod';
import { purchaseCycle } from './purchase-history.js';

const day = 86400000;
const date = z.iso.date();
const key = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const unique = (values: string[]) => [...new Set(values)];
const trusted = (r: PurchaseRecord) => r.origin === 'PUBLIC' || r.origin === 'LICENSED';
const undisclosed = new Set([
  '',
  'unknown',
  'undisclosed',
  'redacted',
  'withheld',
  'confidential',
  'not available',
  'not disclosed',
  'n a',
  'na',
  'null',
  '不详',
  '未知',
  '保密',
  '未披露',
  '未公开',
]);

// A contract and its shipment can describe one purchase. Never combine them to infer a cadence.
function tradeCycle(rows: PurchaseRecord[], now: number) {
  return (['CONTRACT', 'SHIPMENT'] as const)
    .flatMap((kind) => {
      const dates = rows.filter((r) => r.kind === kind).map((r) => r.date);
      const cycle = purchaseCycle(kind, dates, now);
      return cycle && cycle.state !== 'EXPIRED' ? [cycle] : [];
    })
    .sort((a, b) => a.reviewAt.localeCompare(b.reviewAt))[0];
}

export function candidatePurchases(c: SupplyCandidate, today: string) {
  const company = key(c.company);
  const rows = (c.purchases?.rows ?? []).filter(
    (r) =>
      company &&
      key(r.buyer) === company &&
      (!c.country || c.country === r.country) &&
      (!c.companyId || !r.buyerId || r.buyerId === c.companyId) &&
      key(r.supplier) !== company &&
      (!r.supplierId || r.supplierId !== (r.buyerId || c.companyId)) &&
      r.ref.trim() &&
      r.product.trim() &&
      (r.period === 'MONTH'
        ? date.safeParse(r.date + '-01').success && r.date < today.slice(0, 7)
        : date.safeParse(r.date).success && r.date <= today),
  );
  // A repeated reference with different dates may be an amendment, never a second order.
  const dates = new Map<string, Set<string>>();
  const id = (r: PurchaseRecord) => r.kind + '|' + r.ref.trim().toLowerCase();
  for (const r of rows.filter(trusted)) {
    if (!dates.has(id(r))) dates.set(id(r), new Set());
    dates.get(id(r))!.add(r.date);
  }
  return rows.filter((r) => !trusted(r) || dates.get(id(r))?.size === 1).sort((a, b) => b.date.localeCompare(a.date));
}

// Stages describe evidence for internal review only. Neither a supply change nor a sale is assumed.
export function supplierOpportunity(c: SupplyCandidate, now = Date.now()): SupplierOpportunity | undefined {
  const today = new Date(now).toISOString().slice(0, 10);
  const signals = (c.sourcing?.signals ?? []).filter((s) => {
    const checked = Date.parse(s.checkedAt);
    return (
      checked <= now &&
      checked >= now - 2 * day &&
      (c.identityChecked || s.origin === 'NOTICE' || s.origin === 'CONTRACT') &&
      (!s.published || (date.safeParse(s.published).success && s.published <= today))
    );
  });
  const negative = signals.find((s) => s.kind === 'NO_PURCHASE' && (!s.deadline || s.deadline >= today));
  const unsafe = c.assurance?.some((a) => a.job === 'CONFLICT' || a.mail === 'BOUNCED' || a.verification?.status === 'INVALID');
  const held = c.priority === 'HOLD' || c.review?.fit === 'HOLD';
  if (held || c.review?.demand === 'CONFLICT' || negative || unsafe) {
    return {
      stage: 'HOLD',
      suppliers: [],
      refs: [],
      why: negative ? '存在暂不采购的说明' : unsafe ? '联系人任职或邮箱存在风险' : '当前有开发限制或信息冲突',
      next: (held && c.review?.next) || '暂停开发，先核对客户要求、主体和联系方式',
    };
  }

  const rows = candidatePurchases(c, today);
  const recent = rows.filter((r) => trusted(r) && !r.period && r.scope === 'PRODUCT' && Date.parse(r.date) >= now - 1096 * day);
  const trades = recent.filter((r) => r.kind !== 'AWARD' && !undisclosed.has(key(r.supplier)));
  const sellerNames = new Map<string, string>();
  for (const r of trades) {
    const id = r.supplierId || key(r.supplier);
    if (!sellerNames.has(id)) sellerNames.set(id, r.supplier.trim());
  }
  const suppliers = unique([...sellerNames.values()]);
  const refs = unique(trades.map((r) => r.ref));
  const inquiry = signals
    .filter(
      (s) =>
        s.scope === 'PRODUCT' &&
        s.kind === 'RFQ' &&
        s.deadline &&
        date.safeParse(s.deadline).success &&
        s.deadline > today &&
        /^https:\/\//i.test(s.url),
    )
    .sort((a, b) => a.deadline!.localeCompare(b.deadline!))[0];
  const asked = c.replyConfirmed && c.review?.fit === 'REPLIED' && c.review.demand === 'CURRENT';
  if (asked || inquiry) {
    return {
      stage: 'OPEN',
      suppliers,
      refs: inquiry ? [inquiry.url, ...refs] : refs,
      why: asked ? '采购负责人近期就该产品向我方询价' : '发现同产品询价，截止日为 ' + inquiry!.deadline,
      next:
        c.review?.missing[0] ||
        (asked ? '优先核对原来信、规格、数量和交期，报价前确认授权' : '先核对公告原文、准入条件、截止时间和指定提交渠道'),
    };
  }
  if (c.replyConfirmed) {
    return {
      stage: 'RECHECK',
      suppliers,
      refs,
      why: '已有可信来信，尚未确认有待处理的同产品询价',
      next: '先看最近一轮往来和已答复内容，按客户要求处理，避免重复开发',
    };
  }
  if (!rows.length) return;
  if (!trades.length) {
    const award = recent.filter((r) => r.kind === 'AWARD');
    const verified = rows.filter(trusted);
    const reason = recent.some((r) => r.kind !== 'AWARD')
      ? '同产品交易缺少可识别的供货方'
      : award.length
        ? '同产品仅有授标记录，签约和交付待核'
        : !verified.length
          ? '仅有补录资料，原始交易待核'
          : verified.some((r) => r.scope === 'PRODUCT' && !r.period)
            ? '同产品交易已超过三年'
            : verified.every((r) => r.period === 'MONTH')
              ? '仅有进口月份汇总，无法识别单笔交易'
              : '仅匹配品类，具体产品待核';
    return {
      stage: 'RECHECK',
      suppliers: [],
      refs: unique((recent.length ? recent : verified.length ? verified : rows).map((r) => r.ref)),
      why: reason,
      next: award.length ? '核对后续签约公告、合同期限和实际履约方' : '查近期原单，核实产品规格、交易双方和实际履约情况',
    };
  }

  const cycle = tradeCycle(trades, now);
  const shipping = trades.every((r) => r.kind === 'SHIPMENT');
  const kind = shipping ? '出运' : trades.every((r) => r.kind === 'CONTRACT') ? '签约' : '签约和出运';
  const latest = trades[0]!.date;
  const sameDay = trades.every((r) => r.date === latest);
  const sellers = shipping ? '出运方' : '供货方';
  const why =
    '同产品' +
    kind +
    '记录最近见于 ' +
    latest +
    '，' +
    (suppliers.length === 1
      ? '近三年只识别出一家' + sellers + '，独家关系待核'
      : sameDay
        ? '同日出现多个' + sellers + '名称，可能分批或分包'
        : '出现多个' + sellers + '名称，尚不能确认更换供应商');
  if (cycle?.state === 'REVIEW') {
    return {
      stage: 'RENEWAL',
      suppliers,
      refs,
      reviewAt: cycle.reviewAt,
      why: cycle.why + (cycle.kind === 'SHIPMENT' ? '出运节奏可能来自分批履约。' : '合同到期日待核。'),
      next:
        cycle.kind === 'SHIPMENT'
          ? '先核对是否同一订单分批交付，再查库存与下一轮采购安排'
          : '查合同期限、续约条款和下一轮采购安排，核实备选供应商准入要求',
    };
  }
  return {
    stage: 'ALTERNATE',
    suppliers,
    refs,
    reviewAt: cycle?.reviewAt,
    why,
    next: shipping
      ? '核对出运方与实际供货方、是否分批交货，再查备选供应商准入条件'
      : '核实合同范围、履约情况、排他条款和第二供应商准入条件',
  };
}
