import { assertOutboundAllowed } from '../mail/outbound-guard.js';
/**
 * 通用企业邮箱 SMTP/IMAP 连接器（零外部依赖，原生 node:net / node:tls）。
 *
 * 解决中国外贸企业广泛使用阿里企业邮、腾讯企业邮、网易企业邮、Gmail、Outlook 及自建邮局的接入需求：
 * - AES-256-GCM 加密持久化 SMTP/IMAP 密码或授权码；
 * - RFC 5321 SMTP 发信（支持 SMTPS 465 与 STARTTLS 587、AUTH LOGIN/PLAIN、MIME multipart/mixed 附件、List-Unsubscribe 头）；
 * - RFC 3501 IMAP 增量收信（支持 IMAPS 993、按 lastUid 增量拉新、归属唯一已确认客户邮箱）；
 * - 发信计数、退信率自动熔断（circuitOpen）与每日发送上限守卫；
 * - 支持测试注入自定义 smtpTransport / imapTransport 避免真实网络依赖。
 */
import { recordThreadHeader, recordRecipient, recordDeliveryReport } from './thread-proof.js';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import * as nodeDns from 'node:dns/promises';
import * as net from 'node:net';
import * as tls from 'node:tls';
import {
  AppError,
  smtpMailboxInputSchema,
  smtpSenderPoolItemSchema,
  type Principal,
  type SmtpDnsCheckItem,
  type SmtpDnsReport,
  type SmtpMailboxInput,
  type SmtpMailboxView,
  type SmtpSenderPoolView,
} from '@firefly/shared';
import {
  HOURLY_DOMAIN_CAP,
  HOURLY_MAILBOX_CAP,
  classifyInboundIntent,
  effectiveDailySendCap,
  evaluateBounceCircuit,
  hourlyUsage,
} from '@firefly/domain';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { businessDate, businessZone } from '../routes/trade-orders.js';

export type MailAttachment = {
  filename: string;
  contentType: string;
  content: Buffer;
};

export type SmtpSendRequest = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
  fromName?: string;
  replyTo?: string;
  to: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string[];
  unsubscribeEmail?: string;
  attachments?: MailAttachment[];
};

export type SmtpSendResult = {
  messageId: string;
};

export type ImapFetchedMail = {
  uid: number;
  messageId: string;
  fromAddress: string;
  subject: string;
  text: string;
  receivedAt: string;
  inReplyTo?: string;
  deliveryReport?: { recipient: string; reference: string; action: 'delivered' | 'delayed' | 'relayed' | 'expanded' };
  automated?: boolean;
  isBounce?: boolean;
  bounceRecipient?: string;
};

export type SmtpTransport = {
  verify(config: Pick<SmtpSendRequest, 'host' | 'port' | 'secure' | 'user' | 'password'>): Promise<void>;
  send(request: SmtpSendRequest): Promise<SmtpSendResult>;
};

export type ImapTransport = {
  fetchNew(config: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    password: string;
    sinceUid: number;
    limit: number;
  }): Promise<{
    messages: ImapFetchedMail[];
    lastUid: number;
  }>;
};

export type StoredUnmatchedImapMessage = {
  uid: number;
  messageId: string;
  fromAddress: string;
  subject: string;
  text: string;
  receivedAt: string;
};

type StoredSmtpMailbox = {
  displayName: string;
  senderEmail: string;
  replyToEmail: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  encryptedSmtpPassword: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  imapUser: string;
  encryptedImapPassword: string;
  enabled: boolean;
  status: 'READY' | 'ERROR' | 'DISABLED';
  lastTestedAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  lastImapUid: number;
  sentToday: number;
  sentDate: string | null;
  recentSentCount: number;
  recentBounceCount: number;
  circuitOpen: boolean;
  circuitReason: string | null;
  /** 退信率处于 3%-5% 预警带时记录预警文案（不停发，仅提示名单质量）。 */
  circuitWarnReason?: string | null;
  /** 逐封发信明细环形缓冲（容量 50，滚动窗口熔断与每小时限量的数据源）。
      域名为收件域；bounced 由退信处理回标；含退信原因摘要。 */
  recentSends?: Array<{ id: string; to: string; domain: string; at: string; bounced?: boolean; bounceReason?: string }>;
  unmatchedSenders?: Array<{ address: string; count: number }>;
  unmatchedMessages?: StoredUnmatchedImapMessage[];
  revision: number;
};

const RECORD_KIND = 'SMTP_MAILBOX';
const RECORD_KEY = 'primary';
const POOL_KEY = 'pool';

export type DnsHealthResolver = {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<Array<{ exchange: string; priority: number }>>;
};

type StoredPoolSender = {
  id: string;
  displayName: string;
  senderEmail: string;
  replyToEmail: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  encryptedSmtpPassword: string;
  dailyLimit: number;
  enabled: boolean;
  sentToday: number;
  sentDate: string | null;
  recentSentCount: number;
  recentBounceCount: number;
  circuitOpen: boolean;
  circuitReason: string | null;
  circuitWarnReason?: string | null;
  recentSends?: Array<{ id: string; to: string; domain: string; at: string; bounced?: boolean; bounceReason?: string }>;
};

function cipherKey(env: ServerEnv): Buffer {
  const secret = env.EMAIL_TOKEN_ENCRYPTION_KEY ?? (env.NODE_ENV !== 'production' ? `smtp-dev:${env.JWT_SECRET}` : undefined);
  if (!secret) throw new AppError(409, 'EMAIL_ENCRYPTION_KEY_REQUIRED', '生产环境保存邮箱凭据前请先配置 EMAIL_TOKEN_ENCRYPTION_KEY');
  return createHash('sha256').update(secret).digest();
}

function encryptSecret(env: ServerEnv, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cipherKey(env), iv);
  const out = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), out].map((b) => b.toString('base64url')).join('.');
}

function decryptSecret(env: ServerEnv, token: string): string {
  const [ivB64, tagB64, dataB64] = token.split('.');
  if (!ivB64 || !tagB64 || !dataB64) throw new AppError(500, 'MAIL_SECRET_CORRUPTED', '邮箱授权密文损坏，请重新保存邮箱密码');
  const decipher = createDecipheriv('aes-256-gcm', cipherKey(env), Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
}

function encodeMimeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function foldBase64(input: string): string {
  return input.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

/** 构造规范 RFC 5322 / MIME 邮件字节流（支持纯文本或带多附件的 multipart/mixed）。 */
export function buildMimeMessage(request: SmtpSendRequest, messageId: string): string {
  const headers: string[] = [
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${messageId}>`,
    `From: ${request.fromName ? `${encodeMimeHeader(request.fromName)} <${request.from}>` : request.from}`,
    `To: ${request.to}`,
    `Subject: ${encodeMimeHeader(request.subject)}`,
    'MIME-Version: 1.0',
  ];
  if (request.replyTo) headers.push(`Reply-To: ${request.replyTo}`);
  if (request.inReplyTo) {
    const cleanRef = request.inReplyTo
      .replace(/^<|>$/g, '')
      .replace(/[\r\n]+/g, '')
      .trim();
    if (cleanRef) headers.push(`In-Reply-To: <${cleanRef}>`);
  }
  if (request.references?.length) {
    const refs = request.references
      .map((r) =>
        r
          .replace(/^<|>$/g, '')
          .replace(/[\r\n]+/g, '')
          .trim(),
      )
      .filter(Boolean)
      .slice(-8)
      .map((r) => `<${r}>`);
    if (refs.length) headers.push(`References: ${refs.join(' ')}`);
  }
  if (request.unsubscribeEmail) {
    headers.push(`List-Unsubscribe: <mailto:${request.unsubscribeEmail}?subject=unsubscribe>`);
  }

  const attachments = request.attachments ?? [];
  if (attachments.length === 0) {
    headers.push('Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64');
    return `${headers.join('\r\n')}\r\n\r\n${foldBase64(Buffer.from(request.body, 'utf8').toString('base64'))}`;
  }

  const boundary = `----=_Firefly_${randomBytes(10).toString('hex')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts: string[] = [
    `--${boundary}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${foldBase64(
      Buffer.from(request.body, 'utf8').toString('base64'),
    )}`,
  ];
  for (const att of attachments) {
    const safeName = att.filename.replace(/["\\\r\n]/g, '_');
    const encodedName = encodeMimeHeader(safeName);
    parts.push(
      `--${boundary}\r\nContent-Type: ${att.contentType}; name="${encodedName}"\r\nContent-Disposition: attachment; filename="${encodedName}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${foldBase64(
        att.content.toString('base64'),
      )}`,
    );
  }
  parts.push(`--${boundary}--`);
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}`;
}

/** 轻量原生 SMTP 会话封装（支持 SMTPS 465 与 STARTTLS 587）。 */
class RawSmtpSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];

  private constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.bindSocket(socket);
  }

  private bindSocket(sock: net.Socket | tls.TLSSocket) {
    sock.setTimeout(25_000);
    sock.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      this.flushLines();
    });
    sock.on('error', (err) => this.failAll(err));
    sock.on('timeout', () => this.failAll(new Error('SMTP 连接超时')));
    sock.on('close', () => this.failAll(new Error('SMTP 连接意外关闭')));
  }

  private failAll(err: Error) {
    while (this.waiters.length) this.waiters.shift()!.reject(err);
  }

  private flushLines() {
    while (this.waiters.length > 0) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx < 0) return;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.waiters.shift()!.resolve(line);
    }
  }

  private nextLine(): Promise<string> {
    const idx = this.buffer.indexOf('\r\n');
    if (idx >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      return Promise.resolve(line);
    }
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async readResponse(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.nextLine();
      lines.push(line);
      if (line.length >= 4 && line[3] === ' ') {
        return { code: Number(line.slice(0, 3)), lines };
      }
      if (line.length === 3 && /^\d{3}$/.test(line)) {
        return { code: Number(line), lines };
      }
    }
  }

  async command(cmd: string, expectedCodes: number[]): Promise<{ code: number; lines: string[] }> {
    this.socket.write(`${cmd}\r\n`);
    const res = await this.readResponse();
    if (!expectedCodes.includes(res.code)) {
      throw new AppError(502, 'SMTP_COMMAND_FAILED', `SMTP 服务器拒绝命令（状态码 ${res.code}）：${res.lines.join(' ')}`);
    }
    return res;
  }

  async upgradeStartTls(host: string): Promise<void> {
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('error');
    this.socket.removeAllListeners('timeout');
    this.socket.removeAllListeners('close');
    const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const secureSock = tls.connect({ socket: this.socket, servername: host }, () => resolve(secureSock));
      secureSock.once('error', reject);
    });
    this.socket = upgraded;
    this.buffer = '';
    this.bindSocket(upgraded);
  }

  async close(): Promise<void> {
    try {
      this.socket.write('QUIT\r\n');
    } catch {
      /* 忽略关闭写入错误 */
    }
    this.socket.destroy();
  }

  static async connect(host: string, port: number, secure: boolean): Promise<RawSmtpSession> {
    const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      const sock = secure
        ? tls.connect({ host, port, servername: host }, () => resolve(sock))
        : net.connect({ host, port }, () => resolve(sock));
      sock.once('error', reject);
    });
    const session = new RawSmtpSession(socket);
    const greet = await session.readResponse();
    if (greet.code !== 220) throw new AppError(502, 'SMTP_GREETING_FAILED', `SMTP 握手失败（${greet.code}）`);
    const ehlo = await session.command('EHLO firefly.local', [250]);
    if (!secure && ehlo.lines.some((line) => /STARTTLS/i.test(line))) {
      await session.command('STARTTLS', [220]);
      await session.upgradeStartTls(host);
      await session.command('EHLO firefly.local', [250]);
    }
    return session;
  }

  async authenticate(user: string, password: string): Promise<void> {
    const plain = Buffer.from(`\u0000${user}\u0000${password}`, 'utf8').toString('base64');
    try {
      await this.command(`AUTH PLAIN ${plain}`, [235]);
    } catch {
      await this.command('AUTH LOGIN', [334]);
      await this.command(Buffer.from(user, 'utf8').toString('base64'), [334]);
      await this.command(Buffer.from(password, 'utf8').toString('base64'), [235]);
    }
  }
}

export const defaultSmtpTransport: SmtpTransport = {
  async verify(config) {
    const session = await RawSmtpSession.connect(config.host, config.port, config.secure);
    try {
      await session.authenticate(config.user, config.password);
    } finally {
      await session.close();
    }
  },
  async send(request) {
    const domain = request.from.split('@')[1] || 'firefly.local';
    const messageId = `${randomUUID()}@${domain}`;
    const mime = buildMimeMessage(request, messageId);
    // RFC 5321 点填充（dot-stuffing）
    const stuffed = mime.replace(/^\./gm, '..');
    const session = await RawSmtpSession.connect(request.host, request.port, request.secure);
    // 结局不确定窗口标注（安全终审 Wave 1 重复发信整改）：
    // 354 应答后进入正文+结束符传输——结束符离开发送缓冲即可能被服务器签收排队，
    // 此后的超时/断连无法分辨「已签收」与「未签收」，属结局不确定；
    // 而服务器在结束符后给出的明确 5xx 应答是确定性拒收（可安全重试）。
    // 连接/鉴权/MAIL/RCPT/DATA 阶段的失败发生在任何正文之前，邮件物理上不可能被投递。
    let dataCommitted = false;
    try {
      await session.authenticate(request.user, request.password);
      await session.command(`MAIL FROM:<${request.from}>`, [250]);
      await session.command(`RCPT TO:<${request.to}>`, [250, 251]);
      await session.command('DATA', [354]);
      dataCommitted = true;
      await session.command(`${stuffed}\r\n.`, [250]);
      return { messageId };
    } catch (error) {
      // 不确定窗口内的非明确应答错误（超时/断连/EOF）打标——调用方不得据此回退可重发状态。
      const definitiveReply = error instanceof AppError && error.code === 'SMTP_COMMAND_FAILED';
      if (dataCommitted && !definitiveReply && error instanceof Error) {
        (error as Error & { smtpOutcomeUncertain?: boolean }).smtpOutcomeUncertain = true;
      }
      throw error;
    } finally {
      await session.close();
    }
  },
};

function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && i + 2 < unfolded.length && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = unfolded.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else {
        for (const b of Buffer.from(unfolded[i]!, 'utf8')) bytes.push(b);
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeMimeWord(value: string): string {
  // 合并相邻 RFC 2047 编码词间的空白再逐段解码（支持 B/Q 编码）
  const joined = value.replace(/\?=\s+=\?/g, '?==?');
  return joined.replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_all, _charset: string, enc: string, payload: string) => {
    try {
      if (enc.toUpperCase() === 'B') {
        return Buffer.from(payload, 'base64').toString('utf8');
      }
      return decodeQuotedPrintable(payload.replace(/_/g, ' '));
    } catch {
      return payload;
    }
  });
}

function decodeBodyTransfer(body: string, encoding: string): string {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'base64') {
    try {
      return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch {
      return body;
    }
  }
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
  return body;
}

function stripHtmlContent(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function headerValue(headerBlock: string, name: string): string {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const m = unfolded.match(new RegExp(`^${name}:\\s*(.+)$`, 'im'));
  return m ? m[1]!.trim() : '';
}

function extractMimeParts(headerBlock: string, bodyBlock: string, depth = 0): { plain: string[]; html: string[]; dsn: string[] } {
  const out = { plain: [] as string[], html: [] as string[], dsn: [] as string[] };
  if (depth > 5) return out;
  const contentType = headerValue(headerBlock, 'Content-Type') || 'text/plain';
  const encoding = headerValue(headerBlock, 'Content-Transfer-Encoding');
  const disposition = headerValue(headerBlock, 'Content-Disposition');
  if (/^attachment\b/i.test(disposition)) return out;

  const boundaryMatch = contentType.match(/boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i);
  if (/multipart\//i.test(contentType) && boundaryMatch) {
    const boundary = boundaryMatch[1] ?? boundaryMatch[2]!;
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sections = bodyBlock.split(new RegExp(`(?:^|\\r?\\n)--${escaped}(?:--)?(?:\\r?\\n|$)`));
    for (const part of sections.slice(1)) {
      const trimmed = part.trim();
      if (!trimmed || trimmed === '--') continue;
      const sepMatch = part.match(/\r?\n\r?\n/);
      if (!sepMatch || sepMatch.index === undefined) continue;
      const pHeader = part.slice(0, sepMatch.index);
      const pBody = part.slice(sepMatch.index + sepMatch[0].length);
      const nested = extractMimeParts(pHeader, pBody, depth + 1);
      out.plain.push(...nested.plain);
      out.html.push(...nested.html);
      out.dsn.push(...nested.dsn);
    }
    return out;
  }

  const decoded = decodeBodyTransfer(bodyBlock, encoding);
  if (/message\/delivery-status/i.test(contentType)) {
    out.dsn.push(decoded);
  } else if (/text\/html/i.test(contentType)) {
    out.html.push(stripHtmlContent(decoded));
  } else if (/text\/plain|message\/rfc822/i.test(contentType) || !contentType) {
    out.plain.push(decoded);
  }
  return out;
}

const BOUNCE_SENDER_RE = /^(?:mailer-daemon|postmaster|mail-daemon|bounce|noreply-dmarc)@/i;
const BOUNCE_BODY_RE =
  /(?:delivery status notification|undeliverable|mail delivery subsystem|mailer-daemon|550\s+5\.1\.1|user unknown|address not found|mailbox unavailable|permanent error|does not exist|退信|收件人不存在|无法投递)/i;

function extractBounceRecipient(headerBlock: string, dsnText: string, bodyText: string): string | undefined {
  const fromHeader =
    headerValue(headerBlock, 'X-Failed-Recipients') ||
    headerValue(headerBlock, 'Final-Recipient') ||
    headerValue(headerBlock, 'Original-Recipient');
  const pool = [fromHeader, dsnText, bodyText].join('\n');
  const dsnMatch = pool.match(
    /(?:Final-Recipient|Original-Recipient|X-Failed-Recipients|Failed-Recipient)\s*:\s*(?:rfc822\s*;\s*)?<?([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12})>?/i,
  );
  if (dsnMatch?.[1]) return dsnMatch[1].toLowerCase();
  const arrowMatch = bodyText.match(
    /<([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12})>[\s:,-]*(?:550|551|552|553|554|user unknown|does not exist|not found|undeliverable)/i,
  );
  if (arrowMatch?.[1]) return arrowMatch[1].toLowerCase();
  return undefined;
}

function nonFailureReport(dsn: string, headers: string, body: string): ImapFetchedMail['deliveryReport'] {
  const values = (name: string) => [...dsn.matchAll(new RegExp('^' + name + ':[ \\t]*([^\\r\\n]+)', 'gim'))].map((m) => m[1]!.trim());
  const [action] = values('Action').map((x) => x.toLowerCase()),
    [status] = values('Status');
  if (
    !status ||
    !['Final-Recipient', 'Action', 'Status'].every((n) => values(n).length === 1) ||
    (action !== 'delivered' && action !== 'delayed' && action !== 'expanded' && action !== 'relayed')
  )
    return;
  if (
    !(action === 'delayed' ? /^4\.\d{1,3}\.\d{1,3}$/ : /^2\.\d{1,3}\.\d{1,3}$/).test(status) ||
    headerValue(headers, 'X-Failed-Recipients')
  )
    return;
  const addr = (v: string) => /^rfc822\s*;\s*<?([^\s<>@,;]+@[^\s<>@,;]+)>?$/i.exec(v)?.[1]?.toLowerCase();
  const recipient = addr(values('Final-Recipient')[0]!);
  const ids = [
    ...body.matchAll(
      /^Content-Type:[ \t]*(?:text\/rfc822-headers|message\/rfc822)\b[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([\s\S]*?)(?:\r?\n\r?\n|\r?\n--|$)/gim,
    ),
  ].map((m) => headerValue(m[1]!, 'Message-ID'));
  const refs = new Set(
    [...ids, ...values('Original-Message-ID'), headerValue(headers, 'In-Reply-To')]
      .filter(Boolean)
      .map((s) => s.replace(/^<([^<>]+)>$/, '$1')),
  );
  const reference = recipient && values('Original-Recipient').every((x) => addr(x) === recipient) && refs.size === 1 ? [...refs][0]! : '';
  return { action, recipient: recipient ?? '', reference };
}
export function parseRawImapMessage(uid: number, raw: string): ImapFetchedMail | null {
  const sepMatch = raw.match(/\r?\n\r?\n/);
  const headerBlock = sepMatch && sepMatch.index !== undefined ? raw.slice(0, sepMatch.index) : raw;
  const bodyBlock = sepMatch && sepMatch.index !== undefined ? raw.slice(sepMatch.index + sepMatch[0].length) : '';
  const fromRaw = decodeMimeWord(headerValue(headerBlock, 'From'));
  const emailMatch = fromRaw.match(/<([^>\s]+@[^>\s]+)>/) ?? fromRaw.match(/\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12})\b/i);
  if (!emailMatch) return null;
  const fromAddress = emailMatch[1]!.toLowerCase();
  const subject = decodeMimeWord(headerValue(headerBlock, 'Subject'));
  const dateHeader = headerValue(headerBlock, 'Date');
  const parsedDate = Date.parse(dateHeader);
  const receivedAt = Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : new Date().toISOString();
  const msgId = headerValue(headerBlock, 'Message-ID').replace(/^<|>$/g, '') || `imap-${uid}`;
  const inReplyTo = headerValue(headerBlock, 'In-Reply-To').replace(/^<|>$/g, '') || undefined;

  const parts = extractMimeParts(headerBlock, bodyBlock);
  const dsnJoined = parts.dsn.join('\n').trim();
  const preferredBody = parts.plain.filter((p) => p.trim()).join('\n\n') || parts.html.filter((p) => p.trim()).join('\n\n') || dsnJoined;
  let text = (preferredBody || stripHtmlContent(bodyBlock))
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 8000);
  if (!text) text = subject || '(空正文邮件)';

  const contentType = headerValue(headerBlock, 'Content-Type');
  const report =
    parts.dsn.length === 1 && /^multipart\/report\b/i.test(contentType) ? nonFailureReport(dsnJoined, headerBlock, bodyBlock) : undefined;
  const auto = headerValue(headerBlock, 'Auto-Submitted');
  const automated =
    (!!auto && !/^no(?:;|$)/i.test(auto)) ||
    !!headerValue(headerBlock, 'X-Autoreply') ||
    !!headerValue(headerBlock, 'X-Autorespond') ||
    !!headerValue(headerBlock, 'List-Id') ||
    /^(bulk|list|junk)$/i.test(headerValue(headerBlock, 'Precedence'));
  const isBounce =
    !report &&
    (BOUNCE_SENDER_RE.test(fromAddress) ||
      /multipart\/report/i.test(contentType) ||
      Boolean(dsnJoined) ||
      BOUNCE_BODY_RE.test(subject + '\n' + text));
  const bounceRecipient = isBounce ? extractBounceRecipient(headerBlock, dsnJoined, `${text}\n${bodyBlock.slice(0, 4000)}`) : undefined;

  return {
    uid,
    messageId: msgId,
    fromAddress,
    subject,
    text,
    receivedAt,
    ...(report ? { deliveryReport: report } : {}),
    ...(automated ? { automated: true } : {}),
    ...(inReplyTo && !report && !automated ? { inReplyTo } : {}),
    ...(isBounce ? { isBounce: true } : {}),
    ...(bounceRecipient ? { bounceRecipient } : {}),
  };
}

/** 轻量原生 IMAP 增量拉新客户端（IMAPS 993 / UID SEARCH）。 */
export const defaultImapTransport: ImapTransport = {
  async fetchNew(config) {
    const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      const sock = config.secure
        ? tls.connect({ host: config.host, port: config.port, servername: config.host }, () => resolve(sock))
        : net.connect({ host: config.host, port: config.port }, () => resolve(sock));
      sock.once('error', reject);
    });
    socket.setTimeout(25_000);
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const waitForTag = (tag: string): Promise<Buffer> =>
      new Promise((resolve, reject) => {
        const check = () => {
          const latin = buf.toString('latin1');
          const re = new RegExp(`(?:^|\\r?\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r?\\n`);
          const m = latin.match(re);
          if (m && m.index !== undefined) {
            cleanup();
            const end = m.index + m[0].length;
            const out = buf.subarray(0, end);
            buf = buf.subarray(end);
            if (m[1] !== 'OK') reject(new AppError(502, 'IMAP_COMMAND_FAILED', `IMAP 命令失败：${m[0].trim()}`));
            else resolve(out);
          }
        };
        const onData = (chunk: Buffer) => {
          buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
          check();
        };
        const onErr = (err: Error) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          socket.off('data', onData);
          socket.off('error', onErr);
          socket.off('timeout', onTimeout);
        };
        const onTimeout = () => onErr(new Error('IMAP 连接超时'));
        socket.on('data', onData);
        socket.on('error', onErr);
        socket.on('timeout', onTimeout);
        check();
      });

    try {
      // 等待服务端问候行
      await new Promise<void>((resolve, reject) => {
        const onData = (chunk: Buffer) => {
          buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
          const crlfIdx = buf.indexOf('\r\n');
          if (crlfIdx >= 0) {
            buf = buf.subarray(crlfIdx + 2);
            socket.off('data', onData);
            socket.off('error', reject);
            resolve();
          }
        };
        socket.on('data', onData);
        socket.once('error', reject);
      });

      const esc = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      socket.write(`A1 LOGIN ${esc(config.user)} ${esc(config.password)}\r\n`);
      await waitForTag('A1');
      socket.write('A2 SELECT INBOX\r\n');
      await waitForTag('A2');

      const range = `${Math.max(1, config.sinceUid + 1)}:*`;
      socket.write(`A3 UID SEARCH UID ${range}\r\n`);
      const searchOut = (await waitForTag('A3')).toString('latin1');
      const searchLine = searchOut.match(/\* SEARCH([^\r\n]*)/i)?.[1] ?? '';
      const matchedUids = searchLine
        .trim()
        .split(/\s+/)
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > config.sinceUid);
      // 首次全量同步（sinceUid === 0）取最新 N 封避免被早期历史归档淹没；增量同步按顺序逐批拉取不遗漏
      const uids = config.sinceUid === 0 ? matchedUids.slice(-config.limit) : matchedUids.slice(0, config.limit);

      const messages: ImapFetchedMail[] = [];
      let lastUid = config.sinceUid;
      let seq = 4;
      for (const uid of uids) {
        const tag = `A${seq++}`;
        socket.write(`${tag} UID FETCH ${uid} (BODY.PEEK[])\r\n`);
        const rawOutBuf = await waitForTag(tag);
        const rawOutLatin = rawOutBuf.toString('latin1');
        const literalMatch = rawOutLatin.match(/\{(\d+)\}\r\n/);
        const rawBody =
          literalMatch && literalMatch.index !== undefined
            ? rawOutBuf
                .subarray(
                  literalMatch.index + literalMatch[0].length,
                  literalMatch.index + literalMatch[0].length + Number(literalMatch[1]),
                )
                .toString('utf8')
            : rawOutBuf.toString('utf8');
        const parsed = parseRawImapMessage(uid, rawBody);
        if (parsed) messages.push(parsed);
        if (uid > lastUid) lastUid = uid;
      }

      socket.write(`A${seq} LOGOUT\r\n`);
      return { messages, lastUid };
    } finally {
      socket.destroy();
    }
  },
};

function storedFromRecord(data?: Record<string, unknown>): StoredSmtpMailbox | null {
  if (!data || typeof data['smtpHost'] !== 'string') return null;
  return {
    displayName: String(data['displayName'] ?? '企业邮箱'),
    senderEmail: String(data['senderEmail'] ?? ''),
    replyToEmail: String(data['replyToEmail'] ?? ''),
    smtpHost: String(data['smtpHost'] ?? ''),
    smtpPort: Number(data['smtpPort'] ?? 465),
    smtpSecure: Boolean(data['smtpSecure'] ?? true),
    smtpUser: String(data['smtpUser'] ?? ''),
    encryptedSmtpPassword: String(data['encryptedSmtpPassword'] ?? ''),
    imapHost: String(data['imapHost'] ?? ''),
    imapPort: Number(data['imapPort'] ?? 993),
    imapSecure: Boolean(data['imapSecure'] ?? true),
    imapUser: String(data['imapUser'] ?? ''),
    encryptedImapPassword: String(data['encryptedImapPassword'] ?? ''),
    enabled: Boolean(data['enabled'] ?? true),
    status: (data['status'] as StoredSmtpMailbox['status']) ?? 'READY',
    lastTestedAt: typeof data['lastTestedAt'] === 'string' ? data['lastTestedAt'] : null,
    lastSyncAt: typeof data['lastSyncAt'] === 'string' ? data['lastSyncAt'] : null,
    lastError: typeof data['lastError'] === 'string' ? data['lastError'] : null,
    lastImapUid: Number(data['lastImapUid'] ?? 0),
    sentToday: Number(data['sentToday'] ?? 0),
    sentDate: typeof data['sentDate'] === 'string' ? data['sentDate'] : null,
    recentSentCount: Number(data['recentSentCount'] ?? 0),
    recentBounceCount: Number(data['recentBounceCount'] ?? 0),
    circuitOpen: Boolean(data['circuitOpen'] ?? false),
    circuitReason: typeof data['circuitReason'] === 'string' ? data['circuitReason'] : null,
    unmatchedSenders: Array.isArray(data['unmatchedSenders'])
      ? (data['unmatchedSenders'] as Array<{ address: string; count: number }>).filter(
          (item) => item && typeof item.address === 'string' && typeof item.count === 'number',
        )
      : [],
    unmatchedMessages: Array.isArray(data['unmatchedMessages'])
      ? (data['unmatchedMessages'] as StoredUnmatchedImapMessage[]).filter(
          (item) => item && typeof item.messageId === 'string' && typeof item.fromAddress === 'string',
        )
      : [],
    revision: Number(data['revision'] ?? 1),
  };
}

export function toPublicSmtpMailbox(stored: StoredSmtpMailbox | null, today?: string): SmtpMailboxView {
  if (!stored) {
    return {
      configured: false,
      enabled: false,
      displayName: '企业邮箱',
      senderEmail: '',
      replyToEmail: '',
      smtpHost: '',
      smtpPort: 465,
      smtpSecure: true,
      smtpUser: '',
      hasSmtpPassword: false,
      imapHost: '',
      imapPort: 993,
      imapSecure: true,
      imapUser: '',
      hasImapPassword: false,
      status: 'DISABLED',
      lastTestedAt: null,
      lastSyncAt: null,
      lastError: null,
      sentToday: 0,
      sentDate: null,
      recentSentCount: 0,
      recentBounceCount: 0,
      circuitOpen: false,
      circuitReason: null,
      circuitWarnReason: null,
    };
  }
  const sentToday = today && stored.sentDate === today ? stored.sentToday : 0;
  return {
    configured: true,
    enabled: stored.enabled,
    displayName: stored.displayName,
    senderEmail: stored.senderEmail,
    replyToEmail: stored.replyToEmail,
    smtpHost: stored.smtpHost,
    smtpPort: stored.smtpPort,
    smtpSecure: stored.smtpSecure,
    smtpUser: stored.smtpUser,
    hasSmtpPassword: Boolean(stored.encryptedSmtpPassword),
    imapHost: stored.imapHost,
    imapPort: stored.imapPort,
    imapSecure: stored.imapSecure,
    imapUser: stored.imapUser,
    hasImapPassword: Boolean(stored.encryptedImapPassword),
    status: stored.enabled ? stored.status : 'DISABLED',
    lastTestedAt: stored.lastTestedAt,
    lastSyncAt: stored.lastSyncAt,
    lastError: stored.lastError,
    sentToday,
    sentDate: stored.sentDate,
    recentSentCount: stored.recentSentCount,
    recentBounceCount: stored.recentBounceCount,
    circuitOpen: stored.circuitOpen,
    circuitReason: stored.circuitReason,
  };
}

export async function loadStoredSmtpMailbox(repo: Repository, p: Principal, companyId: string): Promise<StoredSmtpMailbox | null> {
  const rows = await repo.listWorkspaceRecords(p, companyId, RECORD_KIND, RECORD_KEY);
  const row = rows.find((r) => r.recordKey === RECORD_KEY);
  return storedFromRecord(row?.data);
}

export async function saveSmtpMailbox(
  repo: Repository,
  env: ServerEnv,
  p: Principal,
  companyId: string,
  rawInput: unknown,
): Promise<SmtpMailboxView> {
  const parsed: SmtpMailboxInput = smtpMailboxInputSchema.parse(rawInput);
  const existing = await loadStoredSmtpMailbox(repo, p, companyId);
  const encryptedSmtpPassword = parsed.smtpPassword ? encryptSecret(env, parsed.smtpPassword) : (existing?.encryptedSmtpPassword ?? '');
  if (!encryptedSmtpPassword) {
    throw new AppError(400, 'SMTP_PASSWORD_REQUIRED', '首次配置通用邮箱必须填写 SMTP 密码或客户端授权码');
  }
  const encryptedImapPassword = parsed.imapPassword
    ? encryptSecret(env, parsed.imapPassword)
    : (existing?.encryptedImapPassword ?? encryptedSmtpPassword);

  const next: StoredSmtpMailbox = {
    displayName: parsed.displayName,
    senderEmail: parsed.senderEmail.toLowerCase(),
    replyToEmail: (parsed.replyToEmail || parsed.senderEmail).toLowerCase(),
    smtpHost: parsed.smtpHost,
    smtpPort: parsed.smtpPort,
    smtpSecure: parsed.smtpSecure,
    smtpUser: parsed.smtpUser,
    encryptedSmtpPassword,
    imapHost: parsed.imapHost || '',
    imapPort: parsed.imapPort,
    imapSecure: parsed.imapSecure,
    imapUser: parsed.imapUser || parsed.smtpUser,
    encryptedImapPassword,
    enabled: parsed.enabled,
    status: parsed.enabled ? 'READY' : 'DISABLED',
    lastTestedAt: null,
    lastSyncAt: existing?.lastSyncAt ?? null,
    lastError: null,
    lastImapUid: existing?.lastImapUid ?? 0,
    sentToday: existing?.sentToday ?? 0,
    sentDate: existing?.sentDate ?? null,
    recentSentCount: existing?.recentSentCount ?? 0,
    recentBounceCount: existing?.recentBounceCount ?? 0,
    circuitOpen: existing?.circuitOpen ?? false,
    circuitReason: existing?.circuitReason ?? null,
    unmatchedSenders: existing?.unmatchedSenders ?? [],
    revision: (existing?.revision ?? 0) + 1,
  };

  await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, RECORD_KEY, next as unknown as Record<string, unknown>);
  await repo.appendAudit(p, {
    action: 'SMTP_MAILBOX_SAVED',
    entityType: 'company',
    entityId: companyId,
    after: { senderEmail: next.senderEmail, smtpHost: next.smtpHost, enabled: next.enabled },
  });
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  return toPublicSmtpMailbox(next, today);
}

export async function testSmtpMailbox(
  repo: Repository,
  env: ServerEnv,
  p: Principal,
  companyId: string,
  transport: SmtpTransport = defaultSmtpTransport,
  inline?: { smtpHost: string; smtpPort: number; smtpSecure: boolean; smtpUser: string; smtpPassword: string },
): Promise<{ ok: boolean; detail: string; mailbox: SmtpMailboxView | null; inlineTested?: boolean }> {
  // 填入即测（BE-05 对称性修复）：body 携带完整连接参数时直接测未保存配置——
  // 不读库、不落库、不改状态，用户不必先保存才能验证密码是否正确。
  if (inline) {
    try {
      await transport.verify({
        host: inline.smtpHost,
        port: inline.smtpPort,
        secure: inline.smtpSecure,
        user: inline.smtpUser,
        password: inline.smtpPassword,
      });
      return {
        ok: true,
        detail: `SMTP 连通验证通过（${inline.smtpHost}:${inline.smtpPort}，未保存配置直测）`,
        mailbox: null,
        inlineTested: true,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(502, 'SMTP_VERIFY_FAILED', `SMTP 连接测试失败：${msg}`);
    }
  }
  const stored = await loadStoredSmtpMailbox(repo, p, companyId);
  if (!stored) throw new AppError(404, 'SMTP_NOT_CONFIGURED', '尚未配置通用 SMTP/IMAP 企业邮箱');
  const password = decryptSecret(env, stored.encryptedSmtpPassword);
  const nowIso = new Date().toISOString();
  try {
    await transport.verify({
      host: stored.smtpHost,
      port: stored.smtpPort,
      secure: stored.smtpSecure,
      user: stored.smtpUser,
      password,
    });
    const updated: StoredSmtpMailbox = { ...stored, status: 'READY', lastTestedAt: nowIso, lastError: null, revision: stored.revision + 1 };
    await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, RECORD_KEY, updated as unknown as Record<string, unknown>);
    const today = businessDate(new Date(), await businessZone(repo, p, companyId));
    return { ok: true, detail: `SMTP 连通验证通过（${stored.smtpHost}:${stored.smtpPort}）`, mailbox: toPublicSmtpMailbox(updated, today) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const updated: StoredSmtpMailbox = { ...stored, status: 'ERROR', lastTestedAt: nowIso, lastError: msg, revision: stored.revision + 1 };
    await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, RECORD_KEY, updated as unknown as Record<string, unknown>);
    throw new AppError(502, 'SMTP_VERIFY_FAILED', `SMTP 连接测试失败：${msg}`);
  }
}

export async function sendViaSmtpMailbox(args: {
  expectedFrom?: string;
  repo: Repository;
  env: ServerEnv;
  principal: Principal;
  companyId: string;
  to: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: MailAttachment[];
  dailySendCap: number;
  warmupEnabled: boolean;
  warmupStartDate?: string;
  bounceThresholdPct: number;
  transport?: SmtpTransport;
}): Promise<{ messageId: string; from: string; sentToday: number; effectiveCap: number }> {
  const { repo, env, principal, companyId } = args;
  const [stored, poolItems] = await Promise.all([
    loadStoredSmtpMailbox(repo, principal, companyId),
    loadStoredSenderPool(repo, principal, companyId),
  ]);
  if (!stored || !stored.enabled || stored.status !== 'READY') {
    throw new AppError(409, 'SMTP_NOT_READY', '通用企业邮箱未启用或尚未配置');
  }
  const today = businessDate(new Date(), await businessZone(repo, principal, companyId));
  const perMailboxCap = effectiveDailySendCap(
    { dailySendCap: args.dailySendCap, warmupEnabled: args.warmupEnabled, warmupStartDate: args.warmupStartDate },
    today,
  );

  type Candidate =
    | {
        kind: 'primary';
        sentToday: number;
        cap: number;
        circuitOpen: boolean;
        circuitReason: string | null;
        senderEmail: string;
        replyToEmail: string;
        displayName: string;
        smtpHost: string;
        smtpPort: number;
        smtpSecure: boolean;
        smtpUser: string;
        encryptedSmtpPassword: string;
        recentSends: Array<{ id: string; to: string; domain: string; at: string; bounced?: boolean }>;
      }
    | {
        kind: 'pool';
        poolIndex: number;
        sentToday: number;
        cap: number;
        circuitOpen: boolean;
        circuitReason: string | null;
        senderEmail: string;
        replyToEmail: string;
        displayName: string;
        smtpHost: string;
        smtpPort: number;
        smtpSecure: boolean;
        smtpUser: string;
        encryptedSmtpPassword: string;
        recentSends: Array<{ id: string; to: string; domain: string; at: string; bounced?: boolean }>;
      };

  const candidates: Candidate[] = [
    {
      kind: 'primary',
      sentToday: stored.sentDate === today ? stored.sentToday : 0,
      cap: perMailboxCap,
      circuitOpen: stored.circuitOpen,
      circuitReason: stored.circuitReason,
      senderEmail: stored.senderEmail,
      replyToEmail: stored.replyToEmail || stored.senderEmail,
      displayName: stored.displayName,
      smtpHost: stored.smtpHost,
      smtpPort: stored.smtpPort,
      smtpSecure: stored.smtpSecure,
      smtpUser: stored.smtpUser,
      encryptedSmtpPassword: stored.encryptedSmtpPassword,
      recentSends: stored.recentSends ?? [],
    },
    ...poolItems
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => item.enabled)
      .map(
        ({ item, idx }): Candidate => ({
          kind: 'pool',
          poolIndex: idx,
          sentToday: item.sentDate === today ? item.sentToday : 0,
          cap: Math.min(item.dailyLimit, perMailboxCap),
          circuitOpen: item.circuitOpen,
          circuitReason: item.circuitReason,
          senderEmail: item.senderEmail,
          replyToEmail: item.replyToEmail || item.senderEmail,
          displayName: item.displayName,
          smtpHost: item.smtpHost,
          smtpPort: item.smtpPort,
          smtpSecure: item.smtpSecure,
          smtpUser: item.smtpUser,
          encryptedSmtpPassword: item.encryptedSmtpPassword,
          recentSends: item.recentSends ?? [],
        }),
      ),
  ];

  const nonCircuit0 = candidates.filter((c) => !c.circuitOpen);
  if (nonCircuit0.length === 0) {
    throw new AppError(409, 'MAIL_CIRCUIT_OPEN', stored.circuitReason || '发信健康熔断已触发，请先核查退信并重置熔断后再发信');
  }

  // 文档 4.3 双维限量：单箱每小时 ≤12 封（按逐封明细滚动一小时窗口）；
  // 同域每小时 ≤2 封（跨全部发件箱汇总——同一收件域无论从哪箱发出都计入）。
  const nowForHourly = new Date();
  const nonCircuit = nonCircuit0.filter((c) => hourlyUsage(c.recentSends, nowForHourly).mailboxCount < HOURLY_MAILBOX_CAP);
  if (nonCircuit.length === 0) {
    throw new AppError(
      429,
      'HOURLY_SEND_CAP_REACHED',
      `全部发件箱均已达每小时 ${HOURLY_MAILBOX_CAP} 封限量（文档 4.3 反封号保护），请稍后再试`,
    );
  }
  const recipientDomain = args.to.split('@')[1]?.trim().toLowerCase() ?? '';
  if (recipientDomain) {
    const allSends = [...(stored.recentSends ?? []), ...poolItems.flatMap((it) => it.recentSends ?? [])];
    const domainCount = hourlyUsage(allSends, nowForHourly).domainCounts.get(recipientDomain) ?? 0;
    if (domainCount >= HOURLY_DOMAIN_CAP) {
      throw new AppError(
        429,
        'DOMAIN_HOURLY_CAP_REACHED',
        `收件域 ${recipientDomain} 一小时内已发 ${domainCount} 封（上限 ${HOURLY_DOMAIN_CAP} 封/小时，文档 4.3 反垃圾保护）——该域暂缓，下一小时窗口自动恢复`,
      );
    }
  }

  const totalSentBefore = candidates.reduce((sum, c) => sum + c.sentToday, 0);
  const effectiveCap = Math.min(
    args.dailySendCap * Math.max(1, nonCircuit.length),
    nonCircuit.reduce((sum, c) => sum + c.cap, 0),
  );

  // 多发件箱轮询防封：自动挑选今日发信量最少的健康发件箱
  const eligible = nonCircuit.filter((c) => c.sentToday < c.cap).sort((a, b) => a.sentToday - b.sentToday);
  const chosen = args.expectedFrom ? eligible.find((c) => c.senderEmail === args.expectedFrom) : eligible[0];
  if (args.expectedFrom && !chosen)
    throw new AppError(409, 'SMTP_SENDER_UNAVAILABLE', '所选邮箱已停用、熔断或达到今日上限。请重新选择发件邮箱。');
  if (!chosen || totalSentBefore >= effectiveCap) {
    throw new AppError(
      429,
      'DAILY_SEND_CAP_REACHED',
      `今日发信已达上限（${totalSentBefore}/${effectiveCap} 封），系统已自动暂缓以保护发件域名信誉`,
    );
  }

  const password = decryptSecret(env, chosen.encryptedSmtpPassword);
  const transport = args.transport ?? defaultSmtpTransport;
  await assertOutboundAllowed(repo, principal);
  const result = await transport.send({
    host: chosen.smtpHost,
    port: chosen.smtpPort,
    secure: chosen.smtpSecure,
    user: chosen.smtpUser,
    password,
    from: chosen.senderEmail,
    fromName: chosen.displayName,
    replyTo: chosen.replyToEmail || chosen.senderEmail,
    to: args.to,
    subject: args.subject,
    body: args.body,
    ...(args.inReplyTo ? { inReplyTo: args.inReplyTo } : {}),
    ...(args.references?.length ? { references: args.references } : {}),
    unsubscribeEmail: chosen.replyToEmail || chosen.senderEmail,
    attachments: args.attachments,
  });

  // The transport already accepted the message. Evidence failure must never trigger a resend.
  await recordRecipient(repo, principal, companyId, result.messageId, args.to).catch(() =>
    console.warn('SMTP 收件凭证保存失败，禁止据此重发'),
  );
  // 在企业级计数器锁内原子累加发信计数，防止多客户并发发送丢失今日计数
  const updatedTotal = await repo.atomic(principal, 'smtp-counter:' + companyId, async () => {
    const freshPrimary = (await loadStoredSmtpMailbox(repo, principal, companyId)) ?? stored;
    const freshPool = await loadStoredSenderPool(repo, principal, companyId);
    if (chosen.kind === 'primary') {
      const prevSentToday = freshPrimary.sentDate === today ? freshPrimary.sentToday : 0;
      const updated: StoredSmtpMailbox = {
        ...freshPrimary,
        status: 'READY',
        lastError: null,
        sentDate: today,
        sentToday: prevSentToday + 1,
        recentSentCount: freshPrimary.recentSentCount + 1,
        recentSends: appendRecentSend(freshPrimary.recentSends, {
          id: result.messageId,
          to: args.to,
          domain: args.to.split('@')[1]?.trim().toLowerCase() ?? '',
          at: new Date().toISOString(),
        }),
        revision: freshPrimary.revision + 1,
      };
      await repo.updateWorkspaceRecord(principal, companyId, RECORD_KIND, RECORD_KEY, updated as unknown as Record<string, unknown>);
      return updated.sentToday + freshPool.filter((it) => it.enabled).reduce((s, it) => s + (it.sentDate === today ? it.sentToday : 0), 0);
    }
    const targetIdx = freshPool.findIndex((it) => it.senderEmail.toLowerCase() === chosen.senderEmail.toLowerCase());
    const idx = targetIdx >= 0 ? targetIdx : chosen.poolIndex;
    const nextPool = freshPool.map((item, i) =>
      i === idx
        ? {
            ...item,
            sentDate: today,
            sentToday: (item.sentDate === today ? item.sentToday : 0) + 1,
            recentSentCount: item.recentSentCount + 1,
            recentSends: appendRecentSend(item.recentSends, {
              id: result.messageId,
              to: args.to,
              domain: args.to.split('@')[1]?.trim().toLowerCase() ?? '',
              at: new Date().toISOString(),
            }),
          }
        : item,
    );
    await repo.updateWorkspaceRecord(principal, companyId, RECORD_KIND, POOL_KEY, { items: nextPool });
    return (
      (freshPrimary.sentDate === today ? freshPrimary.sentToday : 0) +
      nextPool.filter((it) => it.enabled).reduce((s, it) => s + (it.sentDate === today ? it.sentToday : 0), 0)
    );
  });

  return { messageId: result.messageId, from: chosen.senderEmail, sentToday: updatedTotal, effectiveCap };
}

/** 逐封明细环形缓冲容量（文档 4.3 滚动 50 封窗口）。 */
const RECENT_SENDS_CAP = 50;

type RecentSendEntry = { id: string; to: string; domain: string; at: string; bounced?: boolean; bounceReason?: string };

function appendRecentSend(list: RecentSendEntry[] | undefined, entry: RecentSendEntry): RecentSendEntry[] {
  const next = [...(list ?? []), entry];
  return next.length > RECENT_SENDS_CAP ? next.slice(next.length - RECENT_SENDS_CAP) : next;
}

/** 滚动窗口熔断输入：窗口发信量/退信量——窗口即最近 50 封逐封明细。 */
function rollingCounts(
  list: RecentSendEntry[] | undefined,
  fallbackSent: number,
  fallbackBounce: number,
): { sent: number; bounced: number } {
  if (!list || list.length === 0) {
    // 窗口数据尚未积累期的兼容：退化为历史累计口径（仅存在于升级前既有数据）。
    return { sent: fallbackSent, bounced: fallbackBounce };
  }
  return { sent: list.length, bounced: list.filter((e) => e.bounced).length };
}

/** 退信回标：按收件人匹配窗口内最近一封未退信记录，标注退信与原因。返回是否命中。 */
function markRecentBounce(
  list: RecentSendEntry[] | undefined,
  recipient: string,
  reason: string,
): { list: RecentSendEntry[]; hit: boolean } {
  const items = [...(list ?? [])];
  const target = recipient.trim().toLowerCase();
  for (let i = items.length - 1; i >= 0; i--) {
    const entry = items[i]!;
    if (!entry.bounced && entry.to.trim().toLowerCase() === target) {
      items[i] = { ...entry, bounced: true, bounceReason: reason.slice(0, 200) };
      return { list: items, hit: true };
    }
  }
  return { list: items, hit: false };
}

/** 记录一次硬退信并评估是否触发域名保护熔断（兼容主发件箱与多发件箱轮询池）。 */
export async function recordMailboxBounce(
  repo: Repository,
  p: Principal,
  companyId: string,
  thresholdPct: number,
  senderEmail?: string,
  recipientEmail?: string,
  bounceReason?: string,
): Promise<{ tripped: boolean; warning: boolean; bounceRatePct: number; reason?: string; warnReason?: string }> {
  return repo.atomic(p, 'smtp-counter:' + companyId, async () => {
    const stored = await loadStoredSmtpMailbox(repo, p, companyId);
    if (!stored) return { tripped: false, warning: false, bounceRatePct: 0 };
    const pool = await loadStoredSenderPool(repo, p, companyId);
    const normalizedSender = senderEmail?.trim().toLowerCase();
    const poolIdx = normalizedSender ? pool.findIndex((it) => it.senderEmail.toLowerCase() === normalizedSender) : -1;
    const reasonText = bounceReason ?? '硬退信';

    if (poolIdx >= 0) {
      const target = pool[poolIdx]!;
      // 逐封明细回标：退信与原始外发按收件人关联，滚动窗口从此反映真实退信分布。
      const marked = recipientEmail
        ? markRecentBounce(target.recentSends, recipientEmail, reasonText)
        : { list: target.recentSends ?? [], hit: false };
      const nextItemBounces = target.recentBounceCount + 1;
      const windowed = rollingCounts(marked.list, target.recentSentCount, nextItemBounces);
      const itemCheck = evaluateBounceCircuit(windowed.sent, windowed.bounced, thresholdPct);
      const nextPool = pool.map((it, i) =>
        i === poolIdx
          ? {
              ...it,
              recentBounceCount: nextItemBounces,
              ...(recipientEmail ? { recentSends: marked.list } : {}),
              circuitOpen: it.circuitOpen || itemCheck.tripped,
              circuitReason: itemCheck.tripped ? (itemCheck.reason ?? it.circuitReason) : it.circuitReason,
              circuitWarnReason: itemCheck.warning && !itemCheck.tripped ? (itemCheck.warnReason ?? null) : null,
            }
          : it,
      );
      await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, POOL_KEY, { items: nextPool });
      if (itemCheck.tripped) {
        await repo.appendAudit(p, {
          action: 'MAIL_CIRCUIT_TRIPPED',
          entityType: 'company',
          entityId: companyId,
          after: {
            senderEmail: target.senderEmail,
            recentSentCount: target.recentSentCount,
            recentBounceCount: nextItemBounces,
            bounceRatePct: itemCheck.bounceRatePct,
          },
        });
      }
      return itemCheck;
    }

    // 归入主发件箱：退信回标逐封明细，滚动 50 封窗口评估（3% 预警 / 5% 停发该箱）。
    const marked = recipientEmail
      ? markRecentBounce(stored.recentSends, recipientEmail, reasonText)
      : { list: stored.recentSends ?? [], hit: false };
    const nextBounces = stored.recentBounceCount + 1;
    const windowed = rollingCounts(marked.list, stored.recentSentCount, nextBounces);
    const check = evaluateBounceCircuit(windowed.sent, windowed.bounced, thresholdPct);

    const updated: StoredSmtpMailbox = {
      ...stored,
      recentBounceCount: nextBounces,
      ...(recipientEmail ? { recentSends: marked.list } : {}),
      circuitOpen: stored.circuitOpen || check.tripped,
      circuitReason: check.tripped ? (check.reason ?? stored.circuitReason) : stored.circuitReason,
      circuitWarnReason: check.warning && !check.tripped ? (check.warnReason ?? null) : null,
      revision: stored.revision + 1,
    };
    await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, RECORD_KEY, updated as unknown as Record<string, unknown>);
    if (check.tripped) {
      await repo.appendAudit(p, {
        action: 'MAIL_CIRCUIT_TRIPPED',
        entityType: 'company',
        entityId: companyId,
        after: {
          recentSentCount: windowed.sent,
          recentBounceCount: windowed.bounced,
          bounceRatePct: check.bounceRatePct,
        },
      });
    }
    return check;
  });
}

export async function resetMailboxCircuit(repo: Repository, p: Principal, companyId: string): Promise<SmtpMailboxView> {
  return repo.atomic(p, 'smtp-counter:' + companyId, async () => {
    const stored = await loadStoredSmtpMailbox(repo, p, companyId);
    if (!stored) throw new AppError(404, 'SMTP_NOT_CONFIGURED', '尚未配置通用企业邮箱');
    const updated: StoredSmtpMailbox = {
      ...stored,
      circuitOpen: false,
      circuitReason: null,
      recentSentCount: 0,
      recentBounceCount: 0,
      revision: stored.revision + 1,
    };
    await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, RECORD_KEY, updated as unknown as Record<string, unknown>);
    const pool = await loadStoredSenderPool(repo, p, companyId);
    if (pool.length > 0) {
      const resetPool = pool.map((it) => ({
        ...it,
        circuitOpen: false,
        circuitReason: null,
        recentSentCount: 0,
        recentBounceCount: 0,
      }));
      await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, POOL_KEY, { items: resetPool });
    }
    await repo.appendAudit(p, { action: 'MAIL_CIRCUIT_RESET', entityType: 'company', entityId: companyId });
    const today = businessDate(new Date(), await businessZone(repo, p, companyId));
    return toPublicSmtpMailbox(updated, today);
  });
}

const FREE_WEBMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'qq.com',
  '163.com',
  '126.com',
  'sina.com',
  'foxmail.com',
  'aliyun.com',
  'yeah.net',
]);

const AUTOMATED_SENDER_RE =
  /^(?:noreply|no-reply|donotreply|do-not-reply|newsletter|notifications?|alerts?|updates?|billing|support|mailer-daemon|postmaster|daemon|bounce|system|automated|marketing)@/i;

const CCTLD_TO_COUNTRY: Record<string, string> = {
  de: 'DE',
  br: 'BR',
  vn: 'VN',
  my: 'MY',
  uk: 'GB',
  gb: 'GB',
  fr: 'FR',
  es: 'ES',
  it: 'IT',
  nl: 'NL',
  au: 'AU',
  jp: 'JP',
  kr: 'KR',
  in: 'IN',
  mx: 'MX',
  ae: 'AE',
  sa: 'SA',
  tr: 'TR',
  pl: 'PL',
  id: 'ID',
  th: 'TH',
  sg: 'SG',
  ca: 'CA',
  za: 'ZA',
  ar: 'AR',
  cl: 'CL',
  co: 'CO',
  pe: 'PE',
  eg: 'EG',
  ng: 'NG',
  ke: 'KE',
  ma: 'MA',
  pt: 'PT',
  be: 'BE',
  ch: 'CH',
  at: 'AT',
  se: 'SE',
  no: 'NO',
  dk: 'DK',
  fi: 'FI',
  cz: 'CZ',
  gr: 'GR',
  ro: 'RO',
  nz: 'NZ',
  ph: 'PH',
  pk: 'PK',
  bd: 'BD',
  cn: 'CN',
  hk: 'HK',
  tw: 'TW',
};

function inferColdLeadCompany(senderEmail: string): { legalName: string; domain?: string; countryCode: string } {
  const [local = 'buyer', domainRaw = ''] = senderEmail.toLowerCase().split('@');
  const domain = domainRaw.trim();
  const parts = domain.split('.').filter(Boolean);
  const tld = parts.at(-1) ?? '';
  const countryCode = CCTLD_TO_COUNTRY[tld] ?? 'US';
  if (!domain || FREE_WEBMAIL_DOMAINS.has(domain)) {
    const cleanLocal = local.replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    return { legalName: `${cleanLocal || '海外买家'}（主动询盘）`, countryCode };
  }
  const secondLast =
    parts.length >= 3 && ['com', 'co', 'net', 'org', 'ind'].includes(parts[parts.length - 2]!) ? parts[parts.length - 3]! : parts[0]!;
  const title = secondLast.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return { legalName: `${title} (${domain})`, domain, countryCode };
}

/** IMAP 增量同步收件箱：归属已核验客户邮箱、企业同域同事回复、DSN 硬退信通知及陌生买家主动冷询盘自动建档（幂等去重）。 */
export async function syncImapMailbox(
  repo: Repository,
  env: ServerEnv,
  p: Principal,
  companyId: string,
  transport: ImapTransport = defaultImapTransport,
  options?: { autoCaptureColdRfq?: boolean },
): Promise<{
  imported: number;
  skipped: number;
  coldCaptured: number;
  unmatchedSenders: string[];
  importedMessages: Array<{
    messageId: string;
    customerId: string;
    conversationId: string;
    channelId: string;
    text: string;
    subject: string;
    fromAddress: string;
    coldLead?: boolean;
  }>;
}> {
  const stored = await loadStoredSmtpMailbox(repo, p, companyId);
  if (!stored || !stored.enabled || !stored.imapHost) {
    return { imported: 0, skipped: 0, coldCaptured: 0, unmatchedSenders: [], importedMessages: [] };
  }
  const autoCaptureColdRfq = options?.autoCaptureColdRfq ?? true;
  const ownDomain = stored.senderEmail.toLowerCase().split('@')[1] ?? '';
  const password = decryptSecret(env, stored.encryptedImapPassword || stored.encryptedSmtpPassword);
  const fetched = await transport.fetchNew({
    host: stored.imapHost,
    port: stored.imapPort,
    secure: stored.imapSecure,
    user: stored.imapUser || stored.smtpUser,
    password,
    sinceUid: stored.lastImapUid,
    limit: 50,
  });

  const customers = await repo.listCustomers(p, companyId);
  type Target = { customerId: string; channelId: string; ownerUserId: string; primaryEmail: string };
  const emailToTarget = new Map<string, Target | null>();
  const domainToTarget = new Map<string, Target | null>();
  for (const customer of customers) {
    const channels = await repo.listCustomerChannels(p, customer.id);
    for (const ch of channels) {
      if (ch.type !== 'EMAIL' || !['VERIFIED', 'OPERATOR_CONFIRMED'].includes(ch.verificationStatus)) continue;
      const addr = ch.address.trim().toLowerCase();
      const target: Target = { customerId: customer.id, channelId: ch.id, ownerUserId: customer.ownerUserId, primaryEmail: addr };
      if (emailToTarget.has(addr)) {
        emailToTarget.set(addr, null);
      } else {
        emailToTarget.set(addr, target);
      }
      const dom = addr.split('@')[1];
      if (dom && !FREE_WEBMAIL_DOMAINS.has(dom)) {
        const existingDom = domainToTarget.get(dom);
        if (existingDom === undefined) domainToTarget.set(dom, target);
        else if (existingDom !== null && existingDom.customerId !== customer.id) domainToTarget.set(dom, null);
      }
    }
  }

  let imported = 0;
  let skipped = 0;
  let coldCaptured = 0;
  const unmatchedCounts = new Map<string, number>((stored.unmatchedSenders ?? []).map((s) => [s.address, s.count]));
  const unmatchedMessagesById = new Map<string, StoredUnmatchedImapMessage>((stored.unmatchedMessages ?? []).map((m) => [m.messageId, m]));
  const batchUnmatched = new Set<string>();
  const importedMessages: Array<{
    messageId: string;
    customerId: string;
    conversationId: string;
    channelId: string;
    text: string;
    subject: string;
    fromAddress: string;
    coldLead?: boolean;
  }> = [];
  const candidateRefs = fetched.messages.map((m) => `imap:${m.messageId}`);
  const existingRefs = candidateRefs.length ? await repo.existingMessageReferences(p, companyId, candidateRefs) : new Set<string>();

  for (const mail of fetched.messages) {
    const sender = mail.fromAddress.toLowerCase();
    const extRef = `imap:${mail.messageId}`;
    if (existingRefs.has(extRef)) {
      skipped++;
      continue;
    }
    if (mail.deliveryReport) {
      const { recipient, reference, action } = mail.deliveryReport;
      if (action === 'delivered' && recipient && reference && emailToTarget.get(recipient) && BOUNCE_SENDER_RE.test(sender)) {
        await recordDeliveryReport(repo, p, companyId, recipient, reference, mail.receivedAt).catch(() =>
          console.warn('收件服务器回执保存失败，未更新送达证据'),
        );
      }
      skipped++;
      continue;
    }
    let target = emailToTarget.get(sender) ?? null;
    let matchNote = '';
    let isColdLead = false;

    // 1. 识别 mailer-daemon / postmaster 硬退信，反查退信指向的客户收件邮箱
    const isBounceMail = Boolean(mail.isBounce) || BOUNCE_SENDER_RE.test(sender) || BOUNCE_BODY_RE.test(`${mail.subject}\n${mail.text}`);
    if (mail.automated && !isBounceMail && !target) {
      skipped++;
      continue;
    }
    if (!target && isBounceMail) {
      const candidateEmails = new Set<string>();
      if (mail.bounceRecipient) candidateEmails.add(mail.bounceRecipient.toLowerCase());
      for (const m of `${mail.subject}\n${mail.text}`.matchAll(/\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12})\b/gi)) {
        const found = m[1]!.toLowerCase();
        if (found !== sender && found !== stored.senderEmail.toLowerCase()) candidateEmails.add(found);
      }
      for (const addr of candidateEmails) {
        const hit = emailToTarget.get(addr);
        if (hit) {
          target = hit;
          matchNote = `[Delivery Status Notification / 系统退信通知，原收件人 ${addr}]\n`;
          break;
        }
      }
    }

    // 2. 同企业域名唯一客户同事回复归属（排除公共免费邮箱域名）
    if (!target && !isBounceMail && !emailToTarget.has(sender)) {
      const senderDomain = sender.split('@')[1];
      if (senderDomain && !FREE_WEBMAIL_DOMAINS.has(senderDomain)) {
        const domTarget = domainToTarget.get(senderDomain);
        if (domTarget) {
          const colleague = await repo.createCustomerChannel(p, {
            companyId,
            customerId: domTarget.customerId,
            contactId: null,
            type: 'EMAIL',
            scope: 'CONTACT',
            address: sender,
            displayName: '同域来信人，身份待核实',
            verificationStatus: 'UNVERIFIED',
            sourceUrl: null,
          });
          target = { ...domTarget, channelId: colleague.id, primaryEmail: sender };
          emailToTarget.set(sender, target);
          matchNote = `[同企业同事发来回复：${sender}]\n`;
        }
      }
    }

    // 3. 陌生买家主动来询盘自动建档（过滤系统/本方域名，仅对 RFQ / 要目录规格书高价值来信建档）
    if (
      !target &&
      !emailToTarget.has(sender) &&
      domainToTarget.get(sender.split('@')[1] ?? '') !== null &&
      autoCaptureColdRfq &&
      !isBounceMail &&
      !AUTOMATED_SENDER_RE.test(sender)
    ) {
      const senderDomain = sender.split('@')[1] ?? '';
      if (senderDomain && senderDomain !== ownDomain) {
        const intent = classifyInboundIntent(`${mail.subject}\n${mail.text}`);
        if (intent.intent === 'RFQ_INQUIRY' || intent.intent === 'CATALOG_INQUIRY') {
          const inferred = inferColdLeadCompany(sender);
          const intakeItems = await repo.createCustomerIntake(
            p,
            companyId,
            [
              {
                legalName: inferred.legalName,
                countryCode: inferred.countryCode,
                ...(inferred.domain ? { domain: inferred.domain } : {}),
                buyerType: '主动来询买家',
                contact: sender.split('@')[0] || '采购联系人',
                role: '主动询盘发件人',
                email: sender,
                source: '主动冷询盘（IMAP自动捕获）',
                note: `首次来信主题：${mail.subject || '无主题'}`,
              },
            ],
            false,
          );
          const createdId = intakeItems[0]?.customerId;
          if (createdId) {
            const createdCustomer = await repo.getCustomer(p, createdId);
            const contactId = createdCustomer?.contacts.find((c) => c.email?.toLowerCase() === sender)?.id ?? null;
            const channel = await repo.createCustomerChannel(p, {
              companyId,
              customerId: createdId,
              contactId,
              type: 'EMAIL',
              scope: 'CONTACT',
              address: sender,
              displayName: `${inferred.legalName}（主动询盘）`,
              verificationStatus: 'UNVERIFIED',
              sourceUrl: null,
            });
            if (intakeItems[0]?.action === 'CREATE')
              await repo.updateCustomer(p, createdId, {
                status: 'VERIFYING',
                tags: ['主动冷询盘', '待核实主体'],
                nextAction: '核实主动询盘买家并优先回复报价',
              });
            target = { customerId: createdId, channelId: channel.id, ownerUserId: p.userId, primaryEmail: sender };
            emailToTarget.set(sender, target);
            if (inferred.domain && !FREE_WEBMAIL_DOMAINS.has(inferred.domain)) {
              domainToTarget.set(inferred.domain, target);
            }
            matchNote = `[陌生买家主动来询盘 · 系统自动建档：${sender}]\n`;
            isColdLead = true;
            coldCaptured++;
            await repo.appendAudit(p, {
              action: 'INBOUND_COLD_RFQ_CAPTURED',
              entityType: 'customer',
              entityId: createdId,
              after: { fromAddress: sender, intent: intent.intent, subject: mail.subject },
            });
          }
        }
      }
    }

    if (!target) {
      batchUnmatched.add(sender);
      unmatchedCounts.set(sender, (unmatchedCounts.get(sender) ?? 0) + 1);
      if (!isBounceMail && !unmatchedMessagesById.has(mail.messageId)) {
        unmatchedMessagesById.set(mail.messageId, {
          uid: mail.uid,
          messageId: mail.messageId,
          fromAddress: sender,
          subject: (mail.subject || '').slice(0, 300),
          text: (mail.text || '').slice(0, 4000),
          receivedAt: mail.receivedAt,
        });
      }
      skipped++;
      continue;
    }
    const conversation = await repo.ensureConversation(p, companyId, target.customerId);
    if (mail.automated && !isBounceMail) matchNote = '[自动回复，未确认人工阅读]\n';
    const originalText = `${matchNote}${mail.subject ? `Subject: ${mail.subject}\n\n${mail.text}` : mail.text}`;
    const saved = await repo.createConversationMessage(p, {
      companyId,
      conversationId: conversation.id,
      customerId: target.customerId,
      channelId: target.channelId,
      channelType: 'EMAIL',
      direction: 'INBOUND',
      origin: 'IMAP_SYNC',
      originalText,
      chineseText: originalText,
      externalReference: extRef,
      occurredAt: mail.receivedAt,
    });
    if (saved) {
      if (!isBounceMail && !mail.automated && mail.inReplyTo)
        await recordThreadHeader(repo, p, saved, sender, mail.inReplyTo).catch(() => console.warn('IMAP 回信凭证保存失败，按未核验处理'));
      existingRefs.add(extRef);
      imported++;
      if (mail.automated && !isBounceMail) continue;
      importedMessages.push({
        messageId: saved.id,
        customerId: target.customerId,
        conversationId: conversation.id,
        channelId: target.channelId,
        text: originalText,
        subject: mail.subject,
        fromAddress: mail.fromAddress,
        ...(isColdLead ? { coldLead: true } : {}),
      });
    } else {
      skipped++;
    }
  }

  const unmatchedList = [...unmatchedCounts.entries()]
    .map(([address, count]) => ({ address, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 30);
  const unmatchedMessages = [...unmatchedMessagesById.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 50);

  const updated: StoredSmtpMailbox = {
    ...stored,
    lastImapUid: Math.max(stored.lastImapUid, fetched.lastUid),
    lastSyncAt: new Date().toISOString(),
    lastError: null,
    unmatchedSenders: unmatchedList,
    unmatchedMessages,
    revision: stored.revision + 1,
  };
  await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, RECORD_KEY, updated as unknown as Record<string, unknown>);
  return { imported, skipped, coldCaptured, unmatchedSenders: [...batchUnmatched], importedMessages };
}

/* ---------- 多发件箱轮询池（Mailbox Rotation Pool）与通用发信域名 DNS 体检 ---------- */

async function loadStoredSenderPool(repo: Repository, p: Principal, companyId: string): Promise<StoredPoolSender[]> {
  const rows = await repo.listWorkspaceRecords(p, companyId, RECORD_KIND, POOL_KEY);
  const raw = rows.find((r) => r.recordKey === POOL_KEY)?.data?.['items'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is StoredPoolSender =>
    Boolean(item && typeof item === 'object' && typeof (item as StoredPoolSender).id === 'string'),
  );
}

function toPublicPoolItem(item: StoredPoolSender, today: string): SmtpSenderPoolView {
  return {
    id: item.id,
    displayName: item.displayName,
    senderEmail: item.senderEmail,
    replyToEmail: item.replyToEmail,
    smtpHost: item.smtpHost,
    smtpPort: item.smtpPort,
    smtpSecure: item.smtpSecure,
    smtpUser: item.smtpUser,
    hasSmtpPassword: Boolean(item.encryptedSmtpPassword),
    dailyLimit: item.dailyLimit,
    enabled: item.enabled,
    sentToday: item.sentDate === today ? item.sentToday : 0,
    recentSentCount: item.recentSentCount,
    recentBounceCount: item.recentBounceCount,
    circuitOpen: item.circuitOpen,
    circuitReason: item.circuitReason,
  };
}

export async function listSmtpSenderPool(repo: Repository, p: Principal, companyId: string): Promise<SmtpSenderPoolView[]> {
  const [items, today] = await Promise.all([
    loadStoredSenderPool(repo, p, companyId),
    businessZone(repo, p, companyId).then((z) => businessDate(new Date(), z)),
  ]);
  return items.map((item) => toPublicPoolItem(item, today));
}

export async function upsertSmtpSenderPoolItem(
  repo: Repository,
  env: ServerEnv,
  p: Principal,
  companyId: string,
  rawInput: unknown,
): Promise<SmtpSenderPoolView[]> {
  const parsed = smtpSenderPoolItemSchema.parse(rawInput);
  const existingList = await loadStoredSenderPool(repo, p, companyId);
  const matchIdx = existingList.findIndex(
    (it) => (parsed.id && it.id === parsed.id) || it.senderEmail.toLowerCase() === parsed.senderEmail.toLowerCase(),
  );
  if (matchIdx < 0 && existingList.length >= 10) {
    throw new AppError(400, 'SENDER_POOL_LIMIT', '单个企业最多配置 10 个备用发件箱');
  }
  const prev = matchIdx >= 0 ? existingList[matchIdx]! : undefined;
  const encryptedSmtpPassword = parsed.smtpPassword ? encryptSecret(env, parsed.smtpPassword) : (prev?.encryptedSmtpPassword ?? '');
  if (!encryptedSmtpPassword) {
    throw new AppError(400, 'SMTP_PASSWORD_REQUIRED', '新增备用发件箱必须填写 SMTP 密码或客户端授权码');
  }
  const nextItem: StoredPoolSender = {
    id: prev?.id ?? parsed.id ?? createHash('sha256').update(`${companyId}:${parsed.senderEmail.toLowerCase()}`).digest('hex').slice(0, 12),
    displayName: parsed.displayName,
    senderEmail: parsed.senderEmail.toLowerCase(),
    replyToEmail: (parsed.replyToEmail || parsed.senderEmail).toLowerCase(),
    smtpHost: parsed.smtpHost,
    smtpPort: parsed.smtpPort,
    smtpSecure: parsed.smtpSecure,
    smtpUser: parsed.smtpUser,
    encryptedSmtpPassword,
    dailyLimit: parsed.dailyLimit,
    enabled: parsed.enabled,
    sentToday: prev?.sentToday ?? 0,
    sentDate: prev?.sentDate ?? null,
    recentSentCount: prev?.recentSentCount ?? 0,
    recentBounceCount: prev?.recentBounceCount ?? 0,
    circuitOpen: prev?.circuitOpen ?? false,
    circuitReason: prev?.circuitReason ?? null,
  };
  const nextList = matchIdx >= 0 ? existingList.map((it, i) => (i === matchIdx ? nextItem : it)) : [...existingList, nextItem];
  await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, POOL_KEY, { items: nextList });
  await repo.appendAudit(p, {
    action: 'SMTP_SENDER_POOL_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { senderEmail: nextItem.senderEmail, totalPool: nextList.length },
  });
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  return nextList.map((item) => toPublicPoolItem(item, today));
}

export async function deleteSmtpSenderPoolItem(
  repo: Repository,
  p: Principal,
  companyId: string,
  senderId: string,
): Promise<SmtpSenderPoolView[]> {
  const existingList = await loadStoredSenderPool(repo, p, companyId);
  const nextList = existingList.filter((it) => it.id !== senderId);
  await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, POOL_KEY, { items: nextList });
  await repo.appendAudit(p, {
    action: 'SMTP_SENDER_POOL_REMOVED',
    entityType: 'company',
    entityId: companyId,
    after: { senderId, totalPool: nextList.length },
  });
  const today = businessDate(new Date(), await businessZone(repo, p, companyId));
  return nextList.map((item) => toPublicPoolItem(item, today));
}

export async function inspectSmtpDomainDns(
  domainRaw: string,
  options?: { dkimSelector?: string; resolver?: DnsHealthResolver },
): Promise<SmtpDnsReport> {
  const domain = domainRaw.trim().toLowerCase().replace(/^.*@/, '');
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(domain)) {
    throw new AppError(400, 'INVALID_MAIL_DOMAIN', '发件邮箱域名格式无效，无法执行 DNS 体检');
  }
  const resolver: DnsHealthResolver = options?.resolver ?? nodeDns;
  const DNS_TIMEOUT_MS = 4_000;
  const withDnsTimeout = async <T>(promise: Promise<T>, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback), DNS_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      return fallback;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const safeTxt = async (name: string): Promise<string[]> =>
    withDnsTimeout(
      resolver.resolveTxt(name).then((rows) => rows.map((parts) => parts.join(''))),
      [],
    );
  const safeMx = async (name: string): Promise<Array<{ exchange: string; priority: number }>> =>
    withDnsTimeout(resolver.resolveMx(name), []);

  const selectors = [
    ...(options?.dkimSelector ? [options.dkimSelector.trim().toLowerCase()] : []),
    'default',
    'selector1',
    'selector2',
    'google',
    'mail',
    'dkim',
    's1',
    'zmail',
    'qiye',
  ];
  const uniqueSelectors = [...new Set(selectors.filter(Boolean))];

  const [mx, rootTxt, dmarcTxt, dkimProbe] = await Promise.all([
    safeMx(domain),
    safeTxt(domain),
    safeTxt(`_dmarc.${domain}`),
    Promise.all(
      uniqueSelectors.map(async (sel) => ({
        selector: sel,
        records: await safeTxt(`${sel}._domainkey.${domain}`),
      })),
    ),
  ]);

  const spf = rootTxt.find((t) => /^v=spf1\b/i.test(t.trim()));
  const dmarc = dmarcTxt.find((t) => /^v=dmarc1\b/i.test(t.trim()));
  const matchedDkim = dkimProbe.find((probe) => probe.records.some((r) => /\bv=dkim1\b/i.test(r) || /\bp=[a-z0-9+/=]{16,}/i.test(r)));

  const checks: SmtpDnsCheckItem[] = [
    {
      code: 'MX',
      label: '收信记录（MX）',
      status: mx.length > 0 ? 'PASS' : 'FAIL',
      detail: mx.length > 0 ? `已检测到 ${mx.length} 条有效 MX 收信服务器，客户回信可正常投递` : '未检测到 MX 记录，海外客户回复可能退信',
      value:
        mx
          .slice(0, 3)
          .map((m) => `${m.priority} ${m.exchange}`)
          .join(', ') || null,
    },
    {
      code: 'SPF',
      label: '发信身份授权（SPF）',
      status: spf ? 'PASS' : 'FAIL',
      detail: spf
        ? '已配置 SPF 记录，收件方邮局可验证我方发信服务器身份'
        : '未检测到 v=spf1 记录！直接冷发极易进入 Gmail/Outlook 垃圾箱，请先在域名解析商添加企业邮提供的 SPF TXT 记录',
      value: spf ?? null,
    },
    {
      code: 'DKIM',
      label: '数字签名（DKIM）',
      status: matchedDkim ? 'PASS' : 'WARN',
      detail: matchedDkim
        ? `已检测到 DKIM 签名（selector: ${matchedDkim.selector}），邮件可信度高`
        : '常见选择器未检测到 DKIM 签名；若已在企业邮后台使用自定义选择器请忽略，否则建议开启 DKIM 签名提升进箱率',
      value: matchedDkim ? `${matchedDkim.selector}._domainkey.${domain}` : null,
    },
    {
      code: 'DMARC',
      label: '反仿冒策略（DMARC）',
      status: dmarc ? 'PASS' : 'WARN',
      detail: dmarc
        ? '已配置 DMARC 策略，符合 Gmail/Yahoo 批量发信新规'
        : '尚未配置 _dmarc TXT 记录（建议至少添加 v=DMARC1; p=none;），未配置易被 Gmail/Yahoo 限流',
      value: dmarc ?? null,
    },
  ];

  const failCount = checks.filter((c) => c.status === 'FAIL').length;
  const warnCount = checks.filter((c) => c.status === 'WARN').length;
  const score: SmtpDnsReport['score'] = failCount > 0 ? 'RISK' : warnCount > 0 ? 'WARN' : 'GOOD';
  const summary =
    score === 'GOOD'
      ? `域名 ${domain} 的 MX / SPF / DKIM / DMARC 全部通过，具备高进箱率发信条件。`
      : score === 'WARN'
        ? `域名 ${domain} 基础收发可用，但仍有 ${warnCount} 项进箱加分项（DKIM/DMARC）待完善，建议先开小流量预热。`
        : `域名 ${domain} 存在 ${failCount} 项关键缺失（MX/SPF），直接冷发极易进垃圾箱，请先按提示补齐域名解析。`;

  return { domain, score, summary, checkedAt: new Date().toISOString(), checks };
}

/** 从历史往来提取邮件线程头（In-Reply-To / References），让跟进与回复在买家邮箱中归入同一会话串。 */
export function extractMailThreadHeaders(messages: Array<{ externalReference?: string | null; channelType?: string }>): {
  inReplyTo?: string;
  references?: string[];
} {
  const refs: string[] = [];
  for (const m of messages) {
    if (m.channelType && m.channelType !== 'EMAIL') continue;
    const raw = m.externalReference?.trim();
    if (!raw) continue;
    const match = raw.match(/^(?:smtp|imap):(.+)$/i);
    const id = (match ? match[1]! : raw.includes('@') ? raw : '').replace(/^<|>$/g, '').trim();
    if (id && !refs.includes(id)) refs.push(id);
  }
  if (!refs.length) return {};
  return { inReplyTo: refs.at(-1)!, references: refs.slice(-8) };
}

export type UnifiedMailStats = {
  sentToday: number;
  sentDate: string | null;
  recentSentCount: number;
  recentBounceCount: number;
  circuitOpen: boolean;
  circuitReason: string | null;
  circuitWarnReason?: string | null;
  recentSends?: Array<{ id: string; to: string; domain: string; at: string; bounced?: boolean; bounceReason?: string }>;
};

const STATS_KIND = RECORD_KIND;
const STATS_KEY = 'delivery-stats';

export async function loadUnifiedMailStats(repo: Repository, p: Principal, companyId: string, today: string): Promise<UnifiedMailStats> {
  const rows = await repo.listWorkspaceRecords(p, companyId, STATS_KIND, STATS_KEY);
  const row = rows.find((r) => r.recordKey === STATS_KEY)?.data;
  const sentDate = typeof row?.['sentDate'] === 'string' ? (row['sentDate'] as string) : null;
  return {
    sentToday: sentDate === today ? Number(row?.['sentToday'] ?? 0) : 0,
    sentDate,
    recentSentCount: Number(row?.['recentSentCount'] ?? 0),
    recentBounceCount: Number(row?.['recentBounceCount'] ?? 0),
    circuitOpen: Boolean(row?.['circuitOpen'] ?? false),
    circuitReason: typeof row?.['circuitReason'] === 'string' ? (row['circuitReason'] as string) : null,
  };
}

/** 统一记录所有通道（含 Zoho）发信量，用于仪表盘统计与跨通道日上限护栏。 */
export async function recordUnifiedMailSend(
  repo: Repository,
  p: Principal,
  companyId: string,
  today: string,
  sendDetail?: { messageId: string; to: string },
): Promise<UnifiedMailStats> {
  const prev = await loadUnifiedMailStats(repo, p, companyId, today);
  const next: UnifiedMailStats = {
    sentToday: prev.sentToday + 1,
    sentDate: today,
    recentSentCount: prev.recentSentCount + 1,
    recentBounceCount: prev.recentBounceCount,
    circuitOpen: prev.circuitOpen,
    circuitReason: prev.circuitReason,
    ...(sendDetail
      ? {
          recentSends: appendRecentSend(prev.recentSends, {
            id: sendDetail.messageId,
            to: sendDetail.to,
            domain: sendDetail.to.split('@')[1]?.trim().toLowerCase() ?? '',
            at: new Date().toISOString(),
          }),
        }
      : {}),
  };
  await repo.updateWorkspaceRecord(p, companyId, STATS_KIND, STATS_KEY, next as unknown as Record<string, unknown>);
  return next;
}

/** 统一记录跨通道（含 Zoho）硬退信并评估熔断。 */
export async function recordUnifiedMailBounce(
  repo: Repository,
  p: Principal,
  companyId: string,
  thresholdPct: number,
  today: string,
  senderEmail?: string,
  recipientEmail?: string,
  bounceReason?: string,
): Promise<{ tripped: boolean; warning: boolean; bounceRatePct: number; reason?: string; warnReason?: string }> {
  // 与 resolveMailTransport / getAutopilotDashboard 保持同一通道优先级：Zoho 已连接时退信计入 unifiedStats，否则若 SMTP 启用则计入 SMTP 主邮箱/轮询池
  const zoho = await repo.getEmailConnection(p, companyId).catch(() => null);
  const smtp = await loadStoredSmtpMailbox(repo, p, companyId);
  if (zoho?.status !== 'CONNECTED' && smtp?.enabled && smtp.status !== 'DISABLED') {
    return recordMailboxBounce(repo, p, companyId, thresholdPct, senderEmail, recipientEmail, bounceReason);
  }
  const prev = await loadUnifiedMailStats(repo, p, companyId, today);
  const reasonText = bounceReason ?? '硬退信';
  const marked = recipientEmail
    ? markRecentBounce(prev.recentSends, recipientEmail, reasonText)
    : { list: prev.recentSends ?? [], hit: false };
  const nextBounces = prev.recentBounceCount + 1;
  const windowed = rollingCounts(marked.list, prev.recentSentCount, nextBounces);
  const check = evaluateBounceCircuit(windowed.sent, windowed.bounced, thresholdPct);
  const next: UnifiedMailStats = {
    ...prev,
    recentBounceCount: nextBounces,
    ...(recipientEmail ? { recentSends: marked.list } : {}),
    circuitOpen: prev.circuitOpen || check.tripped,
    circuitReason: check.tripped ? (check.reason ?? prev.circuitReason) : prev.circuitReason,
    circuitWarnReason: check.warning && !check.tripped ? (check.warnReason ?? null) : null,
  };
  await repo.updateWorkspaceRecord(p, companyId, STATS_KIND, STATS_KEY, next as unknown as Record<string, unknown>);
  if (check.tripped) {
    await repo.appendAudit(p, {
      action: 'MAIL_CIRCUIT_TRIPPED',
      entityType: 'company',
      entityId: companyId,
      after: { recentSentCount: next.recentSentCount, recentBounceCount: nextBounces, bounceRatePct: check.bounceRatePct },
    });
  }
  return check;
}

export async function resetUnifiedMailCircuit(repo: Repository, p: Principal, companyId: string): Promise<void> {
  const rows = await repo.listWorkspaceRecords(p, companyId, STATS_KIND, STATS_KEY);
  if (!rows.length) return;
  await repo.updateWorkspaceRecord(p, companyId, STATS_KIND, STATS_KEY, {
    sentToday: 0,
    sentDate: null,
    recentSentCount: 0,
    recentBounceCount: 0,
    circuitOpen: false,
    circuitReason: null,
  });
}
