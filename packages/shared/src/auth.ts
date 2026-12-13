/**
 * 鉴权与多租户类型（契约第 4 节）。
 */

/** 角色枚举：OWNER/ADMIN 管理成员、集成、账单；OPERATOR 日常运营；REVIEWER 复核；VIEWER 只读。 */
export type Role = 'OWNER' | 'ADMIN' | 'OPERATOR' | 'REVIEWER' | 'VIEWER';

export const ROLES: readonly Role[] = ['OWNER', 'ADMIN', 'OPERATOR', 'REVIEWER', 'VIEWER'];

/** JWT 载荷对应的主体信息，12h 过期由签发侧控制。 */
export type Principal = {
  tenantId: string;
  userId: string;
  email: string;
  role: Role;
};
