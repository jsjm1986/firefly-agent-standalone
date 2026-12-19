/**
 * 统一会话（/inbox）数据层。
 *
 * 读取契约：
 * - POST /workspace/open：客户/会话/跟进/成员聚合快照（唯一确定性事实来源）；
 *   会话行若内嵌 messages/lastMessage（服务端后续增强）会被自动归并，不多发探测请求。
 * - 写路径回执：import-messages 的 data.messages 为真实写入副本，是时间线的另一可靠来源。
 *
 * 写路径一律 POST /ui-actions（import-messages / register-channel / memory-add / update-customer，
 * 服务端 deterministic-ui-actions.ts 已实现）；截图解析走 multipart POST
 * /customers/:id/messages/parse-screenshot（202 异步）+ GET /workflow-runs/:runId 轮询。
 * 所有 wire 数据经防御性解析收敛，绝不让形状漂移击穿页面。
 */
import { asArray, asString, asStringOrUndefined, isRecord, pick } from '../utils/parse';
import { apiRequest, apiUpload } from './client';

/* ---------- 规范化类型 ---------- */

export type InboxMessage = {
  id: string;
  customerId: string;
  direction: string; // INBOUND / OUTBOUND
  channelType: string;
  originalText: string;
  chineseText: string;
  occurredAt: string;
  externalReference: string;
  origin: string;
  /** 已读时刻（ISO）；缺省/null=未读。仅 INBOUND 有语义。 */
  readAt?: string | null;
  /** 本地回声：录入提交成功后服务端读取尚未落地时的乐观展示，重新拉取到真实数据后被替换。 */
  pending?: boolean;
};

export type InboxContact = {
  id: string;
  fullName: string;
  jobTitle: string;
  email: string;
};

export type MemoryEntry = {
  id: string;
  kind: string;
  text: string;
  sourceMessageId: string;
  createdAt: string;
  dueAt: string;
  replaces: string;
};

export type InboxCustomer = {
  id: string;
  legalName: string;
  countryCode: string;
  buyerType: string;
  domain?: string;
  isExercise?: boolean;
  status: string;
  ownerUserId: string;
  nextAction: string;
  nextActionAt: string;
  restriction?: { until: string; reason: string };
  tags: string[];
  contacts: InboxContact[];
  memory: MemoryEntry[];
};

export type InboxConversation = {
  messageCount?: number;
  id: string;
  customerId: string;
  state: string; // NEEDS_REPLY / WAITING_CUSTOMER / FOLLOW_UP_DUE / NURTURING
  ownerUserId: string;
  followUpAt: string;
  lastMessageAt: string;
  latestInboundAt: string;
  latestOutboundAt: string;
  /** 询盘意向（AI 派生事实）：null=未评估；GENERAL/LOW 不在列表行出标。 */
  inquiryType?: string | null;
  inquiryHeat?: string | null;
  inquirySummary?: string | null;
  inquiryAssessedAt?: string | null;
};

export type InboxFollowUp = {
  id: string;
  customerId: string;
  status: string;
  priority: string;
  reason: string;
  dueAt: string;
  recommendedAction: string;
};

export type InboxMember = {
  id: string;
  displayName: string;
  email: string;
  role: string;
  status: string;
};

export type InboxData = {
  opportunities?: { id: string; title: string; customerId: string; owner: string; action: string; date: string; status: string }[];
  companyId: string;
  companyName: string;
  customers: InboxCustomer[];
  conversations: InboxConversation[];
  followUps: InboxFollowUp[];
  members: InboxMember[];
  /** 按客户聚合的消息时间线（升序）。服务端读取未落地的客户为空数组。 */
  messagesByCustomer: Record<string, InboxMessage[]>;
  /** 服务端是否提供消息读取能力（任一探测成功即 true）；false 时空态需如实说明。 */
  messageReadAvailable: boolean;
};

/* ---------- 单字段解析 ---------- */

export function parseMessage(raw: unknown, fallbackCustomerId: string): InboxMessage | null {
  if (!isRecord(raw)) return null;
  const originalText = asString(raw.originalText);
  const chineseText = asString(raw.chineseText);
  if (!originalText && !chineseText) return null;
  const occurredAt = asString(raw.occurredAt) || asString(raw.sentAt) || asString(raw.createdAt);
  return {
    id: asString(raw.id) || `wire-${occurredAt}-${originalText.slice(0, 24)}`,
    customerId: asString(raw.customerId) || fallbackCustomerId,
    direction: asString(raw.direction, 'INBOUND'),
    channelType: asString(raw.channelType),
    originalText,
    chineseText,
    occurredAt,
    externalReference: asString(raw.externalReference),
    origin: asString(raw.origin),
    readAt: asString(raw.readAt) || null,
  };
}

/** 打开会话即读：服务端幂等标记该会话全部 INBOUND 来信已读（团队共享游标）。 */
export async function markConversationRead(customerId: string): Promise<{ marked: number }> {
  return apiRequest<{ marked: number }>(`/customers/${encodeURIComponent(customerId)}/messages/mark-read`, {
    method: 'POST',
    body: {},
  });
}

function parseContact(raw: unknown): InboxContact | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    fullName: asString(raw.fullName),
    jobTitle: asString(raw.jobTitle),
    email: asString(raw.email),
  };
}

function parseMemoryEntry(raw: unknown): MemoryEntry | null {
  if (!isRecord(raw)) return null;
  const text = asString(raw.text) || asString(raw.content);
  if (!text) return null;
  return {
    id: asString(raw.id) || asString(raw.key) || `mem-${text.slice(0, 20)}`,
    kind: asString(raw.kind, '待确认'),
    text,
    sourceMessageId: asString(raw.sourceMessageId),
    createdAt: asString(raw.createdAt),
    dueAt: asString(raw.dueAt),
    replaces: asString(raw.replaces),
  };
}

function parseCustomer(raw: unknown): InboxCustomer | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  const profile = pick(raw, 'profile');
  const memoryRaw = asArray(pick(profile, 'communicationMemory'));
  const memory: MemoryEntry[] = [];
  for (const entry of memoryRaw) {
    const parsed = parseMemoryEntry(entry);
    if (parsed) memory.push(parsed);
  }
  const contacts: InboxContact[] = [];
  for (const item of asArray(raw.contacts)) {
    const contact = parseContact(item);
    if (contact) contacts.push(contact);
  }
  const domain = asString(raw.domain);
  const sourceType = asString(pick(profile, 'sourceType'));
  const isExercise =
    sourceType === 'EXERCISE' ||
    domain.toLowerCase().endsWith('.invalid') ||
    contacts.some((c) => c.email.toLowerCase().endsWith('.invalid'));
  return {
    id,
    legalName: asString(raw.legalName, '未命名客户'),
    countryCode: asString(raw.countryCode),
    buyerType: asString(raw.buyerType),
    ...(domain ? { domain } : {}),
    isExercise,
    status: asString(raw.status, 'VERIFYING'),
    ownerUserId: asString(raw.ownerUserId),
    nextAction: asString(raw.nextAction),
    nextActionAt: asString(raw.nextActionAt),
    ...(isRecord(raw.restriction)
      ? { restriction: { until: asString(raw.restriction.until), reason: asString(raw.restriction.reason) } }
      : {}),
    tags: asArray(raw.tags).filter((item): item is string => typeof item === 'string'),
    contacts,
    memory,
  };
}

function parseConversation(raw: unknown): InboxConversation | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  const customerId = asString(raw.customerId);
  if (!id || !customerId) return null;
  return {
    id,
    customerId,
    state: asString(raw.state),
    ownerUserId: asString(raw.ownerUserId),
    followUpAt: asString(raw.followUpAt),
    lastMessageAt: asString(raw.lastMessageAt),
    messageCount: Number(raw.messageCount ?? 0),
    latestInboundAt: asString(raw.latestInboundAt),
    latestOutboundAt: asString(raw.latestOutboundAt),
    inquiryType: asString(raw.inquiryType) || null,
    inquiryHeat: asString(raw.inquiryHeat) || null,
    inquirySummary: asString(raw.inquirySummary) || null,
    inquiryAssessedAt: asString(raw.inquiryAssessedAt) || null,
  };
}

/** 询盘意向中文标签（类型枚举与服务端 inquiry.ts 契约同义）。GENERAL 不出标——一般沟通没有分诊价值。 */
export const INQUIRY_TYPE_LABELS: Record<string, string> = {
  RFQ: '正式询价',
  PRICE_INQUIRY: '问价',
  SAMPLE_REQUEST: '样品请求',
  ORDER_FOLLOWUP: '订单履约',
  TECHNICAL_CONSULT: '技术咨询',
};

function parseFollowUp(raw: unknown): InboxFollowUp | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  const customerId = asString(raw.customerId);
  if (!id || !customerId) return null;
  return {
    id,
    customerId,
    status: asString(raw.status),
    priority: asString(raw.priority),
    reason: asString(raw.reason),
    dueAt: asString(raw.dueAt),
    recommendedAction: asString(raw.recommendedAction),
  };
}

function parseMember(raw: unknown): InboxMember | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    displayName: asString(raw.displayName),
    email: asString(raw.email),
    role: asString(raw.role),
    status: asString(raw.status),
  };
}

/* ---------- 消息归并 ---------- */

function mergeMessages(target: Map<string, InboxMessage>, incoming: InboxMessage[]): boolean {
  let added = false;
  for (const message of incoming) {
    // 去重键优先级：id > externalReference > 时间+原文头。
    const keys = [message.id, message.externalReference, `${message.occurredAt}|${message.originalText.slice(0, 40)}`].filter(Boolean);
    const duplicate = [...target.values()].some((existing) =>
      keys.some(
        (key) =>
          key && [existing.id, existing.externalReference, `${existing.occurredAt}|${existing.originalText.slice(0, 40)}`].includes(key),
      ),
    );
    if (duplicate) continue;
    target.set(message.id, message);
    added = true;
  }
  return added;
}

/** 从任意行对象中提取内嵌消息（row.messages / row.conversation.messages 双形态）。 */
function embeddedMessages(row: unknown, fallbackCustomerId: string): InboxMessage[] {
  const direct = asArray(pick(row, 'messages'));
  const nested = asArray(pick(pick(row, 'conversation'), 'messages'));
  const source = direct.length ? direct : nested;
  const messages: InboxMessage[] = [];
  for (const raw of source) {
    const message = parseMessage(raw, fallbackCustomerId);
    if (message) messages.push(message);
  }
  return messages;
}

/* ---------- 聚合加载 ---------- */

/**
 * 加载统一会话页全部数据。
 * workspace/open 必达；会话 REST 与时间线兜底为增强探测，失败不致命。
 */
export async function loadInboxData(selectedCompanyId?: string): Promise<InboxData> {
  const workspace = await apiRequest('/workspace/open', {
    method: 'POST',
    body: selectedCompanyId ? { companyId: selectedCompanyId } : {},
  });
  const company = pick(workspace, 'company');
  const companyId = asString(pick(company, 'id'));
  if (!companyId) throw new Error('尚未建立企业工作区，请先回到对话，让助手帮你完善企业资料');
  const companyName = asString(pick(company, 'displayName')) || asString(pick(company, 'legalName'));

  const customers: InboxCustomer[] = [];
  for (const raw of asArray(pick(workspace, 'customers'))) {
    const customer = parseCustomer(raw);
    if (customer) customers.push(customer);
  }
  const conversations: InboxConversation[] = [];
  for (const raw of asArray(pick(workspace, 'conversations'))) {
    // workspace 聚合可能以嵌套行（{ conversation, customer, ... }）或平铺会话两种形态出现。
    const flattened = isRecord(pick(raw, 'conversation')) ? pick(raw, 'conversation') : raw;
    const conversation = parseConversation(flattened);
    if (conversation) conversations.push(conversation);
  }
  const followUps: InboxFollowUp[] = [];
  for (const raw of asArray(pick(workspace, 'followUps'))) {
    const followUp = parseFollowUp(isRecord(pick(raw, 'plan')) ? pick(raw, 'plan') : raw);
    if (followUp) followUps.push(followUp);
  }
  const members: InboxMember[] = [];
  for (const raw of asArray(pick(workspace, 'members'))) {
    const member = parseMember(raw);
    if (member) members.push(member);
  }

  /* ----- 消息收集：workspace 内嵌 + 会话 REST 探测，逐客户归并去重 ----- */
  const messageMap = new Map<string, InboxMessage>(); // key: message.id
  let messageReadAvailable = false;

  for (const raw of asArray(pick(workspace, 'conversations'))) {
    const customerId =
      asString(pick(raw, 'customerId')) ||
      asString(pick(pick(raw, 'conversation'), 'customerId')) ||
      asString(pick(pick(raw, 'customer'), 'id'));
    if (!customerId) continue;
    if (mergeMessages(messageMap, embeddedMessages(raw, customerId))) messageReadAvailable = true;
  }

  const messagesByCustomer: Record<string, InboxMessage[]> = {};
  for (const message of messageMap.values()) {
    if (!message.customerId) continue;
    const bucket = messagesByCustomer[message.customerId] ?? [];
    bucket.push(message);
    messagesByCustomer[message.customerId] = bucket;
  }
  for (const bucket of Object.values(messagesByCustomer)) {
    bucket.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  }

  const opportunities = asArray(pick(workspace, 'opportunities'))
    .filter(isRecord)
    .map((o) => ({
      id: asString(o.id),
      customerId: asString(o.customerId),
      title: asString(o.title),
      status: asString(o.status),
      action: asString(o.sellerNextStep),
      date: asString(o.nextStepAt),
      owner: asString(o.ownerUserId),
    }));
  return { companyId, companyName, customers, conversations, followUps, members, opportunities, messagesByCustomer, messageReadAvailable };
}

/* ---------- ui-actions 写路径 ---------- */

/** ui-actions 统一出口；服务端未落地的动作会以标准错误信封（中文）抛回。 */
export async function postUiAction<T = unknown>(action: string, payload: Record<string, unknown>): Promise<T> {
  return apiRequest<T>('/ui-actions', { method: 'POST', body: { action, payload } });
}

export type ImportMessageLine = {
  channelId?: string;
  direction: 'INBOUND' | 'OUTBOUND';
  channelType: string;
  sentAt: string; // ISO
  originalText: string;
  chineseText?: string;
  externalReference?: string;
};

export async function importMessages(customerId: string, messages: ImportMessageLine[]): Promise<unknown> {
  return postUiAction('import-messages', { customerId, messages });
}

export async function registerChannel(input: { customerId: string; type: string; value: string; contactId?: string }): Promise<unknown> {
  // 服务端契约（deterministic-ui-actions.ts）：type ∈ EMAIL/LINKEDIN/FACEBOOK/WHATSAPP/WEBSITE。
  return postUiAction('register-channel', {
    customerId: input.customerId,
    type: input.type,
    value: input.value,
    confirmOwnership: true,
    ...(input.contactId ? { contactId: input.contactId } : {}),
  });
}

export async function addMemory(input: { customerId: string; kind: string; content: string; sourceMessageId?: string }): Promise<unknown> {
  return postUiAction('memory-add', {
    customerId: input.customerId,
    kind: input.kind,
    key: crypto.randomUUID(),
    content: input.content,
    ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
  });
}

export async function updateCustomer(customerId: string, patch: Record<string, unknown>): Promise<unknown> {
  return postUiAction('update-customer', { customerId, patch });
}

/* ---------- 截图解析（multipart） ---------- */

export type ParsedScreenshotMessage = {
  direction: 'INBOUND' | 'OUTBOUND';
  originalText: string;
  chineseText: string;
  visibleTime: string;
};

export type ScreenshotParseResult =
  | { kind: 'preview'; messages: ParsedScreenshotMessage[]; warnings: string[] }
  | { kind: 'async'; runId: string };

function parseScreenshotMessage(raw: unknown): ParsedScreenshotMessage | null {
  if (!isRecord(raw)) return null;
  const originalText = asString(raw.originalText);
  const chineseText = asString(raw.chineseText);
  if (!originalText && !chineseText) return null;
  return {
    direction: asString(raw.direction) === 'OUTBOUND' ? 'OUTBOUND' : 'INBOUND',
    originalText,
    chineseText,
    visibleTime: asString(raw.visibleTime) || asString(raw.sentAt) || asString(raw.occurredAt),
  };
}

/** 从任意容器对象提取解析预览（messages 数组或整文本单条两形态）。 */
function previewFromContainer(container: unknown): ScreenshotParseResult | null {
  if (!isRecord(container)) return null;
  const rawMessages = asArray(pick(container, 'messages'));
  const messages: ParsedScreenshotMessage[] = [];
  for (const raw of rawMessages) {
    const message = parseScreenshotMessage(raw);
    if (message) messages.push(message);
  }
  const warnings = asArray(pick(container, 'warnings')).filter((item): item is string => typeof item === 'string');
  if (messages.length) return { kind: 'preview', messages, warnings };
  // 单条整体解析（整图一个文本块）也转为单行预览。
  const single = parseScreenshotMessage(container);
  if (single && (single.originalText || single.chineseText)) return { kind: 'preview', messages: [single], warnings };
  return null;
}

/**
 * 上传会话截图解析。服务端契约（conversations.ts）：202 异步返回 { runId }；
 * 同步预览形态（{ messages, warnings }）也兼容，两种都在这里收敛。
 */
export async function parseScreenshot(customerId: string, file: File): Promise<ScreenshotParseResult> {
  const form = new FormData();
  form.set('file', file);
  const payload = await apiUpload<unknown>(`/customers/${encodeURIComponent(customerId)}/messages/parse-screenshot`, form);

  for (const container of [payload, pick(payload, 'parsed'), pick(payload, 'data')]) {
    const preview = previewFromContainer(container);
    if (preview) return preview;
  }
  const runId = asStringOrUndefined(pick(payload, 'runId')) ?? asStringOrUndefined(pick(pick(payload, 'data'), 'runId'));
  if (runId) return { kind: 'async', runId };
  // 空响应按异步处理，提示用户稍后查看，避免误解为失败。
  return { kind: 'async', runId: '' };
}

/**
 * 轮询截图解析工作流（GET /workflow-runs/:runId，服务端 deterministic 页面轮询入口）。
 * completed → 提取 output.parsed 预览；failed → 抛出中文错误；超时 → 回退 async 提示。
 */
export async function pollScreenshotRun(
  runId: string,
  options: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
): Promise<ScreenshotParseResult> {
  const timeoutMs = options.timeoutMs ?? 75_000;
  const intervalMs = options.intervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (options.signal?.aborted) throw new DOMException('已取消', 'AbortError');
    let payload: unknown;
    try {
      payload = await apiRequest(`/workflow-runs/${encodeURIComponent(runId)}`, { signal: options.signal });
    } catch (cause) {
      // 运行记录尚未可查（事务未提交）时继续轮询；其它错误同样容忍到超时。
      if (Date.now() >= deadline) throw cause;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      continue;
    }
    const run = pick(payload, 'run');
    const status = asString(pick(run, 'status'));
    if (status === 'completed') {
      const output = pick(run, 'output');
      for (const container of [pick(output, 'parsed'), output]) {
        const preview = previewFromContainer(container);
        if (preview) return preview;
      }
      throw new Error('截图解析完成，但没有识别出可确认的客户消息，请换一张更清晰的截图');
    }
    if (status === 'failed' || status === 'cancelled') {
      const detail = asString(pick(run, 'error'));
      throw new Error(detail || '截图解析失败，请换一张更清晰的截图后重试');
    }
    if (Date.now() >= deadline) return { kind: 'async', runId };
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
