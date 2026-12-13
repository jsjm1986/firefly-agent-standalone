import { buyerTypeMatches } from '../market/buyer-segments.js';
/**
 * 安玻归档参考资料 —— 逐行语义移植自旧系统 `demo/anbo-reference.js`（审计修复补全）。
 *
 * 提供：WITS 归档市场与买方引用（referenceMarket/referenceBuyers）、归档资料/演练会话/报价准备
 * （prepareAnbo，幂等 + 同企业并发锁）、安玻空间判定（isAnboSpace）、训练商机连接（connectTrainingCase）。
 *
 * 【移植偏差说明】
 * 1. 旧文件在 postgres 下走 `quoteDB.quotationPostgres(repo.pool).createImmutable(input)` 直连 SQL；
 *    domain 层不接触连接池，统一调用 `repository.createQuoteVersion(input)` —— 两者同为
 *    「幂等键 + 请求哈希的不可变版本创建」，server 装配层可在其 repository 实现内部选择 SQL 路径。
 * 2. 旧文件在模块加载时读取 `process.env.FIREFLY_PRIVATE_TENANT_ID`；本层改为调用时读取，
 *    语义等价（环境变量运行期不变），便于测试注入。
 * 3. `FIREFLY_CASE_DATA_FILE` 覆盖逻辑原样保留：设置该环境变量时从指定文件读取案例数据，
 *    否则读取模块同目录的 anbo-case.json。
 */
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { directory, countriesInScope, withinScope, type MarketScope } from '../market/market-scope.js';
import { demo as demoQuote, snapshot as snapshotQuote } from '../trade/index.js';

// ---------------------------------------------------------------------------
// 案例数据与类型
// ---------------------------------------------------------------------------

interface CaseBuyer {
  publicEvidence?: boolean;
  legalName: string;
  countryCode: string;
  buyerType: string;
  summary: string;
  procurement?: string;
  chain?: string;
  signal?: string;
  source: string;
  links?: string[];
  contactPage?: string;
  asOf: string;
  domain?: string;
}

interface CaseEntry {
  id: string;
  name: string;
  countryCode: string;
  buyerType: string;
  domain?: string;
  researchBrief?: { fit?: string; chain?: string; question?: string };
}

interface CaseThread {
  accountId: string;
  channel: string;
  messages: Array<{ id: string; direction: string; time: string; text: string; zh?: string }>;
}

interface CaseDocument {
  group: string;
  name: string;
  hash: string;
  file: string;
  text?: string;
}

interface CaseData {
  market: {
    hs?: string;
    label?: string;
    snapshotDate?: string;
    source?: string;
    unit?: string;
    series: Array<{
      name: string;
      url: string;
      count?: number;
      data: Array<{ code: string; primaryValue: number; year?: number; partner?: string }>;
    }>;
  };
  models: unknown;
  buyers: CaseBuyer[];
  cases: CaseEntry[];
  threads: CaseThread[];
  documents: CaseDocument[];
  media?: unknown[];
  profile?: unknown;
}

// 与旧系统一致：模块加载时读取案例数据（env 覆盖优先）。
const caseData = JSON.parse(
  readFileSync(process.env.FIREFLY_CASE_DATA_FILE || new URL('./anbo-case.json', import.meta.url), 'utf8'),
) as CaseData;

// ---------------------------------------------------------------------------
// 安玻空间判定（auth/case-workspaces.js 语义）
// ---------------------------------------------------------------------------

export interface AnboPrincipal {
  tenantId: string;
  userId?: string;
  [key: string]: unknown;
}

const privateTenant = (): string | undefined => process.env.FIREFLY_PRIVATE_TENANT_ID;
export const privateCase = (p: AnboPrincipal | null | undefined): boolean => Boolean(privateTenant() && p?.tenantId === privateTenant());
const publicCase = (p: AnboPrincipal | null | undefined): boolean => p?.tenantId === 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
export const caseWorkspace = (p: AnboPrincipal | null | undefined): boolean => publicCase(p) || privateCase(p);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const isAnboSpace = (principal: AnboPrincipal | null | undefined, company: { legalName?: string } | null | undefined): boolean =>
  caseWorkspace(principal) && company?.legalName === '四川安玻电力科技有限公司';

export const industryReference = { market: caseData.market, models: caseData.models };
export const caseOriginals = caseData.documents;
export const companyMedia = caseData.media || [];

// ---------------------------------------------------------------------------
// 引用买方/市场构建
// ---------------------------------------------------------------------------

const versionKey = 'anbo-business-archive-2026-11-r1';
const signature = (s: string): string => createHash('sha256').update(s).digest('hex');
const nameOf = (code: string): string => directory.find((p) => p.code === code)?.name || code;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sourceEvidence = (title: string, url: string, claim: string, date: string | null): Record<string, any> =>
  // accessedAt/confidence 为 lead_evidence 非空列：档案证据的访问时间以调研截止日（asOf）为准，
  // 置信度按证据层级取确定性值——修复前缺省/null，真实 Postgres 落库必撞非空约束。
  ({
    evidenceType: 'ARCHIVE',
    sourceTitle: title,
    sourceUrl: url,
    claim,
    publishedAt: date,
    accessedAt: date,
    sourceTier: 'PRIMARY',
    confidence: 0.85,
  });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lead(
  a: CaseBuyer & { name?: string; researchBrief?: CaseEntry['researchBrief'] },
  simulation = false,
): {
  countryCode: string;
  legalName: string;
  buyerType: string;
  evidence: Array<Record<string, any>>;
  profile: Record<string, any>;
  [key: string]: any;
} {
  const urls = a.links || [];
  const evidence = urls.map((url) => ({
    ...sourceEvidence(a.source, url, a.summary, a.asOf + 'T00:00:00Z'),
    sourceTier: a.publicEvidence ? 'PRIMARY' : 'SECONDARY',
    confidence: a.publicEvidence ? 0.85 : 0.6,
  }));
  return {
    legalName: a.legalName,
    countryCode: a.countryCode,
    buyerType: a.buyerType,
    domain: a.domain || null,
    // 评分为确定性启发式——档案线索无人工评分，但 lead_companies 三列为 NOT NULL。
    // 由档案字段推导（调研丰富度/信号存在性/触达入口），同一买家恒同分，重放与 GREATEST 去重语义稳定；
    // 修复前为 null，真实 Postgres 下 archive-persist 必撞 fit_score 非空约束（旧系统同款潜伏 bug）。
    dedupeKey: signature('anbo-research:' + a.countryCode + ':' + a.legalName.toLowerCase()),
    fitScore: Math.min(95, 68 + ((a.procurement ? 1 : 0) + (a.chain ? 1 : 0) + (a.signal ? 1 : 0) + Math.min(urls.length, 3)) * 5),
    intentScore: a.signal ? 72 : 48,
    reachabilityScore: Math.min(94, 24 + (a.contactPage ? 40 : 0) + (a.domain ? 20 : 0) + (urls.length ? 10 : 0)),
    profile: {
      businessSummary: a.summary,
      supplyChainRole: a.buyerType,
      procurementRequirements: [a.procurement].filter(Boolean),
      decisionChain: a.chain ? [{ role: a.chain, verified: false }] : [],
      sourceType: simulation ? 'EXERCISE' : 'ARCHIVE',
      sourceLabel: a.source,
      asOf: a.asOf,
      contactPage: a.contactPage,
      sourceEvidence: evidence,
      fitAnalysis: { applicationScenarios: [a.summary] },
      projectAndPurchaseSignals: a.signal ? [{ signal: a.signal, sourceUrl: urls[0] || null, observedAt: a.asOf }] : [],
      risks: ['实际采购与项目状态需向买方核实'],
    },
    evidence,
    contacts: [],
  };
}

/** 引用买方线索形状（lead() 返回值）。 */
export type ReferenceLead = ReturnType<typeof lead>;

export function glassInsulatorArchiveScope(scope: { product?: unknown; hsCode?: string }): boolean {
  if (scope.hsCode && scope.hsCode !== '854610') return false;
  const product = typeof scope.product === 'string' ? scope.product.normalize('NFKC').trim().toLowerCase() : '';
  if (!product || product === '854610') return true;
  return (
    /玻璃|glass/.test(product) &&
    /绝缘子|insulator/.test(product) &&
    !/复合|composite|polymeric|陶瓷|瓷绝缘子|ceramic|porcelain/.test(product)
  );
}

export function referenceBuyers(
  criteria: MarketScope & { buyerSegments?: string[] },
  count: number,
  privateScope = false,
): ReferenceLead[] {
  const available = withinScope(
    caseData.buyers.filter((a) => privateScope || a.publicEvidence).map((a) => lead(a)),
    countriesInScope(criteria),
  );
  // buyerType 单数键兜底（同 countriesInScope 的 countryCode）：契约漂移曾导致分段过滤完全失效。
  const requested = criteria.buyerSegments?.length
    ? criteria.buyerSegments
    : typeof (criteria as Record<string, unknown>)['buyerType'] === 'string'
      ? [String((criteria as Record<string, unknown>)['buyerType'])]
      : [];
  return available
    .filter((buyer) => !requested.length || requested.some((type) => buyerTypeMatches(buyer.buyerType, type)))
    .slice(0, count);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function referenceMarket(scope: MarketScope & { buyerSegments?: string[] }, privateScope = false): Record<string, any> {
  const market = caseData.market;
  const series = market.series.find((s) => s.name === 'imports-2024') as CaseData['market']['series'][number];
  const allowed = countriesInScope(scope);
  const sorted = [...series.data].sort((a, b) => b.primaryValue - a.primaryValue);
  const prospects = referenceBuyers(scope, 1000, privateScope);
  const last = new Map(
    (market.series.find((s) => s.name === 'imports-2023') as CaseData['market']['series'][number]).data.map((r) => [
      r.code,
      r.primaryValue,
    ]),
  );
  const chinaSeries = market.series.find((s) => s.name === 'china-2024');
  const china = new Map((chinaSeries ? chinaSeries.data : []).map((r) => [r.code, r.primaryValue]));
  const priorityCountries = sorted
    .map((row, rank) => {
      const buyers = prospects.filter((b) => b.countryCode === row.code);
      const prior = last.get(row.code);
      const change = prior ? Math.round((row.primaryValue / prior - 1) * 1000) / 10 : null;
      const fromChina = china.get(row.code) ?? null;
      return {
        countryCode: row.code,
        countryNameZh: nameOf(row.code),
        score: Math.round((100 * (sorted.length - rank)) / sorted.length),
        amount: row.primaryValue,
        previous: prior ?? null,
        change,
        fromChina,
        chinaShare: fromChina !== null && row.primaryValue > 0 ? Math.round((fromChina / row.primaryValue) * 1000) / 10 : null,
        rationale:
          '2024 年 HS 854610 报告进口额 ' +
          row.primaryValue.toLocaleString('zh-CN') +
          ' 美元。' +
          (change !== null ? '与 2023 年相比' + (change >= 0 ? '增加 ' : '减少 ') + Math.abs(change) + '%。' : ''),
        demandSignals: ['WITS 历史进口统计；具体买方采购时间待核实。'],
        entryRequirements: buyers
          .slice(0, 3)
          .map((b) => b.legalName + ' · ' + ((b.profile['procurementRequirements'] as string[])[0] || '供应商准入路径待核实')),
        buyerReferences: buyers.map((b) => ({ name: b.legalName, type: b.buyerType, url: b.evidence[0]?.['sourceUrl'] || null })),
        risks: ['统计覆盖整个税目，不能推断单个型号或企业的采购量。'],
      };
    })
    .filter((r) => !allowed || allowed.has(r.countryCode));
  const buyers = prospects;
  return {
    analysis: {
      executiveSummary:
        '按 2024 年玻璃制绝缘子（HS 854610）实际报告进口额排列。覆盖 ' + priorityCountries.length + ' 个有数据的国家和地区。',
      priorityCountries,
      buyerSegments: [...new Set(buyers.map((b) => b.buyerType))].map((segment) => ({ segment, roles: [], buyingScenarios: [] })),
      acquisitionPlan: [],
      limitations: [
        '分数是全球报告经济体进口额的相对排位。所选范围没有记录时保留空白。',
        '这是一份历史贸易快照，研究新产品或不同期间请使用联网研究。',
      ],
    },
    evidence: market.series.map((s) => ({
      ...sourceEvidence('世界银行 WITS · ' + s.name, s.url, '玻璃制绝缘子 HS 854610；原表千美元，已换算为美元。', null),
      confidence: 1,
    })),
  };
}

// ---------------------------------------------------------------------------
// 文本分块（lib/chunk.js 逐行移植，模块私有 —— 归档资料入库时使用）
// ---------------------------------------------------------------------------

function chunkText(text: string, maxChars = 3_000): string[] {
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (!normalized) return [];
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      if (current) chunks.push(current);
      current = '';
      for (let start = 0; start < paragraph.length; start += maxChars) {
        chunks.push(paragraph.slice(start, start + maxChars));
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > maxChars) {
      chunks.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// ---------------------------------------------------------------------------
// prepareAnbo —— 归档资料/演练会话/报价准备（幂等 + 并发锁）
// ---------------------------------------------------------------------------

/**
 * prepareAnbo 依赖的存储契约：方法名与旧系统 repository 一一对应。
 * 移植保真优先，宽松结构签名；严格字段类型由 server 装配层 schema 边界保证。
 */
export interface AnboReferenceRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [method: string]: ((principal: AnboPrincipal, ...args: any[]) => Promise<any>) | any;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const locks = new Map<string, Promise<any>>();

/**
 * 安玻空间准备（幂等）：
 * - 非安玻空间直接返回 { enabled: false }；
 * - 同企业并发调用共享同一在途 Promise（locks 锁）；
 * - 以 sha256(versionKey) 的 case-index 资料为幂等锚点，已存在时（私有空间）只补训练商机；
 * - 归档市场分析、演练获客任务、演练会话/记忆、AN-S01 报价快照、公开市场归档任务逐项幂等创建。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function prepareAnbo(
  repository: AnboReferenceRepository,
  user: AnboPrincipal,
  company: { id: string; legalName: string; [key: string]: any },
): Promise<any> {
  if (!isAnboSpace(user, company)) return { enabled: false };
  if (locks.has(company.id)) return locks.get(company.id);
  const work = prepare(repository, user, company).finally(() => locks.delete(company.id));
  locks.set(company.id, work);
  return work;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function prepare(
  repo: AnboReferenceRepository,
  p: AnboPrincipal,
  company: { id: string; legalName: string; [key: string]: any },
): Promise<any> {
  const companyId = company.id;
  const sources = await repo.listSources(p, companyId);
  const registered = new Set(sources.map((source: { sha256: string }) => source.sha256));
  const mime: Record<string, string> = {
    pdf: 'application/pdf',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    csv: 'text/csv',
  };
  for (const d of privateCase(p) ? caseData.documents : []) {
    if (registered.has(d.hash)) continue;
    const excerpt = d.text || '原件 ' + d.name + '。扫描资料需核对原件。';
    await repo.createSource(
      p,
      {
        companyId,
        kind: d.group,
        title: d.name,
        sha256: d.hash,
        mimeType: mime[d.file.split('.').pop() ?? ''] || 'application/octet-stream',
        storageKey: 'anbo:' + d.file,
        extractedText: excerpt,
      },
      ['客户研究', '项目与报价'].includes(d.group) ? [] : chunkText(excerpt),
    );
  }
  if (registered.has(signature(versionKey))) {
    if (privateCase(p)) await connectTrainingCase(repo, p, companyId);
    return { enabled: true };
  }
  const profile = await repo.getLatestProfile(p, companyId);
  if (!profile) return { enabled: true };
  const all = await repo.listMarketAnalyses(p, companyId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let market = all.find((r: any) => r.modelName === versionKey);
  if (!market) {
    const scope = { product: '盘形悬式钢化玻璃绝缘子', regions: ['全球'], strategy: 'BROAD', studyPeriod: '2023–2024', buyerSegments: [] };
    const content = referenceMarket(scope, privateCase(p));
    market = (
      await repo.createMarketAnalysis(p, {
        companyId,
        profileVersionId: profile.id,
        scope,
        modelProvider: 'archive',
        modelName: versionKey,
        modelMode: 'archived-public',
        ...content,
      })
    ).analysis;
  }
  const jobs = await repo.listCompanyDiscoveryJobs(p, companyId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let exercise = jobs.find((job: any) => job.modelName === versionKey + '-cases');
  if (!exercise) {
    const leads = caseData.cases.map((c) =>
      lead(
        {
          legalName: c.name,
          countryCode: c.countryCode,
          buyerType: c.buyerType,
          domain: c.domain?.endsWith('.invalid') ? c.domain : c.id.toLowerCase() + '.invalid',
          source: '安玻业务演练',
          summary: c.researchBrief?.fit || c.name,
          chain: c.researchBrief?.chain,
          asOf: '2026-11-06',
        } as CaseBuyer,
        true,
      ),
    );
    exercise = (
      await repo.createDiscoveryJob(p, {
        companyId,
        marketAnalysisId: market.id,
        mode: 'ICP',
        criteria: { exercise: true },
        targetCount: leads.length,
        modelProvider: 'archive',
        modelMode: 'curated-demo',
        modelName: versionKey + '-cases',
        leads,
      })
    ).job;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const exerciseLeads = await repo.listDiscoveryLeads(p, exercise.id);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const accounts = await repo.collectLeads(
    p,
    companyId,
    exerciseLeads.map((a: any) => a.id),
  );
  const translations: Record<string, string> = {
    'AN-S01':
      '500 kV 线路项目需 600 片 210 kN 长爬距玻璃绝缘子，拟作为指定品牌替代。请提供图纸和型式试验报告供技术评审，并报马来西亚 CIF 价格。',
    'AN-S02': '进入框架供应商评审前，请提供至少十年玻璃绝缘子制造经验、供货业绩及独立型式试验报告。这是一项审查要求。',
    'AN-S03': '正在评审 160 kN 玻璃绝缘子，请确认随样品提供的图纸和试验报告版本。工程团队尚未批准，下周会发测试方案。',
    'AN-S04': '贵方参考价高于备选方案。比较条件为 120 kN、2000 片、FOB 上海，请确认是否含出口包装及检验。',
    'AN-S05': '220 kV 线路项目已延期。请暂停报价至下一季度，采购量尚未确定。',
  };
  for (const c of caseData.cases) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const customer = accounts.customers.find((a: any) => a.legalName === c.name);
    const history = caseData.threads.find((t) => t.accountId === c.id);
    if (!customer || !history) continue;
    const channel = await repo.createCustomerChannel(p, {
      companyId,
      customerId: customer.id,
      scope: 'COMPANY',
      contactId: null,
      type: history.channel.toUpperCase(),
      address: history.channel === 'Email' ? 'case@' + customer.domain : 'exercise:' + c.id,
      displayName: '演练渠道',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const conv = await repo.ensureConversation(p, companyId, customer.id);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let lastInbound: any;
    for (const m of history.messages) {
      const saved = await repo.createConversationMessage(p, {
        companyId,
        customerId: customer.id,
        conversationId: conv.id,
        channelId: channel.id,
        channelType: channel.type,
        direction: m.direction === 'in' ? 'INBOUND' : 'OUTBOUND',
        origin: 'MANUAL_IMPORT',
        occurredAt: new Date(m.time).toISOString(),
        originalText: m.text,
        chineseText:
          m.zh || (m.direction === 'in' ? translations[c.id] : '感谢讨论输电线路需求，请提供项目规范和采购流程，以便准备针对性的资料。'),
        externalReference: 'anbo-exercise:' + m.id,
      });
      if (m.direction === 'in') lastInbound = saved;
    }
    const current = await repo.getCustomer(p, customer.id);
    if (lastInbound && !current.profile.communicationMemory?.length) {
      await repo.createCustomerMemory(
        p,
        customer.id,
        {
          key: 'anbo-case:' + c.id,
          kind: c.id === 'AN-S03' ? '客户承诺' : c.id === 'AN-S05' ? '采购周期' : '需求',
          text: translations[c.id],
          sourceMessageId: lastInbound.id,
          author: p.userId,
        },
        0,
      );
    }
    if (c.id === 'AN-S01') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const args = demoQuote() as any;
      args.customerId = customer.id;
      args.goods[0].description = '210 kN 玻璃绝缘子 · 商务核算演练，技术适配待审';
      const key = 'anbo-case-math-2026-v1';
      const now = new Date().toISOString();
      const candidate = snapshotQuote(args, {
        id: randomUUID(),
        workspaceId: companyId,
        now,
        seller: { name: company.legalName },
        customer: { id: customer.id, name: customer.legalName, country: c.countryCode },
      });
      const input = { tenantId: p.tenantId, companyId, actorId: p.userId, idempotencyKey: key, requestHash: signature(key), candidate };
      // 【移植偏差】旧系统 postgres 下走 quoteDB 直连 SQL；domain 层统一 createQuoteVersion，语义同为幂等不可变版本创建。
      await repo.createQuoteVersion(input);
    }
    if (customer.status === 'VERIFYING')
      await repo.updateCustomer(p, customer.id, { status: 'ACTIVE', nextAction: c.researchBrief?.question || '核对客户要求，准备回复' });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!jobs.some((job: any) => job.modelName === versionKey)) {
    const leads = referenceBuyers({}, 1000, privateCase(p));
    await repo.createDiscoveryJob(p, {
      companyId,
      marketAnalysisId: market.id,
      mode: 'BROAD',
      criteria: { product: '钢化玻璃绝缘子', regions: ['全球'] },
      targetCount: leads.length,
      modelProvider: 'archive',
      modelMode: 'archived-public',
      modelName: versionKey,
      leads,
    });
  }
  await repo.createSource(
    p,
    {
      companyId,
      kind: 'case-index',
      title: privateCase(p) ? '安玻资料索引 · ' + caseData.documents.length + ' 份原件' : '安玻公开案例索引',
      sha256: signature(versionKey),
      mimeType: 'text/plain',
      extractedText: '已按文件内容合并重复资料。',
    },
    [],
  );
  return {
    enabled: true,
    documents: privateCase(p) ? caseData.documents.length : 0,
    buyers: referenceBuyers({}, 1000, privateCase(p)).length,
    cases: caseData.cases.length,
  };
}

/**
 * 训练商机连接（旧文件内部函数，按审计要求导出）：
 * 找到马来西亚演练客户（EXERCISE 画像 + .invalid 域），若尚无商机且会话中存在
 * 11 月 24 日技术评审承诺消息，则创建演练商机。幂等：已有商机或缺少承诺消息时直接返回。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function connectTrainingCase(repo: AnboReferenceRepository, user: AnboPrincipal, companyId: string): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sample = (await repo.listCustomers(user, companyId)).find(
    (c: any) => c.countryCode === 'MY' && c.profile?.sourceType === 'EXERCISE' && c.domain?.endsWith('.invalid'),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!sample || (await repo.listOpportunities(user, companyId)).some((o: any) => o.customerId === sample.id)) return;
  const conversation = await repo.getCustomerConversation(user, sample.id);
  if (!conversation) return;
  const messages = await repo.listConversationMessages(user, conversation.id);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const commitment = messages.find(
    (m: any) =>
      m.direction === 'INBOUND' &&
      m.externalReference === 'anbo-exercise:my-technical-review-inbound' &&
      m.originalText.includes('24 November'),
  );
  if (!commitment) return;
  await repo.createOpportunity(user, {
    companyId,
    customerId: sample.id,
    conversationId: conversation.id,
    ownerUserId: user.userId,
    title: '演练 · 马来西亚 500 kV 线路替代型号技术评审',
    demandSummary: '演练询价涉及 600 片 210 kN 长爬距玻璃绝缘子，CIF 巴生港。',
    customerNextStep: '线路工程团队在 11 月 24 日评审并回复意见。',
    sellerNextStep: '11 月 23 日前核对技术资料并准备图纸和型式试验索引。',
    nextStepAt: '2026-11-23T02:00:00.000Z',
    demandConfirmed: true,
    customerWillingNextStep: true,
    quantityOrTimelineConfirmed: true,
    technicalFitVerified: false,
    decisionChain: [
      { role: '线路工程团队', influence: '技术评审', verified: false },
      { role: '项目业主', influence: '最终替代审批', verified: false },
    ],
    missingConditions: ['项目技术规范', '待匹配图纸和试验报告', '业主书面批准'],
    riskSummary: '演练业务记录，全部商务与技术条件仅供练习。',
    modelProvider: 'archive',
    modelName: 'anbo-training-technical-review',
    modelMode: 'curated-demo',
  });
}
