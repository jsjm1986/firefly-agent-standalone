import { marketBlocks } from './global-market-portfolio.js';
import { companyKey } from './sales-decision.js';
import { supplyView } from './supply-chain.js';
import { qualifyProcurement } from './procurement-qualification.js';
import { buyerSite, procurementStage, type ProcurementNotice } from '@firefly/domain';
import {
  procurementProviders,
  readProcurementFindings,
  AppError,
  type AccountReview,
  type Development,
  type Principal,
  type ProcurementClue,
  type ProcurementWatch,
} from '@firefly/shared';
import type { Customer, Repository } from '../db/types.js';
import { discoveryFeedback } from './buyer-feedback.js';
import { noticeContacts } from './procurement-evidence.js';
import { confirmedOutreachChannel } from '../db/customer-verification.js';
import { loadCustomerQueue } from './customer-queue.js';
import { scopeText as str, scopeList } from './market-selection.js';

type RecordData = Record<string, unknown>;
const rows = (values: unknown): RecordData[] => (Array.isArray(values) ? values.filter((v) => v && typeof v === 'object') : []);
const clean = (v: unknown, n = 160) => str(v).replace(/\s+/g, ' ').slice(0, n);
const iso = (v: unknown) => str(v).slice(0, 10);
const validDay = (s: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const link = (v: unknown) => {
  try {
    const u = new URL(str(v));
    return ['http:', 'https:'].includes(u.protocol) && !u.hostname.endsWith('.invalid') && !u.username && !u.password ? u.href : '';
  } catch {
    return '';
  }
};
const simulated = (mode: string) => ['simulated', 'curated-demo', 'fake', 'archived-public'].includes(mode);
const rank = { deadline: 0, context: 1, closed: 2 };

export function noticeClue(n: ProcurementNotice, reportId: string, product: string, today: string): ProcurementClue | undefined {
  const url = link(n.sourceUrl);
  if (!url || !Object.hasOwn(procurementProviders, n.provider) || !str(n.id) || !str(n.sourceExcerpt) || !validDay(iso(n.checkedAt)))
    return;
  const deadline = iso(n.submissionDeadline);
  const state = procurementStage(n, today);
  const closed = ['CLOSED', 'RESULT', 'CANCELLED'].includes(state);
  // 只有日期，没有当地具体时刻的当日公告也需回到原文确认。
  const site = buyerSite([n.buyerWebsite]);
  const reviewReasons = scopeList(n.reviewReasons);
  const pending =
    n.provider !== 'VIETNAM' &&
    n.bidScope !== 'DOMESTIC' &&
    state === 'NOTICE' &&
    n.relevance === 'PRODUCT' &&
    !reviewReasons.length &&
    validDay(deadline) &&
    deadline > today &&
    !!str(n.buyerName);
  const note = pending
    ? '有截止日，请核对公告变更、当地时间和准入条件'
    : closed
      ? '历史、已截止或已撤销，可研究采购周期'
      : reviewReasons.length
        ? '请先确认这些条件，再决定是否跟进'
        : n.relevance === 'CATEGORY'
          ? '品类相近，产品和采购进度待核实'
          : '采购进度或截止时间待核实';
  return {
    provider: n.provider,
    noticeId: n.id,
    ...(site ? { buyerWebsite: site } : {}),
    ...(n.deadlineKind ? { deadlineKind: n.deadlineKind } : {}),
    ...(reviewReasons.length ? { reviewReasons } : {}),
    ...(n.bidScope ? { bidScope: n.bidScope } : {}),
    pendingReview: !pending && state === 'NOTICE' && !!deadline && deadline > today,
    title: clean(n.title),
    buyer: clean(n.buyerName),
    url,
    country: str(n.countryCode),
    reportId,
    product,
    ...(n.contact || n.projectContacts?.length ? { details: noticeContacts([n]) } : {}),
    checked: iso(n.checkedAt),
    published: iso(n.publishedAt),
    deadline: validDay(deadline) ? deadline : '',
    excerpt: clean(n.sourceExcerpt, 260),
    note:
      (reviewReasons.length ? reviewReasons.join('。') + '。' : '') +
      (n.provider === 'VIETNAM' ? '越南公告镜像，需核对官方原件。' : '') +
      (n.bidScope === 'DOMESTIC'
        ? '国内招标，先核对当地投标资格和合作渠道。查分项清单、供货品牌限制和本地投标商，开标后追踪正式结果。'
        : '') +
      note,
    stage: pending ? 'deadline' : closed ? 'closed' : 'context',
  };
}

export function datedSignal(n: ProcurementClue, today: string): ProcurementClue {
  if (!n.deadline || n.deadline > today || n.stage === 'closed') return n;
  return {
    ...n,
    pendingReview: false,
    stage: n.deadline < today ? 'closed' : 'context',
    note: n.deadline < today ? '已过截止日期，仅参考采购周期' : '今日截止，须核实当地时间和更正公告',
  };
}

async function procurement(repo: Repository, p: Principal, companyId: string) {
  const [reports, jobs, watches] = await Promise.all([
    repo.listMarketAnalyses(p, companyId),
    repo.listCompanyDiscoveryJobs(p, companyId),
    repo.listWorkspaceRecords(p, companyId, 'PROCUREMENT_WATCH'),
  ]);
  const live = reports.filter((r) => r.status === 'COMPLETED' && !simulated(r.modelMode));
  const reportProducts = new Map(live.map((r) => [r.id, str(r.scope['product'])]));
  const inputs = [
    ...watches
      .map((w) => w.data as ProcurementWatch)
      .filter((w) => w.checkedAt && reportProducts.has(w.reportId))
      .map((w) => ({ reportId: w.reportId, data: { watch: w } as RecordData, created: w.checkedAt! })),
    ...live.map((r) => ({ reportId: r.id, data: r.analysis, created: r.createdAt })),
    ...jobs
      .filter((j) => !simulated(j.modelMode) && j.status === 'COMPLETED' && reportProducts.has(j.marketAnalysisId))
      .map((j) => ({ reportId: j.marketAnalysisId, data: j.criteria, created: j.createdAt })),
  ].sort((a, b) => b.created.localeCompare(a.created));
  const notices = new Map<string, ProcurementClue>();
  const today = new Date().toISOString().slice(0, 10);
  const coverage = new Map<string, string>();
  const missing: Record<string, string> = {
    UNAVAILABLE: '采购接口暂时不可用',
    PARTIAL: '仅查到部分公告',
    UNSUPPORTED_COUNTRY: '未覆盖当地采购平台',
    KEYWORD_REQUIRED: '需要当地采购关键词',
  };
  for (const { reportId, data } of inputs) {
    const product = reportProducts.get(reportId)!;
    const watch = data['watch'] as ProcurementWatch | undefined;
    if (watch && Array.isArray(watch.signals) && Array.isArray(watch.gaps)) {
      for (const n of watch.signals) {
        const key = [n.url, n.country, product].join('|');
        if (!notices.has(key)) notices.set(key, datedSignal(n, today));
      }
      for (const gap of watch.gaps) coverage.set(product + ' · ' + gap, '需复核');
      for (const code of watch.countries)
        for (const suffix of ['', ...Object.values(procurementProviders).map((v) => ' · ' + v)]) {
          const key = product + ' · ' + code + suffix;
          if (!coverage.has(key)) coverage.set(key, '');
        }
      continue;
    }
    for (const item of rows(data['procurementCoverage'])) {
      const name = procurementProviders[str(item['provider'])];
      const key = product + ' · ' + str(item['countryCode']) + (name ? ' · ' + name : '');
      if (!coverage.has(key)) coverage.set(key, missing[str(item['status'])] ?? '');
    }
    for (const item of rows(data['publicProcurement'])) {
      const n = item as unknown as ProcurementNotice;
      const key = [n.sourceUrl, n.countryCode, product].join('|');
      const clue = noticeClue(n, reportId, product, today);
      if (clue && !notices.has(key)) notices.set(key, clue);
    }
  }
  const signals = [...notices.values()];
  const findings = new Map(live.slice(0, 10).map((r) => [r.id, readProcurementFindings(r.analysis['procurementResearch'])]));
  const visited = new Set(signals.map((n) => n.url));
  // 补充近期报告的已对照摘录。没有公告进度的一律只作研究依据。
  for (const part of await Promise.all(live.slice(0, 10).map((r) => repo.listMarketEvidence(p, r.id)))) {
    for (const e of part) {
      const url = link(e.sourceUrl);
      if (!url || visited.has(url) || e.evidenceType !== 'PURCHASE_SIGNAL' || !e.verifiedAt || !str(e.sourceExcerpt)) continue;
      visited.add(url);
      const details = findings.get(e.marketAnalysisId)?.filter((f) => f.anchorUrl === e.sourceUrl && f.countryCode === e.countryCode) ?? [];
      const deadline = details.find((f) => f.kind === 'NOTICE')?.deadline || '';
      const closed = !!deadline && deadline < today;
      signals.push({
        title: clean(e.sourceTitle),
        buyer: '',
        url,
        country: str(e.countryCode),
        reportId: e.marketAnalysisId,
        product: reportProducts.get(e.marketAnalysisId)!,
        checked: iso(e.verifiedAt),
        published: iso(e.publishedAt),
        deadline,
        excerpt: clean(e.sourceExcerpt, 260),
        ...(details.length ? { details } : {}),
        note: closed ? '已截止，可研究采购周期' : '已对照原文，当前需求和时间待确认',
        stage: closed ? 'closed' : 'context',
      });
    }
  }
  signals.sort(
    (a, b) =>
      rank[a.stage] - rank[b.stage] ||
      Number(!!b.pendingReview) - Number(!!a.pendingReview) ||
      (a.stage === 'deadline' ? a.deadline.localeCompare(b.deadline) : b.checked.localeCompare(a.checked)),
  );
  const traces = await supplyView(
    repo,
    p,
    companyId,
    watches
      .map((r) => r.data as ProcurementWatch)
      .filter((w) => reportProducts.has(w.reportId))
      .flatMap((w) => [...(w.supply ?? []), ...(w.history ?? [])]),
  );
  return {
    signals,
    supply: traces.filter((t) => !t.basis),
    history: traces.filter((t) => t.basis === 'HISTORY'),
    reports: live.length,
    gaps: [...coverage].flatMap(([key, gap]) => (gap ? [key + ' · ' + gap] : [])),
  };
}

function researchOf(c: Customer): AccountReview['research'] {
  const profile = c.profile;
  const origin = rows(profile['researchOrigins']).at(-1);
  const recent = rows(profile['projectAndPurchaseSignals']).sort((a, b) => str(b['observedAt']).localeCompare(str(a['observedAt'])))[0];
  return {
    signal: clean(recent?.['signal'] || profile['currentSignal'] || profile['businessSummary']),
    observed: iso(recent?.['observedAt']),
    missing: scopeList(profile['nextIntelligenceTasks'])
      .slice(0, 3)
      .map((v) => clean(v)),
    requirements: scopeList(profile['procurementRequirements'])
      .slice(0, 3)
      .map((v) => clean(v)),
    source: origin?.['leadId'] && origin['jobId'] ? { jobId: str(origin['jobId']), leadId: str(origin['leadId']) } : null,
  };
}

const order = ['receipt', 'reply', 'follow', 'check', 'introduce', 'wait', 'blocked'] as const;
type Decision = Pick<AccountReview, 'action' | 'why' | 'next' | 'due'>;
function decide(
  c: Customer,
  q: ReturnType<Awaited<ReturnType<typeof loadCustomerQueue>>>,
  info: Pick<AccountReview, 'drafts' | 'roles' | 'channelTypes' | 'research' | 'notices'>,
): Decision {
  const { conversation, lastMessage, followUp, action, restriction, now } = q;
  const { drafts, roles, channelTypes, research, notices } = info;
  const due = action.dueAt;
  const open = followUp?.status === 'OPEN' ? followUp : null;
  const inbound = conversation?.state === 'NEEDS_REPLY';
  const future = !!c.nextActionAt && Date.parse(c.nextActionAt) > now;
  if (restriction || c.status === 'DISQUALIFIED')
    return {
      action: 'blocked',
      why: restriction?.reason || '客户已排除',
      next: restriction?.until ? '暂停联系，到期复查' : '停止联系，仅查看记录',
      due: restriction?.until ?? null,
    };
  if (drafts.some((d) => d.status === 'SENDING' || d.status === 'COPIED'))
    return { action: 'receipt', why: '已有发送中或已复制的草稿', next: '核实是否已发出，避免重复联系', due: null };
  if (conversation?.state === 'CHECK_HISTORY')
    return { action: 'check', why: '最新消息与会话状态不一致', next: '先核对往来、站外回执和已有草稿，避免重复回复', due: null };
  if (c.status === 'VERIFYING' || !channelTypes.length)
    return {
      action: 'check',
      why: inbound ? '已有来信，需确认客户身份和渠道' : '联系渠道或客户身份待核验',
      next: '核实企业主体、联系人职责与渠道归属',
      due,
    };
  if (q.feedback)
    return {
      ...q.feedback,
      due: q.feedback.action === 'reply' ? (conversation?.lastMessageAt ?? null) : (q.feedback.dueAt ?? null),
      next: (q.feedback.action === 'reply' && drafts.some((d) => d.kind === 'reply') ? '先核对已有回复草稿。' : '') + q.feedback.next,
    };
  if (inbound)
    return {
      action: 'reply',
      why: '有新来信',
      next: drafts.some((d) => d.kind === 'reply') ? '对照最新来信复核已有回复' : '先解决客户上次提出的问题',
      due: conversation.lastMessageAt,
    };
  if (q.salesDecision?.route === 'HOLD' || q.salesDecision?.route === 'NURTURE')
    return { action: q.salesDecision.route === 'HOLD' ? 'check' : 'wait', why: q.salesDecision.reason, next: q.salesDecision.reason, due };
  if (future && (!lastMessage || c.status === 'NURTURING' || !due || Date.parse(due) > now))
    return { action: 'wait', why: '未到计划联系时间', next: c.nextAction || '复查上次约定和业务变化', due: c.nextActionAt };
  if (action.queue === 'FOLLOW') return { action: 'follow', why: '约定或内部任务到期，请先核对上次往来', next: action.text, due };
  if (notices.length)
    return { action: 'check', why: '发现同国同名主体的采购公告', next: '核对公司注册信息及项目范围，确认是否为同一买家', due };
  if (!lastMessage && ['READY_FOR_OUTREACH', 'ACTIVE'].includes(c.status))
    return {
      action: 'introduce',
      why: drafts.length ? '已有首封草稿' : '尚无往来，已确认联系渠道',
      next: drafts.length ? '查看已有草稿与依据' : roles.length ? '围绕对方职责询问准入或实际需求' : '先确认负责采购或业务评估的部门',
      due,
    };
  if (open && Date.parse(open.dueAt) > now) return { action: 'wait', why: '已安排下次跟进', next: open.recommendedAction, due: open.dueAt };
  if (lastMessage && now - Date.parse(lastMessage.occurredAt) >= 30 * 86400000)
    return {
      action: 'check',
      why: '已有 30 天没有新往来',
      next: research.missing[0] || '查项目进展、采购周期和负责人变化，有新依据再联系',
      due,
    };
  return { action: 'wait', why: '等待客户回应或新进展', next: action.text, due };
}

export async function customerDevelopment(repo: Repository, p: Principal, companyId: string): Promise<Development> {
  if (!(await repo.getCompany(p, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '本方企业不存在');
  const [customers, queue, drafts, channels, market, blocked] = await Promise.all([
    repo.listCustomers(p, companyId),
    loadCustomerQueue(repo, p, companyId),
    repo.openDrafts(p, companyId),
    repo.listCompanyChannels(p, companyId),
    procurement(repo, p, companyId),
    marketBlocks(repo, p, companyId),
  ]);
  const group = <T extends { customerId: string }>(list: T[]) => {
    const byId = new Map<string, T[]>();
    for (const row of list) {
      const bucket = byId.get(row.customerId) ?? [];
      bucket.push(row);
      byId.set(row.customerId, bucket);
    }
    return byId;
  };
  const byChannel = group(channels.filter(confirmedOutreachChannel));
  const byDraft = group(drafts);
  const key = (country: string, name: string) => country + '|' + companyKey(name);
  const byBuyer = new Map<string, string[]>();
  for (const n of market.signals.filter((n) => n.stage === 'deadline' && !blocked.has(n.country))) {
    const id = key(n.country, n.buyer);
    byBuyer.set(id, [...(byBuyer.get(id) ?? []), n.url]);
  }
  const counts = { receipt: 0, reply: 0, follow: 0, check: 0, introduce: 0, wait: 0, blocked: 0 };
  const accounts = customers
    .map((c): AccountReview => {
      const q = queue(c);
      const { lastMessage: m, opportunity: o } = q;
      const info = {
        research: researchOf(c),
        roles: [...new Set(c.contacts.map((person) => clean(person.jobTitle, 80)).filter(Boolean))].slice(0, 4),
        channelTypes: [...new Set(byChannel.get(c.id)?.map((d) => d.type))],
        drafts: (byDraft.get(c.id) ?? []).map(({ id, kind, status }) => ({ id, kind, status })),
        notices: byBuyer.get(key(c.countryCode, c.legalName)) ?? [],
      };
      const decision = decide(c, q, info);
      counts[decision.action]++;
      return {
        id: c.id,
        name: c.legalName,
        country: c.countryCode,
        buyerType: c.buyerType,
        ...info,
        ...decision,
        example: c.profile['dataStatus'] === 'CURATED_DEMO' || c.profile['sourceType'] === 'EXERCISE' || !!c.domain?.endsWith('.invalid'),
        last: m ? { at: m.occurredAt, inbound: m.direction === 'INBOUND', text: clean(m.chineseText || m.originalText) } : null,
        deal:
          o && ['ACTIVE', 'ON_HOLD'].includes(o.status)
            ? { title: o.title, confirmed: o.demandConfirmed, next: o.sellerNextStep, due: o.nextStepAt }
            : null,
      };
    })
    .sort(
      (a, b) =>
        Number(a.example) - Number(b.example) ||
        order.indexOf(a.action) - order.indexOf(b.action) ||
        (a.due ?? '9999').localeCompare(b.due ?? '9999') ||
        a.name.localeCompare(b.name),
    );
  const scopes = new Map<string, Set<string>>();
  for (const { data } of await repo.listWorkspaceRecords(p, companyId, 'TARGET_MARKET')) {
    const product = str(data['product']),
      code = str(data['countryCode']);
    if (product && code && !blocked.has(code) && data['state'] === 'ACTIVE') {
      if (!scopes.has(product)) scopes.set(product, new Set());
      scopes.get(product)!.add(code);
    }
  }
  // 工作台仅展示近期选定产品。单个产品的完整统计可在对话中按国家复查。
  const learning = (
    await Promise.all(
      [...scopes].slice(0, 5).map(async ([product, countries]) => {
        const feedback = await discoveryFeedback(repo, p, companyId, { product, countries: [...countries] });
        return feedback.learning.map((row) => ({ ...row, product }));
      }),
    )
  ).flat();
  const procurementSummary = await qualifyProcurement(repo, p, companyId, market.signals, customers, channels);
  return { ...market, counts, total: accounts.length, accounts, learning, procurementSummary };
}
