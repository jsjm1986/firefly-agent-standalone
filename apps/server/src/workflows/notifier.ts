import { assertOutboundAllowed } from '../mail/outbound-guard.js';
/**
 * 离屏主动推送与每日托管战报引擎。
 *
 * 支持企业微信（WeCom）、飞书（Feishu）、钉钉（DingTalk）、ntfy、通用 Webhook 与汇总邮件。
 * 所有外部 HTTP Webhook 发送前均执行 SSRF 公网地址校验（测试可注入 fetchFn）。
 */
import {
  AppError,
  notificationChannelSchema,
  type AutopilotCycleSummary,
  type NotificationChannelConfig,
  type Principal,
} from '@firefly/shared';
import { assertPublicHttpUrl } from '@firefly/domain';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { defaultSmtpTransport, sendViaSmtpMailbox, type SmtpTransport } from '../mail/smtp-imap.js';

const RECORD_KIND = 'NOTIFICATION_CHANNEL';
const RECORD_KEY = 'primary';

export type NotificationPayload = {
  title: string;
  body: string;
  severity: 'INFO' | 'HIGH' | 'CRITICAL';
  linkPath?: string;
};

export async function getNotificationConfig(repo: Repository, p: Principal, companyId: string): Promise<NotificationChannelConfig> {
  const rows = await repo.listWorkspaceRecords(p, companyId, RECORD_KIND, RECORD_KEY);
  const row = rows.find((r) => r.recordKey === RECORD_KEY);
  return notificationChannelSchema.parse(row?.data ?? {});
}

export async function saveNotificationConfig(
  repo: Repository,
  p: Principal,
  companyId: string,
  raw: unknown,
): Promise<NotificationChannelConfig> {
  const parsed = notificationChannelSchema.parse(raw);
  if (parsed.enabled) {
    if (parsed.provider === 'EMAIL') {
      if (!parsed.emailRecipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsed.emailRecipient)) {
        throw new AppError(400, 'NOTIFICATION_EMAIL_REQUIRED', '启用邮件推送通知时，请填写有效的接收邮箱地址');
      }
    } else {
      if (!parsed.webhookUrl) {
        throw new AppError(400, 'NOTIFICATION_WEBHOOK_REQUIRED', '启用群机器人或 Webhook 通知时，请填写有效的 Webhook 地址');
      }
      await assertPublicHttpUrl(new URL(parsed.webhookUrl));
    }
  }
  await repo.updateWorkspaceRecord(p, companyId, RECORD_KIND, RECORD_KEY, parsed as unknown as Record<string, unknown>);
  await repo.appendAudit(p, {
    action: 'NOTIFICATION_CHANNEL_SAVED',
    entityType: 'company',
    entityId: companyId,
    after: { enabled: parsed.enabled, provider: parsed.provider },
  });
  return parsed;
}

function buildWebhookRequest(
  config: NotificationChannelConfig,
  payload: NotificationPayload,
  appUrl?: string,
): {
  headers: Record<string, string>;
  body: string;
} {
  const fullLink = payload.linkPath && appUrl ? `${appUrl.replace(/\/$/, '')}${payload.linkPath}` : '';
  const textWithLink = fullLink ? `${payload.body}\n\n直达处理：${fullLink}` : payload.body;

  if (config.provider === 'WECOM') {
    return {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { content: `### ${payload.title}\n${textWithLink}` },
      }),
    };
  }
  if (config.provider === 'FEISHU') {
    return {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'text',
        content: { text: `【${payload.title}】\n${textWithLink}` },
      }),
    };
  }
  if (config.provider === 'DINGTALK') {
    return {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { title: payload.title, text: `### ${payload.title}\n\n${textWithLink}` },
      }),
    };
  }
  if (config.provider === 'NTFY') {
    return {
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'X-Title': encodeURIComponent(payload.title),
        'X-Priority': payload.severity === 'CRITICAL' ? '5' : payload.severity === 'HIGH' ? '4' : '3',
      },
      body: textWithLink,
    };
  }
  return {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: payload.title,
      body: payload.body,
      severity: payload.severity,
      ...(fullLink ? { url: fullLink } : {}),
      sentAt: new Date().toISOString(),
    }),
  };
}

export async function dispatchNotification(args: {
  repo: Repository;
  env: ServerEnv;
  principal: Principal;
  companyId: string;
  payload: NotificationPayload;
  forceTest?: boolean;
  fetchFn?: typeof fetch;
  smtpTransport?: SmtpTransport;
}): Promise<{ delivered: boolean; detail: string }> {
  const config = await getNotificationConfig(args.repo, args.principal, args.companyId);
  if (!config.enabled && !args.forceTest) {
    return { delivered: false, detail: '未启用推送通知' };
  }

  if (config.provider === 'EMAIL') {
    if (!config.emailRecipient) return { delivered: false, detail: '未填写接收通知邮箱' };
    try {
      await sendViaSmtpMailbox({
        repo: args.repo,
        env: args.env,
        principal: args.principal,
        companyId: args.companyId,
        to: config.emailRecipient,
        subject: `[萤火外贸托管] ${args.payload.title}`,
        body: args.payload.body,
        dailySendCap: 300,
        warmupEnabled: false,
        bounceThresholdPct: 30,
        transport: args.smtpTransport ?? defaultSmtpTransport,
      });
      return { delivered: true, detail: `已发送邮件通知至 ${config.emailRecipient}` };
    } catch (err) {
      return { delivered: false, detail: err instanceof Error ? err.message : '邮件通知发送失败' };
    }
  }

  if (!config.webhookUrl) return { delivered: false, detail: '未填写推送 Webhook 地址' };
  if (!args.fetchFn) {
    await assertPublicHttpUrl(new URL(config.webhookUrl));
  }
  await assertOutboundAllowed(args.repo, args.principal);
  const req = buildWebhookRequest(config, args.payload, args.env.PUBLIC_APP_URL);
  const fetcher = args.fetchFn ?? fetch;
  try {
    const res = await fetcher(config.webhookUrl, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { delivered: false, detail: `推送通道返回异常状态码 ${res.status}` };
    return { delivered: true, detail: `已通过 ${config.provider} 成功推送通知` };
  } catch (err) {
    return { delivered: false, detail: err instanceof Error ? err.message : '推送请求超时或失败' };
  }
}

export async function notifyRfqAlert(args: {
  repo: Repository;
  env: ServerEnv;
  principal: Principal;
  companyId: string;
  customerName: string;
  countryCode: string;
  summary: string;
  estimatedTotal?: string | null;
  currency?: string;
  fetchFn?: typeof fetch;
  smtpTransport?: SmtpTransport;
}): Promise<void> {
  const cfg = await getNotificationConfig(args.repo, args.principal, args.companyId);
  if (!cfg.enabled || !cfg.notifyOnRfq) return;
  const quoteLine = args.estimatedTotal ? `\n- 自动预填基准试算：${args.currency ?? 'USD'} ${args.estimatedTotal}（待您确认）` : '';
  await dispatchNotification({
    repo: args.repo,
    env: args.env,
    principal: args.principal,
    companyId: args.companyId,
    payload: {
      title: `收到高意向询盘 · ${args.customerName}`,
      body: `- 客户：${args.customerName}（${args.countryCode}）\n- 摘要：${args.summary}${quoteLine}\n- 状态：已自动整理商机评估与回复草稿，等待您拍板确认。`,
      severity: 'HIGH',
      linkPath: `/?company=${encodeURIComponent(args.companyId)}`,
    },
    fetchFn: args.fetchFn,
    smtpTransport: args.smtpTransport,
  });
}

export async function notifyCircuitBreakAlert(args: {
  repo: Repository;
  env: ServerEnv;
  principal: Principal;
  companyId: string;
  reason: string;
  fetchFn?: typeof fetch;
  smtpTransport?: SmtpTransport;
}): Promise<void> {
  const cfg = await getNotificationConfig(args.repo, args.principal, args.companyId);
  if (!cfg.enabled || !cfg.notifyOnCircuitBreak) return;
  await dispatchNotification({
    repo: args.repo,
    env: args.env,
    principal: args.principal,
    companyId: args.companyId,
    payload: {
      title: '发信健康熔断告警 · 已自动暂停外发',
      body: `${args.reason}\n请尽快进入「托管设置 → 邮箱与发信」核查退信列表，处理完毕后重置熔断开关。`,
      severity: 'CRITICAL',
      linkPath: `/settings?tab=mail&company=${encodeURIComponent(args.companyId)}`,
    },
    fetchFn: args.fetchFn,
    smtpTransport: args.smtpTransport,
  });
}

export async function sendDailyAutopilotDigest(args: {
  repo: Repository;
  env: ServerEnv;
  principal: Principal;
  companyId: string;
  companyName: string;
  summary: AutopilotCycleSummary;
  pendingApprovalCount: number;
  fetchFn?: typeof fetch;
  smtpTransport?: SmtpTransport;
}): Promise<{ delivered: boolean; detail: string }> {
  const cfg = await getNotificationConfig(args.repo, args.principal, args.companyId);
  if (!cfg.enabled || !cfg.notifyDailyDigest) return { delivered: false, detail: '未开启每日战报推送' };
  const body = [
    `企业：${args.companyName}`,
    `- 同步客户来信：${args.summary.syncedInbound} 封`,
    `- 自动补全并入池买家：${args.summary.autoImported} 家（补全 ${args.summary.autoEnriched} 家）`,
    `- 推进多步开发序列：${args.summary.sequencesAdvanced} 条`,
    `- 自动外发邮件：${args.summary.autoSent} 封`,
    `- 今日待您拍板批示：${args.pendingApprovalCount} 项`,
  ].join('\n');
  return dispatchNotification({
    repo: args.repo,
    env: args.env,
    principal: args.principal,
    companyId: args.companyId,
    payload: {
      title: `${args.companyName} · 外贸托管战报`,
      body,
      severity: args.pendingApprovalCount > 0 ? 'HIGH' : 'INFO',
      linkPath: `/?company=${encodeURIComponent(args.companyId)}`,
    },
    fetchFn: args.fetchFn,
    smtpTransport: args.smtpTransport,
  });
}
