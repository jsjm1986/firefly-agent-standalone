/**
 * 鉴权路由：注册 / 登录 / 当前身份。
 * 中文错误文案与旧系统语义保持一致；JWT 有效期 12h。
 */
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { hashPassword, verifyPassword } from '@firefly/domain';
import type { ServerEnv } from '../env.js';
import { rateLimitErrorBuilder, rateLimitKey } from '../rate-limit.js';
import type { Repository } from '../db/types.js';
import { ANBO_DEMO_EMAIL, ANBO_DEMO_TENANT_NAME, anboDemoPrincipal, type AnboDemoSeed } from '../db/seed.js';
import { authenticate } from './index.js';

const passwordSchema = z
  .string()
  .min(10, '密码至少 10 位')
  .max(128, '密码不能超过 128 位')
  .regex(/[A-Za-z]/, '密码需包含字母')
  .regex(/\d/, '密码需包含数字');
const safeName = (max: number) =>
  z
    .string()
    .trim()
    .min(2, '名称至少 2 个字符')
    .max(max)
    .refine((value) => !/[<>]/.test(value), '名称不能包含尖括号');

const registerSchema = z.object({
  tenantName: safeName(100),
  displayName: safeName(60),
  email: z.string().trim().email('邮箱格式不正确'),
  password: passwordSchema,
});
const loginSchema = z
  .object({
    login: z.string().trim().min(1).max(254).optional(),
    email: z.string().trim().min(1).max(254).optional(),
    password: z.string().min(1, '请输入密码').max(128),
  })
  .refine((value) => value.login || value.email, '请输入邮箱或登录名');
const acceptSchema = z.object({ token: z.string().min(32), displayName: safeName(60), password: passwordSchema });
const inviteSchema = z.object({
  email: z.string().trim().email('邮箱格式不正确'),
  role: z.enum(['ADMIN', 'OPERATOR', 'REVIEWER', 'VIEWER']),
});

const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
const isConflict = (error: unknown) =>
  error instanceof Error && (error.message === 'AUTH_EMAIL_EXISTS' || (error as { code?: string }).code === '23505');

export type AuthRoutesContext = {
  env: ServerEnv;
  repository: Repository;
  seedAnboDemo?: AnboDemoSeed;
  metering?: import('../model/metering.js').MeteringStore;
};

export async function registerAuthRoutes(app: FastifyInstance, context: AuthRoutesContext): Promise<void> {
  app.get('/api/v1/auth/config', async () => ({ selfRegistrationEnabled: context.env.SELF_REGISTRATION_ENABLED }));

  app.post(
    '/api/v1/auth/register',
    {
      config: {
        rateLimit: {
          max: context.env.RATE_LIMIT_REGISTER_MAX,
          timeWindow: '1 hour',
          keyGenerator: rateLimitKey,
          errorResponseBuilder: rateLimitErrorBuilder('注册请求过于频繁，请稍后再试'),
        },
      },
    },
    async (request, reply) => {
      if (!context.env.SELF_REGISTRATION_ENABLED) {
        throw new AppError(403, 'REGISTRATION_DISABLED', '当前仅开放邀请注册');
      }
      const body = registerSchema.parse(request.body);
      try {
        const created = await context.repository.registerTenantOwner({
          workspace: { seedWorkspace: true },
          displayName: body.displayName,
          tenantName: body.tenantName,
          email: body.email.toLowerCase(),
          passwordHash: await hashPassword(body.password),
        });
        if (!created.workspace) throw new AppError(500, 'WORKSPACE_REQUIRED', '企业开通失败');
        // 新租户种子额度（拍板：注册送种子余额，TRIAL_DAYS 安慰剂链已退役）——
        // 幂等键天然防重：同租户种子入账至多一次。种子失败不击沉注册（账户已成立，可事后补登）。
        const seedCents = context.env.NEW_TENANT_CREDIT_CENTS;
        if (seedCents > 0 && context.metering) {
          await context.metering
            .adjustBalance(
              created.tenant.id,
              seedCents,
              'ADJUSTMENT',
              '新租户启用额度（$' + (seedCents / 100).toFixed(2) + '）',
              undefined,
              'tenant-seed:' + created.tenant.id,
            )
            .catch(() => undefined);
        }
        const { company } = created.workspace;
        return reply.code(201).send({
          token: app.jwt.sign(created.principal, { expiresIn: '12h' }),
          principal: created.principal,
          tenant: created.tenant,
          member: created.member,
          company,
        });
      } catch (error) {
        if (isConflict(error)) throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', '该邮箱已注册');
        throw error;
      }
    },
  );

  app.post(
    '/api/v1/auth/login',
    {
      config: {
        rateLimit: {
          max: context.env.RATE_LIMIT_LOGIN_MAX,
          timeWindow: '5 minutes',
          keyGenerator: rateLimitKey,
          errorResponseBuilder: rateLimitErrorBuilder('尝试过于频繁，请 5 分钟后再试'),
        },
      },
    },
    async (request) => {
      const body = loginSchema.parse(request.body);
      const loginName = (body.login ?? body.email ?? '').toLowerCase();
      if (
        context.env.NODE_ENV !== 'production' &&
        context.env.DEMO_LOGIN_PASSWORD &&
        loginName === 'egoint' &&
        body.password === context.env.DEMO_LOGIN_PASSWORD
      ) {
        const principal = anboDemoPrincipal();
        await context.repository.bootstrapPrincipal(principal, ANBO_DEMO_TENANT_NAME);
        if (context.seedAnboDemo) await context.seedAnboDemo(context.repository, principal);
        return {
          token: app.jwt.sign(principal, { expiresIn: '12h' }),
          principal,
          displayName: 'Egoint 测试账号',
        };
      }

      const identity = await context.repository.findAuthIdentity(loginName);
      if (!identity || identity.status !== 'ACTIVE' || !(await verifyPassword(body.password, identity.passwordHash))) {
        throw new AppError(401, 'INVALID_CREDENTIALS', '账号或密码不正确');
      }
      // 平台吊销闸：租户被停用即全租户拒登（成员停用已由 identity.status 拦截）。
      const account = await context.repository.getAuthAccountStatus(identity.userId).catch(() => null);
      if (account && (account.userStatus !== 'ACTIVE' || account.tenantStatus !== 'ACTIVE')) {
        throw new AppError(403, 'ACCOUNT_DISABLED', '账号已停用，请联系平台运营方');
      }
      void context.repository.touchLastLogin(identity.userId);
      const principal = { tenantId: identity.tenantId, userId: identity.userId, email: identity.email, role: identity.role };
      return {
        token: app.jwt.sign({ ...principal, credentialSession: true }, { expiresIn: '12h' }),
        principal,
        displayName: identity.displayName,
      };
    },
  );

  app.post(
    '/api/v1/auth/accept-invitation',
    {
      config: {
        rateLimit: {
          max: context.env.RATE_LIMIT_REGISTER_MAX,
          timeWindow: '1 hour',
          keyGenerator: rateLimitKey,
          errorResponseBuilder: rateLimitErrorBuilder('请求过于频繁，请稍后再试'),
        },
      },
    },
    async (request, reply) => {
      const body = acceptSchema.parse(request.body);
      const hash = tokenHash(body.token);
      const invitation = await context.repository.findInvitationByTokenHash(hash);
      if (!invitation || invitation.status !== 'PENDING') throw new AppError(410, 'INVITATION_INVALID', '邀请链接无效或已过期');
      try {
        const accepted = await context.repository.acceptInvitation({
          tokenHash: hash,
          displayName: body.displayName,
          passwordHash: await hashPassword(body.password),
        });
        return reply
          .code(201)
          .send({ token: app.jwt.sign({ ...accepted.principal, credentialSession: true }, { expiresIn: '12h' }), ...accepted });
      } catch (error) {
        if (isConflict(error)) throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', '该邮箱已注册');
        throw new AppError(410, 'INVITATION_INVALID', '邀请链接无效或已过期');
      }
    },
  );

  app.post('/api/v1/tenant/invitations', { preHandler: authenticate }, async (request, reply) => {
    if (!['OWNER', 'ADMIN'].includes(request.user.role)) throw new AppError(403, 'FORBIDDEN', '无权执行此操作');
    const body = inviteSchema.parse(request.body);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 72 * 3_600_000).toISOString();
    const invitation = await context.repository.createInvitation(request.user, {
      ...body,
      email: body.email.toLowerCase(),
      tokenHash: tokenHash(token),
      expiresAt,
    });
    // 审计不记录令牌本体，只记受邀邮箱/角色/过期时间。
    await context.repository.appendAudit(request.user, {
      action: 'tenant_invitation.created',
      entityType: 'tenant_invitation',
      entityId: invitation.id,
      after: { email: invitation.email, role: invitation.role, expiresAt },
    });
    return reply.code(201).send({
      invitation,
      invitationToken: token,
      deliveryMode: 'MANUAL_COPY',
      warning: '尚未接入事务邮件，邀请令牌仅显示本次，请通过安全渠道发送',
    });
  });

  app.get('/api/v1/me', { preHandler: authenticate }, async (request) => {
    const tenant = await context.repository.getTenant(request.user);
    const member = (await context.repository.listTenantMembers(request.user)).find(
      (item) => item.id === request.user.userId && item.status === 'ACTIVE',
    );
    if (!tenant || !member) throw new AppError(401, 'SESSION_PRINCIPAL_NOT_FOUND', '登录身份已失效，请重新登录');
    // 平台操作员名册投影：前端据此决定是否露出平台后台入口（闸本体在服务端，此为纯呈现提示）。
    const operators = context.env.PLATFORM_OPERATOR_EMAILS.split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    const platformOperator = operators.includes(request.user.email.toLowerCase());
    return { principal: request.user, tenant, member, platformOperator };
  });

  // 自助改密（安全终审 Wave 1）：141 家批次租户持初始密码，改密能力是凭证卫生的基本盘——
  // 此前全系统无任何自助路径，忘记密码=永久锁死。核验当前密码后才允许轮换。
  // 本端点是密码oracle，与登录同强度限流（IP 维度——认证只证明身份不免疫本机爆破）。
  app.post(
    '/api/v1/auth/change-password',
    {
      preHandler: authenticate,
      config: {
        rateLimit: {
          max: context.env.RATE_LIMIT_LOGIN_MAX,
          timeWindow: '5 minutes',
          keyGenerator: rateLimitKey,
          errorResponseBuilder: rateLimitErrorBuilder('尝试过于频繁，请 5 分钟后再试'),
        },
      },
    },
    async (request) => {
      const body = z
        .object({ currentPassword: z.string().min(1, '请输入当前密码').max(128), newPassword: passwordSchema })
        .parse(request.body);
      const identity = await context.repository.findAuthIdentity(request.user.email.toLowerCase());
      if (!identity || identity.userId !== request.user.userId) {
        throw new AppError(401, 'SESSION_PRINCIPAL_NOT_FOUND', '登录身份已失效，请重新登录');
      }
      // 401 在 web 客户端语义=「会话失效强制登出」（apiRequest 全局处理）——当前密码输错
      // 是表单输入校验失败而非会话失效，必须以 400+专属码返回，否则用户被自己的错误密码踢出登录。
      if (!(await verifyPassword(body.currentPassword, identity.passwordHash))) {
        throw new AppError(400, 'INVALID_CURRENT_PASSWORD', '当前密码不正确');
      }
      await context.repository.platformSetUserPassword(request.user.userId, await hashPassword(body.newPassword));
      // 审计只记事实不记密码——散列也不进审计流（与平台侧重置同纪律）
      await context.repository.appendAudit(request.user, {
        action: 'auth.password_changed',
        entityType: 'user',
        entityId: request.user.userId,
      });
      return { ok: true };
    },
  );

  // OWNER/ADMIN 重置本租户成员密码——成员忘密的租户内恢复路径（平台侧重置是兜底）。
  app.post('/api/v1/tenant/members/:userId/reset-password', { preHandler: authenticate }, async (request) => {
    if (!['OWNER', 'ADMIN'].includes(request.user.role)) throw new AppError(403, 'FORBIDDEN', '无权执行此操作');
    const { userId } = z.object({ userId: z.string().uuid() }).parse(request.params);
    const body = z.object({ newPassword: passwordSchema }).parse(request.body);
    const members = await context.repository.listTenantMembers(request.user);
    const target = members.find((m) => m.id === userId);
    if (!target) throw new AppError(404, 'MEMBER_NOT_FOUND', '成员不存在'); // 跨租户统一 404 防枚举
    await context.repository.platformSetUserPassword(userId, await hashPassword(body.newPassword));
    await context.repository.appendAudit(request.user, {
      action: 'tenant.member_password_reset',
      entityType: 'user',
      entityId: userId,
      after: { targetEmail: target.email, role: target.role },
    });
    return { ok: true };
  });
}

export { ANBO_DEMO_EMAIL };
