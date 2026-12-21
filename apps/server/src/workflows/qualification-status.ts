/**
 * 统一资格状态推导（执行方案 4.3）——页面、对话、获客、托管四入口唯一事实来源。
 *
 * 设计纪律：
 * - 派生层统一：不改存储结构，从 pool item 的研判字段推导统一视图；
 * - 红线一：未研判（无 qualificationId 或 verdict 缺失/UNVERIFIED）不显示百分比——displayScore 为 null；
 * - 红线二：排序分系资格强度，永不解释成成交概率——所有文案避免概率表述；
 * - 诚实缺口：已证实需求（PROVEN_DEMAND）与可跟进商机（ACTIONABLE_OPPORTUNITY）需要
 *   采购行为证据与窗口核验——当前数据形态不可达，类型保留但本函数不产出，批次 E 接通。
 */

export type QualificationStatus =
  | 'INFO_SOURCE' // 信息来源——新闻/招标/名录（主要适用于来源列表非候选池）
  | 'LEAD_PENDING' // 待研判线索——证据或角色待核实
  | 'QUALIFIED_BUYER' // 适配买方——主体/产品相关性/角色有可追溯证据
  | 'PARTNER' // 合作伙伴——渠道/配套/集成关系，不计入直接买方
  | 'PROVEN_DEMAND' // 已证实需求（批次 E 接通——当前不产出）
  | 'ACTIONABLE_OPPORTUNITY' // 可跟进商机（批次 E 接通——当前不产出）
  | 'LONG_TERM_NURTURE'; // 长期培育或暂不匹配

export type QualificationStatusView = {
  status: QualificationStatus;
  labelZh: string;
  /** 展示分——未研判/未知/非机会状态时 null（方案红线：未研判不显示百分比）。 */
  displayScore: number | null;
  /** 是否计入直接买方统计（合作伙伴/竞争/上游独立展示不计入）。 */
  isDirectBuyer: boolean;
  /** 允许的下一步提示（方案 4.3 表「允许的下一步」列对齐）。 */
  nextStepHint: string;
};

type ItemShape = {
  legalName?: string;
  aiVerdict?: string;
  matchScore?: number;
  qualificationId?: string;
  /** 旧勘探管道的研判阶段——SNIPPET_AI/WEBSITE_DEEP_AI 系该管道的持久化 AI 研判凭证（锚定链落库）。 */
  aiQualificationStage?: string;
};

const HINTS: Record<QualificationStatus, string> = {
  INFO_SOURCE: '解析实际主体和上下游',
  LEAD_PENDING: '补查资料、人工保存待核线索',
  QUALIFIED_BUYER: '调查外采、供应商、时机和人员',
  PARTNER: '独立展示合作路径',
  PROVEN_DEMAND: '核验窗口、进入资格、供应能力和责任人',
  ACTIONABLE_OPPORTUNITY: '由用户决定推进',
  LONG_TERM_NURTURE: '记录原因和重新检查条件',
};

const LABELS: Record<QualificationStatus, string> = {
  INFO_SOURCE: '信息来源',
  LEAD_PENDING: '待研判线索',
  QUALIFIED_BUYER: '适配买方',
  PARTNER: '合作伙伴',
  PROVEN_DEMAND: '已证实需求',
  ACTIONABLE_OPPORTUNITY: '可跟进商机',
  LONG_TERM_NURTURE: '长期培育或暂不匹配',
};

function view(status: QualificationStatus, displayScore: number | null, isDirectBuyer: boolean): QualificationStatusView {
  return { status, labelZh: LABELS[status], displayScore, isDirectBuyer, nextStepHint: HINTS[status] };
}

/**
 * 候选池条目的统一资格状态推导。
 * 判定优先级：研判记录存在性 → verdict 语义。分数只在「适配买方/合作伙伴」且研判在案时展示。
 */
export function qualificationStatusOf(item: ItemShape): QualificationStatusView {
  const verdict = item.aiVerdict;
  // 双轨兼容：新调查管道以 qualificationId 为凭证；旧勘探管道以 AI 研判阶段+非未知 verdict 为凭证
  // （两者皆系持久化在案的研判证据——形态不同语义等价，缺其一即「未研判」）。
  const reviewed =
    (Boolean(item.qualificationId) || item.aiQualificationStage === 'SNIPPET_AI' || item.aiQualificationStage === 'WEBSITE_DEEP_AI') &&
    Boolean(verdict);
  // 红线一：未研判——无论历史 matchScore 多大（含旧管道遗产 97 分），展示分必须为 null
  if (!reviewed || verdict === 'UNVERIFIED') return view('LEAD_PENDING', null, false);
  if (verdict === 'QUALIFIED_BUYER') {
    const score = typeof item.matchScore === 'number' ? item.matchScore : null;
    return view('QUALIFIED_BUYER', score, true);
  }
  if (verdict === 'POTENTIAL_PARTNER') {
    const score = typeof item.matchScore === 'number' ? item.matchScore : null;
    return view('PARTNER', score, false);
  }
  // COMPETITOR / UPSTREAM_SUPPLIER / IRRELEVANT 及未知 verdict——长期培育或暂不匹配，不展示机会分数
  return view('LONG_TERM_NURTURE', null, false);
}
