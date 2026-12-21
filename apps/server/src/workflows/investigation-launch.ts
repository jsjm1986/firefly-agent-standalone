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
type InvestigationRuntime = Pick<AgentRuntime<never>, 'createThread' | 'postMessage'>;

export type InvestigationLaunchDeps = {
  repository: Repository;
  runtime: InvestigationRuntime;
};

export type InvestigationLaunchInput = {
  goal: string;
  countryCode?: string;
  productName?: string;
  industryLabel?: string;
};

/** 启动一个后台调查循环：建线程→建调查记录（键=线程 id）→发初始指令（run 即发即走）。 */
export async function startInvestigationLoop(
  deps: InvestigationLaunchDeps,
  principal: Principal,
  companyId: string,
  input: InvestigationLaunchInput,
): Promise<{ threadId: string; investigationKey: string; runId: string }> {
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
  return { threadId: thread.id, investigationKey: inv.investigationKey, runId: posted.run.id };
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
