/**
 * 跨行业 × 全球各国精准找客路由与多源权威种子发现引擎（Global Cross-Industry Buyer Discovery）：
 *
 * 解决单一行业（绝缘子/水泵）硬编码与少数国家招采覆盖局限：
 * 1. 按 5 大跨行业业务形态（标准工业品 / OEM定制 / 工程成套 / 消费品 / 软件服务）× 全球 200+ 国家/地区，
 *    动态生成当地语种多通道找客策略（买方角色词包、通道优先级、原生检索词矩阵）；
 * 2. 零硬编码调用全球免 Key 权威公开库按「目标国 × 行业/买方词」直接拉取真实存续企业种子：
 *    - GLEIF LEI 全球法人库（按 country + 行业/买方词直查 ACTIVE 法人，覆盖 200+ 国、全行业）；
 *    - Wikidata 全球企业实体图谱（按国家 + 行业拉取企业与官方认证官网 P856）；
 *    - 美国 SEC EDGAR 上市公司 10-K/20-F（按行业/产品关键词覆盖全 SIC 行业）；
 *    - Google News RSS 行业采购/分销/扩产动态（全球 150+ 国家近 90 天活信号）；
 * 3. 在获客落库前对候选买家执行「发现即验真」（交叉核验 LEI/存续态 + DNS MX + 含 www. 回退的 HTTPS 存活），
 *    把真实存续且可触达的高权威买家排在最前，并输出透明的 discoveryCoverage 来源回执。
 */
import { resolveMx } from 'node:dns/promises';
import type { BuyerSourceTier, ProductOfferingMode } from '@firefly/shared';
import { directory } from '../market/market-scope.js';
import { cleanDomainHost, isStrongNameMatch, type BuyerDnsResolver } from './buyer-authority.js';
import type { DeepSeekWebQueryPack, DeepSeekWebTools } from './deepseek-search.js';

export type GlobalDiscoveryChannelKey =
  | 'deepseek_web_buyers'
  | 'gleif_country_entities'
  | 'wikidata_country_entities'
  | 'sec_edgar_industry'
  | 'public_procurement_portals'
  | 'local_distributor_web'
  | 'oem_manufacturer_web'
  | 'epc_supplier_portals'
  | 'enterprise_saas_web'
  | 'industry_news_signals'
  | 'commercial_trade_data';

export type GlobalDiscoveryPlanInput = {
  productName: string;
  offeringMode?: ProductOfferingMode;
  industryLabel?: string;
  countryCode: string;
  buyerSegments?: string[];
  targetBuyerRoles?: string[];
  englishNames?: string[];
  positiveKeywords?: string[];
  localKeywords?: string[];
  negativeKeywords?: string[];
  excludedBuyerTypes?: string[];
  hsCodes?: string[];
  cpvCodes?: string[];
  applications?: string[];
};

export type GlobalDiscoveryPlan = {
  productName: string;
  offeringMode: ProductOfferingMode;
  industryLabel: string;
  countryCode: string;
  countryNameEn: string;
  countryNameZh: string;
  languageCode: string;
  languageName: string;
  recommendedChannels: Array<{
    key: GlobalDiscoveryChannelKey;
    label: string;
    tier: BuyerSourceTier;
    rationale: string;
  }>;
  entitySearchTerms: string[];
  specificProductTerms: string[];
  localizedQueries: string[];
  newsQuery: string;
  nativeBuyerVocabulary: {
    distributors: string[];
    manufacturers: string[];
    projects: string[];
    supplierPortals: string[];
  };
  usePublicProcurement: boolean;
  negativeKeywords: string[];
  excludedBuyerTypes: string[];
};

export type GlobalBuyerSeed = {
  legalName: string;
  countryCode: string;
  domain?: string;
  lei?: string;
  registrationId?: string;
  entityStatus: 'ACTIVE' | 'INACTIVE' | 'UNKNOWN';
  city?: string;
  industryHint?: string;
  employeeCount?: string;
  sourceTier: BuyerSourceTier;
  sourceName: string;
  sourceUrl: string;
  sourceExcerpt: string;
  publishedAt?: string;
};

export type GlobalDiscoveryCoverageItem = {
  sourceKey: string;
  sourceName: string;
  tier: BuyerSourceTier;
  status: 'HIT' | 'EMPTY' | 'SKIPPED' | 'ERROR';
  hitCount: number;
  detail: string;
  checkedAt: string;
};

export type GlobalSeedHarvestResult = {
  plan: GlobalDiscoveryPlan;
  seeds: GlobalBuyerSeed[];
  newsSignals: Array<{
    title: string;
    publisher: string;
    publishedAt?: string;
    url: string;
  }>;
  publicEvidence: Array<{
    type: 'ENTITY_IDENTITY' | 'PURCHASE_SIGNAL' | 'MARKET_CONTEXT';
    countryCode: string;
    title: string;
    url: string;
    excerpt: string;
    publishedAt?: string;
  }>;
  coverage: GlobalDiscoveryCoverageItem[];
};

export type LeadAuthorityVerification = {
  authorityScore: number;
  highestTier: BuyerSourceTier | 'UNVERIFIED';
  lei?: string;
  registrationId?: string;
  entityStatus: 'ACTIVE' | 'INACTIVE' | 'UNKNOWN';
  mxVerified: boolean | null;
  mailProvider?: string;
  httpAlive: boolean | null;
  resolvedUrl?: string;
  sourceUrls: string[];
  riskFlags: string[];
  verifiedAt: string;
};

type LangVocab = {
  code: string;
  name: string;
  distributors: string[];
  manufacturers: string[];
  projects: string[];
  supplierPortals: string[];
};

const LANG_VOCAB: Record<string, LangVocab> = {
  en: {
    code: 'en',
    name: 'English',
    distributors: ['distributor', 'importer', 'wholesaler', 'trading'],
    manufacturers: ['manufacturer', 'OEM', 'industrial', 'factory'],
    projects: ['EPC contractor', 'engineering', 'utility', 'infrastructure'],
    supplierPortals: ['supplier portal', 'vendor registration', 'procurement'],
  },
  de: {
    code: 'de',
    name: 'Deutsch',
    distributors: ['Großhändler', 'Importeur', 'Fachhändler', 'Vertrieb'],
    manufacturers: ['Hersteller', 'Industrie', 'Fertigung', 'Maschinenbau'],
    projects: ['Anlagenbau', 'Netzbetreiber', 'Energieversorger', 'Projektentwickler'],
    supplierPortals: ['Lieferantenportal', 'Einkauf', 'Lieferant werden'],
  },
  fr: {
    code: 'fr',
    name: 'Français',
    distributors: ['distributeur', 'importateur', 'grossiste', 'négoce'],
    manufacturers: ['fabricant', 'industriel', 'usine', 'équipementier'],
    projects: ['ingénierie', 'maître d’œuvre', 'énergie', 'infrastructures'],
    supplierPortals: ['portail fournisseurs', 'achats', 'devenir fournisseur'],
  },
  es: {
    code: 'es',
    name: 'Español',
    distributors: ['distribuidor', 'importador', 'mayorista', 'comercializadora'],
    manufacturers: ['fabricante', 'industria', 'planta', 'maquiladora'],
    projects: ['contratista EPC', 'ingeniería', 'energía', 'licitación'],
    supplierPortals: ['portal de proveedores', 'compras', 'registro de proveedores'],
  },
  pt: {
    code: 'pt',
    name: 'Português',
    distributors: ['distribuidor', 'importador', 'atacadista', 'revendedor'],
    manufacturers: ['fabricante', 'indústria', 'montadora', 'manufatura'],
    projects: ['engenharia', 'concessionária', 'energia', 'empreiteira'],
    supplierPortals: ['portal de fornecedores', 'compras', 'cadastro de fornecedores'],
  },
  it: {
    code: 'it',
    name: 'Italiano',
    distributors: ['distributore', 'importatore', 'grossista', 'rivenditore'],
    manufacturers: ['produttore', 'industria', 'manifattura', 'stabilimento'],
    projects: ['ingegneria', 'impiantistica', 'energia', 'appalti'],
    supplierPortals: ['portale fornitori', 'acquisti', 'qualifica fornitori'],
  },
  nl: {
    code: 'nl',
    name: 'Nederlands',
    distributors: ['groothandel', 'importeur', 'distributeur', 'handelsonderneming'],
    manufacturers: ['fabrikant', 'industrie', 'productie'],
    projects: ['energie', 'netbeheerder', 'infrastructuur', 'aannemer'],
    supplierPortals: ['leveranciersportaal', 'inkoop'],
  },
  pl: {
    code: 'pl',
    name: 'Polski',
    distributors: ['dystrybutor', 'importer', 'hurtownia'],
    manufacturers: ['producent', 'przemysł', 'fabryka'],
    projects: ['energetyka', 'inżynieria', 'wykonawca', 'przetarg'],
    supplierPortals: ['portal dostawców', 'zakupy'],
  },
  ja: {
    code: 'ja',
    name: '日本語',
    distributors: ['輸入商社', '販売代理店', '卸売', 'ディストリビューター'],
    manufacturers: ['メーカー', '製造業', '工場', 'OEM'],
    projects: ['エンジニアリング', '電力', '建設', 'プラント'],
    supplierPortals: ['調達情報', '購買', 'パートナー募集'],
  },
  ko: {
    code: 'ko',
    name: '한국어',
    distributors: ['수입업체', '유통업체', '총판', '도매'],
    manufacturers: ['제조사', '산업', '공장'],
    projects: ['엔지니어링', '전력', '건설', '플랜트'],
    supplierPortals: ['구매포털', '협력사 등록', '조달'],
  },
  ar: {
    code: 'ar',
    name: 'العربية / English',
    distributors: ['distributor', 'importer', 'trading company', 'موزع'],
    manufacturers: ['manufacturing', 'industrial', 'factory', 'مصنع'],
    projects: ['EPC contractor', 'power', 'utilities', 'مقاول'],
    supplierPortals: ['vendor registration', 'supplier portal', 'procurement'],
  },
  vi: {
    code: 'vi',
    name: 'Tiếng Việt',
    distributors: ['nhà phân phối', 'nhập khẩu', 'đại lý'],
    manufacturers: ['nhà sản xuất', 'nhà máy', 'công nghiệp'],
    projects: ['nhà thầu EPC', 'điện lực', 'xây lắp', 'đấu thầu'],
    supplierPortals: ['nhà cung cấp', 'mua sắm', 'mời thầu'],
  },
  id: {
    code: 'id',
    name: 'Bahasa Indonesia / Malay',
    distributors: ['distributor', 'importir', 'perdagangan', 'pembekal'],
    manufacturers: ['manufaktur', 'pabrik', 'industri'],
    projects: ['kontraktor EPC', 'energi', 'listrik', 'tenaga'],
    supplierPortals: ['e-procurement', 'registrasi vendor', 'pengadaan'],
  },
  th: {
    code: 'th',
    name: 'ไทย / English',
    distributors: ['distributor', 'importer', 'trading', 'ตัวแทนจำหน่าย'],
    manufacturers: ['manufacturer', 'industrial', 'factory'],
    projects: ['EPC contractor', 'engineering', 'power', 'จัดซื้อจัดจ้าง'],
    supplierPortals: ['vendor registration', 'procurement', 'supplier portal'],
  },
  tr: {
    code: 'tr',
    name: 'Türkçe',
    distributors: ['distribütör', 'ithalatçı', 'toptancı'],
    manufacturers: ['üretici', 'sanayi', 'fabrika'],
    projects: ['enerji', 'mühendislik', 'müteahhit', 'ihale'],
    supplierPortals: ['tedarikçi portalı', 'satın alma'],
  },
};

const COUNTRY_TO_LANG: Record<string, string> = {
  DE: 'de',
  AT: 'de',
  CH: 'de',
  FR: 'fr',
  BE: 'fr',
  LU: 'fr',
  MA: 'fr',
  DZ: 'fr',
  TN: 'fr',
  SN: 'fr',
  CI: 'fr',
  ES: 'es',
  MX: 'es',
  CL: 'es',
  CO: 'es',
  PE: 'es',
  AR: 'es',
  EC: 'es',
  UY: 'es',
  CR: 'es',
  PA: 'es',
  DO: 'es',
  BR: 'pt',
  PT: 'pt',
  AO: 'pt',
  MZ: 'pt',
  IT: 'it',
  NL: 'nl',
  PL: 'pl',
  JP: 'ja',
  KR: 'ko',
  SA: 'ar',
  AE: 'ar',
  QA: 'ar',
  KW: 'ar',
  OM: 'ar',
  BH: 'ar',
  EG: 'ar',
  JO: 'ar',
  IQ: 'ar',
  VN: 'vi',
  ID: 'id',
  MY: 'id',
  TH: 'th',
  TR: 'tr',
};

const uniqueClean = (items: Array<string | undefined | null>, max = 12): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const k = clean.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
};

/** 从跨行业中文/英文描述提取高信号「下游买方」英文实体检索词（高具体度复合词优先，防止抢词与同行误搜）。 */
const CN_TO_GLOBAL_ENTITY_HINTS: Array<[RegExp, { entityTerms: string[]; productTerms: string[] }]> = [
  // 1) 新能源汽车/汽配/压铸 必须排在光伏新能源之前，绝不让「新能源汽车」撞上 solar！
  [
    /新能源汽车|电动汽车|汽配|汽车|整车|底盘|冲压|压铸|电池托盘|汽车零部件|automotive|die[- ]?cast/i,
    { entityTerms: ['automotive', 'auto parts', 'mobility'], productTerms: ['automotive die casting', 'EV battery tray', 'auto parts'] },
  ],
  // 2) 工业视觉 / AOI / 质检软件 → 下游买方是半导体/电子/PCB/汽车制造厂，绝不是同行 software！
  [
    /机器视觉|AOI|光学检测|表面缺陷|工业视觉|视觉质检|optical inspection|machine vision/i,
    {
      entityTerms: ['semiconductor', 'electronics', 'manufacturing'],
      productTerms: ['automated optical inspection', 'machine vision AOI'],
    },
  ],
  // 3) 医学影像/超声/诊断器械 → 精准医疗影像词（而非泛医疗/医疗大麻）
  [
    /超声|彩超|B超|影像诊断|CT|MRI|内窥镜|ultrasound|doppler|sonograph/i,
    {
      entityTerms: ['medical', 'ultrasound', 'diagnostic'],
      productTerms: ['portable ultrasound', 'medical imaging', 'color doppler ultrasound'],
    },
  ],
  [
    /医疗|医院|诊断|临床|医药|器械|康复|牙科|surgical|medical/i,
    { entityTerms: ['medical', 'diagnostic', 'healthcare'], productTerms: ['medical device', 'medical equipment'] },
  ],
  // 4) 输配电/电网/绝缘子 → 用复合电力/电网词，避免 bare "power" 撞车租车/咖啡/电商
  [
    /绝缘子|输电|输配电|变电|开关柜|断路器|电网|电力|insulator|switchgear|substation|transmission/i,
    {
      entityTerms: ['electric power', 'grid', 'transmission'],
      productTerms: ['glass insulator', 'power transmission', 'high voltage substation'],
    },
  ],
  // 5) 光伏/储能/逆变器（明确排除「新能源汽车」）
  [
    /光伏|太阳能|逆变器|储能|风电|锂电|solar|photovoltaic|inverter|bess/i,
    {
      entityTerms: ['solar', 'renewable energy', 'photovoltaic'],
      productTerms: ['solar inverter', 'commercial solar storage', 'photovoltaic'],
    },
  ],
  // 6) 茶饮/抹茶/咖啡（排在通用食品前面，避免搜出牛肉饭/火腿！）
  [
    /抹茶|茶叶|绿茶|红茶|茶饮|咖啡|matcha|tea|coffee/i,
    { entityTerms: ['tea', 'beverage', 'foods'], productTerms: ['matcha tea', 'organic tea ingredient', 'tea beverage'] },
  ],
  [
    /食品|饮料|冷链|农产品|保健|food|beverage/i,
    { entityTerms: ['foods', 'beverage', 'nutrition'], productTerms: ['food ingredient', 'beverage'] },
  ],
  [
    /化工|化学|材料|塑料|橡胶|涂料|树脂|精细化工|chemical|polymer/i,
    { entityTerms: ['chemical', 'materials', 'polymers'], productTerms: ['industrial chemical', 'specialty materials'] },
  ],
  [
    /机械|机床|泵|阀|液压|自动化|机器人|装备|machinery|valve|pump|automation/i,
    { entityTerms: ['machinery', 'industrial', 'automation'], productTerms: ['industrial machinery', 'automation equipment'] },
  ],
  [
    /电子|半导体|芯片|传感器|电路板|PCB|通信|semiconductor|electronics/i,
    { entityTerms: ['semiconductor', 'electronics', 'telecom'], productTerms: ['semiconductor', 'electronics component'] },
  ],
  [
    /纺织|服装|面料|鞋帽|箱包|家纺|apparel|textile/i,
    { entityTerms: ['apparel', 'textile', 'fashion'], productTerms: ['textile', 'apparel'] },
  ],
  [
    /建材|陶瓷|卫浴|照明|LED|家具|家居|五金|lighting|furniture|hardware/i,
    { entityTerms: ['lighting', 'building materials', 'hardware'], productTerms: ['commercial lighting', 'building materials'] },
  ],
  [/包装|印刷|纸箱|容器|塑料瓶|packaging/i, { entityTerms: ['packaging', 'containers'], productTerms: ['industrial packaging'] }],
  [
    /软件|SaaS|云|AI|人工智能|数字化|ERP|信息|software|saas/i,
    { entityTerms: ['software', 'technology', 'enterprise'], productTerms: ['enterprise software', 'B2B SaaS'] },
  ],
  [
    /水处理|环保|污水|净水|暖通|空调|制冷|water|hvac/i,
    { entityTerms: ['water', 'environmental', 'HVAC'], productTerms: ['water treatment', 'HVAC system'] },
  ],
  [
    /矿业|石油|天然气|石化|油气|管道|mining|petroleum/i,
    { entityTerms: ['mining', 'oil', 'petroleum'], productTerms: ['mining equipment', 'oil gas'] },
  ],
  [
    /农业|农机|化肥|灌溉|温室|agriculture/i,
    { entityTerms: ['agriculture', 'agribusiness', 'irrigation'], productTerms: ['agricultural equipment'] },
  ],
  [/EPC|工程|总包|承包|基建|建筑/i, { entityTerms: ['engineering', 'construction', 'infrastructure'], productTerms: ['EPC engineering'] }],
  [/经销|分销|代理|批发|进口商|贸易/i, { entityTerms: ['distribution', 'trading', 'wholesale'], productTerms: ['wholesale distribution'] }],
];

const COUNTRY_TLD: Record<string, string> = {
  DE: '.de',
  FR: '.fr',
  ES: '.es',
  IT: '.it',
  NL: '.nl',
  PL: '.pl',
  GB: '.co.uk',
  SE: '.se',
  CH: '.ch',
  AT: '.at',
  BE: '.be',
  PT: '.pt',
  JP: '.jp',
  KR: '.kr',
  MY: '.my',
  VN: '.vn',
  ID: '.co.id',
  TH: '.co.th',
  SG: '.sg',
  AU: '.com.au',
  IN: '.in',
  BR: '.br',
  MX: '.mx',
  CL: '.cl',
  CO: '.co',
  AR: '.com.ar',
  PE: '.pe',
  SA: '.sa',
  AE: '.ae',
  TR: '.com.tr',
  ZA: '.co.za',
  EG: '.eg',
  KE: '.co.ke',
  NG: '.ng',
  CA: '.ca',
};

const GENERIC_NON_ENTITY_TOKENS = new Set([
  'portable',
  'color',
  'commercial',
  'hybrid',
  'organic',
  'high',
  'voltage',
  'toughened',
  'aluminum',
  'precision',
  'industrial',
  'smart',
  'mini',
  'digital',
  'automatic',
  'professional',
  'heavy',
  'duty',
  'standard',
  'custom',
]);

function extractCleanEnglishPhrase(raw: string): string | null {
  const cleaned = raw
    .replace(/\([^)]*\)/g, (m) => ` ${m.slice(1, -1)} `)
    .replace(/[^A-Za-z\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter((w) => w.length >= 3 && !/^[A-Z]?\d/.test(w));
  if (words.length < 2) return null;
  const meaningful = words.filter((w) => !GENERIC_NON_ENTITY_TOKENS.has(w.toLowerCase()));
  if (!meaningful.length) return null;
  return words.slice(0, 4).join(' ');
}

function deriveSearchTaxonomy(
  input: GlobalDiscoveryPlanInput,
  offeringMode: ProductOfferingMode,
): { entitySearchTerms: string[]; specificProductTerms: string[] } {
  const entityTerms: string[] = [];
  const productTerms: string[] = [];
  const primaryCorpus = `${input.productName} ${input.industryLabel ?? ''}`;
  const secondaryCorpus = [...(input.buyerSegments ?? []), ...(input.targetBuyerRoles ?? []), ...(input.applications ?? [])].join(' ');

  // 1) 优先从核心产品名与所属行业提取高具体度跨行业映射（严格按顺序匹配，防止泛词抢词）
  let matchedSpecific = false;
  for (const [re, hint] of CN_TO_GLOBAL_ENTITY_HINTS) {
    if (re.test(primaryCorpus)) {
      entityTerms.push(...hint.entityTerms.slice(0, 3));
      productTerms.push(...hint.productTerms.slice(0, 2));
      matchedSpecific = true;
      break;
    }
  }

  // 2) 从英文名称/当地词中提取完整具体的产品短语（绝不截取半截型号词如 U120B Toughened / Portable Color）
  for (const raw of [...(input.localKeywords ?? []), ...(input.englishNames ?? []), ...(input.positiveKeywords ?? []), input.productName]) {
    const phrase = extractCleanEnglishPhrase(raw);
    if (phrase) productTerms.push(phrase);
  }

  // 3) 若主语料未命中，再扫描应用场景与客群补充跨行业映射词
  if (!matchedSpecific && secondaryCorpus.trim()) {
    for (const [re, hint] of CN_TO_GLOBAL_ENTITY_HINTS) {
      if (re.test(secondaryCorpus)) {
        entityTerms.push(...hint.entityTerms.slice(0, 2));
        productTerms.push(...hint.productTerms.slice(0, 1));
        if (entityTerms.length >= 3) break;
      }
    }
  }

  // 4) 按业务形态兜底补充通用买方角色词，确保任何冷门细分行业都有可用检索词
  if (entityTerms.length < 2) {
    if (offeringMode === 'ENGINEERING_PROJECT') entityTerms.push('engineering', 'infrastructure', 'energy');
    else if (offeringMode === 'CUSTOM_OEM') entityTerms.push('manufacturing', 'industrial', 'equipment');
    else if (offeringMode === 'CONSUMER_GOODS') entityTerms.push('trading', 'retail', 'distribution');
    else if (offeringMode === 'SOFTWARE_SERVICE') entityTerms.push('enterprise', 'manufacturing', 'technology');
    else entityTerms.push('industrial', 'distribution', 'trading');
  }

  return {
    entitySearchTerms: uniqueClean(entityTerms, 5),
    specificProductTerms: uniqueClean(productTerms, 5),
  };
}

/** 按「业务形态 × 行业 × 目标国家」构建全球多通道精准找客计划（零单一行业硬编码）。 */
export function buildGlobalDiscoveryPlan(input: GlobalDiscoveryPlanInput): GlobalDiscoveryPlan {
  const cc = input.countryCode.trim().toUpperCase();
  const place = directory.find((d) => d.code === cc);
  const countryNameEn = place?.en ?? cc;
  const countryNameZh = place?.name ?? cc;
  const offeringMode: ProductOfferingMode = input.offeringMode ?? 'STANDARD_GOODS';
  const langKey = COUNTRY_TO_LANG[cc] ?? 'en';
  const vocab = LANG_VOCAB[langKey] ?? LANG_VOCAB['en']!;

  const { entitySearchTerms, specificProductTerms } = deriveSearchTaxonomy(input, offeringMode);
  const primaryKeyword =
    uniqueClean(
      [
        ...(input.localKeywords ?? []),
        ...specificProductTerms,
        ...(input.englishNames ?? []),
        ...(input.positiveKeywords ?? []),
        input.productName,
      ],
      1,
    )[0] ?? input.productName;
  const englishKeyword =
    uniqueClean(
      [...specificProductTerms, ...(input.englishNames ?? []), ...(input.positiveKeywords ?? []), ...(input.localKeywords ?? [])],
      1,
    )[0] ?? input.productName;

  // 按业务形态动态组装全球最优通道组合
  const channels: GlobalDiscoveryPlan['recommendedChannels'] = [];
  const usePublicProcurement = offeringMode === 'ENGINEERING_PROJECT' || offeringMode === 'STANDARD_GOODS';

  if (offeringMode === 'ENGINEERING_PROJECT') {
    channels.push(
      {
        key: 'public_procurement_portals',
        label: '政府与多边银行公开招采（EU TED / 世行 / 巴英越 / SAM）',
        tier: 'T1_OFFICIAL',
        rationale: '工程成套与公用事业买家高度依赖公开招标与项目立项公告',
      },
      {
        key: 'gleif_country_entities',
        label: `GLEIF 全球法人库（${countryNameZh} 活跃能源/工程集团）`,
        tier: 'T1_OFFICIAL',
        rationale: '直接锁定目标国存续的大型业主、公用事业与工程总包法人实体',
      },
      {
        key: 'wikidata_country_entities',
        label: `Wikidata 实体图谱（${countryNameZh} 行业龙头与官网）`,
        tier: 'T1_OFFICIAL',
        rationale: '快速提取大型集团官网、员工规模与集团上下游归属',
      },
      {
        key: 'epc_supplier_portals',
        label: `当地语种 EPC 供应商注册门户检索（${vocab.name}）`,
        tier: 'T2_FIRST_PARTY',
        rationale: '直达目标国总包商与业主的供应商准入（AVL/Vendor Registration）入口',
      },
      {
        key: 'industry_news_signals',
        label: `${countryNameZh} 近期工程中标与项目扩建动态`,
        tier: 'T4_WEB_SIGNAL',
        rationale: '捕获近 90 天新获批项目与中标总包商，第一时间切入供应链采购',
      },
    );
  } else if (offeringMode === 'CUSTOM_OEM') {
    channels.push(
      {
        key: 'gleif_country_entities',
        label: `GLEIF 全球法人库（${countryNameZh} 活跃制造与品牌商）`,
        tier: 'T1_OFFICIAL',
        rationale: '精准筛出目标国真实存续的主机厂、品牌方与一级制造企业',
      },
      {
        key: 'wikidata_country_entities',
        label: `Wikidata 实体图谱（${countryNameZh} 品牌/制造企业官网）`,
        tier: 'T1_OFFICIAL',
        rationale: '定位目标国规上制造企业的官方站点与核心产品线',
      },
      ...(cc === 'US' || cc === 'CA'
        ? [
            {
              key: 'sec_edgar_industry' as const,
              label: 'SEC EDGAR 上市制造/品牌企业年报检索',
              tier: 'T1_OFFICIAL' as const,
              rationale: '从 10-K/20-F 披露的供应链与产品结构中锁定真实 OEM 买方',
            },
          ]
        : []),
      {
        key: 'oem_manufacturer_web',
        label: `当地语种主机厂/品牌采购与供应链目录（${vocab.name}）`,
        tier: 'T2_FIRST_PARTY',
        rationale: '用当地工业采购词直搜目标国制造商官网采购部与配套商招募页',
      },
      {
        key: 'industry_news_signals',
        label: `${countryNameZh} 制造业扩产、新产线与新品发布动态`,
        tier: 'T4_WEB_SIGNAL',
        rationale: '识别正在扩产或切入新品线的 OEM/ODM 潜在买方',
      },
    );
  } else if (offeringMode === 'CONSUMER_GOODS') {
    channels.push(
      {
        key: 'local_distributor_web',
        label: `当地语种进口商 / 区域总代 / 连锁零售商定向检索（${vocab.name}）`,
        tier: 'T2_FIRST_PARTY',
        rationale: '消费品出海核心买家是当地进口分销商、连锁渠道与品牌买手，而非政府招采',
      },
      {
        key: 'gleif_country_entities',
        label: `GLEIF 全球法人库（${countryNameZh} 活跃贸易/零售/分销法人）`,
        tier: 'T1_OFFICIAL',
        rationale: '筛选具备正规进口资质与规模背书的目标国分销与连锁法人',
      },
      {
        key: 'wikidata_country_entities',
        label: `Wikidata 实体图谱（${countryNameZh} 连锁渠道与消费品牌）`,
        tier: 'T1_OFFICIAL',
        rationale: '直取目标国大型商超、专卖连锁与分销集团官方域名',
      },
      {
        key: 'industry_news_signals',
        label: `${countryNameZh} 消费渠道扩张、展会与新品引入动态`,
        tier: 'T4_WEB_SIGNAL',
        rationale: '捕捉正在扩充 SKU 或寻找海外源头工厂的活跃买方',
      },
    );
  } else if (offeringMode === 'SOFTWARE_SERVICE') {
    channels.push(
      ...(cc === 'US' || cc === 'CA' || cc === 'GB' || cc === 'DE'
        ? [
            {
              key: 'sec_edgar_industry' as const,
              label: 'SEC EDGAR 跨国/上市企业年报检索',
              tier: 'T1_OFFICIAL' as const,
              rationale: '锁定有明确数字化投入与合规预算的中大型企业买方',
            },
          ]
        : []),
      {
        key: 'gleif_country_entities',
        label: `GLEIF 全球法人库（${countryNameZh} 垂直行业中大型企业）`,
        tier: 'T1_OFFICIAL',
        rationale: '按目标行业筛出目标国真实存续的企业级软件/服务采购主体',
      },
      {
        key: 'wikidata_country_entities',
        label: `Wikidata 实体图谱（${countryNameZh} 目标行业企业官网）`,
        tier: 'T1_OFFICIAL',
        rationale: '直取企业规模、行业归属与官网入口',
      },
      {
        key: 'enterprise_saas_web',
        label: `当地语种企业数字化/合作伙伴与技术生态检索（${vocab.name}）`,
        tier: 'T2_FIRST_PARTY',
        rationale: '寻找正在数字化转型、集成生态伙伴或公开招募技术服务商的企业',
      },
      {
        key: 'industry_news_signals',
        label: `${countryNameZh} 行业融资、并购与数字化项目动态`,
        tier: 'T4_WEB_SIGNAL',
        rationale: '融资后与系统升级窗口期是 B2B 软件/服务转化率最高的切入点',
      },
    );
  } else {
    // STANDARD_GOODS（标准工业品 / 设备 / 医疗 / 化工 / 机械 / 电子）
    channels.push(
      {
        key: 'gleif_country_entities',
        label: `GLEIF 全球法人库（${countryNameZh} 活跃工业/分销/终端法人）`,
        tier: 'T1_OFFICIAL',
        rationale: '覆盖全球 200+ 国家，直接核验存续工业买家与授权分销商主体',
      },
      {
        key: 'local_distributor_web',
        label: `当地语种行业分销商 / 进口商 / 终端厂检索（${vocab.name}）`,
        tier: 'T2_FIRST_PARTY',
        rationale: '使用当地专业采购词直达该国真实分销渠道、设备商与工业终端',
      },
      {
        key: 'public_procurement_portals',
        label: '政府及公共机构公开招采（医院/市政/国企/多边项目）',
        tier: 'T1_OFFICIAL',
        rationale: '捕获公共机构与大型基础设施对标准设备/耗材的直接招标需求',
      },
      {
        key: 'wikidata_country_entities',
        label: `Wikidata 实体图谱（${countryNameZh} 行业企业与官网）`,
        tier: 'T1_OFFICIAL',
        rationale: '快速定位目标国头部行业企业官方域名与员工规模',
      },
      {
        key: 'industry_news_signals',
        label: `${countryNameZh} 行业扩产、采购与项目投资动态`,
        tier: 'T4_WEB_SIGNAL',
        rationale: '捕捉近期新建工厂、产线升级与区域代理签约的实时买方信号',
      },
    );
  }

  // 动态生成 4-6 条「行业 × 国家当地语种」高信号检索词组，直接指导联网搜客模型
  const negPart = (input.negativeKeywords ?? [])
    .filter((k) => k.length >= 2 && k.length <= 24)
    .slice(0, 3)
    .map((k) => `-"${k}"`)
    .join(' ');
  const suffix = negPart ? ` ${negPart}` : '';

  const localizedQueries: string[] = [];
  if (offeringMode === 'ENGINEERING_PROJECT') {
    localizedQueries.push(
      `${countryNameEn} "${primaryKeyword}" (${vocab.projects.slice(0, 2).join(' OR ')}) (${vocab.supplierPortals.slice(0, 2).join(' OR ')})${suffix}`,
      `${countryNameEn} "${englishKeyword}" tender OR contract OR substation OR EPC contractor${suffix}`,
      `${countryNameEn} "${entitySearchTerms[0] ?? englishKeyword}" approved vendor list OR supplier registration${suffix}`,
    );
  } else if (offeringMode === 'CONSUMER_GOODS') {
    localizedQueries.push(
      `${countryNameEn} "${primaryKeyword}" (${vocab.distributors.slice(0, 3).join(' OR ')})${suffix}`,
      `${countryNameEn} "${englishKeyword}" importer OR wholesale distributor OR retail chain${suffix}`,
      `${countryNameEn} "${primaryKeyword}" trade fair exhibitor OR buyers directory${suffix}`,
    );
  } else if (offeringMode === 'CUSTOM_OEM') {
    localizedQueries.push(
      `${countryNameEn} "${primaryKeyword}" (${vocab.manufacturers.slice(0, 3).join(' OR ')}) (${vocab.supplierPortals.slice(0, 2).join(' OR ')})${suffix}`,
      `${countryNameEn} "${englishKeyword}" OEM OR contract manufacturing OR component sourcing${suffix}`,
      `${countryNameEn} "${entitySearchTerms[0] ?? englishKeyword}" purchasing department OR supplier qualification${suffix}`,
    );
  } else if (offeringMode === 'SOFTWARE_SERVICE') {
    localizedQueries.push(
      `${countryNameEn} "${primaryKeyword}" enterprise OR partner OR system integrator${suffix}`,
      `${countryNameEn} "${entitySearchTerms[0] ?? englishKeyword}" digital transformation OR solution partner${suffix}`,
      `${countryNameEn} "${englishKeyword}" B2B vendor OR reseller OR implementation partner${suffix}`,
    );
  } else {
    localizedQueries.push(
      `${countryNameEn} "${primaryKeyword}" (${vocab.distributors.slice(0, 2).join(' OR ')}) OR (${vocab.manufacturers.slice(0, 2).join(' OR ')})${suffix}`,
      `${countryNameEn} "${englishKeyword}" authorized distributor OR importer OR equipment buyer${suffix}`,
      `${countryNameEn} "${primaryKeyword}" (${vocab.supplierPortals.slice(0, 2).join(' OR ')})${suffix}`,
    );
  }

  const newsTopic = specificProductTerms[0] ?? entitySearchTerms[0] ?? englishKeyword;
  const newsQuery = `${countryNameEn} "${newsTopic}"`;

  return {
    productName: input.productName,
    offeringMode,
    industryLabel: input.industryLabel?.trim() || '跨行业 B2B',
    countryCode: cc,
    countryNameEn,
    countryNameZh,
    languageCode: vocab.code,
    languageName: vocab.name,
    recommendedChannels: channels,
    entitySearchTerms,
    specificProductTerms,
    localizedQueries: uniqueClean(localizedQueries, 6),
    newsQuery,
    nativeBuyerVocabulary: {
      distributors: vocab.distributors,
      manufacturers: vocab.manufacturers,
      projects: vocab.projects,
      supplierPortals: vocab.supplierPortals,
    },
    usePublicProcurement,
    negativeKeywords: uniqueClean(input.negativeKeywords ?? [], 12),
    excludedBuyerTypes: uniqueClean(input.excludedBuyerTypes ?? [], 12),
  };
}

function decodeXml(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const GLOBAL_SHELL_OR_NOISE_RE =
  /\b(?:etf|sicav|ucits|spv|securiti[sz]ation|spdr|index fund|mutual fund|hedge fund|portfolio|realty|reit|trust|asset management|private equity|capital partners|ventures|verwaltungs|beteiligungs|investimento|assessor|financing|mortgage|pension|wealth|advisory|series|l\.p\.|friends and family|car rental|rent a car|tent rental|restroom|barrier rental|beef bowl|cannabis|marijuana|casino|betting|lacrosse|baseball|mlb)\b|\(haftungsbeschr[aä]nkt\)|\bug\b/i;

function blockedByGuardrails(name: string, extraText: string, plan: GlobalDiscoveryPlan, extraExcludeTerms: string[] = []): boolean {
  const hay = `${name} ${extraText}`.toLowerCase();
  for (const kw of [...plan.negativeKeywords, ...extraExcludeTerms]) {
    if (kw.length >= 2 && hay.includes(kw.toLowerCase())) return true;
  }
  if (plan.excludedBuyerTypes.some((ex) => ex.length >= 2 && ex.length <= 28 && hay.includes(ex.toLowerCase()))) return true;
  // 永远剔除 ETF/SICAV/基金合伙壳、德国微型空壳 UG、控股管理公司、租车/帐篷/大麻等高频误撞噪音
  if (
    GLOBAL_SHELL_OR_NOISE_RE.test(name) ||
    /\b(?:tent rental|restroom|car rental|beef bowl|cannabis|marijuana|ai-powered|e-commerce search)\b/i.test(extraText)
  ) {
    return true;
  }
  // 电力/能源查询排除咖啡/饮料等撞词品牌（如 PowerRoot）
  if (
    plan.entitySearchTerms.some((t) => /power|grid|transmission|solar/i.test(t)) &&
    /\b(?:coffee|beverage|drink|tea|snack|restaurant|hotel|fashion|cosmetic)\b/i.test(hay)
  ) {
    return true;
  }
  // 实物/制造/工程/消费品行业进一步排除纯金融基金、银行保险壳
  if (plan.offeringMode !== 'SOFTWARE_SERVICE' && /\b(?:fund|bank|insurance|leasing|holdings?\s+llc)\b/i.test(name)) {
    return true;
  }
  // 软件行业同样排除明确投资基金名
  if (/\b(?:investments?|fund\s+[ivx0-9]+|capital\s+fund)\b/i.test(name)) {
    return true;
  }
  return false;
}

const GLEIF_TERM_STEMS: Record<string, RegExp> = {
  medical:
    /medical|medizin|\bmed\b|klinik|clinic|health|ultraschall|sonograph|diagnost|surgical|medtech|pharma|hospital|storz|dr[aä]ger|siemens/i,
  ultrasound: /ultras|sonograph|imaging|medical|medizin|\bmed\b|diagnost|medtech|health/i,
  diagnostic: /diagnost|medical|medizin|clinic|lab|imaging|health/i,
  'electric power': /power|electric|elektr|energ|grid|netz|transmiss|substat|switchgear|utilit|strom|el[eé]tric|شبك|كهرب|طاقة/i,
  power: /power|electric|elektr|energ|grid|netz|transmiss|substat|switchgear|utilit|strom|el[eé]tric|شبك|كهرب|طاقة/i,
  grid: /grid|netz|transmiss|substat|power|electric|energ|utilit|el[eé]tric|شبك|كهرب/i,
  transmission: /transmiss|grid|power|electric|energ|substat|switchgear|netz|شبك/i,
  solar: /solar|photovolt|pv|renewab|energ|bess|invert|green|wind|clean/i,
  'renewable energy': /renewab|solar|wind|energ|green|clean|power|photovolt/i,
  automotive: /auto|motor|mobil|vehic|chassis|cast|stamp|alumin|metal|parts|oem|drive|tier|industria|manufactur|sistemas/i,
  'auto parts': /auto|motor|parts|piezas|component|metal|alumin|cast|stamp|manufactur|industria/i,
  tea: /tea|matcha|beverag|drink|food|茶|飲料|食|フーズ|商事/i,
  beverage: /beverag|drink|tea|coffee|water|food|飲料|食|サントリー|アサヒ|キリン|伊藤園/i,
  foods: /food|beverag|tea|nutrit|agribus|食|フーズ|飲料/i,
  semiconductor: /semiconduc|chip|wafer|electron|pcb|circuit|optic|vision|sensor|micro|photronic|autom|tech|manufactur/i,
  electronics: /electron|semiconduc|circuit|pcb|sensor|optic|device|tech|system|manufactur/i,
  manufacturing: /manufactur|industr|precision|machin|autom|system|engineer|metal|electron/i,
};

const MAJOR_CORPORATE_FORM_RE =
  /\b(?:SE|AG|S\.A\.|BHD|BERHAD|CORP|CORPORATION|INC\.?|PLC|N\.V\.|S\.P\.A\.|K\.K\.)\b|株式会社|有限会社|شركة مساهمة/i;

function gleifNameRelevant(legalName: string, term: string): boolean {
  const lowerTerm = term.toLowerCase().trim();
  const stemRe = GLEIF_TERM_STEMS[lowerTerm];
  if (stemRe && stemRe.test(legalName)) return true;
  const words = lowerTerm.split(/[\s-]+/).filter((w) => w.length >= 4);
  if (words.some((w) => legalName.toLowerCase().includes(w.slice(0, Math.min(w.length, 5))))) return true;
  // 对于知名大型上市/股份法人（如 KARL STORZ SE & Co. KG）允许保留，避免把无行业字眼的龙头误杀
  if (MAJOR_CORPORATE_FORM_RE.test(legalName) && !/\b(?:holding|capital|group|alpha|beta|ventures)\b/i.test(legalName)) {
    return true;
  }
  return false;
}

/* ---------- 全球多源权威种子收割器（DeepSeek 官方搜索 + GLEIF + Wikidata + SEC + 精准新闻） ---------- */

const NON_BUYER_WEB_DOMAINS = [
  'wikipedia.org',
  'wikidata.org',
  'linkedin.com',
  'facebook.com',
  'instagram.com',
  'youtube.com',
  'tiktok.com',
  'twitter.com',
  'x.com',
  'reddit.com',
  'quora.com',
  'medium.com',
  'zhihu.com',
  'baidu.com',
  'google.com',
  'bing.com',
  'amazon.',
  'ebay.',
  'alibaba.com',
  'made-in-china.com',
  'globalsources.com',
  'aliexpress.com',
  '1688.com',
  'hc360.com',
  'walmart.com',
  'rakuten.co.jp',
  'mercadolibre.',
  'shopee.',
  'lazada.',
  'etsy.com',
  'glassdoor.',
  'indeed.',
  'crunchbase.com',
  'pitchbook.com',
  'zoominfo.com',
  'dnb.com',
  'kompass.com',
  'europages.',
  'cbinsights.com',
  'stockanalysis.com',
  'gasgoo.com',
  'revenuebase.ai',
  'crustdata.com',
  'lightsource.ai',
  'medicalexpo.',
  'directindustry.',
  'webvalid.',
  'compalyze.',
  'b-mall.ne.jp',
  'reg-visitor.com',
  'bmv.com.mx',
  'bloomberg.com',
  'reuters.com',
  'forbes.com',
  'yahoo.com',
  'statista.com',
  'researchandmarkets.com',
  'grandviewresearch.com',
  'mordorintelligence.com',
  'fortunebusinessinsights.com',
  'marketsandmarkets.com',
  'marketscreener.com',
  'investing.com',
  'seekingalpha.com',
  'scribd.com',
  'slideshare.net',
  'zhuanlan.zhihu.com',
  '9fzt.com',
  'stockstar.com',
  'eastmoney.com',
  'sina.com',
  '163.com',
  'sohu.com',
  'qq.com',
  'hexun.com',
  'bezformata.',
  'mfa.gov.',
  'gov.cn',
  'china.cn',
];

const NEWS_SPAM_RE =
  /market size|market share|market report|market growth|cagr of|forecast(?:s)?\s+20\d\d|future market insights|grand view research|market research future|global market insights|marketsandmarkets|fortune business insights|market\.us|mordor intelligence/i;

function isNonBuyerWebHost(host: string, targetCountryCode: string): boolean {
  const lower = host.toLowerCase();
  if (NON_BUYER_WEB_DOMAINS.some((bad) => lower === bad || lower.endsWith('.' + bad) || lower.includes(bad))) {
    return true;
  }
  if (targetCountryCode !== 'CN' && (lower.endsWith('.cn') || lower.endsWith('.com.cn'))) {
    return true;
  }
  return false;
}

function extractCompanyLabelFromWebResult(siteName: string | undefined, title: string, domain: string): string {
  const raw = (siteName && siteName.trim().length >= 2 && siteName.trim().length <= 64 ? siteName : title)
    .split(/\s*[|–—·]\s*|\s+-\s+/)[0]
    ?.replace(/\s+/g, ' ')
    .trim();
  if (raw && raw.length >= 2 && raw.length <= 72 && !/^(home|welcome|index|about|products?|search|news)$/i.test(raw)) {
    return raw;
  }
  return domain;
}

async function harvestDeepSeekWebBuyerSeeds(
  plan: GlobalDiscoveryPlan,
  tools: DeepSeekWebTools,
  webQueries: string[],
  extraExcludeTerms: string[],
): Promise<{ seeds: GlobalBuyerSeed[]; coverage: GlobalDiscoveryCoverageItem }> {
  const checkedAt = new Date().toISOString();
  const tld = COUNTRY_TLD[plan.countryCode];
  const fallbackQueries: string[] = [];
  const primarySpec = plan.specificProductTerms[0] ?? plan.productName;
  if (plan.offeringMode === 'ENGINEERING_PROJECT') {
    fallbackQueries.push(
      `${tld ? `site:${tld} ` : ''}${plan.countryNameEn} ${primarySpec} utility OR EPC OR transmission supplier`,
      `${plan.countryNameEn} "${primarySpec}" contractor OR substation OR approved vendor`,
    );
  } else if (plan.offeringMode === 'CONSUMER_GOODS') {
    fallbackQueries.push(
      `${tld ? `site:${tld} ` : ''}${primarySpec} ${plan.nativeBuyerVocabulary.distributors.slice(0, 2).join(' OR ')}`,
      `${plan.countryNameEn} "${primarySpec}" wholesale distributor OR importer`,
    );
  } else if (plan.offeringMode === 'CUSTOM_OEM') {
    fallbackQueries.push(
      `${tld ? `site:${tld} ` : ''}${primarySpec} ${plan.nativeBuyerVocabulary.manufacturers.slice(0, 2).join(' OR ')} OEM`,
      `${plan.countryNameEn} ${plan.entitySearchTerms[0] ?? primarySpec} OEM manufacturer tier 1`,
    );
  } else if (plan.offeringMode === 'SOFTWARE_SERVICE') {
    fallbackQueries.push(
      `${plan.countryNameEn} ${plan.entitySearchTerms.slice(0, 2).join(' ')} "${primarySpec}" factory OR plant`,
      `${tld ? `site:${tld} ` : ''}${primarySpec} integrator OR enterprise partner ${plan.countryNameEn}`,
    );
  } else {
    fallbackQueries.push(
      `${tld ? `site:${tld} ` : ''}${primarySpec} ${plan.nativeBuyerVocabulary.distributors.slice(0, 2).join(' OR ')}`,
      `${plan.countryNameEn} "${primarySpec}" authorized distributor OR dealer`,
    );
  }

  const queries = uniqueClean([...webQueries, ...fallbackQueries], 3);
  const byDomain = new Map<string, GlobalBuyerSeed & { rank: number }>();

  // 查询级容错：单查询故障不拖垮兄弟查询；全灭则抛出由编排层记 ERROR 覆盖度——
  // 故障与「真空无候选」的语义分界（根治静默量纲之外的第二条吞错链）。
  const queryFailures: string[] = [];
  await Promise.all(
    queries.map(async (q) => {
      let results: Awaited<ReturnType<typeof tools.searchWeb>>;
      try {
        results = await tools.searchWeb({
          query: q,
          count: 8,
          oriQuestion: `Find real B2B buyer companies or distributors in ${plan.countryNameEn} for ${plan.productName}`,
          needContent: false,
        });
      } catch (err) {
        queryFailures.push(err instanceof Error ? err.message : String(err));
        return;
      }
      for (const item of results) {
        const domain = cleanDomainHost(item.url);
        if (!domain || isNonBuyerWebHost(domain, plan.countryCode)) continue;
        if (item.rerankScore > 0 && item.rerankScore < 0.75 && item.authority < 2) continue;
        const label = extractCompanyLabelFromWebResult(item.siteName, item.title, domain);
        const contextText = `${item.title} ${item.snippet} ${item.summary}`;
        if (blockedByGuardrails(label, contextText, plan, extraExcludeTerms)) continue;
        // 排除明显的博客/新闻文章 URL（含 /news/ /blog/ /article/ /202x/ 路径），优先企业官网主站/产品/分销/采购页
        if (/\/(?:news|blog|articles?|press-releases?|202[0-9]\/\d{2})\//i.test(item.url)) continue;
        // 针对非中文市场，过滤国内财经资讯站（如大段中文标题的股评/研报）
        if (!['CN', 'TW', 'HK', 'SG'].includes(plan.countryCode) && /[\u4e00-\u9fff]{5,}/.test(label)) continue;

        const score = (item.rerankScore || 1) + (item.authority || 0) * 0.25 + (tld && domain.endsWith(tld) ? 0.6 : 0);
        const existing = byDomain.get(domain);
        if (existing && existing.rank >= score) continue;
        const excerptRaw = (item.summary || item.snippet || item.title).replace(/\s+/g, ' ').trim();
        byDomain.set(domain, {
          legalName: label,
          countryCode: plan.countryCode,
          domain,
          entityStatus: 'ACTIVE',
          industryHint: item.title.slice(0, 96),
          sourceTier: 'T2_FIRST_PARTY',
          sourceName: 'DeepSeek 官方全网精准寻客',
          sourceUrl: item.url,
          sourceExcerpt: excerptRaw.slice(0, 240),
          ...(item.date ? { publishedAt: item.date.slice(0, 10) } : {}),
          rank: score,
        });
      }
    }),
  );

  if (queries.length > 0 && queryFailures.length >= queries.length) {
    throw new Error(`DeepSeek 全网寻客全部 ${queries.length} 条查询失败——检索链路故障：${queryFailures[0]!.slice(0, 200)}`);
  }

  const seeds = [...byDomain.values()]
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 8)
    .map(({ rank: _r, ...seed }) => seed);

  const degradeNote = queryFailures.length ? `（注意：${queryFailures.length}/${queries.length} 条查询因检索故障未完成，覆盖不完整）` : '';
  return {
    seeds,
    coverage: {
      sourceKey: 'deepseek_web_buyers',
      sourceName: `DeepSeek 官方全网精准寻客（${plan.countryNameZh}）`,
      tier: 'T2_FIRST_PARTY',
      status: seeds.length ? 'HIT' : 'EMPTY',
      hitCount: seeds.length,
      detail: seeds.length
        ? `按当地细分专业词直查目标国真实买方/分销商官网，命中 ${seeds.length} 家高相关企业${degradeNote}`
        : `本轮全网直查未命中高相关官网，已结合 T1 法人库补全${degradeNote}`,
      checkedAt,
    },
  };
}

async function harvestGleifCountrySeeds(
  plan: GlobalDiscoveryPlan,
  fetchFn: typeof fetch,
  extraExcludeTerms: string[] = [],
): Promise<{ seeds: GlobalBuyerSeed[]; coverage: GlobalDiscoveryCoverageItem }> {
  const checkedAt = new Date().toISOString();
  // GLEIF fulltext 对多词短语过于严格易返回 0；优先取最核心的单词行业主干（同时兼容两词组合），确保既有高精准又有高召回
  const rawTerms = plan.entitySearchTerms.flatMap((t) => {
    const clean = t.trim();
    const parts = clean
      .split(/\s+/)
      .filter(
        (w) =>
          w.length >= 4 && !/^(parts|tier|contractor|operator|installer|utility|assembly|manufacturer|system|systems|company)$/i.test(w),
      );
    return parts.length ? [parts[0]!] : [clean];
  });
  const terms = uniqueClean(rawTerms, 2);
  if (!terms.length || plan.countryCode.length !== 2) {
    return {
      seeds: [],
      coverage: {
        sourceKey: 'gleif_country_entities',
        sourceName: `GLEIF 全球法人库（${plan.countryNameZh}）`,
        tier: 'T1_OFFICIAL',
        status: 'SKIPPED',
        hitCount: 0,
        detail: '缺少行业实体检索词或有效国别码',
        checkedAt,
      },
    };
  }

  const byLei = new Map<string, GlobalBuyerSeed>();
  let anyOk = false;

  await Promise.all(
    terms.map(async (term) => {
      try {
        const url = `https://api.gleif.org/api/v1/lei-records?filter[entity.legalAddress.country]=${encodeURIComponent(plan.countryCode)}&filter[fulltext]=${encodeURIComponent(term)}&filter[entity.status]=ACTIVE&page[size]=10`;
        const res = await fetchFn(url, {
          headers: { accept: 'application/vnd.api+json, application/json', 'user-agent': 'FireflyTradeAgent/1.0' },
          signal: AbortSignal.timeout(8500),
        });
        if (!res.ok) return;
        anyOk = true;
        const json = (await res.json()) as {
          data?: Array<{
            id?: string;
            attributes?: {
              lei?: string;
              entity?: {
                legalName?: { name?: string };
                status?: string;
                registeredAs?: string;
                legalAddress?: { city?: string; country?: string };
              };
            };
          }>;
        };
        for (const row of json.data ?? []) {
          const lei = row.attributes?.lei || row.id || '';
          const legalName = row.attributes?.entity?.legalName?.name?.trim() || '';
          const country = (row.attributes?.entity?.legalAddress?.country ?? plan.countryCode).toUpperCase();
          if (!lei || !legalName || country !== plan.countryCode) continue;
          if (blockedByGuardrails(legalName, term, plan, extraExcludeTerms) || byLei.has(lei)) continue;
          if (!gleifNameRelevant(legalName, term)) continue;
          const city = row.attributes?.entity?.legalAddress?.city?.trim();
          const regId = row.attributes?.entity?.registeredAs?.trim();
          byLei.set(lei, {
            legalName,
            countryCode: plan.countryCode,
            lei,
            ...(regId ? { registrationId: regId } : {}),
            entityStatus: 'ACTIVE',
            ...(city ? { city } : {}),
            industryHint: term,
            sourceTier: 'T1_OFFICIAL',
            sourceName: 'GLEIF 全球法人识别库（LEI）',
            sourceUrl: `https://search.gleif.org/#/record/${encodeURIComponent(lei)}`,
            sourceExcerpt: `${legalName}（LEI ${lei}，状态 ACTIVE，注册地 ${city ? `${city}, ` : ''}${plan.countryCode}${regId ? `，注册号 ${regId}` : ''}，行业词：${term}）`,
          });
        }
      } catch {
        /* 容忍单次超时 */
      }
    }),
  );

  const seeds = [...byLei.values()].slice(0, 8);
  return {
    seeds,
    coverage: {
      sourceKey: 'gleif_country_entities',
      sourceName: `GLEIF 全球法人库（${plan.countryNameZh}）`,
      tier: 'T1_OFFICIAL',
      status: seeds.length ? 'HIT' : anyOk ? 'EMPTY' : 'ERROR',
      hitCount: seeds.length,
      detail: seeds.length
        ? `按「${terms.join(' / ')}」筛出 ${seeds.length} 家 ${plan.countryNameZh} 存续法人实体（均含 LEI 编码）`
        : anyOk
          ? `未在 ${plan.countryNameZh} LEI 库命中匹配关键词「${terms.join(' / ')}」的活跃企业`
          : 'GLEIF 接口暂不可达',
      checkedAt,
    },
  };
}

async function harvestWikidataCountrySeeds(
  plan: GlobalDiscoveryPlan,
  fetchFn: typeof fetch,
  extraExcludeTerms: string[] = [],
): Promise<{ seeds: GlobalBuyerSeed[]; coverage: GlobalDiscoveryCoverageItem }> {
  const checkedAt = new Date().toISOString();
  const rawWikiTerm = plan.entitySearchTerms.find((t) => t.split(/\s+/).length <= 2) ?? plan.entitySearchTerms[0];
  const term =
    rawWikiTerm
      ?.split(/\s+/)
      .find((w) => w.length >= 4 && !/^(parts|tier|contractor|operator|installer|assembly|manufacturer)$/i.test(w)) ?? rawWikiTerm;
  if (!term) {
    return {
      seeds: [],
      coverage: {
        sourceKey: 'wikidata_country_entities',
        sourceName: `Wikidata 全球企业图谱（${plan.countryNameZh}）`,
        tier: 'T1_OFFICIAL',
        status: 'SKIPPED',
        hitCount: 0,
        detail: '缺少行业检索词',
        checkedAt,
      },
    };
  }
  try {
    const q = `${plan.countryNameEn} ${term} company`;
    const searchUrl = `https://www.wikidata.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=8&format=json`;
    const res = await fetchFn(searchUrl, {
      headers: { 'user-agent': 'FireflyTradeAgent/1.0 (https://firefly.local)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return {
        seeds: [],
        coverage: {
          sourceKey: 'wikidata_country_entities',
          sourceName: `Wikidata 全球企业图谱（${plan.countryNameZh}）`,
          tier: 'T1_OFFICIAL',
          status: 'ERROR',
          hitCount: 0,
          detail: `HTTP ${res.status}`,
          checkedAt,
        },
      };
    }
    const sJson = (await res.json()) as { query?: { search?: Array<{ title?: string }> } };
    const qids = (sJson.query?.search ?? [])
      .map((s) => s.title ?? '')
      .filter((id) => /^Q\d+$/.test(id))
      .slice(0, 6);
    if (!qids.length) {
      return {
        seeds: [],
        coverage: {
          sourceKey: 'wikidata_country_entities',
          sourceName: `Wikidata 全球企业图谱（${plan.countryNameZh}）`,
          tier: 'T1_OFFICIAL',
          status: 'EMPTY',
          hitCount: 0,
          detail: '未检索到匹配企业词条',
          checkedAt,
        },
      };
    }

    const detailRes = await fetchFn(
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qids.join('|'))}&props=labels|descriptions|claims&languages=en|zh&format=json`,
      {
        headers: { 'user-agent': 'FireflyTradeAgent/1.0 (https://firefly.local)' },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!detailRes.ok) {
      return {
        seeds: [],
        coverage: {
          sourceKey: 'wikidata_country_entities',
          sourceName: `Wikidata 全球企业图谱（${plan.countryNameZh}）`,
          tier: 'T1_OFFICIAL',
          status: 'ERROR',
          hitCount: 0,
          detail: `详情 HTTP ${detailRes.status}`,
          checkedAt,
        },
      };
    }
    const dJson = (await detailRes.json()) as {
      entities?: Record<
        string,
        {
          id: string;
          labels?: Record<string, { value: string }>;
          descriptions?: Record<string, { value: string }>;
          claims?: Record<string, Array<{ mainsnak?: { datavalue?: { value?: unknown } } }>>;
        }
      >;
    };

    const seeds: GlobalBuyerSeed[] = [];
    for (const ent of Object.values(dJson.entities ?? {})) {
      const name = ent.labels?.['en']?.value?.trim() || ent.labels?.['zh']?.value?.trim() || '';
      const desc = `${ent.descriptions?.['en']?.value ?? ''} ${ent.descriptions?.['zh']?.value ?? ''}`.trim();
      const siteRaw = ent.claims?.['P856']?.[0]?.mainsnak?.datavalue?.value;
      const domain = typeof siteRaw === 'string' ? cleanDomainHost(siteRaw) : null;
      const leiRaw = ent.claims?.['P1278']?.[0]?.mainsnak?.datavalue?.value;
      const empRaw = (ent.claims?.['P1128']?.[0]?.mainsnak?.datavalue?.value as Record<string, unknown> | undefined)?.['amount'];
      if (!name || !domain) continue;
      if (
        !/company|corporation|enterprise|utility|manufacturer|group|contractor|retail|distributor|provider|energy|medical|software|firm|business|automaker|semiconductor|公司|企业|集团/i.test(
          desc,
        )
      ) {
        continue;
      }
      // 防止 "New Mexico" 撞上 Mexico 或其他跨国公司误命中
      if (plan.countryCode === 'MX' && /new mexico|united states/i.test(desc)) continue;
      if (blockedByGuardrails(name, desc, plan, extraExcludeTerms)) continue;
      seeds.push({
        legalName: name,
        countryCode: plan.countryCode,
        domain,
        ...(typeof leiRaw === 'string' && leiRaw.trim() ? { lei: leiRaw.trim() } : {}),
        entityStatus: 'ACTIVE',
        ...(desc ? { industryHint: desc.slice(0, 100) } : {}),
        ...(typeof empRaw === 'string' ? { employeeCount: `${Number(empRaw.replace(/^\+/, '')).toLocaleString('en-US')} 人` } : {}),
        sourceTier: 'T1_OFFICIAL',
        sourceName: 'Wikidata 全球企业图谱',
        sourceUrl: `https://www.wikidata.org/wiki/${ent.id}`,
        sourceExcerpt: `${name}（官网 ${domain}${desc ? `，简介：${desc.slice(0, 100)}` : ''}）`,
      });
    }

    return {
      seeds: seeds.slice(0, 6),
      coverage: {
        sourceKey: 'wikidata_country_entities',
        sourceName: `Wikidata 全球企业图谱（${plan.countryNameZh}）`,
        tier: 'T1_OFFICIAL',
        status: seeds.length ? 'HIT' : 'EMPTY',
        hitCount: seeds.length,
        detail: seeds.length ? `命中 ${seeds.length} 家含官方认证域名的行业企业` : '未命中带官网域名的匹配企业',
        checkedAt,
      },
    };
  } catch (err) {
    return {
      seeds: [],
      coverage: {
        sourceKey: 'wikidata_country_entities',
        sourceName: `Wikidata 全球企业图谱（${plan.countryNameZh}）`,
        tier: 'T1_OFFICIAL',
        status: 'ERROR',
        hitCount: 0,
        detail: err instanceof Error ? err.message.slice(0, 60) : '查询超时',
        checkedAt,
      },
    };
  }
}

async function harvestSecIndustrySeeds(
  plan: GlobalDiscoveryPlan,
  fetchFn: typeof fetch,
  extraExcludeTerms: string[] = [],
): Promise<{ seeds: GlobalBuyerSeed[]; coverage: GlobalDiscoveryCoverageItem }> {
  const checkedAt = new Date().toISOString();
  if (!['US', 'CA'].includes(plan.countryCode)) {
    return {
      seeds: [],
      coverage: {
        sourceKey: 'sec_edgar_industry',
        sourceName: '美国 SEC EDGAR 全行业上市买方库',
        tier: 'T1_OFFICIAL',
        status: 'SKIPPED',
        hitCount: 0,
        detail: '仅面向北美/美股目标市场启用',
        checkedAt,
      },
    };
  }
  const term = plan.entitySearchTerms.slice(0, 2).join(' ');
  try {
    const url = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(term)}&forms=10-K&from=0&size=8`;
    const res = await fetchFn(url, {
      headers: { 'user-agent': 'FireflyTradeAgent/1.0 (compliance@firefly.local)', accept: 'application/json' },
      signal: AbortSignal.timeout(8500),
    });
    if (!res.ok) {
      return {
        seeds: [],
        coverage: {
          sourceKey: 'sec_edgar_industry',
          sourceName: '美国 SEC EDGAR 全行业上市买方库',
          tier: 'T1_OFFICIAL',
          status: 'ERROR',
          hitCount: 0,
          detail: `HTTP ${res.status}`,
          checkedAt,
        },
      };
    }
    const json = (await res.json()) as {
      hits?: {
        hits?: Array<{
          _source?: { ciks?: string[]; display_names?: string[]; file_date?: string };
        }>;
      };
    };
    const seen = new Set<string>();
    const seeds: GlobalBuyerSeed[] = [];
    for (const h of json.hits?.hits ?? []) {
      const cikRaw = h._source?.ciks?.[0];
      const disp = h._source?.display_names?.[0]?.replace(/\s*\(CIK.*$/i, '').trim();
      if (!cikRaw || !disp) continue;
      const cik = cikRaw.replace(/\D/g, '').padStart(10, '0');
      if (seen.has(cik) || blockedByGuardrails(disp, term, plan, extraExcludeTerms)) continue;
      seen.add(cik);
      seeds.push({
        legalName: disp,
        countryCode: plan.countryCode,
        registrationId: `CIK ${cik}`,
        entityStatus: 'ACTIVE',
        industryHint: term,
        sourceTier: 'T1_OFFICIAL',
        sourceName: '美国 SEC EDGAR 10-K 年报库',
        sourceUrl: `https://www.sec.gov/edgar/browse/?CIK=${cik}`,
        sourceExcerpt: `${disp}（SEC CIK ${cik}，近期 10-K 年报涉及「${term}」，备案日 ${h._source?.file_date ?? ''}）`,
        ...(h._source?.file_date ? { publishedAt: h._source.file_date } : {}),
      });
      if (seeds.length >= 6) break;
    }
    return {
      seeds,
      coverage: {
        sourceKey: 'sec_edgar_industry',
        sourceName: '美国 SEC EDGAR 全行业上市买方库',
        tier: 'T1_OFFICIAL',
        status: seeds.length ? 'HIT' : 'EMPTY',
        hitCount: seeds.length,
        detail: seeds.length ? `从 10-K 披露中筛出 ${seeds.length} 家相关行业上市买方` : '暂未命中相关年报实体',
        checkedAt,
      },
    };
  } catch (err) {
    return {
      seeds: [],
      coverage: {
        sourceKey: 'sec_edgar_industry',
        sourceName: '美国 SEC EDGAR 全行业上市买方库',
        tier: 'T1_OFFICIAL',
        status: 'ERROR',
        hitCount: 0,
        detail: err instanceof Error ? err.message.slice(0, 60) : '查询超时',
        checkedAt,
      },
    };
  }
}

async function harvestCountryIndustryNews(
  plan: GlobalDiscoveryPlan,
  fetchFn: typeof fetch,
  extraExcludeTerms: string[] = [],
): Promise<{
  newsSignals: GlobalSeedHarvestResult['newsSignals'];
  coverage: GlobalDiscoveryCoverageItem;
}> {
  const checkedAt = new Date().toISOString();
  const focusVerb =
    plan.offeringMode === 'ENGINEERING_PROJECT'
      ? '(tender OR contract OR EPC OR substation OR grid)'
      : plan.offeringMode === 'CONSUMER_GOODS'
        ? '(distributor OR importer OR launch OR partnership)'
        : plan.offeringMode === 'CUSTOM_OEM'
          ? '(factory OR plant OR OEM OR investment OR expansion)'
          : plan.offeringMode === 'SOFTWARE_SERVICE'
            ? '(manufacturing OR semiconductor OR factory OR inspection)'
            : '(distributor OR procurement OR contract OR hospital OR expansion)';
  // 控制查询长度（不超过 4 个主题词 + 国家 + 近 1 年），避免过长短语导致 Google News 返回 0 或翻出 2017 年旧报告
  const shortTopic = (plan.specificProductTerms[0] ?? plan.entitySearchTerms[0] ?? plan.productName).split(/\s+/).slice(0, 3).join(' ');
  try {
    const q = `${plan.countryNameEn} ${shortTopic} ${focusVerb} when:1y`;
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=${encodeURIComponent(plan.countryCode)}&ceid=US:en`;
    const res = await fetchFn(rssUrl, {
      headers: { 'user-agent': 'FireflyTradeAgent/1.0', accept: 'application/rss+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return {
        newsSignals: [],
        coverage: {
          sourceKey: 'industry_news_signals',
          sourceName: `${plan.countryNameZh} 行业采购与扩产动态`,
          tier: 'T4_WEB_SIGNAL',
          status: 'ERROR',
          hitCount: 0,
          detail: `HTTP ${res.status}`,
          checkedAt,
        },
      };
    }
    const xml = await res.text();
    const newsSignals: GlobalSeedHarvestResult['newsSignals'] = [];
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
      const block = m[1] ?? '';
      const title = decodeXml(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '')
        .replace(/\s+-\s+[^-]+$/, '')
        .trim();
      const url = decodeXml(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '');
      const publisher = decodeXml(block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] ?? '') || '行业媒体';
      const pubMs = Date.parse(decodeXml(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? ''));
      const publishedAt = Number.isFinite(pubMs) ? new Date(pubMs).toISOString().slice(0, 10) : undefined;
      if (!title || !/^https?:\/\//i.test(url)) continue;
      if (NEWS_SPAM_RE.test(`${title} ${publisher}`)) continue;
      if (blockedByGuardrails(title, publisher, plan, extraExcludeTerms)) continue;
      newsSignals.push({ title: title.slice(0, 160), publisher: publisher.slice(0, 60), ...(publishedAt ? { publishedAt } : {}), url });
      if (newsSignals.length >= 6) break;
    }
    return {
      newsSignals,
      coverage: {
        sourceKey: 'industry_news_signals',
        sourceName: `${plan.countryNameZh} 行业采购与扩产动态`,
        tier: 'T4_WEB_SIGNAL',
        status: newsSignals.length ? 'HIT' : 'EMPTY',
        hitCount: newsSignals.length,
        detail: newsSignals.length ? `捕获 ${newsSignals.length} 条 ${plan.countryNameZh} 实时买方采购/扩产新闻` : '近期暂无匹配新闻动态',
        checkedAt,
      },
    };
  } catch (err) {
    return {
      newsSignals: [],
      coverage: {
        sourceKey: 'industry_news_signals',
        sourceName: `${plan.countryNameZh} 行业采购与扩产动态`,
        tier: 'T4_WEB_SIGNAL',
        status: 'ERROR',
        hitCount: 0,
        detail: err instanceof Error ? err.message.slice(0, 60) : '查询超时',
        checkedAt,
      },
    };
  }
}

/** 面向全球任意国家 × 任意行业并行拉取 DeepSeek 全网精准买方 + T1/T4 权威买方种子与实时项目动态。 */
export async function harvestGlobalBuyerSeeds(
  input: GlobalDiscoveryPlanInput,
  opts?: { fetchFn?: typeof fetch; deepseekWebTools?: DeepSeekWebTools },
): Promise<GlobalSeedHarvestResult> {
  let plan = buildGlobalDiscoveryPlan(input);
  const fetchFn = opts?.fetchFn ?? fetch;
  const dsTools = opts?.deepseekWebTools;

  // 第 1 步（可选）：若配置了 DeepSeek Flash，先花 ~1s 做跨行业精准语义拆词，彻底消除大类泛词与抢词跑偏
  let queryPack: DeepSeekWebQueryPack | null = null;
  if (dsTools?.planQueryPack) {
    queryPack = await dsTools
      .planQueryPack({
        productName: plan.productName,
        industryLabel: plan.industryLabel,
        offeringMode: plan.offeringMode,
        countryCode: plan.countryCode,
        countryNameEn: plan.countryNameEn,
        countryNameZh: plan.countryNameZh,
        languageName: plan.languageName,
        localKeywords: input.localKeywords ?? [],
        negativeKeywords: plan.negativeKeywords,
      })
      .catch(() => null);
  }

  const extraExcludeTerms = queryPack?.excludeTerms ?? [];
  if (queryPack) {
    plan = {
      ...plan,
      ...(queryPack.downstreamBuyerEntityTerms.length
        ? { entitySearchTerms: uniqueClean([...queryPack.downstreamBuyerEntityTerms, ...plan.entitySearchTerms], 5) }
        : {}),
      ...(queryPack.specificProductTerms.length
        ? { specificProductTerms: uniqueClean([...queryPack.specificProductTerms, ...plan.specificProductTerms], 5) }
        : {}),
      ...(queryPack.webSearchQueries.length
        ? { localizedQueries: uniqueClean([...queryPack.webSearchQueries, ...plan.localizedQueries], 6) }
        : {}),
      ...(queryPack.newsQuery ? { newsQuery: queryPack.newsQuery } : {}),
      recommendedChannels: [
        {
          key: 'deepseek_web_buyers',
          label: `DeepSeek 官方全网精准寻客（${plan.countryNameZh} · ${plan.languageName}）`,
          tier: 'T2_FIRST_PARTY',
          rationale: '按具体细分产品当地词直查目标国对口分销商、整机厂与项目买方官网，直接返回可核验官网域名与高分摘要',
        },
        ...plan.recommendedChannels,
      ],
    };
  } else if (dsTools) {
    plan = {
      ...plan,
      recommendedChannels: [
        {
          key: 'deepseek_web_buyers',
          label: `DeepSeek 官方全网精准寻客（${plan.countryNameZh} · ${plan.languageName}）`,
          tier: 'T2_FIRST_PARTY',
          rationale: '按具体细分产品当地词直查目标国对口买方官网，直接返回可核验官网域名与高分摘要',
        },
        ...plan.recommendedChannels,
      ],
    };
  }

  // 采集器级故障隔离：DeepSeek 检索通道故障降级为 ERROR 覆盖度如实呈现，
  // 不拖垮 GLEIF/Wikidata/SEC/新闻四个免费权威通道（类型联合中预留的 ERROR 状态正式接线）。
  const dsWebHarvest = dsTools
    ? harvestDeepSeekWebBuyerSeeds(plan, dsTools, queryPack?.webSearchQueries ?? [], extraExcludeTerms).catch((err) => ({
        seeds: [],
        coverage: {
          sourceKey: 'deepseek_web_buyers',
          sourceName: `DeepSeek 官方全网精准寻客（${plan.countryNameZh}）`,
          tier: 'T2_FIRST_PARTY' as const,
          status: 'ERROR' as const,
          hitCount: 0,
          detail: `检索通道故障：${err instanceof Error ? err.message : String(err)}`.slice(0, 240),
          checkedAt: new Date().toISOString(),
        },
      }))
    : Promise.resolve(null);

  const [dsWeb, gleif, wiki, sec, news] = await Promise.all([
    dsWebHarvest,
    harvestGleifCountrySeeds(plan, fetchFn, extraExcludeTerms),
    harvestWikidataCountrySeeds(plan, fetchFn, extraExcludeTerms),
    harvestSecIndustrySeeds(plan, fetchFn, extraExcludeTerms),
    harvestCountryIndustryNews(plan, fetchFn, extraExcludeTerms),
  ]);

  // 跨源去重合并种子：优先展示带真实官网的细分精准买方（DeepSeek 全网直查 + Wikidata），同时吸收 GLEIF LEI 与 SEC 编码！
  const merged = new Map<string, GlobalBuyerSeed>();
  const ordered = [...(dsWeb?.seeds ?? []), ...wiki.seeds, ...gleif.seeds, ...sec.seeds];
  for (const seed of ordered) {
    const existing = [...merged.values()].find(
      (s) => isStrongNameMatch(s.legalName, seed.legalName) || (Boolean(s.domain) && Boolean(seed.domain) && s.domain === seed.domain),
    );
    if (existing) {
      if (!existing.lei && seed.lei) {
        existing.lei = seed.lei;
        existing.sourceTier = 'T1_OFFICIAL';
      }
      if (!existing.domain && seed.domain) existing.domain = seed.domain;
      if (!existing.registrationId && seed.registrationId) existing.registrationId = seed.registrationId;
      if (!existing.city && seed.city) existing.city = seed.city;
    } else {
      merged.set(`${seed.domain ?? ''}|${seed.legalName.toLowerCase()}`, { ...seed });
    }
  }
  const seeds = [...merged.values()].slice(0, 14);

  const publicEvidence: GlobalSeedHarvestResult['publicEvidence'] = [
    ...seeds.slice(0, 10).map((s) => ({
      type: 'ENTITY_IDENTITY' as const,
      countryCode: s.countryCode,
      title: `${s.legalName} · ${s.sourceName}`,
      url: s.sourceUrl,
      excerpt: s.sourceExcerpt,
      ...(s.publishedAt ? { publishedAt: s.publishedAt } : {}),
    })),
    ...news.newsSignals.slice(0, 5).map((n) => ({
      type: 'PURCHASE_SIGNAL' as const,
      countryCode: plan.countryCode,
      title: `${n.title}（${n.publisher}）`,
      url: n.url,
      excerpt: `${n.publishedAt ? `[${n.publishedAt}] ` : ''}${n.title} — ${n.publisher}`,
      ...(n.publishedAt ? { publishedAt: n.publishedAt } : {}),
    })),
  ];

  return {
    plan,
    seeds,
    newsSignals: news.newsSignals,
    publicEvidence,
    coverage: [...(dsWeb ? [dsWeb.coverage] : []), gleif.coverage, wiki.coverage, sec.coverage, news.coverage],
  };
}

/* ---------- 发现即验真：候选买家批量轻量 T1/T2 权威核验与优先级重排 ---------- */

const defaultDns: Pick<BuyerDnsResolver, 'resolveMx'> = {
  resolveMx: (host) => resolveMx(host),
};

async function probeHttpsWithWwwFallback(domain: string, fetchFn: typeof fetch): Promise<{ alive: boolean; resolvedUrl?: string }> {
  const candidates = [`https://${domain}`, `https://www.${domain}`];
  for (const url of candidates) {
    try {
      const r = await fetchFn(url, {
        method: 'HEAD',
        redirect: 'follow',
        headers: { 'user-agent': 'FireflyTradeAgent/1.0' },
        signal: AbortSignal.timeout(4500),
      });
      if (r.status < 500) return { alive: true, resolvedUrl: r.url || url };
    } catch {
      try {
        const r2 = await fetchFn(url, {
          method: 'GET',
          redirect: 'follow',
          headers: { 'user-agent': 'FireflyTradeAgent/1.0' },
          signal: AbortSignal.timeout(4500),
        });
        await r2.body?.cancel().catch(() => undefined);
        if (r2.status < 500) return { alive: true, resolvedUrl: r2.url || url };
      } catch {
        /* 尝试下一个候选（含 www.） */
      }
    }
  }
  return { alive: false };
}

function mailProviderOf(mxHosts: string[]): string | undefined {
  const joined = mxHosts.join(' ').toLowerCase();
  if (!joined) return undefined;
  if (/outlook\.com|protection\.outlook/.test(joined)) return 'Microsoft 365';
  if (/google\.com|googlemail\.com/.test(joined)) return 'Google Workspace';
  if (/zoho\.com/.test(joined)) return 'Zoho Mail';
  if (/pphosted\.com|proofpoint/.test(joined)) return 'Proofpoint';
  if (/mimecast\.com/.test(joined)) return 'Mimecast';
  return mxHosts[0];
}

/** 对 buyer_discovery 候选买家批量附加权威核验（匹配已拉取 T1 种子 + 实时 DNS MX / www. 兼容 HTTPS 存活），并按权威度重排。 */
export async function verifyDiscoveryLeadsWithAuthority<
  T extends { legalName: string; countryCode: string; domain?: string | null; profile?: Record<string, unknown> },
>(
  leads: T[],
  seeds: GlobalBuyerSeed[],
  opts?: { fetchFn?: typeof fetch; dnsResolver?: Pick<BuyerDnsResolver, 'resolveMx'>; skipNetworkProbe?: boolean },
): Promise<Array<T & { profile: Record<string, unknown> }>> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const dns = opts?.dnsResolver ?? defaultDns;
  const verifiedAt = new Date().toISOString();

  const verified = await Promise.all(
    leads.map(async (lead) => {
      const matchedSeed = seeds.find((s) => s.countryCode === lead.countryCode && isStrongNameMatch(lead.legalName, s.legalName));
      const effectiveDomain = cleanDomainHost(lead.domain) ?? cleanDomainHost(matchedSeed?.domain);
      let mxVerified: boolean | null = null;
      let mailProvider: string | undefined;
      let httpAlive: boolean | null = null;
      let resolvedUrl: string | undefined;
      const riskFlags: string[] = [];

      if (effectiveDomain && !opts?.skipNetworkProbe) {
        const [mxRows, httpRes] = await Promise.all([
          dns.resolveMx(effectiveDomain).catch(() => []),
          probeHttpsWithWwwFallback(effectiveDomain, fetchFn),
        ]);
        const hosts = mxRows
          .slice()
          .sort((a, b) => a.priority - b.priority)
          .map((m) => m.exchange.replace(/\.$/, '').toLowerCase())
          .filter(Boolean);
        mxVerified = hosts.length > 0;
        mailProvider = mailProviderOf(hosts);
        httpAlive = httpRes.alive;
        resolvedUrl = httpRes.resolvedUrl;
        if (!mxVerified) riskFlags.push('域名暂无有效 MX 邮件记录');
        if (!httpAlive) riskFlags.push('官网暂不可访问');
      }

      const entityStatus: LeadAuthorityVerification['entityStatus'] = matchedSeed?.entityStatus ?? 'UNKNOWN';
      if (entityStatus === 'INACTIVE') riskFlags.unshift('官方注册库显示主体异常/注销');

      let score = 0;
      if (matchedSeed?.lei || matchedSeed?.registrationId) score += 45;
      else if (matchedSeed) score += 30;
      if (mxVerified) score += 30;
      if (httpAlive) score += 25;
      if (entityStatus === 'INACTIVE') score = Math.min(score, 15);

      const highestTier: LeadAuthorityVerification['highestTier'] =
        matchedSeed?.sourceTier === 'T1_OFFICIAL'
          ? 'T1_OFFICIAL'
          : mxVerified || httpAlive
            ? 'T2_FIRST_PARTY'
            : (matchedSeed?.sourceTier ?? 'UNVERIFIED');

      const verification: LeadAuthorityVerification = {
        authorityScore: Math.min(100, score),
        highestTier,
        ...(matchedSeed?.lei ? { lei: matchedSeed.lei } : {}),
        ...(matchedSeed?.registrationId ? { registrationId: matchedSeed.registrationId } : {}),
        entityStatus,
        mxVerified,
        ...(mailProvider ? { mailProvider } : {}),
        httpAlive,
        ...(resolvedUrl ? { resolvedUrl } : {}),
        sourceUrls: matchedSeed ? [matchedSeed.sourceUrl] : [],
        riskFlags,
        verifiedAt,
      };

      return {
        ...lead,
        ...(effectiveDomain && !lead.domain ? { domain: effectiveDomain } : {}),
        profile: {
          ...(lead.profile ?? {}),
          authorityVerification: verification,
        },
      };
    }),
  );

  // 将 T1 权威存续 + MX/官网活跃的候选排在前列，已注销或无风险过滤的靠后
  return verified.sort((a, b) => {
    const va = a.profile['authorityVerification'] as LeadAuthorityVerification;
    const vb = b.profile['authorityVerification'] as LeadAuthorityVerification;
    const inactiveDiff = Number(va.entityStatus === 'INACTIVE') - Number(vb.entityStatus === 'INACTIVE');
    if (inactiveDiff !== 0) return inactiveDiff;
    return vb.authorityScore - va.authorityScore;
  });
}
