/**
 * 企业外贸能力诊断评估核心引擎（四川贸产融合政企定制版 · 六力模型）。
 *
 * 设计原则：
 * 1. 所有 24 项二级指标均保留「资料实证 / 合理推断 / 资料待补充」标记与来源摘录，绝不无中生有；
 * 2. 支持「AI 深度语义取证 + 确定性加权计分」双层配合：LLM 仅提供每项指标的证据摘录、理由、建议分与市场/路径建议，
 *    六维得分、行业差异化加权总分、A/B/C/D 分档、合规红线一票降档、T1–T8 堵点与四川政企政策匹配全部由本模块确定性计算；
 * 3. 在无外部 LLM 或本地测试场景下，内置纯确定性资料启发式分析器，直接基于企业资料库 + 企业画像 + 补充快答产出高质量诊断报告。
 */
import {
  ASSESSMENT_DIMENSION_CODES,
  ASSESSMENT_DIMENSION_LABELS,
  ASSESSMENT_GRADE_META,
  ASSESSMENT_INDICATOR_CATALOG,
  BOTTLENECK_CATALOG,
  CULTIVATION_TIER_META,
  ENTERPRISE_HONOR_LABELS,
  FIRST_ORDER_PATH_LABELS,
  SICHUAN_INDUSTRY_PROFILES,
  type AssessedBottleneck,
  type AssessedDimension,
  type AssessedIndicator,
  type AssessmentDimensionCode,
  type AssessmentGrade,
  type AssessmentRegionScope,
  type AssessmentSoftLinkage,
  type BottleneckCode,
  type CultivationTier,
  type FirstOrderPathCode,
  type IndicatorEvidenceStatus,
  type PolicyMatchItem,
  type RoadmapPhaseItem,
  type SichuanIndustryCode,
  type TargetMarketAdviceItem,
  type TradeAssessmentBriefSummary,
  type TradeAssessmentSupplement,
  type TradeCapabilityAssessment,
} from '@firefly/shared';
import { directory } from '../market/market-scope.js';

export type AssessmentSourceFact = {
  id: string;
  title: string;
  kind: string;
  extractedText: string;
};

export type AssessmentClaimFact = {
  id: string;
  category: string;
  product?: string | null;
  claimText: string;
  status: string;
  sensitive: boolean;
  evidenceExcerpt?: string | null;
};

export type AssessmentContextInput = {
  company: { id: string; legalName: string; displayName: string; industry?: string | null };
  sources: AssessmentSourceFact[];
  profile: Record<string, unknown> | null;
  claims: AssessmentClaimFact[];
  marketReports: Array<{ countries: string[]; product?: string | null; summary?: string | null }>;
  priceCatalogCount: number;
  priceCatalogHasHsCode: boolean;
  priceCatalogCurrencies: string[];
  priceCatalogMinMoq: number | null;
  mailReady: boolean;
  autopilotEnabled: boolean;
  customerCount: number;
  orderCount: number;
  memberCount: number;
  supplement: TradeAssessmentSupplement | null;
};

export type LlmIndicatorEvaluation = {
  code: string;
  score: number;
  status: IndicatorEvidenceStatus;
  evidenceExcerpt?: string | null;
  evidenceSourceTitle?: string | null;
  rationale: string;
};

export type LlmAssessmentOverlay = {
  industry?: SichuanIndustryCode;
  indicators: LlmIndicatorEvaluation[];
  redlineTriggered?: boolean;
  redlineReason?: string | null;
  targetMarketAdvice?: TargetMarketAdviceItem[];
  potencyNote?: string;
  capabilityNote?: string;
};

const clampScore = (n: number): number => Math.max(0, Math.min(100, Math.round(Number.isFinite(n) ? n : 0)));

const COUNTRY_NAME_BY_CODE = new Map(directory.map((place) => [place.code.toUpperCase(), place.name]));

function formatCountryLabel(raw: string): string {
  const trimmed = raw.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) {
    const code = trimmed.toUpperCase();
    const zh = COUNTRY_NAME_BY_CODE.get(code);
    return zh ? `${zh}（${code}）` : code;
  }
  return trimmed;
}

const NEGATED_CONTROL_RE =
  /(?:(?:不涉及|非|无|不含|未涉及|不存在|不属于|并非|免于|无涉|遵守|符合|通过|已完成|not\s+subject\s+to|not\s+involved\s+in|no\s+|non[-\s]?|compliant\s+with|compliance\s+with)(?:[^\n。；;，,!！]{0,16})(?:军工|导弹|核材料|两用物项|出口管制|制裁清单|涉军|restricted\s+military|export\s+control)|(?:出口管制|两用物项)(?:合规(?:自查|审查|管理|声明)?|核查通过))/gi;

const EXPORT_TRACK_RECORD_RE =
  /(?:已?出口(?:至|到|过)|远销(?:至|到)?|销往(?:海外|欧美|东南亚|拉美|中东|非洲)|海外(?:供货|交付|中标|装机|运行|工程业绩)|出口业绩|出口实绩|exported\s+to|overseas\s+(?:delivery|deliveries|track\s+record|projects?\s+completed))/i;

const SICHUAN_REGION_RE =
  /四川|成都|绵阳|德阳|宜宾|泸州|乐山|自贡|南充|眉山|遂宁|内江|资阳|达州|攀枝花|广元|巴中|雅安|广安|阿坝|甘孜|凉山|天府新区|蓉城|川企|川商|川菜|川茶|蜀川|sichuan|chengdu/i;

const OTHER_PROVINCE_RE =
  /江苏|苏州|无锡|南京|常州|南通|徐州|扬州|昆山|太仓|张家港|浙江|杭州|宁波|温州|嘉兴|绍兴|台州|义乌|金华|湖州|广东|深圳|广州|东莞|佛山|珠海|中山|惠州|汕头|江门|上海|北京|天津|重庆|山东|青岛|济南|烟台|潍坊|威海|淄博|福建|厦门|福州|泉州|漳州|莆田|安徽|合肥|芜湖|马鞍山|湖北|武汉|襄阳|宜昌|湖南|长沙|株洲|湘潭|河南|郑州|洛阳|河北|石家庄|唐山|保定|沧州|廊坊|陕西|西安|宝鸡|咸阳|辽宁|沈阳|大连|鞍山|吉林|长春|黑龙江|哈尔滨|江西|南昌|赣州|广西|南宁|柳州|桂林|云南|昆明|贵州|贵阳|海南|海口|三亚|山西|太原|内蒙古|呼和浩特|包头|新疆|乌鲁木齐|甘肃|兰州|宁夏|银川|青海|西宁|西藏|拉萨|香港|澳门|台湾|\b(jiangsu|suzhou|wuxi|nanjing|zhejiang|hangzhou|ningbo|guangdong|shenzhen|guangzhou|dongguan|foshan|shanghai|beijing|tianjin|chongqing|shandong|qingdao|fujian|xiamen|anhui|hefei|hubei|wuhan|hunan|changsha|henan|zhengzhou|shaanxi|xi'an|liaoning|dalian)\b/i;

/** 自动判断企业归属区域口径：显式归属非川省市的企业切换为全国通用版，川企或未标注地区默认延续四川贸产融合政企版。 */
export function inferAssessmentRegionScope(input: AssessmentContextInput): { scope: AssessmentRegionScope; label: string } {
  const companyNames = `${input.company.legalName} ${input.company.displayName}`;
  if (SICHUAN_REGION_RE.test(companyNames)) {
    return { scope: 'SICHUAN', label: '四川贸产融合政企版' };
  }
  if (OTHER_PROVINCE_RE.test(companyNames)) {
    return { scope: 'NATIONAL', label: '全国工业企业通用版' };
  }
  const extraText = [
    input.profile ? JSON.stringify(input.profile).slice(0, 2000) : '',
    ...input.sources.slice(0, 6).map((s) => `${s.title} ${s.extractedText.slice(0, 800)}`),
    input.supplement?.extraNote ?? '',
  ].join(' ');
  if (SICHUAN_REGION_RE.test(extraText)) {
    return { scope: 'SICHUAN', label: '四川贸产融合政企版' };
  }
  if (OTHER_PROVINCE_RE.test(extraText)) {
    return { scope: 'NATIONAL', label: '全国工业企业通用版' };
  }
  return { scope: 'SICHUAN', label: '四川贸产融合政企版' };
}

function localizeTextForNational(text: string): string {
  return text
    .replaceAll('四川省商务厅', '地方商务主管部门')
    .replaceAll('四川省经信厅', '地方工信主管部门')
    .replaceAll('四川省农业农村厅', '地方农业农村部门')
    .replaceAll('四川省贸促会', '当地贸促会')
    .replaceAll('省委金融办', '地方金融管理部门')
    .replaceAll('成都海关', '当地海关')
    .replaceAll('中国信保四川分公司', '中国信保当地分公司')
    .replaceAll(
      '省商务厅「百企领航·千企升级」外综服购买服务试点，委托外综服企业一站式代办备案/报关/退税',
      '外贸综合服务企业（外综服）一站式代办海关备案、报关、收汇与退税',
    )
    .replaceAll('省商务厅推荐的外综服代理模式', '外贸综合服务（外综服）代理模式')
    .replaceAll('省经信厅工业企业技术改造', '地方工信部门工业企业技术改造')
    .replaceAll('省级/市州国际市场准入与产品认证费用补贴', '省市级国际市场准入与产品认证费用补贴')
    .replaceAll('「川行天下」境外重点展会展位费补贴与经贸团组对接', '境外重点专业展会展位费补贴与经贸团组对接')
    .replaceAll('结合「川行天下」境外专业展', '结合境外专业展会')
    .replaceAll('衔接《四川省特色农产品“出川出海”行动方案（2026—2030年）》，', '聚焦特色农产品与食品轻纺出海，')
    .replaceAll('依托「贸产融合」与「百企领航·千企升级」梯度培育机制', '依托出口企业梯度培育与贸产融合机制')
    .replaceAll('按四川工业企业外贸能力通用六力标准权重', '按工业企业外贸能力通用六力标准权重')
    .replaceAll('依托四川天然气化工与清洁能源基地优势', '依托清洁能源与化工制造产业基础')
    .replaceAll('四川机械装备净创汇主力', '机械装备制造净创汇主力')
    .replaceAll('全省外向度最高产业', '行业外向度高')
    .replaceAll('四川特色优势明显但外向度偏低', '特色品类优势明显但外向度偏低')
    .replaceAll('提升「四川造」自主品牌溢价', '提升自主制造品牌国际溢价')
    .replaceAll('带动省内配套中小企业抱团出海', '带动上下游配套中小企业抱团出海')
    .replaceAll('对接四川装备/EPC 链主企业', '对接行业装备/EPC 链主企业')
    .replaceAll('对四川制造企业首单最友好', '对国内制造企业首单最友好')
    .replaceAll('签约四川外综服首单代理', '签约本地外综服首单代理')
    .replaceAll('申报省级认证补贴', '申报地方国际认证费用补贴')
    .replaceAll('归属四川「', '归属「')
    .replaceAll('」优势赛道', '」重点赛道')
    .replaceAll('同步对接四川经信/商务专项政策', '同步对接地方工信/商务专项扶持政策')
    .replaceAll('地方经信/商务主管部门', '地方工信/商务主管部门')
    .replaceAll('经信/商务', '工信/商务')
    .replaceAll('四川', '本地');
}

/** 自动根据企业名称、行业、产品与资料正文推断最匹配的四川六大优势产业（用户显式指定优先）。 */
export function inferSichuanIndustry(input: AssessmentContextInput): SichuanIndustryCode {
  if (input.supplement?.industry) return input.supplement.industry;
  const corpus = [
    input.company.industry ?? '',
    input.company.legalName,
    input.company.displayName,
    ...input.claims.map((c) => `${c.product ?? ''} ${c.claimText}`),
    ...input.sources.map((s) => `${s.title} ${s.extractedText.slice(0, 1200)}`),
  ]
    .join(' ')
    .toLowerCase();

  if (/(医疗器械|医用|医药|生物制药|诊断试剂|光学镜头|精密仪器|fda|iso\s*13485|medical|pharma)/i.test(corpus)) return 'BIOMEDICAL';
  if (/(食品|农产品|茶叶|白酒|调味品|川菜|肉制品|饮料|纺织|服装|鞋帽|家具|竹木|haccp|halal|food|textile)/i.test(corpus))
    return 'FOOD_TEXTILE';
  if (/(钒钛|锂电|锂电池|正极材料|负极材料|晶硅|光伏|多晶硅|硅片|碳纤维|新材料|稀土|battery|silicon|titanium)/i.test(corpus))
    return 'ADVANCED_MATERIALS';
  if (/(天然气|石油|石化|化工|氢能|电解槽|加氢|油气|炼化|chemical|hydrogen|petrochemical)/i.test(corpus)) return 'ENERGY_CHEMICAL';
  if (/(芯片|半导体|集成电路|pcb|传感器|显示屏|通信设备|物联网|软件|saas|电子元器件|服务器|semiconductor|software)/i.test(corpus))
    return 'ELECTRONIC_INFO';
  if (
    /(输配电|绝缘子|变压器|开关柜|电力设备|发电机|风电|水电|机械|机床|泵阀|工程机械|轨道交通|航空|航天|汽车零部件|机器人|装备|insulator|transformer|machinery|turbine|valve)/i.test(
      corpus,
    )
  ) {
    return 'EQUIPMENT_MFG';
  }
  return 'GENERAL_MFG';
}

function findMatchingExcerpt(
  sources: AssessmentSourceFact[],
  claims: AssessmentClaimFact[],
  pattern: RegExp,
): { excerpt: string; title: string } | null {
  const claim = claims.find((c) => pattern.test(`${c.claimText} ${c.evidenceExcerpt ?? ''}`));
  if (claim) {
    return {
      excerpt: (claim.evidenceExcerpt || claim.claimText).slice(0, 220),
      title: claim.status === 'APPROVED' ? '已核准企业画像事实' : '企业画像提取事实',
    };
  }
  for (const src of sources) {
    const match = pattern.exec(src.extractedText);
    if (match) {
      const start = Math.max(0, match.index - 40);
      const end = Math.min(src.extractedText.length, match.index + 160);
      return { excerpt: src.extractedText.slice(start, end).replace(/\s+/g, ' ').trim(), title: src.title };
    }
  }
  return null;
}

/** 纯确定性资料启发式取证（既作为无 LLM 时的主引擎，也作为 LLM 缺漏指标的可靠兜底）。 */
export function buildDeterministicIndicators(input: AssessmentContextInput): {
  indicators: AssessedIndicator[];
  redlineTriggered: boolean;
  redlineReason: string | null;
} {
  const s = input.supplement;
  const approvedClaims = input.claims.filter((c) => c.status === 'APPROVED');
  const coreProductClaims = input.claims.filter((c) => ['CORE_PRODUCT', 'PRODUCT'].includes(c.category));
  const certClaims = input.claims.filter((c) => c.category === 'CERTIFICATION');
  const allText = [
    ...input.sources.map((x) => `${x.title}\n${x.extractedText}`),
    ...input.claims.map((c) => `${c.product ?? ''} ${c.claimText} ${c.evidenceExcerpt ?? ''}`),
    s?.certificationsNote ?? '',
    s?.extraNote ?? '',
  ].join('\n');

  const hasEnglishDocs =
    /[A-Za-z]{4,}\s+[A-Za-z]{4,}\s+[A-Za-z]{4,}/.test(allText) || /english|英文|catalog|datasheet|brochure/i.test(allText);
  const hasIntlCerts =
    certClaims.length > 0 ||
    /\b(CE|FDA|UL|IEC|ISO\s*9001|ISO\s*14001|ISO\s*13485|ASME|API|RoHS|REACH|HACCP|HALAL|TUV|SGS|KEMA|ANSI)\b/i.test(allText);
  const hasCarbonAwareness = /\b(CBAM|ESG|ISO\s*14064|ISO\s*14067)\b|碳足迹|碳关税|绿电|电池法规/i.test(allText);
  const hasPatentOrRd =
    /专利|发明|PCT|研发|高新技术|专精特新|单项冠军|实验室|型式试验|CNAS/i.test(allText) || (s?.enterpriseHonors?.length ?? 0) > 0;
  const hasExportHistory =
    input.orderCount > 0 ||
    s?.annualExportBand === 'BETWEEN_1M_20M' ||
    s?.annualExportBand === 'OVER_20M' ||
    (s?.annualExportBand !== 'ZERO' && EXPORT_TRACK_RECORD_RE.test(allText));
  const positiveControlText = allText.replace(NEGATED_CONTROL_RE, ' ');
  const hasControlKeyword =
    s?.exportControlRisk === 'NONE'
      ? false
      : /军工|导弹|核材料|两用物项|出口管制|制裁清单|涉军|restricted military/i.test(positiveControlText);
  const redlineTriggered = s?.exportControlRisk === 'CONTROLLED' || hasControlKeyword;
  const redlineReason =
    s?.exportControlRisk === 'CONTROLLED'
      ? '企业自报涉及出口管制或两用物项限制，须经商务部门与成都海关合规审批后方可开展受控国别出口。'
      : hasControlKeyword
        ? '企业资料中出现疑似两用物项/出口管制敏感词，触发合规红线警示，须先完成贸易合规核查。'
        : null;

  const make = (
    code: string,
    score: number,
    status: IndicatorEvidenceStatus,
    rationale: string,
    hit?: { excerpt: string; title: string } | null,
  ): AssessedIndicator => {
    const meta = ASSESSMENT_INDICATOR_CATALOG.find((m) => m.code === code)!;
    return {
      code,
      dimension: meta.dimension,
      label: meta.label,
      score: clampScore(score),
      status,
      evidenceExcerpt: hit?.excerpt ?? null,
      evidenceSourceTitle: hit?.title ?? null,
      rationale,
    };
  };

  const pt1Hit = findMatchingExcerpt(input.sources, input.claims, /主营|产品|设备|系统|材料|方案|绝缘子|机械|器械|product/i);
  const pt2Hit = findMatchingExcerpt(input.sources, input.claims, /\bHS\s*[:：]?\s*\d{4,8}|\b\d{6}\b|规格|型号|标准|系列/i);
  const pt3Hit = findMatchingExcerpt(input.sources, input.claims, /包装|毛重|净重|体积|集装箱|海运|空运|箱|托盘|cbm|kg/i);
  const pt4Hit = findMatchingExcerpt(input.sources, input.claims, /出口管制|两用|合规|限制|禁止|适用范围/i);
  const cs1Hit = findMatchingExcerpt(input.sources, input.claims, /产能|年产|产线|工厂|车间|亩|万平方米|台套/i);
  const cs2Hit = findMatchingExcerpt(input.sources, input.claims, /起订量|MOQ|小批量|试单|样品|打样/i);
  const cs3Hit = findMatchingExcerpt(input.sources, input.claims, /定制|OEM|ODM|柔性|非标|按图|改型/i);
  const cs4Hit = findMatchingExcerpt(input.sources, input.claims, /交期|交货|发货|工作日|天内|lead\s*time|交付/i);
  const tq1Hit = findMatchingExcerpt(input.sources, input.claims, /研发|高新技术|专精特新|单项冠军|博士|工程师|技术中心/i);
  const tq2Hit = findMatchingExcerpt(input.sources, input.claims, /专利|发明|PCT|知识产权|商标|软著/i);
  const tq3Hit = findMatchingExcerpt(
    input.sources,
    input.claims,
    /\b(CE|FDA|UL|IEC|ISO\s*9001|ISO\s*13485|KEMA|SGS|TUV|HACCP|HALAL|RoHS)\b|认证|检测报告|型式试验/i,
  );
  const tq4Hit = findMatchingExcerpt(input.sources, input.claims, /\b(IEC|ASTM|ANSI|DIN|EN\s*\d+|CBAM|ESG)\b|国际标准|碳足迹|环保/i);
  const me1Hit = findMatchingExcerpt(input.sources, input.claims, EXPORT_TRACK_RECORD_RE);
  const me2Hit = findMatchingExcerpt(input.sources, input.claims, /https?:\/\/|www\.|english|英文|目录|官网|独立站|catalog/i);
  const me3Hit = findMatchingExcerpt(input.sources, input.claims, /展会|广交会|博览会|招标|投标|EPC|代理商|exhibition/i);

  const list: AssessedIndicator[] = [
    // ① 产品适贸力
    make(
      'PT1',
      coreProductClaims.length > 0 && approvedClaims.length >= 2 ? 84 : input.sources.length > 0 ? 68 : 35,
      coreProductClaims.length > 0 ? 'EVIDENCE' : input.sources.length > 0 ? 'INFERENCE' : 'MISSING',
      coreProductClaims.length > 0
        ? `已识别 ${coreProductClaims.length} 项核心产品/用途主张，具备明确的海外 B2B 采购场景。`
        : input.sources.length > 0
          ? '资料库已上传企业素材，但尚未完成核心产品与应用场景核准。'
          : '资料库暂空，尚未上传产品目录或介绍文档，无法核实适贸品类。',
      pt1Hit,
    ),
    make(
      'PT2',
      input.priceCatalogHasHsCode ? 85 : pt2Hit ? 70 : input.sources.length > 0 ? 55 : 30,
      input.priceCatalogHasHsCode || pt2Hit ? 'EVIDENCE' : input.sources.length > 0 ? 'INFERENCE' : 'MISSING',
      input.priceCatalogHasHsCode
        ? '基础价目表已明确维护产品海关 HS 编码，便于开展国别贸易与 RCA 比较优势比对。'
        : pt2Hit
          ? '产品型号与技术规格较清晰，建议在价目表中补齐 6–8 位 HS 编码以精准匹配海关贸易数据。'
          : '未检索到明确 HS 编码与型号归类信息，需补充标准规格书。',
      pt2Hit,
    ),
    make(
      'PT3',
      input.priceCatalogCount > 0 || pt3Hit ? 78 : input.sources.length > 0 ? 60 : 35,
      input.priceCatalogCount > 0 || pt3Hit ? 'EVIDENCE' : input.sources.length > 0 ? 'INFERENCE' : 'MISSING',
      input.priceCatalogCount > 0
        ? '已建立含装箱毛重/净重/体积与单价的基础价目表，可准确测算海运/空运运费占比。'
        : pt3Hit
          ? '资料中提及包装或运输特征，建议完善标准包装尺寸与出厂底价以便核算跨境运距比。'
          : '资料库未体现包装体积、毛净重与单价结构，暂按保守推估。',
      pt3Hit,
    ),
    make(
      'PT4',
      redlineTriggered
        ? 15
        : s?.exportControlRisk === 'NONE'
          ? 92
          : s?.exportControlRisk === 'UNCERTAIN'
            ? 50
            : input.sources.length > 0
              ? 72
              : 45,
      redlineTriggered || s?.exportControlRisk ? 'EVIDENCE' : input.sources.length > 0 ? 'INFERENCE' : 'MISSING',
      redlineTriggered
        ? redlineReason!
        : s?.exportControlRisk === 'NONE'
          ? '企业已自检确认不涉及出口管制与两用物项清单，贸易合规边界清晰。'
          : s?.exportControlRisk === 'UNCERTAIN'
            ? '企业对是否涉出口管制/双用途物项尚不确定，建议先向成都海关或商务部门做商品归类核验。'
            : '现有资料未见明显管制违禁描述，建议通过补充快答最终确认两用物项与目标国壁垒。',
      pt4Hit,
    ),

    // ② 产能供给力
    make(
      'CS1',
      s?.capacitySpare === 'AMPLE_FLEXIBLE'
        ? 88
        : s?.capacitySpare === 'MODERATE'
          ? 68
          : s?.capacitySpare === 'SATURATED'
            ? 25
            : cs1Hit
              ? 68
              : 40,
      s?.capacitySpare || cs1Hit ? 'EVIDENCE' : 'MISSING',
      s?.capacitySpare === 'SATURATED'
        ? '当前国内订单已趋饱和，短期富余出口产能明显不足，须防止盲目接单导致交付违约。'
        : s?.capacitySpare === 'AMPLE_FLEXIBLE'
          ? '企业明确具备富余出口产能，能够稳定承接海外增量订单。'
          : cs1Hit
            ? '资料库提及制造产线与规模，但未说明当前产能利用率与可调剂出口余量，建议补答确认。'
            : '资料库未披露现有产线利用率与富余产能比例（待补充）。',
      cs1Hit,
    ),
    make(
      'CS2',
      s?.capacitySpare === 'AMPLE_FLEXIBLE'
        ? 85
        : input.priceCatalogMinMoq !== null && input.priceCatalogMinMoq <= 500
          ? 80
          : cs2Hit
            ? 70
            : 45,
      s?.capacitySpare || input.priceCatalogMinMoq !== null || cs2Hit ? 'EVIDENCE' : 'MISSING',
      s?.capacitySpare === 'AMPLE_FLEXIBLE'
        ? '具备承接海外首单小批量、多批次试样订单的灵活排产能力。'
        : input.priceCatalogMinMoq !== null
          ? `基础价目表最小起订量（MOQ）为 ${input.priceCatalogMinMoq}，已具备标准试单门槛。`
          : '资料库未明确起订量（MOQ）与小单试样政策（待补充）。',
      cs2Hit,
    ),
    make(
      'CS3',
      cs3Hit ? 78 : s?.capacitySpare === 'AMPLE_FLEXIBLE' ? 75 : input.sources.length > 0 ? 55 : 35,
      cs3Hit ? 'EVIDENCE' : input.sources.length > 0 ? 'INFERENCE' : 'MISSING',
      cs3Hit ? '资料明确支持 OEM/ODM 或按目标市场技术规格进行定制化柔性生产。' : '现有资料未充分说明海外制式改型与 OEM/ODM 柔性定制能力。',
      cs3Hit,
    ),
    make(
      'CS4',
      input.priceCatalogCount > 0 || cs4Hit ? 78 : s?.capacitySpare === 'SATURATED' ? 35 : 48,
      input.priceCatalogCount > 0 || cs4Hit ? 'EVIDENCE' : 'MISSING',
      input.priceCatalogCount > 0 || cs4Hit
        ? '已有明确的标准交货周期承诺，便于对外报价和履约排期。'
        : '资料库未明确标准生产交期与供应链备料周期（待补充）。',
      cs4Hit,
    ),

    // ③ 技术质量力
    make(
      'TQ1',
      (s?.enterpriseHonors?.length ?? 0) >= 2
        ? 90
        : (s?.enterpriseHonors?.length ?? 0) === 1
          ? 78
          : hasPatentOrRd
            ? 74
            : input.sources.length > 0
              ? 52
              : 35,
      (s?.enterpriseHonors?.length ?? 0) > 0 || tq1Hit ? 'EVIDENCE' : input.sources.length > 0 ? 'INFERENCE' : 'MISSING',
      (s?.enterpriseHonors?.length ?? 0) > 0
        ? `已具备 ${s!.enterpriseHonors!.map((h) => ENTERPRISE_HONOR_LABELS[h]).join('、')} 梯度资质，具备较强研发与制造底盘。`
        : hasPatentOrRd
          ? '资料库体现研发能力、试验检测或技术团队基础，建议补充专精特新/高企资质认证。'
          : '资料库未披露研发投入强度与专精特新/高企资质（待补充）。',
      tq1Hit,
    ),
    make(
      'TQ2',
      tq2Hit ? 78 : s?.enterpriseHonors?.includes('NATIONAL_LITTLE_GIANT') || s?.enterpriseHonors?.includes('NATIONAL_CHAMPION') ? 76 : 42,
      tq2Hit ? 'EVIDENCE' : (s?.enterpriseHonors?.length ?? 0) > 0 ? 'INFERENCE' : 'MISSING',
      tq2Hit
        ? '资料显示具备专利或自主知识产权积累，建议出海前同步核查目标国商标与 PCT 布局。'
        : '资料库未列示发明专利数量及海外 PCT/商标保护记录（待补充）。',
      tq2Hit,
    ),
    make(
      'TQ3',
      hasIntlCerts ? 86 : s?.certificationsNote ? 74 : 32,
      hasIntlCerts || s?.certificationsNote ? 'EVIDENCE' : 'MISSING',
      hasIntlCerts
        ? '资料库或企业画像已核实国际认证/检测标准资质，具备关键海外准入敲门砖。'
        : s?.certificationsNote
          ? `企业补充认证现状：${s.certificationsNote.slice(0, 80)}。`
          : '未在资料库检索到 CE/FDA/UL/IEC/ISO 等国际准入认证，易成为重点市场首单卡点。',
      tq3Hit,
    ),
    make(
      'TQ4',
      hasCarbonAwareness ? 84 : tq4Hit ? 74 : 40,
      hasCarbonAwareness || tq4Hit ? 'EVIDENCE' : 'MISSING',
      hasCarbonAwareness
        ? '已关注国际标准与碳足迹/CBAM 绿色贸易规则，对欧美高端市场前瞻适配较好。'
        : tq4Hit
          ? '产品技术参数已对标部分国际标准，但对欧盟 CBAM 碳关税与产品碳足迹核算仍需提前布局。'
          : '资料库未体现国际技术规范对标与碳足迹/绿色合规储备（待补充）。',
      tq4Hit,
    ),

    // ④ 市场开拓力
    make(
      'ME1',
      s?.annualExportBand === 'OVER_20M'
        ? 92
        : s?.annualExportBand === 'BETWEEN_1M_20M'
          ? 80
          : hasExportHistory
            ? 72
            : input.customerCount > 0
              ? 60
              : s?.annualExportBand === 'ZERO'
                ? 25
                : 35,
      s?.annualExportBand || me1Hit || input.customerCount > 0 ? 'EVIDENCE' : 'MISSING',
      s?.annualExportBand === 'OVER_20M' || s?.annualExportBand === 'BETWEEN_1M_20M'
        ? '已有稳定海外实绩基础，具备老客复购与口碑裂变条件。'
        : hasExportHistory
          ? '资料库或系统存在海外出口案例/客户线索，具备一定国际交付背书。'
          : '尚无明确海外客户与历史出口实绩，属典型「有产能无渠道」破零攻坚企业。',
      me1Hit,
    ),
    make(
      'ME2',
      hasEnglishDocs ? 78 : input.sources.length > 0 ? 45 : 28,
      hasEnglishDocs ? 'EVIDENCE' : input.sources.length > 0 ? 'INFERENCE' : 'MISSING',
      hasEnglishDocs
        ? '已具备英文产品描述或外文官网/规格书素材，可直接支撑海外买家首轮技术评估。'
        : '现有资料以中文为主，缺少面向海外采购商的规范英文产品手册与独立站介绍。',
      me2Hit,
    ),
    make(
      'ME3',
      me3Hit ? 76 : input.marketReports.length > 0 ? 60 : 35,
      me3Hit ? 'EVIDENCE' : input.marketReports.length > 0 ? 'INFERENCE' : 'MISSING',
      me3Hit
        ? '具备境外展会、国际招标或海外工程项目对接经验。'
        : input.marketReports.length > 0
          ? `已完成 ${input.marketReports.length} 份目标国市场研究，但尚缺境外展会与海外实地拜访记录。`
          : '资料库未体现境外展会参展或海外项目招投标经验（待补充）。',
      me3Hit,
    ),
    make(
      'ME4',
      input.mailReady && input.autopilotEnabled ? 88 : input.mailReady ? 72 : input.marketReports.length > 0 ? 55 : 35,
      input.mailReady || input.marketReports.length > 0 ? 'EVIDENCE' : 'INFERENCE',
      input.mailReady && input.autopilotEnabled
        ? '已打通企业外贸邮箱并启用 AI 全自动托管，具备持续低成本海外开发能力。'
        : input.mailReady
          ? '已配置企业发信邮箱，开启 AI 自动托管与多步开发序列即可快速放大海外触达效率。'
          : '尚未绑定企业外贸发信邮箱与自动化获客链路，建议在系统内一键开通。',
      null,
    ),

    // ⑤ 组织保障力
    make(
      'OA1',
      s?.tradeTeamSetup === 'DEDICATED_TEAM'
        ? 88
        : s?.tradeTeamSetup === 'PART_TIME'
          ? 56
          : s?.tradeTeamSetup === 'NONE'
            ? 24
            : input.memberCount >= 3
              ? 50
              : 38,
      s?.tradeTeamSetup ? 'EVIDENCE' : 'MISSING',
      s?.tradeTeamSetup === 'DEDICATED_TEAM'
        ? '已设立专职外贸团队，具备持续跟进海外询盘与交付协同的组织承载力。'
        : s?.tradeTeamSetup === 'PART_TIME'
          ? '目前由老板或内贸人员兼职处理外贸，精力有限，强烈建议叠加萤火 AI 自动托管补齐人手。'
          : s?.tradeTeamSetup === 'NONE'
            ? '尚无专职外贸岗位，需依托 AI 外贸托管或外综服平台降低首单人力门槛。'
            : '资料库未披露外贸岗位与团队配置（待补充快答确认）。',
      null,
    ),
    make(
      'OA2',
      s?.leadershipCommitment === 'STRONG' ? 90 : s?.leadershipCommitment === 'CAUTIOUS' ? 60 : s?.leadershipCommitment === 'LOW' ? 25 : 45,
      s?.leadershipCommitment ? 'EVIDENCE' : 'MISSING',
      s?.leadershipCommitment === 'STRONG'
        ? '企业负责人出海意愿明确，愿意投入样单、认证与渠道建设资源，是一把手工程落地的关键保障。'
        : s?.leadershipCommitment === 'CAUTIOUS'
          ? '负责人对出海持审慎试探态度，建议采取低成本外综服代理 + 出口信保兜底的小步试单策略。'
          : s?.leadershipCommitment === 'LOW'
            ? '负责人短期出海意愿较弱，建议先纳入培育观察库、以链主配套间接试水。'
            : '资料库无法判断企业负责人出海意愿与战略承诺（待补充快答确认）。',
      null,
    ),
    make(
      'OA3',
      s?.tradeTeamSetup === 'DEDICATED_TEAM'
        ? 84
        : s?.tradeTeamSetup === 'PART_TIME'
          ? 52
          : s?.tradeTeamSetup === 'NONE'
            ? 25
            : hasEnglishDocs
              ? 52
              : 36,
      s?.tradeTeamSetup ? 'EVIDENCE' : hasEnglishDocs ? 'INFERENCE' : 'MISSING',
      s?.tradeTeamSetup === 'DEDICATED_TEAM'
        ? '团队具备外语沟通与国际贸易单证处理能力。'
        : s?.tradeTeamSetup
          ? '外语商务与报关退税单证专业人才薄弱，建议借助 AI 多语种拟稿 + 外综服代办补齐。'
          : '资料库未体现外语与关务单证专业人才储备（待补充）。',
      null,
    ),
    make(
      'OA4',
      s?.customsAndLicense === 'BOTH_READY'
        ? 92
        : s?.customsAndLicense === 'IN_PROGRESS'
          ? 58
          : s?.customsAndLicense === 'NONE'
            ? 22
            : hasExportHistory
              ? 70
              : 35,
      s?.customsAndLicense ? 'EVIDENCE' : hasExportHistory ? 'INFERENCE' : 'MISSING',
      s?.customsAndLicense === 'BOTH_READY'
        ? '已完成进出口经营权、海关报关单位备案与外汇收付准备，具备直接自营出口资格。'
        : s?.customsAndLicense === 'IN_PROGRESS'
          ? '进出口资质与海关备案正在办理中，首单可先通过外综服代理过渡避免错失商机。'
          : s?.customsAndLicense === 'NONE'
            ? '尚未办理进出口经营权与海关备案，建议同步启动备案或直接通过省内合规外综服代理首单出口。'
            : '资料库未说明进出口经营权与海关备案状态（待补充快答确认）。',
      null,
    ),

    // ⑥ 财务风控力
    make(
      'FR1',
      s?.financeRiskReadiness === 'STRONG_INSURED'
        ? 88
        : s?.financeRiskReadiness === 'MODERATE_NEED_TT'
          ? 62
          : s?.financeRiskReadiness === 'TIGHT'
            ? 28
            : 42,
      s?.financeRiskReadiness ? 'EVIDENCE' : 'MISSING',
      s?.financeRiskReadiness === 'STRONG_INSURED'
        ? '现金流稳健，可合理承受认证、参展及首单备料等出海前期投入。'
        : s?.financeRiskReadiness === 'MODERATE_NEED_TT'
          ? '具备一定周转能力，但须严格控制海外账期，坚持预付款比例以保护现金流。'
          : s?.financeRiskReadiness === 'TIGHT'
            ? '资金与账期承受力偏紧，须严格杜绝无保障赊销，优先对接银行白名单授信与保单融资。'
            : '资料库未披露现金流与出口账期承受能力（待补充快答确认）。',
      null,
    ),
    make(
      'FR2',
      s?.financeRiskReadiness === 'STRONG_INSURED'
        ? 86
        : s?.financeRiskReadiness === 'MODERATE_NEED_TT'
          ? 56
          : s?.financeRiskReadiness === 'TIGHT'
            ? 26
            : /信用证|L\/C|T\/T|信保|定金/i.test(allText)
              ? 64
              : 38,
      s?.financeRiskReadiness ? 'EVIDENCE' : /信用证|L\/C|T\/T|信保|定金/i.test(allText) ? 'INFERENCE' : 'MISSING',
      s?.financeRiskReadiness === 'STRONG_INSURED'
        ? '具备出口信保或成熟收汇风控机制，首单及放量阶段违约风险可控。'
        : '尚未全面覆盖出口信用保险，强烈建议申领四川小微企业「单一窗口+出口信保」免费统保兜底首单收汇。',
      null,
    ),
    make(
      'FR3',
      input.priceCatalogCount > 0 && input.priceCatalogCurrencies.some((c) => c !== 'CNY') ? 80 : input.priceCatalogCount > 0 ? 64 : 38,
      input.priceCatalogCount > 0 ? 'EVIDENCE' : 'MISSING',
      input.priceCatalogCount > 0
        ? `已建立外贸底价与毛利测算基准（币种：${input.priceCatalogCurrencies.join('/') || 'USD'}），具备确定性多币种报价核算能力。`
        : '尚未在系统建立外币底价与毛利护栏表，建议立即录入以防汇率波动吞噬利润。',
      null,
    ),
    make(
      'FR4',
      s?.financeRiskReadiness === 'STRONG_INSURED'
        ? 82
        : s?.financeRiskReadiness === 'MODERATE_NEED_TT'
          ? 60
          : s?.financeRiskReadiness === 'TIGHT'
            ? 30
            : 44,
      s?.financeRiskReadiness ? 'EVIDENCE' : 'MISSING',
      s?.financeRiskReadiness === 'TIGHT'
        ? '应收账款或存货周转压力较大，应坚持「先收定金、发货前付清尾款」原则，防止海外订单加重资金占压。'
        : s?.financeRiskReadiness
          ? '应收与存货周转风险总体可控，可配合保单融资进一步优化营运资金效率。'
          : '资料库未提供应收账款与存货周转数据（待补充快答确认）。',
      null,
    ),
  ];

  return { indicators: list, redlineTriggered, redlineReason };
}

/** 结合 AI 覆盖项与确定性基线，严格按文档公式产出完整《企业外贸能力诊断报告》。 */
export function computeTradeCapabilityAssessment(args: {
  id: string;
  version: number;
  assessedAt: string;
  modelProvider: string;
  modelName: string;
  context: AssessmentContextInput;
  llmOverlay?: LlmAssessmentOverlay | null;
}): TradeCapabilityAssessment {
  const { context, llmOverlay } = args;
  const supplement = context.supplement;
  const region = inferAssessmentRegionScope(context);
  const isSichuan = region.scope === 'SICHUAN';
  const localize = (text: string): string => (isSichuan ? text : localizeTextForNational(text));
  const industry: SichuanIndustryCode = supplement?.industry ?? llmOverlay?.industry ?? inferSichuanIndustry(context);
  const rawIndustryProfile = SICHUAN_INDUSTRY_PROFILES[industry];
  const industryProfile = {
    ...rawIndustryProfile,
    statusJudgment: localize(rawIndustryProfile.statusJudgment),
    policyFocus: localize(rawIndustryProfile.policyFocus),
  };

  // 1. 合并确定性基线与 AI 取证覆盖（补充快答明确作答的指标由确定性逻辑保底不被 AI 漂移覆盖）
  const base = buildDeterministicIndicators(context);
  const llmByCode = new Map((llmOverlay?.indicators ?? []).map((item) => [item.code.toUpperCase(), item]));
  const supplementLockedCodes = new Set<string>();
  if (supplement?.exportControlRisk) supplementLockedCodes.add('PT4');
  if (supplement?.capacitySpare) supplementLockedCodes.add('CS1');
  if (supplement?.tradeTeamSetup) {
    supplementLockedCodes.add('OA1');
    supplementLockedCodes.add('OA3');
  }
  if (supplement?.leadershipCommitment) supplementLockedCodes.add('OA2');
  if (supplement?.customsAndLicense) supplementLockedCodes.add('OA4');
  if (supplement?.financeRiskReadiness) {
    supplementLockedCodes.add('FR1');
    supplementLockedCodes.add('FR2');
    supplementLockedCodes.add('FR4');
  }

  const mergedIndicators: AssessedIndicator[] = base.indicators.map((det) => {
    const ai = llmByCode.get(det.code);
    if (!ai || supplementLockedCodes.has(det.code)) return det;
    // 若确定性已有实证而 AI 误判 MISSING，保留确定性；反之采纳 AI 深度语料取证
    if (det.status === 'EVIDENCE' && ai.status === 'MISSING') return det;
    return {
      ...det,
      score: clampScore(ai.score),
      status: ai.status,
      evidenceExcerpt: ai.evidenceExcerpt ?? det.evidenceExcerpt,
      evidenceSourceTitle: ai.evidenceSourceTitle ?? det.evidenceSourceTitle,
      rationale: ai.rationale?.trim() ? ai.rationale.trim() : det.rationale,
    };
  });

  // 2. 六维得分与行业差异化加权总分（100% 确定性算术）
  const dimensions: AssessedDimension[] = ASSESSMENT_DIMENSION_CODES.map((code) => {
    const weight = industryProfile.weights[code];
    const items = mergedIndicators.filter((i) => i.dimension === code);
    const avg = items.length ? Math.round(items.reduce((sum, i) => sum + i.score, 0) / items.length) : 0;
    const weightedScore = Math.round(avg * weight) / 100;
    const missingInDim = items.filter((i) => i.status === 'MISSING').length;
    const summary =
      avg >= 80
        ? `${ASSESSMENT_DIMENSION_LABELS[code]}表现优秀（${avg} 分），已达规模化出海要求。`
        : avg >= 60
          ? `${ASSESSMENT_DIMENSION_LABELS[code]}基本就绪（${avg} 分）${missingInDim > 0 ? `，另有 ${missingInDim} 项待补资料核实` : ''}。`
          : `${ASSESSMENT_DIMENSION_LABELS[code]}存在明显短板（${avg} 分）${missingInDim > 0 ? `，其中 ${missingInDim} 项资料未覆盖` : ''}，建议重点补强。`;
    return {
      code,
      label: ASSESSMENT_DIMENSION_LABELS[code],
      weight,
      score: avg,
      weightedScore,
      summary,
      indicators: items,
    };
  });

  const totalScore = clampScore(dimensions.reduce((sum, d) => sum + d.weightedScore, 0));
  // 若企业在 8 题补充快答中明确勾选 exportControlRisk === 'NONE' 或 'CONTROLLED'，以显式声明为准；
  // 否则若 LLM 深度通读全文并明确给出了布尔判定（如识别「出口管制合规声明」并非涉军违禁），优先采信 LLM 语义判定。
  const redlineTriggered =
    supplement?.exportControlRisk === 'NONE'
      ? false
      : supplement?.exportControlRisk === 'CONTROLLED'
        ? true
        : typeof llmOverlay?.redlineTriggered === 'boolean'
          ? llmOverlay.redlineTriggered
          : Boolean(base.redlineTriggered);
  const redlineReason = redlineTriggered
    ? (llmOverlay?.redlineReason ?? base.redlineReason ?? '命中合规一票否决警示，请优先完成出口管制与目标国法规核查。')
    : null;

  let grade: AssessmentGrade = totalScore >= 80 ? 'A' : totalScore >= 61 ? 'B' : totalScore >= 41 ? 'C' : 'D';
  // 山东通则 + 方案红线：命中合规红线封顶不超过 C 类
  if (redlineTriggered && (grade === 'A' || grade === 'B')) {
    grade = 'C';
  }
  const gradeMeta = ASSESSMENT_GRADE_META[grade];

  // 3. 三级培育梯队（四川口径）
  let cultivationTier: CultivationTier = 'SEED_BREAKTHROUGH';
  if (supplement?.annualExportBand === 'OVER_20M') {
    cultivationTier = 'INDUSTRY_LEADER';
  } else if (supplement?.annualExportBand === 'BETWEEN_1M_20M') {
    cultivationTier = 'GROWTH_BACKBONE';
  } else if (!supplement?.annualExportBand && context.orderCount >= 10 && totalScore >= 80) {
    cultivationTier = 'GROWTH_BACKBONE';
  }
  const tierMeta = CULTIVATION_TIER_META[cultivationTier];

  // 4. 资料覆盖率与诊断模式（初诊 vs 完整深度诊断）
  const evidenceCount = mergedIndicators.filter((i) => i.status === 'EVIDENCE').length;
  const inferenceCount = mergedIndicators.filter((i) => i.status === 'INFERENCE').length;
  const missingCount = mergedIndicators.filter((i) => i.status === 'MISSING').length;
  const dataCoveragePct = Math.round(((evidenceCount + inferenceCount * 0.5) / mergedIndicators.length) * 100);

  const supplementFilledCount = [
    supplement?.industry,
    supplement?.annualExportBand,
    supplement?.customsAndLicense,
    supplement?.tradeTeamSetup,
    supplement?.leadershipCommitment,
    supplement?.capacitySpare,
    supplement?.financeRiskReadiness,
  ].filter(Boolean).length;
  const mode: 'INITIAL_AUTO' | 'COMPLETE_WITH_SUPPLEMENT' = supplementFilledCount >= 5 ? 'COMPLETE_WITH_SUPPLEMENT' : 'INITIAL_AUTO';

  // 5. T1–T8 堵点归因（精准锁定 1–3 个最核心堵点）
  const indByCode = new Map(mergedIndicators.map((i) => [i.code, i]));
  const dimByCode = new Map(dimensions.map((d) => [d.code, d]));
  const bottleneckCandidates: Array<{ code: BottleneckCode; priority: number; reason: string }> = [];

  const pt4Ind = indByCode.get('PT4');
  const tq4Ind = indByCode.get('TQ4');
  if (
    redlineTriggered ||
    supplement?.exportControlRisk === 'UNCERTAIN' ||
    (pt4Ind && pt4Ind.status !== 'MISSING' && pt4Ind.score < 55) ||
    (tq4Ind && tq4Ind.status !== 'MISSING' && tq4Ind.score < 48)
  ) {
    bottleneckCandidates.push({
      code: 'T8',
      priority: redlineTriggered ? 100 : 72,
      reason: redlineReason ?? '出口管制归类、碳足迹（EU CBAM）或目标国技术壁垒存在风险或尚未核清。',
    });
  }
  if (supplement?.capacitySpare === 'SATURATED' || (indByCode.get('CS1')?.score ?? 100) < 35) {
    bottleneckCandidates.push({
      code: 'T7',
      priority: 92,
      reason: '国内产线接近饱和，富余可出口产能不足。',
    });
  }
  if ((indByCode.get('TQ3')?.score ?? 100) < 60) {
    bottleneckCandidates.push({
      code: 'T3',
      priority: 86,
      reason: indByCode.get('TQ3')?.rationale ?? '缺少 CE/FDA/UL/IEC 等海外强制准入国际认证。',
    });
  }
  const oa4Ind = indByCode.get('OA4');
  if (supplement?.customsAndLicense === 'NONE' || (oa4Ind && oa4Ind.score < 60)) {
    const oa4Missing = oa4Ind?.status === 'MISSING' && !supplement?.customsAndLicense;
    bottleneckCandidates.push({
      code: 'T2',
      priority: oa4Missing ? 68 : 82,
      reason: oa4Missing
        ? '资料库尚未体现进出口经营权与海关备案状态（请在补充快答中确认，未办理前可走外综服代理）。'
        : '缺少进出口经营权、海关备案或报关退税单证实操经验。',
    });
  }
  if ((dimByCode.get('MARKET_EXPANSION')?.score ?? 100) < 65 || (indByCode.get('ME1')?.score ?? 100) < 55) {
    bottleneckCandidates.push({
      code: 'T4',
      priority: 80,
      reason: '海外客户基础、英文宣传资料或精准拓客渠道薄弱，属于「有产品缺客户」。',
    });
  }
  const oa1Ind = indByCode.get('OA1');
  if (supplement?.tradeTeamSetup === 'NONE' || (oa1Ind && oa1Ind.score < 60)) {
    const oa1Missing = oa1Ind?.status === 'MISSING' && !supplement?.tradeTeamSetup;
    bottleneckCandidates.push({
      code: 'T5',
      priority: oa1Missing ? 66 : 78,
      reason: oa1Missing
        ? '资料库尚未披露外贸团队与外语业务岗位配置（请在补充快答中确认）。'
        : '尚未配置专职外贸岗位与外语商务人才，日常开发与跟进人手不足。',
    });
  }
  const fr1Ind = indByCode.get('FR1');
  if (supplement?.financeRiskReadiness === 'TIGHT' || (fr1Ind && fr1Ind.status !== 'MISSING' && fr1Ind.score < 50)) {
    bottleneckCandidates.push({
      code: 'T6',
      priority: 76,
      reason: '流动资金与海外账期承受度偏紧，前期认证与垫资压力较大。',
    });
  }
  const fr2Ind = indByCode.get('FR2');
  if (
    supplement?.leadershipCommitment === 'CAUTIOUS' ||
    supplement?.financeRiskReadiness === 'TIGHT' ||
    (fr2Ind && fr2Ind.status !== 'MISSING' && fr2Ind.score < 60)
  ) {
    bottleneckCandidates.push({
      code: 'T1',
      priority: 70,
      reason: '尚未投保出口信保或对首单收汇违约风险存有顾虑。',
    });
  }
  // 确保每家企业至少输出 1 个、最多 3 个最关键堵点（文档 3.2 节硬要求）
  if (bottleneckCandidates.length === 0) {
    const weakestDim = [...dimensions].sort((a, b) => a.score - b.score)[0]!;
    const fallbackCode: BottleneckCode =
      weakestDim.code === 'MARKET_EXPANSION'
        ? 'T4'
        : weakestDim.code === 'TECH_QUALITY'
          ? 'T3'
          : weakestDim.code === 'ORG_ASSURANCE'
            ? 'T5'
            : weakestDim.code === 'FINANCE_RISK'
              ? 'T1'
              : weakestDim.code === 'CAPACITY_SUPPLY'
                ? 'T7'
                : 'T4';
    bottleneckCandidates.push({
      code: fallbackCode,
      priority: 60,
      reason: `相对薄弱维度为「${weakestDim.label}（${weakestDim.score} 分）」，持续强化可加速规模化出海跃升。`,
    });
  }

  const bottlenecks: AssessedBottleneck[] = bottleneckCandidates
    .sort((a, b) => b.priority - a.priority)
    .slice(0, 3)
    .map((cand, idx) => {
      const cat = BOTTLENECK_CATALOG[cand.code];
      return {
        code: cand.code,
        label: cat.label,
        severity: idx === 0 || cand.priority >= 82 ? 'HIGH' : 'MEDIUM',
        manifestation: cat.manifestation,
        evidenceReason: cand.reason,
        policyTools: cat.policyTools.map(localize),
        authorities: cat.authorities.map(localize),
        fireflyAction: cat.fireflyAction,
        fireflyRoute: cat.fireflyRoute,
      };
    });

  // 6. 首单路径建议（自主出口 / 外综服代理 / 跨境电商试单 / 链主配套）
  let recommendedPath: FirstOrderPathCode = 'FOREIGN_TRADE_SERVICE';
  let pathRationale = '';
  if (grade === 'A' && supplement?.customsAndLicense !== 'NONE') {
    recommendedPath = 'SELF_EXPORT';
    pathRationale = '企业产品、认证与组织能力均较完备，建议直接自营出口并叠加 AI 精准客户开发与品牌海外布局。';
  } else if (supplement?.capacitySpare === 'SATURATED' || (industry === 'EQUIPMENT_MFG' && (indByCode.get('OA4')?.score ?? 0) < 50)) {
    recommendedPath = 'CHAIN_LEADER_SUPPORT';
    pathRationale = localize('建议优先以核心配套商身份对接四川装备/EPC 链主企业「借船出海」，降低自建海外渠道与交付压力。');
  } else if (supplement?.customsAndLicense === 'NONE' || bottlenecks.some((b) => b.code === 'T2' || b.code === 'T5')) {
    recommendedPath = 'FOREIGN_TRADE_SERVICE';
    pathRationale = localize('首单建议采用省商务厅推荐的外综服代理模式（一站式解决海关备案、报关、收汇、退税），同步由萤火 AI 托管获客。');
  } else if (industry === 'FOOD_TEXTILE' || industry === 'ELECTRONIC_INFO') {
    recommendedPath = 'CROSS_BORDER_PILOT';
    pathRationale = '建议通过小批量样单 + 跨境电商/海外仓低成本试单验证产品复购率，再逐步放大 B2B 批单规模。';
  } else {
    recommendedPath = 'SELF_EXPORT';
    pathRationale = '基础进出口条件已初步具备，建议配合「单一窗口+出口信保」小微统保与精准开发信推进自主首单破零。';
  }
  const alternativePaths = (['SELF_EXPORT', 'FOREIGN_TRADE_SERVICE', 'CROSS_BORDER_PILOT', 'CHAIN_LEADER_SUPPORT'] as const)
    .filter((p) => p !== recommendedPath)
    .slice(0, 2)
    .map((p) => FIRST_ORDER_PATH_LABELS[p]);

  // 7. 政企政策适配清单（川企承接川商发〔2025〕16号/出川出海，非川企切换全国通用商务/工信政策口径）
  const policyMatches: PolicyMatchItem[] = [];
  for (const b of bottlenecks) {
    policyMatches.push({
      policyName: b.policyTools[0] ?? `${b.label}专项支持`,
      authority: b.authorities.join(' / '),
      matchReason: `命中核心堵点 ${b.code}（${b.label}）：${b.evidenceReason}`,
      actionTip: b.fireflyAction,
      linkedBottleneck: b.code,
    });
  }
  if (isSichuan) {
    policyMatches.push({
      policyName: '《四川省推进贸产融合发展实施方案》（川商发〔2025〕16号）适贸优势产品培育',
      authority: '四川省商务厅 / 四川省经信厅',
      matchReason: `归属「${industryProfile.shortLabel}」赛道，对应「${tierMeta.label}」梯度培育政策。`,
      actionTip: industryProfile.policyFocus,
    });
    if (industry === 'FOOD_TEXTILE') {
      policyMatches.push({
        policyName: '《四川省特色农产品“出川出海”行动方案（2026—2030年）》',
        authority: '四川省农业农村厅 / 四川省商务厅 / 四川省经信厅',
        matchReason: '食品轻纺及特色农产品出口享有专项国际认证、冷链与海外推广扶持。',
        actionTip: '优先核查目标国食品/农残准入清单，申报境外品牌展销支持。',
      });
    }
  } else {
    policyMatches.push({
      policyName: '地方商务 / 工信「外贸主体梯度培育与稳外贸」专项扶持政策',
      authority: '地方商务主管部门 / 地方工信主管部门',
      matchReason: `归属「${industryProfile.shortLabel}」赛道，对应「${tierMeta.label}」梯度培育政策。`,
      actionTip: industryProfile.policyFocus,
    });
    if (industry === 'FOOD_TEXTILE') {
      policyMatches.push({
        policyName: '特色农产品与食品轻纺出口质量认证及品牌出海扶持政策',
        authority: '地方农业农村部门 / 地方商务主管部门',
        matchReason: '食品轻纺及特色农产品出口享有专项国际认证、冷链与海外推广扶持。',
        actionTip: '优先核查目标国食品/农残准入清单，申报境外品牌展销支持。',
      });
    }
  }

  // 8. 目标市场建议（优先衔接系统已有市场分析报告 + LLM 建议 + 行业通用推荐）
  const targetMarketAdvice: TargetMarketAdviceItem[] = [];
  if (llmOverlay?.targetMarketAdvice?.length) {
    targetMarketAdvice.push(
      ...llmOverlay.targetMarketAdvice.slice(0, 4).map((item) => ({
        ...item,
        regionOrCountry: formatCountryLabel(item.regionOrCountry),
      })),
    );
  } else {
    const reportedCountries = [...new Set(context.marketReports.flatMap((r) => r.countries))].slice(0, 3);
    for (const country of reportedCountries) {
      targetMarketAdvice.push({
        regionOrCountry: formatCountryLabel(country),
        fitReason: '已在本工作区完成市场分析并存在公开需求依据，可优先承接精准买家匹配。',
        entryRequirement: bottlenecks.some((b) => b.code === 'T3')
          ? '请提前核验该国强制产品认证与清关单证要求。'
          : '结合企业已持有资质与交期，优先以试样单切入。',
      });
    }
    if (targetMarketAdvice.length === 0) {
      targetMarketAdvice.push(
        {
          regionOrCountry: '东南亚（越南 / 马来西亚 / 印尼）',
          fitReason: localize('RCEP 关税便利、基建与制造业升级需求旺盛，且认证门槛与运距对四川制造企业首单最友好。'),
          entryRequirement: '建议备齐英文规格书、ISO 9001 及 RCEP 原产地证，优先 T/T 预付款试单。',
        },
        {
          regionOrCountry: '拉美与中东（巴西 / 阿联酋 / 沙特）',
          fitReason: '工业品与电力/基建采购体量大、对中国性价比供应链接受度高，利润空间优于红海市场。',
          entryRequirement: '重点核查当地电力/工业技术规范及出口信保承保额度。',
        },
        {
          regionOrCountry: '欧洲高附加值市场（德国 / 英国 / 波兰）',
          fitReason: '适合已持 CE/IEC/UL 等认证的高技术「专精特新」企业获取长期高毛利复购订单。',
          entryRequirement: '须提前满足 CE 认证、欧盟 CBAM 碳足迹及合规包装声明。',
        },
      );
    }
  }

  // 9. 12 个月分阶段跟踪路线图（文档 3.3 节必备第 6 项）
  const primaryBottleneck = bottlenecks[0]!;
  const roadmap12Months: RoadmapPhaseItem[] = [
    {
      phase: '第 1 阶段 · 资质补齐与基建准备',
      timeframe: '第 1–3 个月',
      objective: `完成核心堵点 ${primaryBottleneck.code} 破冰与基础外贸档案就绪`,
      milestones: [
        mode === 'INITIAL_AUTO' ? '补齐 8 题补充快答，升级为完整版《一企一档》外贸诊断报告' : '确认企业画像、英文产品目录与外币底价表',
        supplement?.customsAndLicense === 'NONE'
          ? localize('启动海关报关单位备案或签约四川外综服首单代理')
          : '核验海关/外汇收结汇通道并申领小微出口信保统保',
        '绑定企业发信邮箱并完成 SPF/DKIM/DMARC 域名送达体检',
      ],
      kpi: '完成企业外贸档案 100% 核准，打通合规收发信与出单能力',
    },
    {
      phase: '第 2 阶段 · 精准拓客与首单破零',
      timeframe: '第 4–6 个月',
      objective: `按「${FIRST_ORDER_PATH_LABELS[recommendedPath].split('（')[0]}」实现首单或样单突破`,
      milestones: [
        '基于全球市场报告锁定 2–3 个优先目标国，批量核验精准买家决策人邮箱',
        '开启萤火 AI 稳健批示托管，持续执行多步开发信与样品跟进',
        bottlenecks.some((b) => b.code === 'T3')
          ? localize('同步启动核心市场产品认证申请并申报省级认证补贴')
          : '对高意向 RFQ 使用确定性报价器出具正式英文报价单与 PI',
      ],
      kpi: '累计触达 100+ 核验海外买家，获得 ≥5 条有效询盘并落地首笔试单/样单',
    },
    {
      phase: '第 3 阶段 · 履约交付与渠道放量',
      timeframe: '第 7–9 个月',
      objective: '跑通首单交付退税闭环，放大稳定复购客户池',
      milestones: [
        '完成首单发运、收汇核销与出口退税（或外综服结算）闭环',
        localize('结合「川行天下」境外专业展或线上数字营销，扩大目标国代理商与大客户开发'),
        '将首单交付案例沉淀回企业资料库，提升海外买家信任背书',
      ],
      kpi: '实现 2–3 家稳定海外买家复购，报价转化率持续提升',
    },
    {
      phase: '第 4 阶段 · 年度复评与梯队跃升',
      timeframe: '第 10–12 个月',
      objective: `完成年度外贸能力复评，推动由「${tierMeta.label}」向下一梯队跃升`,
      milestones: [
        '使用本系统重新运行年度外贸能力评估，对比 V1 与年度版六力雷达跃升曲线',
        '梳理全年出口额、毛利率、认证获取与买家反馈，制定次年重点国别深耕计划',
        localize('对接经信/商务梯度培育与白名单金融授信政策，规划自主品牌或链主协同出海'),
      ],
      kpi:
        cultivationTier === 'SEED_BREAKTHROUGH'
          ? '实现外贸实绩破零并冲刺年出口额 100 万元以上'
          : cultivationTier === 'GROWTH_BACKBONE'
            ? '年出口额稳步迈向 2000 万元，拓展 ≥3 个核心出口国别'
            : '巩固链主型领军地位，带动上下游配套企业协同出海',
    },
  ];

  // 10. 三层递进诊断结论（潜力 → 能力 → 堵点）
  const productScore = dimByCode.get('PRODUCT_TRADEABILITY')?.score ?? 0;
  const techScore = dimByCode.get('TECH_QUALITY')?.score ?? 0;
  const orgScore = dimByCode.get('ORG_ASSURANCE')?.score ?? 0;
  const finScore = dimByCode.get('FINANCE_RISK')?.score ?? 0;

  const threeLayerDiagnosis = {
    potency: localize(
      llmOverlay?.potencyNote ??
        (Math.round((productScore + techScore) / 2) >= 65
          ? `具备明确出海潜力（产品适贸力 ${productScore} 分、技术质量力 ${techScore} 分），归属四川「${industryProfile.shortLabel}」优势赛道，产品与制造底盘具备国际比较优势。`
          : `出海潜力初步显现但证据尚待夯实（产品适贸力 ${productScore} 分、技术质量力 ${techScore} 分），建议先补齐产品技术规格、HS 编码与国际认证材料。`),
    ),
    capability: localize(
      llmOverlay?.capabilityNote ??
        `综合评估 ${totalScore} 分，判定为「${gradeMeta.label}」·「${tierMeta.label}」${redlineTriggered ? '（触发合规红线警示，已封顶至 C 类）' : ''}；当前组织保障力 ${orgScore} 分、财务风控力 ${finScore} 分，资料证据覆盖率 ${dataCoveragePct}%。`,
    ),
    bottleneckSummary: localize(
      `当前首要卡点集中在 ${bottlenecks.map((b) => `${b.code} ${b.label.split('（')[0]}`).join('、')}，建议首选「${FIRST_ORDER_PATH_LABELS[recommendedPath].split('（')[0]}」路径切入，同步对接四川经信/商务专项政策。`,
    ),
  };

  // 11. 待补充关键问题列表（供初诊页面和对话引导）
  const supplementQuestionsPending: string[] = [];
  if (!supplement?.annualExportBand)
    supplementQuestionsPending.push('上年度外贸进出口实绩规模（用于精准划分破零种子/成长骨干/行业领军梯队）');
  if (!supplement?.customsAndLicense) supplementQuestionsPending.push('进出口经营权与海关报关单位备案状态');
  if (!supplement?.tradeTeamSetup) supplementQuestionsPending.push('当前外贸专职岗位与团队配置情况');
  if (!supplement?.leadershipCommitment) supplementQuestionsPending.push('企业负责人出海意愿与战略承诺');
  if (!supplement?.capacitySpare) supplementQuestionsPending.push('现有产能利用率与小单柔性承接余量');
  if (!supplement?.financeRiskReadiness) supplementQuestionsPending.push('出口账期承受度、资金周转与出口信保准备情况');
  if (!supplement?.enterpriseHonors?.length) supplementQuestionsPending.push('规上工业 / 专精特新 / 高企 / 单项冠军等梯度资质');

  // 12. 软联动提示（分别供 选市场 / 报价器 / 自动托管 展示，不强行拦截）
  const bCodes = new Set(bottlenecks.map((b) => b.code));
  const softLinkage: AssessmentSoftLinkage = {
    marketHint: redlineTriggered
      ? `能力评估（${gradeMeta.label}）提示存在合规/出口管制红线风险：选定目标市场前请务必核清受控国别与准入法规。`
      : bCodes.has('T3') || bCodes.has('T8')
        ? `能力评估（${totalScore} 分 · ${gradeMeta.label}）识别出「${bCodes.has('T3') ? 'T3 无资质认证' : 'T8 合规风险'}」：建议优先勾选准入门槛相对友好的市场（如东南亚/拉美），欧美市场同步规划认证与碳足迹准备。`
        : `能力评估（${totalScore} 分 · ${gradeMeta.label}）：「${industryProfile.shortLabel}」重点建议——${industryProfile.policyFocus}`,
    quotationHint:
      bCodes.has('T1') || bCodes.has('T6')
        ? `能力评估识别出「${bCodes.has('T6') ? 'T6 资金约束' : 'T1 收汇顾虑'}」：报价条款建议优先设置「30%–50% T/T 预付款 + 发货前付清」，并同步申请「单一窗口+出口信保」小微统保兜底。`
        : bCodes.has('T2')
          ? `能力评估识别出「T2 缺报关退税单证经验」：建议直接使用系统确定性报价与一键生成英文报价单/PI/装箱单 PDF，首单可配合外综服代理出货。`
          : null,
    autopilotHint: redlineTriggered
      ? `能力评估触发合规红线警示：建议在托管中优先采用「稳健批示」模式，每批开发信由人工复核合规口径后再放行。`
      : bCodes.has('T7') || grade === 'D'
        ? `能力评估（${gradeMeta.label}）提示「${bCodes.has('T7') ? '产能偏紧' : '暂不适贸期'}」：建议将每日发信上限控制在 5–10 封精选试单，避免接单后交付压力过大。`
        : bCodes.has('T4') || bCodes.has('T5')
          ? `能力评估识别出「${[bCodes.has('T4') ? 'T4 无渠道' : '', bCodes.has('T5') ? 'T5 无人才' : ''].filter(Boolean).join(' + ')}」：非常适合开启「稳健批示」自动托管，由 AI 自动承担找决策人邮箱、写开发信与多步跟进。`
          : null,
  };

  return {
    id: args.id,
    companyId: context.company.id,
    companyName: context.company.displayName || context.company.legalName,
    regionScope: region.scope,
    regionLabel: region.label,
    version: args.version,
    mode,
    assessedAt: args.assessedAt,
    modelProvider: args.modelProvider,
    modelName: args.modelName,
    industry,
    industryLabel: industryProfile.label,
    industryStatus: industryProfile.statusJudgment,
    industryFocus: industryProfile.policyFocus,
    totalScore,
    grade,
    gradeLabel: gradeMeta.label,
    gradeMeaning: gradeMeta.meaning,
    disposalDirection: gradeMeta.disposalDirection,
    redlineTriggered,
    redlineReason,
    cultivationTier,
    cultivationTierLabel: tierMeta.label,
    cultivationThreshold: tierMeta.threshold,
    cultivationMeasures: tierMeta.coreMeasures.map(localize),
    enterpriseHonors: (supplement?.enterpriseHonors ?? []).map((h) => ENTERPRISE_HONOR_LABELS[h]),
    dataCoveragePct,
    evidenceCount,
    inferenceCount,
    missingCount,
    sourceCount: context.sources.length,
    approvedClaimCount: context.claims.filter((c) => c.status === 'APPROVED').length,
    threeLayerDiagnosis,
    dimensions,
    bottlenecks,
    firstOrderPath: {
      recommended: recommendedPath,
      label: FIRST_ORDER_PATH_LABELS[recommendedPath],
      rationale: pathRationale,
      alternatives: alternativePaths,
    },
    targetMarketAdvice,
    policyMatches,
    roadmap12Months,
    supplementQuestionsPending,
    softLinkage,
    supplementSnapshot: supplement,
  };
}

/** 转为精简摘要供右侧「外贸进度本」与各页面软联动展示。 */
export function summarizeTradeAssessment(assessment: TradeCapabilityAssessment): TradeAssessmentBriefSummary {
  return {
    id: assessment.id,
    version: assessment.version,
    mode: assessment.mode,
    totalScore: assessment.totalScore,
    grade: assessment.grade,
    gradeLabel: assessment.gradeLabel,
    cultivationTierLabel: assessment.cultivationTierLabel,
    industryLabel: SICHUAN_INDUSTRY_PROFILES[assessment.industry]?.shortLabel ?? assessment.industryLabel,
    dataCoveragePct: assessment.dataCoveragePct,
    redlineTriggered: assessment.redlineTriggered,
    topBottlenecks: assessment.bottlenecks.slice(0, 3).map((b) => ({ code: b.code, label: b.label.split('（')[0]! })),
    softLinkage: assessment.softLinkage,
    assessedAt: assessment.assessedAt,
  };
}
