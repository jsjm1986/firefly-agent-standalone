/**
 * Incoterms® 2020 规则常量、币种精度与费用定义 —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/domain/trade-core.cjs`。
 * 所有中文文案原样保留。
 */

export const VERSION = 'trade-2020.1';

/** 币种 → 小数位。报价币种必须在此表内。 */
export const currencies: Record<string, number> = {
  USD: 2,
  CNY: 2,
  EUR: 2,
  GBP: 2,
  JPY: 0,
  AUD: 2,
  SGD: 2,
  MYR: 2,
  AED: 2,
};

export type IncotermId = 'EXW' | 'FCA' | 'FOB' | 'CFR' | 'CIF' | 'CPT' | 'CIP';

export interface IncotermRule {
  /** 中文简称 */
  label: string;
  /** 英文名称 */
  name: string;
  /** 指定地点字段（route 上的键） */
  place: 'origin' | 'handover' | 'loadingPort' | 'destinationPort' | 'destinationPlace';
  /** 指定地点填写提示 */
  placeLabel: string;
  /** 是否仅适用海运/内河 */
  sea: boolean;
  /** 卖方是否承担主运输 */
  main: boolean;
  /** 卖方是否有默认保险义务 */
  insurance: boolean;
  /** 风险转移说明 */
  risk: string;
  /** 费用责任说明 */
  cost: string;
  /** 注意事项 */
  note: string;
}

export const terms: Record<IncotermId, IncotermRule> = {
  EXW: {
    label: '工厂交货',
    name: 'Ex Works',
    place: 'origin',
    placeLabel: '指定交货地点',
    sea: false,
    main: false,
    insurance: false,
    risk: '货物在约定地点备妥、供买方处置时交付；卖方无装上提货车辆的义务。',
    cost: '货物及约定包装。提货装车、出口清关和后续运输原则上由买方承担。',
    note: '跨境出口需确认买方能否办理出口手续；由卖方装车及办理出口时，应评估 FCA。',
  },
  FCA: {
    label: '货交承运人',
    name: 'Free Carrier',
    place: 'handover',
    placeLabel: '指定交货地点 / 精确交接点',
    sea: false,
    main: false,
    insurance: false,
    risk: '在指定地点交给买方指定承运人。卖方场所交货须装车；其他地点交货为卖方运输工具上准备卸货。',
    cost: '卖方承担至约定交接点的费用及出口手续，之后的主运输由买方安排。',
    note: '适用于集装箱场站交接、多式联运；交接地点和装卸责任必须明确。',
  },
  FOB: {
    label: '船上交货',
    name: 'Free On Board',
    place: 'loadingPort',
    placeLabel: '指定装运港',
    sea: true,
    main: false,
    insurance: false,
    risk: '货物装上买方指定船舶时，在装运港完成交付和风险转移。',
    cost: '卖方承担装船前费用、出口手续和装船费用；主运费由买方承担。',
    note: '仅用于海运 / 内河运输。货交集装箱场站而非船上时应评估 FCA。',
  },
  CFR: {
    label: '成本加运费',
    name: 'Cost and Freight',
    place: 'destinationPort',
    placeLabel: '指定目的港',
    sea: true,
    main: true,
    insurance: false,
    risk: '风险在装运港货物装船时转移，不随卖方支付运费延伸至目的港。',
    cost: '卖方支付至指定目的港的主运费；没有为买方投保的默认义务。',
    note: '目的港卸货费是否已包含在运输合同内，需要单独确认。',
  },
  CIF: {
    label: '成本、保险费加运费',
    name: 'Cost, Insurance and Freight',
    place: 'destinationPort',
    placeLabel: '指定目的港',
    sea: true,
    main: true,
    insurance: true,
    risk: '风险在装运港货物装船时转移；卖方另行安排至目的港的运输与保险。',
    cost: '卖方支付装船前费用、出口手续、主运费及约定保险；进口清关和税费通常由买方承担。',
    note: '默认最低保险范围为 ICC(C) 或同等条款，保额至少合同价的 110%；可另行约定更高保障。',
  },
  CPT: {
    label: '运费付至',
    name: 'Carriage Paid To',
    place: 'destinationPlace',
    placeLabel: '指定目的地 / 精确地点',
    sea: false,
    main: true,
    insurance: false,
    risk: '在约定交货点交给承运人时转移风险；多承运人场景需明确第一承运人交接点。',
    cost: '卖方承担出口手续及至指定目的地的运输费；保险非卖方默认义务。',
    note: '交货 / 风险交接点与运费支付到达点是两个独立地点。',
  },
  CIP: {
    label: '运费、保险费付至',
    name: 'Carriage and Insurance Paid To',
    place: 'destinationPlace',
    placeLabel: '指定目的地 / 精确地点',
    sea: false,
    main: true,
    insurance: true,
    risk: '在约定交货点交给承运人时转移风险；卖方支付运输和保险至指定目的地。',
    cost: '卖方承担出口手续、约定主运费及保险；进口清关与税费通常由买方承担。',
    note: '默认保险范围为 ICC(A) 或同等条款，保额至少合同价的 110%；条款变更须另行约定。',
  },
};

export type CostStage = 'goods' | 'origin' | 'main' | 'destination';

export interface CostDefinition {
  id: string;
  label: string;
  stage: CostStage;
}

/** 标准物流费用项目（顺序固定，影响问题清单与行项目顺序）。 */
export const definitions: readonly CostDefinition[] = [
  { id: 'loading', label: '提货装车 / 起运操作', stage: 'origin' },
  { id: 'inland', label: '起运地至交接点 / 装运港运输', stage: 'origin' },
  { id: 'customs', label: '出口报关 / 清关服务', stage: 'origin' },
  { id: 'exportDocs', label: '出口资料 / 证明文件', stage: 'origin' },
  { id: 'terminal', label: '起运港 / 场站操作 · THC 等', stage: 'origin' },
  { id: 'documents', label: '货代文件 / 舱单 / 提单费用', stage: 'origin' },
  { id: 'onboard', label: '装船及相关操作', stage: 'origin' },
  { id: 'freight', label: '主运输费及承运人附加费', stage: 'main' },
  { id: 'destination', label: '卖方承担的目的地费用', stage: 'destination' },
];

/** 计费基数中文说明。 */
export const bases: Record<string, string> = {
  shipment: '每票',
  unit: '每销售单位',
  package: '每包装件',
  container: '每柜（同柜型）',
  cbm: '每 m³',
  kg: '每计费公斤',
  tonne: '每毛重吨',
  wm: 'W/M · 吨或立方米取大',
};
