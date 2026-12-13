/**
 * SSE 客户端（契约 5.2：GET /api/v1/threads/:id/events，data: 行为 JSON）。
 *
 * 浏览器原生 EventSource 无法携带 Authorization 头，这里用 fetch + ReadableStream
 * 手工解析 SSE 帧：支持多行 data 拼接、心跳注释行（: 开头）忽略、按指数退避自动重连。
 * 401 响应触发全局登出；404/403 等致命状态不重连。
 */
import { getToken, notifyUnauthorized } from './client';

export type SseHandlers = {
  /** 每个 data 帧的 JSON 负载。 */
  onEvent: (payload: unknown) => void;
  /** 连接（重连）成功建立。 */
  onOpen?: () => void;
  /** 连接彻底终止（主动关闭或致命错误）时的回调，携带原因。 */
  onClose?: (reason: string) => void;
  /** 单次连接中断（将会重连）。 */
  onInterrupted?: () => void;
};

export type SseConnection = {
  close: () => void;
};

const RETRY_BASE_MS = 1500;
const RETRY_MAX_MS = 15000;
const MAX_RETRIES = 8;

/** 连接一路 SSE 端点。path 不含 /api 前缀以外的部分，如 /v1/threads/x/stream。 */
export function connectSse(path: string, handlers: SseHandlers, options?: { initialLastEventId?: number | string }): SseConnection {
  let closed = false;
  let abort: AbortController | null = null;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEventId: string | undefined =
    options?.initialLastEventId !== undefined && options.initialLastEventId !== null ? String(options.initialLastEventId) : undefined;

  const clearRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleRetry = () => {
    if (closed) return;
    if (retries >= MAX_RETRIES) {
      handlers.onClose?.('实时连接多次中断，已停止自动重连');
      return;
    }
    const delay = Math.min(RETRY_BASE_MS * 2 ** retries, RETRY_MAX_MS);
    retries += 1;
    retryTimer = setTimeout(() => {
      void open();
    }, delay);
  };

  const open = async () => {
    if (closed) return;
    abort = new AbortController();
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    const token = getToken();
    if (token) headers.authorization = `Bearer ${token}`;
    if (lastEventId !== undefined) headers['last-event-id'] = lastEventId;

    let response: Response;
    try {
      response = await fetch(`/api${path}`, { headers, signal: abort.signal, cache: 'no-store' });
    } catch (cause) {
      if (closed || (cause instanceof DOMException && cause.name === 'AbortError')) return;
      handlers.onInterrupted?.();
      scheduleRetry();
      return;
    }

    if (response.status === 401) {
      notifyUnauthorized();
      close('登录已过期');
      return;
    }
    if (!response.ok || !response.body) {
      // 403/404 等多为线程不存在或无权限，属致命错误；5xx 尝试重连。
      if (response.status === 403 || response.status === 404) {
        close(`实时连接失败（${response.status}）`);
        return;
      }
      handlers.onInterrupted?.();
      scheduleRetry();
      return;
    }

    retries = 0;
    handlers.onOpen?.();

    try {
      await readEventStream(
        response.body,
        (data, eventId) => {
          if (closed) return;
          if (eventId !== undefined && eventId !== '') lastEventId = eventId;
          try {
            handlers.onEvent(JSON.parse(data));
          } catch {
            // 心跳或非 JSON 帧（协议约定 data 为 JSON，异常帧忽略不中断流）。
          }
        },
        abort.signal,
      );
    } catch {
      // 流读取异常按下文中断处理。
    }
    if (!closed) {
      handlers.onInterrupted?.();
      scheduleRetry();
    }
  };

  function close(reason?: string) {
    if (closed) return;
    closed = true;
    clearRetry();
    abort?.abort();
    if (reason) handlers.onClose?.(reason);
  }

  void open();

  return {
    close: () => close(),
  };
}

/** 解析 SSE 字节流：事件以空行分隔，支持 id: 游标与多行 data: 拼接。 */
async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string, eventId?: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const flushEvent = (rawEvent: string) => {
    const lines = rawEvent.split(/\r?\n/);
    const dataParts: string[] = [];
    let eventId: string | undefined;
    for (const line of lines) {
      if (line.startsWith(':')) continue; // 心跳注释
      if (line.startsWith('id:')) {
        eventId = line.slice(3).trim();
      } else if (line.startsWith('data:')) {
        dataParts.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (dataParts.length > 0) onData(dataParts.join('\n'), eventId);
  };

  const stop = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', stop, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // SSE 事件边界：空行（\n\n 或 \r\n\r\n）。
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary !== -1) {
        const match = buffer.slice(boundary).match(/^\r?\n\r?\n/);
        const sepLength = match ? match[0].length : 2;
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + sepLength);
        if (rawEvent.trim().length > 0) flushEvent(rawEvent);
        boundary = buffer.search(/\r?\n\r?\n/);
      }
    }
    if (buffer.trim().length > 0) flushEvent(buffer);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
