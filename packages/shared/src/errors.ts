/**
 * 错误协议（沿用旧系统语义，契约第 3 节）。
 *
 * 所有 API 错误统一为 ErrorEnvelope：{ error: { code, message, details? }, requestId }。
 * 用户可见文案一律中文。
 */

/** 统一错误信封：服务端所有错误响应的 wire 格式。 */
export type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  requestId: string;
};

/**
 * 应用错误基类。statusCode 决定 HTTP 状态码，code 为机器可读错误码，
 * message 为中文用户可读消息，details 可选携带结构化上下文。
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** 404：资源不存在或跨租户不可见（跨租户访问一律返回 404 而非 403）。 */
export function notFound(message: string, details?: unknown): AppError {
  return new AppError(404, 'NOT_FOUND', message, details);
}

/** 403：已认证但权限不足。 */
export function forbidden(message: string, details?: unknown): AppError {
  return new AppError(403, 'FORBIDDEN', message, details);
}

/** 401：未认证或令牌失效。 */
export function unauthenticated(message: string, details?: unknown): AppError {
  return new AppError(401, 'UNAUTHENTICATED', message, details);
}

/** 400：入参校验失败（zod 校验失败统一映射到此）。 */
export function validationError(message: string, details?: unknown): AppError {
  return new AppError(400, 'VALIDATION_ERROR', message, details);
}

/** 409：状态冲突（如重复审批、并发修改）。 */
export function conflict(message: string, details?: unknown): AppError {
  return new AppError(409, 'CONFLICT', message, details);
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/**
 * 把任意错误转换为统一错误信封。AppError 按自身协议输出；
 * 未知错误统一脱敏为 500 中文提示，不泄露内部细节。
 */
export function toErrorEnvelope(error: unknown, requestId: string): { statusCode: number; body: ErrorEnvelope } {
  if (error instanceof AppError) {
    const body: ErrorEnvelope = {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
      requestId,
    };
    return { statusCode: error.statusCode, body };
  }
  return {
    statusCode: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message: '服务内部错误，请稍后重试',
      },
      requestId,
    },
  };
}
