/**
 * 平台运营后台（/api/v1/platform/*）——跨租户账号管理。
 *
 * 安全模型：
 * - 名册闸：仅 PLATFORM_OPERATOR_EMAILS 内邮箱可达，空名册=端点整体关闭（纯运维禁用态）；
 *   名册匹配大小写不敏感，与单价簿闸同一语义。
 * - 数据纪律：只暴露元数据与计数（成员/企业/用量/状态），永不输出业务内容
 *   （邮件/对话/客户明文不进平台后台——多租户平台底线）。
 * - 变更全部落审计；停用操作立即吊销该账号的认证缓存（30s TTL 之外的零延迟通道）。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { authenticate, invalidateAccountStatusCache } from '../auth/index.js';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';

export function assertPlatformOperator(env: ServerEnv, email: string): void {
  const operators = env.PLATFORM_OPERATOR_EMAILS.split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!operators.includes(email.toLowerCase())) {
    throw new AppError(403, 'PLATFORM_OPERATOR_REQUIRED', '平台运营后台仅平台操作员可达');
  }
}

export async function registerPlatformAdminRoutes(app: FastifyInstance, deps: { env: ServerEnv; repository: Repository }): Promise<void> {
  const { env, repository } = deps;
  const gate = async (request: Parameters<typeof authenticate>[0], reply: Parameters<typeof authenticate>[1]) => {
    await authenticate(request, reply);
    assertPlatformOperator(env, request.user.email);
  };

  app.get('/api/v1/platform/tenants', { preHandler: gate }, async () => ({
    tenants: await repository.platformListTenants(),
  }));

  app.get('/api/v1/platform/tenants/:tenantId', { preHandler: gate }, async (request) => {
    const { tenantId } = z.object({ tenantId: z.string().uuid() }).parse(request.params);
    const detail = await repository.platformGetTenantDetail(tenantId);
    if (!detail) throw new AppError(404, 'TENANT_NOT_FOUND', '租户不存在');
    return detail;
  });

  app.post('/api/v1/platform/tenants/:tenantId/status', { preHandler: gate }, async (request) => {
    const { tenantId } = z.object({ tenantId: z.string().uuid() }).parse(request.params);
    const body = z.object({ status: z.enum(['ACTIVE', 'DISABLED']), note: z.string().trim().max(500).optional() }).parse(request.body);
    const detail = await repository.platformGetTenantDetail(tenantId);
    if (!detail) throw new AppError(404, 'TENANT_NOT_FOUND', '租户不存在');
    // 自锁防护：操作员停用自己所在租户会立即吊销自身会话——允许但不许无意为之。
    if (tenantId === request.user.tenantId && body.status === 'DISABLED' && body.note !== undefined && body.note.length === 0) {
      throw new AppError(400, 'SELF_DISABLE_NEEDS_NOTE', '停用本租户需填写原因备查');
    }
    await repository.platformSetTenantStatus(tenantId, body.status, body.note);
    // 立即吊销该租户全部成员的认证缓存
    for (const member of detail.members) invalidateAccountStatusCache(member.id);
    await repository.appendAudit(request.user, {
      action: body.status === 'DISABLED' ? 'platform.tenant_disabled' : 'platform.tenant_enabled',
      entityType: 'tenant',
      entityId: tenantId,
      after: { status: body.status, note: body.note ?? null, tenantName: detail.tenant.name },
    });
    return { ok: true, status: body.status };
  });

  app.delete('/api/v1/platform/tenants/:tenantId', { preHandler: gate }, async (request) => {
    const { tenantId } = z.object({ tenantId: z.string().uuid() }).parse(request.params);
    const body = z.object({ confirmName: z.string().trim().min(1) }).parse(request.body ?? {});
    const detail = await repository.platformGetTenantDetail(tenantId);
    if (!detail) throw new AppError(404, 'TENANT_NOT_FOUND', '租户不存在');
    // 三道前置防线，顺序即语义：先存在、再禁自毁、再要求已停用、最后键名确认。
    if (tenantId === request.user.tenantId) {
      throw new AppError(400, 'SELF_DELETE_FORBIDDEN', '不可删除本租户——平台操作员须在他租户之外存续');
    }
    if (detail.tenant.status !== 'DISABLED') {
      throw new AppError(409, 'TENANT_MUST_BE_DISABLED', '须先停用租户方可删除——停用是删除的观察期');
    }
    if (body.confirmName !== detail.tenant.name) {
      throw new AppError(400, 'CONFIRM_NAME_MISMATCH', '确认名称与租户名不一致，删除未执行');
    }
    // 审计先行且落在操作员自己的租户流：目标销毁后证据仍在（audit_events 随
    // 目标租户 CASCADE——写进目标流等于没写）。快照关键元数据供事后查证。
    await repository.appendAudit(request.user, {
      action: 'platform.tenant_deleted',
      entityType: 'tenant',
      entityId: tenantId,
      after: {
        tenantName: detail.tenant.name,
        memberCount: detail.members.length,
        companyCount: detail.companies.length,
        balanceCents: detail.tenant.balanceCents,
        spentCents: detail.tenant.spentCents,
      },
    });
    await repository.platformDeleteTenant(tenantId);
    for (const member of detail.members) invalidateAccountStatusCache(member.id);
    return { ok: true, deleted: true };
  });

  app.post('/api/v1/platform/users/:userId/status', { preHandler: gate }, async (request) => {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(request.params);
    const body = z.object({ status: z.enum(['ACTIVE', 'DISABLED']), note: z.string().trim().max(500).optional() }).parse(request.body);
    const account = await repository.getAuthAccountStatus(userId);
    if (!account) throw new AppError(404, 'USER_NOT_FOUND', '用户不存在');
    await repository.platformSetUserStatus(userId, body.status, body.note);
    invalidateAccountStatusCache(userId);
    await repository.appendAudit(request.user, {
      action: body.status === 'DISABLED' ? 'platform.user_disabled' : 'platform.user_enabled',
      entityType: 'user',
      entityId: userId,
      after: { status: body.status, note: body.note ?? null, tenantId: account.tenantId },
    });
    return { ok: true, status: body.status };
  });
}
