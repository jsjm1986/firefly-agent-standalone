/**
 * BigInt 有理数引擎 —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/domain/trade-core.cjs` 的数值内核。
 *
 * 所有金额计算以有理数（n/d，全程最简约分）进行，只在输出层按币种精度做
 * 半进位（half-up）舍入，绝不使用浮点中间表示。
 */

export interface Rat {
  readonly n: bigint;
  readonly d: bigint;
}

const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) {
    const t = b;
    b = a % b;
    a = t;
  }
  return a || 1n;
};

/** 构造最简有理数；分母为 0 抛错；负号统一归入分子。 */
export function rat(n: bigint, d: bigint = 1n): Rat {
  if (d === 0n) throw Error('Division by zero');
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}

/** 解析十进制字符串（最多 10 位小数）为有理数；非法输入抛错。 */
export function dec(v: unknown): Rat {
  const s = String(v ?? '').trim();
  if (!/^-?\d+(?:\.\d{1,10})?$/.test(s)) throw Error('Invalid decimal');
  const [a, b = ''] = s.split('.') as [string, string?];
  return rat(BigInt(a + b), 10n ** BigInt(b.length));
}

export const add = (a: Rat, b: Rat): Rat => rat(a.n * b.d + b.n * a.d, a.d * b.d);
export const sub = (a: Rat, b: Rat): Rat => rat(a.n * b.d - b.n * a.d, a.d * b.d);
export const mul = (a: Rat, b: Rat): Rat => rat(a.n * b.n, a.d * b.d);
export const div = (a: Rat, b: Rat): Rat => rat(a.n * b.d, a.d * b.n);
export const zero: Rat = rat(0n);
export const one: Rat = rat(1n);

/** 按 places 位小数做半进位舍入，返回整数化的“ scaled ”值。 */
export function rounded(r: Rat, places = 2): bigint {
  const s = 10n ** BigInt(places);
  const n = r.n * s;
  const sign = n < 0n ? -1n : 1n;
  return sign * (((n < 0n ? -n : n) * 2n + r.d) / (2n * r.d));
}

/** 格式化为定长小数字符串（四舍五入半进位）。 */
export function fixed(r: Rat, places = 2): string {
  const n = rounded(r, places);
  const s = n < 0n ? '-' : '';
  const v = (n < 0n ? -n : n).toString().padStart(places + 1, '0');
  return s + (places ? v.slice(0, -places) + '.' + v.slice(-places) : v);
}

/** 转为 number（先经 fixed 舍入到 places 位）。 */
export function number(r: Rat, places = 6): number {
  return Number(fixed(r, places));
}

/** 金额/数量输入校验：非负、最多 8 位小数、不超过 1e12。 */
export const validAmount = (v: unknown): boolean => /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/.test(String(v ?? '').trim()) && Number(v) <= 1e12;

/** 严格正数校验。 */
export const positiveAmount = (v: unknown): boolean => validAmount(v) && Number(v) > 0;

/** 严格 yyyy-mm-dd 真实日期校验（排除 2025-02-30 等）。 */
export const dateOk = (v: string | null | undefined): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(v || '') &&
  !Number.isNaN(Date.parse(v + 'T00:00:00Z')) &&
  new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
