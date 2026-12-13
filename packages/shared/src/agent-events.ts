/**
 * Agent 事件协议（契约 5.2）与 Harness 工具类型（契约 5.3）。
 */
import type { ZodType } from 'zod';
import type { UiBlock } from './ui.js';

/** run 状态机。waiting_input 预留（v1 主循环不使用：无工具调用的终稿即 completed）。 */
export type AgentRunStatus = 'running' | 'waiting_approval' | 'waiting_input' | 'waiting_tool' | 'completed' | 'failed' | 'cancelled';

/**
 * 服务端 → 前端的 SSE 事件（GET /api/v1/threads/:id/events，data: 行为 JSON）。
 */
export type AgentEvent =
  | { type: 'message.accepted'; messageId: string; content: string; steer: boolean }
  | { type: 'message.delta'; messageId: string; delta: string }
  | { type: 'message.complete'; messageId: string; content: string }
  | { type: 'tool.start'; toolCallId: string; tool: string; argsSummary: string }
  | { type: 'tool.end'; toolCallId: string; tool: string; ok: boolean; summary: string }
  | { type: 'ui.block'; block: UiBlock; replaceBlockId?: string }
  | {
      type: 'approval.request';
      approvalId: string;
      tool: string;
      description: string;
      args: unknown;
      riskLevel: 'write' | 'external';
    }
  | { type: 'approval.resolved'; approvalId: string; decision: 'approved' | 'rejected' | 'edited' }
  | {
      type: 'workflow.progress';
      runId: string;
      workflow: string;
      status: string;
      step?: string;
      detail?: string;
    }
  | {
      type: 'context.compacted';
      coveredThroughSeq: number;
      summary: string;
      compactedTurns: number;
      mode: 'auto' | 'manual';
      topicLabel?: string;
    }
  | {
      type: 'system.announce';
      announceId: string;
      category: 'rfq' | 'approval_batch' | 'circuit_breaker' | 'workflow' | 'memory' | 'digest';
      title: string;
      summary: string;
      actionPrompt?: string;
      link?: string;
    }
  | { type: 'run.status'; runId: string; status: AgentRunStatus }
  | { type: 'error'; code: string; message: string; details?: unknown };

/**
 * 工具定义：zod 校验、风险分级、审批策略（契约 5.3）。
 * C 为工具执行上下文（由 server 集成注入，如 { principal, repository, … }）。
 */
export type ToolDefinition<C> = {
  /** snake_case 工具名，如 'market_start_research'。 */
  name: string;
  /** 中文决策性描述，给模型读：什么时候用。 */
  description: string;
  /** 入参 zod schema，失败会把错误回灌模型。 */
  inputSchema: ZodType;
  /** 风险分级：read 只读；write 内部写；external 对外副作用。 */
  riskLevel: 'read' | 'write' | 'external';
  /** 审批策略：read 必须 never；write/external 默认 always，可显式覆盖。 */
  approval: 'never' | 'always';
  /** 审批前只读核对范围。返回供审批及审批后执行使用的确定参数。 */
  prepareApproval?: (ctx: C, input: unknown) => Promise<{ args: Record<string, unknown>; description?: string; userSummary?: string }>;
  execute: (ctx: C, input: unknown) => Promise<ToolResult>;
};

export type ToolInvocation = { runId: string; callId: string };

/** 工具执行结果。 */
export type ToolResult = {
  /** 给模型的结构化结果（会序列化进 transcript）。 */
  output: unknown;
  /** 可选：同时渲染的 UI 块（逐块经注册表校验，非法块不入流）。 */
  ui?: UiBlock[];
  /** 中文一句话总结，给前端工具芯片展示。 */
  summary: string;
  /** 由运行时等待的后台任务引用；完成结果按原工具调用回灌。 */
  deferredRef?: string;
};

export type DeferredToolOutcome =
  | { status: 'pending' }
  | { status: 'completed'; output: unknown; summary: string }
  | { status: 'failed'; message: string };

/**
 * 审批决策（POST /api/v1/approvals/:id/decision）。
 * decision 为 approved 且带 edits 时， resolved 事件呈现为 'edited'。
 */
export type ApprovalDecision = {
  decision: 'approved' | 'rejected';
  /** 批准时的修改入参（覆盖原工具入参后重新校验执行）。 */
  edits?: Record<string, unknown>;
  /** 拒绝理由（中文，反馈给模型）。 */
  reason?: string;
};
