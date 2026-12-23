/**
 * 邮件中心（Mail Center）前端 API 封装与双语邮件正文解析工具。
 */
import type { OutreachFocus, OutreachSequenceRecord } from '@firefly/shared';
import { apiRequest } from './client';
import type { InboxMessage } from './inbox';

export type MailCenterMailboxStatus = {
  simulation?: boolean;
  senders?: { address: string; available: boolean; sentToday: number; limit: number }[];
  connected: boolean;
  provider: 'ZOHO' | 'SMTP' | 'NONE';
  senderEmail: string | null;
  replyToEmail: string | null;
  displayName: string | null;
  imapReady: boolean;
  sentToday: number;
  effectiveDailyCap: number;
  configuredDailyCap: number;
  warmupEnabled: boolean;
  warmupDay: number | null;
  circuitOpen: boolean;
  circuitReason: string | null;
  recentSentCount: number;
  recentBounceCount: number;
  lastSyncAt: string | null;
  lastError: string | null;
  autoSyncEnabled: boolean;
};

export type MailCenterSourceAttachment = {
  id: string;
  title: string;
  kind: string;
  mimeType: string | null;
};

export type MailCenterQuoteAttachment = {
  id: string;
  customerId: string | null;
  revision: number;
  term: string;
  currency: string;
  computedTotal: string;
  validUntil: string | null;
  simulation: boolean;
  createdAt: string;
  documents: Array<{
    id: string;
    type: string;
    documentNumber: string;
    createdAt: string;
  }>;
};

export type MailCenterEmailChannel = {
  id: string;
  customerId: string;
  address: string;
  displayName: string;
  verificationStatus: string;
};

export type MailCenterStatus = {
  mailbox: MailCenterMailboxStatus;
  unmatchedSenders: Array<{ address: string; count: number }>;
  pendingApprovalsCount: number;
  attachableSources: MailCenterSourceAttachment[];
  quotes: MailCenterQuoteAttachment[];
  sequences: OutreachSequenceRecord[];
  emailChannels: MailCenterEmailChannel[];
  openDraftCountByCustomer: Record<string, number>;
  canWrite: boolean;
  canManage: boolean;
};

export type MailCenterSyncResult = {
  imported: number;
  translated: number;
  unmatched: number;
  failed: number;
  syncedAt: string;
  incomplete?: boolean;
};

export type MailTranslateResult = {
  translatedCount: number;
  items: Array<{ id: string; chineseText: string }>;
};

export type AiComposeMode = 'zh_to_foreign' | 'reply_thread' | 'new_outreach' | 'rewrite' | 'translate_to_zh';
export type AiRewriteStyle = 'formal' | 'concise' | 'follow_up' | 'sample_offer' | 'quotation_push';

export type AiComposeResult = {
  subject: string;
  localizedText: string;
  chineseText: string;
  targetLanguage: string;
  rationale: string[];
  warnings: string[];
  aiPowered: boolean;
};

export type MailSendInput = {
  simulateOnly?: boolean;
  customerId: string;
  channelId?: string;
  toEmail?: string;
  subject: string;
  localizedText: string;
  chineseText?: string;
  targetLanguage?: string;
  attachmentSourceIds?: string[];
  quoteAttachment?: {
    quoteVersionId: string;
    documentType?: 'QUOTATION' | 'PI';
  };
  expectedFrom?: string;
  draftId?: string;
  draftKind?: 'reply' | 'outreach';
  saveDraftOnly?: boolean;
};

export type MailSendResult = {
  simulated?: boolean;
  sent: boolean;
  savedAsDraft?: boolean;
  draftKind?: 'reply' | 'outreach';
  transport?: 'SMTP' | 'ZOHO';
  toEmail?: string;
  messageId?: string;
  attachedFiles?: string[];
  warning?: string;
  sentToday?: number;
  effectiveCap?: number;
};

export type ClaimSenderInput = {
  email: string;
  mode: 'EXISTING_CUSTOMER' | 'NEW_CUSTOMER';
  customerId?: string;
  legalName?: string;
  countryCode?: string;
  note?: string;
};

export type ClaimSenderResult = {
  customerId: string;
  legalName: string;
  channelId: string;
  email: string;
  createdCustomer: boolean;
  importedMessages?: number;
  translatedMessages?: number;
};

export const MAIL_LANGUAGES: Array<{ value: string; label: string }> = [
  { value: 'English', label: '英语 (English)' },
  { value: 'Deutsch', label: '德语 (Deutsch)' },
  { value: 'Español', label: '西班牙语 (Español)' },
  { value: 'Português', label: '葡萄牙语 (Português)' },
  { value: 'Français', label: '法语 (Français)' },
  { value: 'العربية', label: '阿拉伯语 (العربية)' },
  { value: '日本語', label: '日语 (日本語)' },
  { value: 'Русский', label: '俄语 (Русский)' },
  { value: 'Italiano', label: '意大利语 (Italiano)' },
  { value: '한국어', label: '韩语 (한국어)' },
  { value: 'Tiếng Việt', label: '越南语 (Tiếng Việt)' },
  { value: 'Bahasa Indonesia', label: '印尼语 (Bahasa Indonesia)' },
];

const COUNTRY_DEFAULT_LANG: Record<string, string> = {
  DE: 'Deutsch',
  AT: 'Deutsch',
  CH: 'Deutsch',
  ES: 'Español',
  MX: 'Español',
  CL: 'Español',
  CO: 'Español',
  PE: 'Español',
  AR: 'Español',
  BR: 'Português',
  PT: 'Português',
  FR: 'Français',
  SA: 'العربية',
  AE: 'English',
  EG: 'العربية',
  JP: '日本語',
  KR: '한국어',
  RU: 'Русский',
  IT: 'Italiano',
  VN: 'Tiếng Việt',
  ID: 'English',
};

export function defaultMailLanguageForCountry(countryCode: string): string {
  return COUNTRY_DEFAULT_LANG[(countryCode || '').toUpperCase()] ?? 'English';
}

/* 服务端语言 token（草稿库/检测器约定为英文名，如 'Vietnamese'）→ 选择器值
 * （母语名，如 'Tiếng Việt'）。两轨并存是历史生态，同步时归一防选择器失配。 */
const SERVER_LANG_TO_SELECT: Record<string, string> = {
  Spanish: 'Español',
  German: 'Deutsch',
  Portuguese: 'Português',
  French: 'Français',
  Arabic: 'العربية',
  Japanese: '日本語',
  Russian: 'Русский',
  Korean: '한국어',
  Italian: 'Italiano',
  Vietnamese: 'Tiếng Việt',
};

export function toSelectLanguage(serverLanguage: string): string {
  return SERVER_LANG_TO_SELECT[serverLanguage] ?? serverLanguage;
}

/* ---------- 双语邮件主题/正文解析 ---------- */

export type ParsedBilingualMail = {
  originalSubject: string | null;
  originalBody: string;
  chineseSubject: string | null;
  chineseBody: string;
  hasDistinctChinese: boolean;
  needsTranslation: boolean;
  isPredominantlyChinese: boolean;
};

function hasChineseChars(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

export function isPredominantlyChineseText(text: string): boolean {
  const cleaned = text.replace(/^(?:subject|主题|re|fwd)\s*[:：][^\n]*\n?/im, '').replace(/[\s\d\p{P}\p{S}]+/gu, '');
  if (!cleaned) return true;
  const cjk = (cleaned.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjk / cleaned.length >= 0.25;
}

export function splitSubjectAndBody(raw: string): { subject: string | null; body: string } {
  const trimmed = (raw || '').trim();
  const match = trimmed.match(/^(?:subject|主题)\s*[:：]\s*([^\r\n]+)(?:\r?\n\r?\n|\r?\n)?([\s\S]*)$/i);
  if (match) {
    return { subject: match[1]!.trim() || null, body: (match[2] ?? '').trim() };
  }
  return { subject: null, body: trimmed };
}

export function parseBilingualMail(message: Pick<InboxMessage, 'originalText' | 'chineseText'>): ParsedBilingualMail {
  const rawOriginal = (message.originalText || '').trim();
  const rawChinese = (message.chineseText || '').trim();
  const orig = splitSubjectAndBody(rawOriginal);
  const zh = splitSubjectAndBody(rawChinese);

  const isZhOriginal = isPredominantlyChineseText(rawOriginal || rawChinese);
  const hasDistinctChinese = Boolean(rawChinese && rawChinese !== rawOriginal && (hasChineseChars(rawChinese) || isZhOriginal));
  const needsTranslation = Boolean(
    rawOriginal && !isZhOriginal && (!rawChinese || rawChinese === rawOriginal || !hasChineseChars(rawChinese)),
  );

  return {
    originalSubject: orig.subject,
    originalBody: orig.body || rawOriginal,
    chineseSubject: zh.subject,
    chineseBody: zh.body || rawChinese,
    hasDistinctChinese,
    needsTranslation,
    isPredominantlyChinese: isZhOriginal,
  };
}

export function mailPreviewSnippet(message: Pick<InboxMessage, 'originalText' | 'chineseText'>): {
  subject: string | null;
  snippet: string;
  needsTranslation: boolean;
} {
  const parsed = parseBilingualMail(message);
  const subject = parsed.chineseSubject || parsed.originalSubject;
  const body = parsed.hasDistinctChinese ? parsed.chineseBody : parsed.originalBody;
  return {
    subject,
    snippet: body.replace(/\s+/g, ' ').trim(),
    needsTranslation: parsed.needsTranslation,
  };
}

/* ---------- REST API 调用 ---------- */

export function getMailCenterStatus(companyId: string): Promise<MailCenterStatus> {
  return apiRequest<MailCenterStatus>(`/companies/${encodeURIComponent(companyId)}/mail-center/status`);
}

export function syncMailCenter(companyId: string): Promise<MailCenterSyncResult> {
  return apiRequest<MailCenterSyncResult>(`/companies/${encodeURIComponent(companyId)}/mail-center/sync`, {
    method: 'POST',
    body: {},
  });
}

export function translateCustomerMessages(
  customerId: string,
  options: { messageId?: string; force?: boolean } = {},
): Promise<MailTranslateResult> {
  return apiRequest<MailTranslateResult>(`/customers/${encodeURIComponent(customerId)}/messages/translate`, {
    method: 'POST',
    body: options,
  });
}

export function aiComposeMail(
  companyId: string,
  input: {
    customerId: string;
    mode: AiComposeMode;
    focus?: OutreachFocus[];
    chineseIntent?: string;
    currentSubject?: string;
    currentBody?: string;
    rewriteStyle?: AiRewriteStyle;
    targetLanguage?: string;
    productName?: string;
  },
): Promise<AiComposeResult> {
  return apiRequest<AiComposeResult>(`/companies/${encodeURIComponent(companyId)}/mail-center/ai-compose`, {
    method: 'POST',
    body: input,
  });
}

export function sendMailCenterEmail(companyId: string, input: MailSendInput): Promise<MailSendResult> {
  return apiRequest<MailSendResult>(`/companies/${encodeURIComponent(companyId)}/mail-center/send`, {
    method: 'POST',
    body: input,
  });
}

export function toggleCustomerSequence(
  companyId: string,
  customerId: string,
  action: 'PAUSE' | 'RESUME',
  sequenceKey?: string,
): Promise<{ sequence: OutreachSequenceRecord }> {
  return apiRequest<{ sequence: OutreachSequenceRecord }>(
    `/companies/${encodeURIComponent(companyId)}/mail-center/sequences/${encodeURIComponent(customerId)}/toggle`,
    {
      method: 'POST',
      body: { action, sequenceKey },
    },
  );
}

export function claimUnmatchedSender(companyId: string, input: ClaimSenderInput): Promise<ClaimSenderResult> {
  return apiRequest<ClaimSenderResult>(`/companies/${encodeURIComponent(companyId)}/mail-center/claim-sender`, {
    method: 'POST',
    body: input,
  });
}

export function reconcileConversationState(
  customerId: string,
  state: 'WAITING_CUSTOMER' | 'NEEDS_REPLY' | 'NURTURING',
): Promise<{ conversation: { id: string; state: string } }> {
  return apiRequest<{ conversation: { id: string; state: string } }>(
    `/customers/${encodeURIComponent(customerId)}/conversation/reconcile`,
    {
      method: 'POST',
      body: { state },
    },
  );
}
