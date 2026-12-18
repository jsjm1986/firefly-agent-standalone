/**
 * 业务 UI 块构造函数。
 *
 * 本模块是 tools 与 ui-actions 共用的唯一 props 装配层：所有 props 严格按
 * @firefly/shared 注册表 schema 产出；可选字段缺失时直接省略，绝不写 undefined。
 */
import { randomUUID } from 'node:crypto';
import { loadCustomerQueue } from '../workflows/customer-queue.js';
import { directory } from '@firefly/domain';
import { describeProcurement, readProcurementFindings, type UiBlock } from '@firefly/shared';
import { approvedResearchTerms, researchTermField } from '../workflows/procurement-evidence.js';
import { hasFactSource } from '../workflows/profile-readiness.js';
import type { TradeOrder } from '../routes/trade-orders.js';
import type {
  Claim,
  ContentProject,
  ConversationMessage,
  Customer,
  CustomerChannel,
  CustomerTask,
  FollowUpPlan,
  LeadCompany,
  LeadEvidence,
  MarketAnalysis,
  MarketEvidence,
  Opportunity,
  OpportunityTask,
  OutreachDraft,
  ProfileVersion,
  QuoteVersion,
  ReplyDraft,
  Repository,
  ReviewAction,
  ReviewSnapshot,
  SourceDocument,
  Subscription,
  TradeDocument,
  UsageCounter,
  BillingOrder,
  WorkspaceRecord,
  Company,
  Principal,
} from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { getPlan, integrations as buildIntegrationStatuses } from '@firefly/domain';

type Json = Record<string, unknown>;
type Row = Record<string, string | number | boolean | null>;

export const uiBlock = (component: string, props: Record<string, unknown>, intent: string, id: string = randomUUID()): UiBlock => ({
  id,
  component,
  props,
  intent,
});

const rec = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};
const num = (value: unknown): number | undefined => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const bool = (value: unknown): boolean => value === true;
const compact = (obj: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined && value !== null));
const clampScore = (value: unknown, fallback = 0): number => Math.max(0, Math.min(100, Math.round(num(value) ?? fallback)));
const excerpt = (value: unknown, length = 120): string | undefined => {
  const s = text(value)?.replace(/\s+/g, ' ');
  if (!s) return undefined;
  return s.length > length ? `${s.slice(0, length - 1)}…` : s;
};
const firstSentence = (value: unknown, length = 180): string | undefined => excerpt(value, length);
/**
 * 机器格式摘录探测。证据的 sourceExcerpt 是逐字验证锚——HTML 原文摘录可直接读，
 * 但 JSON API（如 UN Comtrade）的原文切片是 `"netWgt":32753184.0,"isNetWgtEstimated":false`
 * 这类键值碎片，对客户是不可读的噪音。判定：以 {/[ 开头，或键值对 `"key":` 出现 2 次以上。
 */
export function machineishExcerpt(value: string): boolean {
  const t = value.trim();
  if (/^[{\[]/.test(t)) return true;
  return (t.match(/"[^"\n]{1,40}"\s*:/g)?.length ?? 0) >= 2;
}
/**
 * 阅读用摘录：机器格式原文切片视为没有摘录，让调用方回落到人话 claim。
 * 验证价值已在服务端「已对照原文」环节兑现，纸面只留可读内容。
 */
export function readableExcerpt(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  return machineishExcerpt(value) ? undefined : value;
}
const strings = (value: unknown): string[] =>
  list(value)
    .map((item) => text(item))
    .filter((item): item is string => Boolean(item));
const nonEmptyStrings = (value: unknown): string[] | undefined => {
  const items = strings(value);
  return items.length ? items : undefined;
};
const optionalRecord = (value: Record<string, unknown>): Record<string, unknown> | undefined =>
  Object.keys(value).length ? value : undefined;

export function countryZh(code: unknown): string {
  const normalized = text(code)?.toUpperCase();
  if (!normalized) return '未知国家/地区';
  return directory.find((place) => place.code === normalized)?.name ?? normalized;
}

export function formatZhDateTime(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const time = Date.parse(raw);
  if (!Number.isFinite(time)) return raw;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(time));
}

export function formatZhDate(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const time = Date.parse(raw);
  if (!Number.isFinite(time)) return raw;
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric' }).format(
    new Date(time),
  );
}

const formatNumber = (value: unknown): string => new Intl.NumberFormat('zh-CN').format(num(value) ?? 0);
const formatAmount = (amount: unknown, currency: unknown): string => {
  const n = num(amount);
  const c = text(currency) ?? '';
  if (n === undefined) return text(amount) ? `${text(amount)} ${c}`.trim() : '待核算';
  return `${new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(n)} ${c}`.trim();
};

export function emptyNotice(title: string, content: string, intent = '说明空数据状态'): UiBlock {
  return uiBlock('Notice', { level: 'info', title, content }, intent);
}

export function successNotice(title: string, content: string, intent = '说明操作结果'): UiBlock {
  return uiBlock('Notice', { level: 'success', title, content }, intent);
}

// ---------------------------------------------------------------------------
// 客户队列 / 客户详情
// ---------------------------------------------------------------------------

const QUEUE_ZH: Record<string, string> = {
  VERIFY: '待核实',
  FIRST_TOUCH: '待首触',
  REPLY: '待回复',
  FOLLOW: '跟进中',
  OPPORTUNITY: '商机推进',
  ENGAGED: '持续经营',
  CLOSED: '已关闭',
};
const QUEUE_PRIORITY: Record<string, number> = {
  REPLY: 96,
  FOLLOW: 88,
  OPPORTUNITY: 80,
  FIRST_TOUCH: 62,
  VERIFY: 45,
  ENGAGED: 32,
  CLOSED: 5,
};
const QUEUE_DISPLAY_ORDER = ['REPLY', 'FOLLOW', 'OPPORTUNITY', 'FIRST_TOUCH', 'VERIFY', 'ENGAGED', 'CLOSED'] as const;

export type CustomerQueueRow = {
  customerId: string;
  companyName: string;
  country?: string;
  stage: (typeof QUEUE_DISPLAY_ORDER)[number];
  priority: number;
  lastActivity?: string;
  nextAction?: string;
  dueAt: string | null;
  customerStatus: string;
};

/** 用 account-queue 七态纯函数装配客户行；读取仍全部走 Repository。 */
export async function buildCustomerQueueRows(
  repository: Repository,
  principal: Principal,
  companyId: string,
  customers: Customer[],
): Promise<CustomerQueueRow[]> {
  if (!customers.length) return [];
  const queue = await loadCustomerQueue(repository, principal, companyId);
  const rows = customers.map((customer) => {
    const { lastMessage, action, followUp, now } = queue(customer);
    const overdue = Boolean(action.dueAt && Date.parse(action.dueAt) <= now);
    let priority = QUEUE_PRIORITY[action.queue] ?? 20;
    if (overdue) priority += 4;
    if (followUp?.status === 'OPEN' && followUp.priority === 'HIGH') priority += 2;
    priority = Math.min(100, priority);
    const activity = lastMessage
      ? `${lastMessage.direction === 'INBOUND' ? '客户来信' : '我方发出'}：${excerpt(lastMessage.chineseText || lastMessage.originalText, 48) ?? '已记录'}`
      : `客户资料更新于 ${formatZhDate(customer.updatedAt) ?? '未知时间'}`;
    const dueText = action.dueAt ? formatZhDateTime(action.dueAt) : undefined;
    const nextAction = dueText ? `${action.text}（${overdue ? '已于' : '应于'} ${dueText}）` : action.text;
    return {
      customerId: customer.id,
      companyName: customer.legalName,
      country: countryZh(customer.countryCode),
      stage: action.queue,
      priority,
      lastActivity: activity,
      nextAction,
      dueAt: action.dueAt,
      customerStatus: customer.status,
    } satisfies CustomerQueueRow;
  });
  return rows.sort(
    (a, b) =>
      b.priority - a.priority ||
      (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999') ||
      a.companyName.localeCompare(b.companyName, 'zh-CN'),
  );
}

/** 按队列阶段分组输出 CustomerTable。空集合由调用方决定空态文案。 */
export function customerTableBlocks(rows: CustomerQueueRow[], title: string): UiBlock[] {
  if (rows.length === 0) return [];
  const blocks: UiBlock[] = [];
  for (const stage of QUEUE_DISPLAY_ORDER) {
    const group = rows.filter((row) => row.stage === stage);
    if (!group.length) continue;
    blocks.push(
      uiBlock(
        'CustomerTable',
        {
          title: `${title} · ${QUEUE_ZH[stage] ?? stage}`,
          customers: group.map((row) =>
            compact({
              customerId: row.customerId,
              companyName: row.companyName,
              country: row.country,
              stage: row.stage,
              priority: row.priority,
              lastActivity: row.lastActivity,
              nextAction: row.nextAction,
            }),
          ),
        },
        '展示客户队列分组与下一步动作',
      ),
    );
  }
  return blocks;
}

export function customerDetailPanelBlock(input: {
  customer: Customer;
  tasks?: CustomerTask[];
  messages?: ConversationMessage[];
  channels?: CustomerChannel[];
}): UiBlock {
  const { customer } = input;
  const rawMemory = list(customer.profile?.['communicationMemory']).map((entry) => rec(entry));
  const currentMemory = rawMemory.filter((entry) => {
    const id = text(entry['id']);
    return !id || !rawMemory.some((candidate) => text(candidate['replaces']) === id);
  });
  const messageById = new Map((input.messages ?? []).map((message) => [message.id, message] as const));
  const kindZh = (value: unknown): string => {
    const raw = text(value) ?? '备注';
    return (
      (
        {
          NOTE: '备注',
          DEMAND: '需求',
          OBJECTION: '异议',
          PROCUREMENT_CYCLE: '采购周期',
          DECISION_CHAIN: '决策链',
          OUR_COMMITMENT: '我方承诺',
          CUSTOMER_COMMITMENT: '客户承诺',
          PENDING_CONFIRMATION: '待确认',
        } as Record<string, string>
      )[raw] ?? raw
    );
  };
  const memoryEntries = currentMemory
    .map((entry) => {
      const body = text(entry['text']);
      if (!body) return undefined;
      const sourceMessage = text(entry['sourceMessageId']) ? messageById.get(text(entry['sourceMessageId'])!) : undefined;
      const source = sourceMessage
        ? `${sourceMessage.direction === 'INBOUND' ? '客户来信' : '我方发出'}：${excerpt(sourceMessage.originalText || sourceMessage.chineseText, 90) ?? '来源消息'}`
        : text(entry['sourceMessageId']);
      return compact({
        key: text(entry['key']) ?? text(entry['id']) ?? body.slice(0, 32),
        kind: kindZh(entry['kind']),
        content: body,
        source,
        createdAt: formatZhDateTime(entry['createdAt']),
        dueAt: formatZhDateTime(entry['dueAt']),
      });
    })
    .filter((value): value is Record<string, unknown> => Boolean(value))
    .slice(-10);
  const memory = memoryEntries
    .map((entry) => {
      const at = text(entry['createdAt']);
      return `【${text(entry['kind']) ?? '备注'}】${text(entry['content']) ?? ''}${at ? `（${at}）` : ''}`;
    })
    .filter((value) => value.length > 5);
  const openTasks = (input.tasks ?? []).filter((task) => task.status === 'TODO').map((task) => `待办任务：${task.title}`);
  const channelRows = (input.channels ?? [])
    .slice(0, 12)
    .map((channel) => {
      const extra = channel as unknown as Json;
      return compact({
        type: text(channel.type),
        value: text(channel.address),
        verificationStatus: text(channel.verificationStatus) ?? 'UNVERIFIED',
        // 现行存储契约尚无确认人列；只有数据显式携带 confirmedBy/confirmedByUserId 时才透出，绝不用 updatedBy 伪造。
        confirmedBy: text(extra['confirmedBy']) ?? text(extra['confirmedByUserId']),
      });
    })
    .filter((channel) => text(channel['type']) && text(channel['value']));
  const interactions = (input.messages ?? []).slice(-8).map((message) =>
    compact({
      direction: message.direction === 'INBOUND' ? 'INBOUND' : 'OUTBOUND',
      channelType: text(message.channelType),
      summary: excerpt(message.chineseText || message.originalText, 120) ?? '（无正文）',
      at: message.occurredAt,
    }),
  );
  return uiBlock(
    'CustomerDetailPanel',
    compact({
      customerId: customer.id,
      companyName: customer.legalName,
      country: countryZh(customer.countryCode),
      website: text(customer.domain),
      stage: customer.status === 'DISQUALIFIED' ? 'CLOSED' : undefined,
      contacts: customer.contacts
        .filter((contact) => text(contact.fullName))
        .slice(0, 8)
        .map((contact) =>
          compact({
            name: contact.fullName,
            role: text(contact.jobTitle),
            email: text(contact.email),
          }),
        ),
      channels: channelRows.length ? channelRows : undefined,
      memoryNotes: [...openTasks, ...memory].slice(0, 10),
      memories: memoryEntries.length ? memoryEntries : undefined,
      interactions,
    }),
    '展示客户完整详情',
  );
}

/** account-queue 用于详情面板；无上下文时保守落入 VERIFY，保证 schema 合法。 */
export async function customerDetailWithQueue(repository: Repository, principal: Principal, customer: Customer): Promise<UiBlock> {
  const [tasks, conversation, channels] = await Promise.all([
    repository.listCustomerTasks(principal, customer.id),
    repository.getCustomerConversation(principal, customer.id),
    repository.listCustomerChannels(principal, customer.id),
  ]);
  const messages = conversation ? await repository.listConversationMessages(principal, conversation.id) : [];
  const rows = await buildCustomerQueueRows(repository, principal, customer.companyId, [customer]);
  const stage = rows[0]?.stage ?? 'VERIFY';
  const base = customerDetailPanelBlock({ customer, tasks, messages, channels });
  return {
    ...base,
    props: { ...base.props, stage },
  };
}

/** 客户经营记录的声明式编辑表单。submitAction 对齐 ui-action 契约 update-customer。 */
export function customerEditFormBlock(customer: Customer): UiBlock {
  const statusOptions = [
    ['VERIFYING', '待核验'],
    ['READY_FOR_OUTREACH', '待触达'],
    ['ACTIVE', '推进中'],
    ['NURTURING', '培育中'],
    ['DISQUALIFIED', '已排除'],
  ].map(([value, label]) => ({ value: value!, label: label! }));
  return uiBlock(
    'SchemaForm',
    {
      title: '更新客户经营记录',
      fields: [
        {
          name: 'customerId',
          label: '客户 ID（系统回传）',
          type: 'text',
          required: true,
          defaultValue: customer.id,
          help: '请勿修改；提交时用于定位客户',
        },
        {
          name: 'status',
          label: '客户阶段',
          type: 'select',
          required: true,
          defaultValue: customer.status,
          options: statusOptions,
          help: '完成客户核验并确认联系方式后，才能选择可以触达。',
        },
        {
          name: 'nextAction',
          label: '下一步',
          type: 'textarea',
          required: false,
          defaultValue: customer.nextAction,
          placeholder: '填写下一步经营动作',
        },
      ],
      submitAction: 'update-customer',
      submitLabel: '保存客户更新',
    },
    '提供客户经营记录编辑表单',
  );
}

type BuyerEvidenceLike = Partial<LeadEvidence> & Record<string, unknown>;
type ContactLike = Record<string, unknown>;
const procurementTypes: Record<string, string> = {
  PUBLIC_INBOX: '公开邮箱 · 仅供核实',
  EXTERNAL_EMAIL: '官网外部邮箱 · 待核实，暂不触达',
  COMPANY_EMAIL: '企业总联络 · 仅作转接',
  PERSON: '公开岗位',
  ROLE_EMAIL: '部门邮箱',
  PERSON_EMAIL: '公开联系人',
  PORTAL: '供应商入口',
  NOTICE: '采购公告',
};
const addressChecks: Record<string, string> = {
  FOUND: '已查到域名邮件服务器，邮箱待核验',
  NONE: '未找到邮件服务器',
  UNAVAILABLE: '邮件服务器待核对',
};
const line = (parts: unknown[]): string | undefined =>
  parts
    .map((part) => text(part))
    .filter((part): part is string => Boolean(part))
    .join(' · ') || undefined;
const bulletLines = (items: string[], empty: string): string => (items.length ? items.map((item) => `- ${item}`).join('\n') : `- ${empty}`);

/** 买家研究详情块：对齐旧 BuyerBrief 六分区（主体/适配/项目信号/决策链/联系人/风险+证据）。 */
export function buyerResearchBlocks(input: {
  companyName: string;
  profile: unknown;
  domain?: string | null;
  buyerType?: string | null;
  contacts?: unknown[];
  evidence?: unknown[];
  jobId?: string;
  leadId?: string;
  reviewStatus?: 'OPEN' | 'DEFERRED';
  reviewReason?: string;
}): UiBlock[] {
  const profile = rec(input.profile);
  const identity = rec(profile['legalIdentity']);
  const fit = rec(profile['fitAnalysis']);
  const contactPage = text(profile['contactPage']);
  const products = strings(profile['productsAndServices']);
  const scaleSignals = strings(identity['scaleSignals']);
  const matched = strings(fit['matchedProducts']);
  const scenarios = strings(fit['applicationScenarios']);
  const hypotheses = strings(fit['valueHypotheses']);
  const gaps = strings(fit['gaps']);
  const procurement = strings(profile['procurementRequirements']);
  const risks = strings(profile['risks']);
  const signalLines = list(profile['projectAndPurchaseSignals'])
    .map((item) => {
      const row = rec(item);
      return line([formatZhDate(row['observedAt']) ?? text(row['observedAt']), text(row['signalType']), text(row['signal'])]);
    })
    .filter((value): value is string => Boolean(value));
  const decisionLines = list(profile['decisionChain'])
    .map((item) => {
      const row = rec(item);
      const verified = row['verified'] === true ? '已核验' : row['sourceChecked'] ? '原文有此岗位，现职及决策权待确认' : '待确认';
      return line([text(row['name']), text(row['role']), verified]);
    })
    .filter((value): value is string => Boolean(value));
  const contactLines = (input.contacts ?? [])
    .map((item) => {
      const row = rec(item) as ContactLike;
      return line([
        text(row['fullName']),
        text(row['jobTitle']),
        text(row['email']) ?? text(row['linkedinUrl']) ?? text(row['facebookUrl']) ?? text(row['whatsapp']),
        text(row['verificationStatus']) === 'VERIFIED'
          ? '已核验'
          : text(row['verificationStatus']) === 'OPERATOR_CONFIRMED'
            ? '运营已确认'
            : '联系渠道待核验',
      ]);
    })
    .filter((value): value is string => Boolean(value));
  const blocks: UiBlock[] = [];
  const gridItems = [
    compact({ label: '企业主体', value: text(identity['registeredName']) ?? input.companyName, hint: text(identity['groupRelationship']) }),
    compact({
      label: '业务角色',
      value: text(profile['supplyChainRole']) ?? text(input.buyerType) ?? '待核实',
      hint: text(profile['businessSummary']),
    }),
    compact({
      label: '官网/联络入口',
      value: text(input.domain) ?? contactPage ?? '待补',
      hint: contactPage && contactPage !== text(input.domain) ? contactPage : undefined,
    }),
    compact({ label: '产品与服务', value: products.join('；') || '待核实', hint: scaleSignals.join('；') || undefined }),
    compact({ label: '产品适配', value: matched.join('；') || '待核验', hint: scenarios.join('；') || undefined }),
    compact({
      label: '价值假设',
      value: hypotheses.join('；') || '待验证',
      hint: gaps.length ? `待补缺口：${gaps.join('；')}` : undefined,
    }),
  ].filter((item) => text(item['value']));
  if (gridItems.length) {
    blocks.push(
      uiBlock('KeyValueGrid', { title: `${input.companyName} · 买家主体与适配`, columns: 2, items: gridItems }, '展示买家主体与适配信息'),
    );
  }
  const markdown = [
    text(profile['businessSummary']) ? `**企业简介**：${text(profile['businessSummary'])}` : '',
    `### 项目与采购信号\n${bulletLines(signalLines, '尚无已核实项目信号')}`,
    `### 采购链与准入\n${bulletLines([...decisionLines, ...procurement.map((item) => `准入要求：${item}`)], '尚无已核验决策链或准入要求')}`,
    `### 联系人与渠道\n${bulletLines(contactLines, '尚无联系人；需要先补充采购、技术或项目决策人')}`,
    `### 风险与待核实事项\n${bulletLines(risks, '暂无明确风险记录；正式触达前仍须复核主体与渠道归属')}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  blocks.push(uiBlock('MarkdownText', { content: markdown }, '展示买家项目信号、决策链、联系人与风险'));
  const origins = list(profile['researchOrigins']).map(rec).reverse();
  const evidenceRows = [...origins.flatMap((o) => list(o['evidence'])), ...(input.evidence ?? [])].map((item) => {
    const row = rec(item) as BuyerEvidenceLike;
    return {
      title: text(row['sourceTitle']) ?? text(row['title']) ?? '买家来源证据',
      url: text(row['sourceUrl']) ?? text(row['url']) ?? null,
      excerpt: readableExcerpt(text(rec(item)['sourceExcerpt'])) ?? text(row['claim']) ?? text(row['excerpt']) ?? '',
      sourceType:
        line([
          row['evidenceType'] === 'PURCHASE_SIGNAL' ? '采购线索' : undefined,
          text(row['verifiedAt']) && text(row['sourceExcerpt']) ? '已对照原文' : '原文待核对',
          formatZhDate(row['publishedAt']),
        ]) ?? null,
      capturedAt: text(row['verifiedAt']) ?? text(row['accessedAt']) ?? text(row['capturedAt']) ?? null,
    };
  });
  const assessments = origins.map((o) => rec(o['assessment']));
  const publicSources = [
    ...assessments.flatMap((a) => list(a['procurementResearch'])),
    ...list(profile['procurementResearch']),
    ...assessments.flatMap((a) => list(a['citedContacts'])),
    ...(input.contacts ?? []),
  ];
  for (const item of publicSources) {
    const row = rec(item);
    const url = text(row['sourceUrl']);
    const excerpt = text(row['sourceExcerpt']) ?? text(row['excerpt']);
    if (!url || !/^https?:\/\//i.test(url) || !excerpt) continue;
    const kind = text(row['kind']) ?? '';
    const grade =
      row['tenure'] === 'HISTORICAL'
        ? '历史任职'
        : row['authority'] === 'PROJECT_CONTACT'
          ? '项目经办'
          : row['tenure'] === 'CURRENT_DIRECTORY' && row['authority'] === 'PURCHASING_HEAD'
            ? '官网采购负责人，项目授权待核实'
            : '';
    const label = Object.hasOwn(procurementTypes, kind) ? procurementTypes[kind]! : '公开联系人';
    const mx = text(row['mx']) ?? '';
    const status =
      kind === 'NOTICE'
        ? '公告状态待确认'
        : kind === 'PORTAL'
          ? '请核对准入条件'
          : Object.hasOwn(addressChecks, mx)
            ? addressChecks[mx]!
            : '联系渠道待核验';
    evidenceRows.push({
      title:
        line([
          label,
          grade,
          row['purpose'] === 'PROJECT_ONLY' ? '仅限本项目咨询' : '',
          row['name'] ?? row['fullName'],
          row['role'] ?? row['jobTitle'],
          row['email'],
          text(row['deadline']) ? '截止 ' + text(row['deadline']) : undefined,
        ]) ?? label,
      url,
      excerpt,
      sourceType: status,
      capturedAt: text(row['checkedAt']) ?? null,
    });
  }
  const pendingContacts = evidenceListBlock(
    list(profile['contactSourcesToReview']).map((item) => {
      const row = rec(item);
      return {
        title: text(row['role']) || '联系线索',
        url: text(row['sourceUrl']),
        excerpt: '打开原文核对人员归属和公开联系方式。',
        sourceType: '联系人来源待核实',
      };
    }),
  );
  const seen = new Set<string>();
  const evidenceBlock = evidenceListBlock(
    evidenceRows.filter((row) => {
      const key = JSON.stringify([row.url, row.title, row.excerpt]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
  if (evidenceBlock) blocks.push(evidenceBlock);
  if (pendingContacts) blocks.push(pendingContacts);
  if (input.jobId && input.leadId) {
    const payload = { jobId: input.jobId, leadId: input.leadId };
    const actions =
      input.reviewStatus === 'DEFERRED'
        ? [{ action: 'upsert-buyer-review', label: '恢复筛选', style: 'primary' as const, payload: { ...payload, status: 'OPEN' } }]
        : ['产品不匹配', '主体待核实', '已有合作方', '时机未到'].map((reason) => ({
            action: 'upsert-buyer-review',
            label: `暂缓：${reason}`,
            style: 'default' as const,
            payload: { ...payload, status: 'DEFERRED', reason },
          }));
    blocks.push(uiBlock('ActionBar', { actions }, input.reviewStatus === 'DEFERRED' ? '提供买家恢复筛选动作' : '提供买家暂缓原因动作'));
  }
  return blocks;
}

/** 客户详情完整输出：面板 + 编辑表单 + 买家研究详情。 */
export async function customerDetailBlocks(repository: Repository, principal: Principal, customer: Customer): Promise<UiBlock[]> {
  const panel = await customerDetailWithQueue(repository, principal, customer);
  const embeddedEvidence = list(customer.profile?.['sourceEvidence']);
  const evidence =
    Array.isArray(customer.profile?.['sourceEvidence']) || list(customer.profile?.['researchOrigins']).length
      ? embeddedEvidence
      : customer.sourceLeadId
        ? await repository.getLeadEvidence(principal, customer.sourceLeadId, customer.companyId)
        : [];
  return [
    panel,
    customerEditFormBlock(customer),
    ...buyerResearchBlocks({
      companyName: customer.legalName,
      profile: customer.profile,
      domain: customer.domain,
      buyerType: customer.buyerType,
      contacts: customer.contacts,
      evidence,
    }),
  ];
}

// ---------------------------------------------------------------------------
// 画像 / 断言 / 证据 / 市场
// ---------------------------------------------------------------------------

const CLAIM_FIELD_ZH: Record<string, string> = {
  company_identity: '企业身份',
  company_context: '企业背景',
  factory_scale: '工厂规模',
  capacity: '产能',
  product_scope: '主营产品',
  core_product: '主营产品',
  product: '主营产品',
  application: '产品用途',
  usage: '产品用途',
  certification: '产品认证',
  certificate: '证书',
  export: '出口信息',
  test_assets: '试验资料',
  quality_system: '质量体系',
  target_market: '目标市场',
  commercial_boundary: '商务边界',
  technical_scope: '技术范围',
  general: '补充信息',
};

export async function claimReviewListBlock(
  repository: Repository,
  principal: Principal,
  companyId: string,
  claims: Claim[],
  sources: SourceDocument[] = [],
): Promise<UiBlock | null> {
  if (!claims.length) return null;
  const terms = new Map((await approvedResearchTerms(repository, principal, companyId, claims)).map((term) => [term.claimId, term.text]));
  const today = new Date().toISOString().slice(0, 10);
  const rows = claims
    .map((claim) => {
      const source = claim.evidenceSourceId
        ? (sources.find((item) => item.id === claim.evidenceSourceId)?.title ?? claim.evidenceSourceId)
        : undefined;
      return compact({
        claimId: claim.id,
        field: CLAIM_FIELD_ZH[claim.category.toLowerCase()] ?? (/^[A-Z_\d]+$/i.test(claim.category) ? '补充信息' : claim.category),
        sensitive: claim.sensitive,
        value: claim.claimText,
        confidence: claim.confidence >= 0.85 ? 'high' : claim.confidence >= 0.6 ? 'medium' : 'low',
        status:
          claim.status === 'SUPERSEDED'
            ? 'superseded'
            : claim.status === 'REJECTED'
              ? 'rejected'
              : claim.expiresOn && claim.expiresOn < today
                ? 'expired'
                : claim.status === 'APPROVED'
                  ? 'approved'
                  : 'pending',
        source,
        sourceId: claim.evidenceSourceId,
        companyId: claim.evidenceSourceId ? claim.companyId : undefined,
        product: claim.product,
        evidenceExcerpt: claim.evidenceExcerpt,
        evidenceOrdinal: claim.evidenceOrdinal,
        expiresOn: claim.expiresOn,
        inherited: Boolean(claim.inheritedFrom),
        publicSearchEligible: Boolean(researchTermField(claim) && hasFactSource(claim)),
        publicSearchTerm: terms.get(claim.id),
      });
    })
    .filter((row) => text(row['claimId']) && text(row['value']));
  if (!rows.length) return null;
  return uiBlock('ClaimReviewList', { claims: rows }, '展示待核对的企业画像');
}

export function evidenceListBlock(
  evidence: Array<{
    title?: string | null;
    url?: string | null;
    excerpt?: string | null;
    sourceType?: string | null;
    capturedAt?: string | null;
  }>,
): UiBlock | null {
  const rows = evidence
    .map((item) =>
      compact({
        title: text(item.title) ?? '证据摘录',
        url: text(item.url),
        excerpt: text(item.excerpt),
        sourceType: text(item.sourceType),
        capturedAt: formatZhDateTime(item.capturedAt),
      }),
    )
    .filter((row) => text(row['excerpt']));
  if (!rows.length) return null;
  return uiBlock('EvidenceList', { evidence: rows }, '展示结论证据摘录');
}

export function procurementNoticeBlock(value: unknown): UiBlock | null {
  return evidenceListBlock(
    list(value).map((entry) => {
      const row = rec(entry);
      const source = text(row['provider']) ?? '公开采购';
      const stage =
        row['stage'] === 'RESULT' ? '历史结果' : row['stage'] === 'CANCELLED' ? '已取消' : row['stage'] === 'CLOSED' ? '已截止' : '公告';
      const relevance = row['relevance'] === 'PRODUCT' ? '原文明示产品' : '同类采购，产品待核实';
      return {
        title: [source, text(row['title']), text(row['buyerName'])].filter(Boolean).join(' · '),
        url: text(row['sourceUrl']),
        excerpt: text(row['sourceExcerpt']),
        sourceType: [
          text(row['countryCode']),
          stage,
          relevance,
          text(row['publishedAt']),
          text(row['submissionDeadline']) ? '截止 ' + text(row['submissionDeadline']) : undefined,
        ]
          .filter(Boolean)
          .join(' · '),
        capturedAt: text(row['checkedAt']),
      };
    }),
  );
}

export function procurementCoverageBlock(value: unknown): UiBlock | null {
  const names: Record<string, string> = {
    FOUND: '已取得公告',
    EMPTY: '已查询，未取得相关公告',
    PARTIAL: '部分公告或明细暂不可核对',
    UNAVAILABLE: '来源暂不可用',
    UNSUPPORTED_COUNTRY: '当前采购接口未覆盖',
    KEYWORD_REQUIRED: '待补当地产品词或采购分类',
  };
  const rows = list(value)
    .map((entry) => rec(entry))
    .map((row) => ({
      country: countryZh(text(row['countryCode']) ?? ''),
      provider: text(row['provider']) ?? '—',
      state: names[text(row['status']) ?? ''] ?? '待确认',
      count: num(row['resultCount']) ?? 0,
      keyword:
        [text(row['query']), row['keywordSource'] === 'TRANSLATED' ? '自动翻译，可调整' : undefined].filter(Boolean).join(' · ') || '—',
    }));
  if (!rows.length) return null;
  return uiBlock(
    'DataTable',
    {
      title: '公开采购来源覆盖',
      columns: [
        { key: 'country', title: '市场' },
        { key: 'provider', title: '来源' },
        { key: 'state', title: '核对状态' },
        { key: 'count', title: '公告数' },
        { key: 'keyword', title: '查询词或分类' },
      ],
      rows,
    },
    '展示实际查询范围与结果',
  );
}

export function buyerScopeReviewBlock(value: unknown): UiBlock | null {
  return evidenceListBlock(
    list(value).map((entry) => {
      const row = rec(entry);
      const lead = rec(row['lead']);
      const evidence = rec(list(lead['evidence'])[0]);
      const reason = row['reason'] === 'TYPE_UNCONFIRMED' ? '需要核对买家类型' : '超出所选买家类型';
      return {
        title: text(lead['legalName']) ?? '候选企业',
        url: text(evidence['sourceUrl']),
        excerpt: [text(lead['buyerType']), reason, readableExcerpt(text(evidence['sourceExcerpt'])) ?? text(evidence['claim'])]
          .filter(Boolean)
          .join(' · '),
        sourceType: '范围待复核',
      };
    }),
  );
}

export function companyProfileSummaryBlock(profile: ProfileVersion, company: Company | null): UiBlock {
  const p = rec(profile.profile);
  const identity = rec(p['companyIdentity']);
  const products = list(p['coreProducts'])
    .map((item) => text(rec(item)['nameZh']) ?? text(rec(item)['nameEn']))
    .filter((v): v is string => Boolean(v));
  const competitive = rec(p['competitivePosition']);
  const readiness = rec(p['overseasReadiness']);
  const capability = rec(p['manufacturingCapability']);
  const scale =
    list(capability['capacityStatements'])
      .map((v) => text(v))
      .find(Boolean) ??
    list(identity['facilities'])
      .map((v) => text(v))
      .find(Boolean);
  return uiBlock(
    'CompanyProfileSummary',
    compact({
      companyName: company?.displayName ?? company?.legalName ?? '当前企业',
      industry: company?.industry ?? text(identity['businessNature']),
      scale,
      mainProducts: products.slice(0, 8),
      strengths: (list(competitive['strengths']).length ? list(competitive['strengths']) : list(p['valuePropositions']))
        .map((v) => text(v))
        .filter((v): v is string => Boolean(v))
        .slice(0, 6),
      completenessScore: num(readiness['score']) !== undefined ? clampScore(readiness['score']) : undefined,
      summary: text(rec(p['companySummary'])['zh']),
    }),
    '展示企业画像摘要',
  );
}

export function marketAnalysisBlocks(analysis: MarketAnalysis, evidence: MarketEvidence[]): UiBlock[] {
  const body = rec(analysis.analysis);
  const scope = rec(analysis.scope);
  const rows = list(body['priorityCountries'])
    .map((item) => {
      const row = rec(item);
      const score = num(row['score']);
      const amount = typeof row['amount'] === 'number' ? row['amount'] : undefined;
      if (
        score === undefined &&
        amount === undefined &&
        row['evidenceStatus'] !== 'PUBLIC_PROCUREMENT' &&
        row['evidenceStatus'] !== 'IMPORT_CATEGORY'
      )
        return null;
      const growth = typeof row['change'] === 'number' ? row['change'] : undefined;
      return compact({
        countryCode: text(row['countryCode'])?.toUpperCase() ?? '—',
        countryName: text(row['countryNameZh']) ?? countryZh(row['countryCode']),
        importScale:
          text(row['importScale']) ??
          text(row['importScaleText']) ??
          (amount !== undefined ? `${new Intl.NumberFormat('zh-CN').format(amount)} 美元` : undefined),
        growthRate:
          text(row['growthRate']) ??
          text(row['growthRateText']) ??
          (growth !== undefined ? `${growth > 0 ? '+' : ''}${growth.toFixed(1)}%` : undefined),
        competition: text(row['competition']),
        matchScore: score === undefined ? undefined : clampScore(score),
        reason: text(row['rationale']),
        risk:
          list(row['risks'])
            .map((v) => text(v))
            .filter((v): v is string => Boolean(v))
            .join('；') || undefined,
      });
    })
    .filter((row): row is Record<string, unknown> => Boolean(row));
  const blocks: UiBlock[] = [];
  if (rows.length) {
    blocks.push(
      uiBlock(
        'MarketComparisonTable',
        compact({
          markets: rows,
          period: text(scope['studyPeriod']) ?? text(scope['period']) ?? text(body['period']),
        }),
        '展示目标市场对比',
      ),
    );
  } else if (analysis.modelProvider === 'public-web') {
    blocks.push(emptyNotice('已复查原文', text(body['executiveSummary']) ?? '仅复查已有出处，本次没有重新排名。'));
  } else {
    blocks.push(
      emptyNotice(
        '暂无市场对比数据',
        analysis.analysis['sourceStatus'] === 'TO_CONFIRM'
          ? '本轮联网研究未取得可引用来源。可以补交官方贸易数据或采购原文，再更新报告。'
          : '该报告暂无可展示的国家对比。',
        '说明市场分析空态',
      ),
    );
  }
  const details = evidenceListBlock(
    readProcurementFindings(body['procurementResearch']).map((f) => ({
      title: describeProcurement(f),
      url: f.sourceUrl,
      excerpt: f.sourceExcerpt,
      capturedAt: f.checkedAt,
      sourceType: countryZh(f.countryCode) + ' · 采购原文',
    })),
  );
  if (details) blocks.push(details);
  const coverage = procurementCoverageBlock(analysis.analysis['procurementCoverage']);
  if (coverage) blocks.push(coverage);
  const readiness = rec(scope['informationReadiness']);
  if (readiness['state'] === 'EXPLORATORY' && ['live', 'official-statistics', 'public-procurement'].includes(analysis.modelMode)) {
    blocks.push(emptyNotice('当前报告可用于初步比较', '正式匹配前请补充产品和应用场景证据。'));
  }
  const evidenceBlock = evidenceListBlock(
    evidence.map((item) => ({
      title: item.sourceTitle,
      url: item.sourceUrl,
      excerpt: readableExcerpt(item.sourceExcerpt) ?? item.claim,
      sourceType: item.verifiedAt
        ? [
            item.countryCode,
            item.evidenceType === 'PUBLIC_PROCUREMENT_CATEGORY'
              ? '同类采购，产品待核实'
              : item.evidenceType === 'PUBLIC_PROCUREMENT_PRODUCT'
                ? '公开采购原文'
                : '已对照原文',
            item.publishedAt?.slice(0, 10),
          ]
            .filter(Boolean)
            .join(' · ')
        : analysis.modelMode === 'live'
          ? '搜索线索 · 原文待核对'
          : item.evidenceType,
      capturedAt: item.accessedAt,
    })),
  );
  if (evidenceBlock) blocks.push(evidenceBlock);
  else blocks.push(emptyNotice('暂无市场证据', '该市场分析没有保存来源证据；真实决策前请补充可核验来源。', '说明市场证据空态'));
  return blocks;
}

type TargetMarketNormalized = {
  targetMarketId: string;
  countryCode: string;
  countryName: string;
  status: 'ACTIVE' | 'PAUSED';
  product?: string;
  hsCode?: string;
  buyerSegments?: string[];
  reportId?: string;
  reportVersion?: number;
};

export function normalizeTargetMarketRecord(record: WorkspaceRecord): TargetMarketNormalized | null {
  const data = rec(record.data);
  const countryCode = text(data['countryCode'])?.toUpperCase();
  if (!countryCode) return null;
  const raw = (text(data['state']) ?? text(data['status']) ?? 'ACTIVE').toUpperCase();
  const status: 'ACTIVE' | 'PAUSED' = raw === 'PAUSED' || raw === 'EXCLUDED' || raw === 'WATCH' ? 'PAUSED' : 'ACTIVE';
  return compact({
    targetMarketId: record.id,
    countryCode,
    countryName: countryZh(countryCode),
    status,
    product: text(data['product']),
    hsCode: text(data['hsCode']),
    buyerSegments: nonEmptyStrings(data['buyerSegments']),
    reportId: text(data['reportId']),
    reportVersion: num(data['reportVersion']),
  }) as TargetMarketNormalized;
}

/**
 * 目标市场管理投影：不依赖市场分析评分，仅展示已保存目标与启停状态。
 *
 * TODO(契约收敛)：注册表 schema 契约键是 targetMarkets，但现行前端渲染器
 * （apps/web/src/components/registry/market.tsx TargetMarketSelectorBlock）读的是
 * targets/existingTargets。前端修复前服务端按兼容期同数据双键下发
 * （targetMarkets + existingTargets）；前端改为读 targetMarkets 后删除 existingTargets。
 */
export function targetMarketManagementBlock(targetRecords: WorkspaceRecord[]): UiBlock | null {
  const saved = targetRecords.map(normalizeTargetMarketRecord).filter((row): row is TargetMarketNormalized => Boolean(row));
  if (!saved.length) return null;
  return uiBlock(
    'TargetMarketSelector',
    {
      markets: saved.map((target) => ({
        countryCode: target.countryCode,
        countryName: target.countryName,
        matchScore: 0,
        reason: '已保存目标市场',
        selected: target.status === 'ACTIVE',
        targetMarketId: target.targetMarketId,
        status: target.status,
      })),
      targetMarkets: saved,
      existingTargets: saved,
    },
    '展示并管理已保存目标市场',
  );
}

export function targetMarketSelectorBlock(
  analysis: MarketAnalysis,
  selectedCodes: string[] = [],
  targetRecords: WorkspaceRecord[] = [],
): UiBlock | null {
  const selected = new Set(selectedCodes.map((code) => code.toUpperCase()));
  const saved = targetRecords.map(normalizeTargetMarketRecord).filter((row): row is TargetMarketNormalized => Boolean(row));
  const savedByCode = new Map(saved.filter((row) => row.reportId === analysis.id).map((row) => [row.countryCode, row] as const));
  const rows = list(rec(analysis.analysis)['priorityCountries'])
    .map((item) => {
      const row = rec(item);
      const code = text(row['countryCode'])?.toUpperCase();
      const score = num(row['score']);
      const amount = typeof row['amount'] === 'number' ? row['amount'] : undefined;
      if (
        !code ||
        (score === undefined &&
          amount === undefined &&
          row['evidenceStatus'] !== 'PUBLIC_PROCUREMENT' &&
          row['evidenceStatus'] !== 'IMPORT_CATEGORY')
      )
        return null;
      const target = savedByCode.get(code);
      return compact({
        countryCode: code,
        countryName: text(row['countryNameZh']) ?? countryZh(code),
        matchScore: score === undefined ? undefined : clampScore(score),
        reason:
          text(row['rationale']) ?? (amount !== undefined ? `年度进口额 ${new Intl.NumberFormat('zh-CN').format(amount)} 美元` : undefined),
        selected: selected.has(code) || target?.status === 'ACTIVE',
        targetMarketId: target?.targetMarketId,
        status: target?.status,
      });
    })
    .filter((row): row is Record<string, unknown> => Boolean(row));
  if (!rows.length) return null;
  return uiBlock(
    'TargetMarketSelector',
    compact({
      markets: rows,
      companyId: analysis.companyId,
      buyerSegments: nonEmptyStrings(analysis.scope['buyerSegments']),
      archiveAvailable: analysis.modelMode === 'archived-public' || analysis.scope['sourceMode'] === 'archive' || undefined,
      reportId: analysis.id,
      reportVersion: analysis.version,
      targetMarkets: saved.length ? saved : undefined,
      // TODO(契约收敛)：同 targetMarketManagementBlock——兼容现行前端读 existingTargets 的键名，
      // 前端改读 schema 契约键 targetMarkets 后删除本键。
      existingTargets: saved.length ? saved : undefined,
    }),
    '让用户确认并管理目标市场',
  );
}

// ---------------------------------------------------------------------------
// 获客线索 / 会话 / 跟进 / 商机
// ---------------------------------------------------------------------------

const BUYER_REVIEW_REASONS = new Set(['产品不匹配', '主体待核实', '已有合作方', '时机未到']);
export function buyerReviewOf(records: WorkspaceRecord[], jobId: string, leadId: string): { status: 'OPEN' | 'DEFERRED'; reason?: string } {
  const key = `${jobId}:${leadId}`;
  const record = records.find((item) => item.recordKey === key);
  const data = record ? rec(record.data) : {};
  const raw = (text(data['state']) ?? text(data['status']) ?? 'OPEN').toUpperCase();
  const reason = text(data['reason']);
  return {
    status: raw === 'DEFERRED' ? 'DEFERRED' : 'OPEN',
    ...(raw === 'DEFERRED' && reason && BUYER_REVIEW_REASONS.has(reason) ? { reason } : {}),
  };
}

export function leadTableBlock(leads: LeadCompany[], reviewRecords: WorkspaceRecord[] = [], title?: string): UiBlock | null {
  const score = (value: unknown): number | undefined => (num(value) === undefined ? undefined : clampScore(value));
  const rows = leads
    .map((lead) => {
      const fit = score(lead.fitScore);
      const intent = score(lead.intentScore);
      const reach = score(lead.reachabilityScore);
      const profile = rec(lead.profile);
      const quality = rec(profile['sourceQuality']);
      const auth = rec(profile['authorityVerification']);
      const authBadge =
        auth['entityStatus'] === 'INACTIVE'
          ? '⚠ 官方库显示主体异常'
          : auth['lei']
            ? `T1 LEI 已核（${String(auth['authorityScore'] ?? '')}分）`
            : auth['highestTier'] === 'T1_OFFICIAL'
              ? `T1 官方库核验（${String(auth['authorityScore'] ?? '')}分）`
              : auth['mxVerified'] === true
                ? `MX 邮局已核${auth['httpAlive'] === true ? '·官网存活' : ''}`
                : undefined;
      const unverified = quality['identity'] === 'TO_CONFIRM';
      const signal = excerpt(profile['currentSignal'] ?? profile['businessSummary'], 96);
      const review = buyerReviewOf(reviewRecords, lead.discoveryJobId, lead.id);
      const outcome = reviewRecords.find((record) => record.recordKey === `${lead.discoveryJobId}:${lead.id}`)?.data['outcome'];
      const statusNote =
        lead.status === 'COLLECTED'
          ? '已导入工作台'
          : review.status === 'DEFERRED'
            ? `已暂缓${review.reason ? `：${review.reason}` : ''}`
            : lead.status === 'REJECTED'
              ? '已暂缓'
              : undefined;
      const scoreText = [
        fit !== undefined ? `匹配 ${fit}` : undefined,
        intent !== undefined ? `意向 ${intent}` : undefined,
        reach !== undefined ? `可触达 ${reach}` : undefined,
      ]
        .filter(Boolean)
        .join(' · ');
      return compact({
        leadId: lead.id,
        jobId: lead.discoveryJobId,
        companyName: lead.legalName,
        country: countryZh(lead.countryCode),
        website: text(lead.domain),
        matchReason: [
          authBadge,
          scoreText,
          unverified ? '企业主体待核实' : undefined,
          quality['procurement'] === 'HISTORICAL_OR_UNDATED' ? '历史或未注明日期的采购线索' : undefined,
          quality['procurement'] === 'TO_CONFIRM' ? '采购证据待核实' : undefined,
          quality['procurement'] === 'NOTICE_REVIEW_REQUIRED' ? '公开采购公告，进度待核实' : undefined,
          signal,
          statusNote,
        ]
          .filter(Boolean)
          .join(' · '),
        score: fit,
        fitScore: fit,
        intentScore: intent,
        reachabilityScore: reach,
        buyerType: text(lead.buyerType),
        identityPending: unverified || undefined,
        evidenceCount: Array.isArray(lead.evidence) ? lead.evidence.length : undefined,
        evidence: [
          ...readProcurementFindings(profile['procurementResearch'])
            .slice(0, 3)
            .map((f) => ({ title: describeProcurement(f), url: f.sourceUrl, excerpt: f.sourceExcerpt })),
          ...lead.evidence.map((item) => ({
            title: item.sourceTitle,
            url: item.sourceUrl,
            excerpt: readableExcerpt(item.sourceExcerpt) ?? (quality['identity'] ? '搜索线索，须核对原文。' : item.claim),
          })),
        ].slice(0, 5),
        verifiedContacts: lead.contacts
          .flatMap((contact) =>
            contact.sourceUrl && contact.sourceExcerpt
              ? [
                  {
                    name: contact.fullName,
                    role: contact.jobTitle,
                    source: contact.sourceUrl,
                    excerpt: contact.sourceExcerpt,
                  },
                ]
              : [],
          )
          .slice(0, 5),
        ...(typeof outcome === 'string' && ['NO_FIT', 'BAD_CONTACT', 'NOT_NOW', 'QUALIFIED', 'RFQ'].includes(outcome) ? { outcome } : {}),
        selected: !unverified && review.status !== 'DEFERRED' && !['COLLECTED', 'REJECTED'].includes(lead.status) && (fit ?? 0) >= 80,
        reviewStatus: review.status,
        reviewReason: review.reason,
      });
    })
    .filter((row) => text(row['leadId']) && text(row['companyName']));
  if (!rows.length) return null;
  return uiBlock('LeadTable', compact({ title, leads: rows }), '展示精准获客线索并支持勾选导入与买家复核');
}

export function conversationTimelineBlock(messages: ConversationMessage[], customerName?: string): UiBlock | null {
  const rows = messages.map((message) => {
    const original = text(message.originalText);
    const chinese = text(message.chineseText);
    return compact({
      direction: message.direction === 'INBOUND' ? 'inbound' : 'outbound',
      content: chinese ?? original ?? '（无正文）',
      originalText: original,
      chineseText: chinese,
      at: formatZhDateTime(message.occurredAt) ?? message.occurredAt,
      channel: text(message.channelType)?.toLowerCase(),
      status:
        message.origin === 'MANUAL_IMPORT'
          ? '人工导入'
          : message.origin === 'OUTREACH_EXECUTION'
            ? '触达执行'
            : message.origin === 'REPLY_EXECUTION'
              ? '回复执行'
              : undefined,
    });
  });
  if (!rows.length) return null;
  return uiBlock('ConversationTimeline', compact({ customerName, messages: rows }), '展示客户历史会话时间线');
}

export function followUpListBlock(plans: FollowUpPlan[], customers: Customer[], title = '跟进任务'): UiBlock | null {
  const names = new Map(customers.map((customer) => [customer.id, customer.legalName] as const));
  const now = Date.now();
  const rows = plans
    .filter((plan) => plan.status !== 'CANCELLED')
    .map((plan) => {
      const overdue = plan.status === 'OPEN' && Date.parse(plan.dueAt) <= now;
      return compact({
        followUpId: plan.id,
        customerName: names.get(plan.customerId) ?? '未知客户',
        dueAt: formatZhDateTime(plan.dueAt) ?? plan.dueAt,
        suggestedAction: text(plan.recommendedAction),
        status: plan.status === 'COMPLETED' ? 'done' : overdue ? 'overdue' : 'pending',
        note: text(plan.communicationSummary) ?? text(plan.riskAssessment),
      });
    });
  if (!rows.length) return null;
  return uiBlock('FollowUpList', compact({ followUps: rows, title }), '展示待办跟进任务');
}

export function tradeOrderStatusBlock(orders: TradeOrder[], title = '订单履约'): UiBlock | null {
  if (!orders.length) return null;
  const rows = orders.slice(0, 10).map((order) => ({
    order: order.orderRef,
    status: order.shipped ? '已全部出运' : '待出运',
    received: `${order.currency} ${order.received} / ${order.total}`,
    balance: `${order.currency} ${order.balance}`,
    due: order.dueDetails.map(({ label, dueAt }) => `${label} ${dueAt}`).join(' · ') || '暂无到期待办',
  }));
  return uiBlock(
    'DataTable',
    {
      title,
      columns: [
        { key: 'order', title: '订单编号' },
        { key: 'status', title: '出运' },
        { key: 'received', title: '实收 / 订单金额' },
        { key: 'balance', title: '未收款' },
        { key: 'due', title: '已到期事项' },
      ],
      rows,
    },
    '查看真实订单履约情况',
  );
}

const OPPORTUNITY_STAGE_ZH: Record<string, string> = {
  NEED_DISCOVERY: '需求发现',
  NEED_CLARIFICATION: '需求澄清',
  TECHNICAL_VALIDATION: '技术核验',
  SOLUTION_COORDINATION: '方案协同',
  MUTUAL_ACTION: '双方行动',
};

function opportunityItems(input: {
  demand: boolean;
  willingness: boolean;
  quantity: boolean;
  technical: boolean;
  decisionVerified: boolean;
  demandDetail?: string;
  willingnessDetail?: string;
  decisionDetail?: string;
}) {
  return [
    compact({ key: 'demand', label: '真实需求已确认', met: input.demand, detail: input.demandDetail }),
    compact({ key: 'willingness', label: '客户愿意推进下一步', met: input.willingness, detail: input.willingnessDetail }),
    compact({ key: 'quantity_timeline', label: '数量或项目时间已确认', met: input.quantity }),
    compact({ key: 'technical_fit', label: '技术适配已核验', met: input.technical }),
    compact({ key: 'decision_chain', label: '至少一名决策人已核验', met: input.decisionVerified, detail: input.decisionDetail }),
  ];
}

export function opportunityChecklistBlock(opportunity: Opportunity, customerName?: string): UiBlock {
  const verifiedCount = opportunity.decisionChain.map((item) => rec(item)).filter((item) => item['verified'] === true).length;
  const items = opportunityItems({
    demand: opportunity.demandConfirmed,
    willingness: opportunity.customerWillingNextStep,
    quantity: opportunity.quantityOrTimelineConfirmed,
    technical: opportunity.technicalFitVerified,
    decisionVerified: verifiedCount > 0,
    demandDetail: excerpt(opportunity.demandSummary, 100),
    willingnessDetail: excerpt(opportunity.customerNextStep, 80),
    decisionDetail: `${verifiedCount}/${opportunity.decisionChain.length} 名决策角色已核验`,
  });
  const eligible = items.every((item) => item['met'] === true);
  const missing = opportunity.missingConditions.length ? `待补条件：${opportunity.missingConditions.join('、')}。` : '';
  return uiBlock(
    'OpportunityChecklist',
    compact({
      customerName,
      items,
      eligible,
      ...(eligible && opportunity.status !== 'LOST'
        ? { companyId: opportunity.companyId, customerId: opportunity.customerId, opportunityId: opportunity.id }
        : {}),
      conclusion: `当前阶段「${OPPORTUNITY_STAGE_ZH[opportunity.stage] ?? opportunity.stage}」；我方下一步：${opportunity.sellerNextStep}。${missing}${excerpt(opportunity.riskSummary, 120) ?? ''}`,
    }),
    '展示商机门槛清单',
  );
}

export function opportunityAssessmentBlock(assessment: Record<string, unknown>, customerName?: string): UiBlock {
  const chain = list(assessment['decisionChain']).map((item) => rec(item));
  const items = opportunityItems({
    demand: bool(assessment['eligible']) || Boolean(text(assessment['demandEvidence'])),
    willingness: bool(assessment['eligible']) || Boolean(text(assessment['willingnessEvidence'])),
    quantity: bool(assessment['quantityOrTimelineConfirmed']),
    technical: bool(assessment['technicalFitVerified']),
    decisionVerified: chain.some((item) => item['verified'] === true),
    demandDetail: excerpt(assessment['demandEvidence'], 100),
    willingnessDetail: excerpt(assessment['willingnessEvidence'], 100),
    decisionDetail: chain.length
      ? `${chain.filter((item) => item['verified'] === true).length}/${chain.length} 名决策角色已核验`
      : undefined,
  });
  const missing = list(assessment['missingConditions'])
    .map((v) => text(v))
    .filter((v): v is string => Boolean(v));
  return uiBlock(
    'OpportunityChecklist',
    compact({
      customerName,
      items,
      eligible: bool(assessment['eligible']),
      conclusion: [
        missing.length ? `待补条件：${missing.join('、')}。` : '',
        text(assessment['sellerNextStep']) ? `建议下一步：${text(assessment['sellerNextStep'])}。` : '',
        excerpt(assessment['riskSummary'], 140) ?? '',
      ]
        .filter(Boolean)
        .join(''),
    }),
    '展示商机评估结论',
  );
}

const OPPORTUNITY_TASK_TYPE_ZH: Record<string, string> = {
  DECISION_CHAIN_ENRICH: '决策链补全',
  TECHNICAL_REVIEW: '技术复核',
  COMMERCIAL_REVIEW: '商务复核',
  DOCUMENT_PREP: '单证准备',
  MEETING_PREP: '会议准备',
};

/** 商机协同任务清单（decide-opportunity-task 契约）。 */
export function opportunityTaskChecklistBlock(tasks: OpportunityTask[], title = '商机协同任务'): UiBlock | null {
  const rows = tasks.map((task) =>
    compact({
      id: task.id,
      label: task.title,
      done: task.status !== 'TODO',
      detail: [
        OPPORTUNITY_TASK_TYPE_ZH[task.type] ?? task.type,
        task.dueAt ? `到期 ${formatZhDateTime(task.dueAt)}` : undefined,
        task.status === 'CANCELLED' ? '已取消' : undefined,
        task.result ? `结果：${excerpt(task.result, 120)}` : undefined,
      ]
        .filter(Boolean)
        .join('；'),
      status: ['TODO', 'DONE', 'CANCELLED'].includes(task.status) ? task.status : 'TODO',
      type: task.type,
      dueAt: formatZhDateTime(task.dueAt),
      result: text(task.result),
    }),
  );
  if (!rows.length) return null;
  return uiBlock('TaskChecklist', { title, completeAction: 'decide-opportunity-task', tasks: rows }, '展示并处理商机协同任务');
}

export function opportunityDetailBlocks(opportunity: Opportunity, tasks: OpportunityTask[], customerName?: string): UiBlock[] {
  const blocks = [opportunityChecklistBlock(opportunity, customerName)];
  const taskBlock = opportunityTaskChecklistBlock(tasks, customerName ? `${customerName} · 协同任务` : '商机协同任务');
  if (taskBlock) blocks.push(taskBlock);
  return blocks;
}

// ---------------------------------------------------------------------------
// 草稿 / 报价 / 复盘 / 内容 / 集成 / 账单 / 概览
// ---------------------------------------------------------------------------

const LANGUAGE_CODE: Record<string, string> = {
  chinese: 'zh',
  mandarin: 'zh',
  english: 'en',
  german: 'de',
  french: 'fr',
  spanish: 'es',
  portuguese: 'pt',
  russian: 'ru',
  japanese: 'ja',
  korean: 'ko',
  arabic: 'ar',
  italian: 'it',
  turkish: 'tr',
  vietnamese: 'vi',
  thai: 'th',
  indonesian: 'id',
};
export const languageCode = (value: unknown): string => {
  const raw = text(value) ?? 'en';
  const lower = raw.toLowerCase();
  return LANGUAGE_CODE[lower] ?? (/^[a-z]{2,3}(-[a-z0-9]+)?$/i.test(raw) ? lower : lower.slice(0, 2));
};
const draftStatus = (value: unknown): 'DRAFT' | 'REVIEWED' | 'COPIED' | 'SENDING' | 'EXECUTED' | 'EXPIRED' => {
  if (value === 'REVIEWED' || value === 'COPIED' || value === 'SENDING' || value === 'EXECUTED') return value;
  // shared schema 没有 SUPERSEDED；用 EXPIRED 表达已失效版本，见交付报告。
  if (value === 'SUPERSEDED' || value === 'EXPIRED') return 'EXPIRED';
  return 'DRAFT';
};
export const draftBlockId = (draftId: string, lane: 'zh' | 'target'): string => `draft-${draftId}-${lane}`;

export type DraftLike = OutreachDraft | ReplyDraft;
export function outreachDraftEditorBlocks(draft: DraftLike, customerName?: string, purpose = '首次触达'): UiBlock[] {
  const status = draftStatus(draft.status);
  const target = languageCode(draft.targetLanguage);
  const reply = 'communicationSummary' in draft ? draft : null;
  const basis = optionalRecord(
    compact({
      communicationSummary: text(reply?.communicationSummary),
      missingInformation: nonEmptyStrings(reply?.missingInformation),
      recommendedNextAction: text(reply?.recommendedNextAction),
      evidenceClaimIds: nonEmptyStrings(draft.evidenceClaimIds),
    }),
  );
  const common = compact({
    draftId: draft.id,
    ...(draft.channelType === 'EMAIL' ? { emailKind: reply ? 'reply' : 'outreach' } : {}),
    customerName,
    subject: text(draft.subject),
    status,
    rationale: nonEmptyStrings(draft.rationale),
    warnings: nonEmptyStrings(draft.warnings),
    basis,
    version: num(draft.version),
    channelType: text(draft.channelType),
    createdAt: formatZhDateTime(draft.createdAt),
  });
  const blocks = [
    uiBlock(
      'OutreachDraftEditor',
      {
        ...common,
        body: draft.chineseText || draft.localizedText || '',
        language: 'zh',
        purpose: `${purpose}中文稿`,
      },
      '展示可编辑中文草稿',
      draftBlockId(draft.id, 'zh'),
    ),
  ];
  if (!target.startsWith('zh') || (draft.localizedText && draft.localizedText !== draft.chineseText)) {
    blocks.push(
      uiBlock(
        'OutreachDraftEditor',
        {
          ...common,
          body: draft.localizedText || draft.chineseText || '',
          language: target,
          purpose: `${purpose}目标语言稿（只读）`,
        },
        '展示目标语言只读草稿',
        draftBlockId(draft.id, 'target'),
      ),
    );
  }
  return blocks;
}

const asIssue = (value: unknown, severity: 'error' | 'warning') => {
  const row = rec(value);
  const message = text(row['message']);
  if (!message) return null;
  return compact({ severity, code: text(row['code']), message, field: text(row['path']) ?? text(row['field']) });
};

export function quotationIssuesBlock(version: QuoteVersion | Record<string, unknown>): UiBlock | null {
  const result = rec(version['result']);
  const issues = [
    ...list(result['issues']).map((issue) => asIssue(issue, 'error')),
    ...list(result['warnings']).map((issue) => asIssue(issue, 'warning')),
  ].filter((issue): issue is Record<string, unknown> => Boolean(issue));
  if (!issues.length) return null;
  return uiBlock('QuotationIssues', compact({ quotationId: text(version['id']), issues }), '展示报价校验问题');
}

function quoteRow(version: QuoteVersion): Row {
  const input = rec(version['input']);
  const result = rec(version['result']);
  const customer = rec(version['customer']);
  return {
    revision: num(version['revision']) ?? 1,
    customer: text(customer['name']) ?? text(customer['legalName']) ?? '未关联客户',
    term: text(result['tradeLabel']) ?? text(input['term']) ?? '—',
    total: formatAmount(result['computedTotal'], input['currency']),
    createdAt: formatZhDate(version['createdAt']) ?? text(version['createdAt']) ?? '—',
    simulation: input['simulation'] === true ? '演练' : '正式',
  };
}

const TRADE_DOCUMENT_ZH: Record<string, string> = {
  QUOTATION: '商业报价单',
  PI: '形式发票',
  INVOICE: '商业发票',
  PACKING: '装箱单',
  CONTRACT: '销售合同',
};
const TRADE_DOCUMENT_REQUIRED: Record<string, boolean> = { QUOTATION: true, PI: true, INVOICE: true, PACKING: true, CONTRACT: false };
const TRADE_DOCUMENT_MISSING_NOTE: Record<string, string> = {
  QUOTATION: '可由报价版本直接生成',
  PI: '确认订单或双方采购意向后生成',
  INVOICE: '需订单依据与出运依据',
  PACKING: '需订单/出运依据及件数、唛头、净重毛重',
  CONTRACT: '可选；需双方已确认条款依据',
};

/** 报价版本配套单证清单；url 指向前端报价/单证工作台。 */
export function documentChecklistBlock(version: QuoteVersion, documents: TradeDocument[] = []): UiBlock {
  const versionId = text(version['id']) ?? '';
  const companyId = text(version['companyId']) ?? '';
  const input = rec(version['input']);
  const rows = Object.keys(TRADE_DOCUMENT_ZH).map((type) => {
    const existing = documents
      .filter((document) => text(document['type']) === type)
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
    return compact({
      name: TRADE_DOCUMENT_ZH[type] ?? type,
      documentType: type,
      required: TRADE_DOCUMENT_REQUIRED[type] ?? false,
      status: existing ? 'ready' : 'missing',
      note: existing
        ? `已生成草稿${text(existing['status']) ? `（${text(existing['status'])}）` : ''}${formatZhDate(existing.createdAt) ? ` · ${formatZhDate(existing.createdAt)}` : ''}`
        : (TRADE_DOCUMENT_MISSING_NOTE[type] ?? '尚未生成'),
      url: versionId
        ? `/quotation/${encodeURIComponent(versionId)}${companyId ? `?company=${encodeURIComponent(companyId)}` : ''}`
        : undefined,
      updatedAt: formatZhDateTime(existing?.createdAt),
    });
  });
  return uiBlock(
    'DocumentChecklist',
    compact({
      documents: rows,
      incoterm: text(input['term']),
      refId: versionId || undefined,
    }),
    '展示报价配套单证生成状态',
  );
}

export function quoteListBlocks(versions: QuoteVersion[], latestDocuments: TradeDocument[] = []): UiBlock[] {
  const rows = versions.map(quoteRow);
  const blocks = [
    uiBlock(
      'DataTable',
      {
        title: '报价版本',
        columns: [
          { key: 'revision', title: '版本' },
          { key: 'customer', title: '客户' },
          { key: 'term', title: '贸易条款' },
          { key: 'total', title: '核算总价' },
          { key: 'createdAt', title: '创建时间' },
          { key: 'simulation', title: '类型' },
        ],
        rows,
        emptyText: '暂无报价版本；报价请在确定性报价构建器中完成。',
      },
      '展示报价版本列表',
    ),
  ];
  if (versions.length) blocks.push(documentChecklistBlock(versions[0]!, latestDocuments));
  const latestIssues = versions.length ? quotationIssuesBlock(versions[0]!) : null;
  if (latestIssues) blocks.push(latestIssues);
  return blocks;
}

export function quoteVersionBlock(version: QuoteVersion, documents: TradeDocument[] = []): UiBlock[] {
  const input = rec(version['input']);
  const result = rec(version['result']);
  const customer = rec(version['customer']);
  const grid = uiBlock(
    'KeyValueGrid',
    {
      title: '报价版本已保存',
      columns: 2,
      items: [
        { label: '版本号', value: `第 ${formatNumber(version['revision'])} 版` },
        { label: '客户', value: text(customer['name']) ?? '未关联客户' },
        { label: '贸易条款', value: text(result['tradeLabel']) ?? text(input['term']) ?? '待确认' },
        { label: '核算总价', value: formatAmount(result['computedTotal'], input['currency']) },
        { label: '报价日期', value: formatZhDate(rec(result['dates'])['quote']) ?? '待确认' },
        { label: '有效期至', value: formatZhDate(rec(result['dates'])['validUntil']) ?? '待确认' },
      ],
    },
    '展示报价版本摘要',
  );
  const issues = quotationIssuesBlock(version);
  const checklist = documentChecklistBlock(version, documents);
  return issues ? [grid, checklist, issues] : [grid, checklist];
}

const percentText = (value: unknown): string => (num(value) === undefined ? '暂无' : `${formatNumber(value)}%`);

export function reviewReportBlock(review: ReviewSnapshot, actions: ReviewAction[]): UiBlock {
  const stageLosses = list(review.stageLosses).map((item) => rec(item));
  const channelPerformance = list(review.channelPerformance).map((item) => rec(item));
  const highlights = [
    ...stageLosses
      .filter((row) => (num(row['count']) ?? 0) === 0)
      .map((row) => `${text(row['stage']) ?? '阶段'}：${text(row['explanation']) ?? '无流失'}`),
    ...channelPerformance
      .filter((row) => (num(row['replyRate']) ?? 0) > 0)
      .map((row) => `${text(row['channel']) ?? '渠道'}回复率 ${percentText(row['replyRate'])}`),
  ]
    .filter((v): v is string => Boolean(text(v)))
    .slice(0, 6);
  const problems = [
    ...stageLosses
      .filter((row) => (num(row['count']) ?? 0) > 0)
      .map((row) => `${text(row['stage']) ?? '阶段'}流失 ${formatNumber(row['count'])}：${text(row['explanation']) ?? '需复盘原因'}`),
    ...review.limitations,
  ]
    .filter((v): v is string => Boolean(text(v)))
    .slice(0, 8);
  const actionRows = actions
    .map((action) =>
      compact({
        actionId: action.id,
        title: action.title,
        detail: text(action.detail),
        expectedEffect: text(action.expectedEffect),
        status: ['PROPOSED', 'APPLIED', 'REJECTED'].includes(action.status) ? action.status : undefined,
      }),
    )
    .filter((row) => text(row['actionId']) && text(row['title']));
  const suggestions = actions
    .map((action) => `${action.title}：${action.detail}${action.expectedEffect ? `（预期：${action.expectedEffect}）` : ''}`)
    .slice(0, 8);
  const metrics = rec(review.metrics);
  const rates = rec(metrics['rates']);
  const metricBits = [
    num(metrics['collected']) !== undefined ? `入库客户 ${formatNumber(metrics['collected'])}` : undefined,
    num(metrics['outreachExecuted']) !== undefined ? `已触达 ${formatNumber(metrics['outreachExecuted'])}` : undefined,
    num(metrics['customersReplied']) !== undefined ? `已回复 ${formatNumber(metrics['customersReplied'])}` : undefined,
    num(metrics['opportunitiesActive']) !== undefined ? `活跃商机 ${formatNumber(metrics['opportunitiesActive'])}` : undefined,
    num(rates['replyToOpportunity']) !== undefined ? `回复转商机 ${formatNumber(rates['replyToOpportunity'])}%` : undefined,
  ].filter((v): v is string => Boolean(v));
  return uiBlock(
    'ReviewReportCard',
    compact({
      period: `${formatZhDate(review.periodStart) ?? review.periodStart}—${formatZhDate(review.periodEnd) ?? review.periodEnd}`,
      highlights,
      problems,
      suggestions,
      metricsSummary: metricBits.length ? metricBits.join(' · ') : undefined,
      executiveConclusion: text(review.executiveConclusion),
      actions: actionRows.length ? actionRows : undefined,
    }),
    '展示经营复盘报告与可决策改进项',
  );
}

/** 复盘完整投影：报告卡 + 核心指标 + 阶段流失 + 渠道回复率。 */
export function reviewReportBlocks(review: ReviewSnapshot, actions: ReviewAction[]): UiBlock[] {
  const metrics = rec(review.metrics);
  const rates = rec(metrics['rates']);
  const blocks = [reviewReportBlock(review, actions)];
  const metricRow = [
    num(metrics['discovered']) !== undefined ? { label: '发现线索', value: num(metrics['discovered'])! } : null,
    num(metrics['collected']) !== undefined ? { label: '入库客户', value: num(metrics['collected'])! } : null,
    num(metrics['outreachExecuted']) !== undefined ? { label: '已触达客户', value: num(metrics['outreachExecuted'])! } : null,
    num(metrics['customersReplied']) !== undefined ? { label: '回复客户', value: num(metrics['customersReplied'])! } : null,
    num(metrics['opportunitiesActive']) !== undefined ? { label: '活跃商机', value: num(metrics['opportunitiesActive'])! } : null,
    num(metrics['won']) !== undefined ? { label: '成交商机', value: num(metrics['won'])! } : null,
    num(rates['outreachToReply']) !== undefined ? { label: '触达回复率', value: percentText(rates['outreachToReply']) } : null,
    num(rates['replyToOpportunity']) !== undefined ? { label: '回复转商机', value: percentText(rates['replyToOpportunity']) } : null,
  ]
    .filter(Boolean)
    .slice(0, 8) as Array<{ label: string; value: string | number }>;
  if (metricRow.length) blocks.push(uiBlock('MetricRow', { metrics: metricRow }, '展示复盘核心经营指标'));
  const tradeMetrics = [
    { label: '登记订单', value: num(metrics['confirmedOrders']) },
    { label: '完成出运', value: num(metrics['ordersShipped']) },
    { label: '到账记录', value: num(metrics['recordedPayments']) },
    { label: '复购跟进', value: num(metrics['repurchaseFollowUps']) },
  ].filter((item) => item.value !== undefined);
  if (tradeMetrics.length) blocks.push(uiBlock('MetricRow', { title: '订单履约', metrics: tradeMetrics }, '展示订单与履约复盘指标'));
  const tradeAmounts = list(metrics['tradeAmounts'])
    .map(rec)
    .flatMap((item) => {
      const currency = text(item['currency']);
      return currency
        ? [
            {
              currency,
              ordered: text(item['ordered']) ?? '0',
              received: text(item['received']) ?? '0',
              overpaid: text(item['overpaid']) ?? '0',
            },
          ]
        : [];
    });
  if (tradeAmounts.length)
    blocks.push(
      uiBlock(
        'DataTable',
        {
          title: '期内订单金额与实收',
          columns: [
            { key: 'currency', title: '币种' },
            { key: 'ordered', title: '登记订单金额' },
            { key: 'received', title: '净到账' },
            { key: 'overpaid', title: '期末超收' },
          ],
          rows: tradeAmounts,
        },
        '分币种核对期内登记的订单金额和实际到账',
      ),
    );
  const stageItems = list(review.stageLosses)
    .map((item) => {
      const row = rec(item);
      const stage = text(row['stage']);
      if (!stage || num(row['count']) === undefined) return null;
      return { label: stage, value: `${formatNumber(row['count'])} 家/次`, hint: text(row['explanation']) };
    })
    .filter(Boolean) as Array<{ label: string; value: string; hint?: string }>;
  if (stageItems.length)
    blocks.push(uiBlock('KeyValueGrid', { title: '阶段流失拆解', columns: 2, items: stageItems }, '展示复盘阶段流失数据'));
  const channelItems = list(review.channelPerformance)
    .map((item) => {
      const row = rec(item);
      const channel = text(row['channel']);
      if (!channel) return null;
      return compact({
        label: channel,
        value: percentText(row['replyRate']),
        hint: `外发客户 ${formatNumber(row['outboundCustomers'])} · 回复客户 ${formatNumber(row['repliedCustomers'])}`,
      });
    })
    .filter((item): item is Record<string, unknown> => Boolean(item));
  if (channelItems.length)
    blocks.push(uiBlock('KeyValueGrid', { title: '渠道回复率', columns: 2, items: channelItems }, '展示复盘渠道回复率'));
  return blocks;
}

const CONTENT_FORMAT_ZH: Record<string, string> = { VIDEO: '视频', IMAGE: '图文', ARTICLE: '文章' };
const CONTENT_PLATFORM_ZH: Record<string, string> = { LINKEDIN: 'LinkedIn', FACEBOOK: 'Facebook', WEBSITE: '官网', EXHIBITION: '展会' };
const CONTENT_STATUS_ZH: Record<string, string> = { DRAFT: '草稿', REVIEWED: '已复核', EXPORTED: '已导出', SUPERSEDED: '已被替代' };
export function contentProjectCardBlocks(projects: ContentProject[]): UiBlock[] {
  return projects.map((project) => {
    const storyboard = project.storyboard
      .map((item) => {
        const row = rec(item);
        return compact({
          order: num(row['order']),
          durationSeconds: num(row['durationSeconds']),
          visual: text(row['visual']),
          onScreenText: text(row['onScreenText']),
          voiceover: text(row['voiceover']),
        });
      })
      .filter((row) => Object.keys(row).length > 0);
    return uiBlock(
      'ContentProjectCard',
      compact({
        projectId: project.id,
        title: project.chineseTitle || project.localizedTitle || '未命名内容',
        contentType: `${CONTENT_FORMAT_ZH[project.format] ?? project.format} · ${CONTENT_PLATFORM_ZH[project.platform] ?? project.platform}`,
        status: CONTENT_STATUS_ZH[project.status] ?? project.status,
        summary: excerpt(project.chineseBody || project.localizedBody, 120),
        updatedAt: formatZhDateTime(project.updatedAt),
        localizedTitle: text(project.localizedTitle),
        chineseBody: text(project.chineseBody),
        localizedBody: text(project.localizedBody),
        callToAction: text(project.callToAction),
        warnings: nonEmptyStrings(project.warnings),
        storyboard: storyboard.length ? storyboard : undefined,
        version: num(project.version),
        targetLanguage: text(project.targetLanguage),
        audience: text(project.audience),
        visualBrief: text(project.visualBrief),
        parentProjectId: text(project.parentProjectId),
      }),
      '展示内容项目完整卡片',
    );
  });
}

const INTEGRATION_NAME_ZH: Record<string, string> = {
  openai: 'OpenAI 模型服务',
  deepseek: 'DeepSeek 模型服务',
  comtrade: 'UN Comtrade 贸易统计',
  wits: '世界银行 WITS',
  tendata: '腾道数据',
  panjiva: 'Panjiva 货运数据',
  apollo: 'Apollo 联系人数据',
  zoho: 'Zoho 企业邮箱',
  whatsapp: 'WhatsApp Business',
  facebook: 'Facebook Messenger',
  linkedin: 'LinkedIn 企业主页',
};
export async function integrationStatusBlock(
  repository: Repository,
  principal: Principal,
  companyId: string,
  env: ServerEnv,
  records: WorkspaceRecord[],
): Promise<UiBlock> {
  const [email, archiveRecords] = await Promise.all([
    repository.getEmailConnection(principal, companyId),
    repository.listWorkspaceRecords(principal, companyId, 'WITS_ARCHIVE'),
  ]);
  const statuses = buildIntegrationStatuses(
    env,
    records,
    email,
    Boolean(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET),
    archiveRecords.length > 0,
  );
  const rows = statuses.map((item) =>
    compact({
      key: item.id,
      name: INTEGRATION_NAME_ZH[item.id] ?? item.name,
      status:
        item.status === 'ERROR'
          ? 'error'
          : ['CONNECTED', 'CONFIGURED', 'AVAILABLE', 'REGISTERED'].includes(item.status)
            ? 'connected'
            : 'disconnected',
      detail: [item.detail, item.lastSyncAt ? `最近同步：${formatZhDateTime(item.lastSyncAt)}` : undefined].filter(Boolean).join('；'),
    }),
  );
  return uiBlock(
    'IntegrationStatusList',
    { integrations: rows.length ? rows : [{ key: 'none', name: '集成目录', status: 'disconnected', detail: '暂无集成状态记录' }] },
    '展示第三方集成状态',
  );
}

const USAGE_LABEL: Record<string, string> = { AI_ACTION: 'AI 动作', DISCOVERY_LEAD: '获客线索', CONTENT_EXPORT: '内容导出' };
const PLAN_STATUS_ZH: Record<string, string> = {
  TRIALING: '试用中',
  ACTIVE: '生效中',
  PAST_DUE: '已逾期',
  CANCELLED: '已取消',
  EXPIRED: '已到期',
};
export function billingBlocks(subscription: Subscription | null, usage: UsageCounter[], orders: BillingOrder[]): UiBlock[] {
  const plan = getPlan(subscription?.planCode);
  const usageByMetric = new Map(usage.map((row) => [row.metric, row.used] as const));
  const metrics = [
    { label: '当前套餐', value: plan.nameZh, hint: subscription ? (PLAN_STATUS_ZH[subscription.status] ?? subscription.status) : '未订阅' },
    ...(['AI_ACTION', 'DISCOVERY_LEAD', 'CONTENT_EXPORT'] as const).map((metric) => ({
      label: USAGE_LABEL[metric] ?? metric,
      value: `${formatNumber(usageByMetric.get(metric) ?? 0)}/${formatNumber(plan.quotas[metric])}`,
      hint: '本计费周期',
    })),
    { label: '账单订单', value: orders.length },
  ];
  const grid = uiBlock(
    'KeyValueGrid',
    {
      title: '订阅与账单详情',
      columns: 2,
      items: [
        { label: '套餐', value: `${plan.nameZh}（${plan.memberLimit} 个成员席）` },
        { label: '订阅状态', value: subscription ? (PLAN_STATUS_ZH[subscription.status] ?? subscription.status) : '未订阅' },
        { label: '周期开始', value: formatZhDate(subscription?.currentPeriodStart) ?? '未开始' },
        { label: '周期结束', value: formatZhDate(subscription?.currentPeriodEnd) ?? '未结束' },
        {
          label: '待处理订单',
          value: formatNumber(orders.filter((order) => order.status !== 'PAID' && order.status !== 'CANCELLED').length),
        },
        { label: '最近订单金额', value: orders[0]?.amountCnyFen != null ? `¥${formatNumber(orders[0].amountCnyFen / 100)}` : '暂无订单' },
      ],
    },
    '展示账单与配额详情',
  );
  return [uiBlock('MetricRow', { metrics }, '展示套餐与用量核心指标'), grid];
}

export function workspaceOverviewBlocks(input: {
  customers: number;
  conversations: number;
  openFollowUps: number;
  overdueFollowUps: number;
  opportunities: number;
  activeOpportunities: number;
  hasProfile: boolean;
  hasMarketAnalysis: boolean;
  companyName?: string;
}): UiBlock[] {
  const metrics = [
    { label: '工作台客户', value: input.customers },
    {
      label: '开放跟进',
      value: input.openFollowUps,
      ...(input.overdueFollowUps > 0 ? { trend: 'up' as const, hint: `${input.overdueFollowUps} 项已逾期` } : {}),
    },
    { label: '商机', value: input.opportunities, hint: `${input.activeOpportunities} 个活跃` },
    { label: '企业画像', value: input.hasProfile ? '已生成' : '未生成' },
    { label: '市场分析', value: input.hasMarketAnalysis ? '已生成' : '未生成' },
  ];
  const advice = !input.hasProfile
    ? '建议先生成企业画像，为市场研究和获客提供事实基础。'
    : !input.hasMarketAnalysis
      ? '建议启动全球市场研究，明确优先国家与目标买家。'
      : input.openFollowUps > 0
        ? '建议优先处理已到期或即将到期的客户跟进。'
        : input.customers === 0
          ? '建议执行精准获客并导入第一批潜在客户。'
          : '建议优先处理客户回复与活跃商机的下一步动作。';
  return [
    uiBlock('MetricRow', { metrics }, '展示工作台核心指标'),
    uiBlock(
      'MarkdownText',
      {
        content: `**${input.companyName ?? '当前企业'}工作台摘要**：现有客户 ${input.customers} 家、统一会话 ${input.conversations} 个、开放跟进 ${input.openFollowUps} 项、商机 ${input.opportunities} 个。${advice}`,
      },
      '提供工作台简短中文摘要',
    ),
  ];
}
