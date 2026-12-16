import { z } from 'zod';

export const outreachFocus = ['交付周期', '资质与合规', '成本与价值', '样品或试用'] as const;
export type OutreachFocus = (typeof outreachFocus)[number];
export const focusSchema = z.array(z.enum(outreachFocus)).max(outreachFocus.length).optional();
const hints: Record<OutreachFocus, string> = {
  交付周期: '核实对方的期望交付或上线时间，不承诺未经确认的交期',
  资质与合规: '询问适用市场、认证或验收要求，不暗示持有未经核实的证书',
  成本与价值: '结合公开依据讨论使用价值，不披露底价、虚构节省比例或承诺折扣',
  样品或试用: '询问样品测试或服务试用的范围与评估方式，不承诺免费提供',
};
export function focusPrompt(focus?: OutreachFocus[]) {
  return [...new Set(focus)].map((key) => hints[key]).join('。');
}
