/**
 * 调查能力工具集（重构计划 4.5 表，阶段 1.1）。
 *
 * 架构定位：认知归 Harness 循环，能力归工具，约束归后端。
 * 本模块实现 12 个 investigate_* 工具，后端强制约束：
 * - 证据逐字锚定：register_candidate 的 evidenceQuote 必须是本调查实际检索/抓取材料的逐字切片
 *   （证据缓存随 INVESTIGATION 记录持久化，搜索摘要与抓取正文分kind入账），伪造/转述/编造即拒；
 * - 信息源机械拦截：ratsinfo/gremien 系市政议事系统、新闻媒体、黄页目录、政府纯门户永不进候选池；
 * - 域名/名称去重：pool 内已有非排除项即拒重复登记；
 * - 租户隔离：全部读写经 principal 作用域仓储。
 *
 * 证据纪律：investigate_supply_chain 等 AI 衍生情报标注「线索非证据」，
 * 不进证据缓存——候选登记的引文必须锚定一手材料（搜索摘要/抓取原文）。
 */
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import type { ProspectDiscoveredContact, ToolDefinition } from '@firefly/shared';
import {
  dedupePhonesByEquivalence,
  phonesEquivalent,
  mergeProspectContacts,
  createPublicProcurement,
  type ProcurementLookup,
} from '@firefly/domain';
import { FakeChatProvider, type ChatProvider } from '@firefly/harness';
import { isVerbatimAnchor, normalizeForAnchor } from '../workflows/evidence-anchor.js';
import type { Principal, Repository } from '../db/types.js';
import type { ServerToolContext } from './index.js';

export const INVESTIGATION_KIND = 'INVESTIGATION';
const EVIDENCE_CACHE_LIMIT = 40;
const PAGE_EXCERPT_LIMIT = 3500;

// ---------- 调查运行状态模型（workspace record） ----------

export type InvestigationHypothesis = {
  id: string;
  statement: string;
  rationale: string;
  status: 'OPEN' | 'CONFIRMED' | 'REFUTED' | 'ABANDONED';
  deathReason?: string;
};
export type InvestigationDirection = {
  id: string;
  label: string;
  rationale: string;
  status: 'OPEN' | 'ACTIVE' | 'EXHAUSTED' | 'ABANDONED';
  priority: number;
};
export type InvestigationPlan = {
  hypotheses: InvestigationHypothesis[];
  directions: InvestigationDirection[];
  note?: string;
  updatedAt: string;
};
export type InvestigationSource = {
  id: string;
  url: string;
  domain?: string;
  title: string;
  sourceType: string;
  leads: string[];
  note?: string;
  registeredAt: string;
};
export type InvestigationGap = { id: string; statement: string; reason: string; registeredAt: string };

/**
 * 持久化资格研判记录（批次 B · 执行方案 4.2）——「研判过」成为可验证事实：
 * 绑定调查、主体、证据版本与获取时间；register_candidate 只引用研判 ID，
 * verdict/matchScore 禁止调用方自报——零研判不能产生高分。
 */
export type QualificationRecord = {
  id: string;
  legalName: string;
  domain: string;
  verdict: string;
  matchScore: number;
  dimensions: Record<string, { value: string; evidence: string }>;
  demandReason: string;
  outreachAngle: string;
  evidenceQuote: string;
  /** 引文逐字锚定状态——false 时需求依据作废（诚实空缺），仍系合法研判记录。 */
  anchored: boolean;
  usedAi: boolean;
  qualifiedAt: string;
};
export type EvidenceCacheEntry = {
  url: string;
  title: string;
  excerpt: string;
  kind: 'search_snippet' | 'page';
  fetchedAt: string;
};
export type InvestigationSufficiency = {
  checklist: {
    directionsCoverage: string;
    evidenceQuality: string;
    gapsDeclared: boolean;
    deathRecorded: boolean;
  };
  summary: string;
  declaredAt: string;
};
export type InvestigationData = {
  schemaVersion: 1;
  goal: string;
  scope: { countryCode?: string; productName?: string; industryLabel?: string };
  /** 候选池连续性键（CC::product）——与勘探管道共享 PROSPECT_POOL，去重跨调查累积。 */
  frontierKey: string;
  status: 'RUNNING' | 'COMPLETED' | 'EXHAUSTED' | 'PAUSED' | 'FAILED';
  /** 升级通道元数据：管线穷尽自动 spawn 时记录来源——终态扫描器据此回写池条目诚实闭环。 */
  autoTrigger?: { kind: 'contact-enrichment'; prospectId: string; frontierKey: string };
  /** 终态扫描器池条目回写已执行标记——一轮即止，防每扫描周期重复读池。 */
  outcomeWrittenAt?: string;
  plan: InvestigationPlan | null;
  qualifications: QualificationRecord[];
  sources: InvestigationSource[];
  gaps: InvestigationGap[];
  sufficiency: InvestigationSufficiency | null;
  counters: {
    searches: number;
    fetches: number;
    deepdives: number;
    supplyChainCalls: number;
    procurementCalls: number;
    qualifyCalls: number;
    candidatesRegistered: number;
    /** 去重拦截次数（批次 A-2）——重复登记不入池但须可见，否则「登记 5+1 报告写 7」式口径失真无解。 */
    candidatesDeduped: number;
    sourcesRegistered: number;
    /** 连续零产出消费动作计数（1.4 熔断）：搜索/抓取/采购/供应链连发而无登记/缺口/计划调整即递增。 */
    zeroYieldStreak: number;
  };
  evidenceCache: EvidenceCacheEntry[];
  createdAt: string;
  updatedAt: string;
};

const zeroCounters = (): InvestigationData['counters'] => ({
  searches: 0,
  fetches: 0,
  deepdives: 0,
  supplyChainCalls: 0,
  procurementCalls: 0,
  qualifyCalls: 0,
  candidatesRegistered: 0,
  candidatesDeduped: 0,
  sourcesRegistered: 0,
  zeroYieldStreak: 0,
});

/**
 * 1.4 成本刹车：消费动作确定性守门。
 * - 查询/抓取次数硬顶——耗尽即拒并指引收尾，零例外；
 * - 零产出熔断——连发消费动作而无登记/缺口/计划调整，warn 阈值提示、breaker 阈值硬拒；
 * - 80% 水位收敛提示——注入输出引导 agent 收尾。
 * 全部确定性后端强制：预算是约束不是建议。
 */
const ZERO_YIELD_WARN = 3;
const ZERO_YIELD_BREAKER = 5;

type ConsumptionKind = 'query' | 'fetch';

function consumptionGate(
  ctx: { env?: { AGENT_INVESTIGATION_MAX_QUERIES?: number; AGENT_INVESTIGATION_MAX_FETCHES?: number } },
  data: InvestigationData,
  kind: ConsumptionKind,
): { blocked?: string; warning?: string } {
  const maxQueries = ctx.env?.AGENT_INVESTIGATION_MAX_QUERIES ?? 15;
  const maxFetches = ctx.env?.AGENT_INVESTIGATION_MAX_FETCHES ?? 30;
  const used =
    kind === 'query' ? data.counters.searches + data.counters.procurementCalls + data.counters.supplyChainCalls : data.counters.fetches;
  const cap = kind === 'query' ? maxQueries : maxFetches;
  const label = kind === 'query' ? '查询类动作（搜索/采购/供应链）' : '抓取类动作（抓页/深挖）';
  if (used >= cap) {
    return {
      blocked: `${label}预算已耗尽（${used}/${cap}）——不得继续消耗。正确做法：用 investigate_note_gap 声明未覆盖方向，investigate_sufficiency 如实总结覆盖度收尾。诚实缺口优于超支硬撑。`,
    };
  }
  if ((data.counters.zeroYieldStreak ?? 0) >= ZERO_YIELD_BREAKER) {
    return {
      blocked: `连续 ${data.counters.zeroYieldStreak} 次消费动作零产出（无候选/来源登记、无缺口声明、无计划调整）——熔断强制反思。必须先用 investigate_plan 更新假设与方向（死方向记录死因）或 investigate_note_gap 声明缺口，之后方可继续消费。`,
    };
  }
  const warnings: string[] = [];
  if (used >= Math.floor(cap * 0.8)) {
    warnings.push(`预算水位 ${used}/${cap}——开始收敛：优先把最有价值的发现登记完整，声明未覆盖缺口，准备收尾。`);
  }
  if ((data.counters.zeroYieldStreak ?? 0) >= ZERO_YIELD_WARN) {
    warnings.push(
      `连续 ${data.counters.zeroYieldStreak} 次消费零产出——评估当前方向是否已死：若是，用 investigate_plan 记录死因并转向；若接近突破，说明理由后继续。`,
    );
  }
  return warnings.length ? { warning: warnings.join(' ') } : {};
}

/** 消费动作计数：预算计数+零产出连击递增。 */
function trackConsumption(data: InvestigationData): void {
  data.counters.zeroYieldStreak = (data.counters.zeroYieldStreak ?? 0) + 1;
}

/** 产出动作计数：登记/缺口/计划调整即打破零产出连击。 */
function trackYield(data: InvestigationData): void {
  data.counters.zeroYieldStreak = 0;
}

export function newInvestigationKey(): string {
  return `inv-${randomUUID().slice(0, 12)}`;
}

/** 创建调查运行记录（1.2 调查循环启动点与测试共用）。 */
export async function createInvestigation(
  repo: Repository,
  p: Principal,
  companyId: string,
  input: {
    goal: string;
    scope?: { countryCode?: string; productName?: string; industryLabel?: string };
    investigationKey?: string;
  },
): Promise<{ investigationKey: string; data: InvestigationData }> {
  const key = input.investigationKey ?? newInvestigationKey();
  const country = input.scope?.countryCode?.toUpperCase();
  const product = input.scope?.productName?.trim();
  const stamp = new Date().toISOString();
  const data: InvestigationData = {
    schemaVersion: 1,
    goal: input.goal,
    scope: {
      ...(country ? { countryCode: country } : {}),
      ...(product ? { productName: product } : {}),
      ...(input.scope?.industryLabel ? { industryLabel: input.scope.industryLabel } : {}),
    },
    frontierKey: `${country ?? 'GLOBAL'}::${product ?? '通用'}`,
    status: 'RUNNING',
    plan: null,
    qualifications: [],
    sources: [],
    gaps: [],
    sufficiency: null,
    counters: zeroCounters(),
    evidenceCache: [],
    createdAt: stamp,
    updatedAt: stamp,
  };
  await repo.updateWorkspaceRecord(p, companyId, INVESTIGATION_KIND, key, data as unknown as Record<string, unknown>);
  return { investigationKey: key, data };
}

async function loadInvestigation(repo: Repository, p: Principal, companyId: string, key: string): Promise<InvestigationData> {
  const rows = await repo.listWorkspaceRecords(p, companyId, INVESTIGATION_KIND, key);
  const hit = rows.find((row) => row.recordKey === key);
  if (!hit) throw new Error(`调查运行不存在：${key}（须先由调查循环创建）`);
  const data = hit.data as unknown as InvestigationData;
  return {
    ...data,
    counters: { ...zeroCounters(), ...data.counters },
    sources: data.sources ?? [],
    gaps: data.gaps ?? [],
    evidenceCache: data.evidenceCache ?? [],
    plan: data.plan ?? null,
    qualifications: data.qualifications ?? [],
    sufficiency: data.sufficiency ?? null,
  };
}

async function saveInvestigation(repo: Repository, p: Principal, companyId: string, key: string, data: InvestigationData): Promise<void> {
  await repo.updateWorkspaceRecord(p, companyId, INVESTIGATION_KIND, key, {
    ...data,
    updatedAt: new Date().toISOString(),
  } as unknown as Record<string, unknown>);
}

/** 证据入账：环缓冲限 40 条，同 url+kind 覆盖而非堆积。 */
function logEvidence(data: InvestigationData, entry: EvidenceCacheEntry): void {
  const excerpt = entry.excerpt.replace(/\s+/g, ' ').trim().slice(0, PAGE_EXCERPT_LIMIT);
  if (!excerpt) return;
  const normalized = { ...entry, excerpt };
  data.evidenceCache = [normalized, ...data.evidenceCache.filter((e) => !(e.url === entry.url && e.kind === entry.kind))].slice(
    0,
    EVIDENCE_CACHE_LIMIT,
  );
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

// ---------- 信息源/主体机械判别（分类而非仅拦截——agent 拿判别做分流决策） ----------

/** 联系方式回写类型（登记/合并共用）。name/role 承载决策人维度——只报通道不报人是历史丢损源。 */
type ReportedContact = { type: string; value: string; evidenceQuote: string; name?: string; role?: string };

/**
 * 联系方式回写裁判闸（与登记四道闸同纪律）：
 * 1. evidenceQuote 必须是本调查任一实际抓取材料的逐字切片——虚构物理拒收；
 * 2. 值本体必须出现在引文中——防张冠李戴（引文是 A 段却声称 B 值）；
 * 3. 格式硬校验：邮箱形状；电话/Zalo/WhatsApp 归一化 7-15 位。
 * 不强制邮箱同域——越南等市场小企业常用 Gmail 类公共邮箱，真实性由逐字锚定保证。
 */
function validateReportedContacts(
  contacts: ReportedContact[],
  data: InvestigationData,
): {
  emails: string[];
  phones: string[];
  structured: ProspectDiscoveredContact[];
  rejected: Array<{ value: string; reason: string }>;
} {
  const emails: string[] = [];
  const phones: string[] = [];
  const structured: ProspectDiscoveredContact[] = [];
  const phoneDigitsSeen = new Set<string>();
  const rejected: Array<{ value: string; reason: string }> = [];
  for (const contact of contacts.slice(0, 8)) {
    const value = (contact.value ?? '').trim();
    const quote = (contact.evidenceQuote ?? '').trim();
    if (!value || !quote) {
      rejected.push({ value: value || '(空)', reason: 'value/evidenceQuote 缺失' });
      continue;
    }
    const anchorEntry = data.evidenceCache.find((e) => isVerbatimAnchor(quote, e.excerpt));
    if (!anchorEntry) {
      rejected.push({ value, reason: 'evidenceQuote 不是本调查抓取材料的逐字切片——禁止凭记忆/转述回填' });
      continue;
    }
    // 姓名机械锚定：声称的联系人姓名必须逐字出现在引文中——防「引文真、人名编」的张冠李戴变体
    const personName = (contact.name ?? '').trim();
    if (personName && !quote.toLowerCase().includes(personName.toLowerCase())) {
      rejected.push({ value, reason: '联系人姓名不在引文中——姓名与联系方式必须同源同文' });
      continue;
    }
    const personRole = (contact.role ?? '').trim().slice(0, 80);
    const type = (contact.type ?? '').trim().toLowerCase();
    if (type === 'email') {
      const email = value.toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        rejected.push({ value, reason: '邮箱格式非法' });
        continue;
      }
      if (!quote.toLowerCase().includes(email)) {
        rejected.push({ value, reason: '邮箱本体不在引文中——引文与值必须同源' });
        continue;
      }
      if (!emails.includes(email)) emails.push(email);
      if (personName || personRole)
        structured.push({
          kind: 'EMAIL',
          value: email,
          ...(personName ? { name: personName } : {}),
          ...(personRole ? { role: personRole } : {}),
          sourceUrl: anchorEntry.url,
        });
    } else if (type === 'phone' || type === 'zalo' || type === 'whatsapp') {
      const digits = value.replace(/[^\d]/g, '');
      if (digits.length < 7 || digits.length > 15) {
        rejected.push({ value, reason: `电话位数越界（${digits.length} 位，须 7-15）` });
        continue;
      }
      const quoteDigits = quote.replace(/[^\d]/g, '');
      // 反向包含（值含引文数字）仅覆盖「引文省略国码」情形——引文数字须达 7 位才有锚定力，
      // 否则页码/日期等零星数字会被任何含该子串的编造号码借壳通过。
      const reverseAnchored = quoteDigits.length >= 7 && digits.includes(quoteDigits);
      if (!quoteDigits.includes(digits) && !reverseAnchored) {
        rejected.push({ value, reason: '电话数字序列不在引文中——引文与值必须同源' });
        continue;
      }
      if (!phoneDigitsSeen.has(digits) && !phones.some((kept) => phonesEquivalent(kept, value))) {
        phoneDigitsSeen.add(digits);
        phones.push(value.slice(0, 32));
        if (personName || personRole)
          structured.push({
            kind: type === 'zalo' ? 'ZALO' : type === 'whatsapp' ? 'WHATSAPP' : 'PHONE',
            value: value.slice(0, 32),
            ...(personName ? { name: personName } : {}),
            ...(personRole ? { role: personRole } : {}),
            sourceUrl: anchorEntry.url,
          });
      }
    } else {
      rejected.push({ value, reason: `未支持的联系方式类型「${contact.type}」——仅 email/phone/zalo/whatsapp` });
    }
  }
  return { emails, phones, structured, rejected };
}

const MUNICIPAL_PATTERNS = ['ratsinfo', 'gremien.info', 'ratsinfomanagement', 'sessionnet', 'sdnet.', 'kommune-info'];
const NEWS_PATTERNS = [
  'zeitung',
  'news',
  'presse',
  'magazin',
  'journal',
  'gazette',
  'herald',
  'tribune',
  'post.de',
  'spiegel',
  'faz.net',
  'sueddeutsche',
  'schwaebische',
  'radio',
  'fernsehen',
  'tv.',
];
const DIRECTORY_PATTERNS = [
  'kompass',
  'wer-liefert-was',
  'lieferanten',
  'branchenbuch',
  'firmen-',
  '11880',
  'dastelefonbuch',
  'gelbeseiten',
  'cylex',
  'yelp',
  'yellowpages',
  'industrystock',
  'europages',
  'alibaba',
  'made-in-china',
];
const GOV_PORTAL_RE = /(?:^|\.)gov(?:\.[a-z]{2})?$|(?:\.gob\.[a-z]{2})$|^berlin\.de$|^[^.]+\.de$/;

export type SourceClassification = {
  kind: 'INFO_SOURCE' | 'ENTERPRISE' | 'UNKNOWN';
  subtype: 'MUNICIPAL_SYSTEM' | 'NEWS_MEDIA' | 'DIRECTORY' | 'GOV_PORTAL' | 'ACADEMIC' | 'COMPANY_SITE' | 'UNCLASSIFIED';
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  reasons: string[];
};

/** 机械判别层：域名模式的高置信分类。非命中返回 UNCLASSIFIED 由 AI 层兜底。 */
export function classifyHostMechanical(domain: string): SourceClassification | null {
  const lower = domain.toLowerCase();
  if (!lower) return null;
  if (MUNICIPAL_PATTERNS.some((pat) => lower.includes(pat)))
    return {
      kind: 'INFO_SOURCE',
      subtype: 'MUNICIPAL_SYSTEM',
      confidence: 'HIGH',
      reasons: ['域名属市政议事/委员会发布系统——是政策信息源，永不可能是采购主体'],
    };
  if (/(?:^|\.)edu(?:\.[a-z]{2})?$|(?:\.ac\.[a-z]{2})$/.test(lower))
    return { kind: 'INFO_SOURCE', subtype: 'ACADEMIC', confidence: 'HIGH', reasons: ['域名属学术机构'] };
  if (/(?:^|\.)gov(?:\.[a-z]{2})?$|(?:\.gob\.[a-z]{2})$/.test(lower))
    return {
      kind: 'INFO_SOURCE',
      subtype: 'GOV_PORTAL',
      confidence: 'HIGH',
      reasons: ['域名属政府门户——政府机构作买方须以具体采购公告为证，门户首页不构成资格'],
    };
  if (NEWS_PATTERNS.some((pat) => lower.includes(pat)))
    return {
      kind: 'INFO_SOURCE',
      subtype: 'NEWS_MEDIA',
      confidence: 'MEDIUM',
      reasons: ['域名含新闻媒体特征——新闻报道是线索来源不是采购主体'],
    };
  if (DIRECTORY_PATTERNS.some((pat) => lower.includes(pat)))
    return {
      kind: 'INFO_SOURCE',
      subtype: 'DIRECTORY',
      confidence: 'HIGH',
      reasons: ['域名属黄页/目录平台——收录不等于采购意向，目录条目仅供顺藤摸瓜'],
    };
  return null;
}

const isRealProvider = (provider?: ChatProvider): provider is ChatProvider => Boolean(provider && !(provider instanceof FakeChatProvider));

// ---------- 输入 schema ----------

// investigationKey 可省略：调查线程内执行时恒等于 thread.id（1.2 启动器键设计），执行时自动回填。
// 生产回放实证：plan 全量重写 JSON 巨大，模型键遗漏率上升——冗余参数即故障源。
const keyInput = z.string().trim().min(1).max(80).optional();
const hypothesisInput = z.object({
  id: z.string().trim().max(40).optional(),
  statement: z.string().trim().min(2).max(300),
  rationale: z.string().trim().min(2).max(400),
  status: z.enum(['OPEN', 'CONFIRMED', 'REFUTED', 'ABANDONED']).default('OPEN'),
  deathReason: z.string().trim().max(300).optional(),
});
const directionInput = z.object({
  id: z.string().trim().max(40).optional(),
  label: z.string().trim().min(2).max(160),
  rationale: z.string().trim().min(2).max(400),
  status: z.enum(['OPEN', 'ACTIVE', 'EXHAUSTED', 'ABANDONED']).default('OPEN'),
  priority: z.number().int().min(1).max(99).default(5),
  deathReason: z.string().trim().max(300).optional(),
});

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed: unknown = JSON.parse(match[0]);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function deepseekTools(ctx: ServerToolContext) {
  return ctx.deepseekWebTools;
}

function makeProspectId(countryCode: string, domain: string | undefined, legalName: string): string {
  const key = domain
    ? `d:${domain.toLowerCase()}`
    : `n:${countryCode.toUpperCase()}:${legalName.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '')}`;
  return `pr_${createHash('sha1').update(key).digest('hex').slice(0, 14)}`;
}

// ---------- 12 个调查工具 ----------

export function createInvestigateTools(): ToolDefinition<ServerToolContext>[] {
  return [
    {
      name: 'investigate_start',
      description:
        '开启一次商业调查：声明调查目标（自然语言，如「德国市场找电动三轮车买家」）与范围（市场/产品）。返回 investigationKey——后续全部 investigate_* 工具以此键归账。调查计划-执行-评估-收尾全程留痕可追溯。',
      riskLevel: 'write',
      approval: 'never',
      inputSchema: z.object({
        goal: z.string().trim().min(4).max(300),
        countryCode: z.string().trim().min(2).max(3).optional(),
        productName: z.string().trim().max(160).optional(),
        industryLabel: z.string().trim().max(100).optional(),
      }),
      execute: async (ctx, input) => {
        const args = input as { goal: string; countryCode?: string; productName?: string; industryLabel?: string };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        // 装配态（有循环启动器）：开启后台 harness 调查循环——agent 自主计划-执行-评估-收尾。
        if (ctx.startInvestigationLoop) {
          const launched = await ctx.startInvestigationLoop({
            goal: args.goal,
            ...(args.countryCode ? { countryCode: args.countryCode.toUpperCase() } : {}),
            ...(args.productName ? { productName: args.productName } : {}),
            ...(args.industryLabel ? { industryLabel: args.industryLabel } : {}),
          });
          return {
            output: {
              launched: true,
              investigationKey: launched.investigationKey,
              threadId: launched.threadId,
              runId: launched.runId,
              goal: args.goal,
              honest: '调查循环已在后台启动——将自主计划、逐方向调查、登记候选与来源。用户可随时在调查线程插话（steer）调整方向。',
            },
            summary: `调查循环已启动：${args.goal.slice(0, 30)}`,
          };
        }
        // 退化态（无启动器）：仅建档——调查由当前 agent 在同一对话内手动执行。
        const inv = await createInvestigation(ctx.repository, ctx.principal, companyId, {
          goal: args.goal,
          scope: {
            ...(args.countryCode ? { countryCode: args.countryCode.toUpperCase() } : {}),
            ...(args.productName ? { productName: args.productName } : {}),
            ...(args.industryLabel ? { industryLabel: args.industryLabel } : {}),
          },
        });
        return {
          output: {
            launched: false,
            investigationKey: inv.investigationKey,
            frontierKey: inv.data.frontierKey,
            goal: args.goal,
            next: '用 investigate_plan 声明假设与方向，然后按方向 investigate_web_search/procurement 开展调查',
          },
          summary: `调查已建档：${args.goal.slice(0, 30)}（${inv.investigationKey}）`,
        };
      },
    },

    {
      name: 'investigate_plan',
      description:
        '声明或更新当前调查的计划：商业假设集（什么类型的企业为什么会买）与调查方向（按验证成本×可能性排序）。每次方向调整、假设死亡或新假设诞生时更新——调查史可追溯。假设死亡必须写死因。',
      riskLevel: 'write',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        hypotheses: z.array(hypothesisInput).max(20),
        directions: z.array(directionInput).max(20),
        note: z.string().trim().max(500).optional(),
      }),
      execute: async (ctx, input) => {
        const args = input as z.output<z.ZodObject<{ investigationKey: typeof keyInput }>> & {
          hypotheses: z.output<typeof hypothesisInput>[];
          directions: z.output<typeof directionInput>[];
          note?: string;
        };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const abandonedNoReason = args.hypotheses.filter(
          (h) => (h.status === 'ABANDONED' || h.status === 'REFUTED') && !h.deathReason?.trim(),
        );
        if (abandonedNoReason.length)
          throw new Error(`假设「${abandonedNoReason[0]!.statement.slice(0, 30)}」标记死亡却未写死因——调查史必须诚实记录为什么放弃`);
        const dirAbandonedNoReason = args.directions.filter((d) => d.status === 'ABANDONED' && !d.deathReason?.trim());
        if (dirAbandonedNoReason.length)
          throw new Error(
            `方向「${dirAbandonedNoReason[0]!.label.slice(0, 30)}」标记放弃却未写死因——「为什么放弃」比「查了什么」更能证明调查质量`,
          );
        data.plan = {
          hypotheses: args.hypotheses.map((h) => ({
            id: h.id ?? `h-${randomUUID().slice(0, 8)}`,
            statement: h.statement,
            rationale: h.rationale,
            status: h.status,
            ...(h.deathReason ? { deathReason: h.deathReason } : {}),
          })),
          directions: args.directions.map((d) => ({
            id: d.id ?? `d-${randomUUID().slice(0, 8)}`,
            label: d.label,
            rationale: d.rationale,
            status: d.status,
            priority: d.priority,
            ...(d.deathReason ? { deathReason: d.deathReason } : {}),
          })),
          ...(args.note ? { note: args.note } : {}),
          updatedAt: new Date().toISOString(),
        };
        trackYield(data);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        return {
          output: {
            ok: true,
            hypotheses: data.plan.hypotheses.length,
            directions: data.plan.directions.length,
            openDirections: data.plan.directions.filter((d) => d.status === 'OPEN' || d.status === 'ACTIVE').length,
          },
          summary: `调查计划已更新：${data.plan.hypotheses.length} 假设 / ${data.plan.directions.length} 方向`,
        };
      },
    },

    {
      name: 'investigate_web_search',
      description:
        '自由构造查询执行一次网络搜索。查询词由你按调查方向自行设计——不限制预制切片。结果带回域名机械判别提示（信息源/目录/议事系统），供你分流决策：信息源登记线索、企业实体深挖资格。',
      riskLevel: 'read',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        query: z.string().trim().min(2).max(300),
        count: z.number().int().min(3).max(15).default(8),
      }),
      execute: async (ctx, input) => {
        const args = input as { investigationKey: string; query: string; count?: number };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const tools = deepseekTools(ctx);
        if (!tools) throw new Error('联网搜索能力未配置（DeepSeek web tools 缺失）——如实声明缺口，不要编造搜索结果');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const gate = consumptionGate(ctx, data, 'query');
        if (gate.blocked) return { output: { blocked: true, reason: gate.blocked }, summary: '预算约束拦截——须收尾或调整' };
        const results = await tools.searchWeb({ query: args.query, count: args.count ?? 8, oriQuestion: data.goal });
        const stamp = new Date().toISOString();
        const rows = results.map((item) => {
          const domain = domainOf(item.url);
          logEvidence(data, {
            url: item.url,
            title: item.title,
            excerpt: `${item.title}\n${item.snippet}\n${item.summary}`.slice(0, 1200),
            kind: 'search_snippet',
            fetchedAt: stamp,
          });
          const mechanical = classifyHostMechanical(domain);
          return {
            title: item.title,
            url: item.url,
            domain,
            snippet: (item.snippet || item.summary).slice(0, 300),
            ...(item.date ? { date: item.date } : {}),
            hint: mechanical ? `机械判别：${mechanical.subtype}（${mechanical.kind}）` : '机械判别：未分类，需主体研判',
            blockedAsSource: mechanical?.kind === 'INFO_SOURCE',
          };
        });
        data.counters.searches += 1;
        trackConsumption(data);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        return {
          output: { results: rows, count: rows.length, query: args.query, ...(gate.warning ? { budgetWarning: gate.warning } : {}) },
          summary: `搜索「${args.query.slice(0, 30)}」返回 ${rows.length} 条`,
        };
      },
    },

    {
      name: 'investigate_fetch_page',
      description:
        '抓取一个网页的正文全文（非摘要）。用于阅读候选企业官网、新闻原文、公告详情。抓取内容自动入证据缓存——后续登记候选的引文必须逐字出自此类一手材料。',
      riskLevel: 'read',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        url: z.string().trim().url().max(500),
      }),
      execute: async (ctx, input) => {
        const args = input as { investigationKey: string; url: string };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const tools = deepseekTools(ctx);
        if (!tools) throw new Error('网页抓取能力未配置——如实声明缺口');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const gate = consumptionGate(ctx, data, 'fetch');
        if (gate.blocked) return { output: { blocked: true, reason: gate.blocked }, summary: '预算约束拦截——须收尾或调整' };
        const page = await tools.fetchUrl(args.url);
        data.counters.fetches += 1;
        trackConsumption(data);
        if (!page || page.content.trim().length < 40) {
          await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
          return {
            output: { ok: false, url: args.url, reason: '抓取为空或正文过短——该来源不可用作证据' },
            summary: `抓取失败或正文过短：${domainOf(args.url)}`,
          };
        }
        logEvidence(data, { url: args.url, title: page.title, excerpt: page.content, kind: 'page', fetchedAt: new Date().toISOString() });
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        const excerpt = page.content.slice(0, PAGE_EXCERPT_LIMIT);
        return {
          output: {
            ok: true,
            url: args.url,
            title: page.title,
            content: excerpt,
            truncated: page.content.length > PAGE_EXCERPT_LIMIT,
            chars: page.content.length,
            ...(gate.warning ? { budgetWarning: gate.warning } : {}),
          },
          summary: `已抓取 ${domainOf(args.url)}（${page.content.length} 字符）`,
        };
      },
    },

    {
      name: 'investigate_classify_source',
      description:
        '判别一个网址/域名的主体性质：信息源（新闻媒体/政府门户/黄页目录/市政议事系统）还是企业实体。信息源只能登记线索（investigate_register_source），永不进候选池。机械判别高置信时直接分流，未分类时 AI 兜底。',
      riskLevel: 'read',
      approval: 'never',
      inputSchema: z.object({
        url: z.string().trim().max(500).optional(),
        domain: z.string().trim().max(200).optional(),
        name: z.string().trim().max(200).optional(),
        snippet: z.string().trim().max(600).optional(),
      }),
      execute: async (ctx, input) => {
        const args = input as { url?: string; domain?: string; name?: string; snippet?: string };
        const domain = (args.domain ?? (args.url ? domainOf(args.url) : '')).toLowerCase();
        if (!domain && !args.name) throw new Error('须至少提供 url、domain 或 name 之一');
        const mechanical = classifyHostMechanical(domain);
        if (mechanical && mechanical.confidence === 'HIGH') {
          return { output: { ...mechanical, domain, usedAi: false }, summary: `${domain} 机械判别为${mechanical.subtype}` };
        }
        if (!isRealProvider(ctx.chatProvider)) {
          const fallback: SourceClassification = mechanical ?? {
            kind: 'UNKNOWN',
            subtype: 'UNCLASSIFIED',
            confidence: 'LOW',
            reasons: ['机械规则未命中且无 AI 研判能力——主体性质未知，按未知诚实呈现'],
          };
          return { output: { ...fallback, domain, usedAi: false }, summary: `${domain || args.name} 判别未知（无 AI）` };
        }
        const res = await ctx.chatProvider!.chat({
          messages: [
            {
              role: 'system',
              content:
                '你是 B2B 获客调查的来源分类专家。判断给定网址的主体性质。严格输出单个 JSON：{ "kind": "INFO_SOURCE"|"ENTERPRISE"|"UNKNOWN", "subtype": "NEWS_MEDIA"|"GOV_PORTAL"|"DIRECTORY"|"MUNICIPAL_SYSTEM"|"ACADEMIC"|"COMPANY_SITE"|"UNCLASSIFIED", "confidence": "HIGH"|"MEDIUM"|"LOW", "reason": "一句中文" }。新闻媒体/政府门户/黄页目录/市政议事系统/银行券商研报站一律 INFO_SOURCE；真实经营企业（制造商/进口商/经销商/服务商/工程商）才是 ENTERPRISE。',
            },
            {
              role: 'user',
              content: `域名：${domain}\n名称：${args.name ?? '未知'}\n摘要：${(args.snippet ?? '').slice(0, 400)}`,
            },
          ],
          tools: [],
        });
        const parsed = extractJsonObject(res.content ?? '');
        const kind = ['INFO_SOURCE', 'ENTERPRISE', 'UNKNOWN'].includes(String(parsed?.['kind']))
          ? (parsed!['kind'] as SourceClassification['kind'])
          : 'UNKNOWN';
        const subtype = String(parsed?.['subtype'] ?? 'UNCLASSIFIED') as SourceClassification['subtype'];
        const classification: SourceClassification = {
          kind,
          subtype,
          confidence: mechanical ? mechanical.confidence : 'MEDIUM',
          reasons: [String(parsed?.['reason'] ?? 'AI 未给理由').slice(0, 200)],
        };
        return {
          output: { ...classification, domain, usedAi: true },
          summary: `${domain || args.name} 判别为${classification.kind}/${classification.subtype}`,
        };
      },
    },

    {
      name: 'investigate_company_deepdive',
      description:
        '系统阅读一家企业官网：首页+常规关键路径（关于/产品/联系等）逐页抓取，全部入证据缓存。这是机械阅读——读懂什么、判断资格由你完成。返回各页标题与覆盖情况，正文可从缓存页逐字引用。',
      riskLevel: 'read',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        url: z.string().trim().url().max(500),
        extraPaths: z.array(z.string().trim().max(120)).max(4).optional(),
      }),
      execute: async (ctx, input) => {
        const args = input as { investigationKey: string; url: string; extraPaths?: string[] };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const tools = deepseekTools(ctx);
        if (!tools) throw new Error('网页抓取能力未配置——如实声明缺口');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const gate = consumptionGate(ctx, data, 'fetch');
        if (gate.blocked) return { output: { blocked: true, reason: gate.blocked }, summary: '预算约束拦截——须收尾或调整' };
        const base = new URL(args.url);
        const root = `${base.protocol}//${base.host}`;
        const standardPaths = ['/about', '/about-us', '/products', '/services', '/contact', '/en/about', '/en/products', '/en/contact'];
        const paths = [...new Set([...(args.extraPaths ?? []), ...standardPaths])].slice(0, 8);
        const targets = [root + '/', ...paths.map((p) => root + p)];
        const stamp = new Date().toISOString();
        const pages: { url: string; title: string; chars: number }[] = [];
        const failed: string[] = [];
        for (const target of targets.slice(0, 6)) {
          try {
            const page = await tools.fetchUrl(target);
            if (page && page.content.trim().length >= 80) {
              logEvidence(data, { url: target, title: page.title, excerpt: page.content, kind: 'page', fetchedAt: stamp });
              pages.push({ url: target, title: page.title, chars: page.content.length });
            } else failed.push(target);
          } catch {
            failed.push(target);
          }
        }
        data.counters.deepdives += 1;
        data.counters.fetches += pages.length;
        trackConsumption(data);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        return {
          output: {
            ok: pages.length > 0,
            domain: domainOf(args.url),
            pagesRead: pages,
            failedCount: failed.length,
            ...(gate.warning ? { budgetWarning: gate.warning } : {}),
            coverage:
              pages.length === 0 ? '官网不可达或无正文——如实记录缺口' : `已系统阅读 ${pages.length} 页，正文已入证据缓存，可逐字引用`,
          },
          summary: `深挖 ${domainOf(args.url)}：读到 ${pages.length} 页 / 失败 ${failed.length}`,
        };
      },
    },

    {
      name: 'investigate_supply_chain',
      description:
        '沿授标/中标/供货关系追踪供应链：给定采购项目（买方+公告+已知企业），核查中标商向上采购的分包、分销及供货关系。产出为 AI 衍生情报——是线索不是证据，登记候选前必须抓取一手原文锚定。',
      riskLevel: 'read',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        product: z.string().trim().min(2).max(200),
        project: z.object({
          country: z.string().trim().min(2).max(3),
          buyer: z.string().trim().min(2).max(200),
          noticeId: z.string().trim().max(120).default(''),
          title: z.string().trim().max(300).default(''),
          companies: z.array(z.string().trim().max(200)).max(10).default([]),
        }),
      }),
      execute: async (ctx, input) => {
        const args = input as {
          investigationKey: string;
          product: string;
          project: { country: string; buyer: string; noticeId?: string; title?: string; companies?: string[] };
        };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        if (!ctx.modelGateway.searchSupply) throw new Error('供应链调查能力未配置——用 investigate_note_gap 如实声明');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const gate = consumptionGate(ctx, data, 'query');
        if (gate.blocked) return { output: { blocked: true, reason: gate.blocked }, summary: '预算约束拦截——须收尾或调整' };
        const result = await ctx.modelGateway.searchSupply({
          product: args.product,
          projects: [
            {
              country: args.project.country,
              buyer: args.project.buyer,
              noticeId: args.project.noticeId ?? '',
              title: args.project.title ?? '',
              companies: args.project.companies ?? [],
            },
          ],
        });
        data.counters.supplyChainCalls += 1;
        trackConsumption(data);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        return {
          output: {
            intelligence: result.outputText.slice(0, 4000),
            sourceUrls: [...result.sourceUrls].slice(0, 15),
            evidenceWarning: '本结果是 AI 衍生情报（线索非证据）——其中提到的企业须抓取一手原文后才能登记候选',
          },
          summary: `供应链追踪完成：${args.project.buyer.slice(0, 20)} 项目（情报非证据）`,
        };
      },
    },

    {
      name: 'investigate_procurement',
      description:
        '调查目标国政府采购/中标公告：按产品检索官方采购通道（TED/PNCP/UK/VIETNAM 等），返回买方、标题、截止、原文链接。中标公告是「谁在购买」的一手证据，也是供应链追踪的起点。 unsupported 国家如实降级。',
      riskLevel: 'read',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        countryCode: z.string().trim().min(2).max(3),
        product: z.string().trim().min(2).max(200),
        keyword: z.string().trim().max(200).optional(),
      }),
      execute: async (ctx, input) => {
        const args = input as { investigationKey: string; countryCode: string; product: string; keyword?: string };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const gate = consumptionGate(ctx, data, 'query');
        if (gate.blocked) return { output: { blocked: true, reason: gate.blocked }, summary: '预算约束拦截——须收尾或调整' };
        const country = args.countryCode.toUpperCase();
        const reader = ctx.publicProcurement ?? lazyProcurementReader();
        if (!reader) {
          return {
            output: {
              status: 'UNSUPPORTED_COUNTRY',
              honest: '采购调查通道未配置（测试环境或无网络）——用 investigate_web_search 自行构造采购公告检索',
            },
            summary: '采购调查通道未配置',
          };
        }
        let lookup: ProcurementLookup;
        try {
          const inspectInput = {
            countryCode: country,
            product: args.product,
            ...(args.keyword ? { procurementKeyword: args.keyword } : {}),
          };
          lookup = reader.inspect
            ? await reader.inspect(inspectInput)
            : {
                countryCode: country,
                provider: null,
                status: 'UNSUPPORTED_COUNTRY',
                notices: [],
              };
        } catch {
          lookup = { countryCode: country, provider: null, status: 'UNAVAILABLE', notices: [] };
        }
        data.counters.procurementCalls += 1;
        trackConsumption(data);
        const stamp = new Date().toISOString();
        for (const notice of lookup.notices.slice(0, 10)) {
          if (notice.sourceExcerpt)
            logEvidence(data, {
              url: notice.sourceUrl,
              title: notice.title,
              excerpt: `${notice.title}\n买方：${notice.buyerName}\n${notice.sourceExcerpt}`.slice(0, 1200),
              kind: 'search_snippet',
              fetchedAt: stamp,
            });
        }
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        return {
          output: {
            status: lookup.status,
            provider: lookup.provider,
            count: lookup.notices.length,
            notices: lookup.notices.slice(0, 10).map((n) => ({
              title: n.title,
              buyerName: n.buyerName,
              publishedAt: n.publishedAt,
              stage: n.stage,
              sourceUrl: n.sourceUrl,
              ...(n.submissionDeadline ? { deadline: n.submissionDeadline } : {}),
              excerpt: n.sourceExcerpt.slice(0, 200),
            })),
            honest: lookup.notices.length
              ? '公告摘要已入证据缓存；深挖买方或追踪中标供应链时用一手链接'
              : '未检索到相关公告——可能是关键词问题，也可能该国确实无此类采购，如实记录',
          },
          summary: `${country} 采购调查：${lookup.notices.length} 条公告（${lookup.status}）`,
        };
      },
    },

    {
      name: 'investigate_qualify',
      description:
        '对一家企业做维度化资格研判（九维：主体真实性/产品相关性/采购角色/外采可能性/供应适配度/商业切入点/采购时机/联系条件/证据质量）。必须先有该候选的一手材料（fetch/deepdive 已抓取）——研判引文逐字校验，编造即作废。资格研判是候选入池的必经闸。',
      riskLevel: 'read',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        candidate: z.object({
          legalName: z.string().trim().min(2).max(200),
          domain: z.string().trim().max(200).optional(),
          url: z.string().trim().max(500).optional(),
          countryCode: z.string().trim().min(2).max(3).optional(),
          summaryHint: z.string().trim().max(400).optional(),
        }),
      }),
      execute: async (ctx, input) => {
        const args = input as {
          investigationKey: string;
          candidate: { legalName: string; domain?: string; url?: string; countryCode?: string; summaryHint?: string };
        };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const domain = (args.candidate.domain ?? (args.candidate.url ? domainOf(args.candidate.url) : '')).toLowerCase();
        const material = data.evidenceCache
          .filter((e) => (domain && domainOf(e.url) === domain) || (args.candidate.url && e.url === args.candidate.url))
          .map((e) => e.excerpt)
          .join('\n---\n')
          .slice(0, 3500);
        if (material.length < 120)
          throw new Error(
            `尚未抓取「${args.candidate.legalName}」的一手材料——先 investigate_fetch_page 或 investigate_company_deepdive，研判不得凭空`,
          );
        data.counters.qualifyCalls += 1;
        if (!isRealProvider(ctx.chatProvider)) {
          // 批次 B：研判记录持久化——无 AI 的 UNVERIFIED 亦系合法研判结论，落库供登记引用
          const rec: QualificationRecord = {
            id: randomUUID(),
            legalName: args.candidate.legalName,
            domain,
            verdict: 'UNVERIFIED',
            matchScore: 0,
            dimensions: unknownDimensions('无 AI 研判能力——全部维度诚实未知'),
            demandReason: '',
            outreachAngle: '',
            evidenceQuote: '',
            anchored: false,
            usedAi: false,
            qualifiedAt: new Date().toISOString(),
          };
          data.qualifications.push(rec);
          await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
          return {
            output: {
              usedAi: false,
              qualificationId: rec.id,
              verdict: 'UNVERIFIED',
              dimensions: rec.dimensions,
              honest: '当前环境无 AI 资格研判能力。候选可登记为 UNVERIFIED，维度全部未知，不得伪造评估。',
            },
            summary: `资格研判不可用（无 AI）：${args.candidate.legalName} 维度全未知`,
          };
        }
        const { assembleCompanyDiscoveryDossier } = await import('../workflows/ai-demand-discovery.js');
        const dossier = await assembleCompanyDiscoveryDossier(ctx.repository, ctx.principal, companyId, {
          ...(data.scope.productName ? { productName: data.scope.productName } : {}),
          ...(data.scope.countryCode ? { countryCode: data.scope.countryCode } : {}),
        }).catch(() => null);
        const res = await ctx.chatProvider!.chat({
          messages: [
            {
              role: 'system',
              content: [
                '你是严格的 B2B 潜在客户资格研判专家。对照我方企业画像，基于候选企业的一手材料做维度化评估。每个维度允许「未知」——诚实缺口优于填补幻觉。严格输出单个 JSON：',
                '{ "verdict": "QUALIFIED_BUYER"|"POTENTIAL_PARTNER"|"COMPETITOR"|"UPSTREAM_SUPPLIER"|"IRRELEVANT"|"UNVERIFIED",',
                '  "dimensions": { "entityReal": {"value":"是|疑似|否|未知","evidence":"逐字引文或空"}, "productRelevance": {"value":"直接|相邻|无|未知","evidence":"..."}, "buyerRole": {"value":"角色描述或未知","evidence":"..."}, "outsourcingLikelihood": {"value":"有证据|疑似|未知","evidence":"..."}, "supplyFit": {"value":"适配|部分|不适配|未知","evidence":"..."}, "entryPoint": {"value":"具体假设或无","evidence":"..."}, "purchaseTiming": {"value":"在期|历史|未知","evidence":"..."}, "contactability": {"value":"已定位|部分|未定位","evidence":"..."}, "evidenceQuality": {"value":"逐字锚定数与来源等级一句话","evidence":""} },',
                '  "matchScore": 0-100 整数（综合资格强度，未知居多时不得超过 50）,',
                '  "demandReason": "一句大白话：它为什么可能需要我方产品",',
                '  "evidenceQuote": "逐字摘抄材料中最能支撑需求判断的原文片段（8-120字符，不得改写翻译概括——系统逐字校验）",',
                '  "outreachAngle": "一句首封开发信切入点或空" }',
                '铁律：evidence 与 evidenceQuote 必须是输入材料的逐字切片；材料没说的维度一律「未知」；同行制造商/上游供应商/新闻目录一律拦截 verdict。',
              ].join('\n'),
            },
            {
              role: 'user',
              content: [
                '=== 我方企业与产品 ===',
                (dossier?.digestText ?? '企业画像不可用——按通用外贸判断').slice(0, 2200),
                '',
                `=== 候选企业 ===`,
                `名称：${args.candidate.legalName}（${args.candidate.countryCode ?? data.scope.countryCode ?? '未知国'}，域名：${domain || '无'}）`,
                args.candidate.summaryHint ? `初筛线索：${args.candidate.summaryHint}` : '',
                '',
                '=== 候选一手材料（已抓取原文） ===',
                material,
              ].join('\n'),
            },
          ],
          tools: [],
        });
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        const parsed = extractJsonObject(res.content ?? '');
        if (!parsed) {
          const rec: QualificationRecord = {
            id: randomUUID(),
            legalName: args.candidate.legalName,
            domain,
            verdict: 'UNVERIFIED',
            matchScore: 0,
            dimensions: unknownDimensions('AI 输出未解析——诚实未知'),
            demandReason: '',
            outreachAngle: '',
            evidenceQuote: '',
            anchored: false,
            usedAi: true,
            qualifiedAt: new Date().toISOString(),
          };
          data.qualifications.push(rec);
          await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
          return {
            output: {
              usedAi: true,
              qualificationId: rec.id,
              verdict: 'UNVERIFIED',
              dimensions: rec.dimensions,
              honest: 'AI 输出格式异常，按未知处理',
            },
            summary: `研判输出异常：${args.candidate.legalName} 按未知`,
          };
        }
        // 服务端逐字校验：quote 非材料逐字切片即作废依据（诚实空缺）
        const quote = String(parsed['evidenceQuote'] ?? '');
        const anchored = isVerbatimAnchor(quote, material);
        const verdict = String(parsed['verdict'] ?? 'UNVERIFIED');
        const scoreRaw = Number(parsed['matchScore']);
        const score = Number.isFinite(scoreRaw) ? Math.max(0, Math.min(100, Math.round(scoreRaw))) : 0;
        // 批次 B：研判记录持久化——「研判过」成为可验证事实（绑定调查/主体/获取时间）
        const rec: QualificationRecord = {
          id: randomUUID(),
          legalName: args.candidate.legalName,
          domain,
          verdict,
          matchScore: score,
          dimensions: (parsed['dimensions'] as Record<string, { value: string; evidence: string }>) ?? unknownDimensions('AI 未按维度输出'),
          demandReason: anchored ? String(parsed['demandReason'] ?? '').slice(0, 300) : '',
          outreachAngle: String(parsed['outreachAngle'] ?? '').slice(0, 200),
          evidenceQuote: anchored ? quote.slice(0, 120) : '',
          anchored,
          usedAi: true,
          qualifiedAt: new Date().toISOString(),
        };
        data.qualifications.push(rec);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        return {
          output: {
            usedAi: true,
            qualificationId: rec.id,
            verdict,
            dimensions: rec.dimensions,
            matchScore: score,
            demandReason: rec.demandReason,
            evidenceQuote: rec.evidenceQuote,
            outreachAngle: rec.outreachAngle,
            anchorVerdict: anchored ? 'ok' : '引文非材料逐字切片——需求依据已作废（诚实空缺）',
          },
          summary: `资格研判：${args.candidate.legalName.slice(0, 20)} → ${verdict}${anchored ? '' : '（锚定作废）'}`,
        };
      },
    },

    {
      name: 'investigate_register_candidate',
      description:
        '登记一家企业进候选池；若企业已在池中，可携带 contacts 合并回写联系方式（无需重复研判）。后端强制：⓪资格引用——新主体入池必须经 investigate_qualify 持久化研判，主体须一致，verdict/分数禁止自报①信息源域名机械拦截②evidenceQuote 必须是本调查实际抓取材料的逐字切片③域名/名称去重。可选 contacts（email/phone/zalo/whatsapp）每项须带 evidenceQuote 逐字锚定且值本体在引文中——调查发现公开联系方式时务必随登记/合并结构化回写，不要只写在叙述里。',
      riskLevel: 'write',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        candidate: z.object({
          legalName: z.string().trim().min(2).max(200),
          countryCode: z.string().trim().min(2).max(3),
          domain: z.string().trim().max(200).optional(),
          websiteUrl: z.string().trim().max(500).optional(),
          city: z.string().trim().max(100).optional(),
          buyerRole: z.string().trim().max(120).optional(),
          summary: z.string().trim().min(4).max(600),
          sourceName: z.string().trim().min(2).max(200),
          sourceUrl: z.string().trim().url().max(500),
          evidenceQuote: z.string().trim().min(8).max(120),
          // 批次 B（方案 4.2）：资格研判是入池必经闸——verdict/matchScore 只取自持久化研判记录，
          // 调用方禁止自报有效分数或研判阶段；qualificationId 为 investigate_qualify 的返回凭证。
          qualificationId: z.string().trim().min(8).max(64).optional(),
          verdict: z.string().trim().max(40).optional(),
          matchScore: z.number().int().min(0).max(100).optional(),
          demandReason: z.string().trim().max(300).optional(),
          outreachAngle: z.string().trim().max(200).optional(),
          buyerCategory: z.string().trim().max(120).optional(),
          // 联系方式回写（可选）：调查发现的公开商务联络通道随登记/合并结构化入池。
          // 每项 evidenceQuote 必须是本调查抓取材料的逐字切片——后端裁判闸机械校验。
          contacts: z
            .array(
              z.object({
                type: z.enum(['email', 'phone', 'zalo', 'whatsapp']),
                value: z.string().trim().min(3).max(200),
                evidenceQuote: z.string().trim().min(8).max(200),
                // 决策人维度：公开页面实载的联系人姓名/职位——后端机械校验姓名必在引文中
                name: z.string().trim().min(2).max(80).optional(),
                role: z.string().trim().min(2).max(80).optional(),
              }),
            )
            .max(8)
            .optional(),
        }),
      }),
      execute: async (ctx, input) => {
        const args = input as {
          investigationKey: string;
          candidate: {
            legalName: string;
            countryCode: string;
            domain?: string;
            websiteUrl?: string;
            city?: string;
            buyerRole?: string;
            summary: string;
            sourceName: string;
            sourceUrl: string;
            evidenceQuote: string;
            qualificationId?: string;
            contacts?: ReportedContact[];
            verdict?: string;
            matchScore?: number;
            demandReason?: string;
            outreachAngle?: string;
            buyerCategory?: string;
          };
        };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const c = args.candidate;
        const domain = (c.domain ?? domainOf(c.websiteUrl ?? c.sourceUrl)).toLowerCase();

        // 闸零（批次 B · 方案 4.2）：资格引用核验——verdict/matchScore 只取自持久化研判记录。
        // 未执行资格研判直接登记（自报 97 分内存负例原型）/借用他企业研判 ID 均机械拒绝。
        // 闸一：信息源机械拦截——议事系统/新闻/目录/政府门户永不入候选池（两条路径共用）
        const mechanical = classifyHostMechanical(domain);
        if (mechanical?.kind === 'INFO_SOURCE' && mechanical.confidence === 'HIGH')
          throw new Error(
            `拒绝登记：${domain} 机械判别为${mechanical.subtype}（${mechanical.reasons[0]}）——信息源应走 investigate_register_source 登记线索`,
          );

        // 闸二：pool 去重前置——dup 分叉：无联系方式纯重复拒绝；带联系方式走合并回写（升级通道关键路径）。
        const poolRows = await ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'PROSPECT_POOL', data.frontierKey);
        const poolRecord = poolRows.find((row) => row.recordKey === data.frontierKey);
        const items =
          ((poolRecord?.data as Record<string, unknown> | undefined)?.['items'] as Array<Record<string, unknown>> | undefined) ?? [];
        const activeItems = items.filter((it) => it['status'] !== 'DISMISSED');
        const nameKey = normalizeForAnchor(c.legalName).replace(/[^a-z0-9一-鿿]/g, '');
        // 域名品牌词：首段标签（torasung.vn 与 torasung.com.vn 同为 torasung）——
        // 同一企业在国别域的多种形态几乎都是同一主体，≥5 字符防短词噪声。
        const brandOf = (d: string) => d.split('.')[0] ?? '';
        const domainBrand = domain ? brandOf(domain) : '';
        const dup = activeItems.find((it) => {
          const itDomain = String(it['domain'] ?? '').toLowerCase();
          if (domain && itDomain && itDomain === domain) return true;
          if (domainBrand.length >= 5 && itDomain && brandOf(itDomain) === domainBrand) return true;
          const itName = normalizeForAnchor(String(it['legalName'] ?? '')).replace(/[^a-z0-9一-鿿]/g, '');
          if (itName && itName === nameKey) return true;
          // 名称包含匹配（≥6 字符防短名误判）：agent 调查发现完整法人名
          // （CÔNG TY TNHH TORASUNG 含 torasung）时仍能命中池内简写条目——
          // 精确匹配在此场景失配会导致回写落错条目、原候选误判「不可得」。
          if (itName && nameKey) {
            const shorter = itName.length <= nameKey.length ? itName : nameKey;
            const longer = itName.length <= nameKey.length ? nameKey : itName;
            if (shorter.length >= 6 && longer.includes(shorter)) return true;
          }
          return false;
        });
        const stampEarly = new Date().toISOString();
        if (dup) {
          if (!c.contacts?.length) {
            data.counters.candidatesDeduped += 1;
            await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
            return {
              output: {
                ok: false,
                duplicate: true,
                existingId: dup['id'],
                honest:
                  '该企业已在候选池——去重是后端约束，重复调查消耗应转向新线索。若你掌握该企业的新联系方式，可带 contacts 重试合并回写',
              },
              summary: `去重拦截：${c.legalName.slice(0, 20)} 已在池中`,
            };
          }
          // 合并回写路径：企业已在池——无新主体入池故资格闸不适用；联系方式逐项过裁判闸后合并。
          const validated = validateReportedContacts(c.contacts, data);
          if (!validated.emails.length && !validated.phones.length) {
            return {
              output: {
                ok: false,
                duplicate: true,
                rejectedContacts: validated.rejected,
                honest: '企业已在池中且所报联系方式全部未过裁判闸——evidenceQuote 须为抓取材料逐字切片且值本体须在引文中',
              },
              summary: '合并零产出：联系方式未过裁判闸',
            };
          }
          data.counters.candidatesDeduped += 1;
          // 行锁 delta 合并（竞态根治）：mutation 内按条目最新状态重算并集——
          // 与深抓/扫描器回写并发时互不丢更新；联系方式并集天然幂等可重入（重试安全）。
          let mergeApplied = false;
          let mergedEmails: string[] = [];
          let mergedPhones: string[] = [];
          await ctx.repository.mutateWorkspaceRecord(ctx.principal, companyId, 'PROSPECT_POOL', data.frontierKey, (current) => {
            if (!current) return null;
            const curItems = (current['items'] as Array<Record<string, unknown>> | undefined) ?? [];
            const idx = curItems.findIndex((it) => it['id'] === dup['id']);
            if (idx < 0) return null;
            const target = curItems[idx]!;
            const existingEmails = Array.isArray(target['discoveredEmails']) ? (target['discoveredEmails'] as string[]) : [];
            mergedEmails = [...new Set([...existingEmails, ...validated.emails])].slice(0, 6);
            const existingPhones = Array.isArray(target['discoveredPhones']) ? (target['discoveredPhones'] as string[]) : [];
            // 等价类去重：国际/本地格式同号异写识别（E2E 实证 '+84' 与 '0' 前缀同号并存病灶）
            mergedPhones = dedupePhonesByEquivalence([...existingPhones, ...validated.phones]).slice(0, 4);
            const existingStructured = Array.isArray(target['discoveredContacts'])
              ? (target['discoveredContacts'] as ProspectDiscoveredContact[])
              : [];
            const mergedStructured = mergeProspectContacts(validated.structured, existingStructured);
            const nextItems = curItems.slice();
            nextItems[idx] = {
              ...target,
              discoveredEmails: mergedEmails,
              discoveredPhones: mergedPhones,
              ...(mergedStructured.length ? { discoveredContacts: mergedStructured } : {}),
              contactEnrichedAt: stampEarly,
              contactEnrichedBy: investigationKey,
            };
            mergeApplied = true;
            return { ...current, items: nextItems, updatedAt: stampEarly };
          });
          if (!mergeApplied) {
            return {
              output: { ok: false, honest: '候选池条目并发变更或已移除——请重新核查池状态后再试' },
              summary: '合并中断：池条目并发变更',
            };
          }
          trackYield(data);
          await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
          const rejectedNote = validated.rejected.length ? `；${validated.rejected.length} 项未过闸已拒` : '';
          return {
            output: {
              ok: true,
              merged: true,
              existingId: dup['id'],
              emails: mergedEmails,
              phones: mergedPhones,
              ...(validated.rejected.length ? { rejectedContacts: validated.rejected } : {}),
            },
            summary: `联系方式合并回写：${c.legalName.slice(0, 20)} +${validated.emails.length}邮/${validated.phones.length}话${rejectedNote}`,
          };
        }

        // 以下为新主体入池路径——资格闸强制（qualificationId 必填）
        if (!c.qualificationId)
          throw new Error('拒绝登记：资格研判是入池必经闸——先 investigate_qualify 获取研判 ID（qualificationId），禁止未研判自评分数登记');
        const qualification = data.qualifications.find((q) => q.id === c.qualificationId);
        if (!qualification)
          throw new Error('拒绝登记：资格研判是入池必经闸——先 investigate_qualify 获取研判 ID（qualificationId），禁止未研判自评分数登记');
        const nameMatches = normalizeForAnchor(qualification.legalName) === normalizeForAnchor(c.legalName);
        const domainMatches = !qualification.domain || !domain || qualification.domain === domain;
        if (!nameMatches || !domainMatches)
          throw new Error(`拒绝登记：研判记录主体（${qualification.legalName}）与登记候选不一致——资格研判与登记必须同一主体，不得张冠李戴`);

        // 闸三：证据逐字锚定——quote 必须是本调查实际检索/抓取材料的逐字切片
        const cacheEntry =
          data.evidenceCache.find((e) => e.url === c.sourceUrl) ?? data.evidenceCache.find((e) => domain && domainOf(e.url) === domain);
        if (!cacheEntry)
          throw new Error(
            `拒绝登记：证据缓存中没有 ${c.sourceUrl} 的抓取记录——先用 investigate_fetch_page/investigate_web_search 获取一手材料，禁止凭记忆编造引文`,
          );
        if (!isVerbatimAnchor(c.evidenceQuote, cacheEntry.excerpt))
          throw new Error(`拒绝登记：evidenceQuote 不是来源材料（${cacheEntry.url}）的逐字切片——逐字摘抄原文片段，不得改写/翻译/概括/编造`);

        // 新主体联系方式裁判闸（可选项，随登记入池）
        const newContacts = c.contacts?.length ? validateReportedContacts(c.contacts, data) : null;

        const stamp = new Date().toISOString();
        const item = {
          id: makeProspectId(c.countryCode.toUpperCase(), domain || undefined, c.legalName),
          legalName: c.legalName,
          countryCode: c.countryCode.toUpperCase(),
          ...(domain ? { domain } : {}),
          ...(c.websiteUrl ? { websiteUrl: c.websiteUrl } : {}),
          ...(c.city ? { city: c.city } : {}),
          ...(c.buyerRole ? { buyerRole: c.buyerRole } : {}),
          sliceId: 'investigation',
          sliceDimension: 'INVESTIGATION',
          sliceLabel: data.goal.slice(0, 60),
          discoveryRound: 0,
          sourceTier: cacheEntry.kind === 'page' ? 'T2_FIRST_PARTY' : 'T4_WEB_SIGNAL',
          sourceName: c.sourceName,
          sourceUrl: c.sourceUrl,
          summary: c.summary,
          evidenceExcerpt: c.evidenceQuote,
          matchScore: qualification.matchScore,
          authorityScore: 0,
          aiVerdict: qualification.verdict,
          qualificationId: qualification.id,
          ...(c.buyerCategory ? { aiBuyerCategory: c.buyerCategory } : {}),
          ...(qualification.demandReason ? { aiDemandReason: qualification.demandReason } : {}),
          aiEvidenceQuote: c.evidenceQuote,
          ...(qualification.outreachAngle ? { aiOutreachAngle: qualification.outreachAngle } : {}),
          aiQualificationStage: cacheEntry.kind === 'page' ? 'WEBSITE_DEEP_AI' : 'SNIPPET_AI',
          status: 'NEW',
          discoveredAt: stamp,
          investigationKey: investigationKey,
          ...(newContacts && newContacts.emails.length ? { discoveredEmails: newContacts.emails.slice(0, 6) } : {}),
          ...(newContacts && newContacts.phones.length ? { discoveredPhones: newContacts.phones.slice(0, 4) } : {}),
          ...(newContacts && newContacts.structured.length ? { discoveredContacts: newContacts.structured.slice(0, 8) } : {}),
        };
        // 行锁 delta 入池 + 并发登记竞态重检：两个调查并行登记同一新主体时——
        // 外侧去重读可能双双 miss，锁内按最新状态重检（id 由主体确定性生成，同主体必同 id），后到者去重拦截。
        let racedDuplicate = false;
        await ctx.repository.mutateWorkspaceRecord(ctx.principal, companyId, 'PROSPECT_POOL', data.frontierKey, (current) => {
          const curItems = (current?.['items'] as Array<Record<string, unknown>> | undefined) ?? [];
          if (curItems.some((it) => it['id'] === item.id)) {
            racedDuplicate = true;
            return null;
          }
          const base = current ?? {
            frontierKey: data.frontierKey,
            countryCode: c.countryCode.toUpperCase(),
            productName: data.scope.productName ?? '',
          };
          return { ...base, items: [item as unknown as Record<string, unknown>, ...curItems], updatedAt: stamp };
        });
        if (racedDuplicate) {
          return {
            output: { ok: false, duplicate: true, honest: '该企业已被并发调查登记入池——去重是后端约束，重复调查消耗应转向新线索' },
            summary: `去重拦截：${c.legalName.slice(0, 20)} 并发登记撞车`,
          };
        }
        data.counters.candidatesRegistered += 1;
        trackYield(data);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        const poolSize = items.length + 1;
        return {
          output: { ok: true, prospectId: item.id, stage: item.aiQualificationStage, poolSize },
          summary: `候选入池：${c.legalName.slice(0, 24)}（${qualification.verdict}，锚定✓）`,
        };
      },
    },

    {
      name: 'investigate_register_source',
      description:
        '登记一个信息来源（新闻/公告/目录/门户）及其可追线索。信息源永不进候选池，但其中提到的企业名/项目/中标方是继续调查的种子——leads 字段记录「这条来源提示下一步查什么」。',
      riskLevel: 'write',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        url: z.string().trim().url().max(500),
        title: z.string().trim().min(2).max(300),
        sourceType: z.string().trim().min(2).max(60),
        leads: z.array(z.string().trim().min(2).max(200)).max(10),
        note: z.string().trim().max(300).optional(),
      }),
      execute: async (ctx, input) => {
        const args = input as { investigationKey: string; url: string; title: string; sourceType: string; leads: string[]; note?: string };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        if (data.sources.some((s) => s.url === args.url)) return { output: { ok: false, duplicate: true }, summary: '该来源已登记' };
        data.sources.push({
          id: `src-${randomUUID().slice(0, 8)}`,
          url: args.url,
          ...(domainOf(args.url) ? { domain: domainOf(args.url) } : {}),
          title: args.title,
          sourceType: args.sourceType,
          leads: args.leads,
          ...(args.note ? { note: args.note } : {}),
          registeredAt: new Date().toISOString(),
        });
        data.counters.sourcesRegistered += 1;
        trackYield(data);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        return {
          output: { ok: true, sourceCount: data.sources.length, leadsRegistered: args.leads.length },
          summary: `信息源已登记：${args.title.slice(0, 24)}（${args.leads.length} 条线索）`,
        };
      },
    },

    {
      name: 'investigate_note_gap',
      description:
        '声明一个诚实缺口：什么查不到、为什么（付费数据不可访问/网站不可达/信息不存在/能力未配置）。缺口是调查的合法产出——诚实缺口优于填补幻觉，sufficiency 声明须对缺口有交代。',
      riskLevel: 'write',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        statement: z.string().trim().min(4).max(300),
        reason: z.string().trim().min(4).max(300),
      }),
      execute: async (ctx, input) => {
        const args = input as { investigationKey: string; statement: string; reason: string };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        data.gaps.push({
          id: `gap-${randomUUID().slice(0, 8)}`,
          statement: args.statement,
          reason: args.reason,
          registeredAt: new Date().toISOString(),
        });
        trackYield(data);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        return {
          output: { ok: true, gapCount: data.gaps.length },
          summary: `缺口已声明：${args.statement.slice(0, 30)}`,
        };
      },
    },

    {
      name: 'investigate_sufficiency',
      description:
        '声明调查充分并收尾。自检清单必填：方向覆盖说明（什么方向查了什么结果/为什么放弃）、证据质量说明、缺口是否已声明、死亡方向是否记录死因。后端校验清单完整性——调查史必须能回答「为什么可以停」。',
      riskLevel: 'write',
      approval: 'never',
      inputSchema: z.object({
        investigationKey: keyInput,
        checklist: z.object({
          directionsCoverage: z.string().trim().min(10).max(500),
          evidenceQuality: z.string().trim().min(10).max(400),
          gapsDeclared: z.boolean(),
          deathRecorded: z.boolean(),
        }),
        summary: z.string().trim().min(10).max(600),
      }),
      execute: async (ctx, input) => {
        const args = input as {
          investigationKey: string;
          checklist: { directionsCoverage: string; evidenceQuality: string; gapsDeclared: boolean; deathRecorded: boolean };
          summary: string;
        };
        const companyId = ctx.companyId;
        if (!companyId) throw new Error('调查须在企业作用域内执行');
        const investigationKey = args.investigationKey ?? ctx.threadId;
        if (!investigationKey) throw new Error('调查键缺失且当前无线程上下文——无法归账');
        const data = await loadInvestigation(ctx.repository, ctx.principal, companyId, investigationKey);
        const warnings: string[] = [];
        if (args.checklist.gapsDeclared && data.gaps.length === 0)
          warnings.push('清单声称已声明缺口但记录中无缺口——若确实无缺口请将 gapsDeclared 置否');
        const deadDirections = (data.plan?.directions ?? []).filter((d) => d.status === 'ABANDONED' || d.status === 'EXHAUSTED');
        if (args.checklist.deathRecorded && data.plan && deadDirections.length > 0) {
          const hypothesesDead = (data.plan.hypotheses ?? []).filter((h) => h.status === 'ABANDONED' || h.status === 'REFUTED');
          if (deadDirections.length + hypothesesDead.length === 0) warnings.push('清单声称已记录死因但计划中无死亡方向/假设');
        }
        data.sufficiency = { checklist: args.checklist, summary: args.summary, declaredAt: new Date().toISOString() };
        data.status = 'COMPLETED';
        trackYield(data);
        await saveInvestigation(ctx.repository, ctx.principal, companyId, investigationKey, data);
        // 批次 A-2：以已提交的唯一记录计数——池实况（非 DISMISSED 唯一企业按研判分类）为成果口径，
        // 本调查动作（新增/去重/研判）分别展示。「登记 5+1 报告写 7」式误判即源于口径混同。
        const poolRows = await ctx.repository.listWorkspaceRecords(ctx.principal, companyId, 'PROSPECT_POOL', data.frontierKey);
        const poolItems =
          ((poolRows.find((row) => row.recordKey === data.frontierKey)?.data as Record<string, unknown> | undefined)?.['items'] as
            | Array<Record<string, unknown>>
            | undefined) ?? [];
        const active = poolItems.filter((it) => it['status'] !== 'DISMISSED');
        const poolBuyers = active.filter((it) => it['aiVerdict'] === 'QUALIFIED_BUYER').length;
        const poolPartners = active.filter((it) => it['aiVerdict'] === 'POTENTIAL_PARTNER').length;
        return {
          output: {
            ok: true,
            status: data.status,
            warnings,
            finalCounts: {
              poolUnique: active.length,
              poolBuyers,
              poolPartners,
              registered: data.counters.candidatesRegistered,
              deduped: data.counters.candidatesDeduped,
              qualifyCalls: data.counters.qualifyCalls,
              sources: data.counters.sourcesRegistered,
              gaps: data.gaps.length,
              searches: data.counters.searches,
              fetches: data.counters.fetches,
            },
          },
          summary: `调查收尾：池内唯一企业 ${active.length}（买方 ${poolBuyers}/伙伴 ${poolPartners}），本调查新增 ${data.counters.candidatesRegistered}、去重 ${data.counters.candidatesDeduped}、来源 ${data.counters.sourcesRegistered}、缺口 ${data.gaps.length}`,
        };
      },
    },
  ];
}

// ---------- 辅助 ----------

function unknownDimensions(reason: string): Record<string, { value: string; evidence: string }> {
  const unknown = { value: '未知', evidence: '' };
  return {
    entityReal: { ...unknown },
    productRelevance: { ...unknown },
    buyerRole: { value: `未知（${reason}）`, evidence: '' },
    outsourcingLikelihood: { ...unknown },
    supplyFit: { ...unknown },
    entryPoint: { value: '无', evidence: '' },
    purchaseTiming: { ...unknown },
    contactability: { value: '未定位', evidence: '' },
    evidenceQuality: { value: reason, evidence: '' },
  };
}

let sharedProcurementReader: ReturnType<typeof createPublicProcurement> | null = null;
function lazyProcurementReader(): ReturnType<typeof createPublicProcurement> | null {
  if (process.env['NODE_ENV'] === 'test') return null;
  if (!sharedProcurementReader) {
    try {
      sharedProcurementReader = createPublicProcurement();
    } catch {
      return null;
    }
  }
  return sharedProcurementReader;
}
