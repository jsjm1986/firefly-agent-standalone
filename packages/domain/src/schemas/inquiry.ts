/**
 * 询盘意向评估 zod schema + JSON schema。
 * 设计约束：意向标签是会话级派生事实——模型只读不写业务状态；
 * 类型与热度必须可从会话内容引用证据，不得把礼貌性回复判为高意向。
 */
import { z } from 'zod';

export const inquiryTypes = ['RFQ', 'PRICE_INQUIRY', 'SAMPLE_REQUEST', 'ORDER_FOLLOWUP', 'TECHNICAL_CONSULT', 'GENERAL'] as const;
export const inquiryHeats = ['HIGH', 'MEDIUM', 'LOW'] as const;

export const inquiryAssessmentSchema = z.object({
  inquiryType: z.enum(inquiryTypes),
  heat: z.enum(inquiryHeats),
  /** 一句话中文摘要（列表行悬浮/详情用），必须引用会话中的具体事项。 */
  summary: z.string().min(1).max(200),
  /** 判定依据：引用会话内真实信号（原文片段转述），最多 3 条。 */
  signals: z.array(z.string().min(1).max(300)).max(3),
});

export type InquiryAssessment = z.infer<typeof inquiryAssessmentSchema>;

export const inquiryAssessmentJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['inquiryType', 'heat', 'summary', 'signals'],
  properties: {
    inquiryType: { type: 'string', enum: [...inquiryTypes] },
    heat: { type: 'string', enum: [...inquiryHeats] },
    summary: { type: 'string', minLength: 1, maxLength: 200 },
    signals: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 300 }, maxItems: 3 },
  },
} as const;
