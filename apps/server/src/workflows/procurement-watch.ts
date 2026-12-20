import { channelWindows } from './commercial-entry.js';
import { inspectUpstream, upstreamSource, upstreamChanges } from './upstream.js';
import { marketBlocks } from './global-market-portfolio.js';
import { bindTeamChecks, connectNoticePeople } from './buyer-link.js';
import { buyerTimeline } from './buyer-timeline.js';
import { attachProjectHistory, buyerSiteInput, readBuyerHistory, groupBuyers, historyDiff, checkBuyerSites } from './historical-buyers.js';
import { reviewDirectory } from './directory-review.js';
import { lookupDomains, eligibleAddresses, verifyAddresses } from './mailbox-check.js';
import { customsSnapshot, purchaseSource, traceTransactions, type PurchaseSource } from './purchase-history.js';
import type { ProcurementReader } from './procurement-evidence.js';
import { chainSource, traceSupply, supplyView, supplyDiff } from './supply-chain.js';
import type { AwardReader, ModelGateway } from '@firefly/domain';
import { refreshPurchasingTeams, noticeVerificationScope, attachNoticeChecks } from './procurement-qualification.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineWorkflow, StepRetriesExhaustedError } from '@firefly/durable';
import {
  AppError,
  eligibleDomains,
  noticeAddresses,
  procurementProviders,
  readProcurementFindings,
  type Principal,
  type ProcurementClue,
  type ProcurementWatch,
} from '@firefly/shared';
import type { ProcurementNotice } from '@firefly/domain';
import type { MarketAnalysis, Repository } from '../db/types.js';
import type { WebsiteSourceFetcherLike } from '../routes/sources.js';
import type { WorkflowRunner } from './runner.js';
import { marketPublicEvidence, reuseProcurementEvidence } from './procurement-evidence.js';
import { reportCountries, scopeText } from './market-selection.js';
import { noticeClue, datedSignal } from './customer-development.js';
import { reviewMarket } from './source-review.js';
import { buildMarketSearchAiContext } from './ai-execution-context.js';

const kind = 'PROCUREMENT_WATCH';
type Stored = ProcurementWatch & {
  seenHistory?: string[];
  siteQueue?: import('./historical-buyers.js').SiteQueue;
  buyerMemory?: import('@firefly/shared').BuyerMemory[];
  directoryDomains?: string[];
  verifyEmails?: string[];
  upstreamSources?: z.infer<typeof upstreamSource>[];
  buyerSites?: z.infer<typeof buyerSiteInput>[];
  purchaseSources?: PurchaseSource[];
  chainSources?: z.infer<typeof chainSource>[];
  activation: string;
  userId: string;
  lastRound: string;
  notices: ProcurementNotice[];
  verifiedUrls?: string[];
};
type Change = ProcurementWatch['changes'][number];
type Lookup = (
  scope: Record<string, unknown>,
  countries: string[],
) => Promise<{
  procurementNotices: ProcurementNotice[];
  procurementCoverage: Array<{ provider: string | null; countryCode: string; status: string; resultCount: number }>;
}>;
const changed = () => new AppError(409, 'WATCH_CHANGED', '监测进度已变化，请刷新后重新确认。');
const missing = () => new AppError(404, 'WATCH_NOT_FOUND', '当前企业没有这项可跟踪的采购研究。');
const view = ({
  seenHistory: _seenHistory,
  siteQueue: _queue,
  buyerMemory: _memory,
  directoryDomains: _domains,
  verifyEmails: _mail,
  upstreamSources: _upstream,
  buyerSites: _buyerSites,
  purchaseSources: _refs,
  chainSources: _hidden,
  activation: _,
  userId: __,
  lastRound: ___,
  notices: ____,
  verifiedUrls: _____,
  ...data
}: Stored): ProcurementWatch => data;
const cycle = z.object({
  companyId: z.uuid(),
  userId: z.uuid(),
  reportId: z.uuid(),
  activation: z.uuid(),
  cycles: z.number().int().min(1).max(365),
});
export const watchRequest = z.object({
  licensedMarkets: z
    .array(z.string().regex(/^[A-Z]{2}$/))
    .min(1)
    .max(3)
    .optional()
    .describe('仅在用户明确同意将市场和产品查询条件提交 Panjiva 后，选择本报告中最多三个国家单次查授权货运记录，可能消耗额度'),
  directoryDomains: z
    .array(z.hostname().max(253).toLowerCase())
    .min(1)
    .max(3)
    .optional()
    .describe('限已核企业官网域名，明确同意提交 Hunter 后单次查询采购岗位，可能消耗额度'),
  verifyEmails: z
    .array(z.email().toLowerCase())
    .min(1)
    .max(5)
    .optional()
    .describe('只在明确获准提交给 Hunter 时，单次复查已列名的具名企业邮箱，可能消耗额度'),
  trialHsCode: z
    .string()
    .regex(/^\d{6}$/)
    .nullable()
    .optional()
    .describe('仅供海关统计试查，不修改画像或报告，传 null 清除'),
  upstreamSources: z
    .array(upstreamSource)
    .max(8)
    .refine((a) => new Set(a.map((s) => JSON.stringify([s.kind, s.supplier, s.subject, s.url]))).size === a.length, '重复的上游页面')
    .optional()
    .describe(
      '仅 start，按采购单 supplier 原名。subject 是待核企业全称。US_MANIFEST 限 ImportInfo 美国收货方公开页。独立找进口商用 US_TRADE，此时 supplier 填 ImportInfo 发货或收货页面标题中的全名，subject 填实际收货全名，不挂到下游买方，DIRECTORY 限企业官网在职团队页。最多八项，空数组清除，仅作核对。',
    ),
  buyerSites: z
    .array(buyerSiteInput)
    .max(8)
    .optional()
    .describe(
      '用户明确指定或已核实的采购方官网或采购团队页，提交时替换本报告的定向名单，最多八家，逐轮核对。只接受报告内市场的企业全名、国家和公开 HTTPS 网址。英国 ukTraderId 为 HMRC 贸易编号，ukCompanyNumber 为公司注册号，禁止猜测或混用。proofPages 指向买方官网签约或授权披露，receiptSamples 提供已读原文的具名收货日期及税号，tradePreview 只登记已核对的公开进口样本，样本不计订单。',
    ),
  purchaseSources: z
    .array(purchaseSource)
    .max(30)
    .optional()
    .describe('补充有公开来源的企业采购记录，只作待核线索。ref 为原单据号或明确的页面行标识，缺供应商时留空'),
  deepSearch: z.boolean().optional(),
  chainSources: z.array(chainSource).max(24).optional(),
  reportId: z.uuid(),
  action: z.enum(['start', 'pause', 'resume', 'cancel']),
  days: z.number().int().min(1).max(365).optional(),
  revision: z.number().int().nonnegative().optional(),
});

function initial(report: MarketAnalysis): ProcurementWatch | undefined {
  const countries = [...reportCountries(report)].sort();
  const product = scopeText(report.scope['product']);
  if (report.status !== 'COMPLETED' || !['live', 'public-procurement'].includes(report.modelMode) || !product || !countries.length) return;
  return {
    reportId: report.id,
    version: report.version,
    reportHsCode: scopeText(report.scope['hsCode']) || undefined,
    countries,
    product,
    status: 'IDLE',
    revision: 0,
    days: 7,
    completed: 0,
    nextAt: null,
    checkedAt: null,
    message: '可跟踪公开采购和已有项目原文',
    gaps: [],
    changes: [],
    signals: [],
  };
}
async function current(repo: Repository, p: Principal, companyId: string, id: string) {
  return (await repo.listWorkspaceRecords(p, companyId, kind, id)).find((row) => row.recordKey === id)?.data as Stored | undefined;
}

export async function procurementWatches(repo: Repository, p: Principal, companyId: string) {
  const [records, reports] = await Promise.all([repo.listWorkspaceRecords(p, companyId, kind), repo.listMarketAnalyses(p, companyId)]);
  const today = new Date().toISOString().slice(0, 10);
  const items: ProcurementWatch[] = records.map((row) => {
    const item = view(row.data as Stored);
    return {
      ...item,
      reportHsCode: scopeText(reports.find((r) => r.id === item.reportId)?.scope['hsCode']) || undefined,
      signals: item.signals.map((n) => datedSignal(n, today)),
    };
  });
  const keys = new Set<string>();
  for (const report of reports) {
    const item = initial(report);
    if (!item) continue;
    const key = JSON.stringify([item.product, item.countries]);
    if (!keys.has(key) && !items.some((s) => s.reportId === report.id)) items.push(item);
    keys.add(key);
  }
  const projected = await supplyView(
    repo,
    p,
    companyId,
    items.flatMap((item) => [...(item.supply ?? []), ...(item.history ?? [])]),
  );
  return items.map((item) => ({
    ...item,
    supply: projected.filter((t) => !t.basis && t.reportId === item.reportId),
    history: projected.filter((t) => t.basis && t.reportId === item.reportId),
  }));
}

export async function watchedNotices(repo: Repository, p: Principal, companyId: string, report: MarketAnalysis, country: string) {
  const watch = await current(repo, p, companyId, report.id);
  if (!watch?.checkedAt || !watch.countries.includes(country)) return report.analysis['publicProcurement'];
  const cutoff = Math.max(Date.now() - 48 * 3600000, Date.parse(watch.checkedAt) - 30 * 60000);
  return watch.notices.filter(
    (n) => n.countryCode === country && Date.parse(n.checkedAt) >= cutoff && watch.verifiedUrls?.includes(n.sourceUrl),
  );
}

async function authority(repo: Repository, p: Principal) {
  const user = (await repo.listTenantMembers(p)).find((m) => m.id === p.userId);
  if (!user || user.status !== 'ACTIVE' || !['OWNER', 'ADMIN', 'OPERATOR'].includes(user.role))
    throw new AppError(403, 'WATCH_FORBIDDEN', '发起人已无权执行采购监测。');
}
async function save(repo: Repository, p: Principal, companyId: string, data: Stored, event: string) {
  return repo.atomic(p, 'procurement-watch:' + data.reportId, async () => {
    const row = await repo.writeWorkspaceRevision(p, companyId, kind, data.reportId, data.revision, data);
    if (!row) throw changed();
    await repo.appendAudit(p, {
      action: 'PROCUREMENT_WATCH_' + event,
      entityType: 'workspace_record',
      entityId: row.id,
      after: {
        buyerCount: data.buyerMemory?.length ?? 0,
        reportId: data.reportId,
        completed: data.completed,
        status: data.status,
        changes: data.changes.length,
        checkedAt: data.checkedAt,
        gaps: data.gaps,
        revision: data.revision + 1,
        deepSearch: !!data.deepSearch,
        licensedMarkets: data.licensedMarkets ?? [],
        directoryCount: data.directoryDomains?.length ?? 0,
        verificationCount: data.verifyEmails?.length ?? 0,
        upstreamCount: data.upstreamSources?.length ?? 0,
        siteCount: data.buyerSites?.length ?? 0,
        purchaseCount: data.purchaseSources?.length ?? 0,
        trialHsCode: data.trialHsCode ?? null,
        sourceCount: data.chainSources?.length ?? 0,
        supplyProjects: data.supply?.filter((t) => !t.stale).length ?? 0,
      },
    });
    return row.data as Stored;
  });
}

export async function prepareWatch(
  repo: Repository,
  p: Principal,
  companyId: string,
  request: z.output<typeof watchRequest>,
  mailboxEnabled = false,
  licensedEnabled = false,
) {
  const report = await repo.getMarketAnalysis(p, companyId, request.reportId);
  const seed = report && initial(report);
  if (!seed) throw missing();
  const prev = await current(repo, p, companyId, seed.reportId);
  const data: ProcurementWatch & { upstreamSources?: Stored['upstreamSources'] } = prev ?? seed;
  if (request.revision !== undefined && request.revision !== data.revision) throw changed();
  await authority(repo, p);
  const valid = {
    start: ['IDLE', 'CANCELLED', 'COMPLETED'],
    resume: ['PAUSED', 'BLOCKED'],
    pause: ['ACTIVE'],
    cancel: ['ACTIVE', 'PAUSED', 'BLOCKED'],
  };
  if (!valid[request.action].includes(data.status)) throw changed();
  if (
    request.action !== 'start' &&
    (request.upstreamSources ||
      request.buyerSites ||
      request.purchaseSources ||
      request.trialHsCode !== undefined ||
      request.chainSources ||
      request.deepSearch !== undefined)
  )
    throw changed();
  if (
    request.chainSources?.some(
      (r) =>
        !data.signals.some(
          (n) =>
            n.country === r.country &&
            n.noticeId === r.project &&
            (n.pendingReview || n.stage === 'deadline') &&
            n.deadline > new Date().toISOString().slice(0, 10),
        ),
    )
  )
    throw new AppError(400, 'CHAIN_SOURCE_SCOPE', '只能为本报告尚未截止的公告补充供应链依据。');
  if (request.upstreamSources?.some((s) => !data.countries.includes(s.country)))
    throw new AppError(422, 'UPSTREAM_SCOPE', '上游页面必须属于本报告的市场。');
  if (request.buyerSites?.some((s) => !data.countries.includes(s.country)))
    throw new AppError(422, 'BUYER_SITE_SCOPE', '仅可复查本报告范围内的采购方网站。');
  if (request.trialHsCode && report.scope['hsCode'] && request.trialHsCode !== report.scope['hsCode'])
    throw new AppError(422, 'HS_SCOPE', '请沿用报告中的 HS 编码。');
  if (request.licensedMarkets?.length) {
    if (!licensedEnabled) throw new AppError(409, 'SHIPMENT_ACCESS', '当前企业未配置 Panjiva 授权。');
    if (request.action !== 'start' || (request.days ?? 1) !== 1 || request.licensedMarkets.some((c) => !data.countries.includes(c)))
      throw new AppError(422, 'SHIPMENT_SCOPE', '只能对本报告内的市场单次查询授权交易。');
  }
  if (request.directoryDomains?.length) {
    if (!mailboxEnabled) throw new AppError(409, 'DIRECTORY_REQUIRED', '未配置商业联系人服务。');
    const allowed = eligibleDomains(await supplyView(repo, p, companyId, [...(data.supply ?? []), ...(data.history ?? [])]));
    if (request.action !== 'start' || (request.days ?? 1) !== 1 || request.directoryDomains.some((d) => !allowed.has(d)))
      throw new AppError(422, 'DIRECTORY_SCOPE', '仅支持单次查询已核实且归属明确的企业官网域名。');
  }
  if (request.verifyEmails?.length) {
    if (!mailboxEnabled) throw new AppError(409, 'MAIL_VERIFIER_REQUIRED', '未配置邮箱核验服务，仍可核对官网、域名和真实往来。');
    const allowed = eligibleAddresses(
      await supplyView(repo, p, companyId, [...(data.supply ?? []), ...(data.history ?? [])]),
      await noticeVerificationScope(repo, p, companyId, data.signals),
    );
    if (request.action !== 'start' || (request.days ?? 1) !== 1 || request.verifyEmails.some((a) => !allowed.has(a)))
      throw new AppError(422, 'VERIFICATION_SCOPE', '只能单次核验经官网复核的采购岗位公开企业邮箱。');
  }
  const refs = new Map((prev?.purchaseSources ?? []).map((r) => [JSON.stringify([r.country, r.companyId, r.kind, r.ref]), r]));
  for (const r of request.purchaseSources ?? []) {
    const code = scopeText(report.scope['hsCode']) || (request.trialHsCode === undefined ? data.trialHsCode : request.trialHsCode);
    const independent =
      r.identityUrl && data.countries.includes(r.country) && (code ? r.hsCode?.startsWith(code) : r.product === data.product);
    if (
      !independent &&
      !data.supply?.some(
        (t) =>
          !t.stale &&
          t.country === r.country &&
          t.candidates.some(
            (c) => c.companyId === r.companyId && c.company === r.buyer && c.priority !== 'HOLD' && (!c.country || c.country === t.country),
          ),
      )
    )
      throw new AppError(422, 'TRANSACTION_SCOPE', '请核对候选企业登记号。补充新买方须有主体来源、相同市场和对应税号或产品。');
    refs.set(JSON.stringify([r.country, r.companyId, r.kind, r.ref]), r);
  }
  if (refs.size > 60) throw new AppError(422, 'TRANSACTION_LIMIT', '每份报告最多补充 60 条企业交易。');
  const base = {
    ...data,
    licensedMarkets: request.licensedMarkets ? [...new Set(request.licensedMarkets)] : undefined,
    directoryDomains: request.directoryDomains,
    verifyEmails: request.verifyEmails,
    activation: randomUUID(),
    userId: p.userId,
    lastRound: '',
    notices: prev?.notices ?? [],
  };
  switch (request.action) {
    case 'start':
      return {
        ...base,
        upstreamSources: request.upstreamSources ?? prev?.upstreamSources ?? [],
        ...(request.upstreamSources
          ? {
              history: data.history?.map((t) => ({
                ...t,
                importLeads: undefined,
                importReviews: undefined,
                candidates: t.candidates.map(({ supplierResearch: _, upstream: __, ...rest }) => rest),
              })),
            }
          : {}),
        buyerSites: request.buyerSites ?? prev?.buyerSites ?? [],
        purchaseSources: [...refs.values()],
        trialHsCode: request.trialHsCode === undefined ? data.trialHsCode : (request.trialHsCode ?? undefined),
        ...(request.trialHsCode !== undefined && request.trialHsCode !== data.trialHsCode ? { customs: [] } : {}),
        deepSearch: request.deepSearch ?? false,
        chainSources: request.chainSources ?? prev?.chainSources ?? [],
        days: request.days ?? (request.directoryDomains || request.verifyEmails || request.licensedMarkets ? 1 : 7),
        completed: 0,
        status: 'ACTIVE' as const,
        nextAt: new Date().toISOString(),
        message: '等待复查公开来源',
      };
    case 'pause':
      return { ...base, status: 'PAUSED' as const, message: '已暂停采购监测', nextAt: null };
    case 'resume':
      return { ...base, status: 'ACTIVE' as const, message: '继续复查公开来源', nextAt: new Date().toISOString() };
    case 'cancel':
      return { ...base, status: 'CANCELLED' as const, message: '已结束，保留上次复查结果', nextAt: null };
  }
}

export async function changeWatch(
  repo: Repository,
  runner: WorkflowRunner,
  p: Principal,
  companyId: string,
  input: z.output<typeof watchRequest>,
  mailboxEnabled = false,
  licensedEnabled = false,
) {
  if (input.revision === undefined) throw changed();
  const next = await prepareWatch(repo, p, companyId, input, mailboxEnabled, licensedEnabled);
  if (next.status === 'ACTIVE' && !runner.persistent && next.days > 1)
    throw new AppError(409, 'SCHEDULER_REQUIRED', '按天跟踪需要启用持久化任务服务。');
  const plan = await save(repo, p, companyId, next, input.action.toUpperCase());
  if (plan.status === 'ACTIVE') {
    try {
      await runner.startWorkflow(
        'procurement_watch',
        { companyId, reportId: plan.reportId, userId: p.userId, activation: plan.activation, cycles: plan.days - plan.completed },
        { tenantId: p.tenantId, idempotencyKey: plan.activation },
      );
    } catch {
      await save(repo, p, companyId, { ...plan, status: 'BLOCKED', message: '任务启动失败，可恢复重试', nextAt: null }, 'BLOCKED');
      throw new AppError(503, 'WATCH_START_FAILED', '任务启动失败，可恢复重试。');
    }
  }
  const result = view(plan);
  const projected = await supplyView(repo, p, companyId, [...(result.supply ?? []), ...(result.history ?? [])]);
  return { ...result, supply: projected.filter((t) => !t.basis), history: projected.filter((t) => t.basis) };
}

const key = (n: ProcurementClue) => n.country + '|' + n.url;
const contacts = (n: ProcurementClue) =>
  JSON.stringify(n.mailboxChecks?.map((r) => [r.email, r.check.status]).sort() ?? []) +
  (n.details ?? [])
    .filter((f) => f.kind !== 'NOTICE')
    .map((f) => JSON.stringify([f.kind, f.name, f.role, f.email, f.mx, f.sourceUrl, f.tenure, f.authority]))
    .sort()
    .join('|');
const daysLeft = (deadline: string, day: string) => (Date.parse(deadline) - Date.parse(day)) / 86400000;
export function watchDiff(before: ProcurementClue[], fresh: ProcurementClue[], today: string, lastCheck?: string | null) {
  const prior = new Map(before.map((n) => [key(n), n]));
  const changes: Change[] = [];
  for (const n of fresh) {
    const old = prior.get(key(n));
    const add = (kind: Change['kind'], note: string) =>
      changes.push({ kind, title: n.title, note, url: n.url, country: n.country, date: today });
    if (!old) {
      if (n.stage !== 'closed') add('NEW', n.note);
    } else {
      if (n.stage === 'closed' && old.stage !== 'closed') add('CLOSED', n.note);
      else if (n.stage !== 'closed' && old.deadline !== n.deadline)
        add('UPDATED', '截止日由 ' + (old.deadline || '未知') + ' 变为 ' + (n.deadline || '待核对'));
      else if (
        n.stage !== 'closed' &&
        (n.stage !== old.stage ||
          n.buyerWebsite !== old.buyerWebsite ||
          n.deadlineKind !== old.deadlineKind ||
          JSON.stringify(n.reviewReasons) !== JSON.stringify(old.reviewReasons) ||
          n.excerpt !== old.excerpt ||
          n.buyer !== old.buyer ||
          n.title !== old.title)
      )
        add('UPDATED', '公告内容或进度有变，请核对原文。');
      if (n.stage !== 'closed' && contacts(old) !== contacts(n)) add('CONTACT', '公开岗位或联系方式有变化，请复核归属。');
    }
    if (
      n.stage === 'context' &&
      n.pendingReview &&
      n.bidScope === 'DOMESTIC' &&
      n.deadline > today &&
      old?.pendingReview &&
      old.deadline === n.deadline &&
      lastCheck
    ) {
      const left = daysLeft(n.deadline, today);
      const priorLeft = daysLeft(n.deadline, lastCheck.slice(0, 10));
      if ([14, 7, 3].some((d) => left <= d && priorLeft > d))
        add('UPDATED', '距国内投标截止还有 ' + left + ' 天，内部复核当地投标方、供货范围及品牌限制，不代表可直接投标。');
    }
    if (n.stage === 'deadline' && n.deadline) {
      const remaining = daysLeft(n.deadline, today);
      const priorDays = lastCheck && old?.deadline === n.deadline ? daysLeft(n.deadline, lastCheck.slice(0, 10)) : Infinity;
      if (remaining >= 0 && [1, 3, 7].some((day) => remaining <= day && priorDays > day))
        add('DEADLINE', '距截止日还有 ' + remaining + ' 天，请核实当地时间与最新更正。');
    }
  }
  return changes;
}

// 外部补充只能附在本轮已识别的公告下，不能覆盖来源等级、时效、联系人或匹配结论。
export const referenceRequest = z.object({
  reportId: z.uuid(),
  revision: z.number().int().nonnegative(),
  noticeId: z.string().trim().min(1).max(150),
  country: z.string().regex(/^[A-Z]{2}$/),
  summary: z.string().trim().min(5).max(480),
  url: z
    .url({ protocol: /^https$/ })
    .max(900)
    .refine((v) => {
      if (!URL.canParse(v)) return false;
      const u = new URL(v);
      return (
        !u.username &&
        !u.password &&
        !u.port &&
        !u.search &&
        !u.hash &&
        u.hostname.includes('.') &&
        !/^(?:[\d.]+|localhost)$|\.(?:local|invalid|internal)$/i.test(u.hostname)
      );
    }),
});
export async function addProcurementReference(repo: Repository, p: Principal, companyId: string, input: z.infer<typeof referenceRequest>) {
  const plan = await current(repo, p, companyId, input.reportId);
  if (!plan) throw missing();
  await authority(repo, p);
  if (plan.status === 'ACTIVE' || input.revision !== plan.revision) throw changed();
  const matches = plan.signals.filter((n) => n.noticeId === input.noticeId && n.country === input.country);
  if (matches.length !== 1) throw missing();
  const original = matches[0]!;
  if (original.reference) throw new AppError(409, 'REFERENCE_EXISTS', '已有分项核查记录，请先查看原依据。');
  const reference = { url: input.url, summary: input.summary, addedAt: new Date().toISOString() };
  const signals = plan.signals.map((n) => (n === original ? { ...n, reference } : n));
  const result = view(await save(repo, p, companyId, { ...plan, signals }, 'REFERENCE'));
  const projected = await supplyView(repo, p, companyId, [...(result.supply ?? []), ...(result.history ?? [])]);
  return { ...result, supply: projected.filter((t) => !t.basis), history: projected.filter((t) => t.basis) };
}

async function scan(
  repo: Repository,
  p: Principal,
  companyId: string,
  state: Stored,
  lookup: Lookup,
  reader?: WebsiteSourceFetcherLike,
  awards?: AwardReader,
  gateway?: ModelGateway,
  trade?: ProcurementReader,
) {
  const report = await repo.getMarketAnalysis(p, companyId, state.reportId);
  if (!report || !initial(report)) throw missing();
  const blocked = await marketBlocks(repo, p, companyId);
  const original = state;
  const allowed = (entry: { country: string }) => !blocked.has(entry.country);
  const excluded = (entry: { country: string }) => blocked.has(entry.country);
  const countries = state.countries.filter((c) => !blocked.has(c));
  if (!countries.length) throw new AppError(409, 'MARKET_BLOCKED', '本报告国家全部暂停或排除，请在恢复市场后重新开启监测');
  // 旧监测保持原国家范围。仅在当轮剔除受限国家，保留其历史记录，恢复后重新核对。
  state = {
    ...state,
    countries,
    signals: state.signals.filter(allowed),
    upstreamSources: state.upstreamSources?.filter(allowed),
    buyerSites: state.buyerSites?.filter(allowed),
    chainSources: state.chainSources?.filter(allowed),
    purchaseSources: state.purchaseSources?.filter(allowed),
    notices: state.notices.filter((n) => !blocked.has(n.countryCode)),
    history: state.history?.filter(allowed),
    supply: state.supply?.filter(allowed),
    customs: state.customs?.filter(allowed),
  };
  const sourceRows = marketPublicEvidence(await repo.listMarketEvidence(p, report.id)).filter(
    (e) => e.type === 'PURCHASE_SIGNAL' && e.countryCode && state.countries.includes(e.countryCode),
  );
  const coverage = report.analysis['procurementCoverage'];
  const terms: Record<string, string> = {};
  if (Array.isArray(coverage))
    for (const item of coverage) {
      if (item?.keywordSource === 'TRANSLATED' && state.countries.includes(item.countryCode) && typeof item.query === 'string')
        terms[item.countryCode] = item.query;
    }
  const explicit = report.scope['procurementKeywords'];
  const aiSearchCtx = await buildMarketSearchAiContext(repo, p, companyId, {
    ...(state.product ? { productName: state.product } : {}),
    countryCodes: state.countries,
  }).catch(() => null);
  const playbookKeywords: Record<string, string> = {};
  for (const pb of aiSearchCtx?.playbooks ?? []) {
    if ((pb.mode === 'llm' || pb.userEditedFields.includes('searchDirectives')) && pb.searchDirectives.localKeywords[0]) {
      playbookKeywords[pb.countryCode] = pb.searchDirectives.localKeywords[0];
    }
  }
  const scope = {
    ...report.scope,
    countries,
    ...(!scopeText(report.scope['cpvCode']) && aiSearchCtx?.cpvCodes[0] ? { cpvCode: aiSearchCtx.cpvCodes[0] } : {}),
    procurementKeywords: {
      ...(!report.scope['procurementKeyword'] ? terms : {}),
      ...playbookKeywords,
      ...(explicit && typeof explicit === 'object' ? explicit : {}),
    },
  };
  const code = scopeText(report.scope['hsCode']) || state.trialHsCode || '';
  const customsPending = customsSnapshot(trade, state.countries, code, state.customs ?? [], state.completed);
  const [publicData, pages] = await Promise.all([
    lookup(scope, state.countries),
    reader && sourceRows.length ? reviewMarket(reader, sourceRows, false) : undefined,
  ]);
  const checkedAt = new Date().toISOString();
  const today = checkedAt.slice(0, 10);
  const gaps: string[] = [];
  const status: Record<string, string> = {
    UNAVAILABLE: '接口不可用',
    PARTIAL: '只查到部分结果',
    UNSUPPORTED_COUNTRY: '未接入本地采购接口',
    KEYWORD_REQUIRED: '缺少适用的当地产品词',
  };
  if (!publicData.procurementCoverage.length) gaps.push('采购公告接口未启用');
  for (const c of publicData.procurementCoverage)
    if (status[c.status])
      gaps.push(c.countryCode + ' · ' + (procurementProviders[c.provider ?? ''] || '当地采购') + ' · ' + status[c.status]);
  const baseNotices = state.countries.flatMap((c) => reuseProcurementEvidence(report.analysis['publicProcurement'], state.notices, c));
  const previous = state.signals.length ? state.signals : baseNotices.flatMap((n) => noticeClue(n, report.id, state.product, today) ?? []);
  const byUrl = new Map(previous.map((n) => [key(n), n]));
  const fresh: ProcurementClue[] = [];
  for (const n of publicData.procurementNotices) {
    if (!countries.includes(n.countryCode)) continue;
    const clue = noticeClue(n, report.id, state.product, today);
    if (clue) {
      const prior = byUrl.get(key(clue));
      if (prior?.reference && prior.noticeId === clue.noticeId && prior.buyer === clue.buyer) clue.reference = prior.reference;
      fresh.push(clue);
    }
  }
  for (const source of sourceRows) {
    const make = (details: ProcurementClue['details'], checked: string): ProcurementClue => {
      const deadline = details?.find((d) => d.kind === 'NOTICE')?.deadline || '';
      const closed = deadline && deadline < today;
      return {
        url: source.url,
        country: source.countryCode!,
        product: state.product,
        reportId: report.id,
        title: source.title,
        buyer: '',
        deadline,
        checked,
        published: source.publishedAt?.slice(0, 10) ?? '',
        excerpt: source.excerpt.slice(0, 260),
        details,
        stage: closed ? 'closed' : 'context',
        note: closed ? '已截止，可参考采购周期' : '原文已复查，当前需求和规格待核实',
      };
    };
    const baseline = make(
      readProcurementFindings(report.analysis['procurementResearch']).filter((f) => f.anchorUrl === source.url),
      report.createdAt.slice(0, 10),
    );
    if (!byUrl.has(key(baseline))) byUrl.set(key(baseline), baseline);
    if (!pages?.evidence.some((e) => e.sourceUrl === source.url && e.evidenceType === 'PURCHASE_SIGNAL')) {
      gaps.push(source.countryCode + ' · 原文未能重现，请复核 ' + source.title);
      continue;
    }
    fresh.push(
      make(
        pages.analysis.procurementResearch.filter((f) => f.anchorUrl === source.url && f.countryCode === source.countryCode),
        today,
      ),
    );
  }
  // A missing search result cannot prove cancellation. Suppress stale deadline and contact alerts.
  const live = new Map(fresh.map((n) => [key(n), n]));
  const preferred = state.verifyEmails?.length
    ? state.signals.filter((n) => noticeAddresses(n).some((f) => state.verifyEmails!.includes(f.email!.toLowerCase()))).map((n) => n.url)
    : [];
  if (reader) gaps.push(...(await refreshPurchasingTeams(repo, p, companyId, [...live.values()], reader, state.completed, preferred)));
  const keywords: Record<string, string> = {};
  for (const country of state.countries)
    keywords[country] =
      scopeText((scope.procurementKeywords as Record<string, unknown>)[country]) || scopeText(report.scope['procurementKeyword']);
  const pendingHistory = readBuyerHistory(repo, p, companyId, state, keywords, code, trade).catch(() =>
    state.countries.map((country) => ({ country, rows: [], checkedAt, gaps: ['本轮未能读取历史交易，请重试'] })),
  );
  const traced = await traceSupply(
    repo,
    p,
    companyId,
    state,
    [...live.values()],
    state.chainSources ?? [],
    keywords,
    awards,
    reader,
    gateway,
    state.deepSearch && awards && state.countries.includes('BR') ? (await pendingHistory).flatMap((b) => b.rows) : [],
  );
  const registrations = new Map(
    publicData.procurementNotices.flatMap((n) =>
      n.buyerRegistration && n.buyerName ? [[n.countryCode + '|' + n.buyerName, n.buyerRegistration] as const] : [],
    ),
  );
  await traceTransactions(traced.supply, trade, keywords, state.purchaseSources ?? [], state.completed, registrations, state.supply ?? []);
  const history = (await pendingHistory).map((b) => groupBuyers(b, state, traced.supply, [...live.values()], !!reader));
  if (state.upstreamSources?.length) {
    const visible = await supplyView(repo, p, companyId, history);
    gaps.push(...(await inspectUpstream(history, visible, state.upstreamSources, reader, keywords, state.history)));
    const permitted = await supplyView(repo, p, companyId, history);
    for (const t of history)
      t.importLeads = permitted.find((o) => o.reportId === t.reportId && o.country === t.country && o.product === t.product)?.importLeads;
  }
  const siteQueue = { ...state.siteQueue };
  await checkBuyerSites(repo, p, companyId, history, reader, {
    queue: siteQueue,
    hsCode: code,
    preferred: state.verifyEmails,
    sites: state.buyerSites ?? [],
    previous: state.history,
    traderHistory: trade?.inspectTraderHistory,
    lookup: trade?.discoverSites,
    deep: !!state.deepSearch,
    keywords,
    round: state.historyRound ?? 0,
    live: [...live.values()],
  });
  const all = [...traced.supply, ...history];
  const customs = await customsPending;
  const verified = new Map<string, import('@firefly/shared').MailboxCheck>();
  let domains = new Map<string, import('@firefly/shared').DirectoryContact[]>();
  if (state.directoryDomains?.length && trade?.findPurchasers) {
    const latest = await current(repo, p, companyId, state.reportId);
    if (latest?.activation === state.activation && latest.status === 'ACTIVE') {
      await authority(repo, p);
      const eligible = await supplyView(repo, p, companyId, all);
      const result = await lookupDomains(eligible, state.directoryDomains, trade.findPurchasers);
      domains = result.matches;
      gaps.push(...result.gaps);
    }
  }
  for (const t of all)
    for (const c of t.candidates) {
      if (!c.identityChecked || !c.website || t.stale || c.priority === 'HOLD') continue;
      const domain = URL.parse(c.website)?.hostname.replace(/^www[.]/, '');
      if (!domain) continue;
      const old = (t.basis ? state.history : state.supply)
        ?.filter((s) => s.country === t.country && s.product === t.product)
        .flatMap((s) => s.candidates)
        .find((o) => o.company === c.company && o.companyId === c.companyId && o.website === c.website);
      c.directory = domains.get(domain) ?? old?.directory?.filter((r) => Date.now() - Date.parse(r.checkedAt) <= 30 * 86400000);
    }
  const checkedDomains = new Map<string, ReturnType<typeof reviewDirectory>>();
  if (reader)
    await Promise.all(
      all.flatMap((t) =>
        t.candidates.map(async (c) => {
          if (!c.directory?.length || !c.website || !c.identityChecked || t.stale || c.priority === 'HOLD') return;
          const key = JSON.stringify([c.company, c.companyId, c.country, c.website, c.directory]);
          if (!checkedDomains.has(key))
            checkedDomains.set(
              key,
              reviewDirectory(c, reader, AbortSignal.timeout(12000)).catch(() => []),
            );
          c.directoryReviews = await checkedDomains.get(key);
        }),
      ),
    );
  const previousTraces = [...(state.supply ?? []), ...(state.history ?? [])];
  bindTeamChecks(all, previousTraces, new Map());
  const liveNotices = [...live.values()];
  attachNoticeChecks(liveNotices, state.signals, verified);
  if (state.verifyEmails?.length && trade?.verifyMailbox) {
    const latest = await current(repo, p, companyId, state.reportId);
    if (latest?.activation === state.activation && latest.status === 'ACTIVE') {
      await authority(repo, p);
      const signals = await noticeVerificationScope(repo, p, companyId, liveNotices);
      const checks = await verifyAddresses(await supplyView(repo, p, companyId, all), state.verifyEmails, trade.verifyMailbox, signals);
      attachNoticeChecks(liveNotices, state.signals, checks);
      for (const [address, check] of checks) verified.set(address, check);
      if (checks.size !== new Set(state.verifyEmails).size || [...checks.values()].some((c) => c.status === 'UNKNOWN'))
        gaps.push('部分邮箱已不符合核验条件，或第三方未返回明确结论');
    }
  }
  for (const t of all)
    for (const c of t.candidates)
      for (const r of c.directoryReviews ?? []) {
        if (r.status !== 'MATCH') continue;
        const old = (t.basis ? state.history : state.supply)
          ?.filter((s) => s.country === t.country && s.product === t.product)
          .flatMap((s) => s.candidates)
          .find((o) => o.company === c.company && o.companyId === c.companyId && o.website === c.website)
          ?.directoryReviews?.find((o) => o.status === 'MATCH' && o.email === r.email)?.verification;
        const check = verified.get(r.email) ?? old;
        if (check && Date.parse(check.checkedAt) <= Date.now() && Date.now() - Date.parse(check.checkedAt) <= 30 * 86400000)
          r.verification = check;
      }
  for (const t of all)
    for (const c of t.candidates)
      for (const a of c.assurance ?? []) {
        if (!a.email) continue;
        const old = (t.basis ? state.history : state.supply)
          ?.filter((s) => s.country === t.country && s.product === t.product)
          .flatMap((s) => s.candidates)
          .filter((o) => o.company === c.company && o.companyId === c.companyId)
          .flatMap((o) => o.assurance ?? [])
          .find((o) => o.email === a.email && o.name === a.name)?.verification;
        const check = verified.get(a.email.toLowerCase()) ?? old;
        if (check && Date.parse(check.checkedAt) <= Date.now() && Date.now() - Date.parse(check.checkedAt) <= 30 * 86400000)
          a.verification = check;
      }
  if (verified.size) bindTeamChecks(all, previousTraces, verified);
  if (history.some((t) => t.candidates.some((c) => c.assurance?.length)) && live.size) {
    connectNoticePeople(liveNotices, await supplyView(repo, p, companyId, history));
    attachNoticeChecks(liveNotices, state.signals, verified);
  }
  const vietnam = history.find((t) => t.country === 'VN');
  if (vietnam) {
    try {
      attachProjectHistory(vietnam, keywords['VN'] ?? '', await repo.listAwardDocuments(p, companyId));
    } catch {
      gaps.push('本次无法复核已归档的开标和授标原文。');
    }
  }
  for (const t of history) t.channelWindows = channelWindows(t, liveNotices, today);
  for (const market of customs) if (market.gaps.length) gaps.push(market.country + ' · 月度海关统计有缺口，请展开查看数据月份和贸易方向');
  gaps.push(...traced.gaps, ...traced.supply.flatMap((t) => (t.stale ? [] : t.gaps.map((g) => t.country + ' · ' + g))));
  const delta = watchDiff([...byUrl.values()], [...live.values()], today, state.checkedAt);
  for (const market of customs)
    for (const series of market.series) {
      const prev = state.customs
        ?.find((m) => m.country === market.country && m.hsCode === market.hsCode)
        ?.series.find((s) => s.partner === series.partner && s.mirror === series.mirror);
      const latest = series.months.at(-1),
        last = prev?.months.at(-1);
      if (latest && last && latest.month > last.month)
        delta.push({
          kind: 'UPDATED',
          country: market.country,
          date: today,
          title: series.source,
          url: series.url,
          note: '月度数据已更新至 ' + latest.month + '，仅供市场判断。',
        });
    }
  delta.push(...supplyDiff(state.supply ?? [], traced.supply));
  const seenHistory = new Set(state.seenHistory);
  delta.push(...historyDiff(state.history ?? [], history, seenHistory));
  if (state.upstreamSources?.length) delta.push(...upstreamChanges(await supplyView(repo, p, companyId, history), seenHistory));
  const stale = [...byUrl.values()]
    .filter((n) => !live.has(key(n)))
    .map((n) => ({
      ...n,
      pendingReview: false,
      stage: n.stage === 'closed' ? ('closed' as const) : ('context' as const),
      note: '本轮未复核，保留上次原文，暂不作为在招机会。',
    }));
  const rank = (n: ProcurementClue) => (n.stage === 'deadline' ? 0 : n.pendingReview ? 1 : n.stage === 'closed' ? 3 : 2);
  const signals = [...live.values(), ...stale].sort((a, b) => rank(a) - rank(b) || b.checked.localeCompare(a.checked)).slice(0, 100);
  const notices = [...new Map([...publicData.procurementNotices, ...baseNotices].reverse().map((n) => [n.sourceUrl, n])).values()]
    .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))
    .slice(0, 100);
  const verifiedUrls = notices.filter((n) => live.has(n.countryCode + '|' + n.sourceUrl)).map((n) => n.sourceUrl);
  return {
    checkedAt,
    gaps: countries.length === original.countries.length ? gaps : [...gaps, '已跳过暂停或排除的市场，旧记录仅供回看'],
    customs: [...customs, ...(original.customs ?? []).filter(excluded)],
    history: [...history, ...(original.history ?? []).filter(excluded).map((t) => ({ ...t, stale: true }))],
    seenHistory: [...seenHistory].slice(-4096),
    siteQueue: Object.fromEntries(
      Object.entries(siteQueue)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4096),
    ),
    historyRound: (state.historyRound ?? 0) + 1,
    supply: [...traced.supply, ...(original.supply ?? []).filter(excluded).map((t) => ({ ...t, stale: true }))],
    signals: [...signals, ...original.signals.filter(excluded).map((n) => ({ ...n, pendingReview: true }))],
    notices: [...notices.filter((n) => countries.includes(n.countryCode)), ...original.notices.filter((n) => blocked.has(n.countryCode))],
    verifiedUrls,
    delta,
    count: live.size,
  };
}

export function procurementMonitor(
  repo: Repository,
  lookup: Lookup,
  reader?: WebsiteSourceFetcherLike,
  awards?: AwardReader,
  gateway?: ModelGateway,
  trade?: ProcurementReader,
) {
  return defineWorkflow({
    name: 'procurement_watch',
    inputSchema: cycle,
    async run(ctx, input) {
      const p: Principal = { tenantId: ctx.tenantId, userId: input.userId, email: '', role: 'OPERATOR' };
      const active = async () => {
        const state = await current(repo, p, input.companyId, input.reportId);
        return state?.status === 'ACTIVE' && state.activation === input.activation && state.userId === input.userId ? state : null;
      };
      try {
        for (let i = 0; i < input.cycles; i++) {
          const round = input.activation + '-' + i;
          const tick = await ctx.step('schedule-' + i, async () => {
            const state = await active();
            return state ? Math.max(0, Date.parse(state.nextAt!) - Date.now()) : null;
          });
          if (tick === null) return { stopped: true };
          if (tick) await ctx.sleep(tick);
          const result = await ctx.step('inspect-' + i, async () => {
            const state = await active();
            if (!state) return null;
            await authority(repo, p);
            return scan(repo, p, input.companyId, state, lookup, reader, awards, gateway, trade);
          });
          if (!result) return { stopped: true };
          await ctx.step('persist-' + i, async () => {
            const state = await active();
            if (!state || state.lastRound === round) return;
            await authority(repo, p);
            const completed = state.completed + 1;
            const done = completed >= state.days;
            const { delta, count, ...values } = result;
            const buyerMemory = buyerTimeline({ ...state, ...values }, state.buyerMemory ?? buyerTimeline(state));
            await save(
              repo,
              p,
              input.companyId,
              {
                ...state,
                ...values,
                buyerMemory,
                completed,
                lastRound: round,
                changes: [...delta, ...state.changes].slice(0, 30),
                status: done ? 'COMPLETED' : 'ACTIVE',
                nextAt: done ? null : new Date(Date.now() + 86400000).toISOString(),
                message: '本轮复核 ' + count + ' 条，新增或变化 ' + delta.length + ' 项。' + (values.gaps.length ? '有来源未查全。' : ''),
              },
              'RESULT',
            );
          });
        }
        return { completed: true };
      } catch (e) {
        if (!(e instanceof AppError || e instanceof StepRetriesExhaustedError)) throw e;
        await ctx.step('block', async () => {
          const state = await active();
          if (state)
            await save(
              repo,
              p,
              input.companyId,
              { ...state, status: 'BLOCKED', nextAt: null, message: e instanceof AppError ? e.message : '监测异常，请核对来源后恢复' },
              'BLOCKED',
            );
        });
        throw e;
      }
    },
  });
}
