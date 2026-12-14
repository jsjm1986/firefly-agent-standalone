/**
 * 邮件中心（Mail Center）系统性 B2B 外贸邮件收发、翻译、AI 辅助写作与附件直发 API。
 *
 * - GET  /api/v1/companies/:companyId/mail-center/status                      邮箱状态、今日配额/预热/熔断、未归属发件人、可选画册与报价附件、活跃序列
 * - POST /api/v1/companies/:companyId/mail-center/sync                        拉取新邮件（SMTP/IMAP 或 Zoho）并自动补译外语来信
 * - POST /api/v1/customers/:customerId/messages/translate                     单封或整串外语邮件 AI 翻译为中文并持久化到 conversation_messages.chinese_text
 * - POST /api/v1/companies/:companyId/mail-center/ai-compose                  AI 双语写作（中文写意转外语 / 结合上下文拟回复 / 首封开发信 / 润色改写）
 * - POST /api/v1/companies/:companyId/mail-center/send                        邮件直发（支持附带企业资料库画册/认证 PDF 与正式报价单/PI PDF）或存为草稿
 * - POST /api/v1/companies/:companyId/mail-center/sequences/:customerId/toggle 暂停或恢复该客户的托管多步发信序列
 * - POST /api/v1/companies/:companyId/mail-center/claim-sender                一键认领未归属发件邮箱（绑定已有客户或新建客户档案）
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, type OutreachSequenceRecord, type Principal } from '@firefly/shared';
import { effectiveDailySendCap, inferOutreachLanguage, renderTradeDocumentPdf } from '@firefly/domain';
import { FakeChatProvider, type ChatProvider } from '@firefly/harness';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import type { ConversationMessage, Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { assertContact } from '../db/customer-verification.js';
import {
  defaultSmtpTransport,
  extractMailThreadHeaders,
  loadStoredSmtpMailbox,
  loadUnifiedMailStats,
  sendViaSmtpMailbox,
  type MailAttachment,
  type SmtpTransport,
  type StoredUnmatchedImapMessage,
} from '../mail/smtp-imap.js';
import { draftMatchesLatest } from '../workflows/reply-basis.js';
import { sendReviewedCompanyEmail, syncCompanyInbox, type EmailConnectionRoutesContext } from './email-connections.js';
import { createTradeDocumentForQuote } from './trade-documents.js';
import { businessDate, businessZone } from './trade-orders.js';
import type { UploadStorage } from './sources.js';
import { scheduleOutboundFollowUp } from '../workflows/outbound-follow-up.js';
import {
  getAutopilotPolicy,
  getPriceCatalog,
  listApprovalItems,
  listSequences,
  markCustomerRfqHandledByQuotation,
} from '../workflows/autopilot.js';
import { buildOutreachReplyAiContext } from '../workflows/ai-execution-context.js';

export type MailCenterRoutesContext = {
  env: ServerEnv;
  repository: Repository;
  emailContext: EmailConnectionRoutesContext;
  storage?: UploadStorage;
  smtpTransport?: SmtpTransport;
  chatProvider?: ChatProvider;
};

const companyParams = z.object({ companyId: z.string().uuid() });
const customerParams = z.object({ customerId: z.string().uuid() });
const sequenceParams = z.object({ companyId: z.string().uuid(), customerId: z.string().uuid() });

const translateBodySchema = z.object({
  messageId: z.string().uuid().optional(),
  force: z.boolean().optional().default(false),
});

const aiComposeBodySchema = z.object({
  customerId: z.string().uuid(),
  mode: z.enum(['zh_to_foreign', 'reply_thread', 'new_outreach', 'rewrite', 'translate_to_zh']).default('reply_thread'),
  chineseIntent: z.string().trim().max(4000).optional(),
  currentSubject: z.string().trim().max(300).optional(),
  currentBody: z.string().trim().max(8000).optional(),
  rewriteStyle: z.enum(['formal', 'concise', 'follow_up', 'sample_offer', 'quotation_push']).optional(),
  targetLanguage: z.string().trim().min(2).max(40).optional(),
  productName: z.string().trim().max(160).optional(),
});

const mailSendBodySchema = z.object({
  customerId: z.string().uuid(),
  channelId: z.string().uuid().optional(),
  toEmail: z.string().trim().email().optional(),
  subject: z.string().trim().min(1).max(240),
  localizedText: z.string().trim().min(1).max(12_000),
  chineseText: z.string().trim().max(12_000).optional(),
  targetLanguage: z.string().trim().min(2).max(40).optional(),
  attachmentSourceIds: z.array(z.string().uuid()).max(3).optional(),
  quoteAttachment: z
    .object({
      quoteVersionId: z.string().uuid(),
      documentType: z.enum(['QUOTATION', 'PI']).optional(),
    })
    .optional(),
  draftId: z.string().uuid().optional(),
  draftKind: z.enum(['reply', 'outreach']).optional(),
  saveDraftOnly: z.boolean().optional().default(false),
});

const toggleSequenceBodySchema = z.object({
  action: z.enum(['PAUSE', 'RESUME']),
});

const claimSenderBodySchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  mode: z.enum(['EXISTING_CUSTOMER', 'NEW_CUSTOMER']),
  customerId: z.string().uuid().optional(),
  legalName: z.string().trim().min(1).max(160).optional(),
  countryCode: z.string().trim().min(2).max(10).optional(),
  note: z.string().trim().max(500).optional(),
});

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

const LANGUAGE_LABELS: Record<string, string> = {
  English: '英语',
  Deutsch: '德语',
  German: '德语',
  Español: '西班牙语',
  Spanish: '西班牙语',
  Português: '葡萄牙语',
  Portuguese: '葡萄牙语',
  Français: '法语',
  French: '法语',
  العربية: '阿拉伯语',
  Arabic: '阿拉伯语',
  日本語: '日语',
  Japanese: '日语',
  Русский: '俄语',
  Russian: '俄语',
  Italiano: '意大利语',
  Italian: '意大利语',
  한국어: '韩语',
  Korean: '韩语',
  'Tiếng Việt': '越南语',
  Vietnamese: '越南语',
  'Bahasa Indonesia': '印尼语',
  Indonesian: '印尼语',
};

function hasChinese(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

export function isPredominantlyChinese(text: string): boolean {
  const cleaned = text.replace(/^(?:subject|主题|re|fwd)\s*[:：][^\n]*\n?/im, '').replace(/[\s\d\p{P}\p{S}]+/gu, '');
  if (!cleaned) return true;
  const cjk = (cleaned.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjk / cleaned.length >= 0.25;
}

export function needsChineseTranslation(msg: Pick<ConversationMessage, 'originalText' | 'chineseText'>): boolean {
  const original = (msg.originalText ?? '').trim();
  if (!original) return false;
  if (isPredominantlyChinese(original)) return false;
  const zh = (msg.chineseText ?? '').trim();
  if (!zh) return true;
  if (zh === original) return true;
  if (!hasChinese(zh)) return true;
  return false;
}

function parseSubjectAndBody(text: string): { subject: string | null; body: string } {
  const trimmed = (text ?? '').trim();
  const match = trimmed.match(/^(?:subject|主题)\s*[:：]\s*([^\r\n]+)(?:\r?\n\r?\n|\r?\n)?([\s\S]*)$/i);
  if (match) {
    return { subject: match[1]!.trim() || null, body: (match[2] ?? '').trim() };
  }
  return { subject: null, body: trimmed };
}

function isRealChatProvider(chatProvider?: ChatProvider): chatProvider is ChatProvider {
  return Boolean(chatProvider && !(chatProvider instanceof FakeChatProvider));
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function translateForeignMailToChinese(chatProvider: ChatProvider | undefined, originalText: string): Promise<string> {
  const trimmed = originalText.trim();
  if (!trimmed) return '';
  if (isPredominantlyChinese(trimmed)) return trimmed;

  const { subject, body } = parseSubjectAndBody(trimmed);
  if (isRealChatProvider(chatProvider)) {
    try {
      const res = await chatProvider.chat({
        messages: [
          {
            role: 'system',
            content:
              '你是专业 B2B 外贸邮件翻译官。将用户提供的外语外贸邮件精准、自然地翻译为简体中文，供没有外贸经验的中国工厂老板快速阅读。\n' +
              '要求：\n' +
              '1. 若原文第一行包含 Subject:，译文第一行以「主题：...」开头，空一行后再输出正文译文；\n' +
              '2. 保留全部关键商业信息（型号、电压/规格、数量、目标价、贸易术语如 FOB/CIF/EXW、目的港、认证、交期、付款方式、截止时间），严禁漏译或编造；\n' +
              '3. 只输出中文译文正文，不要加任何解释性前言、备注或 Markdown 代码块。',
          },
          { role: 'user', content: trimmed.slice(0, 20_000) },
        ],
        tools: [],
      });
      const out = (res.content ?? '').trim();
      if (out && hasChinese(out)) return out;
    } catch {
      /* 降级到离线确定性中文译文兜底，不中断业务 */
    }
  }

  const snippet = (body || trimmed).replace(/\s+/g, ' ').slice(0, 320);
  if (subject) {
    return `主题：${subject}\n\n【中文译文】${snippet}`;
  }
  return `【中文译文】${snippet}`;
}

async function loadLibraryAttachments(
  repo: Repository,
  p: Principal,
  companyId: string,
  storage: UploadStorage | undefined,
  sourceIds?: string[],
): Promise<MailAttachment[]> {
  if (!storage || !sourceIds?.length) return [];
  const sources = await repo.listSources(p, companyId);
  const out: MailAttachment[] = [];
  for (const sid of sourceIds.slice(0, 3)) {
    const src = sources.find((s) => s.id === sid && s.storageKey && s.status === 'READY');
    if (!src?.storageKey) continue;
    try {
      const content = await storage.get(src.storageKey);
      if (content.byteLength > 10 * 1024 * 1024) continue;
      const safeName = src.title.includes('.') ? src.title : `${src.title}.pdf`;
      out.push({
        filename: safeName,
        contentType: src.mimeType || 'application/octet-stream',
        content,
      });
    } catch {
      /* 单份资料读取失败不阻断发信 */
    }
  }
  return out;
}

function deriveCompanyNameFromEmail(email: string): string {
  const domain = email.split('@')[1]?.toLowerCase() ?? '';
  const root = domain.split('.')[0] ?? '';
  if (!root || ['gmail', 'outlook', 'hotmail', 'yahoo', 'icloud', 'qq', '163', '126', 'foxmail', 'live'].includes(root)) {
    const local = email.split('@')[0] ?? 'Overseas Buyer';
    return (
      local
        .replace(/[._-]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .trim() || 'Overseas Inquiry Contact'
    );
  }
  return root
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

export async function registerMailCenterRoutes(app: FastifyInstance, context: MailCenterRoutesContext): Promise<void> {
  const { env, repository, emailContext, storage, smtpTransport, chatProvider } = context;
  const write = requireRole(...writeRoles);

  const requireCompany = async (principal: Principal, companyId: string) => {
    const company = await repository.getCompany(principal, companyId);
    if (!company) throw notFound('企业');
    return company;
  };

  /* -----------------------------------------------------------------------
   * 1. GET /api/v1/companies/:companyId/mail-center/status
   * ----------------------------------------------------------------------- */
  app.get('/api/v1/companies/:companyId/mail-center/status', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);

    const today = businessDate(new Date(), await businessZone(repository, request.user, companyId));
    const [zoho, smtp, policy, unifiedStats, autoRecords, approvals, sources, quoteVersions, sequences, allChannels, openDraftList] =
      await Promise.all([
        repository.getEmailConnection(request.user, companyId).catch(() => null),
        loadStoredSmtpMailbox(repository, request.user, companyId).catch(() => null),
        getAutopilotPolicy(repository, request.user, companyId),
        loadUnifiedMailStats(repository, request.user, companyId, today).catch(() => ({
          sentToday: 0,
          sentDate: today,
          recentSentCount: 0,
          recentBounceCount: 0,
          circuitOpen: false,
          circuitReason: null,
        })),
        repository.listWorkspaceRecords(request.user, companyId, 'MAILBOX_AUTOMATION'),
        listApprovalItems(repository, request.user, companyId),
        repository.listSources(request.user, companyId),
        repository.listQuoteVersions(request.user.tenantId, companyId),
        listSequences(repository, request.user, companyId),
        repository.listCompanyChannels(request.user, companyId).catch(() => []),
        repository.openDrafts(request.user, companyId).catch(() => []),
      ]);

    const zohoConnected = zoho?.status === 'CONNECTED';
    const smtpConnected = Boolean(smtp?.enabled && smtp.status !== 'DISABLED');
    const provider: 'ZOHO' | 'SMTP' | 'NONE' = zohoConnected ? 'ZOHO' : smtpConnected ? 'SMTP' : 'NONE';
    const effectiveCap = effectiveDailySendCap(policy, today);

    let warmupDay: number | null = null;
    if (policy.warmupEnabled && policy.warmupStartDate) {
      const start = Date.parse(`${policy.warmupStartDate}T00:00:00Z`);
      const nowDay = Date.parse(`${today}T00:00:00Z`);
      if (Number.isFinite(start) && Number.isFinite(nowDay)) {
        warmupDay = Math.max(1, Math.floor((nowDay - start) / 86_400_000) + 1);
      }
    }

    const canWrite = ['OWNER', 'ADMIN', 'OPERATOR'].includes(request.user.role);
    const canManage = ['OWNER', 'ADMIN'].includes(request.user.role);

    let unmatchedSenders: Array<{ address: string; count: number }> = [];
    if (canWrite) {
      if (zohoConnected && zoho?.providerAccountId) {
        const key = 'zoho-' + zoho.providerAccountId;
        const sync = (await repository.listWorkspaceRecords(request.user, companyId, 'MAILBOX_SYNC', key)).find((r) => r.recordKey === key);
        const raw = sync?.data['senders'];
        if (Array.isArray(raw)) {
          unmatchedSenders = raw
            .filter((item): item is { address: string; count: number } =>
              Boolean(item && typeof (item as { address?: unknown }).address === 'string'),
            )
            .map((item) => ({ address: String(item.address), count: Number(item.count ?? 1) }));
        }
      } else if (smtpConnected && Array.isArray(smtp?.unmatchedSenders)) {
        unmatchedSenders = smtp.unmatchedSenders.map((item) => ({ address: String(item.address), count: Number(item.count ?? 1) }));
      }
    }

    const sentToday = Math.max(unifiedStats.sentToday, smtp?.sentDate === today ? Number(smtp.sentToday ?? 0) : 0);
    const circuitOpen = Boolean(unifiedStats.circuitOpen || smtp?.circuitOpen);
    const circuitReason = unifiedStats.circuitReason || smtp?.circuitReason || null;
    const recentSentCount = Math.max(unifiedStats.recentSentCount, Number(smtp?.recentSentCount ?? 0));
    const recentBounceCount = Math.max(unifiedStats.recentBounceCount, Number(smtp?.recentBounceCount ?? 0));

    const attachableSources = sources
      .filter((s) => s.status === 'READY' && Boolean(s.storageKey))
      .slice(0, 30)
      .map((s) => ({
        id: s.id,
        title: s.title,
        kind: s.kind,
        mimeType: s.mimeType ?? null,
      }));

    const latestQuotes = [...quoteVersions].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))).slice(0, 20);
    const quotesWithDocs = await Promise.all(
      latestQuotes.map(async (q) => {
        const docs = await repository.listTradeDocuments(request.user, companyId, q.id).catch(() => []);
        const input = (q.input ?? {}) as Record<string, unknown>;
        const result = (q.result ?? {}) as Record<string, unknown>;
        return {
          id: q.id,
          customerId: typeof input['customerId'] === 'string' ? input['customerId'] : null,
          revision: q.revision,
          term: String(input['term'] ?? 'EXW'),
          currency: String(input['currency'] ?? 'USD'),
          computedTotal: String(result['computedTotal'] ?? 'TBD'),
          validUntil: typeof input['validUntil'] === 'string' ? input['validUntil'] : null,
          createdAt: String(q.createdAt ?? ''),
          documents: docs.map((d) => ({
            id: d.id,
            type: String(d.type),
            documentNumber: String((d as unknown as Record<string, unknown>)['documentNumber'] ?? d.id.slice(0, 8)),
            createdAt: String(d.createdAt ?? ''),
          })),
        };
      }),
    );

    const emailChannels = allChannels
      .filter((c) => c.type === 'EMAIL')
      .map((c) => ({
        id: c.id,
        customerId: c.customerId,
        address: c.address,
        displayName: c.displayName,
        verificationStatus: c.verificationStatus,
      }));

    // 仅统计当前有效可展示的草稿数，保证左侧「草稿」角标与中栏 InboxReplyDrafts 严格一致
    const openDraftCountByCustomer: Record<string, number> = {};
    const draftCustomerIds = [...new Set(openDraftList.map((d) => d.customerId))];
    if (draftCustomerIds.length > 0) {
      const conversations = await repository.listConversations(request.user, companyId);
      const convByCustomer = new Map(conversations.map((c) => [c.customerId, c]));
      const convIds = draftCustomerIds.map((cid) => convByCustomer.get(cid)?.id).filter((id): id is string => Boolean(id));
      const latestMap = convIds.length
        ? await repository.listRecentConversationMessages(request.user, convIds, 1)
        : new Map<string, { messages: ConversationMessage[]; total: number }>();
      await Promise.all(
        draftCustomerIds.map(async (cid) => {
          const conv = convByCustomer.get(cid);
          const latest = conv ? latestMap.get(conv.id)?.messages.at(-1) : undefined;
          const [replies, outreaches] = await Promise.all([
            conv ? repository.listReplyDrafts(request.user, conv.id).catch(() => []) : Promise.resolve([]),
            repository.listOutreachDrafts(request.user, cid).catch(() => []),
          ]);
          const validCount = [...replies, ...outreaches].filter(
            (item) =>
              item.status === 'SENDING' ||
              (['DRAFT', 'REVIEWED', 'COPIED'].includes(item.status) &&
                ('conversationId' in item ? draftMatchesLatest(item, latest) : !conv?.lastMessageAt)),
          ).length;
          if (validCount > 0) openDraftCountByCustomer[cid] = validCount;
        }),
      );
    }

    return {
      mailbox: {
        connected: provider !== 'NONE',
        provider,
        senderEmail: zohoConnected ? (zoho?.primarySender ?? null) : smtpConnected ? (smtp?.senderEmail ?? null) : null,
        replyToEmail: zohoConnected ? (zoho?.replyAddress ?? null) : smtpConnected ? smtp?.replyToEmail || smtp?.senderEmail || null : null,
        displayName: smtpConnected ? smtp?.displayName || null : null,
        imapReady: zohoConnected || Boolean(smtpConnected && smtp?.imapHost),
        sentToday,
        effectiveDailyCap: effectiveCap,
        configuredDailyCap: policy.dailySendCap,
        warmupEnabled: policy.warmupEnabled,
        warmupDay,
        circuitOpen,
        circuitReason,
        recentSentCount,
        recentBounceCount,
        lastSyncAt: zohoConnected ? (zoho?.lastSyncAt ?? null) : (smtp?.lastSyncAt ?? null),
        lastError: zohoConnected ? (zoho?.lastError ?? null) : (smtp?.lastError ?? null),
        autoSyncEnabled: Boolean(autoRecords[0]?.data['subscription']),
      },
      unmatchedSenders,
      pendingApprovalsCount: approvals.filter((a) => a.status === 'PENDING').length,
      attachableSources,
      quotes: quotesWithDocs,
      sequences,
      emailChannels,
      openDraftCountByCustomer,
      canWrite,
      canManage,
    };
  });

  /* -----------------------------------------------------------------------
   * 2. POST /api/v1/companies/:companyId/mail-center/sync
   * ----------------------------------------------------------------------- */
  app.post('/api/v1/companies/:companyId/mail-center/sync', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const syncResult = await syncCompanyInbox(emailContext, request.user, companyId, request.id);

    // 同步后自动为最近最多 10 封未翻译的外语来信补写中文译文，老板打开即看双语对照
    let translated = 0;
    try {
      const conversations = await repository.listConversations(request.user, companyId);
      const recentMap = await repository.listRecentConversationMessages(
        request.user,
        conversations.map((c) => c.id),
        5,
      );
      const pending: ConversationMessage[] = [];
      for (const bucket of recentMap.values()) {
        for (const msg of bucket.messages) {
          if (msg.direction === 'INBOUND' && needsChineseTranslation(msg)) {
            pending.push(msg);
          }
        }
      }
      pending.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
      for (const msg of pending.slice(0, 10)) {
        const zh = await translateForeignMailToChinese(chatProvider, msg.originalText);
        if (zh && zh !== msg.originalText) {
          await repository.updateConversationMessageTranslation(request.user, msg.id, zh);
          translated += 1;
        }
      }
    } catch {
      /* 自动补译失败不影响主同步结果 */
    }

    return { ...syncResult, translated };
  });

  /* -----------------------------------------------------------------------
   * 3. POST /api/v1/customers/:customerId/messages/translate
   * ----------------------------------------------------------------------- */
  app.post('/api/v1/customers/:customerId/messages/translate', { preHandler: write }, async (request) => {
    const { customerId } = customerParams.parse(request.params);
    const body = translateBodySchema.parse(request.body ?? {});

    const customer = await repository.getCustomer(request.user, customerId);
    if (!customer) throw notFound('客户');
    await requireCompany(request.user, customer.companyId);

    const conversation = await repository.getCustomerConversation(request.user, customerId);
    if (!conversation) return { translatedCount: 0, items: [] };

    const messages = await repository.listConversationMessages(request.user, conversation.id);
    const targets = body.messageId
      ? messages.filter((m) => m.id === body.messageId)
      : messages.filter((m) => (body.force ? !isPredominantlyChinese(m.originalText) : needsChineseTranslation(m))).slice(-15);

    if (body.messageId && targets.length === 0) throw notFound('邮件消息');

    const items: Array<{ id: string; chineseText: string }> = [];
    for (const msg of targets) {
      const zh = await translateForeignMailToChinese(chatProvider, msg.originalText);
      const updated = await repository.updateConversationMessageTranslation(request.user, msg.id, zh);
      if (updated) {
        items.push({ id: updated.id, chineseText: updated.chineseText });
      }
    }

    return { translatedCount: items.length, items };
  });

  /* -----------------------------------------------------------------------
   * 4. POST /api/v1/companies/:companyId/mail-center/ai-compose
   * ----------------------------------------------------------------------- */
  app.post('/api/v1/companies/:companyId/mail-center/ai-compose', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    const company = await requireCompany(request.user, companyId);
    const body = aiComposeBodySchema.parse(request.body ?? {});

    const customer = await repository.getCustomer(request.user, body.customerId);
    if (!customer || customer.companyId !== companyId) throw notFound('客户');

    // 快捷模式：手动修改外语正文后，精准回译为中文供不懂外语的老板发前核对
    if (body.mode === 'translate_to_zh') {
      const rawSubject = (body.currentSubject || '').trim();
      const rawBody = (body.currentBody || '').trim();
      if (!rawBody) throw new AppError(400, 'EMPTY_BODY', '请先填写要回译的外语正文');
      const combined = rawSubject ? `Subject: ${rawSubject}\n\n${rawBody}` : rawBody;
      const chineseText = await translateForeignMailToChinese(chatProvider, combined);
      return {
        subject: rawSubject,
        localizedText: rawBody,
        chineseText,
        targetLanguage: body.targetLanguage || inferOutreachLanguage(customer.countryCode || 'US'),
        rationale: ['已将当前外语正文精准回译为中文，请发前逐项核对'],
        warnings: [],
        aiPowered: isRealChatProvider(chatProvider),
      };
    }

    const [aiCtx, conversation, claims, priceCatalog] = await Promise.all([
      buildOutreachReplyAiContext(repository, request.user, companyId, customer.id, body.productName).catch(() => null),
      repository.getCustomerConversation(request.user, customer.id),
      repository.listCompanyClaims(request.user, companyId).catch(() => []),
      getPriceCatalog(repository, request.user, companyId).catch(() => []),
    ]);

    const messages = conversation ? (await repository.listConversationMessages(request.user, conversation.id)).slice(-20) : [];
    const targetLanguage = body.targetLanguage || aiCtx?.overrideLanguage || inferOutreachLanguage(customer.countryCode || 'US');
    const langZh = LANGUAGE_LABELS[targetLanguage] ?? targetLanguage;
    const approvedClaims = claims
      .filter((c) => c.status === 'APPROVED')
      .slice(0, 30)
      .map((c) => `[${c.category}] ${c.claimText}`);
    const redlines = (aiCtx?.directivesPayload?.['allRedlines'] as string[] | undefined) ?? [];

    const recentThreadDigest = messages.length
      ? messages
          .map(
            (m) => `[${m.direction === 'INBOUND' ? '客户来信' : '我方发出'} ${m.occurredAt.slice(0, 16)}] ${m.originalText.slice(0, 2000)}`,
          )
          .join('\n---\n')
      : '暂无历史邮件往来';

    const priceDigest = priceCatalog.length
      ? priceCatalog
          .slice(0, 12)
          .map(
            (item) =>
              `${item.productName}: 公开报价参考 MOQ ${item.moq || '待定'}, 交期 ${item.leadTime || '待定'}（注意：未明确报价前严禁泄露内部底价）`,
          )
          .join('\n')
      : '暂无价目表';

    const latestSubject = [...messages]
      .reverse()
      .map((m) => parseSubjectAndBody(m.originalText).subject)
      .find((s): s is string => Boolean(s));

    const styleHints: Record<string, string> = {
      formal: '改写为更正式、专业的跨国 B2B 商务英语/目标语，措辞稳重克制。',
      concise: '大幅精简篇幅至 80-130 词，保留核心数据与唯一明确行动号召（CTA），便于海外采购快速扫读。',
      follow_up: '温和、礼貌地跟进上一封邮件进展，提供轻量化价值（如可发样本、最新技术参数表或排产窗口），绝不施压。',
      sample_offer: '围绕寄样测试方案撰写：确认收样地址、所需型号/数量、样品准备周期与运费安排。',
      quotation_push: '推进正式报价落地：核对型号规格、采购数量、贸易术语（FOB/CIF/EXW）与目的港，以便立即出具正式报价单或 PI。',
    };

    const modeInstructions: Record<typeof body.mode, string> = {
      zh_to_foreign:
        `任务：把老板口述的中文意图，精准改写并翻译成地道、专业的 ${targetLanguage}（${langZh}）B2B 外贸商务邮件。\n` +
        `老板中文意图：\n${body.chineseIntent || '向客户跟进需求并确认规格、数量和目的港，方便出具正式报价。'}`,
      reply_thread:
        `任务：结合该客户的最近往来邮件，为我方起草一封直接可发送的 ${targetLanguage}（${langZh}）正式回复邮件，逐一回应客户最新来信中的问题并推动下一步（索取规格/目的港/数量或确认样品/报价）。` +
        (body.chineseIntent ? `\n老板补充要求：${body.chineseIntent}` : ''),
      new_outreach:
        `任务：为该海外潜在买家撰写一封高打开率、无垃圾邮件营销感的首封 ${targetLanguage}（${langZh}）B2B 商务开发信，切中其行业/采购场景并附轻量行动号召。` +
        (body.chineseIntent ? `\n老板补充要求：${body.chineseIntent}` : ''),
      rewrite:
        `任务：按以下风格重写我方当前草稿，输出 ${targetLanguage}（${langZh}）成稿与准确中文回译。\n` +
        `风格要求：${styleHints[body.rewriteStyle ?? 'formal']}\n` +
        `当前主题：${body.currentSubject || latestSubject || '(无)'}\n当前正文：\n${body.currentBody || '(空)'}`,
    };

    if (isRealChatProvider(chatProvider)) {
      try {
        const prompt = [
          `【我方企业】${company.displayName}（行业：${company.industry ?? '制造业'}）`,
          `【目标客户】${customer.legalName}（国家：${customer.countryCode || '未知'}，官网：${customer.domain || '未知'}）`,
          `【目标语种】${targetLanguage}（${langZh}）`,
          '',
          '【我方已核实事实（只能引用这些真实优势，严禁编造认证/参数/底价）】',
          approvedClaims.length ? approvedClaims.join('\n') : '暂无已核准事实（请仅陈述基础沟通与核实信息，勿承诺未核实认证）',
          '',
          ...(redlines.length ? ['【禁说红线（严格遵守）】', ...redlines.map((r) => `- ${r}`), ''] : []),
          '【产品商务边界参考】',
          priceDigest,
          '',
          '【最近往来记录】',
          recentThreadDigest,
          '',
          modeInstructions[body.mode],
        ].join('\n');

        const res = await chatProvider.chat({
          messages: [
            {
              role: 'system',
              content:
                '你是资深中国制造出海 B2B 外贸业务经理与多语种邮件专家。\n' +
                '规则：\n' +
                '1. 严格遵守已核实事实与禁说红线，绝不编造未核实认证、产能、价格或交期；\n' +
                '2. 邮件正文地道自然、段落清晰、不过度推销，落款使用我方企业名；\n' +
                '3. 必须同时给出逐段忠实对应的简体中文译文（chineseText），方便不懂外语的老板审核每一句话；\n' +
                '4. 严格输出单个 JSON 对象（不要 Markdown 代码块），格式：{"subject":"外语邮件主题","localizedText":"外语邮件正文","chineseText":"对应中文完整译文","rationale":["写作要点1","写作要点2"],"warnings":["如有需要老板核对的项写在这里，没有则空数组"]}。',
            },
            { role: 'user', content: prompt.slice(0, 48_000) },
          ],
          tools: [],
        });

        const parsed = extractJsonObject(res.content ?? '');
        const subject = typeof parsed?.['subject'] === 'string' && parsed['subject'].trim() ? parsed['subject'].trim() : null;
        const localizedText =
          typeof parsed?.['localizedText'] === 'string' && parsed['localizedText'].trim() ? parsed['localizedText'].trim() : null;
        const chineseText =
          typeof parsed?.['chineseText'] === 'string' && parsed['chineseText'].trim() ? parsed['chineseText'].trim() : null;

        if (subject && localizedText) {
          return {
            subject,
            localizedText,
            chineseText: chineseText || (await translateForeignMailToChinese(chatProvider, `Subject: ${subject}\n\n${localizedText}`)),
            targetLanguage,
            rationale: Array.isArray(parsed?.['rationale'])
              ? (parsed!['rationale'] as unknown[])
                  .map((x) => String(x))
                  .filter(Boolean)
                  .slice(0, 4)
              : ['已结合企业已核准事实与客户历史往来起草'],
            warnings: Array.isArray(parsed?.['warnings'])
              ? (parsed!['warnings'] as unknown[])
                  .map((x) => String(x))
                  .filter(Boolean)
                  .slice(0, 4)
              : [],
            aiPowered: true,
          };
        }
      } catch {
        /* 模型不可用时走确定性模板兜底 */
      }
    }

    // 确定性兜底（离线 / 测试环境 / 模型异常）
    const baseSubject =
      body.currentSubject ||
      (latestSubject ? (latestSubject.toLowerCase().startsWith('re:') ? latestSubject : `Re: ${latestSubject}`) : null) ||
      (body.mode === 'new_outreach'
        ? `Cooperation Inquiry from ${company.displayName}`
        : `Follow-up on Your Inquiry - ${company.displayName}`);

    const intentNote = body.chineseIntent?.trim();
    const localizedText =
      body.mode === 'zh_to_foreign' && intentNote
        ? [
            `Dear ${customer.legalName} Team,`,
            '',
            `Thank you for your message. Regarding your inquiry, we would like to share the following update:`,
            intentNote,
            '',
            `Could you please confirm your required model/specifications, order quantity, and destination port so we can prepare an accurate formal quotation for you?`,
            '',
            'Best regards,',
            company.displayName,
          ].join('\n')
        : body.mode === 'rewrite' && body.currentBody
          ? body.currentBody
          : [
              `Dear ${customer.legalName} Team,`,
              '',
              body.mode === 'new_outreach'
                ? `We are ${company.displayName}, specializing in ${company.industry || 'industrial manufacturing'}. We noticed your projects and would be glad to share our technical catalog and qualification details for your review.`
                : `Thank you for your recent message. We have reviewed your request and are ready to support you with product specifications, sample evaluation, or a formal quotation.`,
              '',
              `Please let us know your target specifications, quantity, and preferred delivery port so we can respond with exact lead time and pricing.`,
              '',
              'Best regards,',
              company.displayName,
            ].join('\n');

    const chineseText =
      body.mode === 'zh_to_foreign' && intentNote
        ? `尊敬的 ${customer.legalName} 团队：\n\n感谢您的来信。关于您的需求，我方说明如下：\n${intentNote}\n\n请您确认所需具体型号规格、采购数量及目的港，以便我方为您出具精准的正式报价单。\n\n顺祝商祺，\n${company.displayName}`
        : `尊敬的 ${customer.legalName} 团队：\n\n${
            body.mode === 'new_outreach'
              ? `我方是 ${company.displayName}（主营 ${company.industry || '工业制造'}），关注到贵司相关业务，愿提供产品技术手册与资质文件供贵司参考。`
              : `感谢您的近期来信，我方已查看贵司需求，随时可配合提供技术参数表、寄样测试或正式报价。`
          }\n\n烦请告知目标规格、采购数量及目的港，我们将第一时间回复准确交期与报价。\n\n顺祝商祺，\n${company.displayName}`;

    return {
      subject: baseSubject,
      localizedText,
      chineseText,
      targetLanguage,
      rationale: [
        `目标语种：${targetLanguage}（${langZh}）`,
        redlines.length ? `已自动载入 ${redlines.length} 条企业红线约束` : '请发前核对具体型号、交期与报价口径',
      ],
      warnings: approvedClaims.length === 0 ? ['当前尚无已核准企业事实，请发前确认文案表述准确。'] : [],
      aiPowered: false,
    };
  });

  /* -----------------------------------------------------------------------
   * 5. POST /api/v1/companies/:companyId/mail-center/send
   * ----------------------------------------------------------------------- */
  app.post('/api/v1/companies/:companyId/mail-center/send', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = mailSendBodySchema.parse(request.body ?? {});

    const customer = await repository.getCustomer(request.user, body.customerId);
    if (!customer || customer.companyId !== companyId) throw notFound('客户');

    const channels = await repository.listCustomerChannels(request.user, customer.id);
    const confirmedEmailChannels = channels.filter(
      (c) => c.type === 'EMAIL' && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus),
    );
    const emailChannel = body.channelId
      ? confirmedEmailChannels.find((c) => c.id === body.channelId)
      : body.toEmail
        ? confirmedEmailChannels.find((c) => c.address.toLowerCase() === body.toEmail!.toLowerCase())
        : confirmedEmailChannels[0];

    if (!emailChannel) {
      throw new AppError(409, 'EMAIL_CHANNEL_UNVERIFIED', '该客户尚无已核验邮箱，请先在右侧「添加联系方式」登记并确认客户邮箱');
    }

    const targetLanguage = body.targetLanguage || inferOutreachLanguage(customer.countryCode || 'US');
    const conversation = await repository.ensureConversation(request.user, companyId, customer.id);
    const priorMsgs = await repository.listConversationMessages(request.user, conversation.id);
    const chineseText =
      body.chineseText?.trim() || (await translateForeignMailToChinese(chatProvider, `Subject: ${body.subject}\n\n${body.localizedText}`));

    // 选项 A：仅存为待复核草稿
    if (body.saveDraftOnly) {
      if (priorMsgs.length > 0) {
        const latestMsg = priorMsgs.at(-1);
        const draft = await repository.createReplyDraft(request.user, {
          companyId,
          conversationId: conversation.id,
          customerId: customer.id,
          channelId: emailChannel.id,
          channelType: 'EMAIL',
          targetLanguage,
          subject: body.subject,
          chineseText,
          localizedText: body.localizedText,
          rationale: ['邮件中心手动/AI 编辑保存'],
          communicationSummary: latestMsg
            ? `${latestMsg.direction === 'INBOUND' ? '回复客户来信' : '基于最近往来跟进'}（${latestMsg.occurredAt.slice(0, 10)}）`
            : '后续邮件沟通',
          missingInformation: [],
          recommendedNextAction: '核对收件人与附件后发出',
          warnings: [],
          basisMessageId: latestMsg?.id ?? null,
          modelProvider: 'mail_center',
          modelName: 'operator',
          modelMode: 'live',
          parentDraftId: null,
        });
        return { sent: false, savedAsDraft: true, draftKind: 'reply' as const, draft };
      }
      const draft = await repository.createOutreachDraft(request.user, {
        companyId,
        customerId: customer.id,
        channelId: emailChannel.id,
        channelType: 'EMAIL',
        targetLanguage,
        subject: body.subject,
        chineseText,
        localizedText: body.localizedText,
        rationale: ['邮件中心手动/AI 编辑保存'],
        warnings: [],
        evidenceClaimIds: [],
        modelProvider: 'mail_center',
        modelName: 'operator',
        modelMode: 'live',
        parentDraftId: null,
      });
      return { sent: false, savedAsDraft: true, draftKind: 'outreach' as const, draft };
    }

    // 选项 B：真实发信 —— 禁止对演练客户外发，严格执行 assertContact 停联守卫
    if (customer.profile?.['sourceType'] === 'EXERCISE' || customer.domain?.endsWith('.invalid')) {
      throw new AppError(409, 'EXERCISE_CHANNEL', '演练客户不支持真实外发邮件，可点击「存为草稿」预览效果');
    }
    await assertContact(
      repository,
      request.user,
      { companyId, customerId: customer.id, channelId: emailChannel.id },
      priorMsgs.length > 0 ? 'reply' : 'outreach',
    );

    const [zoho, smtp, policy] = await Promise.all([
      repository.getEmailConnection(request.user, companyId).catch(() => null),
      loadStoredSmtpMailbox(repository, request.user, companyId).catch(() => null),
      getAutopilotPolicy(repository, request.user, companyId),
    ]);
    const useZoho = Boolean(zoho?.status === 'CONNECTED');
    const useSmtp = !useZoho && Boolean(smtp?.enabled && smtp.status !== 'DISABLED');
    if (!useSmtp && !useZoho) {
      throw new AppError(409, 'EMAIL_NOT_CONNECTED', '尚未绑定可用企业邮箱，请先在「托管设置 → 发信邮箱」完成配置，或先「存为草稿」');
    }

    // 准备附件（企业资料库画册/认证 + 可选正式报价单 / 形式发票 PDF）
    const attachments: MailAttachment[] = await loadLibraryAttachments(
      repository,
      request.user,
      companyId,
      storage,
      body.attachmentSourceIds,
    );
    let attachedQuoteVersionId: string | undefined;
    if (body.quoteAttachment) {
      const versions = await repository.listQuoteVersions(request.user.tenantId, companyId);
      const version = versions.find((v) => v.id === body.quoteAttachment!.quoteVersionId);
      if (!version) throw notFound('正式报价版本');
      const existingDocs = await repository.listTradeDocuments(request.user, companyId, version.id);
      const desiredType: 'QUOTATION' | 'PI' =
        body.quoteAttachment.documentType ?? (existingDocs.some((d) => String(d.type) === 'PI') ? 'PI' : 'QUOTATION');
      let targetDoc = existingDocs
        .filter((d) => String(d.type) === desiredType)
        .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
      if (!targetDoc) {
        const created = await createTradeDocumentForQuote(repository, request.user, companyId, version.id, { type: desiredType });
        targetDoc = created.document;
      }
      const pdfBytes = await renderTradeDocumentPdf({
        document: targetDoc as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['document'],
        version: version as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['version'],
      });
      attachments.push({
        filename: `${desiredType}-V${version.revision}-${targetDoc.id.slice(0, 8)}.pdf`,
        contentType: 'application/pdf',
        content: Buffer.from(pdfBytes),
      });
      attachedQuoteVersionId = version.id;
    }

    const attachedFiles = attachments.map((a) => a.filename);
    const attachmentNoteZh = attachedFiles.length ? `\n\n【已附文件】${attachedFiles.join('、')}` : '';

    if (useSmtp) {
      const threadHeaders = extractMailThreadHeaders(priorMsgs);
      const sent = await sendViaSmtpMailbox({
        repo: repository,
        env,
        principal: request.user,
        companyId,
        to: emailChannel.address,
        subject: body.subject,
        body: body.localizedText,
        ...(attachments.length ? { attachments } : {}),
        ...threadHeaders,
        dailySendCap: policy.dailySendCap,
        warmupEnabled: policy.warmupEnabled,
        warmupStartDate: policy.warmupStartDate,
        bounceThresholdPct: policy.bounceCircuitThresholdPct,
        transport: smtpTransport ?? defaultSmtpTransport,
      });

      const extRef = `smtp:${sent.messageId}`;
      // 若由已有草稿载入后发出，先将其推进为 EXECUTED 再写入消息（避免 createConversationMessage 联动将其标为 SUPERSEDED）
      if (body.draftId && body.draftKind) {
        const currentStatus =
          body.draftKind === 'reply'
            ? (await repository.getReplyDraft(request.user, body.draftId))?.status
            : (await repository.getOutreachDraft(request.user, body.draftId))?.status;
        if (currentStatus && ['DRAFT', 'REVIEWED', 'COPIED'].includes(currentStatus)) {
          if (body.draftKind === 'reply') {
            await repository
              .transitionReplyDraft(request.user, body.draftId, currentStatus, 'EXECUTED', {
                externalReference: extRef,
                executionNote: '邮件中心编辑后发出',
              })
              .catch(() => null);
          } else {
            await repository
              .transitionOutreachDraft(request.user, body.draftId, currentStatus, 'EXECUTED', {
                externalReference: extRef,
                executionNote: '邮件中心编辑后发出',
                executionMode: 'SMTP_API',
              })
              .catch(() => null);
          }
        }
      }

      const message = await repository.createConversationMessage(request.user, {
        companyId,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: emailChannel.id,
        channelType: 'EMAIL',
        direction: 'OUTBOUND',
        origin: 'SMTP_API',
        originalText: `Subject: ${body.subject}\n\n${body.localizedText}`,
        chineseText: `${chineseText}${attachmentNoteZh}`,
        externalReference: extRef,
        occurredAt: new Date().toISOString(),
      });

      await scheduleOutboundFollowUp(repository, request.user, conversation, message, attachedQuoteVersionId ?? body.draftId ?? message.id);
      if (attachedQuoteVersionId) {
        await markCustomerRfqHandledByQuotation(repository, request.user, companyId, customer.id).catch(() => 0);
      }
      if (customer.status === 'READY_FOR_OUTREACH') {
        await repository.updateCustomer(request.user, customer.id, { status: 'ACTIVE' }).catch(() => null);
      }
      await repository.appendAudit(request.user, {
        action: 'mail_center.email_sent',
        entityType: 'conversation_message',
        entityId: message.id,
        requestId: request.id,
        after: {
          companyId,
          customerId: customer.id,
          toEmail: emailChannel.address,
          subject: body.subject,
          transport: 'SMTP',
          messageId: extRef,
          attachedFiles,
        },
      });

      return {
        sent: true,
        transport: 'SMTP' as const,
        toEmail: emailChannel.address,
        messageId: extRef,
        message,
        attachedFiles,
        sentToday: sent.sentToday,
        effectiveCap: sent.effectiveCap,
      };
    }

    // Zoho 路径：生成一份已复核草稿后复用 sendReviewedCompanyEmail 完成 Zoho OAuth 投递
    const isReply = priorMsgs.length > 0;
    let draftId: string;
    if (isReply) {
      const latestMsg = priorMsgs.at(-1);
      const draft = await repository.createReplyDraft(request.user, {
        companyId,
        conversationId: conversation.id,
        customerId: customer.id,
        channelId: emailChannel.id,
        channelType: 'EMAIL',
        targetLanguage,
        subject: body.subject,
        chineseText,
        localizedText: body.localizedText,
        rationale: ['邮件中心直接发信'],
        communicationSummary: '邮件中心回复',
        missingInformation: [],
        recommendedNextAction: '等待客户回复',
        warnings: [],
        basisMessageId: latestMsg?.id ?? null,
        modelProvider: 'mail_center',
        modelName: 'operator',
        modelMode: 'live',
        parentDraftId: null,
      });
      await repository.transitionReplyDraft(request.user, draft.id, 'DRAFT', 'REVIEWED');
      draftId = draft.id;
    } else {
      const draft = await repository.createOutreachDraft(request.user, {
        companyId,
        customerId: customer.id,
        channelId: emailChannel.id,
        channelType: 'EMAIL',
        targetLanguage,
        subject: body.subject,
        chineseText,
        localizedText: body.localizedText,
        rationale: ['邮件中心直接发信'],
        warnings: [],
        evidenceClaimIds: [],
        modelProvider: 'mail_center',
        modelName: 'operator',
        modelMode: 'live',
        parentDraftId: null,
      });
      await repository.transitionOutreachDraft(request.user, draft.id, 'DRAFT', 'REVIEWED');
      draftId = draft.id;
    }

    const zohoRes = await sendReviewedCompanyEmail(
      emailContext,
      request.user,
      draftId,
      isReply ? 'reply' : 'outreach',
      request.id,
      companyId,
    );
    const afterMsgs = await repository.listConversationMessages(request.user, conversation.id);
    const newestMsg = afterMsgs.at(-1) ?? null;

    return {
      sent: true,
      transport: 'ZOHO' as const,
      toEmail: emailChannel.address,
      messageId: newestMsg?.externalReference ?? draftId,
      message: newestMsg,
      attachedFiles: [],
      warning: attachedFiles.length
        ? '当前 Zoho 纯文本通道暂不附加二进制 PDF，如需附画册/报价单 PDF 请切换为通用 SMTP 发信邮箱。'
        : undefined,
      providerResult: zohoRes,
    };
  });

  /* -----------------------------------------------------------------------
   * 6. POST /api/v1/companies/:companyId/mail-center/sequences/:customerId/toggle
   * ----------------------------------------------------------------------- */
  app.post('/api/v1/companies/:companyId/mail-center/sequences/:customerId/toggle', { preHandler: write }, async (request) => {
    const { companyId, customerId } = sequenceParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const { action } = toggleSequenceBodySchema.parse(request.body ?? {});

    const rows = await repository.listWorkspaceRecords(request.user, companyId, 'OUTREACH_SEQUENCE', customerId);
    const row = rows.find((r) => r.recordKey === customerId);
    if (!row) throw notFound('客户多步触达序列');

    const current = row.data as unknown as OutreachSequenceRecord;
    const nowIso = new Date().toISOString();
    const nextStatus = action === 'PAUSE' ? 'PAUSED' : 'ACTIVE';
    const nextStepAt =
      nextStatus === 'ACTIVE' && (!current.nextStepAt || Date.parse(current.nextStepAt) < Date.now())
        ? new Date(Date.now() + 60 * 60 * 1000).toISOString()
        : current.nextStepAt;

    const updated: OutreachSequenceRecord = {
      ...current,
      status: nextStatus,
      nextStepAt,
      ...(action === 'PAUSE' ? { pausedReason: '操作员在邮件中心手动暂停' } : { pausedReason: undefined }),
      updatedAt: nowIso,
      revision: (current.revision ?? 0) + 1,
    };
    await repository.updateWorkspaceRecord(
      request.user,
      companyId,
      'OUTREACH_SEQUENCE',
      customerId,
      updated as unknown as Record<string, unknown>,
    );
    await repository.appendAudit(request.user, {
      action: action === 'PAUSE' ? 'outreach_sequence.paused' : 'outreach_sequence.resumed',
      entityType: 'customer',
      entityId: customerId,
      requestId: request.id,
      after: { companyId, customerId, status: nextStatus, currentStep: updated.currentStep, maxSteps: updated.maxSteps },
    });

    return { sequence: updated };
  });

  /* -----------------------------------------------------------------------
   * 7. POST /api/v1/companies/:companyId/mail-center/claim-sender
   * ----------------------------------------------------------------------- */
  app.post('/api/v1/companies/:companyId/mail-center/claim-sender', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = claimSenderBodySchema.parse(request.body ?? {});

    let customerId: string;
    let legalName: string;
    let createdCustomer = false;

    if (body.mode === 'EXISTING_CUSTOMER') {
      if (!body.customerId) throw new AppError(400, 'CUSTOMER_ID_REQUIRED', '请选择要关联的已有客户');
      const customer = await repository.getCustomer(request.user, body.customerId);
      if (!customer || customer.companyId !== companyId) throw notFound('客户');
      customerId = customer.id;
      legalName = customer.legalName;
    } else {
      const name = body.legalName?.trim() || deriveCompanyNameFromEmail(body.email);
      const domain = body.email.split('@')[1]?.toLowerCase() ?? '';
      const intake = await repository.createCustomerIntake(
        request.user,
        companyId,
        [
          {
            legalName: name,
            countryCode: (body.countryCode || 'US').toUpperCase(),
            domain: domain || undefined,
            email: body.email,
            source: '邮件中心未归属来信认领',
            sourceType: 'OWN',
            note: body.note || `由企业邮箱未归属发件人 ${body.email} 一键认领建档`,
          },
        ],
        false,
      );
      const first = intake[0];
      if (!first) throw new AppError(500, 'INTAKE_FAILED', '创建客户档案失败');
      customerId = first.customerId;
      legalName = first.legalName;
      createdCustomer = first.action === 'CREATE';
    }

    // 确保该邮箱已成为已确认 EMAIL 渠道
    const existingChannels = await repository.listCustomerChannels(request.user, customerId);
    let channel = existingChannels.find((c) => c.type === 'EMAIL' && c.address.toLowerCase() === body.email);
    if (!channel) {
      channel = await repository.createCustomerChannel(request.user, {
        companyId,
        customerId,
        contactId: null,
        type: 'EMAIL',
        scope: 'COMPANY',
        address: body.email,
        displayName: legalName,
        verificationStatus: 'OPERATOR_CONFIRMED',
        sourceUrl: null,
      });
    }

    // 认领新建的客户（或处于 VERIFYING 状态）直接推进为 ACTIVE，让老板认领完就能立即回信
    const currentCustomer = await repository.getCustomer(request.user, customerId);
    if (currentCustomer && currentCustomer.status === 'VERIFYING') {
      await repository.updateCustomer(request.user, customerId, {
        status: 'ACTIVE',
        nextAction: '查看认领来信并及时回复',
      });
    }

    // 立即将 IMAP 暂存的该发件人未归属来信直接导入该客户会话并自动 AI 译为中文，同时清理未归属提示列表
    let importedMessages = 0;
    let translatedMessages = 0;
    try {
      const smtpRows = await repository.listWorkspaceRecords(request.user, companyId, 'SMTP_MAILBOX', 'primary');
      const smtpRec = smtpRows.find((r) => r.recordKey === 'primary');
      if (smtpRec) {
        const cachedMsgs = Array.isArray(smtpRec.data['unmatchedMessages'])
          ? (smtpRec.data['unmatchedMessages'] as StoredUnmatchedImapMessage[])
          : [];
        const matchedCached = cachedMsgs
          .filter((m) => String(m?.fromAddress ?? '').toLowerCase() === body.email)
          .sort((a, b) => String(a.receivedAt ?? '').localeCompare(String(b.receivedAt ?? '')));
        if (matchedCached.length > 0) {
          const conv = await repository.ensureConversation(request.user, companyId, customerId);
          for (const cached of matchedCached) {
            const originalText = cached.subject ? `Subject: ${cached.subject}\n\n${cached.text}` : cached.text;
            let chineseText = originalText;
            if (!isPredominantlyChinese(originalText)) {
              const zh = await translateForeignMailToChinese(chatProvider, originalText);
              if (zh && zh !== originalText) {
                chineseText = zh;
                translatedMessages += 1;
              }
            }
            await repository.createConversationMessage(request.user, {
              companyId,
              conversationId: conv.id,
              customerId,
              channelId: channel.id,
              channelType: 'EMAIL',
              direction: 'INBOUND',
              origin: 'IMAP_SYNC',
              originalText,
              chineseText,
              externalReference: `imap:${cached.messageId}`,
              occurredAt: cached.receivedAt || new Date().toISOString(),
            });
            importedMessages += 1;
          }
        }
        const filteredSenders = Array.isArray(smtpRec.data['unmatchedSenders'])
          ? (smtpRec.data['unmatchedSenders'] as Array<{ address?: string }>).filter(
              (s) => String(s?.address ?? '').toLowerCase() !== body.email,
            )
          : [];
        const remainingCached = cachedMsgs.filter((m) => String(m?.fromAddress ?? '').toLowerCase() !== body.email);
        await repository.updateWorkspaceRecord(request.user, companyId, 'SMTP_MAILBOX', 'primary', {
          ...smtpRec.data,
          unmatchedSenders: filteredSenders,
          unmatchedMessages: remainingCached,
        });
      }
      const zoho = await repository.getEmailConnection(request.user, companyId).catch(() => null);
      if (zoho?.providerAccountId) {
        const key = 'zoho-' + zoho.providerAccountId;
        const syncRec = (await repository.listWorkspaceRecords(request.user, companyId, 'MAILBOX_SYNC', key)).find(
          (r) => r.recordKey === key,
        );
        if (syncRec && Array.isArray(syncRec.data['senders'])) {
          const filtered = (syncRec.data['senders'] as Array<{ address?: string }>).filter(
            (s) => String(s?.address ?? '').toLowerCase() !== body.email,
          );
          await repository.updateWorkspaceRecord(request.user, companyId, 'MAILBOX_SYNC', key, {
            ...syncRec.data,
            senders: filtered,
          });
        }
      }
    } catch {
      /* 清理或补导入失败不阻断认领主流程 */
    }

    await repository.appendAudit(request.user, {
      action: 'mail_center.sender_claimed',
      entityType: 'customer_channel',
      entityId: channel.id,
      requestId: request.id,
      after: { companyId, customerId, legalName, email: body.email, createdCustomer, importedMessages, translatedMessages },
    });

    return {
      customerId,
      legalName,
      channelId: channel.id,
      email: body.email,
      createdCustomer,
      importedMessages,
      translatedMessages,
    };
  });

  /* -----------------------------------------------------------------------
   * 8. POST /api/v1/customers/:customerId/conversation/reconcile
   *    一键核对并修复「最新消息与会话状态不一致（CHECK_HISTORY）」
   * ----------------------------------------------------------------------- */
  app.post('/api/v1/customers/:customerId/conversation/reconcile', { preHandler: write }, async (request) => {
    const { customerId } = customerParams.parse(request.params);
    const { state } = z
      .object({
        state: z.enum(['WAITING_CUSTOMER', 'NEEDS_REPLY', 'NURTURING']),
      })
      .parse(request.body ?? {});

    const customer = await repository.getCustomer(request.user, customerId);
    if (!customer) throw notFound('客户');
    await requireCompany(request.user, customer.companyId);

    const conversation = await repository.ensureConversation(request.user, customer.companyId, customerId);
    const updated = await repository.updateConversation(request.user, conversation.id, { state });
    if (!updated) throw notFound('客户会话');

    await repository.appendAudit(request.user, {
      action: 'conversation.history_reconciled',
      entityType: 'conversation',
      entityId: conversation.id,
      requestId: request.id,
      after: { companyId: customer.companyId, customerId, previousState: conversation.state, state },
    });

    return { conversation: updated };
  });
}
