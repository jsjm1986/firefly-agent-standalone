/**
 * 客户池阶段枚举唯一定版（FE-06，用户拍板按文档五段归口）。
 * 筛选 chips、客户表、导入建议、统计口径四处必须引用同一枚举定义。
 *
 * 兼容：旧四段写法（高意向/报价中、已成交/复购）在读取边界一律经
 * normalizeCustomerStage 归一——存量 profile.importStage 数据免迁移脚本。
 */
export const CUSTOMER_STAGES = ['待首次触达', '多渠道跟进中', '高意向报价', '样品测试中', '已成交复购'] as const;

export type CustomerStage = (typeof CUSTOMER_STAGES)[number];

const LEGACY_MAP: Record<string, CustomerStage> = {
  '高意向/报价中': '高意向报价',
  '已成交/复购': '已成交复购',
  // 极早期变体兜底（斜杠/空格差异）。
  高意向报价中: '高意向报价',
  '已成交/重复采购': '已成交复购',
};

/** 归一化任意历史阶段写法到定版五段；无法识别时原样返回（调用方决定是否兜底）。 */
export function normalizeCustomerStage(raw: string | undefined | null): CustomerStage | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if ((CUSTOMER_STAGES as readonly string[]).includes(trimmed)) return trimmed as CustomerStage;
  return LEGACY_MAP[trimmed];
}
