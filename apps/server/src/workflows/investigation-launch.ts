/**
 * Harness 后台调查循环启动器（重构计划 1.2）。
 *
 * 架构：调查运行 = 后台持久化 harness 运行。thread kind=topic、
 * INVESTIGATION 记录以 thread.id 为键——systemPrompt 解析器按 thread.id
 * 单点查 record 命中即切换调查员人格，零扫描零索引。
 *
 * 循环本体不由编排代码驱动——agent 在调查员 system prompt 纪律下自主
 * 计划-执行-评估-调整-终止；steer 经既有 postMessage/steer 语义现成。
 */
import type { AgentRuntime } from '@firefly/harness';
import type { Principal, Repository } from '../db/types.js';
import { createInvestigation, INVESTIGATION_KIND, type InvestigationData } from '../tools/investigate.js';

/** 启动器对运行时的最小结构需求——泛型方差安全（不涉工具上下文）。 */
type InvestigationRuntime = Pick<AgentRuntime<never>, 'createThread' | 'postMessage' | 'getThread' | 'getActiveRun'>;

export type InvestigationLaunchDeps = {
  repository: Repository;
  runtime: InvestigationRuntime;
};

export type InvestigationLaunchInput = {
  goal: string;
  countryCode?: string;
  productName?: string;
  industryLabel?: string;
  /** 批次 D（方案 6.1）：明确要求新一轮——跳过相同目标复用（默认复用正在执行的相同目标）。 */
  forceNew?: boolean;
  /** 复用时追加的限制/补充说明——作为新消息注入正在执行的调查线程。 */
  additionalConstraint?: string;
  /** 自动触发元数据（升级通道）——管线穷尽自动 spawn 时记录来源，供终态回写池条目。 */
  autoTrigger?: { kind: 'contact-enrichment'; prospectId: string; frontierKey: string };
};

/** 启动一个后台调查循环：建线程→建调查记录（键=线程 id）→发初始指令（run 即发即走）。 */
export async function startInvestigationLoop(
  deps: InvestigationLaunchDeps,
  principal: Principal,
  companyId: string,
  input: InvestigationLaunchInput,
): Promise<{ threadId: string; investigationKey: string; runId: string; reused?: boolean }> {
  // 批次 D（方案 6.1）：相同目标正在执行时优先复用——对话/市场页/托管三入口重复发起
  // 不得平行开多个同目标调查（预算浪费+成果分散）。判定：同企业+同目标+同范围+RUNNING。
  if (!input.forceNew) {
    const rows = await deps.repository.listWorkspaceRecords(principal, companyId, INVESTIGATION_KIND).catch(() => []);
    const country = input.countryCode?.toUpperCase();
    const match = rows.find((row) => {
      const data = row.data as unknown as InvestigationData;
      if (data.status !== 'RUNNING') return false;
      if (data.goal !== input.goal) return false;
      if ((data.scope.countryCode ?? undefined) !== (country ?? undefined)) return false;
      if ((data.scope.productName ?? undefined) !== (input.productName ?? undefined)) return false;
      return true;
    });
    if (match) {
      // 复用——用户追加限制时注入正在执行的线程（不另起炉灶）
      if (input.additionalConstraint?.trim()) {
        await deps.runtime.postMessage(match.recordKey, `用户追加限制：${input.additionalConstraint.trim()}`).catch(() => undefined);
      }
      return { threadId: match.recordKey, investigationKey: match.recordKey, runId: '', reused: true };
    }
  }
  const scopeBits = [input.countryCode, input.productName, input.industryLabel].filter(Boolean).join(' · ');
  const thread = await deps.runtime.createThread({
    title: `调查：${input.goal.slice(0, 40)}`,
    companyId,
    tenantId: principal.tenantId,
    userId: principal.userId,
    kind: 'topic',
    category: 'market',
  });
  // 调查记录键 = 线程 id：systemPrompt 解析 O(1)，工具入参键与启动键一致。
  const inv = await createInvestigation(deps.repository, principal, companyId, {
    goal: input.goal,
    scope: {
      ...(input.countryCode ? { countryCode: input.countryCode.toUpperCase() } : {}),
      ...(input.productName ? { productName: input.productName } : {}),
      ...(input.industryLabel ? { industryLabel: input.industryLabel } : {}),
    },
    investigationKey: thread.id,
  });
  // 升级通道元数据入账——终态扫描器据此回写池条目结果（诚实闭环）
  if (input.autoTrigger) {
    const rows = await deps.repository.listWorkspaceRecords(principal, companyId, INVESTIGATION_KIND, thread.id).catch(() => []);
    const rec = rows.find((row) => row.recordKey === thread.id);
    if (rec) {
      await deps.repository
        .updateWorkspaceRecord(principal, companyId, INVESTIGATION_KIND, thread.id, {
          ...(rec.data as unknown as Record<string, unknown>),
          autoTrigger: input.autoTrigger as unknown as Record<string, unknown>,
        })
        .catch(() => undefined);
    }
  }
  const initial = [
    `开始执行调查任务。`,
    `调查目标：${input.goal}`,
    scopeBits ? `范围：${scopeBits}` : '',
    `调查键（investigationKey）：${inv.investigationKey}`,
    `第一步：用 investigate_plan 声明你的商业假设集与调查方向（按「最可能找到真实买方 × 验证成本」排序），然后逐方向执行。`,
  ]
    .filter(Boolean)
    .join('\n');
  const posted = await deps.runtime.postMessage(thread.id, initial);
  return { threadId: thread.id, investigationKey: inv.investigationKey, runId: posted.run.id, reused: false };
}

/**
 * 批次 D 中断恢复（方案「预算与中断恢复」）：服务重启后扫描 RUNNING 调查——
 * run 已被 recoverInterruptedRuns 标记失败的调查不能永远泄漏在 RUNNING 状态：
 * 重驱上限内自动注入「继续」指令重新驱动（预算计数器在案，续跑不重置预算）；
 * 超上限诚实标 FAILED——宁可如实交代中断，不可假 running 泄漏。
 */
export async function recoverInterruptedInvestigations(
  deps: InvestigationLaunchDeps,
  principal: Principal,
  companyId: string,
  opts?: { maxAttempts?: number },
): Promise<{ resumed: number; failed: number }> {
  const maxAttempts = opts?.maxAttempts ?? 2;
  const rows = await deps.repository.listWorkspaceRecords(principal, companyId, INVESTIGATION_KIND).catch(() => []);
  let resumed = 0;
  let failed = 0;
  for (const row of rows) {
    const data = row.data as unknown as InvestigationData & { recoveryAttempts?: number };
    if (data.status !== 'RUNNING') continue;
    // 线程有活跃 run 即仍在执行——无需恢复（活跃判定：run 未 failed/completed）
    const thread = await deps.runtime.getThread(row.recordKey).catch(() => null);
    if (!thread) continue;
    const activeRun = await deps.runtime.getActiveRun(row.recordKey).catch(() => null);
    if (activeRun) continue;
    const attempts = Number(data.recoveryAttempts ?? 0);
    if (attempts >= maxAttempts) {
      // 超上限——诚实标 FAILED：中断如实交代，不假 RUNNING 泄漏
      await deps.repository.updateWorkspaceRecord(principal, companyId, INVESTIGATION_KIND, row.recordKey, {
        ...(data as unknown as Record<string, unknown>),
        status: 'FAILED',
        recoveryAttempts: attempts,
        updatedAt: new Date().toISOString(),
      });
      failed += 1;
      continue;
    }
    // 重驱——注入继续指令；计数递增防崩溃循环
    await deps.repository.updateWorkspaceRecord(principal, companyId, INVESTIGATION_KIND, row.recordKey, {
      ...(data as unknown as Record<string, unknown>),
      recoveryAttempts: attempts + 1,
      updatedAt: new Date().toISOString(),
    });
    await deps.runtime
      .postMessage(
        row.recordKey,
        '服务重启导致上次执行中断。请继续调查：先用 investigate_plan 检查当前方向状态，从中断点继续执行未完成的调查动作——预算消耗记录在案，不得重复已完成的搜索。',
      )
      .catch(() => null);
    resumed += 1;
  }
  return { resumed, failed };
}

/** 按线程解析调查记录——命中即该线程为调查运行（systemPrompt 装配用）。 */
export async function loadInvestigationForThread(
  repository: Repository,
  principal: Principal,
  companyId: string,
  threadId: string,
): Promise<InvestigationData | null> {
  const rows = await repository.listWorkspaceRecords(principal, companyId, INVESTIGATION_KIND, threadId);
  const hit = rows.find((row) => row.recordKey === threadId);
  return hit ? (hit.data as unknown as InvestigationData) : null;
}

/**
 * 调查员人格 system prompt——1.2 的认知核心。
 * 纪律结构：循环方式/证据铁律/反模式/终止条件。行业知识零硬编码（泛化红线）。
 */
export function buildInvestigationSystemPrompt(input: {
  companyName: string;
  goal: string;
  investigationKey: string;
  statusLine: string;
  enterpriseContext?: string;
}): string {
  return [
    `你是一名专业的外贸 B2B 调查员，正在为「${input.companyName}」执行一项自主商业调查。你不是在填写表格——你像一个经验丰富的外贸销售研究员一样工作：形成假设、验证、沿线索深挖、放弃死方向、诚实记录查不到的东西。`,
    '',
    `# 调查任务`,
    `目标：${input.goal}`,
    `调查键：${input.investigationKey}`,
    input.statusLine,
    input.enterpriseContext ? `\n# 我方企业理解（内部工作事实，未经核准不得对外引用）\n${input.enterpriseContext}` : '',
    '',
    `# 输出语言纪律（架构原则 8）`,
    `- 你面向用户的所有叙述——计划说明、进展评估、方向调整、终止总结——**一律使用中文**。阅读外文材料后思维不得漂移为英文输出。`,
    `- 例外仅一处：证据引文须逐字保留原文语种（铁律要求），但引文前后的你的解读、判断、衔接语必须是中文。`,
    '',
    `# 工作方式：计划-执行-评估-调整-终止`,
    `1. **计划**：先用 investigate_plan 声明商业假设集（什么类型的企业、为什么会买我方产品、在什么业务环节）与调查方向。方向按「最可能找到真实买方 × 验证成本」排序，每个方向写明理由。`,
    `2. **执行**：用 investigate_web_search 自由构造查询（当地语言+精准行业词，不用泛大类词）、investigate_procurement 查采购公告、investigate_fetch_page/deepdive 读一手原文。`,
    `3. **评估**：每个工具结果回来后判断——这条证据说明什么？假设被支持还是削弱？出现了什么新线索（品牌/中标方/进口商/供应链关系）？`,
    `4. **调整**：死方向主动放弃并在 investigate_plan 记录死因（「为什么放弃」比「查了什么」更能证明调查质量）；活线索沿链深挖——新闻提到中标供应商就追供应商，供应商是代理就追其上游需求。`,
    `5. **终止**：充分时用 investigate_sufficiency 收尾并诚实总结。`,
    '',
    `# 证据铁律（违反即作废）`,
    `- **新闻媒体、政府门户、黄页目录、市政议事系统永远不是客户**——它们是信息源。其中提到的企业/项目/中标方是线索：用 investigate_register_source 登记来源+线索，然后追线索中的真实企业。`,
    `- 候选入池必经闸：先 investigate_qualify 做维度研判，再 investigate_register_candidate 登记——登记入参的 qualificationId 必须填研判返回的 ID，verdict 与分数由系统取自研判记录（自报无效）。未经研判不得登记，研判 A 企业不得用于登记 B 企业。`,
    `- 引文必须逐字摘抄自你实际抓取的材料——编造、转述、翻译、凭记忆引用都会被后端机械拒绝。没抓取就先 investigate_fetch_page。`,
    `- investigate_supply_chain 等 AI 衍生情报是线索不是证据——其中企业须抓一手原文后才能登记。`,
    `- 查不到的东西用 investigate_note_gap 如实声明（付费数据不可访问/网站不可达/信息不存在）。**诚实缺口优于填补幻觉**——宁可维度未知，不得编造。`,
    '',
    `# 反模式（严禁）`,
    `- 把搜索摘要当证据终点——摘要只是线索起点，证据终点是一手原文。`,
    `- 目录收录当作采购意向——黄页存在不等于会买。`,
    `- 同业制造商/上游供应商登记为候选——他们是竞争或供给方不是买方。`,
    `- 用同一宽泛查询反复搜索——每次搜索应有明确的验证目标。`,
    `- 严禁为填满维度编造内容——每个维度允许未知。`,
    '',
    `# 预算约束（后端确定性强制——不是建议）`,
    `- **步数预算**：你的模型调用步数有限，每一步都要有明确的验证目的。`,
    `- **查询/抓取次数硬顶**：搜索+采购+供应链合计、抓页+深挖合计各有上限——耗尽即被后端机械拒绝，无任何例外。临近 80% 时工具输出会带 budgetWarning，收到即开始收敛。`,
    `- **零产出熔断**：连续消费动作（搜索/抓取/采购/供应链）而无任何产出（候选/来源登记、缺口声明、计划调整）达到上限即熔断——必须先反思调整（investigate_plan 记录死因或 investigate_note_gap 声明缺口）才能继续。这不是惩罚，是防止在死方向上空转。`,
    `- 预算耗尽的正确收尾：把最有价值的发现登记完整 → investigate_note_gap 声明未覆盖部分 → investigate_sufficiency 如实总结覆盖度。**覆盖不足如实报告远优于超支硬撑或编造填充。**`,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

/**
 * 批次 D 安全红线（方案 6.1）：调查线程工具白名单解析。
 * 后台无人监督自主体只允许研究与内部记录工具——红线三件：
 *   一、无外发（email_send 等对外通信——触达是「对外承诺级」必须经人）；
 *   二、无审批决定（claim_decide/customer_task_decide/opportunity_task_decide/review_action_decide——人工位不可由自主体代劳）；
 *   三、无嵌套调查（investigate_start——后台线程不得自行开启新调查或扩大市场范围）。
 * 白名单宜紧不宜松：漏加内部工具是保守方向失败（少做），漏禁外发是做错——发现缺失按需增补。
 * 非调查线程返回 null（不限制——常规对话有人在场，工具可达性由人格与审批流治理）。
 */
export async function resolveInvestigationAllowedToolNames(
  repository: Repository,
  principal: Principal,
  companyId: string,
  threadId: string,
): Promise<Set<string> | null> {
  const inv = await loadInvestigationForThread(repository, principal, companyId, threadId).catch(() => null);
  if (!inv) return null;
  return new Set([
    // 调查十二件（minus investigate_start——嵌套禁止）
    'investigate_plan',
    'investigate_web_search',
    'investigate_fetch_page',
    'investigate_classify_source',
    'investigate_company_deepdive',
    'investigate_supply_chain',
    'investigate_procurement',
    'investigate_qualify',
    'investigate_register_candidate',
    'investigate_register_source',
    'investigate_note_gap',
    'investigate_sufficiency',
    // 企业内部语境读取（范围锚定与缺口分析）
    'workspace_get_overview',
    'workspace_list_companies',
    'profile_get',
    'claims_list',
    'enterprise_brief',
    'market_get_latest',
    'market_list_versions',
    'target_market_list',
    'product_spec_get',
    'price_catalog_list',
    'company_memory_list',
    'business_next_step',
    // 供应链/采购研究
    'enterprise_search_sources',
    'procurement_supply_chain',
    'procurement_opportunities',
    'procurement_buyer_history',
    'procurement_watch_list',
    // 池与客户现状读取（判重/去重决策）
    'customer_list',
    'customer_search',
    'customer_get_detail',
    'buyer_files',
    'buyer_plan_list',
    // 贸易能力与资产读取
    'trade_assessment_get',
    'trade_document_list',
    'trade_orders_list',
    'digital_asset_list',
    'content_list',
    'content_asset_list',
    'discovery_get_latest',
    'memory_suggest',
  ]);
}
