import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, type Principal } from '@firefly/shared';
import type { QuoteVersion, Repository, WorkspaceRecord } from '../db/types.js';
import { authenticate, requireRole } from '../auth/index.js';

const kind = 'TRADE_ORDER';
const reference = z.string().trim().min(1).max(160);
const notes = z.string().trim().min(1).max(1000);
const date = z.iso.date();
const deadlines = {
  shipDueAt: date.nullable().default(null),
  paymentDueAt: date.nullable().default(null),
  repurchaseAt: date.nullable().default(null),
};
const schedulePatch = z.object({
  shipDueAt: date.nullable().optional(),
  paymentDueAt: date.nullable().optional(),
  repurchaseAt: date.nullable().optional(),
});
export const tradeOrderInput = z.object({
  quoteId: z.string().uuid(),
  orderRef: reference,
  confirmation: notes,
  ...deadlines,
});
const amount = z.string().regex(/^\d{1,16}(?:\.\d{1,4})?$/);
const allocation = z.object({ id: z.string().min(1), quantity: amount, amount: amount.optional() });
const goods = allocation.extend({ description: z.string(), unit: z.string(), unitPrice: z.string(), amount });
const entrySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('SHIPMENT'), reference, occurredOn: date, final: z.boolean(), items: z.array(allocation).min(1).optional() }),
  z.object({
    type: z.literal('PAYMENT'),
    reference,
    occurredOn: date,
    amount,
    confirmExcess: z.boolean().optional(),
    reason: notes.optional(),
  }),
  z.object({ type: z.literal('REVERSAL'), reference, occurredOn: date, paymentRef: reference, reason: notes }),
  z.object({ type: z.literal('REPURCHASE'), reference, occurredOn: date }),
]);
export const tradeOrderUpdate = z
  .object({ revision: z.number().int().positive() })
  .and(
    z.discriminatedUnion('action', [
      z.object({ action: z.literal('RECORD'), entry: entrySchema }),
      z.object({ action: z.literal('SCHEDULE'), ...schedulePatch.shape, note: notes }),
    ]),
  )
  .refine(
    (input) =>
      input.action === 'RECORD' || input.shipDueAt !== undefined || input.paymentDueAt !== undefined || input.repurchaseAt !== undefined,
    '请给出要调整的日期，清除日期可传 null',
  );
const orderData = tradeOrderInput.extend({
  revision: z.number().int().positive(),
  customerId: z.string().uuid(),
  opportunityId: z.string().uuid().nullable(),
  currency: z.string(),
  total: amount,
  service: z.boolean().optional(),
  goods: z.array(goods).default([]),
  entries: z.array(entrySchema),
});
const quoteData = z.object({
  input: z.object({ term: z.string().optional(), customerId: z.string().uuid(), simulation: z.boolean().optional(), currency: z.string() }),
  result: z.object({ ready: z.literal(true), computedTotal: amount }),
  opportunityId: z.string().uuid().optional(),
});
const units = (value: string): bigint => {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole!) * 10_000n + BigInt(fraction.padEnd(4, '0'));
};
const decimal = (value: bigint): string => {
  if (value < 0n) return '-' + decimal(-value);
  const fraction = (value % 10_000n).toString().padStart(4, '0').replace(/0+$/, '');
  return fraction ? `${value / 10_000n}.${fraction}` : String(value / 10_000n);
};
const absent = () => new AppError(404, 'TRADE_ORDER_NOT_FOUND', '未找到可访问的订单');
const conflict = () => new AppError(409, 'TRADE_ORDER_CHANGED', '订单记录已更新，请刷新后再提交');

export function businessDate(date = new Date(), timeZone = 'Asia/Singapore') {
  return new Intl.DateTimeFormat('sv-SE', { timeZone, day: '2-digit', month: '2-digit', year: 'numeric' }).format(date);
}

export async function businessZone(repository: Repository, p: Principal, companyId: string): Promise<string> {
  const record = (await repository.listWorkspaceRecords(p, companyId, 'BUSINESS_CLOCK'))[0];
  return String(record?.data['timeZone'] ?? process.env.BUSINESS_TIME_ZONE ?? 'Asia/Singapore');
}

type Entry = z.infer<typeof entrySchema>;
function movement(entries: Entry[], entry: Entry) {
  if (entry.type === 'PAYMENT') return units(entry.amount);
  if (entry.type === 'REVERSAL') {
    const payment = entries.find((e) => e.type === 'PAYMENT' && e.reference === entry.paymentRef);
    if (payment?.type === 'PAYMENT') return -units(payment.amount);
  }
  return 0n;
}

function allocateShipment(order: z.infer<typeof orderData>, entry: Extract<Entry, { type: 'SHIPMENT' }>) {
  const earlier = order.entries.filter((e) => e.type === 'SHIPMENT');
  if (!entry.items && entry.final && !earlier.length) return;
  if (!entry.items || !order.goods.length || earlier.some((e) => !e.items))
    throw new AppError(422, 'SHIPMENT_ITEMS_REQUIRED', '分批出运需要每批实际商品数量，请先核对商品明细');
  const ids = new Set(order.goods.map((g) => g.id));
  if (ids.size !== order.goods.length || order.goods.reduce((n, g) => n + units(g.amount), 0n) !== units(order.total))
    throw new AppError(422, 'ORDER_ITEMS_INVALID', '请核对报价行编号、币种和金额合计');
  if (entry.items.some((i) => !ids.has(i.id) || !units(i.quantity)) || new Set(entry.items.map((i) => i.id)).size !== entry.items.length)
    throw new AppError(422, 'SHIPMENT_LINE_INVALID', '每行商品只填一次，数量须大于零');
  let complete = true;
  for (const line of order.goods) {
    const previous = earlier.flatMap((e) => e.items ?? []).filter((i) => i.id === line.id);
    const row = entry.items.find((i) => i.id === line.id);
    const qty = units(line.quantity);
    const used = previous.reduce((n, i) => n + units(i.quantity), 0n);
    const next = used + units(row?.quantity ?? '0');
    if (next > qty || !qty) throw new AppError(422, 'SHIPMENT_QUANTITY', '出运数量超过剩余数量 · ' + line.description);
    if (next < qty) complete = false;
    if (!row) continue;
    const value = units(line.amount);
    const allocated = previous.reduce((n, i) => n + units(i.amount!), 0n);
    // 以累计数量按报价金额的小数位四舍五入，最后一批承担尾差。
    const step = 10n ** BigInt(4 - (line.amount.split('.')[1]?.length ?? 0));
    const cumulative = next === qty ? value : ((value * next + (qty * step) / 2n) / (qty * step)) * step;
    const expected = cumulative - allocated;
    if (row.amount && units(row.amount) !== expected)
      throw new AppError(422, 'SHIPMENT_AMOUNT', line.description + ' 本批应分摊 ' + order.currency + ' ' + decimal(expected));
    row.amount = decimal(expected);
  }
  if (complete !== entry.final)
    throw new AppError(422, 'SHIPMENT_FINAL', complete ? '已发完全部商品，请勾选最后一批' : '仍有商品未出运，请核对最后一批数量');
}

function orderOf(row: WorkspaceRecord, today: string) {
  const data = orderData.parse(row.data);
  const received = data.entries.reduce((total, item) => total + movement(data.entries, item), 0n);
  const shipped = data.entries.some((entry) => entry.type === 'SHIPMENT' && entry.final);
  const total = units(data.total);
  const paid = received >= total;
  const repurchase = data.entries.some((entry) => entry.type === 'REPURCHASE');
  const reminders = [
    { type: 'PAYMENT', label: '收款', dueAt: data.paymentDueAt, completed: paid },
    { type: 'SHIPMENT', label: data.service ? '交付' : '出运', dueAt: data.shipDueAt, completed: shipped },
    { type: 'REPURCHASE', label: '复购跟进', dueAt: data.repurchaseAt, completed: repurchase },
  ];
  const dueDetails = reminders
    .flatMap(({ type, label, dueAt, completed }) => (!completed && dueAt && dueAt <= today ? [{ type, label, dueAt }] : []))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  return {
    ...data,
    id: row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    shipped,
    paid,
    received: decimal(received),
    repurchase,
    overpaid: decimal(paid ? received - total : 0n),
    balance: decimal(paid ? 0n : total - received),
    due: dueDetails.map(({ type }) => type),
    dueDetails,
  };
}

export type TradeOrder = ReturnType<typeof orderOf>;

export async function listTradeOrders(repository: Repository, principal: Principal, companyId: string, today?: string) {
  const day = today ?? businessDate(new Date(), await businessZone(repository, principal, companyId));
  return (await repository.listWorkspaceRecords(principal, companyId, kind)).map((row) => orderOf(row, day));
}

export function reviewTradeAmounts(orders: TradeOrder[], periodStart: string, periodEnd: string, zone = 'Asia/Singapore') {
  const start = businessDate(new Date(periodStart), zone);
  const end = businessDate(new Date(periodEnd), zone);
  const totals = new Map<string, { ordered: bigint; received: bigint; excess: bigint }>();
  for (const order of orders) {
    const ordered = order.createdAt >= periodStart && order.createdAt <= periodEnd;
    const payments = order.entries.filter(
      (entry) => ['PAYMENT', 'REVERSAL'].includes(entry.type) && entry.occurredOn >= start && entry.occurredOn <= end,
    );
    const receipts = order.entries.filter((e) => e.occurredOn <= end).reduce((n, e) => n + movement(order.entries, e), 0n);
    const excess = receipts > units(order.total) ? receipts - units(order.total) : 0n;
    if (!ordered && !payments.length && !excess) continue;
    const ledger = totals.get(order.currency) ?? { ordered: 0n, received: 0n, excess: 0n };
    ledger.excess += excess;
    if (ordered) ledger.ordered += units(order.total);
    for (const payment of payments) {
      ledger.received += movement(order.entries, payment);
    }
    totals.set(order.currency, ledger);
  }
  return [...totals]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, total]) => ({
      currency,
      ordered: decimal(total.ordered),
      received: decimal(total.received),
      overpaid: decimal(total.excess),
    }));
}

export function assertQuoteCurrent(input: Record<string, unknown>, day: string) {
  if (input['simulation']) throw new AppError(409, 'SIMULATION_QUOTE', '试算报价不可发送或登记订单，请先签发正式版本');
  const until = String(input['validUntil'] ?? '');
  if (
    !/^\d{4}-\d\d-\d\d$/.test(until) ||
    !Number.isFinite(Date.parse(until)) ||
    new Date(until).toISOString().slice(0, 10) !== until ||
    until < day
  )
    throw new AppError(409, 'QUOTE_EXPIRED', '报价已过期或缺少有效期，请重新核对成本和条款并签发');
  if (input['date'] && String(input['date']) > day) throw new AppError(409, 'QUOTE_NOT_EFFECTIVE', '报价尚未生效');
}
export async function assertQuoteSendable(repo: Repository, p: Principal, companyId: string, input: Record<string, unknown>) {
  assertQuoteCurrent(input, businessDate(new Date(), await businessZone(repo, p, companyId)));
}

export function pendingOrderActions(orders: TradeOrder[]) {
  return orders
    .flatMap((o) =>
      [
        { label: '收款', when: o.paid ? null : o.paymentDueAt },
        { label: o.service ? '交付' : '出运', when: o.shipped ? null : o.shipDueAt },
        { label: '复购跟进', when: o.repurchase ? null : o.repurchaseAt },
      ].flatMap((t) => (t.when ? [{ when: t.when, label: '订单 ' + o.orderRef + ' · ' + t.label }] : [])),
    )
    .sort((a, b) => a.when.localeCompare(b.when));
}

export async function syncOrderActions(repo: Repository, p: Principal, companyId: string, customerId: string) {
  const marker = 'ORDER_ACTION_SYNC';
  try {
    await repo.atomic(p, 'delivery:' + customerId, async () => {
      const orders = (await listTradeOrders(repo, p, companyId)).filter((o) => o.customerId === customerId);
      if (!orders.length) return;
      const sequences = await repo.listWorkspaceRecords(p, companyId, 'OUTREACH_SEQUENCE', customerId);
      for (const seq of sequences) {
        if (seq.data.customerId !== customerId || !['ACTIVE', 'PAUSED'].includes(String(seq.data.status))) continue;
        const order = orders.find(
          (o) => o.quoteId === seq.data.quoteVersionId || (o.opportunityId && o.opportunityId === seq.data.opportunityId),
        );
        if (!order && (seq.data.quoteVersionId || seq.data.opportunityId)) continue;
        const { retireFollowups } = await import('../workflows/autopilot.js');
        await retireFollowups(repo, p, companyId, customerId, seq.recordKey);
        await repo.updateWorkspaceRecord(p, companyId, 'OUTREACH_SEQUENCE', seq.recordKey, {
          ...seq.data,
          status: 'COMPLETED',
          revision: Number(seq.data.revision ?? 0) + 1,
          stopReason: '已登记正式订单 ' + (order ?? orders[0]!).orderRef,
          updatedAt: new Date().toISOString(),
        });
      }
      const first = pendingOrderActions(orders)[0];
      const customer = await repo.getCustomer(p, customerId);
      if (!customer || customer.companyId !== companyId) throw absent();
      const overdue = orders.some((o) => !o.paid || !o.shipped);
      const fallback = overdue ? '核实未完成订单的交付及收款日期' : '已交付并收款，复盘后确认下一次采购窗口';
      const updated = await repo.updateCustomer(p, customerId, {
        ...(customer.status !== 'DISQUALIFIED' ? { status: 'ACTIVE' as const } : {}),
        nextAction: first?.label ?? fallback,
        nextActionAt: first?.when ?? null,
      });
      if (!updated) throw absent();
      for (const id of new Set(orders.map((o) => o.opportunityId).filter((v): v is string => !!v))) {
        const own = orders.filter((o) => o.opportunityId === id);
        const next = pendingOrderActions(own)[0];
        const opportunity = await repo.getOpportunity(p, id);
        if (!opportunity || opportunity.customerId !== customerId || opportunity.companyId !== companyId) throw absent();
        const sellerNextStep = next?.label ?? (own.some((o) => !o.paid || !o.shipped) ? '核实交付及收款日期' : '履约完成，待确认复购计划');
        if (
          opportunity.status !== 'WON' ||
          sellerNextStep !== opportunity.sellerNextStep ||
          (next && next.when !== opportunity.nextStepAt.slice(0, 10))
        ) {
          if (!(await repo.updateOpportunity(p, id, { status: 'WON', sellerNextStep, ...(next ? { nextStepAt: next.when } : {}) })))
            throw absent();
        }
      }
      await repo.updateWorkspaceRecord(p, companyId, marker, customerId, {
        status: 'DONE',
        customerId,
        updatedAt: new Date().toISOString(),
      });
    });
  } catch {
    await repo.updateWorkspaceRecord(p, companyId, marker, customerId, {
      status: 'PENDING',
      customerId,
      updatedAt: new Date().toISOString(),
    });
    await repo.appendAudit(p, { action: 'trade_order.sync_pending', entityType: 'customer', entityId: customerId, after: { companyId } });
  }
}

export async function createTradeOrder(
  repository: Repository,
  principal: Principal,
  companyId: string,
  input: z.infer<typeof tradeOrderInput>,
  requestId?: string,
) {
  const quote = (await repository.listQuoteVersions(principal.tenantId, companyId)).find((item) => item.id === input.quoteId);
  if (!quote) throw new AppError(404, 'QUOTE_NOT_FOUND', '未找到可访问的报价版本');
  const facts = quoteData.safeParse(quote);
  if (!facts.success || facts.data.input.simulation)
    throw new AppError(409, 'CONFIRMED_QUOTATION_REQUIRED', '请使用可核算的正式报价版本登记订单');
  const { customerId, currency } = facts.data.input;
  const customer = await repository.getCustomer(principal, customerId);
  if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
  if (customer.profile?.['sourceType'] === 'EXERCISE' || customer.domain?.endsWith('.invalid')) {
    throw new AppError(409, 'EXERCISE_ORDER', '演练客户不可登记实际订单');
  }
  const lines = z.object({ items: z.array(goods.extend({ currency: z.string() })) }).safeParse(quote['result']);
  const items = lines.success && lines.data.items.every((i) => i.currency === currency) ? lines.data.items : [];
  const key = input.orderRef.normalize('NFKC').toLowerCase();
  const row = await repository.writeWorkspaceRevision(principal, companyId, kind, key, 0, {
    ...input,
    customerId,
    opportunityId: facts.data.opportunityId ?? null,
    currency,
    total: facts.data.result.computedTotal,
    ...(facts.data.input.term === 'SERVICE' ? { service: true } : {}),
    goods: items,
    entries: [],
  });
  if (!row) {
    const current = (await listTradeOrders(repository, principal, companyId)).find(
      (item) => item.orderRef.normalize('NFKC').toLowerCase() === key,
    );
    if (current && current.quoteId === input.quoteId && current.confirmation === input.confirmation) {
      if (
        current.shipDueAt !== input.shipDueAt ||
        current.paymentDueAt !== input.paymentDueAt ||
        current.repurchaseAt !== input.repurchaseAt
      )
        throw new AppError(409, 'ORDER_DATES_CHANGED', '该订单已登记，日期有变化，请在原订单中调整承诺日期');
      await syncOrderActions(repository, principal, companyId, customerId);
      return current;
    }
    throw new AppError(409, 'ORDER_REFERENCE_CONFLICT', '订单编号已被使用，请核对原订单');
  }
  await repository.appendAudit(principal, {
    action: 'trade_order.created',
    entityType: 'trade_order',
    entityId: row.id,
    ...(requestId ? { requestId } : {}),
    after: row.data,
  });
  await syncOrderActions(repository, principal, companyId, customerId);
  return orderOf(row, businessDate(new Date(), await businessZone(repository, principal, companyId)));
}

export async function updateTradeOrder(
  repository: Repository,
  principal: Principal,
  companyId: string,
  id: string,
  input: z.infer<typeof tradeOrderUpdate>,
  requestId?: string,
) {
  const row = (await repository.listWorkspaceRecords(principal, companyId, kind)).find((item) => item.id === id);
  if (!row) throw absent();
  const before = orderOf(row, businessDate(new Date(), await businessZone(repository, principal, companyId)));
  const data = orderData.parse(row.data);
  if (input.action === 'RECORD') {
    const entry = input.entry;
    const referenceKey = (value: string) => value.normalize('NFKC').trim().toLowerCase();
    const duplicate = data.entries.find(
      (item) => item.type === entry.type && referenceKey(item.reference) === referenceKey(entry.reference),
    );
    if (duplicate) {
      const sameAmount =
        duplicate.type !== 'PAYMENT' ||
        (entry.type === 'PAYMENT' && units(duplicate.amount) === units(entry.amount) && duplicate.reason === entry.reason);
      const sameShipment =
        duplicate.type !== 'SHIPMENT' ||
        (entry.type === 'SHIPMENT' &&
          duplicate.final === entry.final &&
          (duplicate.items?.length ?? 0) === (entry.items?.length ?? 0) &&
          (entry.items ?? []).every((i) =>
            duplicate.items?.some(
              (d) => d.id === i.id && units(d.quantity) === units(i.quantity) && (!i.amount || units(i.amount) === units(d.amount!)),
            ),
          ));
      if (
        duplicate.type === 'REVERSAL' &&
        (entry.type !== 'REVERSAL' || duplicate.paymentRef !== entry.paymentRef || duplicate.reason !== entry.reason)
      )
        throw conflict();
      if (duplicate.occurredOn === entry.occurredOn && sameAmount && sameShipment) {
        await syncOrderActions(repository, principal, companyId, data.customerId);
        return before;
      }
      throw new AppError(409, 'TRADE_EVIDENCE_CONFLICT', '凭据编号已登记，请核对原记录');
    }
    if (entry.occurredOn > businessDate(new Date(), await businessZone(repository, principal, companyId)))
      throw new AppError(422, 'TRADE_EVIDENCE_FUTURE', '请填写凭据的实际发生日期');
    if (entry.type === 'PAYMENT' && units(entry.amount) === 0n) throw new AppError(422, 'PAYMENT_AMOUNT_REQUIRED', '实收金额必须大于零');
    if (entry.type === 'SHIPMENT' && before.shipped) throw new AppError(409, 'SHIPMENT_COMPLETED', '订单已登记最后一批出运');
    if (
      entry.type === 'PAYMENT' &&
      units(before.received) + units(entry.amount) > units(data.total) &&
      (!entry.confirmExcess || !entry.reason)
    )
      throw new AppError(
        409,
        'OVERPAYMENT_CONFIRMATION',
        '本次将超收 ' +
          data.currency +
          ' ' +
          decimal(units(before.received) + units(entry.amount) - units(data.total)) +
          '，请核对是否重复并填写原因',
      );
    if (entry.type === 'REVERSAL') {
      const payment = data.entries.find((e) => e.type === 'PAYMENT' && e.reference === entry.paymentRef);
      if (
        !payment ||
        payment.occurredOn > entry.occurredOn ||
        data.entries.some((e) => e.type === 'REVERSAL' && e.paymentRef === entry.paymentRef)
      )
        throw new AppError(409, 'PAYMENT_NOT_REVERSIBLE', '请核对原凭据、冲销日期及是否已冲销');
    }
    if (entry.type === 'SHIPMENT') allocateShipment(data, entry);
    data.entries.push(entry);
  } else {
    if (input.shipDueAt !== undefined) data.shipDueAt = input.shipDueAt;
    if (input.paymentDueAt !== undefined) data.paymentDueAt = input.paymentDueAt;
    if (input.repurchaseAt !== undefined) data.repurchaseAt = input.repurchaseAt;
  }
  const updated = await repository.writeWorkspaceRevision(principal, companyId, kind, row.recordKey, input.revision, data);
  if (!updated) throw conflict();
  await repository.appendAudit(principal, {
    action: 'trade_order.updated',
    entityType: 'trade_order',
    entityId: id,
    ...(requestId ? { requestId } : {}),
    before: row.data,
    after: { ...updated.data, update: input },
  });
  await syncOrderActions(repository, principal, companyId, data.customerId);
  return orderOf(updated, businessDate(new Date(), await businessZone(repository, principal, companyId)));
}

export async function orderDocumentReferences(
  repository: Repository,
  principal: Principal,
  companyId: string,
  quote: QuoteVersion,
  orderId: string,
  shipmentReference: string,
) {
  const order = (await listTradeOrders(repository, principal, companyId)).find((item) => item.id === orderId && item.quoteId === quote.id);
  if (!order) throw absent();
  if (shipmentReference) {
    const shipments = order.entries.filter((entry) => entry.type === 'SHIPMENT');
    const matched = shipments.find((entry) => entry.reference === shipmentReference);
    if (!matched) {
      if (!shipments.length) throw new AppError(422, 'SHIPMENT_NOT_RECORDED', '请先为这笔订单登记对应的出运凭据');
      throw new AppError(
        422,
        'SHIPMENT_NOT_RECORDED',
        '该交付凭据未在此订单下登记。已登记批次：' +
          shipments.map((entry) => entry.reference).join('、') +
          '——请核对编号，或为实际出运先登记凭据',
      );
    }
    if (matched.items?.length) {
      const items = matched.items.map((i) => {
        const line = order.goods.find((g) => g.id === i.id);
        if (!line || !i.amount) throw new AppError(422, 'SHIPMENT_ITEMS_REQUIRED', '请核对出运商品明细');
        return { ...line, quantity: i.quantity, amount: i.amount };
      });
      return {
        orderRef: order.orderRef,
        shipmentRef: shipmentReference,
        items,
        shipmentTotal: decimal(items.reduce((sum, line) => sum + units(line.amount), 0n)),
        currency: order.currency,
      };
    }
    if (!matched.final || shipments.length !== 1) {
      throw new AppError(422, 'SHIPMENT_ITEMS_REQUIRED', '该订单分批出运，请按实际批次的货物和金额核算单证');
    }
  }
  return { orderRef: order.orderRef, shipmentRef: shipmentReference };
}

export async function registerTradeOrderRoutes(app: FastifyInstance, repository: Repository): Promise<void> {
  const base = '/api/v1/companies/:companyId/trade-orders';
  const params = z.object({ companyId: z.string().uuid() });
  const write = requireRole('OWNER', 'ADMIN', 'OPERATOR');
  app.get(base, { preHandler: authenticate }, async (request) => {
    const { companyId } = params.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const timeZone = await businessZone(repository, request.user, companyId);
    const today = businessDate(new Date(), timeZone);
    return { items: await listTradeOrders(repository, request.user, companyId, today), today, timeZone };
  });
  /* 凭据引用候选：履约凭据的真实性依赖可回溯的证据指针。外部单证编号（TT 水单/提单）
   * 只能手填，但「沟通记录」类引用可直接指向系统内真实往来——服务端按客户取最近往来，
   * 摘要去换行截断，复核人凭日期+摘要即可在收件箱定位原件，杜绝凭空虚构引用。 */
  app.get(base + '/evidence-candidates', { preHandler: authenticate }, async (request) => {
    const { companyId } = params.parse(request.params);
    const { customerId } = z.object({ customerId: z.string().uuid() }).parse(request.query);
    const customer = await repository.getCustomer(request.user, customerId);
    if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
    const conversation = await repository.getCustomerConversation(request.user, customerId);
    if (!conversation) return { candidates: [] };
    const recent = await repository.listRecentConversationMessages(request.user, [conversation.id], 12);
    const messages = recent.get(conversation.id)?.messages ?? [];
    return {
      candidates: messages.map((message) => ({
        messageId: message.id,
        occurredAt: message.occurredAt,
        direction: message.direction,
        channelType: message.channelType,
        excerpt: message.originalText.replace(/\s+/g, ' ').trim().slice(0, 60),
      })),
    };
  });
  app.put(base + '/time-zone', { preHandler: requireRole('OWNER', 'ADMIN') }, async (request) => {
    const { companyId } = params.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw absent();
    const { timeZone } = z.object({ timeZone: z.string().max(80) }).parse(request.body);
    try {
      businessDate(new Date(), timeZone);
    } catch {
      throw new AppError(422, 'INVALID_ZONE', '请选择有效时区');
    }
    await repository.updateWorkspaceRecord(request.user, companyId, 'BUSINESS_CLOCK', 'timezone', { timeZone });
    await repository.appendAudit(request.user, {
      action: 'trade_order.time_zone',
      entityType: 'company',
      entityId: companyId,
      after: { timeZone },
    });
    return { timeZone };
  });
  app.post(base, { preHandler: write }, async (request) => {
    const { companyId } = params.parse(request.params);
    return { order: await createTradeOrder(repository, request.user, companyId, tradeOrderInput.parse(request.body), request.id) };
  });
  app.patch(`${base}/:id`, { preHandler: write }, async (request) => {
    const { companyId, id } = params.extend({ id: z.string().uuid() }).parse(request.params);
    return { order: await updateTradeOrder(repository, request.user, companyId, id, tradeOrderUpdate.parse(request.body), request.id) };
  });
}
