import { promisesAttachment } from '@firefly/domain';
import { assertOutboundAllowed } from '../mail/outbound-guard.js';
import { assertContact } from '../db/customer-verification.js';
/**
 * 企业邮箱连接（Zoho）确定性 API —— 逐行语义移植旧系统 routes/email-connections.js。
 *
 * 包含：域名配置、MX/SPF/DKIM/DMARC 中文检查、OAuth state（哈希保存、10 分钟过期）、
 * AES-256-GCM 令牌加密、收件箱同步、经人工复核后的邮件发送与审计。
 */
import { loadLibraryAttachments } from '../mail/attachments.js';
import { resolveQuoteAttachment } from '../mail/quote-attachment.js';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import * as nodeDns from 'node:dns/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, autopilotPolicySchema, type Principal } from '@firefly/shared';
import { classifyInboundIntent, effectiveDailySendCap } from '@firefly/domain';
import { assertCurrentClaimBasis } from '../db/profile-facts.js';
import { assertReplyCurrent, draftMatchesLatest } from '../workflows/reply-basis.js';
import { scheduleOutboundFollowUp } from '../workflows/outbound-follow-up.js';
import {
  defaultImapTransport,
  defaultSmtpTransport,
  extractMailThreadHeaders,
  listSmtpSenderPool,
  loadStoredSmtpMailbox,
  loadUnifiedMailStats,
  recordUnifiedMailBounce,
  recordUnifiedMailSend,
  sendViaSmtpMailbox,
  syncImapMailbox,
  type ImapTransport,
  type SmtpTransport,
  type MailAttachment,
} from '../mail/smtp-imap.js';
import { businessDate, businessZone } from './trade-orders.js';
import type { EmailConnection, Repository, UpdateEmailConnectionPatch, UpsertEmailConnectionInput } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { authenticate, requireRole } from '../auth/index.js';
import type { WorkflowRunner } from '../workflows/runner.js';

export type EmailDnsResolver = {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<Array<{ exchange: string; priority: number }>>;
};

/** server.ts 当前 env 尚缺的 Zoho/PublicApp 字段以可选扩展声明；父代理接线时补入 env schema。 */
export type EmailConnectionEnv = ServerEnv & {
  PUBLIC_APP_URL?: string;
  ZOHO_ACCOUNTS_BASE_URL?: string;
  ZOHO_MAIL_BASE_URL?: string;
};

export type EmailConnectionRoutesContext = {
  env: EmailConnectionEnv;
  repository: Repository;
  /** 测试注入 fake DNS；缺省使用 node:dns/promises。 */
  emailDns?: EmailDnsResolver;
  /** 测试注入 fake fetch；缺省使用全局 fetch。 */
  fetchFn?: typeof fetch;
  /** 测试注入通用 SMTP/IMAP 传输层。 */
  smtpTransport?: SmtpTransport;
  imapTransport?: ImapTransport;
  /** 附件存储：草稿挂带的企业资料库文件由此读取。 */
  uploadStorage?: import('./sources.js').UploadStorage;
};

export function scheduleCompanyInbox(runner: WorkflowRunner, principal: Principal, companyId: string, subscription: string, dueAt: string) {
  return runner.startWorkflow(
    'mailbox_triage',
    { companyId, userId: principal.userId, subscription, dueAt },
    {
      tenantId: principal.tenantId,
      idempotencyKey: `mailbox:${subscription}:${dueAt}`,
    },
  );
}

const companyParams = z.object({ companyId: z.string().uuid() });
const draftParams = z.object({ draftId: z.string().uuid() });
export const emailPreviewSchema = z.object({
  from: z.string().email(),
  to: z.string().email(),
  subject: z.string(),
  body: z.string(),
});
const connectionBody = z.object({
  provider: z.literal('ZOHO').default('ZOHO'),
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(?=.{4,253}$)(?!-)(?:[a-z0-9-]+\.)+[a-z]{2,63}$/),
  primarySender: z.string().trim().toLowerCase().email(),
  replyAddress: z.string().trim().toLowerCase().email(),
  dkimSelector: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_-]{1,63}$/)
    .default('zmail'),
});

const tokenFields = new Set(['encryptedAccessToken', 'encryptedRefreshToken', 'oauthStateHash']);
const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

function publicConnection(connection: EmailConnection | null): Record<string, unknown> | null {
  if (!connection) return null;
  return Object.fromEntries(Object.entries(connection).filter(([key]) => !tokenFields.has(key)));
}

export function providerReadiness(env: EmailConnectionEnv): { configured: boolean; provider: 'ZOHO'; missing: string[]; message: string } {
  const missing = (
    [
      ['ZOHO_CLIENT_ID', env.ZOHO_CLIENT_ID],
      ['ZOHO_CLIENT_SECRET', env.ZOHO_CLIENT_SECRET],
      ['ZOHO_REDIRECT_URI', env.ZOHO_REDIRECT_URI],
      ['EMAIL_TOKEN_ENCRYPTION_KEY', env.EMAIL_TOKEN_ENCRYPTION_KEY],
    ] as Array<[string, string | undefined]>
  )
    .filter(([, value]) => !value)
    .map(([name]) => name);
  return {
    configured: missing.length === 0,
    provider: 'ZOHO',
    missing,
    message: missing.length ? '邮箱连接器已部署，等待平台管理员完成 Zoho 授权参数配置。' : 'Zoho 授权连接器已就绪。',
  };
}

function emailDomain(address: string): string {
  return address.split('@')[1]?.toLowerCase() ?? '';
}

function stateHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function encryptionKey(env: EmailConnectionEnv): Buffer {
  if (!env.EMAIL_TOKEN_ENCRYPTION_KEY) throw new AppError(409, 'EMAIL_CONNECTOR_NOT_CONFIGURED', '邮箱授权连接器尚未完成平台配置');
  return createHash('sha256').update(env.EMAIL_TOKEN_ENCRYPTION_KEY).digest();
}

function encrypt(env: EmailConnectionEnv, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(env), iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
}

function decrypt(env: EmailConnectionEnv, value: string): string {
  const [ivText, tagText, encryptedText] = value.split('.');
  if (!ivText || !tagText || !encryptedText) throw new Error('邮箱授权密文损坏');
  const iv = Buffer.from(ivText, 'base64url');
  const tag = Buffer.from(tagText, 'base64url');
  const encrypted = Buffer.from(encryptedText, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(env), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

async function resolveTxtSafely(resolver: EmailDnsResolver, name: string): Promise<string[]> {
  try {
    return (await resolver.resolveTxt(name)).map((parts) => parts.join(''));
  } catch {
    return [];
  }
}

async function resolveMxSafely(resolver: EmailDnsResolver, name: string): Promise<Array<{ exchange: string; priority: number }>> {
  try {
    return await resolver.resolveMx(name);
  } catch {
    return [];
  }
}

type DnsStatus = 'PASS' | 'WARN' | 'FAIL';
type DnsCheckResult = { code: string; label: string; status: DnsStatus; detail: string; value: string | null };

function dnsResult(code: string, label: string, status: DnsStatus, detail: string, value: string | null = null): DnsCheckResult {
  return { code, label, status, detail, value };
}

async function inspectDns(resolver: EmailDnsResolver, connection: EmailConnection): Promise<DnsCheckResult[]> {
  const [mx, rootTxt, dkimTxt, dmarcTxt] = await Promise.all([
    resolveMxSafely(resolver, connection.domain),
    resolveTxtSafely(resolver, connection.domain),
    resolveTxtSafely(resolver, `${connection.dkimSelector}._domainkey.${connection.domain}`),
    resolveTxtSafely(resolver, `_dmarc.${connection.domain}`),
  ]);
  const zohoMx = mx.filter((item) => /(^|\.)mx\d*\.zoho\.(com|eu|in|com\.au|jp|ca)$/i.test(item.exchange.replace(/\.$/, '')));
  const verification = rootTxt.find((item) => item.toLowerCase().startsWith('zoho-verification='));
  const spf = rootTxt.find((item) => item.toLowerCase().startsWith('v=spf1'));
  const dkim = dkimTxt.find((item) => /\bv=dkim1\b/i.test(item) || /\bp=/i.test(item));
  const dmarc = dmarcTxt.find((item) => item.toLowerCase().startsWith('v=dmarc1'));
  return [
    dnsResult(
      'OWNERSHIP',
      '域名归属验证',
      verification ? 'PASS' : 'WARN',
      verification ? '已识别 Zoho 域名验证记录' : '尚未识别 Zoho 验证记录；如已在 Zoho 完成验证，可由管理员复核',
      verification ?? null,
    ),
    dnsResult(
      'MX',
      '收信服务器（MX）',
      zohoMx.length >= 2 ? 'PASS' : 'FAIL',
      zohoMx.length >= 2 ? `已识别 ${zohoMx.length} 条 Zoho 收信服务器记录` : 'Zoho 收信服务器记录不完整',
      zohoMx.map((item) => `${item.priority} ${item.exchange}`).join(', ') || null,
    ),
    dnsResult(
      'SPF',
      '发信身份（SPF）',
      spf?.includes('include:zohomail.com') ? 'PASS' : 'FAIL',
      spf?.includes('include:zohomail.com') ? '允许 Zoho 代表该域名发信' : 'SPF 尚未授权 Zoho 发信',
      spf ?? null,
    ),
    dnsResult(
      'DKIM',
      '邮件签名（DKIM）',
      dkim ? 'PASS' : 'FAIL',
      dkim ? `已识别 ${connection.dkimSelector} 邮件签名` : `未识别 ${connection.dkimSelector}._domainkey 签名记录`,
      dkim ? '已配置（密钥内容已隐藏）' : null,
    ),
    dnsResult(
      'DMARC',
      '反冒用策略（DMARC）',
      dmarc ? 'PASS' : 'FAIL',
      dmarc ? '已配置域名反冒用与报告策略' : '尚未配置 DMARC 策略',
      dmarc ?? null,
    ),
  ];
}

type CallbackOutcome = { ok: true; companyId: string } | { ok: false; message: string };

/**
 * OAuth 回跳地址（开放重定向修复）：
 * - 配置 PUBLIC_APP_URL 时以其为唯一合法 base（生产必须配置）；
 * - 未配置时只发相对路径重定向，绝不采信 Host / x-forwarded-host 等请求头
 *   （攻击者可控，此前可构造任意外部回跳地址）。
 */
function callbackRedirect(env: EmailConnectionEnv, outcome: CallbackOutcome): string {
  const key = outcome.ok ? 'emailConnected' : 'emailError';
  const value = outcome.ok ? '1' : outcome.message;
  const params = new URLSearchParams({ [key]: value });
  if (outcome.ok) params.set('company', outcome.companyId);
  if (!env.PUBLIC_APP_URL) return '/email-settings?' + params;
  const url = new URL('/email-settings', env.PUBLIC_APP_URL);
  url.search = params.toString();
  return url.toString();
}

function zohoAccountsBaseUrl(env: EmailConnectionEnv): string {
  return env.ZOHO_ACCOUNTS_BASE_URL ?? 'https://accounts.zoho.com';
}

function zohoMailBaseUrl(env: EmailConnectionEnv): string {
  return env.ZOHO_MAIL_BASE_URL ?? 'https://mail.zoho.com';
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new Error(message);
  return value;
}

type ZohoTokenPayload = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
  error?: string;
};

async function exchangeAuthorizationCode(env: EmailConnectionEnv, code: string, fetchFn: typeof fetch): Promise<ZohoTokenPayload> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: required(env.ZOHO_CLIENT_ID, 'Zoho 授权参数不完整'),
    client_secret: required(env.ZOHO_CLIENT_SECRET, 'Zoho 授权参数不完整'),
    redirect_uri: required(env.ZOHO_REDIRECT_URI, 'Zoho 授权参数不完整'),
    code,
  });
  const response = await fetchFn(`${zohoAccountsBaseUrl(env)}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  const payload = (await response.json()) as ZohoTokenPayload;
  if (!response.ok || payload.error || !payload.access_token) throw new Error(payload.error ?? 'Zoho authorization code exchange failed');
  return payload;
}

async function refreshAccessToken(env: EmailConnectionEnv, connection: EmailConnection, fetchFn: typeof fetch): Promise<ZohoTokenPayload> {
  if (!connection.encryptedRefreshToken) throw new AppError(409, 'EMAIL_RECONNECT_REQUIRED', '企业邮箱授权已失效，请重新连接');
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: required(env.ZOHO_CLIENT_ID, 'Zoho 授权参数不完整'),
    client_secret: required(env.ZOHO_CLIENT_SECRET, 'Zoho 授权参数不完整'),
    refresh_token: decrypt(env, connection.encryptedRefreshToken),
  });
  const response = await fetchFn(`${zohoAccountsBaseUrl(env)}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  const payload = (await response.json()) as ZohoTokenPayload;
  if (!response.ok || payload.error || !payload.access_token)
    throw new AppError(502, 'EMAIL_PROVIDER_AUTH_FAILED', 'Zoho 邮箱授权刷新失败，请重新连接');
  return payload;
}

function connectionUpsert(connection: EmailConnection, patch: UpdateEmailConnectionPatch = {}): UpsertEmailConnectionInput {
  return {
    companyId: connection.companyId,
    provider: connection.provider,
    domain: connection.domain,
    primarySender: connection.primarySender,
    replyAddress: connection.replyAddress ?? null,
    dkimSelector: connection.dkimSelector,
    status: connection.status,
    dnsChecks: connection.dnsChecks,
    dnsCheckedAt: connection.dnsCheckedAt,
    encryptedAccessToken: connection.encryptedAccessToken,
    encryptedRefreshToken: connection.encryptedRefreshToken,
    tokenExpiresAt: connection.tokenExpiresAt,
    oauthStateHash: connection.oauthStateHash,
    oauthStateExpiresAt: connection.oauthStateExpiresAt,
    providerAccountId: connection.providerAccountId,
    connectedAt: connection.connectedAt,
    lastError: connection.lastError,
    syncCursor: connection.syncCursor,
    lastSyncAt: connection.lastSyncAt,
    lastInboundCount: connection.lastInboundCount ?? null,
    ...patch,
  };
}

async function activeAccessToken(
  context: EmailConnectionRoutesContext,
  principal: Parameters<Repository['upsertEmailConnection']>[0],
  connection: EmailConnection,
): Promise<{ accessToken: string; activeConnection: EmailConnection }> {
  const fetchFn = context.fetchFn ?? fetch;
  let accessToken = connection.encryptedAccessToken ? decrypt(context.env, connection.encryptedAccessToken) : null;
  let activeConnection = connection;
  if (!accessToken || !connection.tokenExpiresAt || new Date(connection.tokenExpiresAt).getTime() < Date.now() + 60_000) {
    const refreshed = await refreshAccessToken(context.env, connection, fetchFn);
    accessToken = required(refreshed.access_token, 'Zoho 授权刷新未返回访问令牌');
    const current = await context.repository.getEmailConnection(principal, connection.companyId);
    if (current?.status !== 'CONNECTED' || current.connectedAt !== connection.connectedAt) {
      throw new AppError(409, 'EMAIL_CONNECTION_CHANGED', '企业邮箱授权已变化，请重试');
    }
    activeConnection = await context.repository.upsertEmailConnection(principal, {
      companyId: connection.companyId,
      encryptedAccessToken: encrypt(context.env, accessToken),
      tokenExpiresAt: new Date(Date.now() + Number(refreshed.expires_in ?? 3600) * 1000).toISOString(),
      lastError: null,
    });
  }
  return { accessToken, activeConnection };
}

function plainText(value: unknown): string {
  return String(value ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .trim();
}

function normalizedAddress(value: unknown): string {
  return (String(value ?? '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? '').toLowerCase();
}

type ZohoAccount = {
  accountId?: unknown;
  primaryEmailAddress?: unknown;
  emailAddress?: unknown;
};

type ZohoMailSummary = {
  messageId?: unknown;
  folderId?: unknown;
  fromAddress?: unknown;
  summary?: unknown;
  subject?: unknown;
  receivedTime?: unknown;
  sentDateInGMT?: unknown;
};

type ZohoSendPayload = {
  data?: {
    messageId?: unknown;
    mailId?: unknown;
    moreInfo?: unknown;
  };
  message?: unknown;
  status?: {
    code?: unknown;
  };
};

export async function syncCompanyInbox(context: EmailConnectionRoutesContext, principal: Principal, companyId: string, requestId?: string) {
  const { repository, fetchFn = fetch } = context;
  if (!(await repository.getCompany(principal, companyId))) throw notFound('企业');
  const connection = await repository.getEmailConnection(principal, companyId);
  if (!connection || connection.status !== 'CONNECTED' || !connection.providerAccountId) {
    // 兼容通用企业邮箱（阿里/腾讯/网易/Gmail/Outlook SMTP+IMAP）统一收信入口
    const smtp = await loadStoredSmtpMailbox(repository, principal, companyId);
    if (smtp?.enabled && smtp.status === 'READY' && smtp.imapHost) {
      const syncedAt = new Date().toISOString();
      const policyRows = await repository.listWorkspaceRecords(principal, companyId, 'AUTOPILOT_POLICY', 'primary');
      const policy = autopilotPolicySchema.parse(policyRows.find((r) => r.recordKey === 'primary')?.data ?? {});
      const res = await syncImapMailbox(repository, context.env, principal, companyId, context.imapTransport ?? defaultImapTransport, {
        autoCaptureColdRfq: policy.autoCaptureColdRfq,
      });
      await repository.appendAudit(principal, {
        action: 'email_connection.inbox_synced',
        entityType: 'company',
        entityId: companyId,
        ...(requestId ? { requestId } : {}),
        after: { companyId, provider: 'SMTP_IMAP', imported: res.imported, unmatched: res.unmatchedSenders.length, syncedAt },
      });
      return { imported: res.imported, unmatched: res.unmatchedSenders.length, failed: 0, syncedAt, incomplete: false, next: 1 };
    }
    throw new AppError(409, 'EMAIL_NOT_CONNECTED', '企业邮箱尚未完成授权连接');
  }
  const { accessToken, activeConnection } = await activeAccessToken(context, principal, connection);
  const searchUrl = new URL(`${zohoMailBaseUrl(context.env)}/api/accounts/${activeConnection.providerAccountId}/messages/search`);
  const mails = new Map<string, ZohoMailSummary>();
  const key = 'zoho-' + activeConnection.providerAccountId;
  const state = (await repository.listWorkspaceRecords(principal, companyId, 'MAILBOX_SYNC', key)).find((r) => r.recordKey === key);
  const backlog = state?.data['pending'];
  if (Array.isArray(backlog))
    for (const item of backlog) {
      const saved = item as ZohoMailSummary;
      mails.set(String(saved.messageId), saved);
    }
  let next = Number(state?.data['next'] ?? 1);
  let paused = false;
  const seen = new Set<string>();
  for (let pageNo = 0; pageNo < 50; pageNo++) {
    searchUrl.search = new URLSearchParams({ searchKey: 'newMails', start: String(next), limit: '50' }).toString();
    try {
      const response = await fetchFn(searchUrl, {
        signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Zoho-oauthtoken ' + accessToken, Accept: 'application/json' },
      });
      const payload = (await response.json()) as { data?: unknown };
      if (!response.ok || !Array.isArray(payload.data)) throw new Error('mail search failed');
      const page = payload.data as ZohoMailSummary[];
      const size = seen.size;
      for (const mail of page) {
        seen.add(String(mail.messageId));
        mails.set(String(mail.messageId), mail);
      }
      if (page.length < 50) {
        next = 1;
        break;
      }
      if (seen.size === size) {
        paused = true;
        break;
      }
      next += page.length;
    } catch {
      if (!pageNo && !mails.size) throw new AppError(502, 'EMAIL_PROVIDER_SYNC_FAILED', 'Zoho 收件箱同步失败，请检查邮箱授权');
      paused = true;
      break;
    }
  }
  const customerChannels = new Map<
    string,
    null | {
      customer: Awaited<ReturnType<Repository['listCustomers']>>[number];
      channel: Awaited<ReturnType<Repository['listCustomerChannels']>>[number];
    }
  >();
  const customers = new Map((await repository.listCustomers(principal, companyId)).map((c) => [c.id, c]));
  for (const channel of await repository.listCompanyChannels(principal, companyId)) {
    const customer = customers.get(channel.customerId);
    if (!customer || channel.type !== 'EMAIL' || !['VERIFIED', 'OPERATOR_CONFIRMED'].includes(channel.verificationStatus)) continue;
    const address = normalizedAddress(channel.address);
    customerChannels.set(address, customerChannels.has(address) ? null : { customer, channel });
  }
  const cache = new Map<string, { id: string }>();
  // 同步只需核对本次邮件的编号，无需逐客户取回完整邮件和正文。
  const known = await repository.existingMessageReferences(
    principal,
    companyId,
    [...mails.keys()].map((id) => 'zoho:' + id),
  );
  const unclaimed = new Map<string, number>();
  const pending: Array<{ messageId: string; folderId: string; fromAddress: string; receivedTime: number }> = [];
  const keep = (mail: ZohoMailSummary) =>
    pending.push({
      messageId: String(mail.messageId),
      folderId: String(mail.folderId),
      fromAddress: normalizedAddress(mail.fromAddress),
      receivedTime: Number(mail.receivedTime ?? mail.sentDateInGMT ?? Date.now()),
    });
  let imported = 0;
  let unmatched = 0;
  const failures: string[] = [];
  const policyRows = await repository.listWorkspaceRecords(principal, companyId, 'AUTOPILOT_POLICY', 'primary');
  const zohoPolicy = autopilotPolicySchema.parse(policyRows.find((r) => r.recordKey === 'primary')?.data ?? {});
  const today = businessDate(new Date(), await businessZone(repository, principal, companyId));
  for (const mail of mails.values()) {
    const externalReference = 'zoho:' + String(mail.messageId);
    if (known.has(externalReference)) continue;
    const fromAddr = normalizedAddress(mail.fromAddress);
    const match = customerChannels.get(fromAddr);
    if (!match) {
      // 识别 Zoho 收件箱中的 mailer-daemon / postmaster 硬退信，触发统一熔断计数而不永久滞留 pending
      const bounceProbe = `${fromAddr}\n${String(mail.subject ?? '')}\n${String(mail.summary ?? '')}`;
      if (/^(?:mailer-daemon|postmaster)@/i.test(fromAddr) || classifyInboundIntent(bounceProbe).intent === 'HARD_BOUNCE') {
        await recordUnifiedMailBounce(
          repository,
          principal,
          companyId,
          zohoPolicy.bounceCircuitThresholdPct,
          today,
          undefined,
          undefined,
          String(mail.subject ?? '硬退信'),
        );
        continue;
      }
      keep(mail);
      unclaimed.set(fromAddr, (unclaimed.get(fromAddr) ?? 0) + 1);
      unmatched += 1;
      continue;
    }
    if (!/^[\w-]+$/.test(String(mail.messageId ?? '')) || !/^[\w-]+$/.test(String(mail.folderId ?? ''))) {
      failures.push(String(mail.messageId));
      continue;
    }
    let conversation = cache.get(match.customer.id);
    if (!conversation) {
      const { id } = await repository.ensureConversation(principal, companyId, match.customer.id);
      conversation = { id };
      cache.set(match.customer.id, conversation);
    }
    try {
      const contentResponse = await fetchFn(
        `${zohoMailBaseUrl(context.env)}/api/accounts/${activeConnection.providerAccountId}/folders/${String(mail.folderId)}/messages/${String(mail.messageId)}/content`,
        {
          signal: AbortSignal.timeout(30_000),
          headers: { Authorization: `Zoho-oauthtoken ${accessToken}`, Accept: 'application/json' },
        },
      );
      const contentPayload = (await contentResponse.json().catch(() => ({}))) as { data?: { content?: unknown } };
      const text = plainText(contentPayload.data?.content ?? mail.summary ?? mail.subject ?? '');
      if (!contentResponse.ok || !text) throw new Error('message content unavailable');
      await repository.createConversationMessage(principal, {
        companyId,
        conversationId: conversation.id,
        customerId: match.customer.id,
        channelId: match.channel.id,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'ZOHO_API_SYNC',
        originalText: text,
        chineseText: text,
        externalReference,
        occurredAt: new Date(Number(mail.receivedTime ?? mail.sentDateInGMT ?? Date.now())).toISOString(),
      });
      const refreshed = await repository.getConversation(principal, conversation.id);
      if (
        match.customer.status !== 'DISQUALIFIED' &&
        refreshed?.state === 'NEEDS_REPLY' &&
        refreshed.lastMessageAt === refreshed.latestInboundAt
      ) {
        await repository.updateCustomer(principal, match.customer.id, {
          ...(match.customer.status === 'READY_FOR_OUTREACH' ? { status: 'ACTIVE' } : {}),
          nextAction: '检查客户最新邮件和回复草稿',
          nextActionAt: null,
        });
      }
      known.add(externalReference);
      imported += 1;
    } catch {
      keep(mail);
      failures.push(String(mail.messageId));
    }
  }
  const syncedAt = new Date().toISOString();
  const incomplete = paused || next !== 1;
  const senders = [...unclaimed].map(([address, count]) => ({ address, count }));
  const cappedPending = [...pending].sort((a, b) => b.receivedTime - a.receivedTime).slice(0, 200);
  const updated = await repository.writeWorkspaceRevision(principal, companyId, 'MAILBOX_SYNC', key, Number(state?.data['revision'] ?? 0), {
    pending: cappedPending,
    next,
    incomplete,
    syncedAt,
    senders,
  });
  if (!updated) throw new AppError(409, 'SYNC_CHANGED', '另一项同步已更新进度，请刷新后继续');
  await repository.upsertEmailConnection(principal, {
    companyId,
    lastSyncAt: syncedAt,
    lastInboundCount: imported,
    lastError: incomplete ? '邮件只读取了一部分，请继续同步' : failures.length ? `${failures.length} 封邮件内容未能读取` : null,
  });
  await repository.appendAudit(principal, {
    action: 'email_connection.inbox_synced',
    entityType: 'email_connection',
    entityId: activeConnection.id,
    ...(requestId ? { requestId } : {}),
    after: { companyId, imported, unmatched, failures: failures.length, syncedAt, incomplete, next },
  });
  return { imported, unmatched, failed: failures.length, syncedAt, incomplete, next };
}

export async function sendReviewedCompanyEmail(
  context: EmailConnectionRoutesContext,
  principal: Principal,
  draftId: string,
  kind: 'outreach' | 'reply',
  requestId?: string,
  companyId?: string,
  expected?: { from: string; to: string; subject: string; body: string },
  attachments: MailAttachment[] = [],
) {
  const { repository, fetchFn = fetch } = context;
  if (!['OWNER', 'ADMIN', 'OPERATOR'].includes(principal.role)) throw new AppError(403, 'FORBIDDEN', '当前成员无权发送企业邮件');
  await assertOutboundAllowed(repository, principal);
  const replyDraft = kind === 'reply' ? await repository.getReplyDraft(principal, draftId) : null;
  const outreachDraft = kind === 'outreach' ? await repository.getOutreachDraft(principal, draftId) : null;
  const draft = replyDraft ?? outreachDraft;
  if (!draft || (companyId && draft.companyId !== companyId)) throw notFound(kind === 'reply' ? '回复草稿' : '触达草稿');
  if (draft.channelType !== 'EMAIL') throw new AppError(409, 'EMAIL_DRAFT_REQUIRED', '只有邮件草稿可以通过企业邮箱发送');
  if (draft.status === 'SENDING') throw new AppError(409, 'ALREADY_DISPATCHING', '正在等待企业邮箱发送回执，请核对已发送邮件');
  if (
    draft.status === 'EXECUTED' &&
    draft.externalReference &&
    (draft.executionNote === '由企业邮箱连接器发送' || draft.executionNote === '由通用企业邮箱发送')
  ) {
    const isSmtpSent = draft.executionNote === '由通用企业邮箱发送';
    const conversation = await repository.getCustomerConversation(principal, draft.customerId);
    if (conversation) {
      const message = await repository.createConversationMessage(principal, {
        companyId: draft.companyId,
        conversationId: conversation.id,
        customerId: draft.customerId,
        channelId: draft.channelId,
        channelType: 'EMAIL',
        direction: 'OUTBOUND',
        origin: isSmtpSent ? 'SMTP_API' : 'ZOHO_API',
        originalText: draft.localizedText,
        chineseText: draft.chineseText,
        externalReference: draft.externalReference,
        occurredAt: draft.executedAt ?? draft.updatedAt,
      });
      await scheduleOutboundFollowUp(repository, principal, conversation, message, draft.id);
    }
    return { draft, sentBySystem: true, provider: isSmtpSent ? 'SMTP' : 'ZOHO' };
  }
  if (draft.status !== 'REVIEWED') throw new AppError(409, 'OUTREACH_REVIEW_REQUIRED', '邮件必须先完成人工复核才能发送');
  await assertCurrentClaimBasis(repository, principal, draft.companyId, draft.evidenceClaimIds ?? [], true);
  // 附件随草稿存续：发送一刻按草稿记录重建——企业资料库源文件经敏感度/完整性校验，
  // 报价单按不可变版本现场渲染 PDF（演练单/过期单在此被 assertQuoteSendable 拦下）。
  if (draft.attachmentSourceIds?.length)
    attachments.push(
      ...(await loadLibraryAttachments(repository, principal, draft.companyId, context.uploadStorage, draft.attachmentSourceIds)),
    );
  if (draft.quoteAttachment) {
    const resolved = await resolveQuoteAttachment(repository, principal, draft.companyId, draft.customerId, draft.quoteAttachment);
    attachments.push(resolved.attachment);
  }
  const connection = await repository.getEmailConnection(principal, draft.companyId);
  const zohoReady = Boolean(connection && connection.status === 'CONNECTED' && connection.providerAccountId);
  if (!attachments.length && promisesAttachment(draft.localizedText))
    throw new AppError(409, 'MISSING_ATTACHMENT', '正文提及附件，请添加附件或修改正文。');
  if (zohoReady && attachments.length)
    throw new AppError(409, 'ATTACHMENTS_UNSUPPORTED', '当前 Zoho 通道不能携带附件，邮件未发出。请改用 SMTP 或移除附件。');
  const smtpMailbox = !zohoReady ? await loadStoredSmtpMailbox(repository, principal, draft.companyId) : null;
  const smtpReady = Boolean(smtpMailbox?.enabled && smtpMailbox.status === 'READY');
  if (!zohoReady && !smtpReady) throw new AppError(409, 'EMAIL_NOT_CONNECTED', '企业邮箱尚未完成授权连接');
  const channel = (await repository.listCustomerChannels(principal, draft.customerId)).find(
    (item) => item.id === draft.channelId && item.type === 'EMAIL',
  );
  if (!channel) throw notFound('客户邮箱渠道');
  const customer = await repository.getCustomer(principal, draft.customerId);
  if (
    customer?.profile?.['sourceType'] === 'EXERCISE' ||
    customer?.domain?.endsWith('.invalid') ||
    /@[^@]*\.invalid$/i.test(channel.address)
  ) {
    throw new AppError(409, 'EXERCISE_CHANNEL', '演练渠道只支持练习与记录');
  }
  if (!['VERIFIED', 'OPERATOR_CONFIRMED'].includes(channel.verificationStatus))
    throw new AppError(409, 'EMAIL_CHANNEL_UNVERIFIED', '请先核实客户邮箱');
  if (!expected) throw new AppError(409, 'EMAIL_PREVIEW_REQUIRED', '请先查看并确认发件人、收件人和完整正文');
  const activeFrom = zohoReady
    ? connection!.primarySender
    : smtpMailbox!.senderEmail === expected.from
      ? smtpMailbox!.senderEmail
      : (await listSmtpSenderPool(repository, principal, draft.companyId)).find(
          (it) => it.senderEmail === expected.from && it.enabled && !it.circuitOpen,
        )?.senderEmail;
  if (
    expected.from !== activeFrom ||
    expected.to !== channel.address ||
    expected.subject !== (draft.subject ?? '') ||
    expected.body !== draft.localizedText
  ) {
    throw new AppError(409, 'EMAIL_PREVIEW_CHANGED', '发件信息与预览不一致，请重新检查草稿');
  }
  const contactCheckKind: 'outreach' | 'reply' | 'quotation' = kind === 'reply' && draft.modelProvider === 'quotation' ? 'quotation' : kind;
  await assertContact(repository, principal, draft, contactCheckKind);
  const sales =
    kind === 'outreach' && customer
      ? await import('../workflows/sales-decision.js')
          .then(async ({ salesContext, decideSales }) => {
            const decision = decideSales(await salesContext(repository, principal, draft.companyId), customer);
            return {
              route: decision.route,
              basis: decision.evidence?.basis ?? [],
              tenders: decision.evidence?.tenders.map((t) => t.noticeId) ?? [],
            };
          })
          .catch(() => undefined)
      : undefined;

  // 通用 SMTP 统一发信分支（支持 /inbox 与对话 send_reviewed_email，共享锁、预热上限与线程头）
  if (!zohoReady && smtpReady && smtpMailbox) {
    const conversation = await repository.ensureConversation(principal, draft.companyId, draft.customerId);
    if (replyDraft && conversation.id !== replyDraft.conversationId) throw notFound('会话');
    if (replyDraft) await assertReplyCurrent(repository, principal, replyDraft);
    if (outreachDraft && conversation.lastMessageAt)
      throw new AppError(409, 'EXISTING_CONVERSATION', '客户已有往来，请从统一会话准备后续回复');
    const transitionSmtp = (from: string, to: string, receipt?: string) => {
      const patch = receipt ? { externalReference: receipt, executionNote: '由通用企业邮箱发送' } : {};
      return kind === 'reply'
        ? repository.transitionReplyDraft(principal, draftId, from, to, patch)
        : repository.transitionOutreachDraft(principal, draftId, from, to, {
            ...patch,
            ...(receipt ? { executionMode: 'SMTP_API' } : {}),
          });
    };
    const reservedSmtp = await repository.atomic(principal, 'delivery:' + draft.customerId, async () => {
      await assertContact(repository, principal, draft, contactCheckKind);
      const pending = await transitionSmtp('REVIEWED', 'SENDING');
      if (pending) {
        await repository.updateWorkspaceRecord(principal, draft.companyId, 'DISPATCH', draftId, {
          from: expected.from,
          to: channel.address,
          startedAt: pending.updatedAt,
          state: 'SENDING',
          ...(sales ? { kind: 'outreach', customerId: draft.customerId, channelId: draft.channelId, sales } : {}),
        });
      }
      return pending;
    });
    if (!reservedSmtp) throw new AppError(409, 'ALREADY_DISPATCHING', '草稿状态已变化，请刷新');

    const policyRows = await repository.listWorkspaceRecords(principal, draft.companyId, 'AUTOPILOT_POLICY', 'primary');
    const policy = autopilotPolicySchema.parse(policyRows.find((r) => r.recordKey === 'primary')?.data ?? {});
    const priorMsgs = await repository.listConversationMessages(principal, conversation.id);
    const threadHeaders = extractMailThreadHeaders(priorMsgs);

    let sendRes: { messageId: string; from: string; sentToday: number; effectiveCap: number };
    try {
      sendRes = await sendViaSmtpMailbox({
        expectedFrom: expected.from,
        repo: repository,
        env: context.env,
        principal,
        companyId: draft.companyId,
        to: channel.address,
        subject: draft.subject ?? '',
        body: draft.localizedText,
        ...(attachments.length ? { attachments } : {}),
        ...threadHeaders,
        dailySendCap: policy.dailySendCap,
        warmupEnabled: policy.warmupEnabled,
        warmupStartDate: policy.warmupStartDate,
        bounceThresholdPct: policy.bounceCircuitThresholdPct,
        transport: context.smtpTransport ?? defaultSmtpTransport,
      });
    } catch (error) {
      if (error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500) {
        await transitionSmtp('SENDING', 'REVIEWED');
      } else {
        await repository.updateWorkspaceRecord(principal, draft.companyId, 'DISPATCH', draftId, {
          state: 'UNCERTAIN',
          from: expected.from,
          to: channel.address,
        });
      }
      throw error;
    }

    const receipt = `smtp:${sendRes.messageId}`;
    return repository.atomic(principal, 'delivery:' + draft.customerId, async () => {
      const executed = await transitionSmtp('SENDING', 'EXECUTED', receipt);
      if (!executed) throw new AppError(409, 'OUTREACH_STATE_CONFLICT', '草稿状态已变化，请刷新');
      const message = await repository.createConversationMessage(principal, {
        companyId: draft.companyId,
        conversationId: conversation.id,
        customerId: draft.customerId,
        channelId: draft.channelId,
        channelType: 'EMAIL',
        direction: 'OUTBOUND',
        origin: 'SMTP_API',
        originalText: draft.subject ? `Subject: ${draft.subject}\n\n${draft.localizedText}` : draft.localizedText,
        chineseText: draft.chineseText,
        externalReference: receipt,
        occurredAt: executed.executedAt ?? executed.updatedAt,
      });
      await repository.appendAudit(principal, {
        action: `${kind}_draft.sent_by_company_email`,
        entityType: `${kind}_draft`,
        entityId: draft.id,
        ...(requestId ? { requestId } : {}),
        after: {
          companyId: draft.companyId,
          customerId: draft.customerId,
          provider: 'SMTP',
          from: sendRes.from,
          providerMessageId: receipt,
          sentBySystem: true,
        },
      });
      await repository.updateWorkspaceRecord(principal, draft.companyId, 'DISPATCH', draftId, {
        state: 'EXECUTED',
        receipt,
        from: sendRes.from,
        to: channel.address,
      });
      await scheduleOutboundFollowUp(repository, principal, conversation, message, draft.id);
      return { draft: executed, sentBySystem: true, provider: 'SMTP', sentToday: sendRes.sentToday, effectiveCap: sendRes.effectiveCap };
    });
  }

  const today = businessDate(new Date(), await businessZone(repository, principal, draft.companyId));
  const [mailStats, zohoPolicyRows] = await Promise.all([
    loadUnifiedMailStats(repository, principal, draft.companyId, today),
    repository.listWorkspaceRecords(principal, draft.companyId, 'AUTOPILOT_POLICY', 'primary'),
  ]);
  if (mailStats.circuitOpen) {
    throw new AppError(409, 'MAIL_CIRCUIT_OPEN', mailStats.circuitReason || '发信健康熔断已触发，请先核查退信并重置熔断后再发信');
  }
  const zohoPolicy = autopilotPolicySchema.parse(zohoPolicyRows.find((r) => r.recordKey === 'primary')?.data ?? {});
  const zohoDailyCap = effectiveDailySendCap(zohoPolicy, today);
  if (mailStats.sentToday >= zohoDailyCap) {
    throw new AppError(
      429,
      'DAILY_SEND_CAP_REACHED',
      `今日发信已达上限（${mailStats.sentToday}/${zohoDailyCap} 封），系统已自动暂缓以保护发件域名信誉`,
    );
  }
  const { accessToken, activeConnection } = await activeAccessToken(context, principal, connection!);
  const transition = (from: string, to: string, receipt?: string) => {
    const patch = receipt ? { externalReference: receipt, executionNote: '由企业邮箱连接器发送' } : {};
    return kind === 'reply'
      ? repository.transitionReplyDraft(principal, draftId, from, to, patch)
      : repository.transitionOutreachDraft(principal, draftId, from, to, { ...patch, ...(receipt ? { executionMode: 'ZOHO_API' } : {}) });
  };
  const conversation = await repository.ensureConversation(principal, draft.companyId, draft.customerId);
  if (replyDraft && conversation.id !== replyDraft.conversationId) throw notFound('会话');
  if (replyDraft) await assertReplyCurrent(repository, principal, replyDraft);
  if (outreachDraft && conversation.lastMessageAt)
    throw new AppError(409, 'EXISTING_CONVERSATION', '客户已有往来，请从统一会话准备后续回复');
  const reserved = await repository.atomic(principal, 'delivery:' + draft.customerId, async () => {
    await assertContact(repository, principal, draft, contactCheckKind);
    const pending = await transition('REVIEWED', 'SENDING');
    if (pending)
      await repository.updateWorkspaceRecord(principal, draft.companyId, 'DISPATCH', draftId, {
        from: activeConnection.primarySender,
        to: channel.address,
        startedAt: pending.updatedAt,
        state: 'SENDING',
        ...(sales ? { kind: 'outreach', customerId: draft.customerId, channelId: draft.channelId, sales } : {}),
      });
    if (pending)
      await repository.appendAudit(principal, { action: 'email.dispatch_reserved', entityType: kind + '_draft', entityId: draftId });
    return pending;
  });
  if (!reserved) throw new AppError(409, 'ALREADY_DISPATCHING', '草稿状态已变化，请刷新');
  try {
    if (replyDraft) await assertReplyCurrent(repository, principal, replyDraft);
    if (outreachDraft && (await repository.getConversation(principal, conversation.id))?.lastMessageAt) {
      throw new AppError(409, 'EXISTING_CONVERSATION', '客户已有往来，请从统一会话准备后续回复');
    }
    await assertCurrentClaimBasis(repository, principal, draft.companyId, draft.evidenceClaimIds ?? [], true);
    await assertContact(repository, principal, draft, contactCheckKind, draft.id);
    const [currentChannels, currentConnection] = await Promise.all([
      repository.listCustomerChannels(principal, draft.customerId),
      repository.getEmailConnection(principal, draft.companyId),
    ]);
    const currentChannel = currentChannels.find(
      (item) => item.id === channel.id && item.companyId === draft.companyId && item.type === 'EMAIL',
    );
    if (
      !currentChannel ||
      currentChannel.address !== channel.address ||
      !['VERIFIED', 'OPERATOR_CONFIRMED'].includes(currentChannel.verificationStatus) ||
      currentConnection?.status !== 'CONNECTED' ||
      currentConnection.primarySender !== activeConnection.primarySender ||
      currentConnection.providerAccountId !== activeConnection.providerAccountId
    ) {
      throw new AppError(409, 'EMAIL_PREVIEW_CHANGED', '发件账号或收件渠道已有变化，请重新检查草稿');
    }
  } catch (error) {
    const outdated = error instanceof AppError && ['REPLY_OUTDATED', 'EXISTING_CONVERSATION'].includes(error.code);
    await transition('SENDING', outdated ? 'SUPERSEDED' : 'REVIEWED');
    throw error;
  }
  const uncertain = async () => {
    await repository.updateWorkspaceRecord(principal, draft.companyId, 'DISPATCH', draftId, { state: 'UNCERTAIN' });
    await repository.appendAudit(principal, { action: 'email.receipt_missing', entityType: kind + '_draft', entityId: draftId });
  };
  const zohoPriorMsgs = replyDraft ? await repository.listConversationMessages(principal, conversation.id) : [];
  const zohoThreadHeaders = replyDraft ? extractMailThreadHeaders(zohoPriorMsgs) : {};
  let response: Response;
  try {
    await assertOutboundAllowed(repository, principal);
    response = await fetchFn(`${zohoMailBaseUrl(context.env)}/api/accounts/${activeConnection.providerAccountId}/messages`, {
      method: 'POST',
      signal: AbortSignal.timeout(45_000),
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        fromAddress: activeConnection.primarySender,
        toAddress: channel.address,
        replyTo: activeConnection.replyAddress,
        subject: draft.subject ?? '',
        content: draft.localizedText,
        mailFormat: 'plaintext',
        ...(zohoThreadHeaders.inReplyTo ? { inReplyTo: zohoThreadHeaders.inReplyTo } : {}),
      }),
    });
  } catch {
    await uncertain();
    throw new AppError(502, 'PROVIDER_RECEIPT_MISSING', '尚未收到企业邮箱回执，请核对已发送邮件');
  }
  const payload = (await response.json().catch(() => ({}))) as ZohoSendPayload;
  const providerCode = Number(payload.status?.code ?? response.status);
  if (!response.ok || providerCode >= 400) {
    if ([400, 401, 403, 404, 422, 429].includes(providerCode)) await transition('SENDING', 'REVIEWED');
    else await uncertain();
    throw new AppError(502, 'EMAIL_PROVIDER_SEND_FAILED', 'Zoho 未能确认发送，请检查邮箱授权及已发送邮件');
  }
  const receipt = String(payload.data?.messageId ?? payload.data?.mailId ?? '');
  if (!receipt) await uncertain();
  if (!receipt) throw new AppError(502, 'PROVIDER_RECEIPT_MISSING', '已提交企业邮箱，尚无回执，请核对已发送邮件');
  return repository.atomic(principal, 'delivery:' + draft.customerId, async () => {
    const executed = await transition('SENDING', 'EXECUTED', receipt);
    if (!executed) throw new AppError(409, 'OUTREACH_STATE_CONFLICT', '草稿状态已变化，请刷新');
    const message = await repository.createConversationMessage(principal, {
      companyId: draft.companyId,
      conversationId: conversation.id,
      customerId: draft.customerId,
      channelId: draft.channelId,
      channelType: 'EMAIL',
      direction: 'OUTBOUND',
      origin: 'ZOHO_API',
      originalText: draft.localizedText,
      chineseText: draft.chineseText,
      externalReference: receipt,
      occurredAt: executed.executedAt ?? executed.updatedAt,
    });
    await repository.appendAudit(principal, {
      action: `${kind}_draft.sent_by_company_email`,
      entityType: `${kind}_draft`,
      entityId: draft.id,
      ...(requestId ? { requestId } : {}),
      after: { companyId: draft.companyId, customerId: draft.customerId, provider: 'ZOHO', providerMessageId: receipt, sentBySystem: true },
    });
    await repository.updateWorkspaceRecord(principal, draft.companyId, 'DISPATCH', draftId, { state: 'EXECUTED', receipt });
    await recordUnifiedMailSend(repository, principal, draft.companyId, today);
    await scheduleOutboundFollowUp(repository, principal, conversation, message, draft.id);
    return { draft: executed, sentBySystem: true, provider: 'ZOHO' };
  });
}

export async function registerEmailConnectionRoutes(
  app: FastifyInstance,
  context: EmailConnectionRoutesContext & { runner: WorkflowRunner; recurring: boolean },
): Promise<void> {
  const repository = context.repository;
  const fetchFn = context.fetchFn ?? fetch;
  const base = '/api/v1/companies/:companyId/email-connection';
  const admin = requireRole('OWNER', 'ADMIN');
  const operator = requireRole('OWNER', 'ADMIN', 'OPERATOR');

  app.get(base, { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const connection = await repository.getEmailConnection(request.user, companyId);
    return { connection: publicConnection(connection), providerReadiness: providerReadiness(context.env) };
  });

  app.put(base, { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    const body = connectionBody.parse(request.body);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    if (emailDomain(body.primarySender) !== body.domain || emailDomain(body.replyAddress) !== body.domain) {
      throw new AppError(400, 'EMAIL_DOMAIN_MISMATCH', '发件邮箱和回复邮箱必须属于当前企业域名');
    }
    const existing = await repository.getEmailConnection(request.user, companyId);
    const identityChanged = Boolean(existing && (existing.domain !== body.domain || existing.primarySender !== body.primarySender));
    const connection = await repository.upsertEmailConnection(request.user, {
      companyId,
      ...body,
      status: identityChanged || !existing ? 'DOMAIN_PENDING' : existing.status,
      ...(identityChanged ? { encryptedAccessToken: null, encryptedRefreshToken: null, providerAccountId: null, connectedAt: null } : {}),
    });
    await repository.appendAudit(request.user, {
      action: 'email_connection.configured',
      entityType: 'email_connection',
      entityId: connection.id,
      requestId: request.id,
      after: { companyId, provider: body.provider, domain: body.domain, primarySender: body.primarySender, status: connection.status },
    });
    return { connection: publicConnection(connection), providerReadiness: providerReadiness(context.env) };
  });

  app.post(`${base}/dns-check`, { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const connection = await repository.getEmailConnection(request.user, companyId);
    if (!connection) throw new AppError(409, 'EMAIL_DOMAIN_REQUIRED', '请先保存企业域名与发件邮箱');
    const checks = await inspectDns(context.emailDns ?? nodeDns, connection);
    const requiredPassed = checks
      .filter((item) => ['MX', 'SPF', 'DKIM', 'DMARC'].includes(item.code))
      .every((item) => item.status === 'PASS');
    const updated = await repository.upsertEmailConnection(
      request.user,
      connectionUpsert(connection, {
        dnsChecks: checks,
        dnsCheckedAt: new Date().toISOString(),
        status: connection.status === 'CONNECTED' ? 'CONNECTED' : requiredPassed ? 'DNS_READY' : 'DOMAIN_PENDING',
      }),
    );
    await repository.appendAudit(request.user, {
      action: 'email_connection.dns_checked',
      entityType: 'email_connection',
      entityId: updated.id,
      requestId: request.id,
      after: { companyId, status: updated.status, checks: checks.map(({ code, status }) => ({ code, status })) },
    });
    return { connection: publicConnection(updated), providerReadiness: providerReadiness(context.env) };
  });

  app.post(`${base}/oauth/start`, { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const readiness = providerReadiness(context.env);
    if (!readiness.configured) throw new AppError(409, 'EMAIL_CONNECTOR_NOT_CONFIGURED', readiness.message);
    const connection = await repository.getEmailConnection(request.user, companyId);
    if (!connection) throw new AppError(409, 'EMAIL_DOMAIN_REQUIRED', '请先保存企业域名与发件邮箱');
    if (connection.status !== 'DNS_READY' && connection.status !== 'CONNECTED')
      throw new AppError(409, 'EMAIL_DNS_NOT_READY', '请先完成域名保护检查，再授权企业邮箱');
    const state = randomBytes(32).toString('base64url');
    await repository.upsertEmailConnection(
      request.user,
      connectionUpsert(connection, {
        status: 'OAUTH_PENDING',
        oauthStateHash: stateHash(state),
        oauthStateExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      }),
    );
    const authorizationUrl = new URL(`${zohoAccountsBaseUrl(context.env)}/oauth/v2/auth`);
    authorizationUrl.search = new URLSearchParams({
      scope: 'ZohoMail.accounts.READ,ZohoMail.messages.ALL',
      client_id: required(context.env.ZOHO_CLIENT_ID, 'Zoho 授权参数不完整'),
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      redirect_uri: required(context.env.ZOHO_REDIRECT_URI, 'Zoho 授权参数不完整'),
      state,
    }).toString();
    return { authorizationUrl: authorizationUrl.toString() };
  });

  app.get('/api/v1/email-connections/zoho/callback', async (request, reply) => {
    const query = z
      .object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional() })
      .parse(request.query);
    try {
      if (query.error || !query.code || !query.state) throw new Error(query.error ?? 'Zoho 未返回完整授权信息');
      const connection = await repository.findEmailConnectionByOAuthStateHash(stateHash(query.state));
      if (!connection || !connection.oauthStateExpiresAt || new Date(connection.oauthStateExpiresAt).getTime() < Date.now())
        throw new Error('授权请求已过期，请回到系统重新连接');
      const token = await exchangeAuthorizationCode(context.env, query.code, fetchFn);
      const accountsResponse = await fetchFn(`${zohoMailBaseUrl(context.env)}/api/accounts`, {
        headers: { Authorization: `Zoho-oauthtoken ${required(token.access_token, 'Zoho 授权未返回访问令牌')}` },
      });
      const accountsPayload = (await accountsResponse.json()) as { data?: unknown };
      const accounts = Array.isArray(accountsPayload.data) ? (accountsPayload.data as ZohoAccount[]) : [];
      const account = accounts.find((item) =>
        [item.primaryEmailAddress, item.emailAddress]
          .filter(Boolean)
          .map((value) => String(value).toLowerCase())
          .includes(connection.primarySender.toLowerCase()),
      );
      if (!accountsResponse.ok || !account?.accountId) throw new Error('授权账号与企业指定发件邮箱不匹配，请使用指定账号重新授权');
      await repository.updateEmailConnectionInternal(connection.id, {
        status: 'CONNECTED',
        providerAccountId: String(account.accountId),
        encryptedAccessToken: encrypt(context.env, required(token.access_token, 'Zoho 授权未返回访问令牌')),
        encryptedRefreshToken: token.refresh_token ? encrypt(context.env, token.refresh_token) : connection.encryptedRefreshToken,
        tokenExpiresAt: new Date(Date.now() + Number(token.expires_in ?? 3600) * 1000).toISOString(),
        connectedAt: new Date().toISOString(),
        lastError: null,
        oauthStateHash: null,
        oauthStateExpiresAt: null,
      });
      return reply.redirect(callbackRedirect(context.env, { ok: true, companyId: connection.companyId }));
    } catch (error) {
      request.log.warn({ error }, 'Zoho email authorization failed');
      return reply.redirect(callbackRedirect(context.env, { ok: false, message: error instanceof Error ? error.message : '邮箱授权失败' }));
    }
  });

  app.post(`${base}/sync`, { preHandler: operator }, async (request) =>
    syncCompanyInbox(context, request.user, companyParams.parse(request.params).companyId, request.id),
  );

  app.get(`${base}/automation`, { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const [connection, smtp, records] = await Promise.all([
      repository.getEmailConnection(request.user, companyId),
      loadStoredSmtpMailbox(repository, request.user, companyId),
      repository.listWorkspaceRecords(request.user, companyId, 'MAILBOX_AUTOMATION'),
    ]);
    const zohoConnected = connection?.status === 'CONNECTED';
    const smtpConnected = Boolean(smtp?.enabled && smtp.status === 'READY' && smtp.imapHost);
    const key = 'zoho-' + connection?.providerAccountId;
    const canSeeSenders = ['OWNER', 'ADMIN', 'OPERATOR'].includes(request.user.role);
    const sync =
      zohoConnected && canSeeSenders
        ? (await repository.listWorkspaceRecords(request.user, companyId, 'MAILBOX_SYNC', key)).find((r) => r.recordKey === key)
        : null;
    const senders = !canSeeSenders
      ? []
      : zohoConnected
        ? (sync?.data['senders'] ?? [])
        : smtpConnected
          ? (smtp?.unmatchedSenders ?? [])
          : [];
    return {
      senders,
      incomplete: sync?.data['incomplete'] ?? false,
      connected: zohoConnected || smtpConnected,
      transport: zohoConnected ? 'ZOHO' : smtpConnected ? 'SMTP' : 'NONE',
      enabled: Boolean(records[0]?.data['subscription']),
      available: context.recurring,
      canManage: ['OWNER', 'ADMIN'].includes(request.user.role),
      canSync: ['OWNER', 'ADMIN', 'OPERATOR'].includes(request.user.role),
    };
  });

  app.put(`${base}/automation`, { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(request.body);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const [connection, smtp] = await Promise.all([
      repository.getEmailConnection(request.user, companyId),
      loadStoredSmtpMailbox(repository, request.user, companyId),
    ]);
    const connected = connection?.status === 'CONNECTED' || Boolean(smtp?.enabled && smtp.status === 'READY' && smtp.imapHost);
    if (enabled && !connected) throw new AppError(409, 'EMAIL_NOT_CONNECTED', '企业邮箱尚未完成授权');
    if (enabled && !context.recurring) throw new AppError(409, 'DURABLE_STORAGE_REQUIRED', '定时同步需要持久化存储');
    const subscription = enabled ? randomUUID() : null;
    if (subscription)
      await scheduleCompanyInbox(context.runner, request.user, companyId, subscription, new Date(Date.now() + 30_000).toISOString());
    const record = await repository.updateWorkspaceRecord(request.user, companyId, 'MAILBOX_AUTOMATION', 'inbox', { subscription });
    await repository.appendAudit(request.user, {
      action: 'email_connection.automation_updated',
      entityType: 'workspace_record',
      entityId: record.id,
      requestId: request.id,
      after: { enabled },
    });
    return { enabled };
  });

  app.post(`${base}/triage`, { preHandler: operator }, async (request, reply) => {
    const { companyId } = companyParams.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const [connection, smtp] = await Promise.all([
      repository.getEmailConnection(request.user, companyId),
      loadStoredSmtpMailbox(repository, request.user, companyId),
    ]);
    const connected = connection?.status === 'CONNECTED' || Boolean(smtp?.enabled && smtp.status === 'READY' && smtp.imapHost);
    if (!connected) throw new AppError(409, 'EMAIL_NOT_CONNECTED', '企业邮箱尚未完成授权');
    const run = await context.runner.startWorkflow(
      'mailbox_triage',
      { companyId, userId: request.user.userId },
      { tenantId: request.user.tenantId },
    );
    return reply.code(202).send(run);
  });

  app.get(`${base}/triage/:runId`, { preHandler: operator }, async (request) => {
    const { companyId, runId } = companyParams.extend({ runId: z.string().uuid() }).parse(request.params);
    const run = await context.runner.queryRun(runId).catch(() => null);
    const input = run?.input as { companyId?: string; userId?: string } | undefined;
    if (
      !run ||
      run.tenantId !== request.user.tenantId ||
      run.workflow !== 'mailbox_triage' ||
      input?.companyId !== companyId ||
      input.userId !== request.user.userId
    )
      throw notFound('邮箱任务');
    return { status: run.status, output: run.output, error: run.error };
  });

  app.post('/api/v1/outreach-drafts/:draftId/send-email', { preHandler: operator }, async (request) =>
    sendReviewedCompanyEmail(
      context,
      request.user,
      draftParams.parse(request.params).draftId,
      'outreach',
      request.id,
      undefined,
      emailPreviewSchema.optional().parse(request.body),
    ),
  );

  app.post('/api/v1/reply-drafts/:draftId/send-email', { preHandler: operator }, async (request) =>
    sendReviewedCompanyEmail(
      context,
      request.user,
      draftParams.parse(request.params).draftId,
      'reply',
      request.id,
      undefined,
      emailPreviewSchema.parse(request.body),
    ),
  );

  const previewParams = draftParams.extend({ collection: z.enum(['outreach-drafts', 'reply-drafts']) });
  app.get('/api/v1/:collection/:draftId/email-preview', { preHandler: operator }, async (request) => {
    const { draftId, collection } = previewParams.parse(request.params);
    const draft =
      collection === 'outreach-drafts'
        ? await repository.getOutreachDraft(request.user, draftId)
        : await repository.getReplyDraft(request.user, draftId);
    if (!draft || draft.channelType !== 'EMAIL') throw notFound('邮件草稿');
    const [connection, smtp] = await Promise.all([
      repository.getEmailConnection(request.user, draft.companyId),
      loadStoredSmtpMailbox(repository, request.user, draft.companyId),
    ]);
    const fromSender =
      connection?.status === 'CONNECTED' ? connection.primarySender : smtp?.enabled && smtp.status === 'READY' ? smtp.senderEmail : null;
    if (!fromSender) throw new AppError(409, 'EMAIL_NOT_CONNECTED', '企业邮箱尚未完成授权');
    const channel = (await repository.listCustomerChannels(request.user, draft.customerId)).find(
      (item) => item.id === draft.channelId && item.type === 'EMAIL',
    );
    if (!channel || !['VERIFIED', 'OPERATOR_CONFIRMED'].includes(channel.verificationStatus))
      throw new AppError(409, 'EMAIL_CHANNEL_UNVERIFIED', '请先核实客户邮箱');
    await assertContact(repository, request.user, draft, collection === 'outreach-drafts' ? 'outreach' : 'reply');
    await assertCurrentClaimBasis(repository, request.user, draft.companyId, draft.evidenceClaimIds ?? [], true);
    if ('conversationId' in draft) await assertReplyCurrent(repository, request.user, draft);
    return { from: fromSender, to: channel.address, subject: draft.subject ?? '', body: draft.localizedText };
  });

  // 断线后只允许人工核对。只登记已发生的事实，不在此路径再次调用供应商。
  app.post('/api/v1/:collection/:draftId/resolve-email', { preHandler: operator }, async (request) => {
    const { draftId, collection } = previewParams.parse(request.params);
    const { sent, evidence, updatedAt } = z
      .object({
        sent: z.boolean(),
        evidence: z.string().trim().min(2).max(500),
        updatedAt: z.string().datetime(),
      })
      .parse(request.body);
    const p = request.user;
    const reply = collection === 'reply-drafts';
    const read = () => (reply ? repository.getReplyDraft(p, draftId) : repository.getOutreachDraft(p, draftId));
    const target = await read();
    if (!target || target.channelType !== 'EMAIL') throw notFound('邮件草稿');
    return repository.atomic(p, 'delivery:' + target.customerId, async () => {
      const draft = await read();
      if (!draft || draft.status !== 'SENDING' || draft.updatedAt !== updatedAt)
        throw new AppError(409, 'DISPATCH_CHANGED', '发送记录已变化，请刷新');
      const { companyId, customerId } = draft;
      const record = (await repository.listWorkspaceRecords(p, companyId, 'DISPATCH', draftId))[0]?.data;
      if (record?.['state'] !== 'UNCERTAIN' && Date.now() - Date.parse(updatedAt) < 60000)
        throw new AppError(409, 'DISPATCH_ACTIVE', '邮件正在提交，请稍后刷新再核对');
      const conversation = await repository.ensureConversation(p, companyId, customerId);
      const messages = await repository.listConversationMessages(p, conversation.id);
      if (sent && messages.some((m) => m.externalReference === evidence))
        throw new AppError(409, 'DUPLICATE_RECEIPT', '该回执已登记，请核对编号');
      const stale =
        'conversationId' in draft
          ? await assertReplyCurrent(repository, p, draft).then(
              () => false,
              (err) => {
                if (err instanceof AppError && err.code === 'REPLY_OUTDATED') return true;
                throw err;
              },
            )
          : Boolean(conversation.lastMessageAt);
      const status = sent ? 'EXECUTED' : stale ? 'SUPERSEDED' : 'REVIEWED';
      const patch = { executionNote: '人工核对邮箱记录 ' + evidence, externalReference: sent ? evidence : null };
      const changed = reply
        ? await repository.transitionReplyDraft(p, draftId, 'SENDING', status, patch)
        : await repository.transitionOutreachDraft(p, draftId, 'SENDING', status, patch);
      if (!changed) throw new AppError(409, 'DISPATCH_CHANGED', '记录已变化，请刷新');
      if (sent) {
        const message = await repository.createConversationMessage(p, {
          companyId,
          customerId,
          conversationId: conversation.id,
          channelId: draft.channelId,
          channelType: 'EMAIL',
          direction: 'OUTBOUND',
          origin: 'ZOHO_API',
          originalText: draft.localizedText,
          chineseText: draft.chineseText,
          externalReference: evidence,
          occurredAt: updatedAt,
        });
        if (!stale && (await repository.getCustomer(p, customerId))?.status !== 'DISQUALIFIED')
          await scheduleOutboundFollowUp(repository, p, conversation, message, draft.id);
      }
      await repository.updateWorkspaceRecord(p, companyId, 'DISPATCH', draftId, { state: status, evidence });
      await repository.appendAudit(p, {
        action: 'email.dispatch_reconciled',
        entityType: collection,
        entityId: draftId,
        requestId: request.id,
        after: { companyId, customerId, sent, evidence, status },
      });
      return { status };
    });
  });

  app.get('/api/v1/customers/:customerId/email-reply-drafts', { preHandler: authenticate }, async (request) => {
    const { customerId } = z.object({ customerId: z.string().uuid() }).parse(request.params);
    if (!(await repository.getCustomer(request.user, customerId))) throw notFound('客户');
    const conversation = await repository.getCustomerConversation(request.user, customerId);
    const replies = conversation ? await repository.listReplyDrafts(request.user, conversation.id) : [];
    const outreach = await repository.listOutreachDrafts(request.user, customerId);
    const channels = await repository.listCustomerChannels(request.user, customerId);
    const latest = conversation
      ? (await repository.listRecentConversationMessages(request.user, [conversation.id], 1)).get(conversation.id)?.messages.at(-1)
      : undefined;
    const items = [...replies, ...outreach].filter(
      (item) =>
        item.status === 'SENDING' ||
        (['DRAFT', 'REVIEWED', 'COPIED'].includes(item.status) &&
          ('conversationId' in item ? draftMatchesLatest(item, latest) : !conversation?.lastMessageAt)),
    );
    // 附件显示信息一次解析：复核卡需要看见「这封草稿带什么单」——
    // 报价版本号/条款/总额与资料文件名都是复核判断的一部分，不该让复核人对着裸 id 猜。
    const companyId = items[0]?.companyId;
    const needsAttachments = items.some((item) => item.attachmentSourceIds?.length || item.quoteAttachment);
    const sources = companyId && needsAttachments ? await repository.listSources(request.user, companyId) : [];
    const versions = companyId && needsAttachments ? await repository.listQuoteVersions(request.user.tenantId, companyId) : [];
    return {
      canWrite: ['OWNER', 'ADMIN', 'OPERATOR'].includes(request.user.role),
      canReview: request.user.role !== 'VIEWER',
      items: await Promise.all(
        items.map(async (item) => {
          const record =
            item.status === 'SENDING'
              ? (await repository.listWorkspaceRecords(request.user, item.companyId, 'DISPATCH', item.id))[0]?.data
              : undefined;
          const quoteVersion = item.quoteAttachment ? versions.find((v) => v.id === item.quoteAttachment!.quoteVersionId) : undefined;
          return {
            ...item,
            kind: 'conversationId' in item ? 'reply' : 'outreach',
            from: record?.['from'],
            to: record?.['to'] ?? channels.find((c) => c.id === item.channelId)?.address,
            attachmentDisplay:
              item.attachmentSourceIds?.length || item.quoteAttachment
                ? {
                    sources: (item.attachmentSourceIds ?? []).map((id) => ({
                      id,
                      title: sources.find((s) => s.id === id)?.title ?? '资料已不可用',
                    })),
                    quote: item.quoteAttachment
                      ? {
                          documentType: item.quoteAttachment.documentType ?? 'QUOTATION',
                          revision: quoteVersion?.revision ?? null,
                          missing: !quoteVersion,
                        }
                      : null,
                  }
                : null,
          };
        }),
      ),
    };
  });

  app.post(
    '/api/v1/reply-drafts/:draftId/review-email',
    { preHandler: requireRole('OWNER', 'ADMIN', 'OPERATOR', 'REVIEWER') },
    async (request) => {
      const { draftId } = draftParams.parse(request.params);
      const draft = await repository.getReplyDraft(request.user, draftId);
      if (draft?.channelType !== 'EMAIL') throw notFound('邮件草稿');
      await assertReplyCurrent(repository, request.user, draft);
      await assertCurrentClaimBasis(repository, request.user, draft.companyId, draft.evidenceClaimIds ?? [], true);
      await assertContact(repository, request.user, draft, 'reply');
      const reviewed = await repository.transitionReplyDraft(request.user, draftId, 'DRAFT', 'REVIEWED');
      if (!reviewed) throw new AppError(409, 'INVALID_REPLY_STATE', '草稿状态已变化，请刷新');
      await repository.appendAudit(request.user, {
        action: 'reply_draft.reviewed',
        entityType: 'reply_draft',
        entityId: draftId,
        requestId: request.id,
      });
      return { draft: reviewed };
    },
  );

  // 旧系统仅定义了 DISCONNECTED 状态、未提供断开端点；本端点是补齐语义的确定性操作。
  app.post(`${base}/disconnect`, { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const connection = await repository.getEmailConnection(request.user, companyId);
    if (!connection) throw new AppError(409, 'EMAIL_NOT_CONNECTED', '企业邮箱尚未完成授权连接');
    const automation = (await repository.listWorkspaceRecords(request.user, companyId, 'MAILBOX_AUTOMATION'))[0];
    if (automation?.data['subscription'])
      await repository.updateWorkspaceRecord(request.user, companyId, 'MAILBOX_AUTOMATION', 'inbox', { subscription: null });
    const updated = await repository.upsertEmailConnection(
      request.user,
      connectionUpsert(connection, {
        status: 'DISCONNECTED',
        encryptedAccessToken: null,
        encryptedRefreshToken: null,
        tokenExpiresAt: null,
        oauthStateHash: null,
        oauthStateExpiresAt: null,
        providerAccountId: null,
        connectedAt: null,
        lastError: null,
      }),
    );
    await repository.appendAudit(request.user, {
      action: 'email_connection.disconnected',
      entityType: 'email_connection',
      entityId: updated.id,
      requestId: request.id,
      after: { companyId, status: updated.status },
    });
    return { connection: publicConnection(updated), providerReadiness: providerReadiness(context.env) };
  });
}
