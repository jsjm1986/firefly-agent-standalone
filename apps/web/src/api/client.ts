/**
 * 统一 API 客户端（契约第 3 节错误协议）。
 *
 * - 令牌存 localStorage（键 firefly-agent-token），每次请求注入 Authorization；
 * - 错误信封 { error: { code, message } } 解析为 ApiError，用户可见消息一律中文；
 * - 401 触发全局未认证处理器（自动登出）。
 */
import { isRecord } from '../utils/parse';

export const TOKEN_STORAGE_KEY = 'firefly-agent-token';

/** API 错误：status 为 HTTP 状态码，code 为机器可读错误码，message 为中文用户可读消息。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
}

let unauthorizedHandler: (() => void) | null = null;

/** 注册 401 处理器（main.tsx 装配：清令牌并回到登录页）。 */
export function setUnauthorizedHandler(handler: () => void): void {
  unauthorizedHandler = handler;
}

/** 供 SSE 等自带 fetch 的场景复用：响应为 401 时触发登出。 */
export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** 请求体对象——本层统一 JSON.stringify。传入字符串几乎必然是双重编码 bug（审查 P0 教训），编译期拒绝。 */
  body?: object;
  signal?: AbortSignal;
  anonymous?: boolean;
  /** 附加请求头（如报价保存的 idempotency-key）。 */
  headers?: Record<string, string>;
};

/**
 * 发起一次 API 请求。路径不需要重复 /api/v1 前缀。
 * 成功返回解析后的 JSON（无 body 时返回 undefined 的 T 占位）。
 */
export async function apiRequest<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
  const url = `/api/v1${path}`;
  const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
  const token = options.anonymous ? null : getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body,
      signal: options.signal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw new ApiError(0, 'NETWORK_ERROR', '暂时无法连接服务器，请检查网络后重试');
  }

  if (response.status === 401 && !options.anonymous) {
    notifyUnauthorized();
    throw new ApiError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
  }

  let payload: unknown = undefined;
  const text = await response.text();
  if (text.length > 0) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
  }

  if (!response.ok) {
    const envelope = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
    const code = typeof envelope?.code === 'string' ? envelope.code : 'REQUEST_FAILED';
    const message =
      typeof envelope?.message === 'string' && envelope.message.length > 0
        ? envelope.message
        : `请求失败（${response.status}），请稍后重试`;
    throw new ApiError(response.status, code, message, envelope?.details);
  }

  return payload as T;
}

/**
 * multipart 文件上传：与 apiRequest 同一错误协议，但 body 为 FormData（不设 content-type，浏览器自带 boundary）。
 * 仅用于资料库文件导入等二进制上传场景。
 */
export async function apiUpload<T = unknown>(path: string, form: FormData, options: { signal?: AbortSignal } = {}): Promise<T> {
  const url = `/api/v1${path}`;
  const headers: Record<string, string> = { accept: 'application/json' };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers, body: form, signal: options.signal });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw new ApiError(0, 'NETWORK_ERROR', '暂时无法连接服务器，请检查网络后重试');
  }

  if (response.status === 401) {
    notifyUnauthorized();
    throw new ApiError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
  }

  let payload: unknown = undefined;
  const text = await response.text();
  if (text.length > 0) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
  }

  if (!response.ok) {
    const envelope = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
    const code = typeof envelope?.code === 'string' ? envelope.code : 'REQUEST_FAILED';
    const message =
      typeof envelope?.message === 'string' && envelope.message.length > 0
        ? envelope.message
        : `上传失败（${response.status}），请稍后重试`;
    throw new ApiError(response.status, code, message, envelope?.details);
  }

  return payload as T;
}
