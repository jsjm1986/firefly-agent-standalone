/**
 * 安玻（ANBO）演练租户种子接入点 + 注册/登录引导支持。
 *
 * 安玻 demo seed 的业务内容（公开演练样本数据）按架构契约归属 @firefly/domain
 * （`demo/anbo-demo` 移植项）。该包目前尚未就绪，因此本文件只定义接入契约：
 * - `AnboDemoSeed` 函数类型与 domain 侧 `seedAnboDemo(repository, principal)` 签名对齐；
 * - `bootstrapAnboDemo` 完成引导链路：bootstrapPrincipal → ensureTrialSubscription → seed（幂等）。
 * domain 就绪后，装配层（main.ts / auth 登录路由）只需把 `seedAnboDemo` 作为 `seed` 传入，
 * 本文件无需改动。
 *
 * 注册/登录引导查询由 Repository 契约直接支持（本文件仅给出编排）：
 * - registerTenantOwner / findAuthIdentity / acceptInvitation / bootstrapPrincipal /
 *   ensureTrialSubscription 的豁免与语义见 postgres-repository 文件头说明。
 */
import type { Principal, Repository, Subscription, Tenant, TenantMember } from './types.js';

/** 安玻演练租户固定标识（架构契约第 4 节）。 */
export const ANBO_DEMO_TENANT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
export const ANBO_DEMO_USER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
export const ANBO_DEMO_EMAIL = 'egoint@ai.egoint.com';
export const ANBO_DEMO_TENANT_NAME = 'Egoint 测试工作区';

/** 与 @firefly/domain 的 seedAnboDemo 签名对齐的最小接入类型。 */
export type AnboDemoSeed = (repository: Repository, principal: Principal) => Promise<unknown>;

export function anboDemoPrincipal(): Principal {
  return { tenantId: ANBO_DEMO_TENANT_ID, userId: ANBO_DEMO_USER_ID, email: ANBO_DEMO_EMAIL, role: 'OWNER' };
}

export type AnboBootstrapResult = {
  principal: Principal;
  seeded: boolean;
  subscription: Subscription;
};

/**
 * 安玻演练租户引导：幂等创建租户/成员与试用订阅，并执行 demo seed（若提供）。
 * seed 本身按旧系统是幂等的（重复调用直接汇总返回），此处透传不做额外判断。
 */
export async function bootstrapAnboDemo(
  repository: Repository,
  options: { seed?: AnboDemoSeed; trialDays?: number; tenantName?: string; principal?: Principal } = {},
): Promise<AnboBootstrapResult> {
  const principal = options.principal ?? anboDemoPrincipal();
  await repository.bootstrapPrincipal(principal, options.tenantName ?? ANBO_DEMO_TENANT_NAME);
  const subscription = await repository.ensureTrialSubscription(principal, options.trialDays ?? 14);
  let seeded = false;
  if (options.seed) {
    await options.seed(repository, principal);
    seeded = true;
  }
  return { principal, seeded, subscription };
}

/**
 * 任意租户的开发引导（对应旧 auth dev-session 路径）：
 * bootstrapPrincipal + ensureTrialSubscription，供登录路由在 DEV_LOGIN_ENABLED 下使用。
 */
export async function bootstrapDevPrincipal(
  repository: Repository,
  principal: Principal,
  tenantName: string,
  trialDays = 14,
): Promise<{ tenant: Tenant | null; members: TenantMember[]; subscription: Subscription }> {
  await repository.bootstrapPrincipal(principal, tenantName);
  const subscription = await repository.ensureTrialSubscription(principal, trialDays);
  const [tenant, members] = await Promise.all([repository.getTenant(principal), repository.listTenantMembers(principal)]);
  return { tenant, members, subscription };
}
