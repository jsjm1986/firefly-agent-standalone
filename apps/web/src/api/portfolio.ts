/**
 * 经营看板（/portfolio）数据层。
 *
 * 读取契约（服务端并行实现中，双路径容错）：
 * - 主路径：GET /companies/:cid/customer-portfolio?view&assignee&country&source&status&search&page
 *   返回 { items, groups, summary, total, page, pageSize, queues? } 服务端聚合；
 * - 兜底路径：POST /workspace/open 聚合快照（customers/conversations(含 messages)/followUps/
 *   opportunities/members），端点未就绪时在前端按同一语义本地聚合，页面功能保持可用。
 *
 * 本地聚合的队列语义移植自 domain/account-queue.ts（七态 VERIFY/FIRST_TOUCH/REPLY/
 * FOLLOW/OPPORTUNITY/ENGAGED/CLOSED），视图与汇总口径对齐旧系统 customer-workspace 路由。
 */
import { asArray, asBoolean, asNumber, asRecord, asString, isRecord, pick } from '../utils/parse';
import { countryNameZh } from '../utils/geography';
import { apiRequest } from './client';
import { probeEndpoint } from './endpoint-probe';

/* ---------- 规范化类型 ---------- */

export type PortfolioView = 'ALL' | 'NEEDS_ACTION' | 'INACTIVE' | 'ACTIVE_OPPORTUNITY' | 'NURTURING';

export type PortfolioQuery = {
  view: PortfolioView;
  assignee: string;
  country: string;
  source: string;
  status: string;
  queue: string;
  batch: string;
  search: string;
  page: number;
  pageSize: number;
};

/** 入池批次血缘（BE-00 配套）：行级归属与池级汇总共用形状。 */
export type PortfolioBatch = {
  jobId: string;
  label: string;
  collectedAt: string;
  automatic: boolean;
};

export type PortfolioCustomer = {
  id: string;
  legalName: string;
  countryCode: string;
  buyerType: string;
  status: string;
  ownerUserId: string;
  nextAction: string;
  nextActionAt: string;
  domain: string;
  tags: string[];
  sourceLeadId: string;
  sourceType: string;
  dataStatus: string;
  contactNames: string[];
  contactEmails: string[];
  marketScope: string;
  sourceLabel: string;
  createdAt: string;
  updatedAt: string;
  /** profile.researchOrigins 存在 = 获客入库来源（对齐服务端 source=DISCOVERY 判定）。 */
  hasResearchOrigins: boolean;
  /** profile.intakeReferences 存在 = 自有录入来源（对齐服务端 source=OWN 判定）。 */
  hasIntakeReferences: boolean;
  /** 批次血缘原始条目（本地兜底批次过滤用，仅保留 jobId/batchLabel/collectedAt/automatic 四字段）。 */
  researchOrigins: Array<{ jobId: string; batchLabel: string; collectedAt: string; automatic: boolean }>;
};

export type PortfolioWork = {
  queue: string;
  action: string;
  text: string;
  dueAt: string;
};

export type PortfolioRow = {
  customer: PortfolioCustomer;
  work: PortfolioWork | null;
  lastActivityAt: string;
  daysInactive: number;
  batches: PortfolioBatch[];
  needsAction: boolean;
  latestMessage: { direction: string; channelType: string; chineseText: string } | null;
  conversationState: string;
  opportunity: { id: string; title: string; stage: string; status: string; nextStep: string; nextStepAt: string } | null;
  followUp: { id: string; status: string; priority: string; dueAt: string; recommendedAction: string } | null;
};

export type PortfolioGroup = { name: string; count: number };

export type PortfolioSummary = {
  all: number;
  needsAction: number;
  inactive: number;
  activeOpportunities: number;
  nurturing: number;
};

export type PortfolioMember = {
  id: string;
  displayName: string;
  email: string;
  role: string;
};

export type PortfolioData = {
  items: PortfolioRow[];
  total: number;
  page: number;
  pageSize: number;
  summary: PortfolioSummary;
  groups: { country: PortfolioGroup[]; buyerType: PortfolioGroup[]; status: PortfolioGroup[]; assignee: PortfolioGroup[] };
  queues: Record<string, number>;
  /** 池级批次汇总：过滤器枚举数据源。 */
  batches: Array<{ jobId: string; label: string; count: number; automatic: boolean; latestAt: string }>;
  /** true = 服务端聚合端点未就绪，当前为工作区数据本地汇总。 */
  degraded: boolean;
};

/* ---------- 解析 ---------- */

function asStringList(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function parseCustomer(raw: unknown): PortfolioCustomer | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  const profile = asRecord(raw.profile);
  const contacts = asArray(raw.contacts).filter(isRecord);
  return {
    id,
    legalName: asString(raw.legalName, '未命名客户'),
    countryCode: asString(raw.countryCode),
    buyerType: asString(raw.buyerType),
    status: asString(raw.status),
    ownerUserId: asString(raw.ownerUserId),
    nextAction: asString(raw.nextAction),
    nextActionAt: asString(raw.nextActionAt),
    domain: asString(raw.domain),
    tags: asStringList(raw.tags),
    sourceLeadId: asString(raw.sourceLeadId),
    sourceType: asString(profile.sourceType),
    dataStatus: asString(profile.dataStatus),
    contactNames: contacts.map((contact) => asString(contact.fullName)).filter(Boolean),
    contactEmails: contacts.map((contact) => asString(contact.email)).filter(Boolean),
    marketScope: asString(profile.marketScope),
    sourceLabel: asString(profile.sourceLabel),
    createdAt: asString(raw.createdAt),
    updatedAt: asString(raw.updatedAt),
    hasResearchOrigins: asArray(profile.researchOrigins).length > 0,
    hasIntakeReferences: asArray(profile.intakeReferences).length > 0,
    researchOrigins: asArray(profile.researchOrigins)
      .filter(isRecord)
      .map((origin) => ({
        jobId: asString(origin.jobId),
        batchLabel: asString(origin.batchLabel),
        collectedAt: asString(origin.collectedAt),
        automatic: asBoolean(origin.automatic),
      }))
      .filter((origin) => origin.jobId.length > 0),
  };
}

function parseWork(raw: unknown): PortfolioWork | null {
  if (!isRecord(raw)) return null;
  const queue = asString(raw.queue);
  if (!queue) return null;
  return { queue, action: asString(raw.action), text: asString(raw.text), dueAt: asString(raw.dueAt) };
}

function parseRow(raw: unknown): PortfolioRow | null {
  if (!isRecord(raw)) return null;
  const customer = parseCustomer(raw.customer);
  if (!customer) return null;
  const message = isRecord(raw.latestMessage) ? raw.latestMessage : null;
  const opportunity = isRecord(raw.opportunity) ? raw.opportunity : null;
  const followUp = isRecord(raw.followUp) ? raw.followUp : null;
  return {
    customer,
    work: parseWork(raw.work),
    lastActivityAt: asString(raw.lastActivityAt),
    daysInactive: asNumber(raw.daysInactive, 0),
    batches: asArray(raw.batches)
      .filter(isRecord)
      .map((b) => ({
        jobId: asString(b.jobId),
        label: asString(b.label),
        collectedAt: asString(b.collectedAt),
        automatic: asBoolean(b.automatic),
      }))
      .filter((b) => b.jobId.length > 0),
    needsAction: asBoolean(raw.needsAction),
    latestMessage: message
      ? { direction: asString(message.direction), channelType: asString(message.channelType), chineseText: asString(message.chineseText) }
      : null,
    conversationState: asString(raw.conversationState),
    opportunity: opportunity
      ? {
          id: asString(opportunity.id),
          title: asString(opportunity.title),
          stage: asString(opportunity.stage),
          status: asString(opportunity.status),
          nextStep: asString(opportunity.nextStep) || asString(opportunity.sellerNextStep),
          nextStepAt: asString(opportunity.nextStepAt),
        }
      : null,
    followUp: followUp
      ? {
          id: asString(followUp.id),
          status: asString(followUp.status),
          priority: asString(followUp.priority),
          dueAt: asString(followUp.dueAt),
          recommendedAction: asString(followUp.recommendedAction),
        }
      : null,
  };
}

function parseGroups(raw: unknown): PortfolioGroup[] {
  const out: PortfolioGroup[] = [];
  for (const item of asArray(raw)) {
    if (!isRecord(item)) continue;
    out.push({ name: asString(item.name, '未分类'), count: asNumber(item.count, 0) });
  }
  return out;
}

/* ---------- 工作区快照（兜底来源 + 成员名单） ---------- */

export type PortfolioWorkspace = {
  companyId: string;
  members: PortfolioMember[];
  customers: PortfolioCustomer[];
  conversations: Array<{
    customerId: string;
    state: string;
    lastMessageAt: string;
    messages: Array<{ occurredAt: string; direction: string; channelType: string; chineseText: string }>;
  }>;
  followUps: Array<{
    customerId: string;
    id: string;
    status: string;
    priority: string;
    dueAt: string;
    recommendedAction: string;
    updatedAt: string;
  }>;
  opportunities: Array<{
    customerId: string;
    id: string;
    title: string;
    stage: string;
    status: string;
    nextStep: string;
    nextStepAt: string;
    updatedAt: string;
  }>;
};

/** 打开工作区聚合快照：经营看板的公司 id、成员名单与兜底数据源。 */
export async function openPortfolioWorkspace(signal?: AbortSignal, selectedCompanyId?: string): Promise<PortfolioWorkspace> {
  const workspace = await apiRequest('/workspace/open', {
    method: 'POST',
    body: selectedCompanyId ? { companyId: selectedCompanyId } : {},
    signal,
  });
  const company = asRecord(pick(workspace, 'company'));
  const companyId = asString(company.id);
  if (!companyId) throw new Error('尚未建立企业工作区，请先在对话中完善企业资料');

  const members: PortfolioMember[] = [];
  for (const raw of asArray(pick(workspace, 'members'))) {
    if (!isRecord(raw)) continue;
    const id = asString(raw.id);
    if (!id) continue;
    members.push({
      id,
      displayName: asString(raw.displayName) || asString(raw.email) || '成员',
      email: asString(raw.email),
      role: asString(raw.role),
    });
  }

  const customers = asArray(pick(workspace, 'customers'))
    .map(parseCustomer)
    .filter((item): item is PortfolioCustomer => item !== null);

  const conversations: PortfolioWorkspace['conversations'] = [];
  for (const raw of asArray(pick(workspace, 'conversations'))) {
    if (!isRecord(raw)) continue;
    const customerId = asString(raw.customerId);
    if (!customerId) continue;
    const messages: PortfolioWorkspace['conversations'][number]['messages'] = [];
    for (const item of asArray(raw.messages)) {
      if (!isRecord(item)) continue;
      messages.push({
        occurredAt: asString(item.occurredAt) || asString(item.createdAt),
        direction: asString(item.direction),
        channelType: asString(item.channelType),
        chineseText: asString(item.chineseText) || asString(item.originalText),
      });
    }
    messages.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    conversations.push({ customerId, state: asString(raw.state), lastMessageAt: asString(raw.lastMessageAt), messages });
  }

  const followUps: PortfolioWorkspace['followUps'] = [];
  for (const raw of asArray(pick(workspace, 'followUps'))) {
    if (!isRecord(raw)) continue;
    const customerId = asString(raw.customerId);
    if (!customerId) continue;
    followUps.push({
      customerId,
      id: asString(raw.id),
      status: asString(raw.status),
      priority: asString(raw.priority),
      dueAt: asString(raw.dueAt),
      recommendedAction: asString(raw.recommendedAction),
      updatedAt: asString(raw.updatedAt),
    });
  }

  const opportunities: PortfolioWorkspace['opportunities'] = [];
  for (const raw of asArray(pick(workspace, 'opportunities'))) {
    if (!isRecord(raw)) continue;
    const customerId = asString(raw.customerId);
    if (!customerId) continue;
    opportunities.push({
      customerId,
      id: asString(raw.id),
      title: asString(raw.title),
      stage: asString(raw.stage),
      status: asString(raw.status),
      nextStep: asString(raw.sellerNextStep) || asString(raw.nextStep),
      nextStepAt: asString(raw.nextStepAt),
      updatedAt: asString(raw.updatedAt),
    });
  }

  return { companyId, members, customers, conversations, followUps, opportunities };
}

/* ---------- 本地聚合（端点未就绪时的兜底，语义对齐服务端实现） ---------- */

const QUEUE_ORDER = ['REPLY', 'FOLLOW', 'FIRST_TOUCH', 'VERIFY', 'OPPORTUNITY', 'ENGAGED', 'CLOSED'];
export const ACCOUNT_QUEUES = ['VERIFY', 'FIRST_TOUCH', 'REPLY', 'FOLLOW', 'OPPORTUNITY', 'ENGAGED', 'CLOSED'] as const;

/** 队列七态计算：逐行语义移植自 domain/account-queue.ts（纯函数，输入已装配）。 */
function deriveWork(input: {
  customer: PortfolioCustomer;
  conversationState: string;
  hasMessage: boolean;
  opportunity: { status: string; nextStepAt: string; nextStep: string } | null;
  followUp: { status: string; dueAt: string; recommendedAction: string } | null;
  now: number;
}): PortfolioWork {
  const { customer, now } = input;
  const plan = input.followUp?.status === 'OPEN' ? input.followUp : null;
  const openOpportunity = input.opportunity && ['ACTIVE', 'ON_HOLD'].includes(input.opportunity.status) ? input.opportunity : null;
  const deadlines = [customer.nextActionAt, plan?.dueAt, openOpportunity?.nextStepAt]
    .filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const dueAt = deadlines[0] ?? '';
  if (customer.status === 'DISQUALIFIED') return { queue: 'CLOSED', action: 'RECORD', text: '查看归档记录', dueAt };
  if (input.conversationState === 'NEEDS_REPLY' && input.hasMessage)
    return { queue: 'REPLY', action: 'INBOX', text: '处理客户来信', dueAt };
  if ((dueAt && Date.parse(dueAt) <= now) || input.conversationState === 'FOLLOW_UP_DUE') {
    const action = input.hasMessage ? 'INBOX' : openOpportunity ? 'OPPORTUNITY' : 'RECORD';
    const text =
      dueAt && dueAt === plan?.dueAt
        ? plan.recommendedAction
        : dueAt && dueAt === openOpportunity?.nextStepAt
          ? (openOpportunity?.nextStep ?? '')
          : customer.nextAction;
    return { queue: 'FOLLOW', action, text: text || '处理到期跟进', dueAt };
  }
  if (openOpportunity) return { queue: 'OPPORTUNITY', action: 'OPPORTUNITY', text: openOpportunity.nextStep || '推进当前商机', dueAt };
  if (input.hasMessage || customer.status === 'NURTURING') {
    return {
      queue: 'ENGAGED',
      action: input.hasMessage ? 'INBOX' : 'RECORD',
      text: plan?.recommendedAction || customer.nextAction || '安排下一次联系',
      dueAt,
    };
  }
  if (['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status))
    return { queue: 'FIRST_TOUCH', action: 'OUTREACH', text: '准备首次联系', dueAt };
  return { queue: 'VERIFY', action: 'VERIFY', text: '核验企业与联系渠道', dueAt };
}

function groupCount(rows: PortfolioRow[], key: (row: PortfolioRow) => string): PortfolioGroup[] {
  const map = new Map<string, number>();
  for (const row of rows) {
    const name = key(row) || '未分类';
    map.set(name, (map.get(name) ?? 0) + 1);
  }
  return [...map.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
}

/** workspace 快照 → 经营看板聚合（对齐服务端 customer-portfolio 口径）。 */
export function derivePortfolio(workspace: PortfolioWorkspace, query: PortfolioQuery): PortfolioData {
  const now = Date.now();
  const conversationMap = new Map(workspace.conversations.map((item) => [item.customerId, item]));
  const opportunityByCustomer = new Map<string, PortfolioWorkspace['opportunities'][number]>();
  for (const opportunity of workspace.opportunities) {
    const current = opportunityByCustomer.get(opportunity.customerId);
    if (!current || opportunity.updatedAt.localeCompare(current.updatedAt) > 0)
      opportunityByCustomer.set(opportunity.customerId, opportunity);
  }
  const followUpByCustomer = new Map<string, PortfolioWorkspace['followUps'][number]>();
  for (const plan of workspace.followUps) {
    const current = followUpByCustomer.get(plan.customerId);
    if (
      !current ||
      (plan.status === 'OPEN' && current.status !== 'OPEN') ||
      (plan.status === current.status && current.updatedAt < plan.updatedAt)
    ) {
      followUpByCustomer.set(plan.customerId, plan);
    }
  }

  const rows: PortfolioRow[] = workspace.customers.map((customer) => {
    const conversation = conversationMap.get(customer.id);
    const messages = conversation?.messages ?? [];
    const latestMessage = messages.at(-1) ?? null;
    const opportunity = opportunityByCustomer.get(customer.id) ?? null;
    const followUp = followUpByCustomer.get(customer.id) ?? null;
    const activityCandidates = [
      customer.updatedAt,
      customer.createdAt,
      latestMessage?.occurredAt,
      opportunity?.updatedAt,
      followUp?.updatedAt,
      conversation?.lastMessageAt,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
    const lastActivityAt = activityCandidates.sort().at(-1) ?? '';
    const daysInactive = lastActivityAt ? Math.max(0, Math.floor((now - Date.parse(lastActivityAt)) / 86_400_000)) : 999;
    const needsAction = Boolean(
      (customer.nextActionAt && Date.parse(customer.nextActionAt) <= now) ||
        ['NEEDS_REPLY', 'FOLLOW_UP_DUE'].includes(conversation?.state ?? '') ||
        (customer.status === 'ACTIVE' && daysInactive >= 14),
    );
    const work = deriveWork({
      customer,
      conversationState: conversation?.state ?? '',
      hasMessage: latestMessage !== null,
      opportunity: opportunity ? { status: opportunity.status, nextStepAt: opportunity.nextStepAt, nextStep: opportunity.nextStep } : null,
      followUp: followUp ? { status: followUp.status, dueAt: followUp.dueAt, recommendedAction: followUp.recommendedAction } : null,
      now,
    });
    return {
      customer,
      work,
      lastActivityAt,
      daysInactive,
      batches: customer.researchOrigins.map((origin) => ({
        jobId: origin.jobId,
        label: origin.batchLabel || origin.jobId,
        collectedAt: origin.collectedAt,
        automatic: origin.automatic,
      })),
      needsAction,
      latestMessage: latestMessage
        ? { direction: latestMessage.direction, channelType: latestMessage.channelType, chineseText: latestMessage.chineseText }
        : null,
      conversationState: conversation?.state ?? '',
      opportunity: opportunity
        ? {
            id: opportunity.id,
            title: opportunity.title,
            stage: opportunity.stage,
            status: opportunity.status,
            nextStep: opportunity.nextStep,
            nextStepAt: opportunity.nextStepAt,
          }
        : null,
      followUp: followUp
        ? {
            id: followUp.id,
            status: followUp.status,
            priority: followUp.priority,
            dueAt: followUp.dueAt,
            recommendedAction: followUp.recommendedAction,
          }
        : null,
    };
  });

  const term = query.search.trim().toLowerCase();
  const eligible = rows.filter((row) => {
    const customer = row.customer;
    if (query.assignee && customer.ownerUserId !== query.assignee) return false;
    if (query.country && customer.countryCode !== query.country) return false;
    if (query.status && customer.status !== query.status) return false;
    if (query.source) {
      // 对齐服务端：OWN=自有录入/手工建档，EXERCISE=演练数据，DISCOVERY=获客入库。
      const own = customer.sourceType === 'OWN' || customer.hasIntakeReferences;
      const example = customer.sourceType === 'EXERCISE' || customer.dataStatus === 'CURATED_DEMO';
      if (query.source === 'OWN' && !own) return false;
      if (query.source === 'EXERCISE' && !example) return false;
      if (query.source === 'DISCOVERY' && (example || (!customer.sourceLeadId && !customer.hasResearchOrigins))) return false;
    }
    if (query.batch && !row.batches.some((b) => b.jobId === query.batch)) return false;
    if (term) {
      const fields = [
        customer.legalName,
        customer.countryCode,
        countryNameZh(customer.countryCode),
        customer.buyerType,
        customer.domain,
        customer.nextAction,
        customer.sourceLabel,
        ...customer.tags,
        ...customer.contactNames,
        ...customer.contactEmails,
      ];
      if (!fields.filter(Boolean).join(' ').toLowerCase().includes(term)) return false;
    }
    if (query.view === 'NEEDS_ACTION') return row.needsAction;
    if (query.view === 'INACTIVE') return row.daysInactive >= 30;
    if (query.view === 'ACTIVE_OPPORTUNITY') return Boolean(row.opportunity && ['ACTIVE', 'ON_HOLD'].includes(row.opportunity.status));
    if (query.view === 'NURTURING') return row.customer.status === 'NURTURING';
    return true;
  });

  const filtered = eligible
    .filter((row) => !query.queue || row.work?.queue === query.queue)
    .sort((a, b) => {
      const urgency = QUEUE_ORDER.indexOf(a.work?.queue ?? 'ENGAGED') - QUEUE_ORDER.indexOf(b.work?.queue ?? 'ENGAGED');
      if (urgency) return urgency;
      const dueA = a.work?.dueAt ?? '';
      const dueB = b.work?.dueAt ?? '';
      if (dueA && dueB && dueA !== dueB) return dueA.localeCompare(dueB);
      return (b.lastActivityAt || '').localeCompare(a.lastActivityAt || '');
    });

  const queues: Record<string, number> = {};
  for (const key of ACCOUNT_QUEUES) queues[key] = eligible.filter((row) => row.work?.queue === key).length;

  const start = (query.page - 1) * query.pageSize;
  const memberName = (id: string) => workspace.members.find((member) => member.id === id)?.displayName ?? '';
  return {
    items: filtered.slice(start, start + query.pageSize),
    total: filtered.length,
    page: query.page,
    pageSize: query.pageSize,
    summary: {
      all: rows.length,
      needsAction: rows.filter((row) => row.needsAction).length,
      inactive: rows.filter((row) => row.daysInactive >= 30).length,
      activeOpportunities: rows.filter((row) => row.opportunity && ['ACTIVE', 'ON_HOLD'].includes(row.opportunity.status)).length,
      nurturing: rows.filter((row) => row.customer.status === 'NURTURING').length,
    },
    groups: {
      country: groupCount(rows, (row) => row.customer.countryCode),
      buyerType: groupCount(rows, (row) => row.customer.buyerType),
      status: groupCount(rows, (row) => row.customer.status),
      assignee: groupCount(rows, (row) => memberName(row.customer.ownerUserId) || '未分配'),
    },
    queues,
    batches: summarizeBatches(rows),
    degraded: true,
  };
}

/** 池级批次汇总（双路径共用）：按 jobId 去重聚合客户数与最近入池时间。 */
function summarizeBatches(
  rows: PortfolioRow[],
): Array<{ jobId: string; label: string; count: number; automatic: boolean; latestAt: string }> {
  const map = new Map<string, { jobId: string; label: string; count: number; automatic: boolean; latestAt: string }>();
  for (const row of rows) {
    for (const b of row.batches) {
      const prev = map.get(b.jobId);
      map.set(b.jobId, {
        jobId: b.jobId,
        label: b.label || b.jobId,
        count: (prev?.count ?? 0) + 1,
        automatic: Boolean(prev?.automatic || b.automatic),
        latestAt: !prev?.latestAt || (b.collectedAt && b.collectedAt > prev.latestAt) ? b.collectedAt : (prev?.latestAt ?? ''),
      });
    }
  }
  return [...map.values()].sort((a, b) => (b.latestAt ?? '').localeCompare(a.latestAt ?? ''));
}

/* ---------- 主入口：端点优先，workspace 兜底 ---------- */

/**
 * 读取经营看板一页：优先服务端聚合端点；未就绪/形状漂移时以工作区快照本地聚合。
 * workspace 快照由页面缓存后传入，避免每次筛选重复拉取。
 */
export async function loadPortfolio(workspace: PortfolioWorkspace, query: PortfolioQuery, signal?: AbortSignal): Promise<PortfolioData> {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.assignee) params.set('assignee', query.assignee);
  if (query.country) params.set('country', query.country);
  if (query.source) params.set('source', query.source);
  if (query.status) params.set('status', query.status);
  if (query.queue) params.set('queue', query.queue);
  if (query.batch) params.set('batch', query.batch);
  if (query.search.trim()) params.set('search', query.search.trim());
  params.set('page', String(query.page));
  params.set('pageSize', String(query.pageSize));

  try {
    // 探测结果按会话缓存（endpoint-probe）：端点 404 后筛选/翻页不再重复请求，直接本地聚合。
    const payload = await probeEndpoint('customer-portfolio', async () => {
      const result = await apiRequest(`/companies/${encodeURIComponent(workspace.companyId)}/customer-portfolio?${params.toString()}`, {
        signal,
      });
      if (!Array.isArray(pick(result, 'items'))) throw new Error('customer-portfolio shape mismatch');
      return result;
    });
    const items = asArray(pick(payload, 'items'))
      .map(parseRow)
      .filter((item): item is PortfolioRow => item !== null);
    const summaryRaw = asRecord(pick(payload, 'summary'));
    const groupsRaw = asRecord(pick(payload, 'groups'));
    const queuesRaw = asRecord(pick(payload, 'queues'));
    const queues: Record<string, number> = {};
    for (const key of ACCOUNT_QUEUES) queues[key] = asNumber(queuesRaw[key], 0);
    return {
      items,
      total: asNumber(pick(payload, 'total'), items.length),
      page: asNumber(pick(payload, 'page'), query.page),
      pageSize: asNumber(pick(payload, 'pageSize'), query.pageSize),
      summary: {
        all: asNumber(summaryRaw.all, 0),
        needsAction: asNumber(summaryRaw.needsAction, 0),
        inactive: asNumber(summaryRaw.inactive, 0),
        activeOpportunities: asNumber(summaryRaw.activeOpportunities, 0),
        nurturing: asNumber(summaryRaw.nurturing, 0),
      },
      groups: {
        country: parseGroups(groupsRaw.country),
        buyerType: parseGroups(groupsRaw.buyerType),
        status: parseGroups(groupsRaw.status),
        assignee: parseGroups(groupsRaw.assignee),
      },
      queues,
      batches: asArray(pick(payload, 'batches'))
        .filter(isRecord)
        .map((b) => ({
          jobId: asString(b.jobId),
          label: asString(b.label),
          count: asNumber(b.count, 0),
          automatic: asBoolean(b.automatic),
          latestAt: asString(b.latestAt),
        }))
        .filter((b) => b.jobId.length > 0),
      degraded: false,
    };
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    return derivePortfolio(workspace, query);
  }
}
