/**
 * 登录会话本地记录：token 之外的轻量用户信息（邮箱/姓名），
 * 仅用于界面展示，权威身份以 JWT 为准。
 */
import type { AuthResult } from '../contracts/types';
import { isRecord } from '../utils/parse';

const USER_STORAGE_KEY = 'firefly-agent-user';

export type SessionUser = {
  email: string;
  displayName?: string;
  role?: string;
};

export function saveSessionUser(user: unknown): void {
  if (!isRecord(user)) return;
  const email = typeof user.email === 'string' ? user.email : '';
  const record: SessionUser = {
    email,
    ...(typeof user.displayName === 'string' ? { displayName: user.displayName } : {}),
    ...(typeof user.role === 'string' ? { role: user.role } : {}),
  };
  try {
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // 存储失败不影响登录。
  }
}

export function saveAuthenticatedUser(result: AuthResult, login: string): void {
  saveSessionUser({
    email: result.member?.email ?? result.principal?.email ?? result.user?.email ?? login,
    displayName: result.member?.displayName ?? result.displayName ?? result.user?.displayName,
    role: result.member?.role ?? result.principal?.role ?? result.user?.role,
  });
}

export function loadSessionUser(): SessionUser | null {
  try {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.email !== 'string') return null;
    return {
      email: parsed.email,
      ...(typeof parsed.displayName === 'string' ? { displayName: parsed.displayName } : {}),
      ...(typeof parsed.role === 'string' ? { role: parsed.role } : {}),
    };
  } catch {
    return null;
  }
}

export function clearSessionUser(): void {
  localStorage.removeItem(USER_STORAGE_KEY);
}
