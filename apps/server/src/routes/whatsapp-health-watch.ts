/**
 * BE-07 收口 · WhatsApp 官方通道健康守护。
 *
 * 验收标准「模拟掉线，告警触发且通道状态正确」的官方 API 等价语义：
 * Cloud API 无扫码掉线概念，令牌失效/权限撤销即通道「掉线」。
 * 探测路径双信号——主动（本守护每 6 小时轻量 GET 号码元数据）+
 * 被动（发送被拒 401/403 即时落 AUTH_ERROR，见 whatsapp-cloud.ts）。
 * 发现 AUTH_ERROR 经 announce 升级主对话（按号按日幂等），
 * system-health 聚合为 WARNING 检查面。
 */
import { probeWhatsAppRoute } from './whatsapp-cloud.js';
import { announceToMainThread, type AnnounceDeps } from '../workflows/announce.js';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';

type Route = {
  tenantId: string;
  companyId: string;
  userId: string;
  phoneNumberId: string;
  displayPhone: string;
  name: string;
  accessToken: string;
};

export type WhatsAppHealthWatchDeps = {
  repository: Repository;
  env: ServerEnv;
  announce?: AnnounceDeps;
  fetcher?: typeof fetch;
  intervalMs?: number;
  onLog?: (message: string) => void;
};

function loadRoutes(env: ServerEnv): { version: string; routes: Route[] } | null {
  if (!env.WHATSAPP_CLOUD_CONFIG) return null;
  try {
    const cfg = JSON.parse(env.WHATSAPP_CLOUD_CONFIG) as { version: string; routes: Route[] };
    return cfg.routes?.length ? { version: cfg.version, routes: cfg.routes } : null;
  } catch {
    return null;
  }
}

/** 执行一轮全路由探测并对 AUTH_ERROR 升级告警。返回异常号数量（供测试与日志）。 */
export async function probeWhatsAppOnce(deps: WhatsAppHealthWatchDeps): Promise<number> {
  const cfg = loadRoutes(deps.env);
  if (!cfg) return 0;
  const fetcher = deps.fetcher ?? fetch;
  const dayKey = new Date().toISOString().slice(0, 10);
  let bad = 0;
  for (const route of cfg.routes) {
    const state = await probeWhatsAppRoute(deps.repository, cfg, route, fetcher).catch(() => null);
    if (state !== 'AUTH_ERROR') continue;
    bad += 1;
    if (!deps.announce) continue;
    await announceToMainThread(
      deps.announce,
      { tenantId: route.tenantId, userId: 'system', email: 'whatsapp-watch@firefly.local', role: 'OWNER' },
      route.companyId,
      {
        dedupeKey: `whatsapp-auth-error-${route.phoneNumberId}-${dayKey}`,
        category: 'workflow',
        title: `WhatsApp 业务号「${route.name}」授权失效`,
        summary:
          `官方通道探测返回鉴权失败——令牌已失效或权限被撤销，号码 ${route.displayPhone} 的收发已中断。` +
          '失效期间客户来信无法进入系统，回复也无法送达。请更新 WHATSAPP_CLOUD_CONFIG 中该号的访问令牌并重启服务。',
        actionPrompt: 'WhatsApp 通道授权失效了，帮我确认影响范围：最近有没有来信中断或回复失败？',
      },
    ).catch(() => undefined);
  }
  if (bad > 0) deps.onLog?.(`whatsapp-health-watch: ${bad} 个业务号授权失效，已升级主对话`);
  return bad;
}

/** 启动周期探测守护。返回停止函数。 */
export function startWhatsAppHealthWatch(deps: WhatsAppHealthWatchDeps): () => void {
  const intervalMs = deps.intervalMs ?? 6 * 3600 * 1000;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    if (stopped) return;
    await probeWhatsAppOnce(deps).catch(() => undefined);
    if (!stopped) timer = setTimeout(() => void tick(), intervalMs);
  };
  // 首轮延迟 30 秒——启动期数据库与网络就绪后再探测，避免开机误报。
  timer = setTimeout(() => void tick(), 30_000);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
