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
import { hashPassword } from '@firefly/domain';
import type { ServerEnv } from '../env.js';
import type { MeteringStore } from '../model/metering.js';

export function assertPlatformOperator(env: ServerEnv, email: string): void {
  const operators = env.PLATFORM_OPERATOR_EMAILS.split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!operators.includes(email.toLowerCase())) {
    throw new AppError(403, 'PLATFORM_OPERATOR_REQUIRED', '平台运营后台仅平台操作员可达');
  }
}

const provisionSchema = z.object({
  tenantName: z.string().trim().min(2).max(100),
  displayName: z.string().trim().min(1).max(60),
  email: z.string().trim().email('邮箱格式不正确'),
  password: z.string().min(10, '密码至少 10 位').max(128),
  // 运营指定种子额度（分）：缺省走 env 全局默认——批量试用开户的成本阀门，上限封顶防手滑
  seedCents: z.number().int().min(0).max(100000).optional(),
});

export async function registerPlatformAdminRoutes(
  app: FastifyInstance,
  deps: { env: ServerEnv; repository: Repository; metering?: MeteringStore },
): Promise<void> {
  const { env, repository, metering } = deps;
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

  // 运营侧租户入账——安全终审整改后的正向充值唯一通道：
  // 租户自助充值端点已收闸（正向仅限操作员），线下收款/对公转账确认后由操作员在此入账。
  app.post('/api/v1/platform/tenants/:tenantId/recharge', { preHandler: gate }, async (request) => {
    const { tenantId } = z.object({ tenantId: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        amountCents: z.number().int().safe().min(1, '入账金额必须为正').max(100_000_000, '单次入账幅度超限——大额请分批'),
        note: z.string().trim().min(1, '备注必填留痕（建议含付款凭证号/对公尾号）').max(500),
        idempotencyKey: z.string().trim().min(8).max(120).optional(),
      })
      .parse(request.body);
    const detail = await repository.platformGetTenantDetail(tenantId);
    if (!detail) throw new AppError(404, 'TENANT_NOT_FOUND', '租户不存在');
    if (!metering) throw new AppError(503, 'METERING_UNAVAILABLE', '计量存储不可用');
    const view = await metering.adjustBalance(tenantId, body.amountCents, 'RECHARGE', body.note, request.user.userId, body.idempotencyKey);
    await repository.appendAudit(request.user, {
      action: 'platform.tenant_recharged',
      entityType: 'tenant',
      entityId: tenantId,
      after: { amountCents: body.amountCents, note: body.note, tenantName: detail.tenant.name, balanceAfterCents: view.balanceCents },
    });
    return { ok: true, balanceCents: view.balanceCents };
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

  app.get('/api/v1/platform/users', { preHandler: gate }, async (request) => {
    const { search } = z.object({ search: z.string().trim().max(200).optional() }).parse(request.query);
    return { users: await repository.platformListUsers(search) };
  });

  app.post('/api/v1/platform/tenants', { preHandler: gate }, async (request, reply) => {
    const body = provisionSchema.parse(request.body);
    // 运营开户与自助注册同链同种子额度——不同之处在于不经 SELF_REGISTRATION_ENABLED 闸：
    // 名册操作员的开户权不受公开注册开关影响（关停公开注册后仍可人工开户，这正是 SaaS 运营常态）。
    const isConflict = (error: unknown) =>
      error instanceof Error && (error.message === 'AUTH_EMAIL_EXISTS' || (error as { code?: string }).code === '23505');
    try {
      const created = await repository.registerTenantOwner({
        workspace: { seedWorkspace: true },
        tenantName: body.tenantName,
        displayName: body.displayName,
        email: body.email.toLowerCase(),
        passwordHash: await hashPassword(body.password),
      });
      const seedCents = body.seedCents ?? env.NEW_TENANT_CREDIT_CENTS;
      // 种子额度失败不得吞错：审计随之落 seedCents 会与事实分叉（声称已授信实则未到账）。
      // 失败正态即响亮抛出——DB 级故障下后续 appendAudit 亦同库失败，无额外损失；
      // 幂等冲突不可达（重试开户先撞 EMAIL_ALREADY_REGISTERED）。
      if (seedCents > 0 && metering) {
        await metering.adjustBalance(
          created.tenant.id,
          seedCents,
          'ADJUSTMENT',
          '新租户启用额度（$' + (seedCents / 100).toFixed(2) + '）',
          undefined,
          'tenant-seed:' + created.tenant.id,
        );
      }
      await repository.appendAudit(request.user, {
        action: 'platform.tenant_provisioned',
        entityType: 'tenant',
        entityId: created.tenant.id,
        after: { tenantName: body.tenantName, ownerEmail: body.email.toLowerCase(), seedCents },
      });
      return reply.code(201).send({ ok: true, tenantId: created.tenant.id, ownerUserId: created.member.id });
    } catch (error) {
      if (isConflict(error)) throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', '该邮箱已注册');
      throw error;
    }
  });

  app.post('/api/v1/platform/users/:userId/password', { preHandler: gate }, async (request) => {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(request.params);
    const body = z.object({ password: z.string().min(10, '密码至少 10 位').max(128) }).parse(request.body);
    const account = await repository.getAuthAccountStatus(userId);
    if (!account) throw new AppError(404, 'USER_NOT_FOUND', '用户不存在');
    await repository.platformSetUserPassword(userId, await hashPassword(body.password));
    // 审计只记事实不记密码——散列也不进审计流
    await repository.appendAudit(request.user, {
      action: 'platform.password_reset',
      entityType: 'user',
      entityId: userId,
      after: { tenantId: account.tenantId },
    });
    return { ok: true };
  });

  app.delete('/api/v1/platform/users/:userId', { preHandler: gate }, async (request) => {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(request.params);
    const body = z.object({ confirmEmail: z.string().trim().min(1) }).parse(request.body ?? {});
    const account = await repository.getAuthAccountStatus(userId);
    if (!account) throw new AppError(404, 'USER_NOT_FOUND', '用户不存在');
    // 防线一：禁删自己——操作员删自己等于当场销毁自己的审判席
    if (userId === request.user.userId) {
      throw new AppError(400, 'SELF_DELETE_FORBIDDEN', '不可删除自己的账号');
    }
    // 防线二：末位 ACTIVE OWNER 不可删——租户将成无头账户；应走租户级停用/删除
    const detail = await repository.platformGetTenantDetail(account.tenantId);
    if (detail) {
      const target = detail.members.find((m) => m.id === userId);
      // 输入核验先于业务规则：确认串是操作意图认证，错了就根本不该进入规则评估
      if (body.confirmEmail.toLowerCase() !== (target?.email ?? '').toLowerCase()) {
        throw new AppError(400, 'CONFIRM_EMAIL_MISMATCH', '确认邮箱与账号不一致，删除未执行');
      }
      const activeOwners = detail.members.filter((m) => m.role === 'OWNER' && m.status === 'ACTIVE');
      if (target?.role === 'OWNER' && target.status === 'ACTIVE' && activeOwners.length <= 1) {
        throw new AppError(409, 'SOLE_OWNER', '该账号是租户唯一在用负责人——请改用租户级停用或删除');
      }
      await repository.platformDeleteUser(userId);
      invalidateAccountStatusCache(userId);
      await repository.appendAudit(request.user, {
        action: 'platform.user_deleted',
        entityType: 'user',
        entityId: userId,
        after: { email: target?.email ?? null, tenantId: account.tenantId, tenantName: detail.tenant.name },
      });
      return { ok: true, deleted: true };
    }
    throw new AppError(404, 'USER_NOT_FOUND', '用户不存在');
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
