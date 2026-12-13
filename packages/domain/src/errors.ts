/**
 * 错误协议 —— 逐行语义移植自旧系统 `系统文件/apps/api/dist/src/lib/errors.js`。
 * `{ error: { code, message, details? }, requestId }` 中的 error 部分由本类承载。
 *
 * 注意：`@firefly/shared` 稳定后可在 server 侧做类型适配；
 * domain 包保持存储/框架无关，不依赖 fastify。
 */
export class AppError extends Error {
  statusCode: number;
  code: string;
  details: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);
export const forbidden = (message = '无权执行此操作'): AppError => new AppError(403, 'FORBIDDEN', message);
