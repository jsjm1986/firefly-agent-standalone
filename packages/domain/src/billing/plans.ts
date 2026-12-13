/**
 * 套餐目录 —— 逐行语义移植自旧系统 `billing/plans.js`（审计修复：数值、中文名与字段形状恢复原样）。
 * 旧形状：{ code, nameZh, descriptionZh, memberLimit, quotas: { AI_ACTION, DISCOVERY_LEAD, CONTENT_EXPORT }, purchaseMode }。
 */
export const USAGE_METRICS = ['AI_ACTION', 'DISCOVERY_LEAD', 'CONTENT_EXPORT'] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

export interface PlanDefinition {
  code: string;
  nameZh: string;
  descriptionZh: string;
  memberLimit: number;
  quotas: Record<UsageMetric, number>;
  purchaseMode: 'TRIAL' | 'SALES_ASSISTED';
}

export const PLAN_CATALOG: Record<string, PlanDefinition> = {
  TRIAL: {
    code: 'TRIAL',
    nameZh: '全功能试用',
    descriptionZh: '用于企业资料导入和完整闭环验证',
    memberLimit: 3,
    quotas: { AI_ACTION: 200, DISCOVERY_LEAD: 100, CONTENT_EXPORT: 20 },
    purchaseMode: 'TRIAL',
  },
  STARTER: {
    code: 'STARTER',
    nameZh: '起步版',
    descriptionZh: '适合首次建立海外开发流程的小型外贸团队',
    memberLimit: 3,
    quotas: { AI_ACTION: 500, DISCOVERY_LEAD: 300, CONTENT_EXPORT: 50 },
    purchaseMode: 'SALES_ASSISTED',
  },
  GROWTH: {
    code: 'GROWTH',
    nameZh: '增长版',
    descriptionZh: '适合持续获客、多人复核与内容运营的工厂',
    memberLimit: 10,
    quotas: { AI_ACTION: 2000, DISCOVERY_LEAD: 1500, CONTENT_EXPORT: 200 },
    purchaseMode: 'SALES_ASSISTED',
  },
  SCALE: {
    code: 'SCALE',
    nameZh: '企业版',
    descriptionZh: '适合多角色协同和高频海外开发',
    memberLimit: 30,
    quotas: { AI_ACTION: 10000, DISCOVERY_LEAD: 10000, CONTENT_EXPORT: 1000 },
    purchaseMode: 'SALES_ASSISTED',
  },
};

export const DEFAULT_PLAN_KEY = 'TRIAL';

/** 规范化查套餐：大小写归一；未知键回退 TRIAL（新增防御，旧系统直接索引——实践中 planCode 均由受控路径写入，不会 miss）。 */
export function getPlan(key: string | null | undefined): PlanDefinition {
  return PLAN_CATALOG[(key ?? DEFAULT_PLAN_KEY).toUpperCase()] ?? (PLAN_CATALOG[DEFAULT_PLAN_KEY] as PlanDefinition);
}
