/**
 * Harness 核心持久化类型：Thread / ThreadEvent / AgentRun / Approval。
 *
 * 设计要点（pi 启发，契约 5.3）：
 * - ThreadEvent 为 append-only 事件流，是 transcript 的唯一事实来源；
 * - 模型对话消息可从事件流完整重建（见 runtime 的 buildMessagesFromEvents）；
 * - AgentRun 状态持久化，崩溃后 running 超时标记 failed，waiting_approval 保持等待。
 */
import type { AgentRunStatus } from '@firefly/shared';

/** 会话类型：单一主对话 / 页面协助（按页复用）/ 历史专题。 */
export type ThreadKind = 'main' | 'page_assist' | 'topic';

/** 业务主题分类标签（用于历史案卷归类与上下文提示）。 */
export type ThreadCategory = 'profile' | 'market' | 'customer' | 'autopilot' | 'general';

/** 会话线程：用户的主要工作入口。 */
export type Thread = {
  id: string;
  /** 线程标题（首条消息截取或显式指定）。 */
  title: string;
  /** 关联公司 id（可选，多公司工作区用）。 */
  companyId?: string;
  /** 租户 id（可选，server 集成时写入用于租户隔离）。 */
  tenantId?: string;
  /**
   * 发起人用户 id（必填）：创建会话的成员。
   * 工具执行上下文与审计归属均以真实发起人为准，
   * 不再回退到租户首个成员（多成员环境下那是错误的）。
   */
  userId: string;
  status: 'active' | 'archived';
  /** 会话形态：main 为企业唯一主对话，page_assist 为按页复用协助抽屉，topic 为历史/独立专题。 */
  kind?: ThreadKind;
  /** 页面协助对应的页面标识（market / portfolio / inbox / quotation / library）。 */
  pageKey?: string;
  /** 业务分类（自动识别，用于归类与过滤）。 */
  category?: ThreadCategory;
  /** 线程内用户发言条数（列表展示与空会话收敛用）。 */
  messageCount?: number;
  /** 线程首条/最近一条用户消息摘要（老会话无标题时的智能回退标题）。 */
  lastUserMessage?: string;
  /** 线程已完成的前情压缩次数。 */
  compactedCount?: number;
  createdAt: string;
  updatedAt: string;
};

/** append-only 事件类型。 */
export type ThreadEventType =
  | 'user_message'
  | 'agent_message'
  | 'tool_call'
  | 'tool_result'
  | 'ui_block'
  | 'approval_request'
  | 'approval_resolution'
  | 'run_status'
  | 'error'
  | 'steer'
  | 'context_checkpoint'
  | 'system_announce';

/**
 * 线程事件。seq 由 store 在 append 时分配（线程内单调递增），payload 按类型解释：
 *
 * - user_message:        { messageId, content }
 * - agent_message:       { messageId, runId, step, content, toolCalls?: [{ id, name, args }] }
 * - tool_call:           { runId, toolCallId, tool, args, argsSummary }
 * - tool_result:         { runId, toolCallId, tool, ok, content, summary, error? }
 * - ui_block:            { runId?, block, replaceBlockId? }
 * - approval_request:    { approvalId, runId, toolCallId, tool, description, args, riskLevel }
 * - approval_resolution: { approvalId, runId, decision, reason? }
 * - run_status:          { runId, status, detail? }
 * - error:               { runId?, code, message, details? }
 * - steer:               { messageId, content }
 */
export type ThreadEvent = {
  id: string;
  threadId: string;
  /** 线程内单调递增序号（store 分配，从 1 开始）。 */
  seq: number;
  type: ThreadEventType;
  payload: Record<string, unknown>;
  createdAt: string;
};

/** agent 工具调用请求（模型输出的一次调用）。 */
export type ToolCallRequest = {
  /** 调用 id（provider 侧 tool_call id）。 */
  id: string;
  /** 工具名。 */
  name: string;
  /** 解析后的入参（JSON 解析失败时为原始字符串，zod 校验会拦截并回灌）。 */
  args: unknown;
};

/** agent run：一次「用户消息 → 多步工具循环 → 终稿」的执行。 */
export type AgentRun = {
  id: string;
  threadId: string;
  status: AgentRunStatus;
  /** 已执行的模型调用步数。 */
  steps: number;
  /** 步数上限（默认 12）。 */
  maxSteps: number;
  /** 等待审批时正在挂起的 approval id。 */
  pendingApprovalId?: string;
  pendingTool?: { ref: string; callId: string; name: string };
  /** 失败/取消的中文原因。 */
  error?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
};

/** 审批记录：写/外部操作的人在环闸门。 */
export type Approval = {
  id: string;
  threadId: string;
  runId: string;
  toolCallId: string;
  tool: string;
  /** 原始工具入参。 */
  args: unknown;
  riskLevel: 'write' | 'external';
  /** 中文审批说明（将执行什么、有什么影响）。 */
  description: string;
  status: 'pending' | 'resolved';
  /** 决策结果；approved + edits 时记为 edited。 */
  decision?: 'approved' | 'rejected' | 'edited';
  /** 批准时的修改入参。 */
  edits?: Record<string, unknown>;
  /** 拒绝理由（中文）。 */
  reason?: string;
  createdAt: string;
  resolvedAt?: string;
};
