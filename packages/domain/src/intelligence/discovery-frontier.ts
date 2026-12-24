/**
 * 全球三维非重复勘探图谱（Exploration Frontier）+ 搜索前负向排重 + 雪球裂变 + 宽网/深挖解耦引擎：
 *
 * 彻底解决「重复跑工作流总是搜出相同前 5 家老面孔」的行业痛点：
 * 1. 将每个「目标产品 × 目标国」拆解为正交切片矩阵（地域工业带 × 买方层级 × 细分场景 × 展会/协会整页收割 × GLEIF 分页游标）；
 * 2. 每次探索前自动将所有已收录客户/已发现候选/已排除域名拼入 DeepSeek Search `-site:` 负向排重，逼迫搜索引擎吐出新面孔；
 * 3. 支持 3 路精准雪球裂变（同品牌代理网点 / 大业主中标分包商 / 优质客户同类项）与协会/展会名录整页 Markdown 批量解析；
 * 4. 宽网建池仅花数秒且极低成本，支持对池中任意高潜客户按需执行 Stage-2 深度验真（官网采购邮箱/门户 + T1 LEI + MX/HTTPS）。
 */
import { createHash } from 'node:crypto';
import { resolveMx } from 'node:dns/promises';
import type {
  AiBuyerVerdict,
  AiDemandBlueprint,
  DiscoveryFrontierSlice,
  FrontierRoundLog,
  FrontierSliceDimension,
  MarketDiscoveryFrontier,
  ProductOfferingMode,
  ProspectDiscoveredContact,
  ProspectPoolItem,
} from '@firefly/shared';
import {
  minePublicPhones,
  cleanDomainHost,
  isStrongNameMatch,
  probeBuyerAuthoritativeSources,
  type BuyerDnsResolver,
  type BuyerWebsiteReader,
} from './buyer-authority.js';
import {
  compressPageForExtraction,
  validateExtractedContacts,
  type BuyerContactExtractor,
  dedupePhonesByEquivalence,
  isMaskedOrFormatDocEmail,
  mergeProspectContacts,
} from './contact-extraction.js';
import type { DeepSeekWebTools } from './deepseek-search.js';
import { buildGlobalDiscoveryPlan, type GlobalDiscoveryPlan, type GlobalDiscoveryPlanInput } from './global-buyer-discovery.js';

type IndustrialHub = { labelZh: string; queryToken: string };

const COUNTRY_INDUSTRIAL_HUBS: Record<string, IndustrialHub[]> = {
  DE: [
    { labelZh: '巴伐利亚·慕尼黑', queryToken: 'Bayern München' },
    { labelZh: '北威州·杜塞尔多夫/鲁尔', queryToken: 'NRW Düsseldorf Dortmund' },
    { labelZh: '巴符州·斯图加特/图特林根', queryToken: 'Baden-Württemberg Stuttgart' },
    { labelZh: '汉堡与北部港口区', queryToken: 'Hamburg Bremen' },
    { labelZh: '黑森·法兰克福与柏林', queryToken: 'Frankfurt Berlin' },
  ],
  US: [
    { labelZh: '德州·休斯顿/达拉斯', queryToken: 'Texas Houston Dallas' },
    { labelZh: '加州·硅谷/洛杉矶', queryToken: 'California San Jose Los Angeles' },
    { labelZh: '中西部·芝加哥/底特律', queryToken: 'Illinois Michigan Ohio' },
    { labelZh: '东北部·波士顿/纽约/新泽西', queryToken: 'Massachusetts New York New Jersey' },
    { labelZh: '东南部·亚特兰大/北卡', queryToken: 'Georgia North Carolina Florida' },
  ],
  JP: [
    { labelZh: '关东·东京/横滨', queryToken: '東京 横浜' },
    { labelZh: '关西·大阪/京都/神户', queryToken: '大阪 京都 兵庫' },
    { labelZh: '中部·名古屋/爱知/静冈', queryToken: '愛知 名古屋 静岡' },
    { labelZh: '九州·福冈与北海道', queryToken: '福岡 九州' },
  ],
  MX: [
    { labelZh: '新莱昂·蒙特雷工业带', queryToken: 'Monterrey Nuevo León' },
    { labelZh: '巴希奥·瓜纳华托/克雷塔罗', queryToken: 'Guanajuato Querétaro' },
    { labelZh: '哈利斯科·瓜达拉哈拉', queryToken: 'Guadalajara Jalisco' },
    { labelZh: '北部边境·奇瓦瓦/蒂华纳', queryToken: 'Chihuahua Tijuana Saltillo' },
  ],
  BR: [
    { labelZh: '圣保罗核心工业带', queryToken: 'São Paulo Campinas' },
    { labelZh: '米纳斯吉拉斯·贝洛奥里藏特', queryToken: 'Minas Gerais Belo Horizonte' },
    { labelZh: '南部·巴拉那/南里奥格兰德', queryToken: 'Paraná Curitiba Rio Grande do Sul' },
    { labelZh: '里约热内卢与东北部', queryToken: 'Rio de Janeiro Bahia' },
  ],
  MY: [
    { labelZh: '雪兰莪与吉隆坡巴生谷', queryToken: 'Selangor Kuala Lumpur Shah Alam' },
    { labelZh: '槟城与北马工业区', queryToken: 'Penang Perak Ipoh' },
    { labelZh: '柔佛与南马走廊', queryToken: 'Johor Bahru Melaka' },
    { labelZh: '东马·砂拉越与沙巴', queryToken: 'Sarawak Kuching Sabah' },
  ],
  SA: [
    { labelZh: '利雅得首都圈', queryToken: 'Riyadh' },
    { labelZh: '东部省·达曼/胡拜尔/朱拜勒', queryToken: 'Dammam Khobar Jubail' },
    { labelZh: '西部省·吉达与红海工业城', queryToken: 'Jeddah Yanbu' },
  ],
  ZA: [
    { labelZh: '豪登省·约翰内斯堡/比勒陀利亚', queryToken: 'Johannesburg Pretoria Gauteng' },
    { labelZh: '西开普·开普敦', queryToken: 'Cape Town Western Cape' },
    { labelZh: '夸祖鲁纳塔尔·德班', queryToken: 'Durban KwaZulu-Natal' },
  ],
  GB: [
    { labelZh: '伦敦与东南部', queryToken: 'London South East UK' },
    { labelZh: '米德兰兹制造带·伯明翰', queryToken: 'Birmingham Midlands UK' },
    { labelZh: '英格兰北部·曼彻斯特/利兹', queryToken: 'Manchester Leeds Yorkshire' },
    { labelZh: '苏格兰·格拉斯哥/爱丁堡', queryToken: 'Scotland Glasgow Edinburgh' },
  ],
  FR: [
    { labelZh: '法兰西岛·巴黎大区', queryToken: 'Paris Île-de-France' },
    { labelZh: '奥弗涅-罗讷-阿尔卑斯·里昂', queryToken: 'Lyon Auvergne-Rhône-Alpes' },
    { labelZh: '南部·马赛/图卢兹', queryToken: 'Marseille Toulouse' },
  ],
  ES: [
    { labelZh: '加泰罗尼亚·巴塞罗那', queryToken: 'Barcelona Cataluña' },
    { labelZh: '马德里大区', queryToken: 'Madrid' },
    { labelZh: '巴斯克与瓦伦西亚工业带', queryToken: 'Bilbao País Vasco Valencia' },
  ],
  IT: [
    { labelZh: '伦巴第·米兰工业带', queryToken: 'Milano Lombardia' },
    { labelZh: '艾米利亚-罗马涅·博洛尼亚', queryToken: 'Bologna Emilia-Romagna' },
    { labelZh: '威尼托与皮埃蒙特·都灵', queryToken: 'Torino Veneto Padova' },
  ],
  VN: [
    { labelZh: '北部·河内/海防工业带', queryToken: 'Hanoi Hai Phong Bac Ninh' },
    { labelZh: '南部·胡志明/平阳/同奈', queryToken: 'Ho Chi Minh Binh Duong Dong Nai' },
    { labelZh: '中部·岘港', queryToken: 'Da Nang' },
  ],
  ID: [
    { labelZh: '大雅加达·勿加泗/芝卡朗', queryToken: 'Jakarta Bekasi Cikarang' },
    { labelZh: '东爪哇·泗水', queryToken: 'Surabaya Jawa Timur' },
    { labelZh: '万隆与巴淡工业区', queryToken: 'Bandung Batam' },
  ],
  AE: [
    { labelZh: '迪拜与杰贝阿里自贸区', queryToken: 'Dubai Jebel Ali' },
    { labelZh: '阿布扎比与沙迦工业区', queryToken: 'Abu Dhabi Sharjah' },
  ],
  IN: [
    { labelZh: '马哈拉施特拉·孟买/浦那', queryToken: 'Mumbai Pune Maharashtra' },
    { labelZh: '古吉拉特·艾哈迈达巴德', queryToken: 'Gujarat Ahmedabad' },
    { labelZh: '泰米尔纳德·钦奈/班加罗尔', queryToken: 'Chennai Bengaluru' },
    { labelZh: '德里首都圈·古尔冈/诺伊达', queryToken: 'Delhi NCR Noida Gurugram' },
  ],
};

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

const NON_BUYER_HOSTS = [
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
  'volza.com',
  'indexbox.io',
  'signalhire.com',
  'sinchew.com.my',
  'newpages.com.my',
  'newpages.asia',
  'bursamalaysia.com',
  'mirainform.com',
  'topease.net',
  'ipqwery.com',
  // 企业工商聚合/黄页/招标转卖站/新闻媒体（适合名录页收割，不可直接当作买家实体）
  'northdata.',
  'companyhouse.',
  'wogibtswas.',
  'gelbeseiten.',
  'wer-zu-wem.',
  'wlw.',
  'implisense.',
  'unternehmensregister.',
  'businesslist.',
  'cybo.',
  'bangtrade.',
  'yellowpages.',
  'hotfrog.',
  'cylex.',
  'kompany.',
  'opencorporates.',
  'creditreform.',
  'firmenwissen.',
  'manta.com',
  'thomasnet.com',
  'tradekey.',
  'ec21.',
  'importgenius.',
  'panjiva.',
  'trademap.',
  'cotender.',
  'mydigitalkontraktor.',
  'tenderwizard.',
  'tendersinfo.',
  'biddetail.',
  'tendertiger.',
  'globaltenders.',
  'tender.selangor.',
  'bharian.com.my',
  'thestar.com.my',
  'nst.com.my',
  'theedgemalaysia.',
  'theedgemarkets.',
  'malaymail.',
  'bernama.',
  'handelsblatt.',
  'spiegel.de',
  'welt.de',
  'faz.net',
  'dasoertliche.',
  'dastelefonbuch.',
  '11880.',
  'firmen-',
  'chemie.de',
  'industrystock.',
  'wer-liefert-was.',
  'lieferanten.de',
  'branchenbuch.',
  'stadtbranchenbuch.',
  'branchen-info.',
  'kompass.',
];

const SHELL_NOISE_RE =
  /\b(?:etf|sicav|ucits|spv|securiti[sz]ation|spdr|index fund|mutual fund|hedge fund|portfolio|realty|reit|trust|asset management|private equity|capital partners|ventures|verwaltungs|beteiligungs|investimento|assessor|financing|mortgage|pension|wealth|advisory|series|l\.p\.|friends and family|car rental|tent rental|restroom|beef bowl|cannabis|marijuana|casino|window tint|window film|tinted film)\b|\(haftungsbeschr[aä]nkt\)|\bug\b/i;

function isBlockedHost(host: string, targetCountry: string): boolean {
  const lower = host.toLowerCase();
  if (NON_BUYER_HOSTS.some((bad) => lower === bad || lower.endsWith('.' + bad) || lower.includes(bad))) return true;
  if (targetCountry !== 'CN' && (lower.endsWith('.cn') || lower.endsWith('.com.cn'))) return true;
  // 排除高校/学术机构及非企业性质的政府招商/门户站点（真正国企/电力局均使用商业域名如 tnb.com.my / sesco.com.my / ktmb.com.my）
  if (/(?:^|\.)edu(?:\.[a-z]{2})?$|(?:\.ac\.[a-z]{2})$/.test(lower)) return true;
  if (/(?:^|\.)gov(?:\.[a-z]{2})?$|(?:\.gob\.[a-z]{2})$/.test(lower)) return true;
  return false;
}

function makeSliceId(dimension: FrontierSliceDimension, slug: string): string {
  const clean = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  const hash = createHash('sha1').update(`${dimension}:${slug}`).digest('hex').slice(0, 6);
  return `${dimension.toLowerCase()}:${clean || 's'}-${hash}`;
}

function makeProspectId(countryCode: string, domain: string | undefined, legalName: string): string {
  const key = domain
    ? `d:${domain.toLowerCase()}`
    : `n:${countryCode.toUpperCase()}:${legalName.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')}`;
  return `pr_${createHash('sha1').update(key).digest('hex').slice(0, 14)}`;
}

export function makeFrontierKey(countryCode: string, productName: string): string {
  const prodSlug = productName.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 80);
  return `${countryCode.trim().toUpperCase()}::${prodSlug}`;
}

function buildArchetypeSlices(plan: GlobalDiscoveryPlan, primaryTerm: string, tld: string | undefined): DiscoveryFrontierSlice[] {
  const siteHint = tld ? `site:${tld} ` : '';
  const ccEn = plan.countryNameEn;
  const distWord = plan.nativeBuyerVocabulary.distributors[0] ?? 'distributor';
  const mfgWord = plan.nativeBuyerVocabulary.manufacturers[0] ?? 'manufacturer';
  const portalWord = plan.nativeBuyerVocabulary.supplierPortals[0] ?? 'supplier portal';

  const defs: Array<{ label: string; sublabel: string; query: string }> =
    plan.offeringMode === 'ENGINEERING_PROJECT'
      ? [
          {
            label: '国家级/区域公用事业与业主',
            sublabel: '直接掌握招标、技术规范与合格供应商准入清单（AVL）',
            query: `${siteHint}${ccEn} ${primaryTerm} utility OR grid operator ${portalWord}`,
          },
          {
            label: '二线电力/基建 EPC 总包商',
            sublabel: '中标后急需快速比价采购的工程总包商（决策链更短）',
            query: `${siteHint}${ccEn} ${primaryTerm} EPC contractor OR engineering turnkey`,
          },
          {
            label: '本地机电分包与成套集成商',
            sublabel: '变电站、线路维护与配电盘柜集成商',
            query: `${siteHint}${ccEn} ${primaryTerm} substation OR electrical contractor stockist`,
          },
          {
            label: '本地工业电气批发商与备件代理',
            sublabel: '长期向业主与总包供货的区域专业库存代理商',
            query: `${siteHint}${ccEn} ${primaryTerm} ${distWord} OR electrical wholesaler`,
          },
        ]
      : plan.offeringMode === 'CUSTOM_OEM'
        ? [
            {
              label: 'Tier-1 一级总成与核心配套厂',
              sublabel: '直接承接主机厂订单、大量外发精密加工与压铸件',
              query: `${siteHint}${ccEn} ${primaryTerm} tier 1 ${mfgWord} OEM`,
            },
            {
              label: '本土品牌整机厂与组装工厂',
              sublabel: '需稳定外协零部件与定制结构件的下游整机厂',
              query: `${siteHint}${ccEn} ${plan.entitySearchTerms[0] ?? primaryTerm} assembly plant purchasing`,
            },
            {
              label: '工业零部件合约制造与外协采购商',
              sublabel: '寻找高性价比海外 CNC/模具/压铸二级供应商',
              query: `${ccEn} ${primaryTerm} contract manufacturing OR component sourcing`,
            },
            {
              label: '区域工业工程贸易商与本地仓代理',
              sublabel: '帮当地工厂做 VMI 备货的工业品进口分销商',
              query: `${siteHint}${ccEn} ${primaryTerm} ${distWord} industrial parts`,
            },
          ]
        : plan.offeringMode === 'CONSUMER_GOODS'
          ? [
              {
                label: '细分品类专业进口商与贸易商社',
                sublabel: '直接负责目的国清关、合规与全国分销的源头进口商',
                query: `${siteHint}${ccEn} ${primaryTerm} ${distWord} importer`,
              },
              {
                label: '本土 OEM/贴牌代工与配方加工厂',
                sublabel: '持续批量采购原料或半成品的食品/消费品加工企业',
                query: `${siteHint}${ccEn} ${primaryTerm} OEM ${mfgWord} private label`,
              },
              {
                label: '连锁渠道与餐饮/商超供应链采购商',
                sublabel: '面向连锁门店与餐饮渠道的 B2B 专供批发商',
                query: `${siteHint}${ccEn} ${primaryTerm} wholesale foodservice OR retail supply`,
              },
              {
                label: '独立品牌商与垂直专卖连锁',
                sublabel: '寻找差异化新品与优质海外工厂的自有品牌方',
                query: `${ccEn} ${primaryTerm} specialty brand OR wholesale supplier`,
              },
            ]
          : plan.offeringMode === 'SOFTWARE_SERVICE'
            ? [
                {
                  label: '下游垂直行业中大型制造/终端工厂',
                  sublabel: '直接有产线/业务痛点与预算的终端企业买方',
                  query: `${ccEn} ${plan.entitySearchTerms.slice(0, 2).join(' ')} ${primaryTerm} factory OR plant`,
                },
                {
                  label: '本地系统集成商（SI）与方案伙伴',
                  sublabel: '帮当地客户做整套软硬件集成、最容易快速转售落地',
                  query: `${siteHint}${ccEn} ${primaryTerm} system integrator OR solution partner`,
                },
                {
                  label: '上游配套设备商（OEM 联合方案）',
                  sublabel: '把您的软件嵌入其硬件设备一起销售的设备制造商',
                  query: `${ccEn} ${primaryTerm} equipment manufacturer OEM partner`,
                },
                {
                  label: '区域技术增值分销商（VAR）',
                  sublabel: '覆盖本国垂直行业的专业 B2B 软件/仪器增值代理',
                  query: `${siteHint}${ccEn} ${primaryTerm} authorized reseller OR ${distWord}`,
                },
              ]
            : [
                {
                  label: '国家级专业授权分销商（主渠道）',
                  sublabel: '已代理同类国际或中国品牌、具备完整售后与本地网络',
                  query: `${siteHint}${ccEn} ${primaryTerm} authorized ${distWord} OR Fachhändler`,
                },
                {
                  label: '区域专业设备经销商与服务商',
                  sublabel: '深耕省/州级市场、对高性价比替代品牌意愿更高的二线渠道',
                  query: `${siteHint}${ccEn} ${primaryTerm} ${distWord} service OR sales`,
                },
                {
                  label: '行业系统集成商与成套打包商',
                  sublabel: '承接项目整体交付并配套采购您设备的本地集成商',
                  query: `${siteHint}${ccEn} ${primaryTerm} system integrator OR turnkey`,
                },
                {
                  label: '大型终端机构与连锁集团直采',
                  sublabel: '具备自主采购团队与年度集采预算的终端企业/医院/工厂',
                  query: `${siteHint}${ccEn} ${primaryTerm} ${portalWord} OR procurement group`,
                },
              ];

  return defs.map((d, idx) => ({
    id: makeSliceId('ARCHETYPE', `${idx}:${d.label}`),
    dimension: 'ARCHETYPE',
    label: d.label,
    sublabel: d.sublabel,
    queryHint: d.query.replace(/\s+/g, ' ').trim().slice(0, 120),
    status: 'PENDING',
    newProspectsFound: 0,
    totalHits: 0,
  }));
}

function buildSlicesFromAiBlueprint(
  plan: GlobalDiscoveryPlan,
  blueprint: AiDemandBlueprint,
  tld: string | undefined,
): DiscoveryFrontierSlice[] {
  const siteHint = tld ? `site:${tld} ` : '';
  const cc = plan.countryCode;
  const slices: DiscoveryFrontierSlice[] = [];
  const seenQueries = new Set<string>();
  const addSlice = (slice: DiscoveryFrontierSlice) => {
    const qk = `${slice.dimension}:${slice.queryHint.toLowerCase()}`;
    if (seenQueries.has(qk)) return;
    seenQueries.add(qk);
    slices.push(slice);
  };

  // 1) AI 推导的下游需求买方角色切片（彻底摆脱预设行业模板）
  for (let i = 0; i < blueprint.buyerArchetypes.length; i++) {
    const arch = blueprint.buyerArchetypes[i]!;
    const primaryQ = arch.nativeSearchQueries[0] ?? `${plan.countryNameEn} ${arch.roleName}`;
    const qWithSite = primaryQ.includes('site:') || !siteHint ? primaryQ : `${siteHint}${primaryQ}`;
    addSlice({
      id: makeSliceId('ARCHETYPE', `ai:${i}:${arch.roleName}`),
      dimension: 'ARCHETYPE',
      label: arch.roleName.slice(0, 32),
      sublabel: `${arch.buyerTier}｜${arch.whyTheyBuy}`.slice(0, 120),
      queryHint: qWithSite.replace(/\s+/g, ' ').trim().slice(0, 120),
      status: 'PENDING',
      newProspectsFound: 0,
      totalHits: 0,
    });
    if (arch.nativeSearchQueries[1] && i < 2) {
      const q2 = arch.nativeSearchQueries[1];
      addSlice({
        id: makeSliceId('CHANNEL', `ai:${i}:alt:${arch.roleName}`),
        dimension: 'CHANNEL',
        label: `${arch.roleName.slice(0, 20)}·扩展检索`,
        sublabel: `切入抓手：${arch.outreachAngle}`.slice(0, 120),
        queryHint: q2.replace(/\s+/g, ' ').trim().slice(0, 120),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
      });
    }
  }

  // 2) AI 推导的细分应用场景切口
  for (const niche of blueprint.applicationNiches.slice(0, 3)) {
    addSlice({
      id: makeSliceId('APPLICATION', `ai:${niche.label}`),
      dimension: 'APPLICATION',
      label: `场景·${niche.label.slice(0, 24)}`,
      sublabel: niche.rationale.slice(0, 120),
      queryHint: niche.searchQuery.replace(/\s+/g, ' ').trim().slice(0, 120),
      status: 'PENDING',
      newProspectsFound: 0,
      totalHits: 0,
    });
  }

  // 3) 目的国地域/产业带正交切片（结合 AI 推导的买方查询主词，避开首都大词重复）
  const hubs = COUNTRY_INDUSTRIAL_HUBS[cc] ?? [
    { labelZh: `${plan.countryNameZh}核心经济带`, queryToken: `${plan.countryNameEn} major industrial` },
    { labelZh: `${plan.countryNameZh}港口与贸易枢纽`, queryToken: `${plan.countryNameEn} port commercial` },
    { labelZh: `${plan.countryNameZh}地方区域集群`, queryToken: `${plan.countryNameEn} regional` },
  ];
  const aiGeoAnchor = (blueprint.buyerArchetypes[0]?.nativeSearchQueries[0] ?? blueprint.gleifEntityTerms[0] ?? plan.productName)
    .replace(/\bsite:\S+/gi, '')
    .replace(/\b(?:OR|AND)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 4)
    .join(' ');
  for (const hub of hubs.slice(0, 3)) {
    addSlice({
      id: makeSliceId('GEOGRAPHY', `ai:${hub.queryToken}`),
      dimension: 'GEOGRAPHY',
      label: `地域·${hub.labelZh}`,
      sublabel: `结合 AI 需求画像定向挖掘 ${hub.labelZh} 活跃企业`,
      queryHint: `${siteHint}${aiGeoAnchor} ${hub.queryToken}`.replace(/\s+/g, ' ').trim().slice(0, 120),
      status: 'PENDING',
      newProspectsFound: 0,
      totalHits: 0,
    });
  }

  // 4) AI 推导的该行业垂直协会与展会名录整页收割切片
  for (const dir of blueprint.directoryQueries.slice(0, 2)) {
    addSlice({
      id: makeSliceId('DIRECTORY_HARVEST', `ai:${dir.label}`),
      dimension: 'DIRECTORY_HARVEST',
      label: dir.label.slice(0, 30),
      sublabel: '定位该细分行业在当地的协会会员/展商名录页，整页批量解析真实企业',
      queryHint: dir.searchQuery.replace(/\s+/g, ' ').trim().slice(0, 120),
      status: 'PENDING',
      newProspectsFound: 0,
      totalHits: 0,
    });
  }

  // 5) GLEIF 存续法人库分页切片（改用 AI 推导的下游买方实体词根）
  const gleifHint = (blueprint.gleifEntityTerms.length ? blueprint.gleifEntityTerms : plan.entitySearchTerms).slice(0, 2).join(' / ');
  addSlice({
    id: makeSliceId('REGISTRY_PAGE', `ai:gleif-page-1:${gleifHint}`),
    dimension: 'REGISTRY_PAGE',
    label: `GLEIF ${plan.countryNameZh}法人库 · 第 1 页`,
    sublabel: `按 AI 推导的下游行业词根（${gleifHint}）扫描存续 LEI 法人`,
    queryHint: gleifHint,
    status: 'PENDING',
    newProspectsFound: 0,
    totalHits: 0,
    pageCursor: 1,
  });

  return slices;
}

/** 将新生成的 AI 需求蓝图无缝应用到已有勘探图谱（保留已探索切片历史与排重名单，用 AI 精准切口替换待探索切片）。 */
export function applyAiBlueprintToFrontier(
  frontier: MarketDiscoveryFrontier,
  planInput: GlobalDiscoveryPlanInput,
  aiBlueprint: AiDemandBlueprint,
): MarketDiscoveryFrontier {
  const plan = buildGlobalDiscoveryPlan(planInput);
  const tld = COUNTRY_TLD[plan.countryCode];
  const aiSlices = buildSlicesFromAiBlueprint(plan, aiBlueprint, tld);
  const keptExplored = frontier.slices.filter((s) => s.status !== 'PENDING');
  const existingKeys = new Set(keptExplored.map((s) => s.queryHint.toLowerCase()));
  const mergedSlices = [...keptExplored, ...aiSlices.filter((s) => !existingKeys.has(s.queryHint.toLowerCase()))];
  return {
    ...frontier,
    aiBlueprint,
    slices: mergedSlices,
    updatedAt: new Date().toISOString(),
  };
}

/** 初始化一个「目标产品 × 目标国」的三维正交勘探图谱（优先由 AI 需求蓝图生成全行业精准切片，无 AI 时优雅降级）。 */
export function initializeDiscoveryFrontier(
  input: GlobalDiscoveryPlanInput,
  seedMeta?: { seenDomains?: string[]; seenNames?: string[]; aiBlueprint?: AiDemandBlueprint },
): MarketDiscoveryFrontier {
  const plan = buildGlobalDiscoveryPlan(input);
  const cc = plan.countryCode;
  const tld = COUNTRY_TLD[cc];
  const siteHint = tld ? `site:${tld} ` : '';
  const primaryTerm = plan.specificProductTerms[0] ?? input.localKeywords?.[0] ?? plan.productName;
  const localTerm = input.localKeywords?.[0] ?? primaryTerm;
  const distWord = plan.nativeBuyerVocabulary.distributors[0] ?? 'distributor';
  const mfgWord = plan.nativeBuyerVocabulary.manufacturers[0] ?? 'manufacturer';

  const slices: DiscoveryFrontierSlice[] = [];

  if (seedMeta?.aiBlueprint && seedMeta.aiBlueprint.buyerArchetypes.length >= 2) {
    slices.push(...buildSlicesFromAiBlueprint(plan, seedMeta.aiBlueprint, tld));
  } else {
    // 1) 买方层级角色切片（兜底模板：仅在无可用大模型时启用）
    slices.push(...buildArchetypeSlices(plan, localTerm, tld));

    // 2) 地域/工业带切片（避免全国大词永远只出首都前 5 家）
    const hubs = COUNTRY_INDUSTRIAL_HUBS[cc] ?? [
      { labelZh: `${plan.countryNameZh} 首都与核心经济区`, queryToken: `${plan.countryNameEn} capital` },
      { labelZh: `${plan.countryNameZh} 港口与物流贸易枢纽`, queryToken: `${plan.countryNameEn} port industrial` },
      { labelZh: `${plan.countryNameZh} 地方工业区与二线城市`, queryToken: `${plan.countryNameEn} regional` },
    ];
    const roleVerb =
      plan.offeringMode === 'CUSTOM_OEM' ? mfgWord : plan.offeringMode === 'ENGINEERING_PROJECT' ? 'EPC OR contractor' : distWord;
    for (const hub of hubs.slice(0, 4)) {
      slices.push({
        id: makeSliceId('GEOGRAPHY', hub.queryToken),
        dimension: 'GEOGRAPHY',
        label: `地域·${hub.labelZh}`,
        sublabel: `定向挖掘 ${hub.labelZh} 当地活跃企业，避开首都大词重复`,
        queryHint: `${siteHint}${localTerm} ${roleVerb} ${hub.queryToken}`.replace(/\s+/g, ' ').trim().slice(0, 120),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
      });
    }

    // 3) 细分应用场景切片（按客户实际使用场景切入）
    const appSeeds =
      (input.applications ?? []).filter((a) => a.trim().length >= 3).slice(0, 2).length > 0
        ? (input.applications ?? []).filter((a) => a.trim().length >= 3).slice(0, 2)
        : plan.offeringMode === 'ENGINEERING_PROJECT'
          ? ['grid expansion & new substation', 'maintenance & replacement parts']
          : plan.offeringMode === 'CONSUMER_GOODS'
            ? ['private label & retail chain', 'horeca & foodservice bulk']
            : ['commercial & industrial retrofit', 'OEM turnkey integration'];
    for (const app of appSeeds) {
      slices.push({
        id: makeSliceId('APPLICATION', app),
        dimension: 'APPLICATION',
        label: `场景·${app.slice(0, 26)}`,
        sublabel: `从具体应用切口寻找有真实业务场景的细分买家`,
        queryHint: `${plan.countryNameEn} ${primaryTerm} ${app} buyer OR ${roleVerb}`.replace(/\s+/g, ' ').trim().slice(0, 120),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
      });
    }

    // 4) 展会展商与行业协会名录整页收割切片（触发 /v1/tools/fetch 整页批量解析！）
    slices.push(
      {
        id: makeSliceId('DIRECTORY_HARVEST', 'association-members'),
        dimension: 'DIRECTORY_HARVEST',
        label: `${plan.countryNameZh}行业协会会员名录整页收割`,
        sublabel: '定位本国行业协会会员页，一次抓取解析整批认证会员企业',
        queryHint:
          `${siteHint}${plan.countryNameEn} ${plan.entitySearchTerms[0] ?? primaryTerm} association member list OR directory`.slice(0, 120),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
      },
      {
        id: makeSliceId('DIRECTORY_HARVEST', 'trade-fair-exhibitors'),
        dimension: 'DIRECTORY_HARVEST',
        label: '国际/本国行业展会展商与买家名录',
        sublabel: '抓取垂直展会参展商与代理商名录，高效批量发现活跃企业',
        queryHint: `${plan.countryNameEn} ${primaryTerm} exhibition exhibitor list 2025 OR 2026`.slice(0, 120),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
      },
    );

    // 5) 全球权威法人库分页游标切片（GLEIF LEI 按页翻阅，绝不重复同一页！）
    slices.push(
      {
        id: makeSliceId('REGISTRY_PAGE', 'gleif-page-1'),
        dimension: 'REGISTRY_PAGE',
        label: `GLEIF ${plan.countryNameZh}法人库 · 第 1 页`,
        sublabel: '按目标国 + 下游买方行业主干翻页扫描存续 LEI 法人实体',
        queryHint: plan.entitySearchTerms.slice(0, 2).join(' / '),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
        pageCursor: 1,
      },
      {
        id: makeSliceId('REGISTRY_PAGE', 'gleif-page-2'),
        dimension: 'REGISTRY_PAGE',
        label: `GLEIF ${plan.countryNameZh}法人库 · 第 2 页`,
        sublabel: '自动向后翻页，持续挖掘长尾存续中大型买方法人',
        queryHint: plan.entitySearchTerms.slice(0, 2).join(' / '),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
        pageCursor: 2,
      },
    );
  }

  const seenDomains = [...new Set((seedMeta?.seenDomains ?? []).map((d) => cleanDomainHost(d)).filter((x): x is string => Boolean(x)))];
  const seenNames = [...new Set((seedMeta?.seenNames ?? []).map((n) => n.trim()).filter(Boolean))];
  const now = new Date().toISOString();

  return {
    frontierKey: makeFrontierKey(cc, plan.productName),
    productName: plan.productName,
    offeringMode: plan.offeringMode,
    industryLabel: plan.industryLabel,
    countryCode: cc,
    countryNameZh: plan.countryNameZh,
    countryNameEn: plan.countryNameEn,
    languageName: plan.languageName,
    totalRounds: 0,
    totalUniqueProspects: 0,
    verifiedDomainCount: 0,
    enrichedCount: 0,
    promotedCount: 0,
    aiFilteredOutCount: 0,
    gleifPageCursor: 1,
    ...(seedMeta?.aiBlueprint ? { aiBlueprint: seedMeta.aiBlueprint } : {}),
    slices,
    seenDomains,
    seenNames,
    recentRounds: [],
    updatedAt: now,
  };
}

/** 搜索前硬排重：把已见域名自动拼成 -site:d1 -site:d2 放入检索词（严格控制在 128 字符内）。 */
export function buildNegativeExcludedQuery(
  baseQuery: string,
  seenDomains: string[],
  maxLen = 128,
): {
  query: string;
  excludedCount: number;
} {
  let q = baseQuery.replace(/\s+/g, ' ').trim();
  if (q.length > maxLen) q = q.slice(0, maxLen).trim();
  let excludedCount = 0;
  // 优先排除最近发现的主站域名，迫使搜索引擎把新站点顶到前列
  const recentFirst = [...seenDomains].reverse();
  for (const dom of recentFirst) {
    const clean = cleanDomainHost(dom);
    if (!clean || clean.length > 26 || q.includes(clean)) continue;
    const token = ` -site:${clean}`;
    if (q.length + token.length > maxLen) continue;
    q += token;
    excludedCount += 1;
    if (excludedCount >= 5) break;
  }
  return { query: q, excludedCount };
}

/** 从展会/协会名录页抓取到的 Markdown 正文中批量提取真实企业链接与名称。 */
function extractCompaniesFromDirectoryMarkdown(
  markdown: string,
  directoryHost: string,
  countryCode: string,
): Array<{ name: string; domain: string; url: string }> {
  const out: Array<{ name: string; domain: string; url: string }> = [];
  const seen = new Set<string>();
  const linkRe = /\[([^\]]{2,80})\]\((https?:\/\/[^\s)]+)\)/g;
  for (const m of markdown.matchAll(linkRe)) {
    const rawName = (m[1] ?? '')
      .replace(/[*_`#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const rawUrl = (m[2] ?? '').replace(/#.*$/, '').trim();
    const host = cleanDomainHost(rawUrl);
    if (!host || host === directoryHost || seen.has(host)) continue;
    if (isBlockedHost(host, countryCode)) continue;
    if (/^(?:visit|website|more|read more|click|download|privacy|cookie|terms|login|register|contact|home|view|pdf)$/i.test(rawName)) {
      continue;
    }
    if (SHELL_NOISE_RE.test(rawName)) continue;
    seen.add(host);
    out.push({ name: rawName.slice(0, 72), domain: host, url: rawUrl });
    if (out.length >= 12) break;
  }
  return out;
}

const COMPANY_SUFFIX_RE =
  /\b(ltd|limited|llc|inc|corp|corporation|gmbh|ag|kg|bv|nv|s\.a\.|s\.r\.l\.|spa|sas|sarl|co\.|company|group|holdings?|trading|industrial|engineering|electric(?:al)?|power|energy|systems?|solutions?|industries|sdn\s*bhd|berhad|pte|pty|est\.|enterprises?|contracting|contractors?)\b|(?:شركة|الشركة|مجموعة|مؤسسة|المؤسسة|للتجارة|للصناعة|للكهرباء|للهندسة)/i;
const SEO_TITLE_NOISE_RE =
  /^(?:home|welcome|index|about(?:\s+us)?|products?|services?|search|news|list of materials|contact(?:\s+us)?|downloads?|catalog(?:ue)?|overview|solutions?)$/i;
const SEO_PHRASE_RE =
  /(?:manufacturer\s+type|catalogue|model\s+no|tender\s+notice|specification\s+sheet|price\s+list|for\s+sale|buy\s+|best\s+|top\s+\d+|suppliers?\s+in\s+|manufacturers?\s+in\s+|insulators?\s+in\s+|عوازل\s+.*في\s+المملكة|في\s+المملكة\s+العربية\s+السعودية|الموردين\s+في)/i;

function humanizeDomainBrand(domain: string): string {
  const clean = cleanDomainHost(domain) ?? domain;
  const stem = clean.split('.')[0] ?? clean;
  const words = stem
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return clean;
  return words.map((w) => (w.length <= 3 ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1))).join(' ');
}

function extractLabelFromResult(siteName: string | undefined, title: string, domain: string): string {
  const cleanDom = cleanDomainHost(domain) ?? domain;
  const domStem = (cleanDom.split('.')[0] ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

  const candidates: string[] = [];
  if (siteName?.trim()) candidates.push(siteName.trim());
  const titleParts = title
    .split(/\s*[|–—·]\s*|\s+-\s+|\s+:\s+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  for (const p of titleParts) candidates.push(p);

  const scoreSegment = (seg: string): number => {
    if (seg.length < 2 || seg.length > 68) return -100;
    if (/^https?:\/\//i.test(seg) || /^[a-z0-9-]+\.[a-z]{2,}(?:\.[a-z]{2,})?$/i.test(seg)) return -80;
    if (SEO_TITLE_NOISE_RE.test(seg)) return -90;
    if (SEO_PHRASE_RE.test(seg)) return -60;
    let score = 10;
    if (COMPANY_SUFFIX_RE.test(seg)) score += 35;
    const compact = seg.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (domStem.length >= 3 && compact.includes(domStem)) score += 30;
    if (seg.length <= 42) score += 8;
    // 长句且含「in / for / of」通常是产品 SEO 标题而非公司名
    if (seg.split(/\s+/).length >= 6 && !COMPANY_SUFFIX_RE.test(seg)) score -= 20;
    return score;
  };

  let best = '';
  let bestScore = -10;
  for (const raw of candidates) {
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    const s = scoreSegment(cleaned);
    if (s > bestScore) {
      bestScore = s;
      best = cleaned;
    }
  }
  if (best && bestScore >= 0) return best;
  return humanizeDomainBrand(cleanDom);
}

/** 为指定企业/品牌/大业主生成雪球裂变切片（同品牌代理 / 中标分包 / 同类买方），保持主检索式精简，为 -site: 排重留足空间。 */
export function buildSnowballSlice(
  frontier: Pick<MarketDiscoveryFrontier, 'countryCode' | 'countryNameEn' | 'countryNameZh' | 'productName' | 'offeringMode'>,
  target: {
    mode: 'SNOWBALL_BRAND' | 'SNOWBALL_AWARD' | 'SNOWBALL_LOOKALIKE';
    companyName: string;
    domain?: string;
    hint?: string;
    productAnchor?: string;
  },
): DiscoveryFrontierSlice {
  const tld = COUNTRY_TLD[frontier.countryCode];
  const siteHint = tld ? `site:${tld} ` : '';
  const cleanName = target.companyName.replace(/\s+/g, ' ').trim().slice(0, 42);
  const anchor = (target.productAnchor ?? '').replace(/\s+/g, ' ').trim().slice(0, 28);
  const stopWords = new Set([
    'with',
    'from',
    'that',
    'this',
    'your',
    'about',
    'more',
    'info',
    'home',
    'company',
    'sdn',
    'bhd',
    'gmbh',
    'inc',
    'ltd',
    'corp',
    'limited',
    'berhad',
    'data',
    'list',
    'official',
    'online',
    'shop',
    'page',
    'free',
    'saudi',
    'arabia',
    'malaysia',
    'germany',
    'china',
  ]);
  const hintWords = (target.hint ?? '')
    .replace(/[^A-Za-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w.length >= 4 && !stopWords.has(w.toLowerCase()))
    .slice(0, 2)
    .join(' ');

  if (target.mode === 'SNOWBALL_BRAND') {
    const coreTerm = [hintWords, anchor].filter(Boolean).join(' ').trim().slice(0, 30) || frontier.productName.slice(0, 28);
    return {
      id: makeSliceId('SNOWBALL_BRAND', `${cleanName}:${coreTerm}`),
      dimension: 'SNOWBALL_BRAND',
      label: `雪球·同品牌代理（源自 ${cleanName.slice(0, 18)}）`,
      sublabel: `顺着「${coreTerm}」反查 ${frontier.countryNameZh} 其他代理同类品牌的现成渠道商`,
      queryHint: `${siteHint}${coreTerm} ${frontier.countryNameEn} authorized dealer OR distributor`
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 82),
      status: 'PENDING',
      newProspectsFound: 0,
      totalHits: 0,
      snowballSeed: {
        companyName: cleanName,
        ...(target.domain ? { domain: target.domain } : {}),
        ...(target.hint ? { hint: target.hint } : {}),
      },
    };
  }
  if (target.mode === 'SNOWBALL_AWARD') {
    const scopeTerm = anchor || hintWords || frontier.productName.slice(0, 24);
    return {
      id: makeSliceId('SNOWBALL_AWARD', `${cleanName}:${scopeTerm}`),
      dimension: 'SNOWBALL_AWARD',
      label: `雪球·中标分包链（源自 ${cleanName.slice(0, 18)}）`,
      sublabel: `追踪「${cleanName}」及同类项目的公开授标动态，提取急需采购物料的中标 EPC 与分包商`,
      queryHint: `${siteHint}${scopeTerm} EPC contractor OR tender ${frontier.countryNameEn}`.replace(/\s+/g, ' ').trim().slice(0, 74),
      status: 'PENDING',
      newProspectsFound: 0,
      totalHits: 0,
      snowballSeed: {
        companyName: cleanName,
        ...(target.domain ? { domain: target.domain } : {}),
        ...(target.hint ? { hint: target.hint } : {}),
      },
    };
  }
  const peerTerm = anchor || hintWords || frontier.productName.slice(0, 24);
  return {
    id: makeSliceId('SNOWBALL_LOOKALIKE', `${cleanName}:${peerTerm}`),
    dimension: 'SNOWBALL_LOOKALIKE',
    label: `雪球·同类买方（对标 ${cleanName.slice(0, 18)}）`,
    sublabel: `按优质买家「${cleanName}」的定位扩展同国同规模同行企业`,
    queryHint: `${siteHint}${peerTerm} ${frontier.countryNameEn} importer OR supplier`.replace(/\s+/g, ' ').trim().slice(0, 74),
    status: 'PENDING',
    newProspectsFound: 0,
    totalHits: 0,
    snowballSeed: {
      companyName: cleanName,
      ...(target.domain ? { domain: target.domain } : {}),
      ...(target.hint ? { hint: target.hint } : {}),
    },
  };
}

const RETRY_QUERY_ANGLES = [
  'importer OR wholesaler',
  'EPC contractor OR engineering',
  'trading company OR stockist',
  'authorized dealer OR agent',
  'procurement OR tender supplier',
];

function buildRotatedQuery(baseQuery: string, round: number, countryNameEn: string, productAnchor: string): string {
  const angle = RETRY_QUERY_ANGLES[round % RETRY_QUERY_ANGLES.length]!;
  // 去掉原检索式里的精确引号与过窄 site:.tld 约束，换用更宽的 B2B 买方切口确保翻出全新站点
  const stripped = baseQuery
    .replace(/"[^"]+"/g, '')
    .replace(/\bsite:[^\s]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = productAnchor || stripped.slice(0, 32);
  return `${countryNameEn} ${base} ${angle}`.replace(/\s+/g, ' ').trim().slice(0, 76);
}

const defaultDns: Pick<BuyerDnsResolver, 'resolveMx'> = {
  resolveMx: (host) => resolveMx(host),
};

async function quickCheckDomainLive(
  domain: string,
  fetchFn: typeof fetch,
  dns: Pick<BuyerDnsResolver, 'resolveMx'>,
): Promise<{ mxVerified: boolean; httpAlive: boolean; mailProvider?: string; websiteUrl?: string }> {
  const [mxRows, httpRes] = await Promise.all([
    dns.resolveMx(domain).catch(() => []),
    (async () => {
      for (const u of [`https://${domain}`, `https://www.${domain}`]) {
        try {
          const r = await fetchFn(u, {
            method: 'HEAD',
            redirect: 'follow',
            headers: { 'user-agent': 'FireflyTradeAgent/1.0' },
            signal: AbortSignal.timeout(4000),
          });
          if (r.status < 500) return { alive: true, url: r.url || u };
        } catch {
          try {
            const r2 = await fetchFn(u, {
              method: 'GET',
              redirect: 'follow',
              headers: { 'user-agent': 'FireflyTradeAgent/1.0' },
              signal: AbortSignal.timeout(4500),
            });
            await r2.body?.cancel().catch(() => undefined);
            if (r2.status < 500) return { alive: true, url: r2.url || u };
          } catch {
            /* try next */
          }
        }
      }
      return { alive: false, url: undefined };
    })(),
  ]);
  const hosts = mxRows
    .slice()
    .sort((a, b) => a.priority - b.priority)
    .map((m) => m.exchange.replace(/\.$/, '').toLowerCase())
    .filter(Boolean);
  const joined = hosts.join(' ');
  const mailProvider = !joined
    ? undefined
    : /outlook\.com|protection\.outlook/.test(joined)
      ? 'Microsoft 365'
      : /google\.com|googlemail\.com/.test(joined)
        ? 'Google Workspace'
        : /zoho\.com/.test(joined)
          ? 'Zoho Mail'
          : /mimecast/.test(joined)
            ? 'Mimecast'
            : /pphosted|proofpoint/.test(joined)
              ? 'Proofpoint'
              : hosts[0];
  return {
    mxVerified: hosts.length > 0,
    httpAlive: httpRes.alive,
    ...(mailProvider ? { mailProvider } : {}),
    ...(httpRes.url ? { websiteUrl: httpRes.url } : {}),
  };
}

export type ExecuteFrontierRoundOptions = {
  sliceId?: string;
  sliceCount?: number;
  snowballTarget?: {
    mode: 'SNOWBALL_BRAND' | 'SNOWBALL_AWARD' | 'SNOWBALL_LOOKALIKE';
    companyName: string;
    domain?: string;
    hint?: string;
  };
  fetchFn?: typeof fetch;
  dnsResolver?: Pick<BuyerDnsResolver, 'resolveMx'>;
  deepseekWebTools?: DeepSeekWebTools;
  skipNetworkProbe?: boolean;
  /** 可选 AI 批量研判回调：对刚搜出的候选做同行/上游/无关企业拦截与需求依据打分。 */
  qualifyCandidates?: (candidates: ProspectPoolItem[]) => Promise<{
    qualified: ProspectPoolItem[];
    filteredOut: Array<{ prospect: ProspectPoolItem; verdict: AiBuyerVerdict; reason: string }>;
    usedAi: boolean;
  }>;
};

export type ExecuteFrontierRoundResult = {
  frontier: MarketDiscoveryFrontier;
  newProspects: ProspectPoolItem[];
  filteredOut: Array<{ prospect: ProspectPoolItem; verdict: AiBuyerVerdict; reason: string }>;
  executedSlices: DiscoveryFrontierSlice[];
  roundLog: FrontierRoundLog;
};

/**
 * 执行一轮「非重复三维勘探」：
 * - 自动选取下一批 PENDING 切片（或用户指定切片 / 雪球裂变目标）；
 * - 搜索前注入 -site: 负向排重 & GLEIF 分页游标；
 * - 严格过滤所有已见域名与企业名，产出全新候选企业并执行轻量 MX + HTTPS 存活校验；
 * - 若发现高分优质买方，自动追加后续雪球裂变切片或 GLEIF 下一页切片，让勘探池可持续生长！
 */
export async function executeFrontierExplorationRound(
  currentFrontier: MarketDiscoveryFrontier,
  existingProspects: ProspectPoolItem[],
  planInput: GlobalDiscoveryPlanInput,
  opts: ExecuteFrontierRoundOptions = {},
): Promise<ExecuteFrontierRoundResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const dns = opts.dnsResolver ?? defaultDns;
  const dsTools = opts.deepseekWebTools;
  const plan = buildGlobalDiscoveryPlan(planInput);
  const now = new Date().toISOString();
  const nextRound = currentFrontier.totalRounds + 1;

  const slices = currentFrontier.slices.map((s) => ({ ...s }));
  const seenDomainSet = new Set<string>([
    ...currentFrontier.seenDomains.map((d) => cleanDomainHost(d)).filter((x): x is string => Boolean(x)),
    ...existingProspects.map((p) => cleanDomainHost(p.domain)).filter((x): x is string => Boolean(x)),
  ]);
  const seenNameList = [...currentFrontier.seenNames, ...existingProspects.map((p) => p.legalName)];

  const isDuplicate = (name: string, domain?: string) => {
    const cleanDom = cleanDomainHost(domain);
    if (cleanDom && seenDomainSet.has(cleanDom)) return true;
    return seenNameList.some((existing) => isStrongNameMatch(existing, name));
  };

  // 1) 决定本轮执行的切片
  let selectedSlices: DiscoveryFrontierSlice[] = [];
  let mode: FrontierRoundLog['mode'] = 'AUTO_NEXT';

  const productAnchor = plan.specificProductTerms[0] ?? plan.entitySearchTerms[0] ?? plan.productName;
  if (opts.snowballTarget) {
    mode = 'SNOWBALL';
    const snow = buildSnowballSlice(currentFrontier, { ...opts.snowballTarget, productAnchor });
    const existingSnow = slices.find((s) => s.id === snow.id);
    if (existingSnow) {
      selectedSlices = [existingSnow];
    } else {
      slices.unshift(snow);
      selectedSlices = [snow];
    }
  } else if (opts.sliceId) {
    mode = 'TARGETED_SLICE';
    const hit = slices.find((s) => s.id === opts.sliceId);
    if (hit) selectedSlices = [hit];
  }

  if (!selectedSlices.length) {
    const want = Math.max(1, Math.min(4, opts.sliceCount ?? 2));
    // 优先选未探索的切片（不同维度混搭，避免同一轮只跑单一维度）
    const pending = slices.filter((s) => s.status === 'PENDING');
    if (pending.length) {
      const picked: DiscoveryFrontierSlice[] = [];
      const usedDims = new Set<FrontierSliceDimension>();
      for (const s of pending) {
        if (!usedDims.has(s.dimension)) {
          picked.push(s);
          usedDims.add(s.dimension);
          if (picked.length >= want) break;
        }
      }
      for (const s of pending) {
        if (picked.length >= want) break;
        if (!picked.includes(s)) picked.push(s);
      }
      selectedSlices = picked;
    } else {
      // 若初始切片全部探索完毕，自动追加下一页 GLEIF 法人库切片 + 1 个未裂变高分客户的雪球切片！
      const nextGleifPage = currentFrontier.gleifPageCursor + 1;
      const pageSlice: DiscoveryFrontierSlice = {
        id: makeSliceId('REGISTRY_PAGE', `gleif-page-${nextGleifPage}`),
        dimension: 'REGISTRY_PAGE',
        label: `GLEIF ${currentFrontier.countryNameZh}法人库 · 第 ${nextGleifPage} 页`,
        sublabel: '自动翻页持续挖掘更多存续买方法人',
        queryHint: plan.entitySearchTerms.slice(0, 2).join(' / '),
        status: 'PENDING',
        newProspectsFound: 0,
        totalHits: 0,
        pageCursor: nextGleifPage,
      };
      slices.push(pageSlice);
      selectedSlices = [pageSlice];
    }
  }

  // 2) 并行执行所选切片（带搜索前 -site: 排重）
  let duplicateSkippedCount = 0;
  let negativeDomainsApplied = 0;
  let maxGleifPage = currentFrontier.gleifPageCursor;
  const rawNewCandidates: Array<Omit<ProspectPoolItem, 'mxVerified' | 'httpAlive' | 'mailProvider'>> = [];

  const blueprintNoise = currentFrontier.aiBlueprint?.competitorAndNoiseSignals?.noiseKeywords ?? [];
  const combinedNegatives = [...plan.negativeKeywords, ...blueprintNoise].filter((kw) => kw.length >= 2);
  const registerCandidate = (cand: Omit<ProspectPoolItem, 'mxVerified' | 'httpAlive' | 'mailProvider'>): boolean => {
    if (SHELL_NOISE_RE.test(cand.legalName)) return false;
    if (combinedNegatives.some((kw) => `${cand.legalName} ${cand.summary}`.toLowerCase().includes(kw.toLowerCase()))) {
      return false;
    }
    if (isDuplicate(cand.legalName, cand.domain)) {
      duplicateSkippedCount += 1;
      return false;
    }
    if (cand.domain) seenDomainSet.add(cand.domain);
    seenNameList.push(cand.legalName);
    rawNewCandidates.push(cand);
    return true;
  };

  // 联网搜索故障收集——切片级容错记录降级、轮级全灭抛硬错误，
  // 根治「搜索失败静默伪装成市场无候选」的语义混淆（deepseek-search 现已对故障抛错）。
  const searchFailures: string[] = [];
  let searchAttempts = 0;

  await Promise.all(
    selectedSlices.map(async (slice) => {
      let sliceTotalHits = 0;
      let sliceNewCount = 0;

      if (slice.dimension === 'REGISTRY_PAGE') {
        const pageNo = slice.pageCursor ?? currentFrontier.gleifPageCursor;
        maxGleifPage = Math.max(maxGleifPage, pageNo);
        const gleifSourceTerms = currentFrontier.aiBlueprint?.gleifEntityTerms?.length
          ? currentFrontier.aiBlueprint.gleifEntityTerms
          : plan.entitySearchTerms;
        const coreTerms = gleifSourceTerms
          .map((t) => t.trim().split(/\s+/)[0] ?? '')
          .filter((w) => w.length >= 4)
          .slice(0, 2);
        for (const term of coreTerms.length ? coreTerms : ['industrial']) {
          try {
            const url = `https://api.gleif.org/api/v1/lei-records?filter[entity.legalAddress.country]=${encodeURIComponent(plan.countryCode)}&filter[fulltext]=${encodeURIComponent(term)}&filter[entity.status]=ACTIVE&page[size]=10&page[number]=${pageNo}`;
            const res = await fetchFn(url, {
              headers: { accept: 'application/vnd.api+json, application/json', 'user-agent': 'FireflyTradeAgent/1.0' },
              signal: AbortSignal.timeout(8500),
            });
            if (!res.ok) continue;
            const json = (await res.json()) as {
              data?: Array<{
                id?: string;
                attributes?: {
                  lei?: string;
                  entity?: {
                    legalName?: { name?: string };
                    registeredAs?: string;
                    legalAddress?: { city?: string; country?: string };
                  };
                };
              }>;
            };
            for (const row of json.data ?? []) {
              const lei = row.attributes?.lei || row.id || '';
              const legalName = row.attributes?.entity?.legalName?.name?.trim() || '';
              const ctry = (row.attributes?.entity?.legalAddress?.country ?? plan.countryCode).toUpperCase();
              if (!lei || !legalName || ctry !== plan.countryCode) continue;
              sliceTotalHits += 1;
              const city = row.attributes?.entity?.legalAddress?.city?.trim();
              const regId = row.attributes?.entity?.registeredAs?.trim();
              const added = registerCandidate({
                id: makeProspectId(plan.countryCode, undefined, legalName),
                legalName,
                countryCode: plan.countryCode,
                lei,
                ...(regId ? { registrationId: regId } : {}),
                ...(city ? { city } : {}),
                buyerRole: slice.label,
                sliceId: slice.id,
                sliceDimension: slice.dimension,
                sliceLabel: slice.label,
                discoveryRound: nextRound,
                sourceTier: 'T1_OFFICIAL',
                sourceName: `GLEIF 全球法人库（第 ${pageNo} 页）`,
                sourceUrl: `https://search.gleif.org/#/record/${encodeURIComponent(lei)}`,
                summary: `GLEIF 存续法人实体（第 ${pageNo} 页 · 关键词 ${term}${city ? ` · ${city}` : ''}）`,
                evidenceExcerpt: `${legalName}（LEI ${lei}，状态 ACTIVE${regId ? `，注册号 ${regId}` : ''}）`,
                matchScore: 68,
                authorityScore: 55,
                status: 'NEW',
                discoveredAt: now,
              });
              if (added) sliceNewCount += 1;
            }
          } catch {
            /* 忽略单页超时 */
          }
        }
      } else if (dsTools) {
        // 若同一切片重复探索，自动切换检索切口；同时优先把雪球种子自身域名放入 -site: 排重最前面
        const seedDom = cleanDomainHost(slice.snowballSeed?.domain);
        const prioritizedSeen = seedDom ? [...[...seenDomainSet].filter((d) => d !== seedDom), seedDom] : [...seenDomainSet];
        const baseQ = slice.roundExplored
          ? buildRotatedQuery(slice.queryHint, nextRound, plan.countryNameEn, productAnchor)
          : slice.queryHint;
        const excluded = buildNegativeExcludedQuery(baseQ, prioritizedSeen, 128);
        negativeDomainsApplied = Math.max(negativeDomainsApplied, excluded.excludedCount);
        searchAttempts += 1;
        let results: Awaited<ReturnType<NonNullable<typeof dsTools>['searchWeb']>>;
        try {
          results = await dsTools.searchWeb({
            query: excluded.query,
            count: 18,
            oriQuestion: `${slice.label}: find NEW B2B buyers in ${plan.countryNameEn} for ${plan.productName}`,
            needContent: false,
          });
        } catch (err) {
          searchFailures.push(`${slice.label}：${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
          return;
        }

        const ingestSearchResults = (items: typeof results) => {
          for (const item of items) {
            const domain = cleanDomainHost(item.url);
            if (!domain || isBlockedHost(domain, plan.countryCode)) continue;
            // 市政议事/委员会信息发布系统（ratsinfo 系、gremien.info）是采购决策的发布渠道而非采购主体，
            // 永不得作为候选企业入池——0.4 评分诚实化：ratsinfo.hellenthal.de 曾凭启发式 94 分登顶蜀宇候选池。
            if (/ratsinfo|gremien\.info/i.test(domain)) continue;
            if (/\/(?:news|blog|articles?|press-releases?|202[0-9]\/\d{2})\//i.test(item.url) && slice.dimension !== 'SNOWBALL_AWARD') {
              continue;
            }
            const label = extractLabelFromResult(item.siteName, item.title, domain);
            if (!['CN', 'TW', 'HK', 'SG'].includes(plan.countryCode) && /[\u4e00-\u9fff]{5,}/.test(label)) continue;
            sliceTotalHits += 1;
            const tldBonus = COUNTRY_TLD[plan.countryCode] && domain.endsWith(COUNTRY_TLD[plan.countryCode]!) ? 12 : 0;
            const matchScore = Math.min(96, Math.round(62 + Math.min(20, (item.rerankScore || 1) * 10) + tldBonus));
            const added = registerCandidate({
              id: makeProspectId(plan.countryCode, domain, label),
              legalName: label,
              countryCode: plan.countryCode,
              domain,
              websiteUrl: item.url,
              buyerRole: slice.label,
              sliceId: slice.id,
              sliceDimension: slice.dimension,
              sliceLabel: slice.label,
              discoveryRound: nextRound,
              sourceTier: 'T2_FIRST_PARTY',
              sourceName: slice.dimension.startsWith('SNOWBALL_') ? 'DeepSeek 雪球裂变寻客' : 'DeepSeek 官方切片勘探',
              sourceUrl: item.url,
              summary: (item.title || item.snippet).slice(0, 110),
              evidenceExcerpt: (item.summary || item.snippet || item.title).replace(/\s+/g, ' ').trim().slice(0, 260),
              matchScore,
              authorityScore: 35 + Math.min(20, (item.authority || 1) * 6),
              ...(slice.snowballSeed ? { snowballFrom: slice.snowballSeed.companyName } : {}),
              status: 'NEW',
              discoveredAt: now,
            });
            if (added) sliceNewCount += 1;
          }
        };

        // 展会/协会名录切片：除直接结果外，额外抓前 2 个名录页 Markdown 批量解析成员企业！
        if (slice.dimension === 'DIRECTORY_HARVEST') {
          const dirUrls = results.slice(0, 2).map((r) => r.url);
          const fetchedDirs = await Promise.all(dirUrls.map((u) => dsTools.fetchUrl(u).catch(() => null)));
          for (let i = 0; i < fetchedDirs.length; i++) {
            const page = fetchedDirs[i];
            const dirUrl = dirUrls[i]!;
            const dirHost = cleanDomainHost(dirUrl) ?? '';
            if (!page?.content) continue;
            const extracted = extractCompaniesFromDirectoryMarkdown(page.content, dirHost, plan.countryCode);
            for (const co of extracted) {
              sliceTotalHits += 1;
              const added = registerCandidate({
                id: makeProspectId(plan.countryCode, co.domain, co.name),
                legalName: co.name,
                countryCode: plan.countryCode,
                domain: co.domain,
                websiteUrl: co.url,
                buyerRole: '协会/展会收录企业',
                sliceId: slice.id,
                sliceDimension: slice.dimension,
                sliceLabel: slice.label,
                discoveryRound: nextRound,
                sourceTier: 'T2_FIRST_PARTY',
                sourceName: `名录整页收割（${page.title.slice(0, 24) || dirHost}）`,
                sourceUrl: dirUrl,
                summary: `提取自「${page.title.slice(0, 60) || dirHost}」官方名录页`,
                evidenceExcerpt: `${co.name}（${co.domain}）列于 ${page.title || dirUrl}`,
                matchScore: 76,
                authorityScore: 45,
                status: 'NEW',
                discoveredAt: now,
              });
              if (added) sliceNewCount += 1;
            }
          }
        }

        ingestSearchResults(results);

        // 仅在单切片定向/雪球探索净增为 0 时，自动换一个宽口径 B2B 切口补查一次，避免空跑一整轮！
        if (sliceNewCount === 0 && selectedSlices.length === 1 && slice.dimension !== 'DIRECTORY_HARVEST') {
          const fallbackBase = buildRotatedQuery(slice.queryHint, nextRound + 1, plan.countryNameEn, productAnchor);
          const fallbackExcluded = buildNegativeExcludedQuery(fallbackBase, [...seenDomainSet], 128);
          negativeDomainsApplied = Math.max(negativeDomainsApplied, fallbackExcluded.excludedCount);
          const fallbackResults = await dsTools
            .searchWeb({
              query: fallbackExcluded.query,
              count: 18,
              oriQuestion: `Find additional NEW B2B buyers in ${plan.countryNameEn} for ${plan.productName}`,
              needContent: false,
            })
            .catch(() => []);
          ingestSearchResults(fallbackResults);
        }
      } else {
        // 无 DeepSeek Key 时的免 Key 兜底：使用 Wikidata / GLEIF 分页
        try {
          const q = `${plan.countryNameEn} ${plan.entitySearchTerms[0] ?? plan.productName} company`;
          const sRes = await fetchFn(
            `https://www.wikidata.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=6&sroffset=${(nextRound - 1) * 6}&format=json`,
            { headers: { 'user-agent': 'FireflyTradeAgent/1.0' }, signal: AbortSignal.timeout(7000) },
          );
          if (sRes.ok) {
            const sj = (await sRes.json()) as { query?: { search?: Array<{ title?: string }> } };
            const qids = (sj.query?.search ?? []).map((x) => x.title ?? '').filter((id) => /^Q\d+$/.test(id));
            if (qids.length) {
              const dRes = await fetchFn(
                `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qids.join('|'))}&props=labels|descriptions|claims&languages=en|zh&format=json`,
                { headers: { 'user-agent': 'FireflyTradeAgent/1.0' }, signal: AbortSignal.timeout(7000) },
              );
              if (dRes.ok) {
                const dj = (await dRes.json()) as {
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
                for (const ent of Object.values(dj.entities ?? {})) {
                  const name = ent.labels?.['en']?.value?.trim() || ent.labels?.['zh']?.value?.trim() || '';
                  const desc = ent.descriptions?.['en']?.value?.trim() || '';
                  const siteRaw = ent.claims?.['P856']?.[0]?.mainsnak?.datavalue?.value;
                  const domain = typeof siteRaw === 'string' ? cleanDomainHost(siteRaw) : undefined;
                  if (!name || !domain || isBlockedHost(domain, plan.countryCode)) continue;
                  sliceTotalHits += 1;
                  const added = registerCandidate({
                    id: makeProspectId(plan.countryCode, domain, name),
                    legalName: name,
                    countryCode: plan.countryCode,
                    domain,
                    websiteUrl: `https://${domain}`,
                    buyerRole: slice.label,
                    sliceId: slice.id,
                    sliceDimension: slice.dimension,
                    sliceLabel: slice.label,
                    discoveryRound: nextRound,
                    sourceTier: 'T1_OFFICIAL',
                    sourceName: 'Wikidata 全球企业图谱',
                    sourceUrl: `https://www.wikidata.org/wiki/${ent.id}`,
                    summary: desc.slice(0, 110) || name,
                    evidenceExcerpt: `${name}（官网 ${domain}${desc ? `，${desc.slice(0, 100)}` : ''}）`,
                    matchScore: 72,
                    authorityScore: 55,
                    status: 'NEW',
                    discoveredAt: now,
                  });
                  if (added) sliceNewCount += 1;
                }
              }
            }
          }
        } catch {
          /* 忽略 */
        }
      }

      slice.roundExplored = nextRound;
      slice.exploredAt = now;
      slice.totalHits += sliceTotalHits;
      slice.newProspectsFound += sliceNewCount;
      slice.status = sliceNewCount === 0 ? 'EXHAUSTED' : 'EXPLORED';
    }),
  );

  // 轮级语义闸：全部联网搜索切片故障 = 检索链路失效，硬失败交 durable 重试/死信呈报，
  // 绝不落库一个「零新增」轮次误导用户判定市场。部分失败则降级继续并在 roundLog 如实记录。
  if (searchAttempts > 0 && searchFailures.length >= searchAttempts) {
    throw new Error(`本轮勘探全部 ${searchAttempts} 条联网搜索切片失败——检索链路故障，不能据此判定市场。首个错误：${searchFailures[0]}`);
  }

  // 3) 优先执行 AI 批量需求研判与同行/无关站拦截（被拦截域名永久锁入 seenDomainSet，且省去无效网络验活开销）
  const preQualifyList: ProspectPoolItem[] = rawNewCandidates.map((cand) => ({
    ...cand,
    mxVerified: null,
    httpAlive: null,
  }));
  let qualifiedForProbe: ProspectPoolItem[] = preQualifyList;
  let filteredOut: Array<{ prospect: ProspectPoolItem; verdict: AiBuyerVerdict; reason: string }> = [];
  let usedAiQualify = false;

  if (opts.qualifyCandidates && preQualifyList.length > 0) {
    try {
      const qr = await opts.qualifyCandidates(preQualifyList);
      qualifiedForProbe = qr.qualified;
      filteredOut = qr.filteredOut;
      usedAiQualify = qr.usedAi;
      // 剔除被 AI 拦截的同行/无关企业后，同步扣减对应切片的有效新增计数
      if (filteredOut.length > 0) {
        const filteredBySlice = new Map<string, number>();
        for (const item of filteredOut) {
          filteredBySlice.set(item.prospect.sliceId, (filteredBySlice.get(item.prospect.sliceId) ?? 0) + 1);
          const d = cleanDomainHost(item.prospect.domain);
          if (d) seenDomainSet.add(d);
          seenNameList.push(item.prospect.legalName);
        }
        for (const sl of selectedSlices) {
          const drop = filteredBySlice.get(sl.id) ?? 0;
          if (drop > 0) {
            sl.newProspectsFound = Math.max(0, sl.newProspectsFound - drop);
            if (sl.newProspectsFound === 0) sl.status = 'EXHAUSTED';
          }
        }
      }
    } catch {
      /* AI 研判异常时降级放行，绝不阻断找客主链路 */
    }
  }

  // 4) 仅对通过 AI 研判的带域名候选批量执行轻量 MX + HTTPS（含 www. 回退）验活
  const newProspects: ProspectPoolItem[] = await Promise.all(
    qualifiedForProbe.map(async (cand) => {
      if (!cand.domain || opts.skipNetworkProbe) {
        return { ...cand, mxVerified: cand.mxVerified ?? null, httpAlive: cand.httpAlive ?? null };
      }
      const check = await quickCheckDomainLive(cand.domain, fetchFn, dns);
      const authBoost = (check.mxVerified ? 25 : 0) + (check.httpAlive ? 15 : 0);
      return {
        ...cand,
        ...(check.websiteUrl ? { websiteUrl: check.websiteUrl } : {}),
        mxVerified: check.mxVerified,
        httpAlive: check.httpAlive,
        ...(check.mailProvider ? { mailProvider: check.mailProvider } : {}),
        authorityScore: Math.min(100, cand.authorityScore + authBoost),
      };
    }),
  );

  // 5) 自动雪球种子生成：仅从通过 AI 研判的高分带官网新买家中自动追加 1 条待探索雪球切片
  const topNew = newProspects
    .filter(
      (p) =>
        p.domain &&
        p.matchScore >= 72 &&
        !p.snowballFrom &&
        (p.aiQualificationStage === 'SNIPPET_AI' || p.aiQualificationStage === 'WEBSITE_DEEP_AI'),
    )
    .sort((a, b) => b.matchScore + b.authorityScore - (a.matchScore + a.authorityScore))[0];
  if (topNew && slices.filter((s) => s.dimension.startsWith('SNOWBALL_')).length < 8) {
    const autoMode =
      plan.offeringMode === 'ENGINEERING_PROJECT'
        ? 'SNOWBALL_AWARD'
        : plan.offeringMode === 'STANDARD_GOODS' || plan.offeringMode === 'CONSUMER_GOODS'
          ? 'SNOWBALL_BRAND'
          : 'SNOWBALL_LOOKALIKE';
    const snowSlice = buildSnowballSlice(currentFrontier, {
      mode: autoMode,
      companyName: topNew.legalName,
      domain: topNew.domain,
      ...(topNew.aiDemandReason ? { hint: topNew.aiDemandReason } : {}),
      productAnchor,
    });
    if (!slices.some((s) => s.id === snowSlice.id)) {
      slices.push(snowSlice);
    }
  }

  const allProspects = [...existingProspects, ...newProspects];
  const activeProspects = allProspects.filter((p) => p.status !== 'DISMISSED');
  const roundLog: FrontierRoundLog = {
    round: nextRound,
    executedAt: now,
    sliceIds: selectedSlices.map((s) => s.id),
    sliceLabels: selectedSlices.map((s) => s.label),
    newProspectsCount: newProspects.length,
    duplicateSkippedCount,
    negativeDomainsApplied,
    ...(usedAiQualify ? { aiFilteredCount: filteredOut.length, aiQualifiedCount: newProspects.length } : {}),
    ...(searchFailures.length ? { searchFailures: searchFailures.slice(0, 6) } : {}),
    mode,
  };

  const updatedFrontier: MarketDiscoveryFrontier = {
    ...currentFrontier,
    totalRounds: nextRound,
    totalUniqueProspects: activeProspects.length,
    verifiedDomainCount: activeProspects.filter((p) => p.domain && (p.mxVerified || p.httpAlive)).length,
    enrichedCount: activeProspects.filter((p) => p.status === 'ENRICHED' || p.status === 'PROMOTED').length,
    promotedCount: activeProspects.filter((p) => p.status === 'PROMOTED').length,
    aiFilteredOutCount: (currentFrontier.aiFilteredOutCount ?? 0) + filteredOut.length,
    gleifPageCursor: maxGleifPage,
    slices,
    seenDomains: [...seenDomainSet].slice(-250),
    seenNames: [...new Set(seenNameList)].slice(-300),
    recentRounds: [roundLog, ...currentFrontier.recentRounds].slice(0, 12),
    updatedAt: now,
    lastRunAt: now,
  };

  return {
    frontier: updatedFrontier,
    newProspects,
    filteredOut,
    executedSlices: selectedSlices,
    roundLog,
  };
}

/**
 * Stage-2 按需深度验真：对探索池中的单家高潜买家执行完整 T1/T2 权威核验（GLEIF LEI + Wikidata + 招采 + RDAP/DNS + 官网采购门户与邮箱深抓）。
 * 若企业官网屏蔽直抓且提供 deepseekWebTools，则自动回退 /v1/tools/fetch 提取官网正文与邮箱！
 */

/** 升级通道触发阈值：深抓零产出且匹配分达到此线的高潜候选才值得消耗专项调查预算。 */
export const CONTACT_INVESTIGATION_MIN_SCORE = 70;

/**
 * 升级通道纯判定：深抓完成后是否应自动 spawn 联系方式专项调查。
 * 四闸全过才触发——未触发过（一生一次）、未排除、深抓零联系方式产出、匹配分达标。
 */
export function shouldAutoSpawnContactInvestigation(prospect: {
  matchScore: number;
  status: string;
  contactInvestigationAt?: string;
  discoveredEmails?: string[];
  discoveredPhones?: string[];
}): boolean {
  if (prospect.contactInvestigationAt) return false;
  if (prospect.status === 'DISMISSED') return false;
  const contactCount = (prospect.discoveredEmails?.length ?? 0) + (prospect.discoveredPhones?.length ?? 0);
  if (contactCount > 0) return false;
  return prospect.matchScore >= CONTACT_INVESTIGATION_MIN_SCORE;
}

export async function deepEnrichFrontierProspect(
  prospect: ProspectPoolItem,
  opts?: {
    productName?: string;
    fetchFn?: typeof fetch;
    dnsResolver?: BuyerDnsResolver;
    websiteReader?: BuyerWebsiteReader;
    deepseekWebTools?: DeepSeekWebTools;
    /** 模型原生联系方式提取器——语义理解层；缺席时各路径降级 regex 兜底 */
    contactExtractor?: BuyerContactExtractor;
    /** Stage-2 官网全文 AI 深度需求核实回调。 */
    qualifyWebsite?: (prospect: ProspectPoolItem, websiteExcerpt: string) => Promise<ProspectPoolItem>;
  },
): Promise<ProspectPoolItem> {
  const now = new Date().toISOString();
  const probe = await probeBuyerAuthoritativeSources({
    legalName: prospect.legalName,
    countryCode: prospect.countryCode,
    domain: prospect.domain ?? null,
    productName: opts?.productName,
    fetchFn: opts?.fetchFn,
    dnsResolver: opts?.dnsResolver,
    websiteReader: opts?.websiteReader,
    contactExtractor: opts?.contactExtractor,
  });

  const emails = new Set<string>(prospect.discoveredEmails ?? []);
  const phones = new Set<string>(prospect.discoveredPhones ?? []);

  // 结构化决策人采集：探针/提取器产出的「姓名+职位+联系方式」汇入列表——
  // 扁平 discoveredEmails 只保通道，人的维度（谁、什么职位）全靠本结构摆渡到入池。
  // 只收带姓名或职位的条目：纯通道地址与扁平列表信息等价，入池无增益。
  // 归并/封顶语义集中于 mergeProspectContacts（单事实源），此处只收集。
  const collectedContacts: ProspectDiscoveredContact[] = [];
  const pushStructuredContact = (entry: ProspectDiscoveredContact) => {
    if (!entry.name && !entry.role) return;
    collectedContacts.push(entry);
  };
  for (const c of probe.discoveredContacts) {
    if (c.email) {
      const em = c.email.toLowerCase();
      emails.add(em);
      if (!isMaskedOrFormatDocEmail(em))
        pushStructuredContact({
          kind: 'EMAIL',
          value: em,
          ...(c.name ? { name: c.name } : {}),
          ...(c.role ? { role: c.role } : {}),
          ...(c.sourceUrl ? { sourceUrl: c.sourceUrl } : {}),
        });
    }
    if (c.phone) {
      phones.add(c.phone);
      pushStructuredContact({
        kind: c.channelType === 'WHATSAPP' ? 'WHATSAPP' : 'PHONE',
        value: c.phone,
        ...(c.name ? { name: c.name } : {}),
        ...(c.role ? { role: c.role } : {}),
        ...(c.sourceUrl ? { sourceUrl: c.sourceUrl } : {}),
      });
    }
  }

  // 若官网直抓尚未拿到采购/商务专属邮箱、或需要 Stage-2 AI 读取官网正文做深度需求核实，调用 DeepSeek Fetch 提取正文与邮箱
  const effDomain = prospect.domain ?? cleanDomainHost(probe.entity.officialWebsite) ?? undefined;
  const isPurchasingEmail = (em: string) =>
    /^(procurement|purchasing|einkauf|buying|supply|sourcing|import|sales|vertrieb|trade|rfq|tender|vendor|b2b)/i.test(em);
  const hasDedicatedEmail = [...emails].some(isPurchasingEmail);
  let websiteExcerptForAi = [
    probe.entity.industryClassification,
    ...probe.supplierPortals.map((s) => `${s.label}: ${s.url}`),
    ...probe.recentNews.slice(0, 3).map((n) => n.title),
  ]
    .filter(Boolean)
    .join('\n');

  const mineSameDomainEmails = (text: string, domainHost: string) => {
    const normalized = text
      .replace(/\s*\[\s*at\s*\]\s*|\s*\(\s*at\s*\)\s*/gi, '@')
      .replace(/\s*\[\s*dot\s*\]\s*|\s*\(\s*dot\s*\)\s*/gi, '.');
    for (const m of normalized.matchAll(/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}\b/gi)) {
      const em = m[0].toLowerCase().replace(/^[./-]+|[./-]+$/g, '');
      const [local = '', host = ''] = em.split('@');
      if (
        local.length >= 2 &&
        (host === domainHost || host.endsWith('.' + domainHost)) &&
        !/^(?:hr|careers?|jobs?|recruit(?:ment|ing)?|bewerbung(?:en)?|karriere|stellen|rechnungen?|buchhaltung|datenschutz|impressum|billing|accounting|invoices?|accounts|empleo|rrhh|candidature|recrutement|comptabilite|tuyendung|tuyen-dung|tuyen(?:\s?)dung|nhansu|nhan-su|vieclam|viec-lam|ungtuyen|noreply|no-reply|donotreply|privacy|gdpr|legal|unsubscribe|mailer-daemon|postmaster|webmaster)(?:[._+-].*)?$/i.test(
          local,
        ) &&
        !/noreply|no-reply|donotreply|example\.|mailer-daemon/i.test(em) &&
        !/^(?:john[._]?doe|jane[._]?doe|doe|johnsmith|test|testuser|user|sample|demo)$/.test(local) &&
        !isMaskedOrFormatDocEmail(em)
      ) {
        emails.add(em);
        if (emails.size >= 6) break;
      }
    }
  };

  if (
    (!hasDedicatedEmail || emails.size < 2 || (opts?.qualifyWebsite && websiteExcerptForAi.length < 300)) &&
    effDomain &&
    opts?.deepseekWebTools
  ) {
    // 模型提取预算闸：deepseek fetch 路径最多 2 次 AI 调用——与 T2 探针的 3 次相互独立、各自闭环
    let fetchPathAiCalls = 2;
    const aiExtractInto = async (content: string, url: string): Promise<void> => {
      if (!opts?.contactExtractor || fetchPathAiCalls <= 0) return;
      // 节俭触发：regex 已拿够邮箱和电话时无需再花 token
      if (emails.size >= 2 && phones.size > 0) return;
      fetchPathAiCalls -= 1;
      const raw = await opts
        .contactExtractor({
          pageText: compressPageForExtraction(content),
          pageUrl: url,
          pageTitle: '',
          domain: effDomain,
        })
        .catch(() => null);
      if (!raw) return;
      for (const c of validateExtractedContacts(raw, content, effDomain)) {
        if (c.kind === 'EMAIL') {
          emails.add(c.value);
          pushStructuredContact({
            kind: 'EMAIL',
            value: c.value,
            ...(c.name ? { name: c.name } : {}),
            ...(c.role ? { role: c.role } : {}),
            sourceUrl: url,
          });
        } else if (c.kind === 'PHONE' || c.kind === 'ZALO' || c.kind === 'WHATSAPP') {
          phones.add(c.value);
          pushStructuredContact({
            kind: c.kind,
            value: c.value,
            ...(c.name ? { name: c.name } : {}),
            ...(c.role ? { role: c.role } : {}),
            sourceUrl: url,
          });
        }
      }
    };
    const targetUrl = probe.domainHealth?.resolvedUrl ?? prospect.websiteUrl ?? `https://${effDomain}`;
    const fetched = await opts.deepseekWebTools.fetchUrl(targetUrl).catch(() => null);
    const contactUrls = new Set<string>();
    if (fetched?.content) {
      websiteExcerptForAi = `${fetched.title ? `${fetched.title}\n` : ''}${fetched.content.slice(0, 3200)}\n${websiteExcerptForAi}`.trim();
      mineSameDomainEmails(fetched.content, effDomain);
      for (const ph of minePublicPhones(fetched.content)) phones.add(ph);
      await aiExtractInto(fetched.content, targetUrl);

      // 从首页正文中自动发现联系页 / 采购入口页链接（适配英语、阿语、德语、西语等企业站）
      for (const m of fetched.content.matchAll(/https?:\/\/[^\s)"'<>]+/gi)) {
        const u = m[0].replace(/[.,;]+$/, '');
        const uHost = cleanDomainHost(u);
        if (
          uHost &&
          (uHost === effDomain || uHost.endsWith('.' + effDomain)) &&
          /\/(?:contact|contact-us|contactus|procurement|supplier|vendor|purchasing|rfq|about|kontakt|contacto|impressum|lien-he|lienhe|en\/contact)/i.test(
            u,
          )
        ) {
          contactUrls.add(u);
          if (contactUrls.size >= 2) break;
        }
      }
    }

    // Layer A：抓取最多 2 个联系/采购子页面提取邮箱
    if (![...emails].some(isPurchasingEmail) && emails.size < 2) {
      if (contactUrls.size === 0) {
        contactUrls.add(`https://${effDomain}/contact-us`);
        contactUrls.add(`https://${effDomain}/contact`);
      }
      const subUrls = [...contactUrls].slice(0, 2);
      const subPages = await Promise.all(subUrls.map((u) => opts.deepseekWebTools!.fetchUrl(u).catch(() => null)));
      for (const [idx, page] of subPages.entries()) {
        if (!page?.content) continue;
        mineSameDomainEmails(page.content, effDomain);
        for (const ph of minePublicPhones(page.content)) phones.add(ph);
        await aiExtractInto(page.content, subUrls[idx] ?? targetUrl);
        if (websiteExcerptForAi.length < 2400) {
          websiteExcerptForAi = `${websiteExcerptForAi}\n${page.content.slice(0, 800)}`.trim();
        }
      }
    }

    // Layer B：若直抓官网仍未发现同域公开邮箱，用 DeepSeek 联网反查 "@domain" 公开商业邮箱（严格限定同域名，绝不凭空猜邮箱）
    if (emails.size === 0 || (![...emails].some(isPurchasingEmail) && emails.size < 2)) {
      const emailHits = await opts.deepseekWebTools
        .searchWeb({
          query: `"@${effDomain}" email OR contact OR sales OR procurement OR info`,
          count: 8,
          oriQuestion: `Find official public contact or procurement email addresses for ${effDomain}`,
          needContent: false,
        })
        .catch(() => []);
      for (const hit of emailHits) {
        mineSameDomainEmails(`${hit.title} ${hit.snippet} ${hit.summary}`, effDomain);
      }
    }
  }
  const sortedEmails = [...emails].sort((a, b) => Number(isPurchasingEmail(b)) - Number(isPurchasingEmail(a))).slice(0, 6);

  let authScore = 0;
  if (probe.entity.lei || probe.entity.registrationId) authScore += 40;
  else if (probe.entity.wikidataId || probe.entity.secCik) authScore += 25;
  if (probe.domainHealth?.mxHosts.length) authScore += 25;
  if (probe.domainHealth?.httpAlive) authScore += 15;
  if (probe.supplierPortals.length || emails.size) authScore += 15;
  if (probe.procurementSignals.length || probe.recentNews.length) authScore += 5;
  if (probe.entity.entityStatus === 'INACTIVE') authScore = Math.min(authScore, 15);

  const highestTier = probe.entity.sources.some((s) => s.tier === 'T1_OFFICIAL')
    ? 'T1_OFFICIAL'
    : probe.domainHealth?.mxHosts.length || probe.domainHealth?.httpAlive
      ? 'T2_FIRST_PARTY'
      : prospect.sourceTier;

  const baseEnriched: ProspectPoolItem = {
    ...prospect,
    legalName: probe.entity.officialLegalName || prospect.legalName,
    ...(effDomain ? { domain: effDomain } : {}),
    ...(probe.domainHealth?.resolvedUrl || probe.entity.officialWebsite
      ? { websiteUrl: probe.domainHealth?.resolvedUrl || probe.entity.officialWebsite }
      : {}),
    ...(probe.entity.lei ? { lei: probe.entity.lei } : {}),
    ...(probe.entity.registrationId ? { registrationId: probe.entity.registrationId } : {}),
    ...(probe.entity.legalAddress && !prospect.city ? { city: probe.entity.legalAddress.slice(0, 60) } : {}),
    sourceTier: highestTier,
    authorityScore: Math.max(prospect.authorityScore, Math.min(100, authScore)),
    mxVerified: probe.domainHealth ? probe.domainHealth.mxHosts.length > 0 : (prospect.mxVerified ?? null),
    httpAlive: probe.domainHealth ? probe.domainHealth.httpAlive : (prospect.httpAlive ?? null),
    ...(probe.domainHealth?.mailProvider ? { mailProvider: probe.domainHealth.mailProvider } : {}),
    ...(sortedEmails.length ? { discoveredEmails: sortedEmails } : {}),
    ...(phones.size ? { discoveredPhones: dedupePhonesByEquivalence([...phones]).slice(0, 4) } : {}),
    ...(mergeProspectContacts(collectedContacts, prospect.discoveredContacts).length
      ? { discoveredContacts: mergeProspectContacts(collectedContacts, prospect.discoveredContacts) }
      : {}),
    ...(probe.supplierPortals[0]?.url ? { supplierPortalUrl: probe.supplierPortals[0].url } : {}),
    status: prospect.status === 'PROMOTED' ? 'PROMOTED' : 'ENRICHED',
    enrichedAt: now,
  };

  if (opts?.qualifyWebsite && websiteExcerptForAi.trim().length >= 80) {
    return opts.qualifyWebsite(baseEnriched, websiteExcerptForAi).catch(() => baseEnriched);
  }
  return baseEnriched;
}
