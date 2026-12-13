/**
 * 防御性解析工具：后端联调期间响应形状可能漂移，
 * 所有 wire 数据经这里的安全读取函数收敛，undefined/类型不符一律给默认值。
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

export function asStringOrUndefined(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  return fallback;
}

export function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** 从对象中安全读取一层属性。 */
export function pick(obj: unknown, key: string): unknown {
  return isRecord(obj) ? obj[key] : undefined;
}

/** 枚举型字段收敛：值在候选列表内才接受，否则回退。 */
export function asEnum<T extends string>(value: unknown, candidates: readonly T[], fallback: T): T {
  if (typeof value === 'string' && (candidates as readonly string[]).includes(value)) {
    return value as T;
  }
  return fallback;
}
