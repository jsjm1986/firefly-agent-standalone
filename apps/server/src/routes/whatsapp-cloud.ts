import { assertOutboundAllowed } from '../mail/outbound-guard.js';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { renderWhatsAppTemplateBody, whatsAppTemplateParamViolation, AppError, type Principal } from '@firefly/shared';
import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import type { Repository } from '../db/types.js';
import { assertContact, confirmedOutreachChannel } from '../db/customer-verification.js';
import { dispatchOnce } from '../mail/dispatch-once.js';
import type { ServerEnv } from '../env.js';

const digits = z.string().regex(/^\d{1,30}$/);
const account = z.object({
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  userId: z.string().uuid(),
  wabaId: digits,
  phoneNumberId: digits,
  displayPhone: z.string().regex(/^\+[1-9]\d{6,14}$/),
  name: z.string().trim().min(1).max(80),
  accessToken: z.string().trim().min(1),
});
type Route = z.infer<typeof account>;
const config = z.object({
  version: z.string().regex(/^v\d+\.\d+$/),
  appSecret: z.string().min(16),
  verifyToken: z.string().min(16),
  routes: z.array(account).min(1),
});
function load(env: ServerEnv) {
  if (!env.WHATSAPP_CLOUD_CONFIG) return;
  try {
    const cfg = config.parse(JSON.parse(env.WHATSAPP_CLOUD_CONFIG));
    for (const key of ['phoneNumberId', 'displayPhone'] as const)
      if (new Set(cfg.routes.map((r) => r[key])).size !== cfg.routes.length) throw Error();
    return cfg;
  } catch {
    throw Error('WhatsApp Cloud 配置无效，请检查业务号、路由唯一性及凭据。');
  }
}
const payload = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(
    z.object({
      id: digits,
      changes: z.array(
        z.object({
          field: z.string(),
          value: z.object({
            metadata: z.object({ phone_number_id: digits, display_phone_number: z.string().optional() }).optional(),
            messages: z
              .array(
                z.object({
                  from: digits,
                  id: z.string().min(1).max(240),
                  timestamp: z.string().regex(/^\d{10}$/),
                  type: z.string(),
                  text: z.object({ body: z.string().max(10000) }).optional(),
                }),
              )
              .optional(),
            statuses: z.array(z.object({ id: z.string(), status: z.string(), timestamp: z.string() })).optional(),
          }),
        }),
      ),
    }),
  ),
});
const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const phone = (s: string) => s.replace(/[^0-9]/g, '');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const unavailable = () => new AppError(409, 'WHATSAPP_ROUTE', '未授权此业务号，仍可在站外沟通后登记。');
const changed = () => new AppError(409, 'WHATSAPP_CONTEXT', '最新来信或号码已变化，请刷新后重新核对。');
const params = z.object({ companyId: z.string().uuid(), customerId: z.string().uuid() });
const incomingKey = (id: string, mid: string) => 'wa:' + id + ':' + mid;
const waKind = 'DISPATCH';

export type WhatsAppHealthState = 'OK' | 'AUTH_ERROR' | 'UNREACHABLE';

const healthKey = (phoneNumberId: string) => 'wa-health:' + phoneNumberId;

/** 通道健康落库（workspace 记录，免迁移）：状态+最近成功/失败时间，事实源为真实官方响应。 */
async function recordHealth(
  repo: Repository,
  p: Principal,
  companyId: string,
  phoneNumberId: string,
  patch: { state: WhatsAppHealthState; lastError?: string; success?: boolean },
) {
  const key = healthKey(phoneNumberId);
  const old = (await repo.listWorkspaceRecords(p, companyId, 'DISPATCH', key))[0]?.data ?? {};
  const now = new Date().toISOString();
  await repo.updateWorkspaceRecord(p, companyId, 'DISPATCH', key, {
    ...old,
    state: patch.state,
    ...(patch.success ? { lastSuccessAt: now } : { lastErrorAt: now, lastError: (patch.lastError ?? '').slice(0, 300) }),
    checkedAt: now,
  });
}

/**
 * 主动探测单路由：GET /{version}/{phoneNumberId} 轻量元数据调用。
 * 401/403 → AUTH_ERROR（令牌失效=官方通道的「掉线」等价语义）；
 * 网络/5xx → UNREACHABLE（不确定，不翻转既有机密状态）；
 * 200 → OK。返回健康状态供调用方复用。
 */
export async function probeWhatsAppRoute(
  repo: Repository,
  cfg: { version: string },
  route: { tenantId: string; companyId: string; userId: string; phoneNumberId: string; accessToken: string },
  requestGraph: typeof fetch = fetch,
): Promise<WhatsAppHealthState> {
  const scope: Principal = { tenantId: route.tenantId, userId: route.userId, role: 'OPERATOR', email: '' };
  let state: WhatsAppHealthState;
  let lastError = '';
  try {
    const response = await requestGraph('https://graph.facebook.com/' + cfg.version + '/' + route.phoneNumberId, {
      headers: { authorization: 'Bearer ' + route.accessToken },
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      state = 'OK';
    } else if (response.status === 401 || response.status === 403) {
      state = 'AUTH_ERROR';
      lastError = '官方令牌失效或权限被撤销（HTTP ' + response.status + '）';
    } else {
      state = 'UNREACHABLE';
      lastError = '官方接口异常（HTTP ' + response.status + '）';
    }
  } catch {
    state = 'UNREACHABLE';
    lastError = '无法连接官方接口（网络超时或中断）';
  }
  try {
    await recordHealth(repo, scope, route.companyId, route.phoneNumberId, { state, lastError, success: state === 'OK' });
  } catch {
    // 健康落库失败不阻断探测结果返回
  }
  return state;
}

/**
 * 模板发送频率帽（服务端硬约束）：刻意不建群发 UI 不能替代服务端控制——
 * 被入侵的 OPERATOR 令牌可直接循环 API，每条模板都由部署方 Meta 账户计费并磨损号码质量评级。
 * 数值为 B2B 主动触达的保守水位，如需调整应经运营评审而非技术绕过。
 */
const WA_TEMPLATE_HOURLY_CAP = 40;
const WA_TEMPLATE_DAILY_CAP = 120;

export function registerWhatsApp(app: FastifyInstance, repo: Repository, env: ServerEnv, requestGraph: typeof fetch = fetch) {
  const cfg = load(env);
  const routes = cfg?.routes ?? [];
  const scoped = (p: Principal, companyId: string) => routes.filter((r) => r.tenantId === p.tenantId && r.companyId === companyId);
  async function actor(r: Route) {
    const scope: Principal = { tenantId: r.tenantId, userId: r.userId, role: 'OPERATOR', email: '' };
    const member = (await repo.listTenantMembers(scope)).find(
      (m) => m.id === r.userId && m.status === 'ACTIVE' && writeRoles.includes(m.role),
    );
    if (!member || !(await repo.getCompany(scope, r.companyId))) throw unavailable();
    return { ...scope, email: member.email, role: member.role };
  }
  async function assign(p: Principal, companyId: string, data: { from: string; body: string; ref: string; at: string }) {
    if ((await repo.existingMessageReferences(p, companyId, [data.ref])).size) return true;
    const matches = (await repo.listCompanyChannels(p, companyId)).filter(
      (c) => c.type === 'WHATSAPP' && phone(c.address) === data.from && confirmedOutreachChannel(c),
    );
    if (matches.length !== 1) return false;
    const ch = matches[0]!;
    const conversation = await repo.ensureConversation(p, companyId, ch.customerId);
    await repo.createConversationMessage(p, {
      companyId,
      conversationId: conversation.id,
      customerId: ch.customerId,
      channelId: ch.id,
      channelType: 'WHATSAPP',
      direction: 'INBOUND',
      origin: 'WHATSAPP_CLOUD',
      originalText: data.body,
      chineseText: data.body,
      externalReference: data.ref,
      occurredAt: data.at,
    });
    await repo.updateWorkspaceRecord(p, companyId, waKind, 'wa-origin:' + hash(data.ref), { sender: hash(data.from), channelId: ch.id });
    await repo.appendAudit(p, {
      action: 'whatsapp.received',
      entityType: 'customer',
      entityId: ch.customerId,
      after: { companyId, reference: data.ref },
    });
    return true;
  }
  if (cfg)
    app.register(async (server) => {
      const url = '/api/v1/webhooks/whatsapp';
      server.removeContentTypeParser('application/json');
      server.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
      server.get(url, { logLevel: 'silent' }, async (req, reply) => {
        const query = req.query as Record<string, unknown>;
        if (
          query['hub.mode'] !== 'subscribe' ||
          typeof query['hub.verify_token'] !== 'string' ||
          !same(query['hub.verify_token'], cfg.verifyToken) ||
          typeof query['hub.challenge'] !== 'string'
        )
          return reply.code(403).send();
        return reply.type('text/plain').send(query['hub.challenge']);
      });
      server.post(url, { bodyLimit: 1024 * 1024, logLevel: 'silent' }, async (req, reply) => {
        const raw = req.body;
        if (
          !Buffer.isBuffer(raw) ||
          !same(String(req.headers['x-hub-signature-256'] ?? ''), 'sha256=' + createHmac('sha256', cfg.appSecret).update(raw).digest('hex'))
        )
          return reply.code(403).send();
        let batch;
        try {
          batch = payload.parse(JSON.parse(raw.toString('utf8')));
        } catch {
          return reply.code(400).send();
        }
        for (const entry of batch.entry)
          for (const change of entry.changes) {
            const v = change.value;
            if (change.field !== 'messages' || !v.metadata) continue;
            const route = routes.find((r) => r.wabaId === entry.id && r.phoneNumberId === v.metadata!.phone_number_id);
            if (!route || (v.metadata.display_phone_number && phone(v.metadata.display_phone_number) !== phone(route.displayPhone)))
              continue;
            const p = await actor(route);
            const { companyId, phoneNumberId } = route;
            for (const msg of v.messages ?? []) {
              const ref = incomingKey(phoneNumberId, msg.id);
              const at = new Date(Number(msg.timestamp) * 1000).toISOString();
              if (Date.parse(at) > Date.now() + 60000) continue;
              const data = { from: msg.from, body: msg.text?.body?.trim() || '[非文本消息，请在 WhatsApp 核对原件]', ref, at };
              await repo.atomic(p, ref, async () => {
                const key = 'wa-unmatched:' + hash(ref);
                // 已待核实的来信只允许人工重新匹配，避免重放事件绕过归属核对。
                if ((await repo.listWorkspaceRecords(p, companyId, waKind, key)).length) return;
                if (!(await assign(p, companyId, data)))
                  await repo.updateWorkspaceRecord(p, companyId, waKind, key, { ...data, phoneNumberId, state: 'UNMATCHED' });
              });
            }
            for (const status of v.statuses ?? []) {
              const ref = incomingKey(phoneNumberId, status.id);
              if (!['sent', 'delivered', 'read', 'failed'].includes(status.status)) continue;
              const key = 'wa-receipt:' + hash(ref);
              await repo.atomic(p, key, async () => {
                const old = (await repo.listWorkspaceRecords(p, companyId, waKind, key))[0]?.data;
                if (
                  old &&
                  (Number(old['at']) > Number(status.timestamp) ||
                    old['state'] === 'read' ||
                    (old['state'] === 'delivered' && status.status === 'sent'))
                )
                  return;
                await repo.updateWorkspaceRecord(p, companyId, waKind, key, { reference: ref, state: status.status, at: status.timestamp });
              });
            }
          }
        return { received: true };
      });
    });
  const base = '/api/v1/companies/:companyId/whatsapp-cloud';
  app.get(base, { preHandler: authenticate }, async (req) => {
    const { companyId } = params.pick({ companyId: true }).parse(req.params);
    if (!(await repo.getCompany(req.user, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const pending = await repo.listWorkspaceRecords(req.user, companyId, waKind, 'wa-unmatched:');
    return {
      accounts: await Promise.all(
        scoped(req.user, companyId).map(async ({ name, phoneNumberId, displayPhone }) => {
          const health = (await repo.listWorkspaceRecords(req.user, companyId, waKind, healthKey(phoneNumberId)))[0]?.data;
          return {
            name,
            phoneNumberId,
            displayPhone,
            health: health
              ? {
                  state: health['state'] ?? null,
                  lastError: health['lastError'] ?? null,
                  lastSuccessAt: health['lastSuccessAt'] ?? null,
                  checkedAt: health['checkedAt'] ?? null,
                }
              : null,
          };
        }),
      ),
      pending: pending
        .filter((r) => r.data['state'] === 'UNMATCHED')
        .map((r) => ({ key: r.recordKey, from: r.data['from'], phoneNumberId: r.data['phoneNumberId'], at: r.data['at'] })),
    };
  });
  app.post(base + '/reconcile', { preHandler: requireRole(...writeRoles) }, async (req) => {
    const { companyId } = params.pick({ companyId: true }).parse(req.params);
    const { key } = z.object({ key: z.string().regex(/^wa-unmatched:[a-f0-9]{64}$/) }).parse(req.body);
    const row = (await repo.listWorkspaceRecords(req.user, companyId, waKind, key))[0];
    if (!row || !scoped(req.user, companyId).some((r) => r.phoneNumberId === row.data['phoneNumberId']))
      throw new AppError(404, 'WA_UNKNOWN', '未找到来信');
    const data = z.object({ ref: z.string(), from: digits, body: z.string(), at: z.string() }).parse(row.data);
    return repo.atomic(req.user, data.ref, async () => {
      if (!(await assign(req.user, companyId, data)))
        throw new AppError(409, 'WA_AMBIGUOUS', '请将此号码核实并登记到唯一客户，再重新匹配。');
      await repo.updateWorkspaceRecord(req.user, companyId, waKind, key, { ...row.data, body: '', state: 'MATCHED' });
      return { matched: true };
    });
  });
  // 探测冷却：健康记录自带 checkedAt（重启后仍生效）——冷却期内返回既有结果而非重复外呼，
  // 防止被入侵的 OPERATOR 令牌经手动探测放大 Meta Graph API 调用触发限流。
  const PROBE_COOLDOWN_MS = 5 * 60_000;
  app.post(base + '/probe', { preHandler: requireRole(...writeRoles) }, async (req) => {
    const { companyId } = params.pick({ companyId: true }).parse(req.params);
    if (!cfg) throw unavailable();
    const results: Record<string, WhatsAppHealthState> = {};
    for (const route of scoped(req.user, companyId)) {
      await actor(route);
      const existing = (await repo.listWorkspaceRecords(req.user, companyId, 'DISPATCH', 'wa-health:' + route.phoneNumberId))[0]?.data as
        | Record<string, unknown>
        | undefined;
      const checkedAt = typeof existing?.['checkedAt'] === 'string' ? Date.parse(existing['checkedAt'] as string) : 0;
      if (checkedAt && Date.now() - checkedAt < PROBE_COOLDOWN_MS && typeof existing?.['state'] === 'string') {
        results[route.phoneNumberId] = existing['state'] as WhatsAppHealthState;
        continue;
      }
      results[route.phoneNumberId] = await probeWhatsAppRoute(repo, cfg, route, requestGraph);
    }
    return { results };
  });
  /**
   * BE-07 模板消息（合规主动触达唯一官方路径）。
   * 模板在 Meta 侧创建并审批，本系统只镜像已审批模板（sync）+受控发送：
   * 冷启动走 assertContact outreach 全守卫链，持续会话走 reply 链；
   * 逐条人工确认（confirmed 字面量）、防重 dispatchOnce、发送即落会话与审计。
   * 群发刻意不建——批量模板是垃圾信息向量，与合规路线拍板冲突。
   */
  const templateKey = (phoneNumberId: string, name: string, language: string) => `wa-template:${phoneNumberId}:${name}:${language}`;
  type TemplateMirror = {
    name: string;
    language: string;
    category: string;
    status: string;
    bodyText: string;
    bodyParamCount: number;
    phoneNumberId: string;
    syncedAt: string;
    /** 系统不支持发送的形态原因（命名参数/HEADER 变量/动态按钮）；null=可发送。 */
    unsupportedReason: string | null;
  };

  async function syncTemplates(
    repo_: Repository,
    cfg_: { version: string },
    route: Route,
    graph: typeof fetch,
  ): Promise<{ synced: number; error?: string }> {
    const p = await actor(route);
    const url =
      'https://graph.facebook.com/' +
      cfg_.version +
      '/' +
      route.wabaId +
      '/message_templates?fields=name,language,category,status,components&limit=100';
    let rows: Array<Record<string, unknown>>;
    try {
      const res = await graph(url, { headers: { authorization: 'Bearer ' + route.accessToken }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) return { synced: 0, error: '官方接口返回 HTTP ' + res.status };
      rows = z.object({ data: z.array(z.record(z.string(), z.unknown())) }).parse(await res.json()).data;
    } catch {
      return { synced: 0, error: '模板同步失败（网络或响应解析）' };
    }
    let synced = 0;
    for (const row of rows) {
      const components = Array.isArray(row['components']) ? (row['components'] as Array<Record<string, unknown>>) : [];
      const body = components.find((c) => c['type'] === 'BODY');
      const bodyText = typeof body?.['text'] === 'string' ? (body['text'] as string) : '';
      const params = new Set((bodyText.match(/\{\{\d+\}\}/g) ?? []).map((m) => m.replace(/\D/g, '')));
      // 不支持形态如实标注：本系统发送载荷只构造 BODY 位置参数——
      // 命名参数/HEADER 变量/动态按钮模板发送必被官方拒绝或内容失真，镜像保留但禁止发送。
      let unsupportedReason: string | null = null;
      const namedInBody = (bodyText.match(/\{\{([^}]+)\}\}/g) ?? []).some((m) => !/^\{\{\d+\}\}$/.test(m));
      if (namedInBody) unsupportedReason = '正文使用命名参数（{{名称}}），本系统仅支持位置参数';
      const header = components.find((c) => c['type'] === 'HEADER');
      if (!unsupportedReason && typeof header?.['text'] === 'string' && /\{\{[^}]+\}\}/.test(header['text'] as string))
        unsupportedReason = 'HEADER 含变量，本系统不支持头部参数填充';
      const buttons = components.find((c) => c['type'] === 'BUTTONS');
      if (!unsupportedReason && Array.isArray(buttons?.['buttons'])) {
        const dynamic = (buttons['buttons'] as Array<Record<string, unknown>>).some(
          (b) => typeof b['url'] === 'string' && /\{\{[^}]+\}\}/.test(b['url'] as string),
        );
        if (dynamic) unsupportedReason = '动态按钮链接含变量，本系统不支持按钮参数填充';
      }
      const mirror: TemplateMirror = {
        name: String(row['name'] ?? ''),
        language: String(row['language'] ?? ''),
        category: String(row['category'] ?? ''),
        status: String(row['status'] ?? ''),
        bodyText,
        bodyParamCount: params.size,
        phoneNumberId: route.phoneNumberId,
        syncedAt: new Date().toISOString(),
        unsupportedReason,
      };
      if (!mirror.name || !mirror.language) continue;
      await repo.updateWorkspaceRecord(
        p,
        route.companyId,
        waKind,
        templateKey(route.phoneNumberId, mirror.name, mirror.language),
        mirror as never,
      );
      synced += 1;
    }
    return { synced };
  }

  // 同步冷却与单飞：每次同步都真实外呼 Meta Graph，无约束的并发调用会放大 API 用量触发限流。
  // 冷却事实源=镜像记录自带 syncedAt（重启后仍生效）；单飞用进程内集合（防并发双击）。
  const SYNC_COOLDOWN_MS = 5 * 60_000;
  const syncInflight = new Set<string>();
  app.post(base + '/templates/sync', { preHandler: requireRole(...writeRoles) }, async (req) => {
    const { companyId } = params.pick({ companyId: true }).parse(req.params);
    if (!cfg) throw unavailable();
    const out: Record<string, { synced: number; error?: string }> = {};
    for (const route of scoped(req.user, companyId)) {
      if (syncInflight.has(route.phoneNumberId)) {
        out[route.phoneNumberId] = { synced: 0, error: '同步进行中，请稍候' };
        continue;
      }
      const mirrors = await repo.listWorkspaceRecords(req.user, companyId, waKind, 'wa-template:' + route.phoneNumberId + ':');
      const latestSync = mirrors
        .map((r) => String((r.data as Record<string, unknown>)['syncedAt'] ?? ''))
        .filter(Boolean)
        .sort()
        .at(-1);
      if (latestSync && Date.now() - Date.parse(latestSync) < SYNC_COOLDOWN_MS) {
        out[route.phoneNumberId] = { synced: 0, error: '同步冷却中（5 分钟间隔），最近同步于 ' + latestSync };
        continue;
      }
      syncInflight.add(route.phoneNumberId);
      try {
        out[route.phoneNumberId] = await syncTemplates(repo, cfg, route, requestGraph);
      } finally {
        syncInflight.delete(route.phoneNumberId);
      }
    }
    return { results: out };
  });

  app.get(base + '/templates', { preHandler: authenticate }, async (req) => {
    const { companyId } = params.pick({ companyId: true }).parse(req.params);
    const rows = await repo.listWorkspaceRecords(req.user, companyId, waKind, 'wa-template:');
    const allowed = new Set(scoped(req.user, companyId).map((r) => r.phoneNumberId));
    return {
      templates: rows
        .map((r) => r.data as unknown as TemplateMirror)
        .filter((t) => allowed.has(t.phoneNumberId) && t.status === 'APPROVED')
        .map((t) => ({
          name: t.name,
          language: t.language,
          category: t.category,
          bodyText: t.bodyText,
          bodyParamCount: t.bodyParamCount,
          phoneNumberId: t.phoneNumberId,
          unsupportedReason: t.unsupportedReason ?? null,
        })),
    };
  });

  const thread = base + '/:customerId';
  async function session(p: Principal, companyId: string, customerId: string) {
    const customer = await repo.getCustomer(p, customerId);
    if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
    const conversation = await repo.getCustomerConversation(p, customerId);
    if (!conversation) return {};
    const latest = (await repo.listRecentConversationMessages(p, [conversation.id], 1)).get(conversation.id)?.messages.at(-1);
    if (!latest || latest.origin !== 'WHATSAPP_CLOUD' || !latest.externalReference) return {};
    const ref = latest.externalReference;
    const route = scoped(p, companyId).find((r) => ref.startsWith('wa:' + r.phoneNumberId + ':'));
    if (!route) return {};
    const receipt =
      latest.direction === 'OUTBOUND'
        ? (await repo.listWorkspaceRecords(p, companyId, waKind, 'wa-receipt:' + hash(ref)))[0]?.data['state']
        : undefined;
    const ch = (await repo.listCustomerChannels(p, customerId)).find(
      (c) => c.id === latest.channelId && c.type === 'WHATSAPP' && confirmedOutreachChannel(c),
    );
    const original =
      latest.direction === 'INBOUND'
        ? (await repo.listWorkspaceRecords(p, companyId, waKind, 'wa-origin:' + hash(ref)))[0]?.data
        : undefined;
    const to = ch && original?.['sender'] === hash(phone(ch.address)) && original['channelId'] === ch.id ? phone(ch.address) : undefined;
    return { latest, route, receipt, customer, to };
  }
  app.get(thread, { preHandler: authenticate }, async (req) => {
    const { companyId, customerId } = params.parse(req.params);
    const { latest, route, receipt, to } = await session(req.user, companyId, customerId);
    if (!latest || !route) return { available: false };
    const expiresAt = Date.parse(latest.occurredAt) + 86400000;
    return {
      to,
      available: !!to && latest.direction === 'INBOUND' && expiresAt > Date.now(),
      expiresAt,
      phoneNumberId: route.phoneNumberId,
      displayPhone: route.displayPhone,
      body: latest.originalText,
      latestId: latest.id,
      receipt,
      direction: latest.direction,
    };
  });
  app.post(thread + '/reply', { preHandler: requireRole(...writeRoles) }, async (req) => {
    const { companyId, customerId } = params.parse(req.params);
    const input = z
      .object({
        latestId: z.string().uuid(),
        to: digits,
        phoneNumberId: digits,
        text: z.string().trim().min(1).max(4096),
        confirmed: z.literal(true),
      })
      .strict()
      .parse(req.body);
    const p = req.user;
    const { latest, route, customer, to: originalTo } = await session(p, companyId, customerId);
    if (!cfg || !route || !latest || !customer) throw unavailable();
    if (customer.domain?.endsWith('.invalid') || customer.profile['sourceType'] === 'EXERCISE')
      throw new AppError(409, 'EXERCISE_CHANNEL', '演练客户不支持真实外发');
    if (
      input.to !== originalTo ||
      latest.direction !== 'INBOUND' ||
      latest.id !== input.latestId ||
      input.phoneNumberId !== route.phoneNumberId
    )
      throw changed();
    await actor(route);
    return dispatchOnce(repo, p, companyId, customerId, ['whatsapp', latest.id, route.phoneNumberId], async () => {
      const ch = await assertContact(repo, p, latest, 'reply');
      const to = phone(ch.address);
      if (
        input.to !== to ||
        ch.type !== 'WHATSAPP' ||
        !/^\d{7,15}$/.test(to) ||
        (await repo.listCompanyChannels(p, companyId)).filter(
          (c) => c.type === 'WHATSAPP' && confirmedOutreachChannel(c) && phone(c.address) === to,
        ).length !== 1
      )
        throw changed();
      const current = await session(p, companyId, customerId);
      if (current.latest?.id !== latest.id || current.to !== to) throw changed();
      if (Date.parse(latest.occurredAt) + 86400000 <= Date.now())
        throw new AppError(409, 'WA_WINDOW_CLOSED', '已超过 24 小时回复窗口，请核对可用模板。');
      await assertOutboundAllowed(repo, p);
      let mid: string;
      try {
        const response = await requestGraph('https://graph.facebook.com/' + cfg.version + '/' + route.phoneNumberId + '/messages', {
          method: 'POST',
          redirect: 'error',
          headers: { authorization: 'Bearer ' + route.accessToken, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to,
            type: 'text',
            text: { body: input.text },
            context: { message_id: latest.externalReference!.slice(('wa:' + route.phoneNumberId + ':').length) },
          }),
        });
        if (!response.ok && response.status >= 400 && response.status < 500 && response.status !== 408) {
          // 被动健康信号：鉴权类拒绝记 AUTH_ERROR（令牌失效），其余 4xx 属窗口/参数语义不翻转通道状态。
          if (response.status === 401 || response.status === 403)
            await recordHealth(repo, p, companyId, route.phoneNumberId, {
              state: 'AUTH_ERROR',
              lastError: '发送被官方拒绝（HTTP ' + response.status + '），令牌可能已失效',
            });
          throw new AppError(409, 'WA_REJECTED', '官方通道拒绝请求，请检查授权、号码和回复窗口。');
        }
        if (!response.ok) throw new Error();
        mid = z.object({ messages: z.array(z.object({ id: z.string().min(1) })).min(1) }).parse(await response.json()).messages[0]!.id;
        await recordHealth(repo, p, companyId, route.phoneNumberId, { state: 'OK', success: true });
      } catch (e) {
        if (e instanceof AppError) throw e;
        throw new AppError(502, 'WA_UNCERTAIN', '尚未收到可靠回执，请核对业务号消息，切勿重复发送。');
      }
      const ref = incomingKey(route.phoneNumberId, mid);
      await repo.createConversationMessage(p, {
        companyId,
        customerId,
        channelId: ch.id,
        conversationId: latest.conversationId,
        channelType: 'WHATSAPP',
        direction: 'OUTBOUND',
        origin: 'WHATSAPP_CLOUD',
        originalText: input.text,
        chineseText: input.text,
        externalReference: ref,
        occurredAt: new Date(Math.max(Date.now(), Date.parse(latest.occurredAt) + 1)).toISOString(),
      });
      await repo.appendAudit(p, {
        action: 'whatsapp.accepted',
        entityId: customerId,
        entityType: 'customer',
        after: { companyId, phoneNumberId: route.phoneNumberId, reference: ref },
      });
      return { messageId: ref, accepted: true };
    });
  });

  /**
   * 模板发送（合规主动触达）。守卫分层：
   * - 无会话=冷启动 → assertContact 'outreach' 全链（状态/销售决策/核验任务）；
   * - 已有会话 → assertContact 'reply' 链（停联/暂停/渠道一致性）；
   * - 模板必须已同步且 APPROVED；变量数必须匹配 BODY 占位符；
   * - confirmed 字面量双重确认；dispatchOnce 防重；演练客户硬阻断。
   */
  app.post(thread + '/send-template', { preHandler: requireRole(...writeRoles) }, async (req) => {
    const { companyId, customerId } = params.parse(req.params);
    const input = z
      .object({
        phoneNumberId: digits,
        templateName: z.string().trim().min(1).max(200),
        language: z.string().trim().min(2).max(20),
        bodyParams: z.array(z.string().trim().min(1).max(1000)).max(20).default([]),
        confirmed: z.literal(true),
      })
      .strict()
      .parse(req.body);
    const p = req.user;
    if (!cfg) throw unavailable();
    const route = scoped(p, companyId).find((r) => r.phoneNumberId === input.phoneNumberId);
    if (!route) throw unavailable();
    const customer = await repo.getCustomer(p, customerId);
    if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '客户不存在');
    if (customer.domain?.endsWith('.invalid') || customer.profile['sourceType'] === 'EXERCISE')
      throw new AppError(409, 'EXERCISE_CHANNEL', '演练客户不支持真实外发');
    // 模板必须本地镜像已审批——未同步/未审批的模板发送必被官方拒绝，前置拦截如实告知。
    const mirror = (
      await repo.listWorkspaceRecords(p, companyId, waKind, templateKey(input.phoneNumberId, input.templateName, input.language))
    )[0]?.data as Record<string, unknown> | undefined;
    if (!mirror) throw new AppError(409, 'WA_TEMPLATE_UNKNOWN', '模板未同步——请先「同步模板」，或确认模板已在 Meta 侧创建');
    if (mirror['status'] !== 'APPROVED')
      throw new AppError(409, 'WA_TEMPLATE_NOT_APPROVED', `模板状态为 ${String(mirror['status'] ?? '未知')}，仅已审批模板可发送`);
    if (typeof mirror['unsupportedReason'] === 'string' && mirror['unsupportedReason'])
      throw new AppError(409, 'WA_TEMPLATE_UNSUPPORTED', String(mirror['unsupportedReason']) + '——请在 Meta 侧改用位置参数模板');
    if (Number(mirror['bodyParamCount'] ?? 0) !== input.bodyParams.length)
      throw new AppError(
        422,
        'WA_TEMPLATE_PARAMS',
        `模板需要 ${Number(mirror['bodyParamCount'] ?? 0)} 个正文变量，实际提供 ${input.bodyParams.length} 个`,
      );
    for (const value of input.bodyParams) {
      const violation = whatsAppTemplateParamViolation(value);
      if (violation) throw new AppError(422, 'WA_TEMPLATE_PARAMS', violation + '（Meta 模板参数语义约束）');
    }
    await actor(route);
    // 防重键内容寻址：同人+同模板+同变量值=同一发送意图（双击/重试风暴防护）；
    // 变量不同的发送是不同意图不互锁。刻意重发完全相同内容会被拦截并提示核对——摩擦是设计意图。
    return dispatchOnce(
      repo,
      p,
      companyId,
      customerId,
      ['whatsapp-template', input.templateName, input.language, route.phoneNumberId, ...input.bodyParams],
      async () => {
        const conversation = await repo.getCustomerConversation(p, customerId);
        // 渠道解析：客户唯一已确认 WhatsApp 渠道
        const channels = (await repo.listCustomerChannels(p, customerId)).filter(
          (c) => c.type === 'WHATSAPP' && confirmedOutreachChannel(c),
        );
        if (channels.length !== 1) throw new AppError(409, 'WA_AMBIGUOUS', '请将此号码核实并登记到唯一客户渠道');
        const ch = await assertContact(repo, p, { companyId, customerId, channelId: channels[0]!.id }, 'template');
        const to = phone(ch.address);
        if (!/^\d{7,15}$/.test(to)) throw new AppError(409, 'WA_BAD_NUMBER', '客户号码格式无效');
        // 跨客户号码唯一性：同号登记多客户时来信归属必然歧义（掉 UNMATCHED），
        // 模板照发只会制造不可回复的触达——发送前硬阻断要求先合并去重。
        const siblings = (await repo.listCompanyChannels(p, companyId)).filter(
          (c) => c.type === 'WHATSAPP' && confirmedOutreachChannel(c) && c.customerId !== customerId && phone(c.address) === to,
        );
        if (siblings.length)
          throw new AppError(409, 'WA_NUMBER_CONFLICT', '该号码同时登记在其他客户名下，来信将无法归属——请先合并或去重渠道');
        // 冷启动判定按拍板口径：无 WhatsApp 来信=冷启动（仅己方出站模板不算「往来」——
        // 否则首封模板会自我放行后续守卫链），须客户状态完备；有来信=持续通道豁免状态闸。
        const waInboundCount = await repo.countRecentChannelMessages(p, {
          companyId,
          customerId,
          channelType: 'WHATSAPP',
          direction: 'INBOUND',
          since: '1970-01-01T00:00:00.000Z',
        });
        if (!waInboundCount && !['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status))
          throw new AppError(409, 'CUSTOMER_NOT_READY', '首次经 WhatsApp 触达须先完成客户核验');
        // 服务端频率帽（垃圾信息向量硬约束，刻意不建群发 UI 不是服务端控制）：
        // 计数口径=全部 WhatsApp 出站消息（含回复）——高估是滥用帽的安全方向，
        // 且语义自洽：会话活跃期本就不需要模板触达。窗口事实源=会话消息落库（重启不丢）。
        const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
        const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
        const [hourCount, dayCount, customerRecent] = await Promise.all([
          repo.countRecentChannelMessages(p, { companyId, channelType: 'WHATSAPP', direction: 'OUTBOUND', since: hourAgo }),
          repo.countRecentChannelMessages(p, { companyId, channelType: 'WHATSAPP', direction: 'OUTBOUND', since: dayAgo }),
          repo.countRecentChannelMessages(p, {
            companyId,
            customerId,
            channelType: 'WHATSAPP',
            direction: 'OUTBOUND',
            since: new Date(Date.now() - 20 * 3_600_000).toISOString(),
          }),
        ]);
        if (hourCount >= WA_TEMPLATE_HOURLY_CAP || dayCount >= WA_TEMPLATE_DAILY_CAP)
          throw new AppError(429, 'WA_RATE_LIMITED', '该业务号发送频率达系统上限（防垃圾信息硬约束），请稍后再试');
        if (customerRecent > 0)
          throw new AppError(409, 'WA_CUSTOMER_COOLDOWN', '20 小时内已向该客户发送过 WhatsApp 消息——会话活跃期无需模板触达');
        await assertOutboundAllowed(repo, p);
        let mid: string;
        try {
          const response = await requestGraph('https://graph.facebook.com/' + cfg.version + '/' + route.phoneNumberId + '/messages', {
            method: 'POST',
            redirect: 'error',
            headers: { authorization: 'Bearer ' + route.accessToken, 'content-type': 'application/json' },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              to,
              type: 'template',
              template: {
                name: input.templateName,
                language: { code: input.language },
                ...(input.bodyParams.length
                  ? { components: [{ type: 'body', parameters: input.bodyParams.map((text) => ({ type: 'text', text })) }] }
                  : {}),
              },
            }),
          });
          if (!response.ok && response.status >= 400 && response.status < 500 && response.status !== 408) {
            if (response.status === 401 || response.status === 403)
              await recordHealth(repo, p, companyId, route.phoneNumberId, {
                state: 'AUTH_ERROR',
                lastError: '模板发送被官方拒绝（HTTP ' + response.status + '），令牌可能已失效',
              });
            throw new AppError(409, 'WA_REJECTED', '官方通道拒绝请求，请检查授权、模板状态与号码质量评级。');
          }
          if (!response.ok) throw new Error();
          mid = z.object({ messages: z.array(z.object({ id: z.string().min(1) })).min(1) }).parse(await response.json()).messages[0]!.id;
        } catch (e) {
          if (e instanceof AppError) throw e;
          throw new AppError(502, 'WA_UNCERTAIN', '尚未收到可靠回执，请核对业务号消息，切勿重复发送。');
        }
        await recordHealth(repo, p, companyId, route.phoneNumberId, { state: 'OK', success: true });
        const ref = incomingKey(route.phoneNumberId, mid);
        const conv = conversation ?? (await repo.ensureConversation(p, companyId, customerId));
        const bodyText = String(mirror['bodyText'] ?? '');
        // canonical renderer（@firefly/shared 唯一权威实现）：一遍式+函数式替换——
        // 变量值含 $ 不被替换串语义腐蚀，含 {{n}} 字面量不被递归替换；
        // 审计文本=客户实收内容的证据完整性依赖此实现与前端预览严格同构。
        const rendered = renderWhatsAppTemplateBody(bodyText, input.bodyParams);
        await repo.createConversationMessage(p, {
          companyId,
          customerId,
          channelId: ch.id,
          conversationId: conv.id,
          channelType: 'WHATSAPP',
          direction: 'OUTBOUND',
          origin: 'WHATSAPP_CLOUD',
          originalText: `[模板 ${input.templateName}] ${rendered}`,
          chineseText: `[模板 ${input.templateName}] ${rendered}`,
          externalReference: ref,
          occurredAt: new Date().toISOString(),
        });
        await repo.appendAudit(p, {
          action: 'whatsapp.template_sent',
          entityId: customerId,
          entityType: 'customer',
          after: {
            companyId,
            phoneNumberId: route.phoneNumberId,
            template: input.templateName,
            language: input.language,
            bodyParams: input.bodyParams,
            reference: ref,
          },
        });
        return { messageId: ref, accepted: true };
      },
    );
  });
}
