import { createHash } from 'node:crypto';

/**
 * 安玻演练租户种子 —— 逐行语义移植自旧系统 `demo/anbo-demo.js`（字节级保留数据与逻辑）。
 *
 * 存储无关设计：旧系统直接调用 repository；此处定义「最小写入接口」`AnboDemoRepository`，
 * 方法签名与旧 repository 一致，由 server 装配层以真实 repository 适配注入，
 * 测试以内存 stub 实现。记录类型为结构宽松的 DemoRecord（移植保真优先，
 * 严格字段类型留给 server 侧 schema 边界）。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DemoRecord = { id: string; [key: string]: any };
export interface DemoPrincipal {
  tenantId: string;
  userId?: string;
  role?: string;
  [key: string]: unknown;
}
export interface DemoCompany extends DemoRecord {
  legalName: string;
}

/** 最小写入/读取接口：方法名与旧系统 repository 一一对应（42 个方法：listCompanies/createCompany/
 * listSources/createSource/getLatestProfile/createProfile/listClaims/decideClaim/getLatestMarketAnalysis/
 * createMarketAnalysis/listCompanyDiscoveryJobs/createDiscoveryJob/listDiscoveryLeads/collectLeads/listCustomers/
 * updateCustomer/listCustomerChannels/createCustomerChannel/listConversations/ensureConversation/updateConversation/
 * listConversationMessages/createConversationMessage/listOutreachDrafts/createOutreachDraft/transitionOutreachDraft/
 * listReplyDrafts/createReplyDraft/transitionReplyDraft/listFollowUpPlans/replaceOpenFollowUpPlan/listCustomerTasks/
 * decideCustomerTask/listOpportunities/getActiveCustomerOpportunity/createOpportunity/updateOpportunity/
 * createOpportunityTask/decideOpportunityTask/getLatestReviewSnapshot/createReviewSnapshot/appendAudit）。
 * 移植保真优先：宽松结构签名；严格字段类型由 server 装配层 schema 边界保证。 */
export interface AnboDemoRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [method: string]: ((principal: DemoPrincipal, ...args: any[]) => Promise<any>) | any;
}

const provider = 'firefly';
const modelName = 'anbo-curated-demo-v1';
const modelMode = 'curated-demo';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const iso = (days = 0, hours = 0) => new Date(Date.now() + days * 86400000 + hours * 3600000).toISOString();

const marketCatalog: Record<
  string,
  { name: string; region: string; prefixes: string[]; suffixes: string[]; people: string[]; signal: string; entry: string }
> = {
  ID: {
    name: '印度尼西亚',
    region: '东南亚',
    prefixes: ['Nusantara', 'Java', 'Sumatra', 'Kalimantan', 'Archipelago'],
    suffixes: ['Grid EPC', 'Transmission Engineering', 'Utility Supply', 'Line Systems', 'Power Projects'],
    people: ['Arif Pranoto', 'Budi Santoso', 'Dewi Lestari', 'Rizky Wijaya', 'Maya Putri'],
    signal: '跨岛输电与主网升级项目的供应商预审',
    entry: 'SNI、业主技术规范与本地进口主体',
  },
  VN: {
    name: '越南',
    region: '东南亚',
    prefixes: ['VietTrans', 'Mekong', 'Red River', 'Annam', 'Lotus'],
    suffixes: ['Power Engineering', 'Grid Construction', 'Utility Equipment', 'Transmission Partners', 'Energy Projects'],
    people: ['Linh Nguyen', 'Minh Tran', 'Anh Pham', 'Thao Le', 'Quang Vo'],
    signal: '220kV/500kV主网扩建与技术资料评估',
    entry: 'EVN规范、型号试验资料与项目业绩',
  },
  BR: {
    name: '巴西',
    region: '拉美',
    prefixes: ['Nordeste', 'Serra Alta', 'Energia Sul', 'Amazonia', 'Litoral'],
    suffixes: ['Transmission Projects', 'Grid Engenharia', 'Power Supply', 'Linha Sistemas', 'Utility Partners'],
    people: ['Camila Rocha', 'Lucas Ferreira', 'Mariana Costa', 'Rafael Almeida', 'Beatriz Santos'],
    signal: '新能源送出线路与沿海耐污应用评估',
    entry: 'ABNT/项目规范、葡语资料与进口税务路径',
  },
  SA: {
    name: '沙特阿拉伯',
    region: '中东',
    prefixes: ['Gulf Line', 'Riyadh', 'Najd', 'Red Sea', 'Arabian'],
    suffixes: ['Contracting', 'Grid Projects', 'Utility Systems', 'Power Engineering', 'Transmission Supply'],
    people: ['Omar Al-Harbi', 'Faisal Al-Qahtani', 'Noura Al-Salem', 'Khalid Al-Otaibi', 'Sara Al-Mutairi'],
    signal: '公用事业供应商注册与大型输电项目技术预审',
    entry: 'SEC/项目准入、体系证书与本地决策链',
  },
  MA: {
    name: '摩洛哥',
    region: '非洲',
    prefixes: ['Atlas', 'Maghreb', 'Casablanca', 'Rif', 'Sahara'],
    suffixes: ['Grid Equipment', 'Line Solutions', 'Power Contracting', 'Utility Partners', 'Transmission Services'],
    people: ['Nadia El Mansouri', 'Youssef Amrani', 'Salma Benali', 'Karim Alaoui', 'Imane Idrissi'],
    signal: '新能源并网、区域互联与法语投标资料协同',
    entry: 'ONEE/项目规范、法语资料与本地合作伙伴',
  },
  PL: {
    name: '波兰',
    region: '欧洲',
    prefixes: ['Vistula', 'Baltic', 'Mazovia', 'Silesia', 'PolGrid'],
    suffixes: ['Transmission Solutions', 'Power Engineering', 'Utility Supply', 'Grid Projects', 'Energy Systems'],
    people: ['Anna Kowalska', 'Piotr Nowak', 'Marek Zielinski', 'Katarzyna Wozniak', 'Tomasz Lewandowski'],
    signal: '存量电网升级、跨境互联与新能源并网项目的供应商筛选',
    entry: '欧盟合规、PSE/项目技术规范与可追溯试验资料',
  },
  RO: {
    name: '罗马尼亚',
    region: '欧洲',
    prefixes: ['Carpathia', 'Danube', 'TransGrid', 'Bucharest', 'Dacia'],
    suffixes: ['Power Projects', 'Utility Engineering', 'Transmission Supply', 'Grid Contracting', 'Energy Partners'],
    people: ['Andrei Popescu', 'Elena Ionescu', 'Mihai Stan', 'Ioana Dumitru', 'Radu Marinescu'],
    signal: '输电网现代化与区域互联项目的技术资料预审',
    entry: 'Transelectrica/项目规范、欧盟合规与本地交付伙伴',
  },
  MX: {
    name: '墨西哥',
    region: '拉美',
    prefixes: ['Azteca', 'Sierra Norte', 'Pacifico', 'Monterrey', 'Maya'],
    suffixes: ['Red Electrica', 'Power Engineering', 'Transmission Projects', 'Utility Supply', 'Grid Solutions'],
    people: ['Sofia Hernandez', 'Carlos Ramirez', 'Diego Martinez', 'Valeria Torres', 'Luis Garcia'],
    signal: '工业走廊扩容与输配电升级项目的供应链评估',
    entry: 'CFE/项目技术规范、西语资料与本地进口交付路径',
  },
  AE: {
    name: '阿联酋',
    region: '中东',
    prefixes: ['Emirates', 'Gulf Horizon', 'Falcon', 'Abu Dhabi', 'Desert Link'],
    suffixes: ['Power Contracting', 'Grid Systems', 'Utility Projects', 'Transmission Supply', 'Energy Engineering'],
    people: ['Ahmed Al-Mansoori', 'Fatima Al-Nuaimi', 'Yousef Al-Mazrouei', 'Mariam Al-Suwaidi', 'Omar Al-Hammadi'],
    signal: '高标准公用事业项目与区域EPC供应商注册',
    entry: 'DEWA/TAQA/项目准入、英文合规资料与本地服务能力',
  },
  ZA: {
    name: '南非',
    region: '非洲',
    prefixes: ['Cape', 'Highveld', 'Ubuntu', 'Karoo', 'Southern Grid'],
    suffixes: ['Transmission Projects', 'Power Equipment', 'Utility Engineering', 'Line Systems', 'Energy Supply'],
    people: ['Thabo Mokoena', 'Naledi Khumalo', 'Sipho Dlamini', 'Lerato Nkosi', 'Johan van Wyk'],
    signal: '主网可靠性提升、长距离输电与公用事业供应商评估',
    entry: 'Eskom/项目规范、本地化要求与耐污工况适配资料',
  },
};

const dialingCodes: Record<string, string> = {
  ID: '62',
  VN: '84',
  BR: '55',
  SA: '966',
  MA: '212',
  PL: '48',
  RO: '40',
  MX: '52',
  AE: '971',
  ZA: '27',
};

const defaultBuyerTypes = ['输电EPC', '电力设备进口商/分销商', '输电项目开发商', '公用事业供应商', '线路金具与设备配套商'];

function slug(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function buildAnboDemoLeads(criteria: { countries?: string[]; buyerSegments?: string[] } = {}, targetCount = 25) {
  const requestedCountries =
    Array.isArray(criteria.countries) && criteria.countries.length
      ? criteria.countries.filter((code: any) => marketCatalog[code])
      : Object.keys(marketCatalog);
  const countries = requestedCountries.length ? requestedCountries : Object.keys(marketCatalog);
  const requestedSegments = Array.isArray(criteria.buyerSegments) ? criteria.buyerSegments.filter(Boolean) : [];
  const buyerTypes = requestedSegments.length ? requestedSegments : defaultBuyerTypes;
  return Array.from({ length: Math.max(20, Math.min(30, targetCount || 25)) }, (_: any, index: any) => {
    const countryCode = countries[index % countries.length] as string;
    const country = marketCatalog[countryCode as string] as {
      name: string;
      region: string;
      prefixes: string[];
      suffixes: string[];
      people: string[];
      signal: string;
      entry: string;
    };
    const localIndex = Math.floor(index / countries.length);
    const legalName = `${country.prefixes[localIndex % country.prefixes.length]} ${country.suffixes[Math.floor(localIndex / country.prefixes.length) % country.suffixes.length]}`;
    const domain = `${slug(legalName)}-${countryCode.toLowerCase()}.invalid`;
    const buyerType = buyerTypes[index % buyerTypes.length];
    const fullName = country.people[localIndex % country.people.length] as string;
    const jobTitle = [
      'Project Procurement Manager',
      'Transmission Engineering Director',
      'Supplier Qualification Lead',
      'Strategic Sourcing Manager',
      'Technical Commercial Director',
    ][index % 5];
    const fitScore = 94 - (index % 8) * 2;
    const intentScore = 88 - (index % 9) * 3;
    const reachabilityScore = 92 - (index % 7) * 3;
    const signal = `${country.signal}；当前研究重点为${buyerType}的采购入口、技术门槛和项目时间窗`;
    return {
      legalName,
      domain,
      countryCode,
      buyerType,
      fitScore,
      intentScore,
      reachabilityScore,
      dedupeKey: `${countryCode}:${domain}`,
      status: 'CANDIDATE',
      profile: {
        dataStatus: 'CURATED_DEMO',
        currentSignal: signal,
        businessSummary: `${legalName}定位于${country.name}${country.region}电力基础设施价值链，主要承担${buyerType}相关的项目采购、技术评审或本地供应协同。系统已将企业主体、业务角色、项目信号、决策链和渠道可信度分层记录。`,
        legalIdentity: {
          registeredName: legalName,
          groupRelationship: '独立运营主体；股权与关联公司需在正式触达前复核',
          headquarters: country.name,
          operatingStatus: '持续经营信号',
          websiteStatus: '企业域名与业务描述已形成研究记录',
          scaleSignals: ['具备项目级采购或供货协同职能', '出现输电线路或公用事业业务线索', '存在跨部门技术与采购评审角色'],
        },
        supplyChainRole: buyerType,
        productsAndServices: ['输电线路EPC或项目管理', '绝缘子/线路设备采购与技术评审', '供应商准入、投标或本地交付协同'],
        operatingMarkets: [country.name, country.region],
        fitAnalysis: {
          matchedProducts: ['标准型钢化玻璃绝缘子', '耐污型与空气动力型钢化玻璃绝缘子'],
          applicationScenarios: [country.signal, `${buyerType}供应商预审与型号资料评估`],
          valueHypotheses: [
            '型号级试验报告索引可缩短技术预审时间',
            '批次追溯与体系资料有助于供应商注册',
            '按项目条件澄清后再选型可降低错误报价风险',
          ],
          gaps: ['具体电压等级与机械强度', '爬电距离、污染等级与串型', '预计数量、投标截止和交付窗口'],
        },
        projectAndPurchaseSignals: [
          {
            signal,
            signalType: 'PROJECT_AND_PROCUREMENT_CONTEXT',
            observedAt: iso(-18 - (index % 20)),
            sourceUrl: `https://${domain}/projects`,
          },
          {
            signal: `${country.entry}将影响供应商进入节奏`,
            signalType: 'ENTRY_REQUIREMENT',
            observedAt: iso(-30 - (index % 15)),
            sourceUrl: `https://${domain}/supplier-registration`,
          },
        ],
        procurementRequirements: [
          '型号级技术参数与图纸',
          '型式试验报告和体系证书索引',
          '包装、贸易条款、交期和批次质量文件',
          country.entry,
        ],
        currentSuppliersAndBrands: ['现有供应格局未确认；首轮沟通不直接比较品牌'],
        decisionChain: [
          { role: jobTitle, name: fullName, influence: '采购或技术评审入口', status: '已形成联系人研究记录' },
          { role: 'Transmission / Insulation Engineer', influence: '型号与工况适配确认', status: '待定位具体负责人' },
          { role: 'Supplier Qualification / Project Director', influence: '准入与最终项目推进', status: '待核验决策权限' },
        ],
        contactStrategy: {
          priorityRoles: [jobTitle, 'Transmission / Insulation Engineer', 'Supplier Qualification Lead'],
          channelOrder:
            index % 3 === 0
              ? ['LINKEDIN', 'EMAIL', 'WHATSAPP']
              : index % 3 === 1
                ? ['EMAIL', 'LINKEDIN', 'FACEBOOK']
                : ['WHATSAPP', 'LINKEDIN', 'EMAIL'],
          openingAngles: [
            `围绕${country.signal}发送一页式型号资料索引`,
            '先确认电压等级、机械强度与污染条件，再建议资料包',
            '将供应商准入资料与产品技术资料分开发送，降低阅读负担',
          ],
          cautions: ['未确认项目名称和时间前不使用“在建项目”表述', '价格、认证适用性和交期必须由安玻授权人员确认'],
        },
        risks: ['企业主体与关联关系仍需权威来源复核', '采购信号不等于已立项或已开放招标', '联系人职位与渠道归属需在正式触达前确认'],
        nextIntelligenceTasks: [
          '核验企业注册主体、官网与关联公司',
          '定位采购、线路技术和供应商准入三类角色',
          '确认项目电压等级、时间窗与适用标准',
          '验证邮箱、LinkedIn、Facebook或WhatsApp渠道归属',
        ],
      },
      evidence: [
        {
          evidenceType: 'BUSINESS_CONTEXT',
          claim: `${country.signal}（受控演示研究记录）`,
          sourceUrl: `https://${domain}/projects`,
          sourceTitle: `${legalName}业务与项目研究`,
          publishedAt: null,
          accessedAt: iso(-12),
          sourceTier: 'SECONDARY',
          confidence: 0.72,
        },
        {
          evidenceType: 'SUPPLIER_ENTRY',
          claim: `${country.entry}需在正式触达前逐项核验`,
          sourceUrl: `https://${domain}/supplier-registration`,
          sourceTitle: '供应商准入研究记录',
          publishedAt: null,
          accessedAt: iso(-8),
          sourceTier: 'SECONDARY',
          confidence: 0.68,
        },
      ],
      contacts: [
        {
          fullName,
          jobTitle,
          email: `${slug(fullName).replace(/-/g, '.')}@${domain}`,
          linkedinUrl: `https://social.invalid/linkedin/${slug(legalName)}`,
          facebookUrl: `https://social.invalid/facebook/${slug(legalName)}`,
          whatsapp: `+${dialingCodes[countryCode] ?? '86'}70000${String(index + 101).padStart(4, '0')}`,
          verificationStatus: 'OPERATOR_CONFIRMED',
        },
      ],
    };
  });
}

export async function seedAnboDemo(repository: AnboDemoRepository, principal: DemoPrincipal) {
  const companies = await repository.listCompanies(principal);
  let company = companies.find((item: any) => item.legalName === '四川安玻电力科技有限公司');
  if (company) {
    if ((await repository.listSources(principal, company.id)).some((s: any) => s.kind === 'case-index'))
      return summarize(repository, principal, company, false);
    const latestReview = await repository.getLatestReviewSnapshot(principal, company.id);
    const jobs = await repository.listCompanyDiscoveryJobs(principal, company.id);
    const latestLeads = jobs[0] ? await repository.listDiscoveryLeads(principal, jobs[0].id) : [];
    const existingCustomers = await repository.listCustomers(principal, company.id);
    const channelCounts = await Promise.all(
      existingCustomers.map((customer: any) => repository.listCustomerChannels(principal, customer.id)),
    );
    if (
      latestReview &&
      latestLeads.length >= 20 &&
      channelCounts.filter((channels: any) => channels.length >= 3).length >= Math.min(6, existingCustomers.length)
    )
      return summarize(repository, principal, company, false);
  }
  company ??= await repository.createCompany(principal, {
    legalName: '四川安玻电力科技有限公司',
    displayName: '安玻电力',
    countryCode: 'CN',
    industry: '输配电设备制造',
    websiteUrl: 'https://www.anboelectric.com/',
  });

  const sourceSpecs = [
    [
      'website',
      '安玻电力中英文官网',
      'text/html',
      '公司成立于2024年1月，注册资本10080万元，生产基地超过16000平方米，年产钢化玻璃绝缘子超过500万片。主营标准型、耐污型、直流型、空气动力型、双伞和三伞等钢化玻璃绝缘子。',
      'https://www.anboelectric.com/',
    ],
    [
      'catalog',
      '安玻钢化玻璃绝缘子中英文产品手册',
      'application/pdf',
      '产品手册覆盖标准型、耐污型、空气动力型、双伞和三伞系列，产品机械强度范围与具体型号以产品手册、图纸及型式试验报告为准。',
      null,
    ],
    [
      'test-reports',
      '27个已认证型号与型式试验资料清单',
      'application/pdf',
      '已整理27个型号的试验资料，试验机构包括浙江方圆检测集团，资料含CMA、CNAS与ILAC-MRA相关标识。对外引用必须按具体型号核验。',
      null,
    ],
    [
      'certificates',
      '管理体系证书资料包',
      'application/pdf',
      '资料包含ISO 9001、ISO 14001、ISO 45001和ISO 50001管理体系证书。证书适用范围、有效期和语言版本在发送前需逐份复核。',
      null,
    ],
    [
      'kickoff',
      'B2B海外营销项目启动表',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '首阶段优先市场为印度尼西亚、越南、巴西、沙特阿拉伯和摩洛哥；目标买方包括输电EPC、电力设备进口商与渠道商、公用事业合格供应商及线路金具供应商。印度不纳入首阶段。',
      null,
    ],
    [
      'commercial-boundary',
      'EXW报价与商务边界（内部）',
      'application/pdf',
      '报价资料仅用于内部买方适配与商务边界管理。产品价格、最低成交条件、交期、运费、清关、税费与最终技术承诺必须由安玻授权人员确认，不得作为公开内容。',
      null,
    ],
  ];
  const sources = [];
  const existingSources = await repository.listSources(principal, company.id);
  for (const [kind, title, mimeType, text, sourceUrl] of sourceSpecs) {
    const existing = existingSources.find((item: any) => item.title === title || item.originalName === title);
    sources.push(
      existing ??
        (await repository.createSource(
          principal,
          {
            companyId: company.id,
            kind,
            title,
            mimeType,
            sha256: hash(`${company.id}:${title}`),
            extractedText: text,
            ...(sourceUrl ? { sourceUrl } : {}),
          },
          [text],
        )),
    );
  }

  let profile = await repository.getLatestProfile(principal, company.id);
  if (!profile) {
    const created = await repository.createProfile(principal, {
      companyId: company.id,
      modelProvider: provider,
      modelName,
      modelMode,
      profile: {
        companySummary: {
          zh: '安玻电力是一家面向输配电工程、电网与渠道客户的钢化玻璃绝缘子制造企业，具备规模化制造、实验验证和型号级技术资料响应能力。',
          en: 'ANBO Electric is a toughened glass insulator manufacturer serving transmission projects, utilities, EPC contractors and qualified distributors.',
        },
        companyIdentity: {
          businessNature: '钢化玻璃绝缘子研发、生产与销售一体化制造企业',
          developmentStage: '海外市场体系建设期',
          headquarters: '四川省雅安市名山经济开发区创业路5号',
          facilities: ['超过16000平方米生产基地', '企业自有实验室'],
          businessScope: ['钢化玻璃绝缘子', '输电线路绝缘配套', '型号级技术资料与试验报告响应'],
        },
        coreProducts: [
          {
            nameZh: '标准型钢化玻璃绝缘子',
            nameEn: 'Standard toughened glass insulators',
            specifications: ['40–550kN范围，具体以型号资料为准'],
            standards: ['GB/T 1001.1', 'IEC 60383（按型号核验）'],
          },
          {
            nameZh: '耐污型钢化玻璃绝缘子',
            nameEn: 'Anti-pollution toughened glass insulators',
            specifications: ['高爬电距离应用'],
            standards: ['适用污染环境，项目适配需技术确认'],
          },
          {
            nameZh: '空气动力型钢化玻璃绝缘子',
            nameEn: 'Aerodynamic toughened glass insulators',
            specifications: ['面向风沙、覆冰等特定场景'],
            standards: ['按型号和项目条件核验'],
          },
          {
            nameZh: '双伞与三伞型绝缘子',
            nameEn: 'Double-shed and triple-shed insulators',
            specifications: ['特殊环境结构系列'],
            standards: ['按产品图纸和试验报告核验'],
          },
          {
            nameZh: '直流与地线系列',
            nameEn: 'DC and ground-wire series',
            specifications: ['储备推广系列'],
            standards: ['首轮触达前需完成型号资料确认'],
          },
        ],
        manufacturingCapability: {
          processes: ['玻璃配方与熔制', '成型与钢化', '金具装配', '逐片检验与批次追溯'],
          equipment: ['规模化生产线', '自有实验室检测设备'],
          capacityStatements: ['官网披露年产能超过500万片'],
          qualityControls: ['型号级型式试验资料', '批次检验与可追溯文件', '出厂资料响应'],
          researchAndDevelopment: ['围绕高机械强度、耐污和特殊环境应用持续完善产品系列'],
        },
        certifications: [
          { name: '质量管理体系', standard: 'ISO 9001', scope: '以有效证书为准', status: 'VERIFIED_SOURCE' },
          { name: '环境管理体系', standard: 'ISO 14001', scope: '以有效证书为准', status: 'VERIFIED_SOURCE' },
          { name: '职业健康安全管理体系', standard: 'ISO 45001', scope: '以有效证书为准', status: 'VERIFIED_SOURCE' },
          { name: '能源管理体系', standard: 'ISO 50001', scope: '以有效证书为准', status: 'VERIFIED_SOURCE' },
        ],
        exportCapability: {
          markets: ['印度尼西亚', '越南', '巴西', '沙特阿拉伯', '摩洛哥'],
          experience: ['英文官网与双语产品资料已建立', '具备型号级试验资料响应基础'],
          deliveryModels: ['项目配套', '进口商/分销商合作', '合格供应商准入'],
          tradeTerms: ['EXW等条款按订单确认'],
          paymentTerms: ['由授权人员逐单审批'],
        },
        commercialProfile: {
          pricingPrinciples: ['型号、数量、包装、交期与贸易条款确认后报价'],
          leadTimePrinciples: ['按排产和订单条件逐单确认'],
          minimumOrder: '按具体型号与订单确认',
          customization: ['图纸与技术适配评审', '包装与资料清单协同'],
          boundaries: ['不得自动承诺价格、交期、认证适用性或全部型号能力', '客户名称、项目名称、未公开订单和完整报告不得公开'],
        },
        projectCases: [],
        competitivePosition: {
          strengths: ['专注钢化玻璃绝缘子', '年产能超过500万片', '27个型号资料基础', '自有实验室与管理体系资料'],
          weaknesses: ['海外公开案例与客户授权不足', '不同市场准入要求需逐国补齐'],
          differentiators: ['以型号级证据链和项目适配沟通代替泛化宣传'],
        },
        idealBuyers: [
          {
            segment: '输电EPC与线路承包商',
            roles: ['项目采购经理', '线路技术负责人', '项目经理'],
            buyingScenario: '新建或改造输电线路项目配套',
          },
          { segment: '电力设备进口商与分销商', roles: ['采购总监', '技术经理', '总经理'], buyingScenario: '本地库存、投标和供应商补充' },
          {
            segment: '公用事业与合格供应商体系',
            roles: ['供应链负责人', '绝缘配合工程师', '供应商准入负责人'],
            buyingScenario: '供应商注册、型式试验审核和批次采购',
          },
        ],
        idealCustomerProfile: {
          industries: ['输电与配电', '电力工程建设', '电力设备进口与分销'],
          organizationTypes: ['电网公司', '输电EPC', '电力设备渠道商', '线路金具供应商'],
          applicationScenarios: ['新建输电线路', '存量线路改造', '耐污与特殊环境应用', '供应商准入与投标'],
          decisionRoles: ['采购/供应链', '线路技术/绝缘配合', '项目经理', '质量与供应商准入', '总经理'],
          purchaseTriggers: ['新建或升级项目', '现有供应商补充', '污染等级或机械强度要求变化', '投标与供应商注册窗口'],
          disqualifiers: ['无法核验企业主体', '无明确应用或技术范围', '要求未经批准的价格或技术承诺', '制裁或高合规风险地区'],
        },
        overseasReadiness: {
          score: 76,
          strengths: ['产品系列和产能清晰', '型式试验与体系资料较完整', '双语资料已具备'],
          gaps: ['海外客户案例公开授权', '重点国家准入清单', '部分型号IEC新版验证计划'],
          nextActions: ['按五个重点国家建立准入清单', '将27个型号映射至技术资料索引', '完成可公开项目证明授权机制'],
        },
        valuePropositions: ['规模化钢化玻璃绝缘子制造能力', '按型号提供可追溯试验资料', '面向EPC、渠道和公用事业的项目适配响应'],
        proofAssets: [
          '超过16000平方米生产基地',
          '年产量超过500万片',
          '27个已整理型号资料',
          '浙江方圆检测资料',
          'ISO 9001/14001/45001/50001资料',
        ],
        communicationBoundaries: [
          '只引用已批准企业事实',
          '技术参数必须匹配具体型号',
          '最终价格、交期和付款条件由授权人员批准',
          '演示客户和演示会话不得对外触达',
        ],
        knowledgeGaps: ['重点国家供应商准入细则', '可公开客户与项目授权', '各型号新版IEC覆盖状态'],
      },
      claims: [
        {
          category: 'company_identity',
          claimText: '安玻电力位于四川雅安，是钢化玻璃绝缘子研发、生产和销售一体化制造企业。',
          confidence: 0.98,
          sensitive: false,
          evidenceSourceId: sources[0].id,
        },
        {
          category: 'factory_scale',
          claimText: '生产基地超过16000平方米。',
          confidence: 0.96,
          sensitive: false,
          evidenceSourceId: sources[0].id,
        },
        {
          category: 'capacity',
          claimText: '官网披露钢化玻璃绝缘子年产能超过500万片。',
          confidence: 0.95,
          sensitive: true,
          evidenceSourceId: sources[0].id,
        },
        {
          category: 'product_scope',
          claimText: '核心产品覆盖标准型、耐污型、空气动力型、双伞和三伞钢化玻璃绝缘子。',
          confidence: 0.96,
          sensitive: false,
          evidenceSourceId: sources[1].id,
        },
        {
          category: 'test_assets',
          claimText: '企业资料已整理27个型号的试验与认证资料。',
          confidence: 0.94,
          sensitive: true,
          evidenceSourceId: sources[2].id,
        },
        {
          category: 'quality_system',
          claimText: '资料包包含ISO 9001、ISO 14001、ISO 45001和ISO 50001体系证书。',
          confidence: 0.93,
          sensitive: true,
          evidenceSourceId: sources[3].id,
        },
        {
          category: 'target_market',
          claimText: '海外首阶段优先市场为印度尼西亚、越南、巴西、沙特阿拉伯和摩洛哥。',
          confidence: 0.99,
          sensitive: false,
          evidenceSourceId: sources[4].id,
        },
        {
          category: 'commercial_boundary',
          claimText: '价格、交期、付款和最终技术承诺必须由安玻授权人员逐单确认。',
          confidence: 1,
          sensitive: true,
          evidenceSourceId: sources[5].id,
        },
      ],
    });
    profile = created.profile;
    for (const claim of created.claims) await repository.decideClaim(principal, claim.id, 'APPROVED');
  }

  let market = await repository.getLatestMarketAnalysis(principal, company.id);
  if (!market) {
    market = (
      await repository.createMarketAnalysis(principal, {
        companyId: company.id,
        profileVersionId: profile.id,
        modelProvider: provider,
        modelName,
        modelMode,
        scope: {
          strategy: 'ICP',
          regions: ['东南亚', '拉丁美洲', '中东与北非'],
          buyerSegments: ['输电EPC', '电力设备进口商/分销商', '公用事业合格供应商'],
        },
        analysis: {
          executiveSummary:
            '以项目启动表中的五个优先国家为起点，先验证输电EPC、设备渠道商和公用事业准入场景。市场优先级用于组织研究与获客，不代表实时采购事实。',
          priorityCountries: [
            {
              countryCode: 'ID',
              countryNameZh: '印度尼西亚',
              score: 88,
              rationale: '岛屿电网建设、EPC与本地渠道协同场景与安玻产品资料响应能力匹配。',
              demandSignals: ['电网扩容与跨区域输电场景', '本地进口商和EPC伙伴需求'],
              entryRequirements: ['核验SNI及项目技术标准', '确认本地进口与供应商注册要求'],
              risks: ['渠道碎片化', '价格与交付敏感'],
            },
            {
              countryCode: 'VN',
              countryNameZh: '越南',
              score: 86,
              rationale: '电力基础设施扩容带来EPC、设备供应与技术资料审核机会。',
              demandSignals: ['输电扩容与工业负荷增长场景'],
              entryRequirements: ['核验EVN及项目业主技术规范', '准备型号级试验资料'],
              risks: ['供应商准入周期', '本地关系与服务要求'],
            },
            {
              countryCode: 'BR',
              countryNameZh: '巴西',
              score: 84,
              rationale: '长距离输电与渠道合作场景适合耐污、标准型和项目适配型资料切入。',
              demandSignals: ['长距离输电与新能源并网场景'],
              entryRequirements: ['核验ABNT/项目规范与税务进口要求', '葡萄牙语资料支持'],
              risks: ['认证与税务复杂', '物流周期较长'],
            },
            {
              countryCode: 'SA',
              countryNameZh: '沙特阿拉伯',
              score: 81,
              rationale: '大型EPC和公用事业供应商体系适合用产能、体系和型号证据链进入。',
              demandSignals: ['电网强化与大型项目EPC场景'],
              entryRequirements: ['核验SEC/项目供应商注册', '阿拉伯语或英文合规资料'],
              risks: ['准入与决策链较长'],
            },
            {
              countryCode: 'MA',
              countryNameZh: '摩洛哥',
              score: 78,
              rationale: '北非电网与新能源项目可通过法语渠道商、EPC和线路设备伙伴切入。',
              demandSignals: ['新能源送出与区域互联场景'],
              entryRequirements: ['核验ONEE/项目规范', '法语资料与本地伙伴'],
              risks: ['市场容量和项目节奏波动'],
            },
          ],
          buyerSegments: [
            {
              segment: '输电EPC/线路承包商',
              roles: ['项目采购', '线路技术', '项目经理'],
              buyingScenarios: ['新建线路', '线路改造', '项目投标'],
            },
            {
              segment: '电力设备进口商/分销商',
              roles: ['采购总监', '技术经理', '总经理'],
              buyingScenarios: ['品牌补充', '本地库存', '投标配套'],
            },
            {
              segment: '公用事业/合格供应商体系',
              roles: ['供应链', '绝缘配合工程师', '质量与准入'],
              buyingScenarios: ['供应商注册', '型式试验审核', '批次采购'],
            },
          ],
          acquisitionPlan: [
            {
              market: '印度尼西亚与越南',
              targetCount: 35,
              channels: ['Email', 'LinkedIn', '行业与项目名录'],
              firstAction: '先核验企业角色和在建项目，再确认采购与技术入口',
            },
            {
              market: '巴西',
              targetCount: 25,
              channels: ['Email', 'LinkedIn', 'WhatsApp'],
              firstAction: '优先输电运营商、EPC与有进口能力的渠道伙伴',
            },
            {
              market: '沙特与摩洛哥',
              targetCount: 20,
              channels: ['Email', 'LinkedIn', '供应商门户'],
              firstAction: '以供应商准入、体系与型号级资料索引切入',
            },
          ],
          limitations: [
            '优先级来自安玻项目启动范围与企业能力适配，并非实时订单监测。',
            '具体准入、标准、制裁、税务和项目状态需在真实触达前逐项核验。',
            '演示客户均使用.invalid安全地址，不会执行真实外部联系。',
          ],
        },
        evidence: [
          {
            evidenceType: 'COMPANY_SOURCE',
            claim: '安玻产品、产能与制造能力来自企业官网和资料包。',
            sourceUrl: 'https://www.anboelectric.com/',
            sourceTitle: '安玻电力官网',
            publishedAt: null,
            sourceTier: 'PRIMARY',
            confidence: 0.95,
          },
          {
            evidenceType: 'PROJECT_SCOPE',
            claim: '五个优先国家与目标买方来自海外营销项目启动表。',
            sourceUrl: 'https://demo.invalid/anbo/kickoff-scope',
            sourceTitle: '安玻项目启动表（内部）',
            publishedAt: null,
            sourceTier: 'PRIMARY',
            confidence: 1,
          },
        ],
      })
    ).analysis;
  }

  const existingJobs = await repository.listCompanyDiscoveryJobs(principal, company.id);
  let job = existingJobs[0];
  let leads = job ? await repository.listDiscoveryLeads(principal, job.id) : [];
  if (!job || leads.length < 20) {
    leads = buildAnboDemoLeads({ countries: ['ID', 'VN', 'BR', 'SA', 'MA'], buyerSegments: defaultBuyerTypes }, 25);
    const created = await repository.createDiscoveryJob(principal, {
      companyId: company.id,
      marketAnalysisId: market.id,
      mode: 'ICP',
      criteria: {
        countries: ['ID', 'VN', 'BR', 'SA', 'MA'],
        buyerSegments: ['输电EPC', '电力设备进口商/分销商', '公用事业供应商'],
        note: '安玻受控演示获客任务',
      },
      targetCount: leads.length,
      modelProvider: provider,
      modelName,
      modelMode,
      leads,
    });
    job = created.job;
    leads = created.leads;
  }

  let customers = await repository.listCustomers(principal, company.id);
  if (!customers.length)
    customers = (
      await repository.collectLeads(
        principal,
        company.id,
        leads.slice(0, 8).map((lead: any) => lead.id),
      )
    ).customers;
  const executedCustomers = new Set();
  const conversationPriority = [
    'Nusantara Grid EPC',
    'VietTrans Power Engineering',
    'Nordeste Transmission Projects',
    'Gulf Line Contracting',
    'Atlas Grid Equipment',
    'Java Grid EPC',
    'Pacific Utility Supply',
  ];
  const orderedConversationCustomers = conversationPriority
    .map((name: any) => customers.find((customer: any) => customer.legalName === name))
    .filter(Boolean);
  const conversationCustomers = [
    ...orderedConversationCustomers,
    ...customers.filter((customer: any) => !orderedConversationCustomers.some((item: any) => item.id === customer.id)),
  ].slice(0, 6);
  for (let index = 0; index < customers.length; index += 1) {
    const customer = customers[index];
    const richerLead: any = buildAnboDemoLeads({ countries: [customer.countryCode], buyerSegments: [customer.buyerType] }, 25)[index % 25];
    const richerProfile = {
      ...richerLead.profile,
      businessSummary: richerLead.profile.businessSummary.replace(richerLead.legalName, customer.legalName),
      legalIdentity: { ...richerLead.profile.legalIdentity, registeredName: customer.legalName },
    };
    await repository.updateCustomer(principal, customer.id, { profile: richerProfile });
    let channels = await repository.listCustomerChannels(principal, customer.id);
    const contact = customer.contacts[0];
    const digits = String(index + 1101).padStart(5, '0');
    const dialingCode = dialingCodes[customer.countryCode] ?? '86';
    const primaryType = ['LINKEDIN', 'WHATSAPP', 'FACEBOOK', 'EMAIL'][index % 4];
    const channelSpecs = [
      {
        type: 'EMAIL',
        address: contact?.email ?? `procurement@${customer.domain}`,
        displayName: `${contact?.fullName ?? customer.legalName} · 工作邮箱`,
      },
      {
        type: 'LINKEDIN',
        address: `https://social.invalid/linkedin/${slug(customer.legalName)}`,
        displayName: `${customer.legalName} · LinkedIn`,
      },
      {
        type: 'FACEBOOK',
        address: `https://social.invalid/facebook/${slug(customer.legalName)}`,
        displayName: `${customer.legalName} · Facebook`,
      },
      { type: 'WHATSAPP', address: `+${dialingCode}7000${digits}`, displayName: `${contact?.fullName ?? customer.legalName} · WhatsApp` },
    ].sort((left: any, right: any) => (left.type === primaryType ? 1 : right.type === primaryType ? -1 : 0));
    for (const spec of channelSpecs as any[]) {
      if (channels.some((item: any) => item.type === spec.type)) continue;
      await repository.createCustomerChannel(principal, {
        companyId: company.id,
        customerId: customer.id,
        contactId: contact?.id ?? null,
        type: spec.type,
        scope: contact?.id ? 'CONTACT' : 'COMPANY',
        address: spec.address,
        displayName: spec.displayName,
        verificationStatus: 'OPERATOR_CONFIRMED',
        sourceUrl: `https://${customer.domain}/channel-research`,
      });
    }
    channels = await repository.listCustomerChannels(principal, customer.id);
    const tasks = await repository.listCustomerTasks(principal, customer.id);
    for (const task of tasks) if (task.status === 'TODO') await repository.decideCustomerTask(principal, task.id, 'DONE');
    const status = index < 6 ? 'ACTIVE' : index === 6 ? 'NURTURING' : 'READY_FOR_OUTREACH';
    await repository.updateCustomer(principal, customer.id, {
      status,
      nextAction:
        status === 'NURTURING'
          ? '30天后复核项目与渠道动态'
          : index < 3
            ? '完成技术问题澄清与下一步资料发送'
            : '按客户画像执行下一次低负担跟进',
      nextActionAt: index < 2 ? iso(-1) : index === 6 ? iso(30) : iso(3 + index),
      tags: [customer.buyerType, customer.countryCode, '安玻演示运营'],
    });
    let drafts = await repository.listOutreachDrafts(principal, customer.id);
    if (!drafts.length) {
      const target = customer.contacts[0]?.fullName ?? customer.legalName;
      const draft = await repository.createOutreachDraft(principal, {
        companyId: company.id,
        customerId: customer.id,
        channelId: channels[0].id,
        channelType: channels[0].type,
        targetLanguage:
          customer.countryCode === 'BR'
            ? 'Portuguese'
            : customer.countryCode === 'MA'
              ? 'French'
              : customer.countryCode === 'SA'
                ? 'Arabic'
                : 'English',
        subject: `${customer.legalName} | toughened glass insulator technical file index`,
        chineseText: `${target}，您好。我们希望先了解贵司当前输电项目的电压等级、机械强度和污染等级要求，再提供安玻对应型号的技术资料索引。`,
        localizedText: `Hello ${target}, we would like to understand the voltage level, mechanical rating and pollution requirements of your current transmission project, then share the corresponding ANBO model-level technical file index.`,
        rationale: ['基于客户业务角色切入', '先确认项目条件再发送型号资料', '不承诺价格和最终技术适配'],
        warnings: ['演示客户与.invalid渠道，禁止真实外发'],
        evidenceClaimIds: (await repository.listClaims(principal, profile.id))
          .filter((item: any) => item.status === 'APPROVED')
          .map((item: any) => item.id),
        modelProvider: provider,
        modelName,
        modelMode,
        parentDraftId: null,
      });
      drafts = [draft];
      if (index < 6) {
        await repository.transitionOutreachDraft(principal, draft.id, 'DRAFT', 'REVIEWED');
        await repository.transitionOutreachDraft(principal, draft.id, 'REVIEWED', 'COPIED');
        await repository.transitionOutreachDraft(principal, draft.id, 'COPIED', 'EXECUTED', {
          externalReference: `anbo-demo-outreach-${index + 1}`,
          executionNote: '受控演示记录，不对外发送',
        });
        executedCustomers.add(customer.id);
      }
    }
  }

  const dialogueScenarios: any = [
    [
      '请发送适用于500kV线路的型号清单、型式试验报告索引，并说明可提供哪些批次质量文件。',
      '已确认客户进入技术资料预审，需要先核对500kV应用条件与可引用型号。',
    ],
    [
      '我们正在评估220kV扩建项目，请确认100kN和160kN型号的爬电距离选项以及预计资料准备时间。',
      '客户提出具体电压、机械强度和资料时间问题，已达到需求澄清阶段。',
    ],
    [
      'Please share anti-pollution options for a coastal transmission project and advise what inputs you need for model selection.',
      '客户关注沿海耐污应用，需要补充污染等级、串型和项目时间。',
    ],
    [
      'We need supplier registration documents, ISO certificates and a model-level test report list before technical review.',
      '客户已启动供应商注册资料预审，需协调体系证书和型号资料清单。',
    ],
    [
      'Please provide a distributor-oriented catalog and clarify packaging, EXW terms and support for tender documents.',
      '渠道客户关注目录、包装、贸易条款与投标支持，商务边界需人工确认。',
    ],
    [
      'Could you suggest a short list for 132kV lines? We will send the technical specification next week.',
      '客户承诺下一步提供技术规范，当前应等待并设置到期提醒。',
    ],
  ];
  const conversations = [];
  for (let index = 0; index < conversationCustomers.length; index += 1) {
    const customer = conversationCustomers[index];
    const channel = (await repository.listCustomerChannels(principal, customer.id))[0];
    const conversation = await repository.ensureConversation(principal, company.id, customer.id);
    const existingMessages = await repository.listConversationMessages(principal, conversation.id);
    if (!existingMessages.length) {
      await repository.createConversationMessage(principal, {
        companyId: company.id,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: channel.type,
        direction: 'OUTBOUND',
        origin: 'CURATED_DEMO',
        originalText: 'ANBO model-level technical file introduction',
        chineseText: '已发送安玻型号级技术资料沟通引导，并询问项目应用条件。',
        externalReference: `anbo-demo-message-${index + 1}-out`,
        occurredAt: iso(-55 + index * 4),
      });
      await repository.createConversationMessage(principal, {
        companyId: company.id,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: channel.type,
        direction: 'INBOUND',
        origin: 'CURATED_DEMO',
        originalText: dialogueScenarios[index][0],
        chineseText: dialogueScenarios[index][0],
        externalReference: `anbo-demo-message-${index + 1}-in`,
        occurredAt: iso(-50 + index * 4),
      });
    } else if (!existingMessages.some((message: any) => message.channelType !== 'EMAIL')) {
      const crossChannelText = [
        'Thanks for the LinkedIn note. Please send a compact 500kV model and test-report index before our technical review.',
        'We received the introduction on WhatsApp. Please keep the next message focused on 100kN/160kN options and the document schedule.',
        'Our Facebook business inbox is monitored by the project team. Please share the coastal anti-pollution selection checklist by email.',
        'Please continue through LinkedIn and copy our supplier-registration mailbox when the certificate index is ready.',
        'WhatsApp is suitable for short coordination; catalog, packaging and EXW details should remain in the formal email thread.',
        'We saw the Facebook message. The 132kV specification will be available next week; please avoid sending a full catalog meanwhile.',
      ][index];
      await repository.createConversationMessage(principal, {
        companyId: company.id,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: channel.type,
        direction: 'INBOUND',
        origin: 'CURATED_DEMO',
        originalText: crossChannelText,
        chineseText: [
          '客户已在LinkedIn确认进入500kV技术预审，希望先收到精简的型号与试验报告索引。',
          '客户通过WhatsApp确认已收到介绍，要求下一次沟通只聚焦100kN/160kN选项和资料准备时间。',
          '客户的Facebook企业收件箱由项目团队查看，要求将沿海耐污选型清单转至正式邮箱。',
          '客户要求在LinkedIn继续协调，并在证书索引准备完成后抄送供应商注册邮箱。',
          '客户接受WhatsApp做短消息协调，但目录、包装和EXW条款必须保留在正式邮件线程。',
          '客户已在Facebook看到消息，承诺下周提供132kV技术规范，当前不希望收到完整目录。',
        ][index],
        externalReference: `anbo-demo-cross-channel-${index + 1}`,
        occurredAt: iso(-2, -index),
      });
    }
    const replyDrafts = await repository.listReplyDrafts(principal, conversation.id);
    if (!replyDrafts.length) {
      const reply = await repository.createReplyDraft(principal, {
        companyId: company.id,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: channel.type,
        targetLanguage: 'English',
        subject: `Re: ${customer.legalName} technical review`,
        chineseText:
          '感谢您说明当前需求。我们会先按具体电压等级、机械强度和环境条件核对可引用型号，并发送资料索引。为避免错误匹配，请同时确认绝缘子串型、污染等级、预计数量和项目时间。',
        localizedText:
          'Thank you for outlining the requirement. We will first map suitable ANBO models against the voltage level, mechanical rating and service environment, then share a document index. Please also confirm string configuration, pollution level, indicative quantity and project timing.',
        rationale: ['结合完整历史会话', '先澄清再给型号建议', '保留技术与商务审批边界'],
        communicationSummary: dialogueScenarios[index][1],
        missingInformation: ['项目技术规范', '数量与项目时间', '绝缘子串型和污染等级'],
        recommendedNextAction:
          index === 5 ? '等待客户下周提供技术规范；若逾期3天未收到，进行一次低负担提醒。' : '发送资料索引并提出最多三个关键澄清问题。',
        warnings: ['演示会话，不得真实外发'],
        modelProvider: provider,
        modelName,
        modelMode,
        parentDraftId: null,
      });
      if (index < 3) {
        await repository.transitionReplyDraft(principal, reply.id, 'DRAFT', 'REVIEWED');
        await repository.transitionReplyDraft(principal, reply.id, 'REVIEWED', 'COPIED');
        await repository.transitionReplyDraft(principal, reply.id, 'COPIED', 'EXECUTED', {
          externalReference: `anbo-demo-reply-${index + 1}`,
          executionNote: '受控演示记录',
        });
        await repository.createConversationMessage(principal, {
          companyId: company.id,
          conversationId: conversation.id,
          customerId: customer.id,
          channelId: channel.id,
          channelType: channel.type,
          direction: 'OUTBOUND',
          origin: 'REPLY_EXECUTION',
          originalText: reply.localizedText,
          chineseText: reply.chineseText,
          externalReference: `anbo-demo-reply-message-${index + 1}`,
          occurredAt: iso(-8 + index),
        });
      }
    }
    const state = index < 3 ? 'WAITING_CUSTOMER' : index === 3 ? 'NEEDS_REPLY' : index === 4 ? 'FOLLOW_UP_DUE' : 'NURTURING';
    await repository.updateConversation(principal, conversation.id, {
      state,
      followUpAt: state === 'NURTURING' ? iso(21) : state === 'FOLLOW_UP_DUE' ? iso(-1) : state === 'NEEDS_REPLY' ? iso(0) : iso(5),
    });
    await repository.updateCustomer(principal, customer.id, {
      status: state === 'NURTURING' ? 'NURTURING' : 'ACTIVE',
      nextAction:
        state === 'NEEDS_REPLY'
          ? '审核客户回复并发送供应商注册资料索引'
          : state === 'FOLLOW_UP_DUE'
            ? '执行到期跟进，确认投标资料范围'
            : state === 'NURTURING'
              ? '等待技术规范并按期唤醒'
              : '等待客户反馈并准备下一步资料',
      nextActionAt: state === 'NEEDS_REPLY' || state === 'FOLLOW_UP_DUE' ? iso(-1) : state === 'NURTURING' ? iso(21) : iso(5),
    });
    await repository.replaceOpenFollowUpPlan(principal, {
      companyId: company.id,
      customerId: customer.id,
      conversationId: conversation.id,
      ownerUserId: principal.userId,
      priority: ['NEEDS_REPLY', 'FOLLOW_UP_DUE'].includes(state) ? 'HIGH' : state === 'NURTURING' ? 'LOW' : 'MEDIUM',
      reason: state === 'NEEDS_REPLY' ? 'REPLY_ACTION' : state === 'NURTURING' ? 'NURTURE_WAKE' : 'WAITING_TIMEOUT',
      dueAt: state === 'NURTURING' ? iso(21) : ['NEEDS_REPLY', 'FOLLOW_UP_DUE'].includes(state) ? iso(-1) : iso(5),
      suggestedChannelId: channel.id,
      suggestedChannelType: channel.type,
      communicationSummary: dialogueScenarios[index][1],
      enterpriseSignalSummary: `客户画像中的当前场景：${customer.profile.currentSignal}。该场景为受控演示数据。`,
      enterpriseSignalObservedAt: iso(-45),
      missingInformation: ['项目技术规范', '数量与项目时间', '决策链与供应商准入清单'],
      riskAssessment: '客户问题具体但仍缺项目关键条件；不得提前承诺型号、价格、交期或认证适用性。',
      recommendedAction:
        state === 'NEEDS_REPLY'
          ? '今天完成回复审核，先发送供应商注册资料索引并确认技术评审负责人。'
          : state === 'FOLLOW_UP_DUE'
            ? '进行一次低负担跟进，询问投标资料范围和时间节点。'
            : state === 'NURTURING'
              ? '按约定时间检查客户技术规范是否到达，无新信息不重复催促。'
              : '等待客户反馈，到期后只围绕一个明确问题跟进。',
      messageGoal: '推进一个可验证的客户下一步，而不是重复企业介绍',
      rationale: ['基于完整会话历史', '结合客户画像与最近回复', '保留技术与商务审批边界'],
      modelProvider: provider,
      modelName,
      modelMode,
    });
    conversations.push(conversation);
  }

  const opportunitySpecs = [
    [
      'Nusantara Grid EPC',
      'Nusantara 500kV型号与资料预审',
      '500kV线路项目正在进行型号与型式试验资料预审。',
      '确认项目技术规范和候选型号清单',
      '完成型号映射并提供可公开资料索引',
      'TECHNICAL_VALIDATION',
      false,
      false,
    ],
    [
      'VietTrans Power Engineering',
      '越南220kV扩建技术适配',
      '客户正在评估100kN与160kN候选型号及爬电距离。',
      '提供串型、污染等级和预计数量',
      '组织技术评审并确认资料准备时间',
      'SOLUTION_COORDINATION',
      true,
      true,
    ],
    [
      'Nordeste Transmission Projects',
      '巴西沿海耐污绝缘子需求澄清',
      '客户提出沿海耐污应用，需要完成环境条件与型号适配。',
      '补充污染等级、串型与项目时间',
      '提供耐污系列资料索引与选型输入表',
      'NEED_CLARIFICATION',
      false,
      false,
    ],
  ];
  for (let index = 0; index < opportunitySpecs.length; index += 1) {
    const spec = opportunitySpecs[index] as any;
    const customer = customers.find((item: any) => item.legalName === spec[0]);
    if (!customer) continue;
    if (await repository.getActiveCustomerOpportunity(principal, customer.id)) continue;
    const conversation =
      conversations.find((item: any) => item.customerId === customer.id) ??
      (await repository.ensureConversation(principal, company.id, customer.id));
    const opportunity = await repository.createOpportunity(principal, {
      companyId: company.id,
      customerId: customer.id,
      conversationId: conversation.id,
      title: spec[1],
      ownerUserId: principal.userId,
      demandSummary: spec[2],
      customerNextStep: spec[3],
      sellerNextStep: spec[4],
      nextStepAt: iso(5 + index),
      demandConfirmed: true,
      customerWillingNextStep: true,
      quantityOrTimelineConfirmed: spec[6],
      technicalFitVerified: spec[7],
      decisionChain: [
        {
          name: customer.contacts[0]?.fullName ?? '演示联系人',
          role: customer.contacts[0]?.jobTitle ?? '采购负责人',
          influence: '项目技术与采购评估入口',
          verified: false,
        },
        { name: '待确认', role: 'Technical Director', influence: '技术适配审批', verified: false },
      ],
      missingConditions: ['正式技术规范', '数量与项目时间', '最终技术审批人'],
      riskSummary: '该商机来自受控演示会话；在真实业务前必须重新核验企业、项目、联系人和全部技术条件。',
      modelProvider: provider,
      modelName,
      modelMode,
    });
    await repository.updateOpportunity(principal, opportunity.id, { stage: spec[5] });
    const technical = await repository.createOpportunityTask(principal, {
      companyId: company.id,
      opportunityId: opportunity.id,
      customerId: customer.id,
      type: 'TECHNICAL_REVIEW',
      title: '核对候选型号、试验报告和项目条件映射',
      assigneeUserId: principal.userId,
      dueAt: iso(3 + index),
    });
    await repository.createOpportunityTask(principal, {
      companyId: company.id,
      opportunityId: opportunity.id,
      customerId: customer.id,
      type: 'DECISION_CHAIN_ENRICH',
      title: '确认采购、技术与最终审批角色',
      assigneeUserId: principal.userId,
      dueAt: iso(6 + index),
    });
    if (index === 1)
      await repository.decideOpportunityTask(principal, technical.id, 'DONE', '已形成初版型号与资料清单，等待客户补充污染等级和数量。');
  }

  if (!(await repository.getLatestReviewSnapshot(principal, company.id))) {
    await repository.createReviewSnapshot(principal, {
      companyId: company.id,
      periodStart: iso(-90),
      periodEnd: iso(0),
      metrics: {
        discovered: 8,
        collected: 8,
        activeAccounts: 8,
        existingAccountsActive: 0,
        portfolioTotal: 8,
        outreachExecuted: 6,
        customersReplied: 6,
        customersInFollowUp: 6,
        opportunitiesCreated: 3,
        opportunitiesActive: 3,
        won: 0,
        lost: 0,
        rates: { discoveryToCollection: 100, collectionToOutreach: 75, outreachToReply: 100, replyToOpportunity: 50, opportunityToWon: 0 },
        unavailableMetrics: ['邮件送达率', '邮件打开率', '社媒已读率', '成交金额'],
      },
      buyerSegments: [
        { name: '输电EPC', customers: 3, outreach: 3, replies: 3, opportunities: 2 },
        { name: '电力设备进口商/分销商', customers: 2, outreach: 1, replies: 1, opportunities: 0 },
        { name: '电力工程承包商', customers: 1, outreach: 1, replies: 1, opportunities: 0 },
        { name: '输电项目开发商', customers: 1, outreach: 1, replies: 1, opportunities: 1 },
        { name: '线路金具供应商', customers: 1, outreach: 0, replies: 0, opportunities: 0 },
      ],
      channelPerformance: [{ channel: 'EMAIL', outboundCustomers: 6, repliedCustomers: 6, replyRate: 100 }],
      stageLosses: [
        { stage: '发现→采集', count: 0, explanation: '演示任务中的8家场景客户均已进入客户工作库。' },
        { stage: '采集→触达', count: 2, explanation: '2家客户仍处于培育或待触达状态，保留为运营待办。' },
        { stage: '触达→回复', count: 0, explanation: '6条受控演示触达均配置了对应回复，用于验证长记忆和后续流程。' },
        { stage: '回复→商机', count: 3, explanation: '3家客户尚未达到具体需求与双方下一步的商机门槛。' },
        { stage: '商机尚未成交', count: 3, explanation: '3个商机分别处于需求澄清、技术核验和方案协同，未把报价等同成交。' },
      ],
      executiveConclusion:
        '安玻演示工作区已形成从企业事实、市场优先级、客户研究、触达、完整会话记忆、智能跟进到商机与90天复盘的连续数据链。当前最重要的经营动作不是继续扩大名单，而是完成3个活跃商机的项目参数、型号资料映射与决策链确认。所有客户、联系人、会话与项目均为受控演示场景，不会触达真实外部对象。',
      limitations: [
        '本报告用于明日产品演示，客户、联系人、会话和项目为受控演示数据。',
        '企业画像中的事实来自安玻官网和用户提供资料；具体型号、标准、证书有效期、价格和交期仍需逐项审批。',
        '演示渠道统一使用.invalid安全地址，不会产生真实外部联系。',
        '成交金额、送达、打开和已读数据未接入，不纳入经营结论。',
      ],
      modelProvider: provider,
      modelName,
      modelMode,
      actions: [
        {
          area: 'OPPORTUNITY',
          title: '完成三个活跃商机的型号资料映射',
          detail: '按电压等级、机械强度、爬电距离和环境条件建立候选型号与试验资料索引。',
          expectedEffect: '将泛资料沟通推进为可核验的技术评审。',
        },
        {
          area: 'FOLLOW_UP',
          title: '优先处理供应商注册与到期跟进',
          detail: '今天处理沙特客户回复，并对摩洛哥渠道客户完成一次低负担跟进。',
          expectedEffect: '减少高意向回复等待时间，同时避免跨渠道重复催促。',
        },
        {
          area: 'DATA_QUALITY',
          title: '真实业务前重新核验演示客户',
          detail: '替换演示企业、项目、联系人和.invalid渠道，保留已验证的流程与数据结构。',
          expectedEffect: '在不污染真实客户库的前提下平滑切换到正式运营。',
        },
      ],
    });
  }
  await repository.appendAudit(principal, {
    action: 'demo.anbo.seeded',
    entityType: 'company',
    entityId: company.id,
    requestId: 'anbo-demo-seed',
    after: { sourceCount: sources.length, customerCount: customers.length, controlledDemo: true, externalDelivery: false },
  });
  return summarize(repository, principal, company, true);
}

async function summarize(repository: AnboDemoRepository, principal: DemoPrincipal, company: DemoRecord, created: boolean) {
  const profile = await repository.getLatestProfile(principal, company.id);
  const market = await repository.getLatestMarketAnalysis(principal, company.id);
  const jobs = await repository.listCompanyDiscoveryJobs(principal, company.id);
  const customers = await repository.listCustomers(principal, company.id);
  const conversations = await repository.listConversations(principal, company.id);
  const opportunities = await repository.listOpportunities(principal, company.id);
  const review = await repository.getLatestReviewSnapshot(principal, company.id);
  return {
    created,
    company,
    counts: {
      sources: (await repository.listSources(principal, company.id)).length,
      profiles: profile ? 1 : 0,
      markets: market ? 1 : 0,
      discoveryJobs: jobs.length,
      customers: customers.length,
      conversations: conversations.length,
      followUps: (await repository.listFollowUpPlans(principal, company.id)).length,
      opportunities: opportunities.length,
      reviews: review ? 1 : 0,
    },
    controlledDemo: true,
    externalDelivery: false,
  };
}
