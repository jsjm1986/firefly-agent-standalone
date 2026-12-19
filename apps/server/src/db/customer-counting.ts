/**
 * 客户池统一计数口径（BE-13 指标字典的种子）。
 *
 * 口径决策（2026-12-19 用户拍板）：排除 DISQUALIFIED 与演练客户——
 * 两者仍在列表可见并带标识，但不计入任何「客户池有多少客户」的计数。
 * 此前至少四条管线各自为政：大脑简报排 DISQUALIFIED 不排演练、CRM 汇总
 * 芯片原始行数、工作台概览工具零排除，同屏数字互相矛盾。
 *
 * 适用范围：任何回答「客户池规模」的数字（大脑简报 counts.customers、
 * CRM 汇总条、工作台概览、AI 工具汇总）。按状态分布的分解（queueCounts）
 * 与列表分页 total（可见行数）不属于池规模计数，不适用本口径。
 */

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * 演练客户三重标记（与全仓既有判定对齐）：
 * 操练数据（sourceType EXERCISE）、策展演示数据（dataStatus CURATED_DEMO）、
 * 占位域名（.invalid——占位联系方式生成器的真实输出模式）。
 */
export function isExerciseCustomer(customer: { profile?: unknown; domain?: string | null }): boolean {
  const profile = obj(customer.profile);
  return (
    profile['sourceType'] === 'EXERCISE' ||
    profile['dataStatus'] === 'CURATED_DEMO' ||
    Boolean(customer.domain?.toLowerCase().endsWith('.invalid'))
  );
}

/** 计入客户池统一口径：未停用（非 DISQUALIFIED）且非演练。 */
export function isCountableCustomer(customer: { status: string; profile?: unknown; domain?: string | null }): boolean {
  return customer.status !== 'DISQUALIFIED' && !isExerciseCustomer(customer);
}

export function countCountableCustomers<T extends { status: string; profile?: unknown; domain?: string | null }>(customers: T[]): number {
  return customers.filter(isCountableCustomer).length;
}
