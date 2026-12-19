/**
 * DeepSeek 网关余额读取（真实 `/user/balance` API）。
 * 系统自检与模型槽位面板共用；10 分钟缓存避免高频外呼，失败不穿透为用户面错误。
 * OpenAI 无公开余额查询接口——其余额耗尽只能经降级事件呈现，此处诚实不假装。
 */
export type BalanceSnapshot = { available: boolean; balance: string; currency: string };

export type BalanceFetcher = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

let balanceCache: { at: number; value: BalanceSnapshot | null } = { at: 0, value: null };

export async function readDeepseekBalance(
  env: { DEEPSEEK_API_KEY?: string; DEEPSEEK_BASE_URL?: string },
  fetcher: BalanceFetcher,
): Promise<BalanceSnapshot | null> {
  if (!env.DEEPSEEK_API_KEY) return null;
  if (Date.now() - balanceCache.at < 10 * 60_000 && balanceCache.value) return balanceCache.value;
  try {
    const base = (env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
    const res = await fetcher(`${base}/user/balance`, { headers: { Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` } });
    if (!res.ok) return balanceCache.value;
    const payload = (await res.json()) as Record<string, unknown>;
    const infos = Array.isArray(payload['balance_infos']) ? (payload['balance_infos'] as Array<Record<string, unknown>>) : [];
    const first = infos[0];
    if (!first) return null;
    const value: BalanceSnapshot = {
      available: payload['is_available'] !== false,
      balance: String(first['total_balance'] ?? '0'),
      currency: String(first['currency'] ?? 'CNY'),
    };
    balanceCache = { at: Date.now(), value };
    return value;
  } catch {
    return balanceCache.value;
  }
}

/** 低位判定阈值（与系统自检一致）：低于该余额触发预警。 */
export const LOW_BALANCE_THRESHOLD = 5;

export function isLowBalance(snapshot: BalanceSnapshot | null): boolean {
  if (!snapshot) return false;
  const amount = Number(snapshot.balance);
  return !snapshot.available || (Number.isFinite(amount) && amount < LOW_BALANCE_THRESHOLD);
}

/** 测试专用：重置共享缓存避免跨用例污染。生产代码不得调用。 */
export function resetBalanceCacheForTest(): void {
  balanceCache = { at: 0, value: null };
}
