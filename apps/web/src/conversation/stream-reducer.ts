/**
 * 对话流归并器：把线程事件历史（回放）与 SSE 实时事件折叠成统一的渲染项序列。
 *
 * 设计要点：
 * - 历史事件（ThreadEvent，append-only）与实时事件（AgentEvent，契约 5.2）形状不同，
 *   这里分别提供 applyHistoryEvent / applyAgentEvent 两个入口，内部共用 upsert 语义；
 * - 就地更新语义：tool 芯片结束、ui.block 的 replaceBlockId、审批决议、
 *   工作流进度、消息流式追加，全部按 key 归并而非追加，保证回放与实时渲染一致；
 * - 所有 payload 读取走防御性解析，脏数据不崩溃、降级跳过。
 */
import type { AgentEvent, AgentRunStatus, ThreadEvent, UiBlock } from '../contracts/types';
import { asString, asStringOrUndefined, asBoolean, isRecord, asEnum } from '../utils/parse';

export type StreamItem = StreamItemKind & { time?: string };

type StreamItemKind =
  | { kind: 'user'; key: string; content: string; steer: boolean }
  | { kind: 'agent'; key: string; messageId: string; content: string; streaming: boolean }
  | {
      kind: 'tool';
      key: string;
      toolCallId: string;
      tool: string;
      argsSummary: string;
      state: 'running' | 'ok' | 'failed';
      summary?: string;
    }
  | { kind: 'ui'; key: string; blockId: string; block: UiBlock }
  | {
      kind: 'approval';
      key: string;
      approvalId: string;
      tool: string;
      description: string;
      args: unknown;
      riskLevel: 'write' | 'external';
      decision?: 'approved' | 'rejected' | 'edited';
    }
  | {
      kind: 'workflow';
      key: string;
      runId: string;
      workflow: string;
      status: string;
      step?: string;
      detail?: string;
    }
  | {
      kind: 'checkpoint';
      key: string;
      coveredThroughSeq: number;
      summary: string;
      compactedTurns: number;
      mode: 'auto' | 'manual';
      topicLabel?: string;
    }
  | {
      kind: 'announce';
      key: string;
      announceId: string;
      category: 'rfq' | 'approval_batch' | 'circuit_breaker' | 'workflow' | 'memory' | 'digest';
      title: string;
      summary: string;
      actionPrompt?: string;
      link?: string;
    }
  | { kind: 'error'; key: string; code: string; message: string };

export type StreamState = {
  items: StreamItem[];
  /** 当前线程最新一次 run 的状态（决定输入区语义与状态指示）。 */
  runStatus: AgentRunStatus | null;
  activeRunId: string | null;
  /** 最近一次 error 事件的供应商/运行时错误码——失控防护熔断需与真故障分层呈报。 */
  lastErrorCode: string | null;
};

export function initialStreamState(): StreamState {
  return { items: [], runStatus: null, activeRunId: null, lastErrorCode: null };
}

/** 归并入口同步调用期间持有当前事件时间，upsert 时盖到条目上（卷宗留痕）。 */
let currentEventTime: string | undefined;

function upsertItem(items: StreamItem[], next: StreamItem): StreamItem[] {
  if (!next.time && currentEventTime) next = { ...next, time: currentEventTime };
  const index = items.findIndex((item) => item.key === next.key);
  if (index === -1) return [...items, next];
  const copy = items.slice();
  copy[index] = next;
  return copy;
}

function reviewKey(block: UiBlock) {
  const claims = block.props['claims'];
  if (
    block.component === 'ClaimReviewList' &&
    Array.isArray(claims) &&
    claims.length &&
    claims.every((c) => isRecord(c) && typeof c.claimId === 'string' && c.claimId)
  )
    return JSON.stringify(claims.map((c) => c.claimId).sort());
  return JSON.stringify(block.props);
}

/** ui.block 替换语义：replaceBlockId 命中的块原地替换（保留位置），找不到则追加。 */
function upsertUiBlock(items: StreamItem[], block: UiBlock, replaceBlockId?: string): StreamItem[] {
  const next: StreamItem = { kind: 'ui', key: `block:${block.id}`, blockId: block.id, block };
  // 历史记录中可能既有完成通知又有恢复通知。沿用最后一张卡的编号，避免重复审核或回答。
  if (['ProfileClarification', 'ClaimReviewList', 'CompanyProfileSummary', 'WorkflowProgress'].includes(block.component)) {
    for (let i = items.length - 1; i >= 0; i--) {
      const old = items[i]!;
      if (old.kind === 'user' && !['ProfileClarification', 'WorkflowProgress'].includes(block.component)) break;
      if (old.kind !== 'ui' || old.block.component !== block.component) continue;
      const runId = block.props['runId'];
      const same = runId ? runId === old.block.props['runId'] : reviewKey(block) === reviewKey(old.block);
      if (same) {
        const copy = items.slice();
        copy[i] = next;
        return copy;
      }
    }
  }
  if (replaceBlockId) {
    const index = items.findIndex((item) => item.kind === 'ui' && item.blockId === replaceBlockId);
    if (index !== -1) {
      const copy = items.slice();
      copy[index] = next;
      return copy;
    }
  }
  return upsertItem(items, next);
}

function isUiBlockShape(value: unknown): value is UiBlock {
  return isRecord(value) && typeof value.id === 'string' && typeof value.component === 'string' && isRecord(value.props);
}

function applyRunStatus(state: StreamState, runId: string, status: string): StreamState {
  const parsed = asEnum<AgentRunStatus>(
    status,
    ['running', 'waiting_approval', 'waiting_input', 'waiting_tool', 'completed', 'failed', 'cancelled'],
    'running',
  );
  const active = parsed === 'running' || parsed === 'waiting_approval' || parsed === 'waiting_input' || parsed === 'waiting_tool';
  return {
    ...state,
    runStatus: parsed,
    activeRunId: active ? runId : null,
    // 新 run 点火即清旧错误码——否则上一轮的熔断码会污染新一轮的状态呈报。
    ...(active ? { lastErrorCode: null } : {}),
  };
}

let errorCounter = 0;

/** 折叠一条历史事件（GET /api/v1/threads/:id 回放）。 */
export function applyHistoryEvent(state: StreamState, event: ThreadEvent): StreamState {
  currentEventTime = event.createdAt;
  const payload = event.payload;
  switch (event.type) {
    case 'user_message': {
      const content = asString(payload.content);
      if (!content) return state;
      const messageId = asString(payload.messageId, event.id);
      const item: StreamItem = { kind: 'user', key: `user:${messageId}`, content, steer: false };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'steer': {
      const content = asString(payload.content);
      if (!content) return state;
      const messageId = asString(payload.messageId, event.id);
      const item: StreamItem = { kind: 'user', key: `user:${messageId}`, content, steer: true };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'agent_message': {
      const content = asString(payload.content);
      const messageId = asString(payload.messageId, event.id);
      if (!content) return state;
      const item: StreamItem = { kind: 'agent', key: `agent:${messageId}`, messageId, content, streaming: false };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'tool_call': {
      const toolCallId = asString(payload.toolCallId, event.id);
      const item: StreamItem = {
        kind: 'tool',
        key: `tool:${toolCallId}`,
        toolCallId,
        tool: asString(payload.tool, '未知工具'),
        argsSummary: asString(payload.argsSummary),
        state: 'running',
      };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'tool_result': {
      const toolCallId = asString(payload.toolCallId, event.id);
      const key = `tool:${toolCallId}`;
      const existing = state.items.find((item) => item.key === key);
      const base: Extract<StreamItem, { kind: 'tool' }> =
        existing && existing.kind === 'tool'
          ? existing
          : {
              kind: 'tool',
              key,
              toolCallId,
              tool: asString(payload.tool, '未知工具'),
              argsSummary: '',
              state: 'running',
            };
      const ok = asBoolean(payload.ok, true);
      const next: StreamItem = {
        ...base,
        tool: asString(payload.tool, base.tool),
        state: ok ? 'ok' : 'failed',
        summary: asStringOrUndefined(payload.summary),
      };
      return { ...state, items: upsertItem(state.items, next) };
    }
    case 'ui_block': {
      if (!isUiBlockShape(payload.block)) return state;
      return {
        ...state,
        items: upsertUiBlock(state.items, payload.block, asStringOrUndefined(payload.replaceBlockId)),
      };
    }
    case 'approval_request': {
      const approvalId = asString(payload.approvalId, event.id);
      const item: StreamItem = {
        kind: 'approval',
        key: `approval:${approvalId}`,
        approvalId,
        tool: asString(payload.tool, ''),
        description: asString(payload.description, '等待人工审批'),
        args: payload.args,
        riskLevel: payload.riskLevel === 'external' ? 'external' : 'write',
      };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'approval_resolution': {
      const approvalId = asString(payload.approvalId);
      if (!approvalId) return state;
      const key = `approval:${approvalId}`;
      const existing = state.items.find((item) => item.key === key);
      if (!existing || existing.kind !== 'approval') return state;
      const decision = asEnum<'approved' | 'rejected' | 'edited'>(payload.decision, ['approved', 'rejected', 'edited'], 'approved');
      return { ...state, items: upsertItem(state.items, { ...existing, decision }) };
    }
    case 'run_status': {
      const runId = asString(payload.runId);
      const status = asString(payload.status);
      if (!runId || !status) return state;
      return applyRunStatus(state, runId, status);
    }
    case 'context_checkpoint': {
      const coveredThroughSeq = Number(payload.coveredThroughSeq);
      const summary = asString(payload.summary);
      if (!Number.isFinite(coveredThroughSeq) || !summary) return state;
      const compactedTurns = Number(payload.compactedTurns ?? 0);
      const mode = payload.mode === 'manual' ? 'manual' : 'auto';
      const topicLabel = asStringOrUndefined(payload.topicLabel);
      const item: StreamItem = {
        kind: 'checkpoint',
        key: `checkpoint:${coveredThroughSeq}`,
        coveredThroughSeq,
        summary,
        compactedTurns: Number.isFinite(compactedTurns) ? compactedTurns : 0,
        mode,
        ...(topicLabel ? { topicLabel } : {}),
      };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'system_announce': {
      const announceId = asString(payload.announceId, event.id);
      const title = asString(payload.title);
      const summary = asString(payload.summary);
      if (!title && !summary) return state;
      const category = asEnum<'rfq' | 'approval_batch' | 'circuit_breaker' | 'workflow' | 'memory' | 'digest'>(
        payload.category,
        ['rfq', 'approval_batch', 'circuit_breaker', 'workflow', 'memory', 'digest'],
        'workflow',
      );
      const actionPrompt = asStringOrUndefined(payload.actionPrompt);
      const link = asStringOrUndefined(payload.link);
      const item: StreamItem = {
        kind: 'announce',
        key: `announce:${announceId}`,
        announceId,
        category,
        title,
        summary,
        ...(actionPrompt ? { actionPrompt } : {}),
        ...(link ? { link } : {}),
      };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'error': {
      const message = asString(payload.message, '出现未知错误');
      errorCounter += 1;
      const code = asString(payload.code, 'INTERNAL_ERROR');
      const item: StreamItem = {
        kind: 'error',
        key: `error:${event.id || `local-${errorCounter}`}`,
        code,
        message,
      };
      return { ...state, items: upsertItem(state.items, item), lastErrorCode: code };
    }
    default:
      return state;
  }
}

export function applyHistoryEvents(events: ThreadEvent[]): StreamState {
  let state = initialStreamState();
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  for (const event of ordered) {
    state = applyHistoryEvent(state, event);
  }
  return state;
}

/** 折叠一条 SSE 实时事件（契约 5.2）。 */
export function applyAgentEvent(state: StreamState, event: AgentEvent): StreamState {
  currentEventTime = new Date().toISOString();
  switch (event.type) {
    case 'message.accepted':
      return appendLocalUserMessage(state, event.messageId, event.content, event.steer);
    case 'message.delta': {
      const key = `agent:${event.messageId}`;
      const existing = state.items.find((item) => item.key === key);
      const base: Extract<StreamItem, { kind: 'agent' }> =
        existing && existing.kind === 'agent' ? existing : { kind: 'agent', key, messageId: event.messageId, content: '', streaming: true };
      return { ...state, items: upsertItem(state.items, { ...base, content: base.content + event.delta, streaming: true }) };
    }
    case 'message.complete': {
      const key = `agent:${event.messageId}`;
      const existing = state.items.find((item) => item.key === key);
      const base: Extract<StreamItem, { kind: 'agent' }> =
        existing && existing.kind === 'agent'
          ? existing
          : { kind: 'agent', key, messageId: event.messageId, content: '', streaming: false };
      return { ...state, items: upsertItem(state.items, { ...base, content: event.content, streaming: false }) };
    }
    case 'tool.start': {
      const item: StreamItem = {
        kind: 'tool',
        key: `tool:${event.toolCallId}`,
        toolCallId: event.toolCallId,
        tool: event.tool,
        argsSummary: event.argsSummary,
        state: 'running',
      };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'tool.end': {
      const key = `tool:${event.toolCallId}`;
      const existing = state.items.find((item) => item.key === key);
      const base: Extract<StreamItem, { kind: 'tool' }> =
        existing && existing.kind === 'tool'
          ? existing
          : {
              kind: 'tool',
              key,
              toolCallId: event.toolCallId,
              tool: event.tool,
              argsSummary: '',
              state: 'running',
            };
      const next: StreamItem = {
        ...base,
        tool: event.tool || base.tool,
        state: event.ok ? 'ok' : 'failed',
        summary: event.summary,
      };
      return { ...state, items: upsertItem(state.items, next) };
    }
    case 'ui.block': {
      if (!isUiBlockShape(event.block)) return state;
      return { ...state, items: upsertUiBlock(state.items, event.block, event.replaceBlockId) };
    }
    case 'approval.request': {
      const item: StreamItem = {
        kind: 'approval',
        key: `approval:${event.approvalId}`,
        approvalId: event.approvalId,
        tool: event.tool,
        description: event.description,
        args: event.args,
        riskLevel: event.riskLevel,
      };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'approval.resolved': {
      const key = `approval:${event.approvalId}`;
      const existing = state.items.find((item) => item.key === key);
      if (!existing || existing.kind !== 'approval') return state;
      return { ...state, items: upsertItem(state.items, { ...existing, decision: event.decision }) };
    }
    case 'workflow.progress': {
      const key = `workflow:${event.runId}:${event.workflow}`;
      const existing = state.items.find((item) => item.key === key);
      const base: Extract<StreamItem, { kind: 'workflow' }> =
        existing && existing.kind === 'workflow'
          ? existing
          : { kind: 'workflow', key, runId: event.runId, workflow: event.workflow, status: 'running' };
      const next: StreamItem = {
        ...base,
        status: event.status || base.status,
        step: event.step ?? base.step,
        detail: event.detail ?? base.detail,
      };
      return { ...state, items: upsertItem(state.items, next) };
    }
    case 'context.compacted': {
      const item: StreamItem = {
        kind: 'checkpoint',
        key: `checkpoint:${event.coveredThroughSeq}`,
        coveredThroughSeq: event.coveredThroughSeq,
        summary: event.summary,
        compactedTurns: event.compactedTurns,
        mode: event.mode,
        ...(event.topicLabel ? { topicLabel: event.topicLabel } : {}),
      };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'system.announce': {
      const item: StreamItem = {
        kind: 'announce',
        key: `announce:${event.announceId}`,
        announceId: event.announceId,
        category: event.category,
        title: event.title,
        summary: event.summary,
        ...(event.actionPrompt ? { actionPrompt: event.actionPrompt } : {}),
        ...(event.link ? { link: event.link } : {}),
      };
      return { ...state, items: upsertItem(state.items, item) };
    }
    case 'run.status':
      return applyRunStatus(state, event.runId, event.status);
    case 'error': {
      errorCounter += 1;
      const item: StreamItem = {
        kind: 'error',
        key: `error:live-${errorCounter}`,
        code: event.code,
        message: event.message,
      };
      return { ...state, items: [...state.items, item], lastErrorCode: event.code };
    }
    default:
      return state;
  }
}

/** 以服务端消息编号合并实时推送、发送回执和历史回放。 */
export function appendLocalUserMessage(state: StreamState, messageId: string, content: string, steer: boolean): StreamState {
  const item: StreamItem = { kind: 'user', key: `user:${messageId}`, content, steer };
  return { ...state, items: upsertItem(state.items, item) };
}
