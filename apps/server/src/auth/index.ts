/**
 * 鉴权 preHandler：JWT 12h（签发侧控制）+ 角色矩阵。
 *
 * principal = { tenantId, userId, email, role }；跨租户数据访问一律由 repository
 * 过滤后以 404 呈现。FIREFLY_PRIVATE_TENANT_ID 命中的租户必须使用真实凭证会话。
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import '@fastify/jwt';
import { forbidden, unauthenticated, type Principal, type Role } from '@firefly/shared';
import type { ServerEnv } from '../env.js';
import { enterMeteringContext } from '../model/metering.js';

export type AuthPrincipal = Principal & { credentialSession?: boolean };

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthPrincipal;
    user: AuthPrincipal;
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthPrincipal;
  }
  interface FastifyInstance {
    /** 装配层注入的服务端环境（用于认证阶段的私有租户凭证约束）。 */
    fireflyEnv?: ServerEnv;
  }
}

function readPrincipal(value: unknown): AuthPrincipal | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row['tenantId'] !== 'string' ||
    typeof row['userId'] !== 'string' ||
    typeof row['email'] !== 'string' ||
    typeof row['role'] !== 'string'
  ) {
    return null;
  }
  return {
    tenantId: row['tenantId'],
    userId: row['userId'],
    email: row['email'],
    role: row['role'] as Role,
    ...(row['credentialSession'] === true ? { credentialSession: true } : {}),
  };
}

/**
 * 账号吊销热路径：平台停用租户/成员后，已签发 JWT 须在短窗口内失效。
 * JWT 本身无状态（12h），故认证链内做状态复核——30s 进程内缓存摊薄热路径成本，
 * 最坏吊销延迟 30s（单实例部署语义诚实；多实例时需换共享失效通道）。
 * 装配层在启动时注入仓储查找；未注入（纯测试装配）时跳过复核，不改变旧行为。
 */
type AccountStatusLookup = (userId: string) => Promise<{ userStatus: string; tenantId: string; tenantStatus: string } | null>;
let accountStatusLookup: AccountStatusLookup | null = null;
const statusCache = new Map<string, { userStatus: string; tenantStatus: string; at: number }>();
const STATUS_CACHE_TTL_MS = 30_000;

export function injectAccountStatusLookup(lookup: AccountStatusLookup): void {
  accountStatusLookup = lookup;
  statusCache.clear();
}

/** 停用/启用操作后立即吊销缓存条目——操作端零延迟生效，不等 TTL。 */
export function invalidateAccountStatusCache(userId?: string): void {
  if (userId) statusCache.delete(userId);
  else statusCache.clear();
}

async function assertAccountActive(principal: AuthPrincipal): Promise<void> {
  if (!accountStatusLookup) return;
  const cached = statusCache.get(principal.userId);
  if (cached && Date.now() - cached.at < STATUS_CACHE_TTL_MS) {
    if (cached.userStatus !== 'ACTIVE' || cached.tenantStatus !== 'ACTIVE') throw unauthenticated('账号已停用，请联系平台运营方');
    return;
  }
  const row = await accountStatusLookup(principal.userId).catch(() => null);
  if (!row) return; // 查找失败/用户不存在（演示主体等）：不阻塞，保持旧行为
  statusCache.set(principal.userId, { userStatus: row.userStatus, tenantStatus: row.tenantStatus, at: Date.now() });
  if (row.userStatus !== 'ACTIVE' || row.tenantStatus !== 'ACTIVE') throw unauthenticated('账号已停用，请联系平台运营方');
}

/** 认证 preHandler：失败统一 401 UNAUTHENTICATED。私有案例租户必须是真实凭证会话（对齐旧 auth.js）。 */
export async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  try {
    await request.jwtVerify();
  } catch {
    throw unauthenticated('请先登录');
  }
  const principal = readPrincipal(request.user);
  if (!principal) throw unauthenticated('登录令牌无效，请重新登录');
  request.user = principal;
  await assertAccountActive(principal);
  if (request.server.fireflyEnv) assertCredentialSessionIfPrivate(principal, request.server.fireflyEnv);
  // BE-12：认证链内建立计量基线上下文（租户归属兜底）——路由内直接模型调用
  // （如邮件翻译）由此覆盖；工作流/主对话的嵌套上下文会精确覆盖能力名。
  enterMeteringContext({ tenantId: principal.tenantId, capability: 'http-request' });
}

/** 私有案例空间凭证约束（env 未设置时永不命中）。 */
export function assertCredentialSessionIfPrivate(principal: AuthPrincipal, env: ServerEnv): void {
  if (env.FIREFLY_PRIVATE_TENANT_ID && principal.tenantId === env.FIREFLY_PRIVATE_TENANT_ID && principal.credentialSession !== true) {
    throw forbidden('请使用企业账户登录');
  }
}

/** 角色守卫。先执行认证，再校验角色。 */
export function requireRole(...roles: Role[]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await authenticate(request, reply);
    if (!roles.includes(request.user.role)) {
      throw forbidden('无权执行此操作');
    }
  };
}

export const writeRoles: Role[] = ['OWNER', 'ADMIN', 'OPERATOR'];
export const reviewRoles: Role[] = ['OWNER', 'ADMIN', 'OPERATOR', 'REVIEWER'];
export const adminRoles: Role[] = ['OWNER', 'ADMIN'];
