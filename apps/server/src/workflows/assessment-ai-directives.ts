/**
 * 企业外贸能力评估 AI 执行护栏（ASSESSMENT_AI_DIRECTIVES）引擎：
 * 将《一企一档》外贸能力评估结果转化为下游 AI 可直接执行的 4 类硬/软护栏：
 * - 合规闸门（出口管制红线触发时强制禁止全自动直发，改为人工批示）；
 * - 市场导向（按认证缺口与目标市场建议引导选国与避坑）；
 * - 商务护栏（按资金风控力锁定预付款底线与首单切入路径）；
 * - 产能节流（产能饱和或 D 级企业建议降低每日托管发信上限）。
 * 同时支持一键将 8 题补充快答事实同步进企业长期记忆（COMPANY_MEMORY），不再孤岛化。
 */
import { AppError, type AssessmentAiDirectives, type AssessmentAiDirectivesPatch, type Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { getTradeAssessmentState } from './trade-assessment.js';
import { saveCompanyMemoryItem } from './company-memory.js';

export const ASSESSMENT_AI_DIRECTIVES_KIND = 'ASSESSMENT_AI_DIRECTIVES';
const ASSESSMENT_AI_DIRECTIVES_KEY = 'default';

const uniqueStrings = (values: Array<string | undefined | null>, max = 12): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
};

export function formatAssessmentDirectivesForAi(d: AssessmentAiDirectives): string {
  const lines = [
    `# 外贸能力评估 AI 执行护栏${d.assessmentVersion ? `（基于评估 V${d.assessmentVersion}）` : ''}`,
    '',
    '## 1. 合规与发信闸门',
    `- 出口管制/合规红线状态：${d.complianceGate.redlineActive ? '已触发红线' : '正常'}`,
    `- 托管发送约束：${d.complianceGate.enforceApprovalMode ? '强制禁止全自动直发，所有对外开发信与报价必须人工批示' : '允许按托管策略正常执行'}`,
    `- 合规指令：${d.complianceGate.note}`,
    '',
    '## 2. 市场选择导向',
    `- 优先拓展区域：${d.marketSteering.priorityRegions.join('、') || '暂无指定'}`,
    `- 审慎/高壁垒市场：${d.marketSteering.cautionMarkets.join('、') || '暂无'}`,
    `- 认证与准入提示：${d.marketSteering.certGapNote}`,
    '',
    '## 3. 商务与首单护栏',
    `- 付款与风控底线：${d.commercialGuardrails.paymentFloor}`,
    `- 首单切入路径：${d.commercialGuardrails.firstOrderStrategy}`,
    '',
    '## 4. 产能与发信节奏节流',
    `- 建议托管日发信上限：${d.capacityThrottle.recommendedDailySendCap} 封/日`,
    `- 产能提示：${d.capacityThrottle.capacityNote}`,
  ];
  return lines.join('\n');
}

export function formatAssessmentDirectivesCompact(d: AssessmentAiDirectives): string {
  const parts = [
    d.complianceGate.redlineActive || d.complianceGate.enforceApprovalMode
      ? `【合规红线】${d.complianceGate.enforceApprovalMode ? '强制人工批示再发；' : ''}${d.complianceGate.note}`
      : '',
    d.commercialGuardrails.paymentFloor ? `付款风控底线：${d.commercialGuardrails.paymentFloor}` : '',
    d.marketSteering.priorityRegions.length ? `优先市场导向：${d.marketSteering.priorityRegions.slice(0, 4).join('、')}` : '',
    d.marketSteering.certGapNote ? `认证注意：${d.marketSteering.certGapNote.slice(0, 90)}` : '',
    `建议日发上限 ${d.capacityThrottle.recommendedDailySendCap} 封（${d.capacityThrottle.capacityNote.slice(0, 60)}）`,
  ].filter(Boolean);
  return parts.join('；').slice(0, 460);
}

function finalize(raw: Omit<AssessmentAiDirectives, 'aiPromptPreview'>): AssessmentAiDirectives {
  return { ...raw, aiPromptPreview: formatAssessmentDirectivesForAi(raw) };
}

export async function getAssessmentAiDirectives(
  repo: Repository,
  principal: Principal,
  companyId: string,
): Promise<AssessmentAiDirectives> {
  const [state, storedRecs] = await Promise.all([
    getTradeAssessmentState(repo, principal, companyId),
    repo.listWorkspaceRecords(principal, companyId, ASSESSMENT_AI_DIRECTIVES_KIND),
  ]);
  const latest = state.latest;
  const sup = state.supplement;
  const stored = storedRecs.find((r) => r.recordKey === ASSESSMENT_AI_DIRECTIVES_KEY)?.data;
  const edited = new Set(
    Array.isArray(stored?.['userEditedFields'])
      ? (stored!['userEditedFields'] as unknown[]).filter((x): x is string => typeof x === 'string')
      : [],
  );

  const bottlenecks = new Set((latest?.bottlenecks ?? []).map((b) => b.code));
  const redlineActive = Boolean(latest?.redlineTriggered || sup?.exportControlRisk === 'CONTROLLED');
  const enforceApprovalMode = Boolean(redlineActive || bottlenecks.has('T8'));

  const defaultComplianceNote = redlineActive
    ? latest?.redlineReason || '企业涉及出口管制或高合规风险，对外选市场与开发信必须人工复核合规口径。'
    : bottlenecks.has('T8')
      ? '存在潜在合规/碳关税或目的国技术壁垒风险，对外禁止承诺未核实合规认证。'
      : '暂未触发出口管制红线，对外仍须严守已核准事实边界。';

  const priorityRegions = uniqueStrings(
    (latest?.targetMarketAdvice ?? []).map((m) => m.regionOrCountry),
    6,
  );
  const cautionMarkets = uniqueStrings(
    [
      ...(bottlenecks.has('T3') ? ['欧美高认证门槛市场（CE/UL/FDA 未齐备前审慎）'] : []),
      ...(redlineActive ? ['受出口管制/制裁敏感国别'] : []),
    ],
    6,
  );
  const certGapNote = sup?.certificationsNote
    ? `企业自述认证与标准现状：${sup.certificationsNote}`
    : bottlenecks.has('T3')
      ? '认证覆盖尚有缺口，市场调研与对外沟通须先核对目的国准入要求，不可口头承诺未获认证。'
      : '优先对外展示企业资料已核准的认证与检测报告。';

  const paymentFloor =
    sup?.financeRiskReadiness === 'TIGHT' || bottlenecks.has('T6')
      ? '资金风控较紧：最低要求 30%-50% T/T 定金 + 发货前付清，严禁承诺 OA 60-90 天赊销账期。'
      : sup?.financeRiskReadiness === 'MODERATE_NEED_TT'
        ? '仅支持 T/T 现汇或即期 L/C，不主动放宽长账期 OA。'
        : '常规支持 30% T/T 定金 + 70% 发货前付清（有信保授信时可按批示灵活调整）。';

  const firstOrderStrategy = latest?.firstOrderPath.label || '优先小额试单验证交付，再逐步放大订单规模';

  const recommendedDailySendCap =
    sup?.capacitySpare === 'SATURATED' || bottlenecks.has('T7') || latest?.grade === 'D'
      ? 8
      : bottlenecks.has('T5') || latest?.grade === 'C'
        ? 15
        : 25;

  const capacityNote =
    sup?.capacitySpare === 'SATURATED' || bottlenecks.has('T7')
      ? '当前产能趋近饱和，AI 托管须小步精选高毛利标杆客户试单，防接单违约。'
      : sup?.capacitySpare === 'AMPLE_FLEXIBLE'
        ? '产能富余且支持小单试样，可正常推进批量拓客与试样跟进。'
        : '保持稳健拓客节奏，大额订单交期须由人工复核排产。';

  const storedCg = (stored?.['complianceGate'] ?? {}) as Record<string, unknown>;
  const storedMs = (stored?.['marketSteering'] ?? {}) as Record<string, unknown>;
  const storedCom = (stored?.['commercialGuardrails'] ?? {}) as Record<string, unknown>;
  const storedCap = (stored?.['capacityThrottle'] ?? {}) as Record<string, unknown>;
  const arr = (v: unknown) => (Array.isArray(v) ? uniqueStrings(v.filter((x): x is string => typeof x === 'string')) : []);

  const base: Omit<AssessmentAiDirectives, 'aiPromptPreview'> = {
    companyId,
    assessmentVersion: latest?.version ?? null,
    complianceGate: edited.has('complianceGate')
      ? {
          redlineActive: typeof storedCg['redlineActive'] === 'boolean' ? storedCg['redlineActive'] : redlineActive,
          enforceApprovalMode: typeof storedCg['enforceApprovalMode'] === 'boolean' ? storedCg['enforceApprovalMode'] : enforceApprovalMode,
          note: typeof storedCg['note'] === 'string' ? storedCg['note'] : defaultComplianceNote,
        }
      : { redlineActive, enforceApprovalMode, note: defaultComplianceNote },
    marketSteering: edited.has('marketSteering')
      ? {
          priorityRegions: arr(storedMs['priorityRegions']),
          cautionMarkets: arr(storedMs['cautionMarkets']),
          certGapNote: typeof storedMs['certGapNote'] === 'string' ? storedMs['certGapNote'] : certGapNote,
        }
      : { priorityRegions, cautionMarkets, certGapNote },
    commercialGuardrails: edited.has('commercialGuardrails')
      ? {
          paymentFloor: typeof storedCom['paymentFloor'] === 'string' ? storedCom['paymentFloor'] : paymentFloor,
          firstOrderStrategy: typeof storedCom['firstOrderStrategy'] === 'string' ? storedCom['firstOrderStrategy'] : firstOrderStrategy,
        }
      : { paymentFloor, firstOrderStrategy },
    capacityThrottle: edited.has('capacityThrottle')
      ? {
          recommendedDailySendCap:
            typeof storedCap['recommendedDailySendCap'] === 'number' ? storedCap['recommendedDailySendCap'] : recommendedDailySendCap,
          capacityNote: typeof storedCap['capacityNote'] === 'string' ? storedCap['capacityNote'] : capacityNote,
        }
      : { recommendedDailySendCap, capacityNote },
    updatedAt: typeof stored?.['updatedAt'] === 'string' ? stored['updatedAt'] : (latest?.assessedAt ?? new Date().toISOString()),
    userEditedFields: [...edited],
  };

  return finalize(base);
}

export async function updateAssessmentAiDirectives(
  repo: Repository,
  principal: Principal,
  companyId: string,
  patch: AssessmentAiDirectivesPatch,
): Promise<AssessmentAiDirectives> {
  const existing = await getAssessmentAiDirectives(repo, principal, companyId);
  const edited = new Set(existing.userEditedFields);

  const next: Omit<AssessmentAiDirectives, 'aiPromptPreview'> = {
    ...existing,
    updatedAt: new Date().toISOString(),
  };

  if (patch.complianceGate) {
    const nextCg = {
      redlineActive: patch.complianceGate.redlineActive ?? existing.complianceGate.redlineActive,
      enforceApprovalMode: patch.complianceGate.enforceApprovalMode ?? existing.complianceGate.enforceApprovalMode,
      note: patch.complianceGate.note ?? existing.complianceGate.note,
    };
    if (JSON.stringify(nextCg) !== JSON.stringify(existing.complianceGate)) {
      next.complianceGate = nextCg;
      edited.add('complianceGate');
    }
  }
  if (patch.marketSteering) {
    const nextMs = {
      priorityRegions: patch.marketSteering.priorityRegions ?? existing.marketSteering.priorityRegions,
      cautionMarkets: patch.marketSteering.cautionMarkets ?? existing.marketSteering.cautionMarkets,
      certGapNote: patch.marketSteering.certGapNote ?? existing.marketSteering.certGapNote,
    };
    if (JSON.stringify(nextMs) !== JSON.stringify(existing.marketSteering)) {
      next.marketSteering = nextMs;
      edited.add('marketSteering');
    }
  }
  if (patch.commercialGuardrails) {
    const nextCom = {
      paymentFloor: patch.commercialGuardrails.paymentFloor ?? existing.commercialGuardrails.paymentFloor,
      firstOrderStrategy: patch.commercialGuardrails.firstOrderStrategy ?? existing.commercialGuardrails.firstOrderStrategy,
    };
    if (JSON.stringify(nextCom) !== JSON.stringify(existing.commercialGuardrails)) {
      next.commercialGuardrails = nextCom;
      edited.add('commercialGuardrails');
    }
  }
  if (patch.capacityThrottle) {
    const nextCap = {
      recommendedDailySendCap: patch.capacityThrottle.recommendedDailySendCap ?? existing.capacityThrottle.recommendedDailySendCap,
      capacityNote: patch.capacityThrottle.capacityNote ?? existing.capacityThrottle.capacityNote,
    };
    if (JSON.stringify(nextCap) !== JSON.stringify(existing.capacityThrottle)) {
      next.capacityThrottle = nextCap;
      edited.add('capacityThrottle');
    }
  }
  if (patch.unlockFields?.length) {
    for (const f of patch.unlockFields) edited.delete(f);
  }
  next.userEditedFields = [...edited];

  const { aiPromptPreview: _p, ...persist } = finalize(next);
  await repo.updateWorkspaceRecord(principal, companyId, ASSESSMENT_AI_DIRECTIVES_KIND, ASSESSMENT_AI_DIRECTIVES_KEY, persist);
  await repo.appendAudit(principal, {
    action: 'ASSESSMENT_AI_DIRECTIVES_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { editedFields: next.userEditedFields },
  });

  if (patch.unlockFields?.length) {
    return getAssessmentAiDirectives(repo, principal, companyId);
  }
  return finalize(next);
}

/** 一键把外贸评估 8 题补充快答的核心业务边界同步到企业长期记忆（COMPANY_MEMORY），供全链路 AI 共享遵循。 */
export async function syncAssessmentSupplementToMemory(
  repo: Repository,
  principal: Principal,
  companyId: string,
): Promise<{ syncedCount: number; items: string[] }> {
  const state = await getTradeAssessmentState(repo, principal, companyId);
  const sup = state.supplement;
  if (!sup) {
    throw new AppError(400, 'ASSESSMENT_SUPPLEMENT_EMPTY', '尚未填写评估补充信息，无法同步到 AI 经营记忆');
  }
  const candidates: Array<{ category: 'pricing_terms' | 'market_preference' | 'learned_rule'; content: string }> = [];

  if (sup.financeRiskReadiness === 'TIGHT') {
    candidates.push({ category: 'pricing_terms', content: '资金风控较紧：仅接受 30%-50% T/T 定金 + 发货前付清，不接受 OA 60-90 天账期。' });
  } else if (sup.financeRiskReadiness === 'MODERATE_NEED_TT') {
    candidates.push({ category: 'pricing_terms', content: '结算原则：优先 T/T 现汇或即期 L/C，不主动承诺长账期 OA。' });
  }
  if (sup.capacitySpare === 'SATURATED') {
    candidates.push({ category: 'learned_rule', content: '当前产线产能趋近饱和，对外报价不承诺超短交期，优先精选高毛利试单客户。' });
  } else if (sup.capacitySpare === 'AMPLE_FLEXIBLE') {
    candidates.push({ category: 'learned_rule', content: '当前产能富余且支持小单快反与试样，可用于积极承接海外试单。' });
  }
  if (sup.exportControlRisk === 'CONTROLLED') {
    candidates.push({
      category: 'learned_rule',
      content: '涉及两用物项或出口管制风险：所有开发信与报价必须人工合规复核，严禁全自动直发。',
    });
  }
  if (sup.certificationsNote?.trim()) {
    candidates.push({ category: 'learned_rule', content: `已登记国际认证与标准现状：${sup.certificationsNote.trim()}` });
  }
  if (sup.extraNote?.trim()) {
    candidates.push({ category: 'market_preference', content: `外贸评估补充说明：${sup.extraNote.trim().slice(0, 180)}` });
  }

  const savedTexts: string[] = [];
  for (const c of candidates) {
    const res = await saveCompanyMemoryItem(repo, principal, companyId, {
      category: c.category,
      content: c.content,
      source: 'user',
    });
    if (res.item) savedTexts.push(res.item.content);
  }
  return { syncedCount: savedTexts.length, items: savedTexts };
}
