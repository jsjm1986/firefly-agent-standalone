/**
 * 报价域类型与常量 —— 镜像服务端 trade-core（packages/domain/src/trade）契约。
 *
 * 服务端权威原则：本模块只描述输入/输出形状与表单渲染所需的术语元数据；
 * 一切金额计算、校验与版本写入均由服务端完成，前端不做任何定价计算。
 */

/* ---------- 报价输入（POST calculate / POST quotations 的 body） ---------- */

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
}

export interface QuoteCostRow {
  id: string;
  label: string;
  stage: string;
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

export interface QuoteFxEntry {
  rate?: string;
  source?: string;
  asOf?: string;
}

export interface QuoteCargo {
  packages: string;
  grossKg: string;
  chargeableKg: string;
  cbm: string;
  containers: string;
  containerType: string;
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
  cargo: QuoteCargo;
  costs: QuoteCostRow[];
  insurance: QuoteInsurance;
  fx: Record<string, QuoteFxEntry>;
  conditions: { packingIncluded: boolean; payment: string; leadTime: string; exclusions: string };
  notes: string;
}

/* ---------- 服务端试算结果（POST calculate 响应 calculation） ---------- */

export interface QuoteIssue {
  code: string;
  message: string;
  path: string;
}

export interface QuoteCalcItem {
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

export interface QuoteCalcLine {
  id: string;
  label: string;
  stage: string;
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

export interface QuoteEvaluation {
  ready: boolean;
  issues: QuoteIssue[];
  warnings: QuoteIssue[];
  items: QuoteCalcItem[];
  lines: QuoteCalcLine[];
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

/* ---------- 不可变版本快照（GET quotations/:id 响应 version） ---------- */

export interface QuoteVersionSnapshot {
  id: string;
  revision: number;
  createdAt: string;
  status?: string;
  inputFingerprint?: string;
  opportunityId?: string | null;
  input: QuoteInput;
  result: QuoteEvaluation;
  customer: { id?: string; name?: string; country?: string };
  seller: { name?: string };
  immutable?: boolean;
}

/** GET quotations 列表行（服务端摘要形状）。 */
export interface QuoteVersionSummary {
  id: string;
  revision: number;
  customer: { id?: string; name?: string; country?: string };
  total: string | null;
  currency: string;
  term: string;
  createdAt: string;
  simulation: boolean;
}

/* ---------- 贸易单证 ---------- */

export type TradeDocumentType = 'QUOTATION' | 'PI' | 'INVOICE' | 'PACKING' | 'CONTRACT';

export interface TradeDocument {
  items?: Array<{ description: string; quantity: string; unit: string; unitPrice: string; amount: string }>;
  shipmentTotal?: string;
  id: string;
  type: TradeDocumentType;
  orderRef: string;
  shipmentRef: string;
  packages: string;
  grossKg: string;
  netKg: string;
  marks: string;
  terms: string;
  bank: string;
  versionId: string;
  revision?: number;
  status?: string;
  simulation?: boolean;
  createdAt: string;
}

/** 单证类型中文名。 */
export const DOC_TYPE_ZH: Record<TradeDocumentType, string> = {
  QUOTATION: '报价单',
  PI: '形式发票',
  INVOICE: '商业发票',
  PACKING: '装箱单',
  CONTRACT: '销售合同',
};

/** 单证类型英文标题（单证正文使用英文，对齐旧系统）。 */
export const DOC_TYPE_EN: Record<TradeDocumentType, string> = {
  QUOTATION: 'Quotation',
  PI: 'Proforma Invoice',
  INVOICE: 'Commercial Invoice',
  PACKING: 'Packing List',
  CONTRACT: 'Sales Contract',
};

/* ---------- 模板端点响应 ---------- */

export interface QuoteTemplateResponse {
  template: QuoteInput;
  terms: string[];
  currencies: string[];
  bases: Record<string, string>;
}

/* ---------- 术语元数据（仅表单渲染用；权威校验在服务端） ----------
 * 镜像 trade/incoterms 的 place/placeLabel/sea/main/insurance 五个结构性字段，
 * 用于决定指定交货地点输入框、保险区显隐与运输方式提示。 */
export interface TermMeta {
  label: string;
  name: string;
  place: 'origin' | 'handover' | 'loadingPort' | 'destinationPort' | 'destinationPlace';
  placeLabel: string;
  sea: boolean;
  main: boolean;
  insurance: boolean;
}

export const TERM_META: Record<string, TermMeta> = {
  SERVICE: {
    label: '服务交付',
    name: 'Service delivery',
    place: 'origin',
    placeLabel: '服务交付范围或方式',
    sea: false,
    main: false,
    insurance: false,
  },
  EXW: { label: '工厂交货', name: 'Ex Works', place: 'origin', placeLabel: '指定交货地点', sea: false, main: false, insurance: false },
  FCA: {
    label: '货交承运人',
    name: 'Free Carrier',
    place: 'handover',
    placeLabel: '指定交货地点 / 精确交接点',
    sea: false,
    main: false,
    insurance: false,
  },
  FOB: {
    label: '船上交货',
    name: 'Free On Board',
    place: 'loadingPort',
    placeLabel: '指定装运港',
    sea: true,
    main: false,
    insurance: false,
  },
  CFR: {
    label: '成本加运费',
    name: 'Cost and Freight',
    place: 'destinationPort',
    placeLabel: '指定目的港',
    sea: true,
    main: true,
    insurance: false,
  },
  CIF: {
    label: '成本、保险费加运费',
    name: 'Cost, Insurance and Freight',
    place: 'destinationPort',
    placeLabel: '指定目的港',
    sea: true,
    main: true,
    insurance: true,
  },
  CPT: {
    label: '运费付至',
    name: 'Carriage Paid To',
    place: 'destinationPlace',
    placeLabel: '指定目的地 / 精确地点',
    sea: false,
    main: true,
    insurance: false,
  },
  CIP: {
    label: '运费、保险费付至',
    name: 'Carriage and Insurance Paid To',
    place: 'destinationPlace',
    placeLabel: '指定目的地 / 精确地点',
    sea: false,
    main: true,
    insurance: true,
  },
};

/* ---------- 表单选项常量（中文文案对齐旧系统） ---------- */

export const PRICING_MODE_OPTIONS = [
  { value: 'margin', label: '销售毛利率' },
  { value: 'markup', label: '成本加价率' },
  { value: 'sell', label: '直接售价' },
];

export const TRANSPORT_MODE_OPTIONS = [
  { value: 'sea', label: '海运' },
  { value: 'inland_waterway', label: '内河运输' },
  { value: 'air', label: '空运' },
  { value: 'road', label: '公路' },
  { value: 'rail', label: '铁路' },
  { value: 'multi', label: '多式联运' },
];

export const HANDOVER_TYPE_OPTIONS = [
  { value: 'onboard', label: '在船上交货' },
  { value: 'carrier', label: '场站或承运人交接' },
];

export const DESTINATION_CHARGES_OPTIONS = [
  { value: 'buyer', label: '买方承担' },
  { value: 'included', label: '主运费已含' },
  { value: 'separate', label: '卖方单列' },
  { value: 'unknown', label: '尚未确认' },
];

export const COST_STATUS_OPTIONS = [
  { value: 'pending', label: '待询价' },
  { value: 'quoted', label: '已取得报价' },
  { value: 'included', label: '包含在其他项目' },
  { value: 'na', label: '有依据地不适用' },
];

export const COST_STATUS_ZH: Record<string, string> = Object.fromEntries(COST_STATUS_OPTIONS.map((item) => [item.value, item.label]));

export const GOODS_STATUS_OPTIONS = [
  { value: 'pending', label: '价格 / 成本待确认' },
  { value: 'quoted', label: '价格 / 成本已确认' },
];

export const INSURANCE_MODE_OPTIONS = [
  { value: 'premium', label: '固定保费' },
  { value: 'rate', label: '费率反算' },
  { value: 'included', label: '已包含在其他费用' },
];

export const INSURANCE_COVERAGE_OPTIONS = [
  { value: 'A', label: 'ICC(A) · 协会货物条款 A' },
  { value: 'B', label: 'ICC(B) · 协会货物条款 B' },
  { value: 'C', label: 'ICC(C) · 协会货物条款 C（最低保障）' },
];

/* ---------- 客户（workspace/open 聚合快照内的防御性形状） ---------- */

export interface CustomerLite {
  id: string;
  legalName: string;
  countryCode: string;
  domain: string;
  /** 演练客户（profile.sourceType === 'EXERCISE' 或 .invalid 域名） */
  exercise: boolean;
}
