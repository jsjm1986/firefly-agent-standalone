/**
 * AppError 归位：架构契约归属 @firefly/shared。
 *
 * 注意：repository 中的冲突错误（AUTH_EMAIL_EXISTS / INVITATION_INVALID /
 * USAGE_LIMIT_EXCEEDED）仍是纯 Error 消息匹配，路由层按 message / pg 23505 识别，
 * 不得改成 AppError。
 */
export { AppError } from '@firefly/shared';
