/**
 * 报价引擎核心 —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/domain/trade-core.cjs` 的 makeQuote/scope/evaluate/snapshot/fingerprint/demo。
 *
 * 语义说明（与旧系统一致）：
 * - 全部金额使用 BigInt 有理数计算，仅在输出层按报价币种精度半进位；
 * - 问题清单（issues）按 code+path 去重，warnings 不去重；
 * - `ready` = 无任何 issue 且总价可计算；
 * - AI 绝不参与定价——本模块不接受任何模型输出作为金额依据。
 */
import { add, sub, mul, div, zero, one, dec, fixed, dateOk, positiveAmount, validAmount, type Rat } from './rational.js';
import { VERSION, bases, currencies, definitions, terms, type IncotermId, type IncotermRule, type CostStage } from './incoterms.js';

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface QuoteRoute {
  mode: string;
  origin: string;
  loadingPort: string;
  destinationPort: string;
  handover: string;
  destinationPlace: string;
  handoverType: string;
  fcaAtSeller: boolean;
  packingMode: string;
  destinationCharges: string;
}

export interface QuoteGoodsRow {
  id: string;
  description: string;
  quantity: string;
  unit: string;
  unitCost: string;
  currency: string;
  source: string;
  validUntil: string;
  status: string;
  /** 含利最低售价地板（与 currency 同币种）；设了就必须守——报价单价跌破地板即硬拦截 */
  floorUnitPrice?: string;
}

export interface QuoteCostRow {
  id: string;
  label: string;
  stage: CostStage;
  amount: string;
  currency: string;
  basis: string;
  minimum: string;
  status: string;
  includedIn: string;
  source: string;
  validUntil: string;
}

export interface QuoteInsurance {
  mode: string;
  premium: string;
  currency: string;
  rate: string;
  multiplier: string;
  coverage: string;
  source: string;
  validUntil: string;
  routeConfirmed: boolean;
  includedIn?: string;
}

export interface QuoteInput {
  schema: number;
  id: string;
  revision: number;
  ruleVersion: string;
  simulation: boolean;
  customerId: string;
  term: string;
  currency: string;
  date: string;
  validUntil: string;
  shipmentDate: string;
  route: QuoteRoute;
  goods: QuoteGoodsRow[];
  pricing: { mode: string; rate: string; scope: string };
  cargo: { packages: string; grossKg: string; chargeableKg: string; cbm: string; containers: string; containerType: string };
  costs: QuoteCostRow[];
  insurance: QuoteInsurance;
  fx: Record<string, { rate?: string; source?: string; asOf?: string }>;
  conditions: { packingIncluded: boolean; payment: string; leadTime: string; exclusions: string };
  notes: string;
}

export interface QuoteIssue {
  code: string;
  message: string;
  path: string;
}

export interface QuoteLine {
  id: string;
  label: string;
  stage: CostStage;
  active: boolean;
  status: string;
  basis: string;
  amount: string | null;
  currency: string;
  originalCurrency: string;
  originalRate: string;
  includedIn: string;
  billedQuantity?: string;
  originalTotal?: string;
}

export interface QuoteItem {
  id: string;
  description: string;
  quantity: string;
  unit: string;
  currency: string;
  goodsAmount: string;
  goodsUnit: string;
  amount?: string;
  unitPrice?: string;
}

export interface QuoteEvaluation {
  ready: boolean;
  issues: QuoteIssue[];
  warnings: QuoteIssue[];
  items: QuoteItem[];
  lines: QuoteLine[];
  computedTotal: string | null;
  ruleVersion?: string;
  term?: string;
  termLabel?: string;
  currency?: string;
  namedPlace?: string;
  tradeLabel?: string;
  goodsSubtotal?: string | null;
  logisticsSubtotal?: string | null;
  insurance?: {
    premium: string | null;
    insuredAmount: string | null;
    coverage: string;
    multiplier: string;
    includedIn: string | null;
    formula: string;
  } | null;
  profit?: string | null;
  dealMargin?: string | null;
  risk?: string;
  responsibility?: string;
  note?: string;
  dates?: { quote: string; validUntil: string };
  simulation?: boolean;
}

export interface SnapshotContext {
  workspaceId?: string;
  id?: string;
  revision?: number;
  now?: string;
  today?: string;
  customer?: unknown;
  seller?: unknown;
}

export interface QuoteSnapshot {
  id: string;
  workspaceId: string;
  revision: number;
  status: 'DRAFT';
  createdAt: string;
  inputFingerprint: string;
  input: QuoteInput;
  result: QuoteEvaluation;
  customer: unknown;
  seller: unknown;
  immutable: true;
}

/** 构造空白报价草稿（结构与旧系统完全一致）。 */
export function makeQuote(options: { today?: string; id?: string; description?: string; quantity?: string | number } = {}): QuoteInput {
  const today = options.today || new Date().toISOString().slice(0, 10);
  return {
    schema: 1,
    id: options.id || 'working',
    revision: 0,
    ruleVersion: VERSION,
    simulation: false,
    customerId: '',
    term: 'EXW',
    currency: 'USD',
    date: today,
    validUntil: '',
    shipmentDate: '',
    route: {
      mode: 'sea',
      origin: '',
      loadingPort: '',
      destinationPort: '',
      handover: '',
      destinationPlace: '',
      handoverType: 'onboard',
      fcaAtSeller: false,
      packingMode: 'LCL',
      destinationCharges: 'unknown',
    },
    goods: [
      {
        id: 'item-1',
        description: options.description || '',
        quantity: String(options.quantity || ''),
        unit: 'pcs',
        unitCost: '',
        currency: 'USD',
        source: '',
        validUntil: '',
        status: 'pending',
      },
    ],
    pricing: { mode: 'margin', rate: '', scope: 'goods' },
    cargo: { packages: '', grossKg: '', chargeableKg: '', cbm: '', containers: '', containerType: '' },
    costs: definitions.map((x) => ({
      ...x,
      amount: '',
      currency: 'USD',
      basis: 'shipment',
      minimum: '',
      status: 'pending',
      includedIn: '',
      source: '',
      validUntil: '',
    })),
    insurance: {
      mode: 'premium',
      premium: '',
      currency: 'USD',
      rate: '',
      multiplier: '110',
      coverage: 'C',
      source: '',
      validUntil: '',
      routeConfirmed: false,
    },
    fx: {},
    conditions: {
      packingIncluded: false,
      payment: '',
      leadTime: '',
      exclusions: 'Import customs clearance, import duties and taxes are for the buyer. No destination services unless expressly included.',
    },
    notes: '',
  };
}

/**
 * 费用归属范围判断：给定术语下某费用项目是否进入卖方责任范围。
 * 逐行移植 —— 包括自定义 stage 费用的回退分支。
 */
export function scope(q: QuoteInput, id: string): boolean {
  if (q.term === 'SERVICE') return false;
  const t: IncotermRule = terms[q.term as IncotermId] || terms.EXW;
  if (!definitions.some((x) => x.id === id)) {
    const c = q.costs?.find((x) => x.id === id);
    if (c?.stage === 'goods') return true;
    if (c?.stage === 'origin') return q.term !== 'EXW';
    if (c?.stage === 'main') return t.main;
    if (c?.stage === 'destination') return t.main && q.route.destinationCharges === 'separate';
    return false;
  }
  if (id === 'destination') return t.main && q.route.destinationCharges === 'separate';
  if (id === 'freight') return t.main;
  if (q.term === 'EXW') return false;
  if (id === 'loading') return !(q.term === 'FCA' && !q.route.fcaAtSeller);
  if (id === 'inland' || id === 'terminal') return !(q.term === 'FCA' && q.route.fcaAtSeller);
  if (id === 'onboard') return t.sea;
  return true;
}

/** 报价核算与校验。input 不被修改（内部克隆）。 */
export function evaluate(input: QuoteInput, options: { today?: string } = {}): QuoteEvaluation {
  const q = clone(input);
  const issues: QuoteIssue[] = [];
  const warnings: QuoteIssue[] = [];
  const items: QuoteItem[] = [];
  const lines: QuoteLine[] = [];
  const error = (code: string, message: string, path: string): void => {
    if (!issues.some((x) => x.code === code && x.path === path)) issues.push({ code, message, path });
  };
  const warn = (code: string, message: string, path: string): void => {
    warnings.push({ code, message, path });
  };
  const service = q.term === 'SERVICE';
  const t: IncotermRule = service
    ? {
        ...terms.EXW,
        label: '服务交付',
        name: 'Service delivery',
        placeLabel: '服务交付范围或方式',
        risk: '按双方确认的交付和验收条件执行',
        cost: '服务费按明细核算',
        note: '服务不适用国际货物贸易术语',
      }
    : terms[q.term as IncotermId];
  if (!t)
    return {
      ready: false,
      issues: [{ code: 'TERM', message: '不支持的贸易术语', path: 'term' }],
      warnings: [],
      lines: [],
      items: [],
      computedTotal: null,
    };
  const dp = currencies[q.currency];
  if (dp === undefined) error('CURRENCY', '请选择支持的报价币种', 'currency');
  const digits = dp ?? 2;
  const money = (r: Rat): Rat => dec(fixed(r, digits));
  const today = options.today || new Date().toISOString().slice(0, 10);
  if (!dateOk(q.date)) error('DATE', '报价日期无效', 'date');
  if (!dateOk(q.validUntil) || q.validUntil < q.date || q.validUntil < today) error('VALIDITY', '请填写尚未到期的报价有效期', 'validUntil');
  if (q.shipmentDate && (!dateOk(q.shipmentDate) || q.shipmentDate < q.date))
    error('SHIP_DATE', service ? '请核对预计交付日期' : '预计出运日应为有效的未来日期', 'shipmentDate');
  if (!q.route[t.place]?.trim()) error('NAMED_PLACE', '请填写' + t.placeLabel, 'route.' + t.place);
  if (t.sea && !['sea', 'inland_waterway'].includes(q.route.mode))
    error('MODE', q.term + ' 仅适用于海运或内河运输；请选择适合当前运输方式的术语', 'route.mode');
  if (t.sea && q.route.handoverType !== 'onboard')
    error('HANDOVER', '实际交货点为场站 / 承运人交接，尚未满足船上交货口径；请评估 FCA、CPT 或 CIP', 'route.handoverType');
  if (t.sea && q.term !== 'FOB' && !q.route.loadingPort?.trim()) error('ORIGIN_PORT', '请明确装运港及风险交接位置', 'route.loadingPort');
  if (['FCA', 'CPT', 'CIP'].includes(q.term) && !q.route.handover?.trim())
    error('HANDOVER_PLACE', '请明确承运人交接地点', 'route.handover');
  if (t.main && q.route.destinationCharges === 'unknown')
    error('DEST_SCOPE', '请确认目的地卸货 / 操作费用在运输合同中的承担方式', 'route.destinationCharges');
  if (!service && !q.conditions.packingIncluded)
    error('PACKING', '请确认货物成本 / 售价已含约定出口包装；否则先纳入产品成本', 'conditions.packingIncluded');
  if (!q.customerId) error('CUSTOMER', '请选择本企业的报价客户', 'customerId');
  if (!q.conditions.payment?.trim()) error('PAYMENT', '请补充付款条件', 'conditions.payment');
  if (!q.conditions.leadTime?.trim()) error('LEAD_TIME', '请补充交期及起算条件', 'conditions.leadTime');
  if (q.simulation) warn('SIMULATION', '当前是核算验证数据，保存和导出均标记为演示，不构成实际报价', 'simulation');

  function checkSource(row: { source?: string; validUntil?: string }, path: string, label: string): void {
    if (!row.source?.trim()) error('SOURCE', label + '缺少成本 / 报价依据', path + '.source');
    if (!dateOk(row.validUntil)) error('SOURCE_DATE', label + '缺少有效期', path + '.validUntil');
    else if ((row.validUntil as string) < today || (row.validUntil as string) < q.date)
      error('SOURCE_EXPIRED', label + '依据已过期', path + '.validUntil');
    else if (dateOk(q.validUntil) && (row.validUntil as string) < q.validUntil)
      error('SOURCE_SHORT', label + '有效期早于对外报价有效期', path + '.validUntil');
    if (path !== 'insurance' && dateOk(q.shipmentDate) && dateOk(row.validUntil) && (row.validUntil as string) < q.shipmentDate)
      error('SHIP_RATE_EXPIRED', label + '有效期未覆盖预计出运日', path + '.validUntil');
  }

  function convert(amount: Rat, currency: string, path: string): Rat | null {
    if (!Object.prototype.hasOwnProperty.call(currencies, currency)) {
      error('SOURCE_CURRENCY', '原币种无效', path);
      return null;
    }
    if (currency === q.currency) return amount;
    const fx = q.fx?.[currency];
    if (!fx || !positiveAmount(fx.rate)) {
      error('FX', '缺少 ' + currency + ' → ' + q.currency + ' 的有效汇率', 'fx.' + currency);
      return null;
    }
    if (!fx.source?.trim() || !dateOk(fx.asOf) || (fx.asOf as string) > q.date)
      error('FX_SOURCE', '请核实 ' + currency + ' 汇率的日期与依据', 'fx.' + currency);
    return mul(amount, dec(fx.rate));
  }

  let goodsTotal = zero;
  let goodsCost = zero;
  let goodsQuantity = zero;
  let goodsComputable = true;
  let costKnown = true;
  if (!q.goods?.length) {
    error('GOODS', '至少需要一个报价产品', 'goods');
    goodsComputable = false;
  }
  const mode = q.pricing.mode;
  let factor = one;
  if (!['margin', 'markup', 'sell'].includes(mode)) error('PRICING', '请选择有效的定价方式', 'pricing.mode');
  if (mode !== 'sell') {
    if (!validAmount(q.pricing.rate) || (mode === 'margin' && Number(q.pricing.rate) >= 100)) {
      error('MARGIN', '毛利率须为 0–100%（不含100），加价率须为非负数', 'pricing.rate');
      goodsComputable = false;
    } else {
      const rate = div(dec(q.pricing.rate), dec(100));
      factor = mode === 'margin' ? div(one, sub(one, rate)) : add(one, rate);
    }
  }
  const ids = new Set<string>();
  for (const [i, g] of (q.goods || []).entries()) {
    const path = 'goods.' + i;
    if (ids.has(g.id)) error('ITEM_ID', '产品行标识重复', path);
    ids.add(g.id);
    if (!g.description?.trim()) error('DESCRIPTION', '请填写产品名称、型号或规格', path + '.description');
    if (!g.unit?.trim()) error('UNIT', '请填写销售单位', path + '.unit');
    if (!positiveAmount(g.quantity)) {
      error('QTY', '产品数量须大于 0', path + '.quantity');
      goodsComputable = false;
      continue;
    }
    if (/^(pcs|pieces?|discs?|units?|sets?|片|个|台|件|套)$/i.test(g.unit || '') && !Number.isInteger(Number(g.quantity)))
      error('COUNT_QTY', '以件、片、台或套计量的产品数量须为整数', path + '.quantity');
    goodsQuantity = add(goodsQuantity, dec(g.quantity));
    if (g.status !== 'quoted') error('GOODS_STATUS', '产品价格 / 成本尚未确认', path + '.status');
    checkSource(g, path, '产品 ' + (i + 1) + ' ');
    if (!positiveAmount(g.unitCost)) {
      error('GOODS_PRICE', '产品单价 / 成本须大于 0；未知价格不能按 0 计算', path + '.unitCost');
      goodsComputable = false;
      continue;
    }
    const converted = convert(dec(g.unitCost), g.currency, path + '.currency');
    if (!converted) {
      goodsComputable = false;
      continue;
    }
    const rawCost = mul(converted, dec(g.quantity));
    const sale = money(mul(rawCost, factor));
    goodsTotal = add(goodsTotal, sale);
    // 地板价纪律：最低售价是「宁可不卖」的红线。报价单价跌破地板即硬拦截——
    // 提高毛利可修复；成本高于地板则是定价结构问题，须重核成本或下调地板
    if (g.floorUnitPrice && positiveAmount(g.floorUnitPrice)) {
      const floorConverted = convert(dec(g.floorUnitPrice), g.currency, path + '.floorUnitPrice');
      if (floorConverted) {
        const unitSale = div(sale, dec(g.quantity));
        if (sub(unitSale, floorConverted).n < 0n)
          error(
            'FLOOR_PRICE',
            `产品 ${i + 1} 报价单价 ${fixed(unitSale, digits)} 低于最低售价地板 ${fixed(floorConverted, digits)} ${q.currency}——地板价是宁可不卖的纪律：请提高毛利、重核成本，或放弃此单`,
            path + '.floorUnitPrice',
          );
      }
    }
    if (mode === 'sell') costKnown = false;
    else goodsCost = add(goodsCost, money(rawCost));
    items.push({
      id: g.id,
      description: g.description,
      quantity: g.quantity,
      unit: g.unit,
      currency: q.currency,
      goodsAmount: fixed(sale, digits),
      goodsUnit: fixed(div(sale, dec(g.quantity)), 6),
    });
  }

  let logistics = zero;
  let logisticsComputable = true;
  const costMap = new Map((q.costs || []).map((c) => [c.id, c] as const));
  if (costMap.size !== (q.costs || []).length) error('COST_ID', '费用项目标识重复', 'costs');
  for (const c of q.costs || []) {
    if (!definitions.some((x) => x.id === c.id) && (!['goods', 'origin', 'main', 'destination'].includes(c.stage) || !c.label?.trim()))
      error('COST_STAGE', '附加费用须有名称及明确责任阶段', 'costs.' + c.id);
  }
  for (const def of definitions) {
    if (scope(q, def.id) && !costMap.has(def.id)) {
      error('COST_MISSING', def.label + '未进行费用归属核验', 'costs');
      logisticsComputable = false;
    }
  }

  function includedTarget(c: QuoteCostRow, trail = new Set<string>()): boolean {
    if (trail.has(c.id)) {
      error('INCLUSION_CYCLE', '费用包含关系存在循环', 'costs.' + c.id);
      return false;
    }
    trail.add(c.id);
    if (c.includedIn === 'goods') return goodsComputable;
    const target = costMap.get(c.includedIn);
    if (!target || !scope(q, target.id)) {
      error('INCLUSION_SCOPE', c.label + '所指向的费用未计入当前术语', 'costs.' + c.id + '.includedIn');
      return false;
    }
    if (target.status === 'included') return includedTarget(target, trail);
    if (target.status !== 'quoted') {
      error('INCLUSION_UNCONFIRMED', c.label + '的包含项金额尚未确认', 'costs.' + c.id + '.includedIn');
      return false;
    }
    return true;
  }

  function quantityFor(basis: string, path: string): Rat | null {
    let v = '1';
    if (basis === 'unit') {
      if (new Set(q.goods.map((g) => g.unit)).size > 1) {
        error('MIXED_UNITS', '多种销售单位不能直接合并计费，请改为每票或拆分费用', path);
        return null;
      }
      return goodsQuantity;
    }
    if (basis === 'package') v = q.cargo.packages;
    else if (basis === 'kg') v = q.cargo.chargeableKg;
    else if (basis === 'container') {
      v = q.cargo.containers;
      if (!q.cargo.containerType?.trim()) error('CONTAINER_TYPE', '请填写柜型；混合柜型应分别取得合计报价', path);
    } else if (basis === 'cbm') v = q.cargo.cbm;
    else if (basis === 'tonne') {
      if (!positiveAmount(q.cargo.grossKg)) {
        error('WEIGHT', '按吨计费需要有效毛重', path);
        return null;
      }
      return div(dec(q.cargo.grossKg), dec(1000));
    } else if (basis === 'wm') {
      if (!positiveAmount(q.cargo.grossKg) || !positiveAmount(q.cargo.cbm)) {
        error('WM', 'W/M 计费需要有效毛重和总体积', path);
        return null;
      }
      const w = div(dec(q.cargo.grossKg), dec(1000));
      const m = dec(q.cargo.cbm);
      return sub(w, m).n > 0n ? w : m;
    } else if (basis !== 'shipment') {
      error('BASIS', '不支持的计费单位', path);
      return null;
    }
    if (!positiveAmount(v) || ((basis === 'container' || basis === 'package') && !Number.isInteger(Number(v)))) {
      error('BASIS_QTY', '请补充有效的计费数量：' + (bases[basis] || basis), path);
      return null;
    }
    return dec(v);
  }

  for (const c of q.costs || []) {
    const active = scope(q, c.id);
    const path = 'costs.' + c.id;
    const line: QuoteLine = {
      id: c.id,
      label: c.label,
      stage: c.stage,
      active,
      status: c.status,
      basis: c.basis,
      amount: null,
      currency: q.currency,
      originalCurrency: c.currency,
      originalRate: c.amount,
      includedIn: c.includedIn,
    };
    lines.push(line);
    if (!active) continue;
    if (c.status === 'included') {
      if (!c.source?.trim()) error('INCLUSION_SOURCE', c.label + '需说明包含依据', path + '.source');
      if (!includedTarget(c)) logisticsComputable = false;
      else line.amount = fixed(zero, digits);
      continue;
    }
    if (c.status === 'na') {
      if (!c.source?.trim()) error('NA_SOURCE', c.label + '需填写不适用 / 无费用的依据', path + '.source');
      line.amount = fixed(zero, digits);
      continue;
    }
    if (c.status !== 'quoted') {
      error('COST_PENDING', c.label + '尚未取得有效金额', path + '.amount');
      logisticsComputable = false;
      continue;
    }
    checkSource(c, path, c.label + ' ');
    if (!validAmount(c.amount)) {
      error('COST_AMOUNT', c.label + '金额须为非负数；空值不等于 0', path + '.amount');
      logisticsComputable = false;
      continue;
    }
    const qty = quantityFor(c.basis, path + '.basis');
    if (!qty) {
      logisticsComputable = false;
      continue;
    }
    let raw = mul(dec(c.amount), qty);
    if (c.minimum !== '') {
      if (!validAmount(c.minimum)) {
        error('MINIMUM', '最低收费须为非负数', path + '.minimum');
        logisticsComputable = false;
        continue;
      }
      if (sub(raw, dec(c.minimum)).n < 0n) raw = dec(c.minimum);
    }
    const converted = convert(raw, c.currency, path + '.currency');
    if (!converted) {
      logisticsComputable = false;
      continue;
    }
    const value = money(converted);
    logistics = add(logistics, value);
    line.amount = fixed(value, digits);
    line.billedQuantity = fixed(qty, 4);
    line.originalTotal = fixed(raw, currencies[c.currency]);
  }

  let premium = zero;
  let insuredAmount: Rat | null = null;
  let total: Rat | null = null;
  let insuranceComputable = true;
  const base = add(goodsTotal, logistics);
  if (t.insurance) {
    const ins = q.insurance;
    checkSource(ins, 'insurance', '保险 ');
    if (!positiveAmount(ins.multiplier) || Number(ins.multiplier) < 110)
      error('INSURED_AMOUNT', '本标准方案保额不得低于合同金额 110%；特殊约定应另行审定', 'insurance.multiplier');
    if (q.term === 'CIP' && ins.coverage !== 'A')
      error('CIP_COVER', 'CIP 标准方案采用 ICC(A) 或同等保障；请核对承保条款', 'insurance.coverage');
    if (!['A', 'B', 'C'].includes(ins.coverage)) error('INSURANCE_COVER', '请选择承保条款', 'insurance.coverage');
    if (!ins.routeConfirmed) error('INSURANCE_ROUTE', '请确认保单覆盖约定交货点至目的地、币种与索赔安排', 'insurance.routeConfirmed');
    if (ins.mode === 'premium') {
      if (!positiveAmount(ins.premium)) {
        error('PREMIUM', '请输入已取得的保险费，未知保险费不能按 0 计算', 'insurance.premium');
        insuranceComputable = false;
      } else {
        const p = convert(dec(ins.premium), ins.currency, 'insurance.currency');
        if (p) premium = money(p);
        else insuranceComputable = false;
      }
    } else if (ins.mode === 'rate') {
      if (!positiveAmount(ins.rate) || !positiveAmount(ins.multiplier)) {
        error('INSURANCE_RATE', '费率与投保比例必须是有效正数', 'insurance.rate');
        insuranceComputable = false;
      } else {
        const k = mul(div(dec(ins.rate), dec(100)), div(dec(ins.multiplier), dec(100)));
        if (sub(one, k).n <= 0n) {
          error('INSURANCE_DENOMINATOR', '保险费率与投保比例组合无效', 'insurance.rate');
          insuranceComputable = false;
        } else if (goodsComputable && logisticsComputable) {
          const solved = div(base, sub(one, k));
          premium = money(mul(solved, k));
        } else insuranceComputable = false;
      }
    } else if (ins.mode === 'included') {
      if (!ins.includedIn) {
        error('INSURANCE_INCLUDED', '请指定保险费已包含于哪个金额', 'insurance.includedIn');
        insuranceComputable = false;
      } else if (ins.includedIn !== 'goods') {
        const c = costMap.get(ins.includedIn);
        if (!c || !scope(q, c.id) || !['quoted', 'included'].includes(c.status) || (c.status === 'included' && !includedTarget(c))) {
          error('INSURANCE_INCLUDED', '保险费包含项必须是当前方案已确认的费用', 'insurance.includedIn');
          insuranceComputable = false;
        }
      }
    } else {
      error('INSURANCE_MODE', '请选择保险费计算方式', 'insurance.mode');
      insuranceComputable = false;
    }
  }
  if (goodsComputable && logisticsComputable && insuranceComputable) {
    total = money(add(base, premium));
    if (t.insurance && positiveAmount(q.insurance.multiplier))
      insuredAmount = money(mul(total, div(dec(q.insurance.multiplier), dec(100))));
  }
  let allocated = zero;
  if (total && goodsTotal.n > 0n) {
    items.forEach((item, i) => {
      const amount =
        i === items.length - 1 ? sub(total as Rat, allocated) : money(mul(total as Rat, div(dec(item.goodsAmount), goodsTotal)));
      allocated = add(allocated, amount);
      item.amount = fixed(amount, digits);
      item.unitPrice = fixed(div(amount, dec(item.quantity)), 6);
    });
  }
  const fullCost = add(add(goodsCost, logistics), premium);
  const profit = total && costKnown ? sub(total, fullCost) : null;
  const margin = profit && total?.n ? mul(div(profit, total), dec(100)) : null;
  return {
    ruleVersion: VERSION,
    term: q.term,
    termLabel: t.label,
    currency: q.currency,
    namedPlace: q.route[t.place] || '',
    tradeLabel: service
      ? '服务交付 · ' + (q.route.origin || '待明确范围')
      : q.term + ' ' + (q.route[t.place] || '［待指定地点］') + ' · Incoterms® 2020',
    ready: issues.length === 0 && total !== null,
    issues,
    warnings,
    items,
    lines,
    goodsSubtotal: goodsComputable ? fixed(goodsTotal, digits) : null,
    logisticsSubtotal: fixed(logistics, digits),
    insurance: t.insurance
      ? {
          premium: insuranceComputable ? fixed(premium, digits) : null,
          insuredAmount: insuredAmount ? fixed(insuredAmount, digits) : null,
          coverage: q.insurance.coverage,
          multiplier: q.insurance.multiplier,
          includedIn: q.insurance.mode === 'included' ? (q.insurance.includedIn ?? null) : null,
          formula:
            q.insurance.mode === 'rate' ? '(货物售价 + 已确认物流费) ÷ (1 − 费率 × 投保比例)' : '货物售价 + 已确认物流费 + 未包含的保险费',
        }
      : null,
    computedTotal: total ? fixed(total, digits) : null,
    profit: profit ? fixed(profit, digits) : null,
    dealMargin: margin ? fixed(margin, 2) : null,
    risk: t.risk,
    responsibility: t.cost,
    note: t.note,
    dates: { quote: q.date, validUntil: q.validUntil },
    simulation: q.simulation,
  };
}

/** FNV-1a 32 位指纹（与旧系统一致，用于输入一致性比对）。 */
export function fingerprint(value: unknown): string {
  const s = JSON.stringify(value);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * 生成不可变报价快照。报价未完成校验时抛出中文错误（前 3 条 issue）。
 * 缺 workspaceId 抛错 —— 与旧系统一致。
 */
export function snapshot(q: QuoteInput, context: SnapshotContext = {}): QuoteSnapshot {
  const result = evaluate(q, { today: context.today });
  if (!result.ready)
    throw Error(
      '报价尚未完成校验：' +
        result.issues
          .slice(0, 3)
          .map((x) => x.message)
          .join('；'),
    );
  if (!context.workspaceId) throw Error('Workspace required');
  return {
    id: context.id || 'QT-' + Date.now(),
    workspaceId: context.workspaceId,
    revision: context.revision || 1,
    status: 'DRAFT',
    createdAt: context.now || new Date().toISOString(),
    inputFingerprint: fingerprint(q),
    input: clone(q),
    result: clone(result),
    customer: clone(context.customer || {}),
    seller: clone(context.seller || {}),
    immutable: true,
  };
}

/**
 * 核算验证专用演示报价（simulation=true，CIF、全费用 quoted）。
 * 数值与来源文案均为“不代表真实价格”的验证数据 —— 与旧系统一致。
 */
export function demo(today = new Date().toISOString().slice(0, 10)): QuoteInput {
  const q = makeQuote({ today, quantity: 600, description: '标准产品 · 计算验证专用' });
  const until = new Date(Date.parse(today + 'T00:00:00Z') + 30 * 86400000).toISOString().slice(0, 10);
  Object.assign(q, { simulation: true, term: 'CIF', validUntil: until, customerId: 'validation-customer' });
  Object.assign(q.route, {
    origin: '工厂交货点 A（示例）',
    loadingPort: '装运港 A（示例）',
    destinationPort: '目的港 B（示例）',
    handover: '承运人交接点 A（示例）',
    destinationPlace: '目的地 B（示例）',
    destinationCharges: 'buyer',
  });
  Object.assign(q.goods[0] as QuoteGoodsRow, { unitCost: '10', source: '数值验证，不代表企业成本', validUntil: until, status: 'quoted' });
  q.pricing.rate = '20';
  q.conditions.packingIncluded = true;
  q.conditions.payment = '30% advance, 70% before shipment — validation only';
  q.conditions.leadTime = '30 days from confirmed technical specification and deposit — validation only';
  const amounts: Record<string, string> = {
    loading: '20',
    inland: '100',
    customs: '30',
    exportDocs: '10',
    terminal: '40',
    documents: '10',
    onboard: '40',
    freight: '500',
  };
  q.costs.forEach((c) =>
    Object.assign(c, {
      amount: amounts[c.id] || '0',
      status: c.id === 'destination' ? 'na' : 'quoted',
      source: '数值验证，不代表实时运价',
      validUntil: until,
    }),
  );
  Object.assign(q.insurance, {
    mode: 'rate',
    rate: '0.3',
    source: '演示费率 0.3%，非保险公司报价',
    validUntil: until,
    routeConfirmed: true,
  });
  return q;
}

export { VERSION } from './incoterms.js';
