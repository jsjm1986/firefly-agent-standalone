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
  /** 允许的下一步提示（方案 4.3 表「允许的下一步」列对齐；批次 E 起按缺口动态化）。 */
  nextStepHint: string;
  /** 批次 E：在案逐字证据摘要（维度→证据原文）——「每个优先对象都有证据」。无 dimensions 输入时缺省。 */
  evidence?: Record<string, string>;
  /** 批次 E：诚实缺口清单（未知/未定位维度）——「每个优先对象都有缺口」。无缺口时空数组。 */
  gaps?: string[];
};

type ItemShape = {
  legalName?: string;
  aiVerdict?: string;
  matchScore?: number;
  qualificationId?: string;
  /** 旧勘探管道的研判阶段——SNIPPET_AI/WEBSITE_DEEP_AI 系该管道的持久化 AI 研判凭证（锚定链落库）。 */
  aiQualificationStage?: string;
  /**
   * 批次 E：研判记录的九维证据（装配层联查 QualificationRecord 注入）——
   * purchaseTiming/contactability 等维度驱动 PROVEN_DEMAND/ACTIONABLE_OPPORTUNITY 派生。
   * 缺省时行为与批次 B 一致（保守不攀升）。
   */
  qualificationDimensions?: Record<string, { value: string; evidence: string }>;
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

function view(
  status: QualificationStatus,
  displayScore: number | null,
  isDirectBuyer: boolean,
  extras?: { evidence?: Record<string, string>; gaps?: string[]; nextStepHint?: string },
): QualificationStatusView {
  return {
    status,
    labelZh: LABELS[status],
    displayScore,
    isDirectBuyer,
    nextStepHint: extras?.nextStepHint ?? HINTS[status],
    ...(extras?.evidence ? { evidence: extras.evidence } : {}),
    ...(extras?.gaps ? { gaps: extras.gaps } : {}),
  };
}

/** 批次 E：九维标签中文化——证据/缺口透出用。 */
const DIMENSION_LABELS: Record<string, string> = {
  entityReal: '主体真实性',
  productRelevance: '产品相关性',
  buyerRole: '采购角色',
  outsourcingLikelihood: '外采可能性',
  supplyFit: '供给适配',
  entryPoint: '切入点',
  purchaseTiming: '采购时机',
  contactability: '联系人定位',
  evidenceQuality: '证据质量',
};

/**
 * 批次 E（方案批次 E 完成标志）：从九维派生证据摘要+缺口清单+动态下一动作。
 * - 证据：带逐字证据的维度原文透出（未知/空证据维度不进证据摘要）；
 * - 缺口：value 为未知/未定位/否 或证据空缺的维度——诚实标注不编造；
 * - 下一动作：缺口驱动——最优先缺口决定下一步（联系人未定位→核实责任人；时机未知→核查采购窗口）。
 */
function deriveEvidenceGapsNext(dims: Record<string, { value: string; evidence: string }>): {
  evidence: Record<string, string>;
  gaps: string[];
  dynamicHint?: string;
} {
  const evidence: Record<string, string> = {};
  const gaps: string[] = [];
  for (const [key, dim] of Object.entries(dims)) {
    if (!dim || typeof dim !== 'object') continue;
    const label = DIMENSION_LABELS[key] ?? key;
    const valueKnown = Boolean(dim.value?.trim()) && !['未知', '未定位', '无', ''].includes(dim.value.trim());
    const hasEvidence = Boolean(dim.evidence?.trim());
    if (valueKnown && hasEvidence) evidence[label] = dim.evidence.trim();
    if (!valueKnown || !hasEvidence) {
      // 证据质量维度自身不参与缺口（它是元描述）
      if (key !== 'evidenceQuality') gaps.push(`${label}：${dim.value?.trim() || '未知'}`);
    }
  }
  let dynamicHint: string | undefined;
  const contact = dims['contactability'];
  const timing = dims['purchaseTiming'];
  if (timing?.value === '在期' && (!contact || contact.value !== '已定位')) {
    dynamicHint = '采购窗口在期——优先核实责任人/采购门户联系方式';
  } else if (timing && timing.value !== '在期' && timing.value !== '历史') {
    dynamicHint = '核查采购窗口（招标/补货周期）再定跟进节奏';
  }
  return { evidence, gaps, dynamicHint };
}

/**
 * 候选池条目的统一资格状态推导。
 * 判定优先级：研判记录存在性 → verdict 语义。分数只在「适配买方/合作伙伴」且研判在案时展示。
 */
/**
 * 批次 E 装配助手：一次性取出全部调查记录构建 qualificationId→九维证据索引（防逐条联查 N+1）。
 * workbench snapshot 与 frontier 路由双装配点共用——四入口口径一致。
 */
export async function buildQualificationDimsIndex(
  repository: import('../db/types.js').Repository,
  principal: import('../db/types.js').Principal,
  companyId: string,
): Promise<Map<string, Record<string, { value: string; evidence: string }>>> {
  const rows = await repository.listWorkspaceRecords(principal, companyId, 'INVESTIGATION').catch(() => []);
  const dims = new Map<string, Record<string, { value: string; evidence: string }>>();
  for (const row of rows) {
    const quals = (row.data as Record<string, unknown>)?.['qualifications'];
    if (!Array.isArray(quals)) continue;
    for (const q of quals as Array<Record<string, unknown>>) {
      if (typeof q?.['id'] === 'string' && q['dimensions'] && typeof q['dimensions'] === 'object') {
        dims.set(q['id'] as string, q['dimensions'] as Record<string, { value: string; evidence: string }>);
      }
    }
  }
  return dims;
}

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
    // 批次 E 两状态派生（方案 7.1/7.4）——证据驱动攀升，红线：已结束采购不算近期商机。
    // purchaseTiming=历史：无论联系人多完备都禁攀升（采购已结束，只剩关系培育价值）；
    // purchaseTiming=在期+逐字证据：需求已证实（PROVEN_DEMAND）；
    // 再叠 contactability=已定位+证据：窗口与责任人皆可执行——可跟进商机（ACTIONABLE_OPPORTUNITY）。
    const dims = item.qualificationDimensions;
    if (dims) {
      const derived = deriveEvidenceGapsNext(dims);
      const extras = {
        evidence: Object.keys(derived.evidence).length > 0 ? derived.evidence : undefined,
        gaps: derived.gaps.length > 0 ? derived.gaps : undefined,
        ...(derived.dynamicHint ? { nextStepHint: derived.dynamicHint } : {}),
      };
      const timing = dims['purchaseTiming'];
      const timingActive = timing?.value === '在期' && Boolean(timing.evidence?.trim());
      if (timingActive) {
        const contact = dims['contactability'];
        const contactReady = contact?.value === '已定位' && Boolean(contact.evidence?.trim());
        if (contactReady) return view('ACTIONABLE_OPPORTUNITY', score, true, extras);
        return view('PROVEN_DEMAND', score, true, extras);
      }
      return view('QUALIFIED_BUYER', score, true, extras);
    }
    return view('QUALIFIED_BUYER', score, true);
  }
  if (verdict === 'POTENTIAL_PARTNER') {
    const score = typeof item.matchScore === 'number' ? item.matchScore : null;
    return view('PARTNER', score, false);
  }
  // COMPETITOR / UPSTREAM_SUPPLIER / IRRELEVANT 及未知 verdict——长期培育或暂不匹配，不展示机会分数
  return view('LONG_TERM_NURTURE', null, false);
}
