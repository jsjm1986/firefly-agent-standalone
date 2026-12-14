/**
 * 企业外贸能力诊断评估（四川贸产融合政企定制版 · 六力模型）共享契约。
 *
 * 严格承接：
 * - 《四川省推进贸产融合发展实施方案》（川商发〔2025〕16号）
 * - 省商务厅「百企领航·千企升级」外贸培育购买服务试点
 * - 《四川省特色农产品“出川出海”行动方案（2026—2030年）》
 * - 工信部《中小企业专精特新发展评价指标体系》与山东《内外贸一体化企业评价通则》合规红线
 */
import { z } from 'zod';

/* ---------- 1. 四川六大优势产业 + 通用制造差异化权重 ---------- */

export const SICHUAN_INDUSTRY_CODES = [
  'EQUIPMENT_MFG',
  'ELECTRONIC_INFO',
  'FOOD_TEXTILE',
  'ENERGY_CHEMICAL',
  'ADVANCED_MATERIALS',
  'BIOMEDICAL',
  'GENERAL_MFG',
] as const;

export type SichuanIndustryCode = (typeof SICHUAN_INDUSTRY_CODES)[number];

export const ASSESSMENT_DIMENSION_CODES = [
  'PRODUCT_TRADEABILITY',
  'CAPACITY_SUPPLY',
  'TECH_QUALITY',
  'MARKET_EXPANSION',
  'ORG_ASSURANCE',
  'FINANCE_RISK',
] as const;

export type AssessmentDimensionCode = (typeof ASSESSMENT_DIMENSION_CODES)[number];

export type SichuanIndustryProfile = {
  code: SichuanIndustryCode;
  label: string;
  shortLabel: string;
  statusJudgment: string;
  policyFocus: string;
  weights: Record<AssessmentDimensionCode, number>;
};

export const SICHUAN_INDUSTRY_PROFILES: Record<SichuanIndustryCode, SichuanIndustryProfile> = {
  EQUIPMENT_MFG: {
    code: 'EQUIPMENT_MFG',
    label: '装备制造（清洁能源 / 输变电 / 航空航天 / 轨交）',
    shortLabel: '装备制造',
    statusJudgment: '四川机械装备净创汇主力，具备整机与工程配套比较优势，重点挖掘有产能无实绩的专精特新制造企业。',
    policyFocus: '推动清洁能源装备、输配电设备、轨交及航空配套由单机出口向「整机+服务」及海外 EPC 配套升级。',
    weights: {
      PRODUCT_TRADEABILITY: 20,
      CAPACITY_SUPPLY: 15,
      TECH_QUALITY: 25,
      MARKET_EXPANSION: 15,
      ORG_ASSURANCE: 10,
      FINANCE_RISK: 15,
    },
  },
  ELECTRONIC_INFO: {
    code: 'ELECTRONIC_INFO',
    label: '电子信息（元器件 / 整机 / 软件服务）',
    shortLabel: '电子信息',
    statusJudgment: '全省外向度最高产业，但加工贸易比重偏高、自主品牌与高附加值核心元器件出口仍有较大跃升空间。',
    policyFocus: '不追低端增量追质量：推动加工贸易向自主品牌、核心元器件与工业软件服务出海升级。',
    weights: {
      PRODUCT_TRADEABILITY: 20,
      CAPACITY_SUPPLY: 15,
      TECH_QUALITY: 20,
      MARKET_EXPANSION: 20,
      ORG_ASSURANCE: 10,
      FINANCE_RISK: 15,
    },
  },
  FOOD_TEXTILE: {
    code: 'FOOD_TEXTILE',
    label: '食品轻纺（特色农产品 / 食品饮料 / 轻工纺织）',
    shortLabel: '食品轻纺',
    statusJudgment: '四川特色优势明显但外向度偏低，出口增长空间最大，核心卡点集中在国际食品/安全认证、冷链与品牌化。',
    policyFocus: '衔接《四川省特色农产品“出川出海”行动方案（2026—2030年）》，重点突破国际食品认证、冷链物流与海外品牌渠道。',
    weights: {
      PRODUCT_TRADEABILITY: 25,
      CAPACITY_SUPPLY: 15,
      TECH_QUALITY: 20,
      MARKET_EXPANSION: 15,
      ORG_ASSURANCE: 10,
      FINANCE_RISK: 15,
    },
  },
  ENERGY_CHEMICAL: {
    code: 'ENERGY_CHEMICAL',
    label: '能源化工（绿色化工 / 氢能 / 油气装备）',
    shortLabel: '能源化工',
    statusJudgment: '依托四川天然气化工与清洁能源基地优势，须重点应对欧盟 CBAM 碳关税与危险品国际运输合规门槛。',
    policyFocus: '推动绿色化工、氢能装备出口，提前完成产品碳足迹核算与欧盟 CBAM 合规应对。',
    weights: {
      PRODUCT_TRADEABILITY: 20,
      CAPACITY_SUPPLY: 15,
      TECH_QUALITY: 25,
      MARKET_EXPANSION: 10,
      ORG_ASSURANCE: 15,
      FINANCE_RISK: 15,
    },
  },
  ADVANCED_MATERIALS: {
    code: 'ADVANCED_MATERIALS',
    label: '先进材料（钒钛 / 锂电 / 晶硅光伏 / 新材料）',
    shortLabel: '先进材料',
    statusJudgment: '钒钛、锂电、晶硅光伏特色比较优势显著，正面临欧盟新电池法规、碳足迹声明与供应链溯源硬要求。',
    policyFocus: '对标欧盟电池法与碳足迹标准，推动由初级原料出口向「高端材料+技术标准许可」高附加值形态跃升。',
    weights: {
      PRODUCT_TRADEABILITY: 20,
      CAPACITY_SUPPLY: 15,
      TECH_QUALITY: 25,
      MARKET_EXPANSION: 15,
      ORG_ASSURANCE: 10,
      FINANCE_RISK: 15,
    },
  },
  BIOMEDICAL: {
    code: 'BIOMEDICAL',
    label: '医药健康（医疗器械 / 精密光学 / 生物医药）',
    shortLabel: '医药健康',
    statusJudgment: '高附加值战略赛道，国际准入壁垒最高，成败高度取决于 FDA/CE/ISO 13485 认证突破与临床合规能力。',
    policyFocus: '聚焦高端医疗器械与精密仪器，依托认证补贴与临床注册辅导加速 FDA/CE 准入突破。',
    weights: {
      PRODUCT_TRADEABILITY: 20,
      CAPACITY_SUPPLY: 10,
      TECH_QUALITY: 30,
      MARKET_EXPANSION: 15,
      ORG_ASSURANCE: 10,
      FINANCE_RISK: 15,
    },
  },
  GENERAL_MFG: {
    code: 'GENERAL_MFG',
    label: '通用制造与综合工业（标准均衡权重）',
    shortLabel: '通用制造',
    statusJudgment: '按四川工业企业外贸能力通用六力标准权重开展全面诊断，兼顾产品适贸性、制造供给、技术认证与风控保障。',
    policyFocus: '依托「贸产融合」与「百企领航·千企升级」梯度培育机制，先定首单路径、再补关键短板。',
    weights: {
      PRODUCT_TRADEABILITY: 20,
      CAPACITY_SUPPLY: 15,
      TECH_QUALITY: 20,
      MARKET_EXPANSION: 15,
      ORG_ASSURANCE: 15,
      FINANCE_RISK: 15,
    },
  },
};

/* ---------- 2. 六维 24 项二级指标权威目录 ---------- */

export type AssessmentIndicatorMeta = {
  code: string;
  dimension: AssessmentDimensionCode;
  label: string;
  description: string;
  dataSource: string;
};

export const ASSESSMENT_DIMENSION_LABELS: Record<AssessmentDimensionCode, string> = {
  PRODUCT_TRADEABILITY: '产品适贸力',
  CAPACITY_SUPPLY: '产能供给力',
  TECH_QUALITY: '技术质量力',
  MARKET_EXPANSION: '市场开拓力',
  ORG_ASSURANCE: '组织保障力',
  FINANCE_RISK: '财务风控力',
};

export const ASSESSMENT_INDICATOR_CATALOG: readonly AssessmentIndicatorMeta[] = [
  // ① 产品适贸力
  {
    code: 'PT1',
    dimension: 'PRODUCT_TRADEABILITY',
    label: '国际市场需求品类匹配度',
    description: '核心产品/服务是否属于海外稳定采购需求品类，具备清晰应用场景',
    dataSource: '企业资料库、企业画像产品清单、市场分析报告',
  },
  {
    code: 'PT2',
    dimension: 'PRODUCT_TRADEABILITY',
    label: 'HS 编码可归类性与比较优势（RCA）',
    description: '产品型号、材质与工艺是否清晰可归类海关 HS 编码，具备成本/技术比较优势',
    dataSource: '价目表 HS 编码、产品规格书、川商发〔2025〕16 号适贸目录口径',
  },
  {
    code: 'PT3',
    dimension: 'PRODUCT_TRADEABILITY',
    label: '单位货值与跨境运距适配度',
    description: '货值密度、包装体积/重量及保质/易损特征是否适合海运/空运/中欧班列长途运输',
    dataSource: '包装参数表、产品手册与交付说明',
  },
  {
    code: 'PT4',
    dimension: 'PRODUCT_TRADEABILITY',
    label: '出口管制与双用途合规性',
    description: '是否涉及出口管制清单、两用物项、敏感技术或目标国禁限壁垒',
    dataSource: '合规声明、产品应用场景与禁限边界主张',
  },

  // ② 产能供给力
  {
    code: 'CS1',
    dimension: 'CAPACITY_SUPPLY',
    label: '产能利用率与富余出口产能',
    description: '国内产线是否存在可供海外新增订单调配的富余产能或扩产空间',
    dataSource: '产能说明资料、补充快答（产能富余度）',
  },
  {
    code: 'CS2',
    dimension: 'CAPACITY_SUPPLY',
    label: '小批量多批次试单承接能力',
    description: '起订量（MOQ）是否支持海外新买家首单试样与小批量验厂订单',
    dataSource: '价目表 MOQ、商务边界与补充快答',
  },
  {
    code: 'CS3',
    dimension: 'CAPACITY_SUPPLY',
    label: '柔性生产与 OEM/ODM 定制能力',
    description: '是否支持按目标国电压/接口/包装/标准进行柔性改型与贴牌定制',
    dataSource: '企业画像制造能力、工艺设备与定制条款',
  },
  {
    code: 'CS4',
    dimension: 'CAPACITY_SUPPLY',
    label: '交货周期与供应链履约稳定性',
    description: '标准交期是否清晰可控，关键原材料供应与历史交付记录是否稳定',
    dataSource: '交期原则、价目表交期、历史项目案例',
  },

  // ③ 技术质量力
  {
    code: 'TQ1',
    dimension: 'TECH_QUALITY',
    label: '研发投入与技术创新实力',
    description: '是否具备专精特新/高企资质、自主研发团队及持续产品迭代能力',
    dataSource: '企业荣誉资质、研发说明与企业画像',
  },
  {
    code: 'TQ2',
    dimension: 'TECH_QUALITY',
    label: '核心专利与海外知识产权（PCT）',
    description: '发明专利、实用新型、PCT 国际专利及自有商标保护布局情况',
    dataSource: '专利证书资料、企业画像竞争壁垒',
  },
  {
    code: 'TQ3',
    dimension: 'TECH_QUALITY',
    label: '国际认证与检测报告持有度',
    description: '是否持有 CE / FDA / UL / IEC / ISO / 型式试验等海外准入硬资质',
    dataSource: '证书资料库、已核准 CERTIFICATION 事实、补充快答',
  },
  {
    code: 'TQ4',
    dimension: 'TECH_QUALITY',
    label: '目标国技术标准与碳足迹合规',
    description: '产品技术标准是否对标国际规范（IEC/ASTM/EN）并关注 EU CBAM/电池法等绿色门槛',
    dataSource: '技术标准资料、企业画像质量控制与补充快答',
  },

  // ④ 市场开拓力
  {
    code: 'ME1',
    dimension: 'MARKET_EXPANSION',
    label: '现有海外客户与代理商基础',
    description: '是否已有历史出口国别、海外项目案例、在手询盘或海外代理网络',
    dataSource: '历史出口案例、工作区客户档案与实绩快答',
  },
  {
    code: 'ME2',
    dimension: 'MARKET_EXPANSION',
    label: '英文产品资料与海外官网独立站',
    description: '是否具备规范英文目录/规格书、多语种介绍及可访问的企业英文官网',
    dataSource: '资料库语种、企业画像双语摘要与证明素材',
  },
  {
    code: 'ME3',
    dimension: 'MARKET_EXPANSION',
    label: '境外展会与国际项目对接经验',
    description: '是否参加过境外专业展、广交会或具备海外 EPC/业主招投标对接经历',
    dataSource: '项目案例、企业资料库与市场调研证据',
  },
  {
    code: 'ME4',
    dimension: 'MARKET_EXPANSION',
    label: '跨境数字营销与自动开发能力',
    description: '是否具备企业邮箱发信体系、海外社媒/跨境平台或 AI 自动化获客工具基础',
    dataSource: '系统邮箱连接与托管配置状态、营销资产记录',
  },

  // ⑤ 组织保障力
  {
    code: 'OA1',
    dimension: 'ORG_ASSURANCE',
    label: '外贸专职岗位与团队配置',
    description: '是否设立独立外贸部/业务员，或明确配置代运营/AI 托管协同机制',
    dataSource: '补充快答（团队配置）、工作区成员规模',
  },
  {
    code: 'OA2',
    dimension: 'ORG_ASSURANCE',
    label: '负责人出海意愿与战略承诺',
    description: '企业一把手对开拓海外市场的决心、试错容忍度与资源投入意愿',
    dataSource: '补充快答（负责人出海意愿）',
  },
  {
    code: 'OA3',
    dimension: 'ORG_ASSURANCE',
    label: '外语与外贸单证专业人才储备',
    description: '团队是否具备英语/小语种沟通、国际贸易术语（Incoterms）及关务单证能力',
    dataSource: '补充快答、资料库组织介绍',
  },
  {
    code: 'OA4',
    dimension: 'ORG_ASSURANCE',
    label: '进出口经营权与海关备案就绪度',
    description: '是否已完成对外贸易经营者/海关报关单位备案、电子口岸与外汇名录登记',
    dataSource: '补充快答（进出口权与海关备案）、资质资料',
  },

  // ⑥ 财务风控力
  {
    code: 'FR1',
    dimension: 'FINANCE_RISK',
    label: '出口账期与前期拓市投入承受力',
    description: '现金流能否支撑认证、寄样、参展及合理结算账期等出海前期投入',
    dataSource: '补充快答（财务风控准备）、商务结算条款',
  },
  {
    code: 'FR2',
    dimension: 'FINANCE_RISK',
    label: '出口信用保险与收汇安全保障',
    description: '是否投保中国信保/小微统保或采用 T/T 预付款 + 不可撤销信用证等风控手段',
    dataSource: '补充快答、付款条件与风控原则',
  },
  {
    code: 'FR3',
    dimension: 'FINANCE_RISK',
    label: '汇率避险与多币种报价核算能力',
    description: '是否建立美元/欧元外币底价体系、汇率波动预留空间及锁汇意识',
    dataSource: '基础价目表币种/毛利配置、正式报价历史',
  },
  {
    code: 'FR4',
    dimension: 'FINANCE_RISK',
    label: '应收账款与存货周转健康度',
    description: '是否具备健康的垫资与库存周转边界，避免因海外回款周期拖累内贸主业',
    dataSource: '补充快答、商务边界与财务资料',
  },
];

/* ---------- 3. 四类分档、三级培育梯队与八大堵点标签 ---------- */

export const ASSESSMENT_GRADES = ['A', 'B', 'C', 'D'] as const;
export type AssessmentGrade = (typeof ASSESSMENT_GRADES)[number];

export const ASSESSMENT_GRADE_META: Record<
  AssessmentGrade,
  { label: string; scoreRange: string; meaning: string; disposalDirection: string }
> = {
  A: {
    label: 'A类·出口优化型',
    scoreRange: '80–100 分',
    meaning: '已具备完整出口能力与较好国际竞争力，可进入规模化拓展与品牌升级阶段。',
    disposalDirection: '品牌出海、海外仓/海外建厂、链主带动上下游抱团出海、参与国际标准制定。',
  },
  B: {
    label: 'B类·出口就绪型',
    scoreRange: '61–79 分',
    meaning: '产品与供给能力基本具备，主要缺少稳定海外订单、精准客户渠道或首单风控兜底。',
    disposalDirection: '精准买家对接、境外展会拓市、「单一窗口+出口信保」兜底与 AI 外贸托管快速破零。',
  },
  C: {
    label: 'C类·能力补强型',
    scoreRange: '41–60 分',
    meaning: '具备明显出口潜力，但在认证、外贸人才、单证流程或资金风控上存在明确短板。',
    disposalDirection: '一企一策精准补短板（国际认证补贴、外综服代办、人才托管培训、合规辅导），补齐后启动首单。',
  },
  D: {
    label: 'D类·暂不适贸型',
    scoreRange: '0–40 分',
    meaning: '当前资料完整度偏低或核心产能/合规/出海条件尚未成熟，暂不宜大规模盲目投入冷开发。',
    disposalDirection: '纳入重点培育观察库，优先补齐核心产品资料、合规准入与产能/团队基础，条件成熟后复评。',
  },
};

export const CULTIVATION_TIERS = ['SEED_BREAKTHROUGH', 'GROWTH_BACKBONE', 'INDUSTRY_LEADER'] as const;
export type CultivationTier = (typeof CULTIVATION_TIERS)[number];

export const CULTIVATION_TIER_META: Record<CultivationTier, { label: string; threshold: string; coreMeasures: string[] }> = {
  SEED_BREAKTHROUGH: {
    label: '破零种子层',
    threshold: '年进出口额 100 万元以下或零实绩',
    coreMeasures: [
      '申报「一站式启航包」：海关备案 + 外汇开户 + 首单报关 + 退税申报外综服全流程代办',
      '申领小微企业「单一窗口+出口信保」免费统保，降低首单收汇顾虑',
      '申请境外/广交会展位补贴或跨境电商/AI 托管低成本试单实现首单破零',
    ],
  },
  GROWTH_BACKBONE: {
    label: '成长骨干层',
    threshold: '年进出口额 100 万–2000 万元',
    coreMeasures: [
      '申报境外专业展会补贴与国际认证（CE/FDA/UL/IEC）费用支持',
      '对接「白名单」银行授信与出口信保保单融资，放大接单资金杠杆',
      '布局国际商标注册、海外仓补贴与独立站+AI 精准客户开发体系',
    ],
  },
  INDUSTRY_LEADER: {
    label: '行业领军层',
    threshold: '年进出口额 2000 万元以上',
    coreMeasures: [
      '支持主导或参与国际标准制定，提升「四川造」自主品牌溢价',
      '牵头组建产业链出海联盟，以链主身份带动省内配套中小企业抱团出海',
      '争取技术改造与贷款贴息及贸易摩擦「一对一」协调预警服务',
    ],
  },
};

export const BOTTLENECK_CODES = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'] as const;
export type BottleneckCode = (typeof BOTTLENECK_CODES)[number];

export type BottleneckCatalogItem = {
  code: BottleneckCode;
  label: string;
  manifestation: string;
  policyTools: string[];
  authorities: string[];
  fireflyAction: string;
  fireflyRoute: string;
};

export const BOTTLENECK_CATALOG: Record<BottleneckCode, BottleneckCatalogItem> = {
  T1: {
    code: 'T1',
    label: '不敢做（收汇与首单风险顾虑）',
    manifestation: '担心海外买家违约收不到款、汇率亏损或交易纠纷，迟迟不敢迈出首单。',
    policyTools: ['「单一窗口+出口信保」小微外贸企业统保政策（参照单一买方最高 15 万美元风险兜底）', '首单风险评估与买家资信核查支持'],
    authorities: ['四川省商务厅', '中国信保四川分公司'],
    fireflyAction: '在报价与底价表中预设「30%–50% T/T 预付款 + 发货前付清」严风控条款',
    fireflyRoute: '/quotation',
  },
  T2: {
    code: 'T2',
    label: '不会做（缺报关退税外汇单证经验）',
    manifestation: '不熟悉海关备案、外汇收结汇、报关出口退税与国际贸易单证操作流程。',
    policyTools: [
      '省商务厅「百企领航·千企升级」外综服购买服务试点，委托外综服企业一站式代办备案/报关/退税',
      '「破零种子」企业「一对一」服务专员全流程辅导',
    ],
    authorities: ['四川省商务厅', '成都海关', '地方经信/商务主管部门'],
    fireflyAction: '使用系统「确定性报价 + 自动生成 PI/发票/装箱单/合同 PDF」标准化出单',
    fireflyRoute: '/quotation',
  },
  T3: {
    code: 'T3',
    label: '无资质认证（缺目标国准入硬证书）',
    manifestation: '缺少 CE / FDA / UL / IEC / ISO 或目标国强制产品认证与型式试验报告。',
    policyTools: ['省级/市州国际市场准入与产品认证费用补贴', '重点产业国际标准对标与检测机构绿色通道'],
    authorities: ['四川省经信厅', '四川省商务厅', '市场监管部门'],
    fireflyAction: '在选市场阶段优先布局准入壁垒相对友好的增量市场，同步规划目标国认证排期',
    fireflyRoute: '/market',
  },
  T4: {
    code: 'T4',
    label: '无渠道（有好产品缺海外精准买家）',
    manifestation: '产品具备制造竞争力，但缺少海外客户名单、代理商、英文独立站与持续获客渠道。',
    policyTools: ['「川行天下」境外重点展会展位费补贴与经贸团组对接', '公共海外仓补贴、独立站建设与数字化营销专项支持'],
    authorities: ['四川省商务厅', '四川省贸促会'],
    fireflyAction: '启动全球市场分析与买家精准匹配，并用多步开发序列持续触达海外采购负责人',
    fireflyRoute: '/market',
  },
  T5: {
    code: 'T5',
    label: '无人才（无专职外贸与外语团队）',
    manifestation: '未设立外贸岗位或仅由内贸/老板兼职，缺乏多语种商务沟通与持续跟进人力。',
    policyTools: ['经信/商务系统外贸实务与跨境电商专项人才培训', '外综服业务托管与数字化外贸工具补贴'],
    authorities: ['四川省经信厅', '四川省商务厅'],
    fireflyAction: '开启「萤火 AI 外贸自动托管（稳健批示）」，由 AI 承担多语种写信、跟进与来信初筛',
    fireflyRoute: '/settings?tab=autopilot',
  },
  T6: {
    code: 'T6',
    label: '资金约束（难承受账期与前期投入）',
    manifestation: '应收账款或存货占用高，难以承受海外长账期（OA 60–90 天）及前期认证/参展投入。',
    policyTools: ['出口信保保单质押融资与「白名单」银行外贸专项授信', '中小微制造企业应收账款融资与贴息支持'],
    authorities: ['四川省经信厅', '省委金融办 / 合作银行', '中国信保四川分公司'],
    fireflyAction: '严格锁定预付款比例与毛利底线，优先筛选支持 T/T 或即期 L/C 的中小批量订单',
    fireflyRoute: '/quotation',
  },
  T7: {
    code: 'T7',
    label: '产能不足（国内产线已近饱和）',
    manifestation: '当前国内订单基本满产，短时间内缺乏可稳定交付海外新增订单的富余产能。',
    policyTools: ['优先纳入省经信厅工业企业技术改造、数字化车间与扩产贷款贴息支持', '暂缓盲目大规模出海，先做高毛利标杆试单'],
    authorities: ['四川省经信厅'],
    fireflyAction: '将托管每日发信上限控制在 5–10 封精选大客户试单节奏，避免接单后交付违约',
    fireflyRoute: '/settings?tab=autopilot',
  },
  T8: {
    code: 'T8',
    label: '合规风险（出口管制 / 碳关税 / 知识产权壁垒）',
    manifestation: '产品涉及两用物项/出口管制、欧盟 CBAM 碳关税、电池法溯源或潜在反倾销/专利壁垒。',
    policyTools: ['涉外贸易合规辅导、两用物项出口许可指导与贸易救济「一对一」预警', '产品碳足迹核算与绿色制造体系认证支持'],
    authorities: ['四川省商务厅', '成都海关', '四川省贸促会'],
    fireflyAction: '先在资料库补充合规与认证说明，选市场时避开高壁垒/受限国别并规范对外话术边界',
    fireflyRoute: '/library',
  },
};

export const FIRST_ORDER_PATHS = ['SELF_EXPORT', 'FOREIGN_TRADE_SERVICE', 'CROSS_BORDER_PILOT', 'CHAIN_LEADER_SUPPORT'] as const;

export type FirstOrderPathCode = (typeof FIRST_ORDER_PATHS)[number];

export const FIRST_ORDER_PATH_LABELS: Record<FirstOrderPathCode, string> = {
  SELF_EXPORT: '自主直接出口（自营进出口权 + AI 精准拓客）',
  FOREIGN_TRADE_SERVICE: '外综服代理出口（一站式代办备案/报关/退税/收汇）',
  CROSS_BORDER_PILOT: '小单跨境试单（低成本样单验证 + 展会/数字营销破零）',
  CHAIN_LEADER_SUPPORT: '链主企业配套出海（借船出海 / 海外 EPC 工程配套）',
};

/* ---------- 4. 极简 8 题补充快答 Schema ---------- */

export const ENTERPRISE_HONOR_OPTIONS = [
  'ABOVE_SCALE', // 规上工业企业
  'PROVINCIAL_SRDI', // 省级专精特新
  'NATIONAL_LITTLE_GIANT', // 国家专精特新“小巨人”
  'NATIONAL_CHAMPION', // 国家制造业单项冠军
  'HIGH_TECH', // 国家高新技术企业
  'INNOVATIVE_SME', // 创新型中小企业
] as const;

export const ENTERPRISE_HONOR_LABELS: Record<(typeof ENTERPRISE_HONOR_OPTIONS)[number], string> = {
  ABOVE_SCALE: '规上工业企业',
  PROVINCIAL_SRDI: '省级专精特新企业',
  NATIONAL_LITTLE_GIANT: '国家专精特新“小巨人”',
  NATIONAL_CHAMPION: '国家制造业单项冠军',
  HIGH_TECH: '国家高新技术企业',
  INNOVATIVE_SME: '创新型中小企业',
};

export const tradeAssessmentSupplementSchema = z.object({
  industry: z.enum(SICHUAN_INDUSTRY_CODES).optional(),
  annualExportBand: z.enum(['ZERO', 'UNDER_1M', 'BETWEEN_1M_20M', 'OVER_20M']).optional(),
  enterpriseHonors: z.array(z.enum(ENTERPRISE_HONOR_OPTIONS)).max(6).optional(),
  customsAndLicense: z.enum(['BOTH_READY', 'IN_PROGRESS', 'NONE']).optional(),
  tradeTeamSetup: z.enum(['DEDICATED_TEAM', 'PART_TIME', 'NONE']).optional(),
  leadershipCommitment: z.enum(['STRONG', 'CAUTIOUS', 'LOW']).optional(),
  capacitySpare: z.enum(['AMPLE_FLEXIBLE', 'MODERATE', 'SATURATED']).optional(),
  financeRiskReadiness: z.enum(['STRONG_INSURED', 'MODERATE_NEED_TT', 'TIGHT']).optional(),
  certificationsNote: z.string().trim().max(500).optional(),
  exportControlRisk: z.enum(['NONE', 'UNCERTAIN', 'CONTROLLED']).optional(),
  extraNote: z.string().trim().max(1000).optional(),
  updatedAt: z.string().optional(),
});

export type TradeAssessmentSupplement = z.infer<typeof tradeAssessmentSupplementSchema>;

/* ---------- 5. 完整《外贸能力诊断报告》数据结构 ---------- */

export type IndicatorEvidenceStatus = 'EVIDENCE' | 'INFERENCE' | 'MISSING';

export type AssessedIndicator = {
  code: string;
  dimension: AssessmentDimensionCode;
  label: string;
  score: number; // 0-100
  status: IndicatorEvidenceStatus;
  evidenceExcerpt: string | null;
  evidenceSourceTitle: string | null;
  rationale: string;
};

export type AssessedDimension = {
  code: AssessmentDimensionCode;
  label: string;
  weight: number; // integer percentage, 6 dimensions sum to 100
  score: number; // 0-100 rounded
  weightedScore: number; // score * weight / 100 rounded to 1 decimal
  summary: string;
  indicators: AssessedIndicator[];
};

export type AssessedBottleneck = {
  code: BottleneckCode;
  label: string;
  severity: 'HIGH' | 'MEDIUM';
  manifestation: string;
  evidenceReason: string;
  policyTools: string[];
  authorities: string[];
  fireflyAction: string;
  fireflyRoute: string;
};

export type PolicyMatchItem = {
  policyName: string;
  authority: string;
  matchReason: string;
  actionTip: string;
  linkedBottleneck?: BottleneckCode;
};

export type TargetMarketAdviceItem = {
  regionOrCountry: string;
  fitReason: string;
  entryRequirement: string;
};

export type RoadmapPhaseItem = {
  phase: string;
  timeframe: string;
  objective: string;
  milestones: string[];
  kpi: string;
};

export type AssessmentSoftLinkage = {
  marketHint: string | null;
  quotationHint: string | null;
  autopilotHint: string | null;
};

export type AssessmentRegionScope = 'SICHUAN' | 'NATIONAL';

export type TradeCapabilityAssessment = {
  id: string;
  companyId: string;
  companyName: string;
  regionScope?: AssessmentRegionScope;
  regionLabel?: string;
  version: number;
  mode: 'INITIAL_AUTO' | 'COMPLETE_WITH_SUPPLEMENT';
  assessedAt: string;
  modelProvider: string;
  modelName: string;
  industry: SichuanIndustryCode;
  industryLabel: string;
  industryStatus: string;
  industryFocus: string;
  totalScore: number; // 0-100
  grade: AssessmentGrade;
  gradeLabel: string;
  gradeMeaning: string;
  disposalDirection: string;
  redlineTriggered: boolean;
  redlineReason: string | null;
  cultivationTier: CultivationTier;
  cultivationTierLabel: string;
  cultivationThreshold: string;
  cultivationMeasures: string[];
  enterpriseHonors: string[];
  dataCoveragePct: number; // 0-100
  evidenceCount: number;
  inferenceCount: number;
  missingCount: number;
  sourceCount: number;
  approvedClaimCount: number;
  threeLayerDiagnosis: {
    potency: string;
    capability: string;
    bottleneckSummary: string;
  };
  dimensions: AssessedDimension[];
  bottlenecks: AssessedBottleneck[];
  firstOrderPath: {
    recommended: FirstOrderPathCode;
    label: string;
    rationale: string;
    alternatives: string[];
  };
  targetMarketAdvice: TargetMarketAdviceItem[];
  policyMatches: PolicyMatchItem[];
  roadmap12Months: RoadmapPhaseItem[];
  supplementQuestionsPending: string[];
  softLinkage: AssessmentSoftLinkage;
  supplementSnapshot: TradeAssessmentSupplement | null;
};

/** 供右侧「外贸进度本」与各页面软联动复用的精简评估摘要。 */
export type TradeAssessmentBriefSummary = {
  id: string;
  version: number;
  mode: 'INITIAL_AUTO' | 'COMPLETE_WITH_SUPPLEMENT';
  totalScore: number;
  grade: AssessmentGrade;
  gradeLabel: string;
  cultivationTierLabel: string;
  industryLabel: string;
  dataCoveragePct: number;
  redlineTriggered: boolean;
  topBottlenecks: Array<{ code: BottleneckCode; label: string }>;
  softLinkage: AssessmentSoftLinkage;
  assessedAt: string;
};
