/**
 * BE-10 · 网关余额主动预警。
 *
 * 系统自检面板的余额项是被动的（有人打开才可见）；本守护每 6 小时真实探测一次
 * DeepSeek 余额（复用共享缓存，成本可忽略），低位时经 announce 升级企业主对话——
 * 余额耗尽意味着触达与大脑能力静默降级，属必须主动告知的故障前兆。
 *
 * 幂等：按日 dedupeKey，同一自然日不重复告警；恢复后次日自动重置。
 * OpenAI 无公开余额接口——其余额耗尽经降级事件链呈现，此处不假装覆盖。
 */
import type { Principal } from '@firefly/shared';
import { readDeepseekBalance, isLowBalance, LOW_BALANCE_THRESHOLD, type BalanceFetcher } from './balance.js';
import { announceToMainThread, type AnnounceDeps } from '../workflows/announce.js';

type Queryable = { query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };

export type BalanceWatchDeps = {
  pool: Queryable;
  env: { DEEPSEEK_API_KEY?: string; DEEPSEEK_BASE_URL?: string };
  announce?: AnnounceDeps;
  fetcher?: BalanceFetcher;
  intervalMs?: number;
  onLog?: (message: string) => void;
};

const defaultFetcher: BalanceFetcher = async (url, init) => {
  const res = await fetch(url, init as RequestInit);
  return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
};

/** 执行一次余额探测并对低位租户告警。返回是否探测到低位（供测试与日志）。 */
export async function probeBalanceOnce(deps: BalanceWatchDeps): Promise<boolean> {
  if (!deps.env.DEEPSEEK_API_KEY) return false;
  const fetcher = deps.fetcher ?? defaultFetcher;
  const snapshot = await readDeepseekBalance(deps.env, fetcher);
  if (!isLowBalance(snapshot) || !snapshot) return false;
  const rows = await deps.pool.query('SELECT id, tenant_id FROM companies ORDER BY created_at ASC').catch(() => ({ rows: [] }));
  const dayKey = new Date().toISOString().slice(0, 10);
  for (const row of rows.rows) {
    const principal: Principal = {
      tenantId: String(row.tenant_id),
      userId: 'system',
      email: 'balance-watch@firefly.local',
      role: 'OWNER',
    };
    await announceToMainThread(deps.announce, principal, String(row.id), {
      dedupeKey: `balance-low-deepseek-${dayKey}`,
      category: 'workflow',
      title: 'DeepSeek 网关余额低位预警',
      summary:
        `当前余额 ${snapshot.balance} ${snapshot.currency}，低于预警线 ${LOW_BALANCE_THRESHOLD}。` +
        '余额耗尽将触发触达、深挖与大脑能力自动降级或失败——建议尽快充值，避免影响进行中的客户经营。',
      actionPrompt: 'DeepSeek 余额不足了，帮我检查一下哪些能力会受影响，以及最近有没有已经发生的降级。',
    });
  }
  deps.onLog?.(`balance-watch: DeepSeek 余额低位（${snapshot.balance} ${snapshot.currency}），已升级主对话`);
  return true;
}

/** 启动周期余额守护。返回停止函数。 */
export function startBalanceWatch(deps: BalanceWatchDeps): () => void {
  const intervalMs = deps.intervalMs ?? 6 * 60 * 60_000;
  let closed = false;
  const tick = () => {
    if (closed) return;
    void probeBalanceOnce(deps).catch(() => {});
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  const boot = setTimeout(tick, 45_000);
  boot.unref();
  return () => {
    closed = true;
    clearInterval(timer);
    clearTimeout(boot);
  };
}
