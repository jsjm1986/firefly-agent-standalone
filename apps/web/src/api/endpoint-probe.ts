/**
 * 联调期端点可用性探测缓存。
 *
 * 服务端并行实现期间，专用端点可能 404。每次筛选/版本切换都重试会产生
 * 持续的 404 网络噪音与无效往返，因此按会话缓存探测结果：
 * - 首次探测失败后，本会话内直接走兜底路径，不再重复请求；
 * - 用户显式点击「刷新」时调用 resetEndpointProbe() 重试（服务端端点上线后无需重开浏览器）。
 *
 * 键为端点语义名（不含参数），存 sessionStorage 覆盖整页刷新场景。
 */

const KEY_PREFIX = 'ff-endpoint-down:';

function isDown(key: string): boolean {
  try {
    return sessionStorage.getItem(KEY_PREFIX + key) === '1';
  } catch {
    return false;
  }
}

function markDown(key: string): void {
  try {
    sessionStorage.setItem(KEY_PREFIX + key, '1');
  } catch {
    /* 隐私模式等场景忽略，退化为当次内存行为 */
  }
}

/** 清除全部端点降级标记（用户在页面显式刷新时调用）。 */
export function resetEndpointProbe(): void {
  try {
    const keys: string[] = [];
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(KEY_PREFIX)) keys.push(key);
    }
    for (const key of keys) sessionStorage.removeItem(key);
  } catch {
    /* 忽略 */
  }
}

/**
 * 探测式调用：fn 为真实请求。已标记不可用时直接抛错进入兜底；
 * 失败时标记并抛出。AbortError 原样抛出且不落标记。
 */
export async function probeEndpoint<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (isDown(key)) throw new Error(`endpoint ${key} unavailable (cached)`);
  try {
    return await fn();
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    markDown(key);
    throw cause;
  }
}
