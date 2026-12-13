import { z } from 'zod';

const precise = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

/** 不补造发布日期。仅年份、年月、非法日历日期既不能写入时间戳，也不能证明近期采购。 */
export function sourceDate(raw: unknown): string | null {
  const result = precise.safeParse(typeof raw === 'string' ? raw.trim() : raw);
  if (!result.success || !Number.isFinite(Date.parse(result.data)) || result.data.startsWith('0000-')) return null;
  return new Date(result.data).toISOString();
}
