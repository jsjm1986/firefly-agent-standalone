/**
 * AgentRuntime —— 自研轻量 agent 运行时（pi 启发，契约 5.3）。
 *
 * 核心设计：
 * - append-only 事件流是 transcript 的唯一事实来源；模型消息在每个循环步从事件重建，
 *   因此「活循环」与「崩溃/审批后恢复」走完全同一条路径；
 * - user_message / steer 只在「回合边界」（上一个 assistant 工具回合的工具结果全部回灌后）
 *   进入消息序列，满足 OpenAI tool calling 的消息配对约束；
 * - 审批挂起不持有任何进行中的 Promise：run 落库为 waiting_approval 后循环退出，
 *   审批到达后重建消息继续执行——进程重启后语义不变；
 * - 同回合内一次审批拒绝后，剩余未执行调用一律跳过（以中文说明回灌模型），
 *   避免在用户明确叫停后继续产生副作用。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, conflict, notFound, validateUiBlock } from '@firefly/shared';
import type { AgentEvent, ApprovalDecision, DeferredToolOutcome, ToolDefinition, ToolInvocation, UiBlock } from '@firefly/shared';
import type { ChatMessage, ChatProvider, ChatToolSpec } from './chat-provider.js';
import { redactSecrets } from './chat-provider.js';
import type { HarnessStore } from './store.js';
import type { AgentRun, Approval, Thread, ThreadCategory, ThreadEvent, ThreadKind, ToolCallRequest } from './types.js';
import { diagnoseMalformedArgs, parseToolArgsJson } from './args-repair.js';

/** 持久化上下文压缩检查点（存在 thread_events 的 context_checkpoint 事件中）。 */
export type ContextCheckpoint = {
  coveredThroughSeq: number;
  summary: string;
  compactedTurns: number;
  mode: 'auto' | 'manual';
  topicLabel?: string;
  createdAt?: string;
};

export type CompactThreadResult = {
  compacted: boolean;
  checkpoint: ContextCheckpoint | null;
};

export type SystemAnnounceCategory = 'rfq' | 'approval_batch' | 'circuit_breaker' | 'workflow' | 'memory' | 'digest';

export type SystemAnnounceInput = {
  id?: string;
  dedupeKey?: string;
  category: SystemAnnounceCategory;
  title: string;
  summary: string;
  actionPrompt?: string;
  link?: string;
  blocks?: UiBlock[];
};

export type AgentRuntimeOptions<C> = {
  store: HarnessStore;
  provider: ChatProvider;
  /** 可选：用于自动/手动前情摘要压缩的模型提供方（缺省时走确定性结构化摘要，避免干扰测试桩）。 */
  compactionProvider?: ChatProvider;
  /** 可选：压缩前静默记忆落盘钩子（OpenClaw Pre-Compaction Memory Flush）。 */
  beforeCompact?: (thread: Thread, eventsToCompact: ThreadEvent[]) => Promise<void>;
  tools: ToolDefinition<C>[];
  /** 工具执行上下文：固定值或按线程解析（可异步）。 */
  toolContext: C | ((thread: Thread, invocation?: ToolInvocation) => C | Promise<C>);
  resolveDeferredTool?: (thread: Thread, ref: string) => Promise<DeferredToolOutcome>;
  cancelDeferredTool?: (thread: Thread, ref: string) => Promise<void>;
  /** system prompt：固定字符串或按线程装配（可异步，可用 buildSystemPrompt 产物）。 */
  systemPrompt: string | ((thread: Thread) => string | Promise<string>);
  /**
   * 批次 D 安全红线（方案 6.1）：按线程解析允许的工具名集合——
   * 返回 null/undefined 表示不限制（默认）；返回集合则两面过滤：
   * 声明面——模型看不到集合外工具；执行面——集合外调用被机械拒绝（人格是软约束，装载是硬约束）。
   * 后台无人监督自主体（调查线程）必须收敛至研究/内部记录工具，无外发、无审批决定、无嵌套调查。
   */
  resolveAllowedToolNames?: (thread: Thread) => Promise<Set<string> | null> | Set<string> | null;
  /** 模型调用步数上限，默认 12。可按线程解析（调查循环等后台长任务需要更大预算）。 */
  maxSteps?: number | ((thread: Thread) => number | Promise<number>);
  /**
   * transcript 送入模型的最大消息数（不含 system），默认 300（适配 1M 上下文模型）。
   * 超限时从头部截断，但只在回合边界（user 消息处）切，保证工具配对完整。
   */
  maxTranscriptMessages?: number;
  /** 单线程未压缩消息超过该条数时触发自动前情压缩，默认 140。 */
  compactionTriggerMessages?: number;
  /** 单线程未压缩字符数超过该阈值时触发自动前情压缩，默认 160000（约 90K–110K tokens）。 */
  compactionTriggerChars?: number;
  /** 自动压缩时保留最近完整用户回合数，默认 16。 */
  compactionKeepRecentTurns?: number;
  /** 历史工具返回超过最近 N 轮后自动瘦身，默认 12。 */
  slimToolResultAfterTurns?: number;
  /** 历史工具返回瘦身后的单条最大字符数，默认 2000。 */
  slimToolResultMaxChars?: number;
  /** running 状态多久未更新视为中断（recoverInterruptedRuns 用），默认 10 分钟。 */
  runningTimeoutMs?: number;
  /** 运行循环插桩（计量/追踪）：包装 runLoopInner 执行，崩溃恢复路径同样覆盖。 */
  instrumentRunLoop?: (runId: string, fn: () => Promise<void>) => Promise<void>;
  /** id 生成器，默认 randomUUID。 */
  generateId?: () => string;
  /** 时钟注入（测试用）。 */
  now?: () => Date;
};

export type PostMessageResult = {
  run: AgentRun;
  /** true 表示消息被并入进行中运行（steer 语义），未开新 run。 */
  steered: boolean;
  messageId: string;
};

export type AgentEventListener = (event: AgentEvent, seq?: number) => void;

const TERMINAL_STATUSES: ReadonlySet<AgentRun['status']> = new Set(['completed', 'failed', 'cancelled']);

/** 工具结果回灌模型的 JSON 格式（FakeChatProvider 亦按此解析）。 */
function toolResultContent(payload: { ok: boolean; summary?: string; output?: unknown; error?: string }): string {
  return JSON.stringify(payload);
}

export class AgentRuntime<C = unknown> {
  private readonly store: HarnessStore;
  private readonly provider: ChatProvider;
  private readonly compactionProvider: ChatProvider | undefined;
  private readonly beforeCompact: AgentRuntimeOptions<C>['beforeCompact'];
  private readonly toolsByName: Map<string, ToolDefinition<C>>;
  private readonly toolSpecs: ChatToolSpec[];
  private readonly resolveAllowedToolNames?: (thread: Thread) => Promise<Set<string> | null> | Set<string> | null;
  private readonly toolContextOption: AgentRuntimeOptions<C>['toolContext'];
  private readonly resolveDeferredTool: AgentRuntimeOptions<C>['resolveDeferredTool'];
  private readonly cancelDeferredTool: AgentRuntimeOptions<C>['cancelDeferredTool'];
  private readonly systemPromptOption: string | ((thread: Thread) => string | Promise<string>);
  private readonly maxSteps: number | ((thread: Thread) => number | Promise<number>);
  private readonly maxTranscriptMessages: number;
  private readonly compactionTriggerMessages: number;
  private readonly compactionTriggerChars: number;
  private readonly compactionKeepRecentTurns: number;
  private readonly slimToolResultAfterTurns: number;
  private readonly slimToolResultMaxChars: number;
  private readonly runningTimeoutMs: number;
  private readonly instrumentRunLoop: AgentRuntimeOptions<C>['instrumentRunLoop'];
  private readonly generateId: () => string;
  private readonly now: () => Date;

  private readonly listeners = new Map<string, Set<AgentEventListener>>();
  /** 正在进行中的内存循环（防并发重入）。 */
  private readonly activeLoops = new Set<string>();
  /** 正在处理中的审批（防重复决议竞态，v1 单进程语义）。 */
  private readonly resolvingApprovals = new Set<string>();
  private checkingDeferredTools = false;

  constructor(options: AgentRuntimeOptions<C>) {
    this.store = options.store;
    this.provider = options.provider;
    this.compactionProvider = options.compactionProvider;
    this.beforeCompact = options.beforeCompact;
    this.toolContextOption = options.toolContext;
    this.resolveDeferredTool = options.resolveDeferredTool;
    this.cancelDeferredTool = options.cancelDeferredTool;
    this.systemPromptOption = options.systemPrompt;
    this.maxSteps = options.maxSteps ?? 12;
    this.maxTranscriptMessages = options.maxTranscriptMessages ?? 300;
    this.compactionTriggerMessages = options.compactionTriggerMessages ?? 140;
    this.compactionTriggerChars = options.compactionTriggerChars ?? 160_000;
    this.compactionKeepRecentTurns = options.compactionKeepRecentTurns ?? 16;
    this.slimToolResultAfterTurns = options.slimToolResultAfterTurns ?? 12;
    this.slimToolResultMaxChars = options.slimToolResultMaxChars ?? 2_000;
    this.runningTimeoutMs = options.runningTimeoutMs ?? 10 * 60_000;
    this.instrumentRunLoop = options.instrumentRunLoop;
    this.resolveAllowedToolNames = options.resolveAllowedToolNames;
    this.generateId = options.generateId ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());

    this.toolsByName = new Map();
    this.toolSpecs = [];
    for (const tool of options.tools) {
      if (this.toolsByName.has(tool.name)) {
        throw new Error(`工具名重复注册：${tool.name}`);
      }
      this.toolsByName.set(tool.name, tool);
      this.toolSpecs.push({
        name: tool.name,
        description: tool.description,
        parameters: normalizeToolParameters(z.toJSONSchema(tool.inputSchema, { io: 'input' }) as Record<string, unknown>),
      });
    }
  }

  // ------------------------------------------------------------------
  // 公开 API
  // ------------------------------------------------------------------

  /**
   * 创建会话线程。userId 必填：线程归属发起人，
   * 工具执行上下文与审计均以该成员身份解析（见 server 装配）。
   */
  async createThread(input: {
    id?: string;
    title?: string;
    companyId?: string;
    tenantId?: string;
    userId: string;
    kind?: ThreadKind;
    pageKey?: string;
    category?: ThreadCategory;
  }): Promise<Thread> {
    if (typeof input.userId !== 'string' || input.userId.trim().length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', '创建会话线程缺少发起人标识');
    }
    const now = this.nowIso();
    const thread: Thread = {
      id: input.id ?? this.generateId(),
      title: input.title ?? '新会话',
      userId: input.userId,
      status: 'active',
      kind: input.kind ?? 'main',
      createdAt: now,
      updatedAt: now,
      ...(input.companyId !== undefined ? { companyId: input.companyId } : {}),
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      ...(input.pageKey !== undefined ? { pageKey: input.pageKey } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
    };
    return this.store.createThread(thread);
  }

  /**
   * 整理/压缩会话上下文：将已完成的历史回合浓缩为持久化 context_checkpoint 事件。
   * - manual 模式（「开启新话题 / 整理前情」）：要求当前无运行中任务，压平全部已完成回合；
   * - auto 模式：保留最近 keepRecentTurns 轮完整对话，仅压缩更早回合。
   */
  async compactThread(
    threadId: string,
    opts?: { mode?: 'auto' | 'manual'; keepRecentTurns?: number; topicLabel?: string },
  ): Promise<CompactThreadResult> {
    const mode = opts?.mode ?? 'manual';
    const keepRecentTurns = opts?.keepRecentTurns ?? (mode === 'manual' ? 0 : this.compactionKeepRecentTurns);
    return this.withThreadLock(threadId, async () => {
      const thread = await this.requireThread(threadId);
      if (mode === 'manual') {
        const active = await this.store.getActiveRun(threadId);
        if (active) {
          throw conflict('当前有任务正在执行，请待本轮完成后再整理前情开启新话题');
        }
      }
      const events = await this.store.listEvents(threadId);
      return this.performCompaction(thread, events, mode, keepRecentTurns, opts?.topicLabel);
    });
  }

  /**
   * 用户发消息并启动 agent run。
   * 若线程已有进行中的 run，消息按 steer 语义并入该 run（不另起新 run）。
   */
  async postMessage(threadId: string, content: string, reference?: string): Promise<PostMessageResult> {
    return this.withThreadLock(threadId, () => this.postMessageInner(threadId, content, reference));
  }

  private async postMessageInner(threadId: string, content: string, reference?: string): Promise<PostMessageResult> {
    const thread = await this.requireThread(threadId);
    const trimmed = content.trim();
    if (trimmed.length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', '消息内容不能为空');
    }

    const context = reference ? { reference } : {};
    const active = await this.store.getActiveRun(threadId);
    if (active) {
      // 防御：若历史 run 处于 waiting_approval 但对应审批已不存在或已处理（崩溃/竞态遗留孤儿状态），自动清理并放行新消息，避免对话永久卡死。
      if (active.status === 'waiting_approval') {
        const pendingApprovals = await this.store.findPendingApprovals(threadId);
        const hasPendingForRun = pendingApprovals.some((a) => a.runId === active.id);
        if (!hasPendingForRun) {
          const reason = '此前的待确认操作已失效，已自动清理以继续推进下一步';
          const now = this.nowIso();
          await this.store.updateRun(active.id, {
            status: 'failed',
            error: reason,
            pendingApprovalId: undefined,
            finishedAt: now,
            updatedAt: now,
          });
          await this.appendAndEmit(null, 'run_status', { runId: active.id, status: 'failed', detail: reason }, threadId);
        } else {
          const messageId = this.generateId();
          await this.appendAndEmit(thread, 'steer', { messageId, content: trimmed, ...context });
          return { run: active, steered: true, messageId };
        }
      } else {
        const messageId = this.generateId();
        await this.appendAndEmit(thread, 'steer', { messageId, content: trimmed, ...context });
        return { run: active, steered: true, messageId };
      }
    }

    const messageId = this.generateId();
    await this.appendAndEmit(thread, 'user_message', { messageId, content: trimmed, ...context });
    const run = await this.startRun(thread);
    void this.runLoop(run.id);
    return { run, steered: false, messageId };
  }

  /**
   * run 进行中插入指令（inbox）。若当前无进行中 run（竞态：run 刚结束），
   * 退化为 postMessage 语义另起新 run，避免用户指令丢失。
   */
  async steer(threadId: string, content: string): Promise<PostMessageResult> {
    return this.withThreadLock(threadId, async () => {
      const thread = await this.requireThread(threadId);
      const trimmed = content.trim();
      if (trimmed.length === 0) {
        throw new AppError(400, 'VALIDATION_ERROR', '插话内容不能为空');
      }
      const active = await this.store.getActiveRun(threadId);
      if (!active) {
        return this.postMessageInner(threadId, trimmed);
      }
      const messageId = this.generateId();
      await this.appendAndEmit(thread, 'steer', { messageId, content: trimmed });
      return { run: active, steered: true, messageId };
    });
  }

  /**
   * 线程级串行锁：run 的「检查活跃 → 创建」临界区必须串行，
   * 否则并发 postMessage/auto-continue 可能为同一线程开出多个 run。
   * 锁只覆盖临界区（毫秒级），不覆盖 run 本身。
   */
  private readonly threadChains = new Map<string, Promise<unknown>>();

  private withThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.threadChains.get(threadId) ?? Promise.resolve();
    const next = prev.then(fn);
    // 链上保存永不 reject 的版本，避免一个失败任务卡死后续任务；
    // 尾部无新任务时清理，防止长服务周期内的线程 id 泄漏。
    const kept: Promise<unknown> = next.catch(() => undefined);
    this.threadChains.set(threadId, kept);
    void kept.then(() => {
      if (this.threadChains.get(threadId) === kept) {
        this.threadChains.delete(threadId);
      }
    });
    return next;
  }

  /** 取消线程当前 run（串行锁保护：自动释放待审批项并闭合未回答 tool_call，避免下一轮死锁或幽灵重跑）。 */
  async cancel(threadId: string): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const thread = await this.requireThread(threadId);
      const active = await this.store.getActiveRun(threadId);
      if (!active) {
        throw conflict('当前没有正在运行的任务');
      }
      const now = this.nowIso();
      await this.store.updateRun(active.id, {
        status: 'cancelled',
        error: '用户取消了本次运行',
        pendingApprovalId: undefined,
        pendingTool: undefined,
        finishedAt: now,
        updatedAt: now,
      });

      // 1. 立即结束本线程所有关联本 run 的待审批项，防止下一轮误命中旧审批或 UI 残留可点击按钮
      const pendingApprovals = await this.store.findPendingApprovals(threadId);
      for (const approval of pendingApprovals) {
        if (approval.runId !== active.id) continue;
        await this.store.updateApproval(approval.id, {
          status: 'resolved',
          decision: 'rejected',
          reason: '用户已取消本次运行',
          resolvedAt: now,
        });
        await this.appendAndEmit(
          null,
          'approval_resolution',
          {
            approvalId: approval.id,
            runId: active.id,
            decision: 'rejected',
            reason: '用户已取消本次运行',
          },
          threadId,
        );
      }

      // 2. 为尚未回填 tool_result 的未闭合 tool_call 补写取消回执，确保下一轮消息配对合法且不会重跑已取消工具。
      //    诚实性约束：run 处于 running 时，首个未应答调用可能正在执行（同步工具不可中断，执行循环按序处理未应答调用，
      //    故在途者必为首个）——回执不得声称「未执行」，须如实说明结果可能生效并将回灌告知；其余调用尚未开始，可确言未执行。
      const events = await this.store.listEvents(threadId);
      const openTurn = findOpenTurn(reconstructMessagesWithCheckpoint(events).messages);
      if (openTurn) {
        const wasRunning = active.status === 'running';
        for (const [index, call] of openTurn.unanswered.entries()) {
          const possiblyInFlight = wasRunning && index === 0;
          await this.recordToolResult(threadId, active.id, call, {
            ok: false,
            content: toolResultContent({
              ok: false,
              error: possiblyInFlight
                ? '用户取消了本次运行。该操作在取消时已排在执行序列最前端、可能已开始执行；若实际完成，其结果仍然生效并会如实回灌告知，请留意核对。'
                : '用户已取消本次运行，该工具调用未执行。',
            }),
            summary: possiblyInFlight ? '已取消（执行状态以回灌结果为准）' : '已取消',
          });
        }
      }

      await this.appendAndEmit(
        null,
        'run_status',
        {
          runId: active.id,
          status: 'cancelled',
          detail: '用户取消了本次运行',
        },
        threadId,
      );
      if (active.pendingTool) {
        await this.cancelDeferredTool?.(thread, active.pendingTool.ref).catch(() => undefined);
      }
    });
  }

  /**
   * 审批决策：批准后以（可能修改过的）入参执行工具并恢复 run；
   * 拒绝则把理由反馈给模型，同回合剩余调用一律跳过。
   */
  async resolveApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
    if (this.resolvingApprovals.has(approvalId)) {
      throw conflict('该审批正在处理中，请勿重复提交');
    }
    this.resolvingApprovals.add(approvalId);
    try {
      const approval = await this.store.getApproval(approvalId);
      if (!approval) {
        throw notFound('审批不存在或已过期');
      }
      if (approval.status !== 'pending') {
        throw conflict('该审批已处理，请勿重复操作');
      }
      const run = await this.store.getRun(approval.runId);
      if (!run) {
        throw notFound('审批对应的运行不存在');
      }
      if (run.status !== 'waiting_approval') {
        throw conflict('该审批对应的运行已结束，无法处理');
      }

      const effectiveDecision: Approval['decision'] =
        decision.decision === 'approved' && decision.edits !== undefined ? 'edited' : decision.decision;
      const now = this.nowIso();
      await this.store.updateApproval(approvalId, {
        status: 'resolved',
        decision: effectiveDecision,
        ...(decision.edits !== undefined ? { edits: decision.edits } : {}),
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        resolvedAt: now,
      });
      await this.appendAndEmit(
        null,
        'approval_resolution',
        {
          approvalId,
          runId: run.id,
          decision: effectiveDecision,
          ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        },
        approval.threadId,
      );

      // 恢复运行：状态回到 running 后由 runLoop 重建消息继续。
      await this.store.updateRun(run.id, { status: 'running', updatedAt: now, pendingApprovalId: undefined });
      await this.appendAndEmit(null, 'run_status', { runId: run.id, status: 'running' }, approval.threadId);
      void this.runLoop(run.id);
    } finally {
      this.resolvingApprovals.delete(approvalId);
    }
  }

  /**
   * 崩溃恢复：把 running 且超时未更新的 run 标记 failed（中文原因）；
   * waiting_approval 的 run 保持等待（审批到达后仍可恢复）。
   * 服务重启后调用；如需把全部 running 视为已死（单进程语义），传 { runningTimeoutMs: 0 }。
   */
  async recoverInterruptedRuns(opts?: { runningTimeoutMs?: number }): Promise<{ failed: number }> {
    const threshold = opts?.runningTimeoutMs ?? this.runningTimeoutMs;
    const running = await this.store.findRunsByStatus(['running']);
    const nowMs = this.now().getTime();
    let failed = 0;
    for (const run of running) {
      if (this.activeLoops.has(run.id)) continue;
      const age = nowMs - Date.parse(run.updatedAt);
      if (age < threshold) continue;
      if (run.pendingTool) {
        await this.store.updateRun(run.id, { status: 'waiting_tool', updatedAt: this.nowIso() }, 'running');
        continue;
      }
      const reason = '服务重启或运行超时，本次运行已中断标记为失败，请重新发起指令';
      const now = this.nowIso();
      await this.store.updateRun(run.id, { status: 'failed', error: reason, finishedAt: now, updatedAt: now });
      await this.appendAndEmit(null, 'run_status', { runId: run.id, status: 'failed', detail: reason }, run.threadId);
      await this.appendAndEmit(null, 'error', { runId: run.id, code: 'RUN_INTERRUPTED', message: reason }, run.threadId);
      failed += 1;
    }
    return { failed };
  }

  /** 轮询持久化等待项。状态比较并设置保证重复通知只恢复一个执行循环。 */
  async resumeDeferredTools(): Promise<void> {
    const resolver = this.resolveDeferredTool;
    if (!resolver || this.checkingDeferredTools) return;
    this.checkingDeferredTools = true;
    try {
      const runs = await this.store.findRunsByStatus(['waiting_tool', 'running']);
      for (const run of runs) {
        if (!run.pendingTool || this.activeLoops.has(run.id)) continue;
        if (run.status === 'running') {
          if (this.now().getTime() - Date.parse(run.updatedAt) < this.runningTimeoutMs) continue;
          if (!(await this.store.updateRun(run.id, { status: 'waiting_tool', updatedAt: this.nowIso() }, 'running'))) continue;
        }
        await this.resumeDeferredRun(run, run.pendingTool, resolver).catch(() => undefined);
      }
    } finally {
      this.checkingDeferredTools = false;
    }
  }

  private async resumeDeferredRun(
    run: AgentRun,
    pending: NonNullable<AgentRun['pendingTool']>,
    resolver: NonNullable<AgentRuntimeOptions<C>['resolveDeferredTool']>,
  ): Promise<void> {
    const thread = await this.store.getThread(run.threadId);
    if (!thread) return;
    const outcome = await resolver(thread, pending.ref);
    if (outcome.status === 'pending') return;
    await this.withThreadLock(thread.id, async () => {
      const current = await this.store.getRun(run.id);
      if (current?.pendingTool?.ref !== pending.ref || current.pendingTool.callId !== pending.callId) return;
      if (!(await this.store.updateRun(run.id, { status: 'running', updatedAt: this.nowIso() }, 'waiting_tool'))) return;
      try {
        const events = await this.store.listEvents(thread.id);
        if (
          !events.some(
            (event) => event.type === 'tool_result' && event.payload.runId === run.id && event.payload.toolCallId === pending.callId,
          )
        ) {
          const result =
            outcome.status === 'completed'
              ? { ok: true, output: outcome.output, summary: outcome.summary }
              : { ok: false, error: redactSecrets(outcome.message), summary: '后台任务失败' };
          await this.recordToolResult(
            thread.id,
            run.id,
            { id: pending.callId, name: pending.name, args: null },
            {
              ok: result.ok,
              summary: result.summary,
              content: toolResultContent(result),
            },
          );
        }
        await this.appendAndEmit(thread, 'run_status', { runId: run.id, status: 'running' });
        void this.runLoop(run.id);
      } catch (error) {
        await this.store.updateRun(run.id, { status: 'waiting_tool', updatedAt: this.nowIso() }, 'running');
        throw error;
      }
    });
  }

  /** 把由附件或后台入口启动的任务放入同一条可回放的对话。 */
  async publishUiBlock(threadId: string, block: UiBlock): Promise<void> {
    const thread = await this.requireThread(threadId);
    if (!validateUiBlock(block).ok) throw new Error('任务组件无法展示');
    await this.appendAndEmit(thread, 'ui_block', { block });
  }

  /**
   * 后台长任务/自动托管主动回传主对话（OpenClaw Announce）：
   * - 支持 dedupeKey 严格幂等去重，防止重复刷屏；
   * - 同步推送实时 SSE（system.announce）并可选附带合法 AI2UI 卡片。
   */
  async publishSystemAnnounce(threadId: string, input: SystemAnnounceInput): Promise<{ published: boolean; announceId?: string }> {
    return this.withThreadLock(threadId, async () => {
      const thread = await this.requireThread(threadId);
      if (input.dedupeKey) {
        const existing = await this.store.listEvents(threadId);
        if (existing.some((e) => e.type === 'system_announce' && e.payload['dedupeKey'] === input.dedupeKey)) {
          return { published: false };
        }
      }
      const announceId = input.id ?? this.generateId();
      await this.appendAndEmit(thread, 'system_announce', {
        announceId,
        ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
        category: input.category,
        title: input.title,
        summary: input.summary,
        ...(input.actionPrompt ? { actionPrompt: input.actionPrompt } : {}),
        ...(input.link ? { link: input.link } : {}),
      });
      if (input.blocks?.length) {
        for (const block of input.blocks) {
          if (validateUiBlock(block).ok) {
            await this.appendAndEmit(thread, 'ui_block', { block });
          }
        }
      }
      return { published: true, announceId };
    });
  }

  /** 订阅线程的实时事件（SSE 推送源）。返回退订函数。 */
  subscribe(threadId: string, listener: AgentEventListener): () => void {
    let set = this.listeners.get(threadId);
    if (!set) {
      set = new Set();
      this.listeners.set(threadId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  /**
   * 等待 run 进入指定状态（默认终态）。测试与 ui-actions 同步化场景用。
   * 超时抛出中文错误。
   */
  async waitForRun(runId: string, opts?: { timeoutMs?: number; until?: Array<AgentRun['status']> }): Promise<AgentRun> {
    const timeoutMs = opts?.timeoutMs ?? 10_000;
    const until = new Set(opts?.until ?? ['completed', 'failed', 'cancelled']);
    const deadline = this.now().getTime() + timeoutMs;
    for (;;) {
      const run = await this.store.getRun(runId);
      if (!run) {
        throw notFound('运行不存在');
      }
      if (until.has(run.status)) {
        return run;
      }
      if (this.now().getTime() > deadline) {
        throw new AppError(500, 'WAIT_TIMEOUT', `等待运行结束超时（${timeoutMs}ms）`);
      }
      await sleep(5);
    }
  }

  /** 读取线程事件历史（回放渲染用）。 */
  async listEvents(threadId: string, opts?: { sinceSeq?: number; beforeSeq?: number; limit?: number }): Promise<ThreadEvent[]> {
    await this.requireThread(threadId);
    return this.store.listEvents(threadId, opts);
  }

  async getThread(threadId: string): Promise<Thread | null> {
    return this.store.getThread(threadId);
  }

  /** 线程列表（按 updatedAt 倒序），server 的 GET /api/v1/threads 用。 */
  async listThreads(filter?: { tenantId?: string }): Promise<Thread[]> {
    return this.store.listThreads(filter);
  }

  /** 线程当前活动 run，包含等待审批、输入和后台工具结果的任务。 */
  async getActiveRun(threadId: string): Promise<AgentRun | null> {
    return this.store.getActiveRun(threadId);
  }

  /** 等待中的审批（可按线程过滤），server 渲染审批列表/恢复审计用。 */
  async listPendingApprovals(threadId?: string): Promise<Approval[]> {
    return this.store.findPendingApprovals(threadId);
  }

  async getRun(runId: string): Promise<AgentRun | null> {
    return this.store.getRun(runId);
  }

  async getApproval(approvalId: string): Promise<Approval | null> {
    return this.store.getApproval(approvalId);
  }

  // ------------------------------------------------------------------
  // run 主循环
  // ------------------------------------------------------------------

  private async startRun(thread: Thread): Promise<AgentRun> {
    const now = this.nowIso();
    const run: AgentRun = {
      id: this.generateId(),
      threadId: thread.id,
      status: 'running',
      steps: 0,
      maxSteps: typeof this.maxSteps === 'function' ? await this.maxSteps(thread) : this.maxSteps,
      startedAt: now,
      updatedAt: now,
    };
    await this.store.createRun(run);
    await this.store.updateThread(thread.id, { updatedAt: now });
    await this.appendAndEmit(null, 'run_status', { runId: run.id, status: 'running' }, thread.id);
    return run;
  }

  /**
   * run 循环。永远不在异常中崩溃：所有错误收敛为 run failed + 中文 error 事件。
   * 循环内每个步骤都从事件流重建消息，因此天然支持审批恢复与崩溃后语义一致。
   */
  private async runLoop(runId: string): Promise<void> {
    if (this.activeLoops.has(runId)) return;
    this.activeLoops.add(runId);
    try {
      if (this.instrumentRunLoop) {
        await this.instrumentRunLoop(runId, () => this.runLoopInner(runId));
      } else {
        await this.runLoopInner(runId);
      }
    } catch (error) {
      // 兜底：循环内不应抛出；防御性收敛，避免 unhandled rejection。
      // AppError 携带面向用户的中文原因（如会话发起人被禁用/移除），直接作为失败文案；
      // 其余异常统一收敛为通用提示，细节进 error 事件 details。
      try {
        const message = error instanceof AppError ? error.message : '运行出现异常，本次任务已终止，请重试';
        await this.failRun(runId, 'RUN_LOOP_ERROR', message, error);
      } catch {
        // 忽略二次失败
      }
    } finally {
      this.activeLoops.delete(runId);
    }
  }

  private async runLoopInner(runId: string): Promise<void> {
    const initial = await this.store.getRun(runId);
    if (!initial || initial.status !== 'running') return;
    const thread = await this.store.getThread(initial.threadId);
    if (!thread) return;

    // 事件水位缓存（安全终审 Wave 3 死亡螺旋拆解）：thread_events append-only 且
    // seq 单调——首轮全量建立基线，后续每模型步只抓 seq 增量追加，每步成本从
    // O(全部事件) 降为 O(新增事件)。context_checkpoint 自身也是 append 事件，
    // 压缩后增量语义依然正确，无需特判。一致性由构造保证：任何写入方（本循环/
    // 审批恢复/steer 消息）都以新 seq 追加，增量抓取永不遗漏。
    let eventsCache: ThreadEvent[] | null = null;

    for (;;) {
      // 协作式取消/外部状态变更检查点
      const run = await this.store.getRun(runId);
      if (!run || run.status !== 'running') return;

      let events: ThreadEvent[];
      if (eventsCache === null) {
        events = await this.store.listEvents(thread.id);
      } else {
        const watermark = eventsCache.length ? eventsCache[eventsCache.length - 1]!.seq : 0;
        const delta = await this.store.listEvents(thread.id, { sinceSeq: watermark });
        events = delta.length ? [...eventsCache, ...delta] : eventsCache;
      }
      eventsCache = events;
      let reconstructed = reconstructMessagesWithCheckpoint(events);
      let messages = reconstructed.messages;
      const openTurn = findOpenTurn(messages);

      if (openTurn) {
        if (run.pendingTool) await this.store.updateRun(run.id, { pendingTool: undefined });
        // 有未回灌的工具调用：逐个处理（含审批恢复路径）
        const approvalsByToolCall = approvalsIndex(events);
        let rejectedCascade = false;
        for (const call of openTurn.unanswered) {
          const outcome = await this.processToolCall(thread, run, call, approvalsByToolCall, events);
          if (outcome === 'suspended') return; // 等待审批，循环退出
          if (outcome === 'rejected') {
            rejectedCascade = true;
            break;
          }
          if (outcome === 'cancelled') return;
        }
        if (rejectedCascade) {
          // 同回合剩余未执行调用一律跳过，以中文说明回灌模型（保证消息配对完整）。
          const after = await this.store.listEvents(thread.id);
          const afterMessages = reconstructMessagesWithCheckpoint(after).messages;
          const stillOpen = findOpenTurn(afterMessages);
          if (stillOpen) {
            for (const skipped of stillOpen.unanswered) {
              await this.recordToolResult(thread.id, run.id, skipped, {
                ok: false,
                content: toolResultContent({
                  ok: false,
                  error: '因同一批次的操作被拒绝，本次调用未执行。如需继续，请在下一步明确指示。',
                }),
                summary: '已跳过',
              });
            }
          }
        }
        continue;
      }

      // 无待执行工具调用：进入模型调用步
      if (run.steps >= run.maxSteps) {
        await this.exceedMaxSteps(thread, run);
        return;
      }

      // 长对话无感自动压缩：当单窗口活跃上下文超过阈值时，将早期回合折叠为 context_checkpoint，
      // 既控 Token 成本又保留早期决策与偏好，且绝不因压缩异常阻断主流程。
      const estimatedChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
      if (messages.length >= this.compactionTriggerMessages || estimatedChars >= this.compactionTriggerChars) {
        try {
          const compacted = await this.performCompaction(thread, events, 'auto', this.compactionKeepRecentTurns);
          if (compacted.compacted) {
            events = await this.store.listEvents(thread.id);
            reconstructed = reconstructMessagesWithCheckpoint(events);
            messages = reconstructed.messages;
          }
        } catch {
          // 自动压缩兜底失败不影响本轮正常对话。
        }
      }

      // 输入水位：本次模型调用所见事件的最大 seq。
      // 调用进行期间到达的 steer/user 事件 seq 超过水位，重建时会被排到本次应答之后，
      // 从而被正确识别为「未消费」并触发后续回合。
      const inputWatermark = events.reduce((max, event) => Math.max(max, event.seq), 0);

      let systemPrompt = await this.resolveSystemPrompt(thread);
      if (reconstructed.checkpoint) {
        systemPrompt +=
          `\n\n# 本对话已整理的前情记忆（涵盖此前 ${reconstructed.checkpoint.compactedTurns} 轮）\n` +
          '以下为更早回合的浓缩结论，请自然延续用户已确认的偏好、决定与未完待办；实时业务数据仍以企业工作区及工具查询为准。\n' +
          reconstructed.checkpoint.summary;
      }
      // 步数收口护栏：当接近单轮最大步数上限（最后 1 步）时明确提醒模型停止继续调工具、直接基于已有结果收口回复，避免刚做完最后一步却因超步数强行终止
      if (run.maxSteps > 1 && run.steps === run.maxSteps - 1) {
        systemPrompt +=
          '\n\n# 本轮执行步数收口提醒\n本轮已到最后 1 步执行配额，请不要再发起任何新的工具调用，直接基于前面已拿到的结果向用户做清晰简明的总结，并给出下一步操作建议。';
      }
      const slimmed = slimOlderToolResults(messages, this.slimToolResultAfterTurns, this.slimToolResultMaxChars);
      const truncated = truncateAtTurnBoundary(slimmed, this.maxTranscriptMessages);
      let response;
      try {
        response = await this.provider.chat({
          messages: [{ role: 'system', content: systemPrompt }, ...truncated],
          tools: await this.allowedToolSpecs(thread),
          invocation: {
            thread,
            // 惰性解析：只有本地规则型 provider 需要时才会真正装配工具上下文，
            // OpenAI/DeepSeek 等远程供应商不会为此多跑一次 principal/repository 解析。
            resolveToolContext: () => this.resolveToolContext(thread),
          },
        });
      } catch (error) {
        const message = error instanceof Error ? redactSecrets(error.message) : '模型调用失败';
        await this.failRun(runId, 'CHAT_PROVIDER_ERROR', message, error);
        return;
      }

      // 取消检查点：模型调用返回后再确认一次
      const afterCall = await this.store.getRun(runId);
      if (!afterCall || afterCall.status !== 'running') return;

      const steps = afterCall.steps + 1;
      await this.store.updateRun(runId, { steps, updatedAt: this.nowIso() });

      const messageId = this.generateId();
      await this.appendAndEmit(thread, 'agent_message', {
        messageId,
        runId,
        step: steps,
        content: response.content,
        // DeepSeek 思考模式契约：reasoning_content 必须随事件持久化并在后续请求逐字回传，
        // 否则携带 tools 的调用被供应商 400 拒绝（含未调工具的终稿回合）。
        reasoningContent: response.reasoningContent ?? null,
        inputWatermark,
        toolCalls: response.toolCalls.map((call) => ({ id: call.id, name: call.name, args: call.args })),
      });
      if (run.pendingTool) await this.store.updateRun(run.id, { pendingTool: undefined });

      if (response.toolCalls.length === 0) {
        // 终稿：run 完成
        const now = this.nowIso();
        await this.store.updateRun(runId, { status: 'completed', finishedAt: now, updatedAt: now });
        await this.appendAndEmit(null, 'run_status', { runId, status: 'completed' }, thread.id);
        await this.autoContinueIfUnanswered(thread);
        return;
      }
      // 有工具调用：下一循环步处理
    }
  }

  /**
   * 处理单个工具调用：校验 → 审批门 → 执行 → 结果回灌事件。
   * 返回语义：done 执行完毕（含失败回灌）；suspended 挂起等待审批；rejected 审批拒绝；cancelled run 已被取消。
   */
  private async processToolCall(
    thread: Thread,
    run: AgentRun,
    call: ToolCallRequest,
    approvalsByToolCall: Map<string, string>,
    events: ThreadEvent[],
  ): Promise<'done' | 'suspended' | 'rejected' | 'cancelled'> {
    // 进度事件（幂等：审批恢复路径下 tool_call 事件已存在）
    const alreadyAnnounced = events.some((event) => event.type === 'tool_call' && event.payload['toolCallId'] === call.id);
    if (!alreadyAnnounced) {
      await this.appendAndEmit(thread, 'tool_call', {
        runId: run.id,
        toolCallId: call.id,
        tool: call.name,
        args: call.args,
        argsSummary: summarizeArgs(call.args),
      });
    }

    // 批次 D 安全红线执行面：集合外调用机械拒绝——即使模型幻觉出工具名也不可执行（无人监督线程的硬约束兜底）
    const allowedNames = (await this.resolveAllowedToolNames?.(thread)) ?? null;
    if (allowedNames && !allowedNames.has(call.name)) {
      await this.recordToolResult(thread.id, run.id, call, {
        ok: false,
        content: toolResultContent({ ok: false, error: `工具「${call.name}」在本线程不允许使用——请从可用工具中选择` }),
        summary: '工具不在线程允许集内',
      });
      return 'done';
    }

    const tool = this.toolsByName.get(call.name);
    if (!tool) {
      await this.recordToolResult(thread.id, run.id, call, {
        ok: false,
        content: toolResultContent({ ok: false, error: `工具「${call.name}」不存在，请从可用工具中选择` }),
        summary: '工具不存在',
      });
      return 'done';
    }

    // 同工具连续失败熔断器：单轮内同一工具已失败 ≥ 2 次时拒绝第 3 次重复调用，防止模型死循环消耗步数或卡死无法进入下一步
    if (!alreadyAnnounced) {
      const priorFailures = events.filter(
        (e) => e.type === 'tool_result' && e.payload['runId'] === run.id && e.payload['tool'] === call.name && e.payload['ok'] === false,
      ).length;
      if (priorFailures >= 2) {
        await this.recordToolResult(thread.id, run.id, call, {
          ok: false,
          content: toolResultContent({
            ok: false,
            error: `工具「${call.name}」在本轮已连续失败 ${priorFailures} 次，系统已熔断停止继续重试。请不要再调用该工具，直接向用户说明原因并给出可行的下一步建议。`,
          }),
          summary: '已阻止重复失败重试',
        });
        return 'done';
      }
    }

    // 容错：部分模型偶发把整个参数或嵌套字段序列化成 JSON 字符串，先自动解包再进 zod 校验
    const coercedArgs = coerceJsonToolArgs(call.args);
    // zod 入参校验（失败回灌模型，不执行、不发起审批——避免让用户批准注定失败的调用）
    const initialParsed = tool.inputSchema.safeParse(coercedArgs);
    if (!initialParsed.success) {
      const detail = formatZodIssues(initialParsed.error.issues);
      // 自愈反馈必须带足上下文：模型以为发射的是对象，无从知晓序列化层畸形——
      // 不含位置与摘录的「请修正后重试」只会换来逐字节相同的重试（熔断器实证）。
      const malformed = diagnoseMalformedArgs(call.args);
      const hint = malformed
        ? `参数必须是结构化对象，但本次收到的 JSON 字符串无法解析（${malformed.error}，附近片段：…${malformed.excerpt}…）。请重新生成完整参数：括号配平、字符串内引号与换行正确转义、不要使用 Python 字面量，确保顶层是对象而非字符串。`
        : `请修正参数后重试`;
      await this.recordToolResult(thread.id, run.id, call, {
        ok: false,
        content: toolResultContent({
          ok: false,
          error: `工具「${call.name}」入参校验失败：${detail}。${hint}`,
        }),
        summary: '入参校验失败',
      });
      return 'done';
    }

    // 审批门：write/external 且 approval=always
    const needsApproval = tool.riskLevel !== 'read' && tool.approval === 'always';
    let parsedInput: unknown = initialParsed.data;
    if (needsApproval) {
      const existingApprovalId = approvalsByToolCall.get(call.id);
      if (!existingApprovalId) {
        // 审批前固定业务范围。通过审批后沿用这里保存的参数。
        let prepared: Awaited<ReturnType<NonNullable<typeof tool.prepareApproval>>> | undefined;
        if (tool.prepareApproval) {
          try {
            const ctx = await this.resolveToolContext(thread, { runId: run.id, callId: call.id });
            prepared = await tool.prepareApproval(ctx, parsedInput);
          } catch (error) {
            const message = redactSecrets(error instanceof Error ? error.message : String(error));
            await this.recordToolResult(thread.id, run.id, call, {
              ok: false,
              content: toolResultContent({ ok: false, error: message }),
              summary: '待确认操作范围',
            });
            return 'done';
          }
          if ((await this.store.getRun(run.id))?.status !== 'running') return 'cancelled';
        }
        const approval = await this.createApproval(thread, run, call, tool, prepared);
        const now = this.nowIso();
        await this.store.updateRun(run.id, {
          status: 'waiting_approval',
          pendingApprovalId: approval.id,
          updatedAt: now,
        });
        await this.appendAndEmit(null, 'run_status', { runId: run.id, status: 'waiting_approval' }, thread.id);
        return 'suspended';
      }
      const approval = await this.store.getApproval(existingApprovalId);
      if (!approval || approval.status === 'pending') {
        // 防御：审批仍 pending 而 run 在 running——重新挂起等待。
        await this.store.updateRun(run.id, { status: 'waiting_approval', updatedAt: this.nowIso() });
        await this.appendAndEmit(null, 'run_status', { runId: run.id, status: 'waiting_approval' }, thread.id);
        return 'suspended';
      }
      if (approval.decision === 'rejected') {
        const reason = approval.reason ? `，理由：${approval.reason}` : '';
        await this.recordToolResult(thread.id, run.id, call, {
          ok: false,
          content: toolResultContent({
            ok: false,
            error: `用户拒绝了该操作${reason}。请不要重试同一操作，可询问用户是否需要调整。`,
          }),
          summary: '用户已拒绝',
        });
        return 'rejected';
      }
      if (approval.decision === 'edited' || tool.prepareApproval) {
        const args = approval.decision === 'edited' ? mergeApprovalArgs(approval.args, approval.edits) : approval.args;
        const reparsed = tool.inputSchema.safeParse(args);
        if (!reparsed.success) {
          const detail = formatZodIssues(reparsed.error.issues);
          await this.recordToolResult(thread.id, run.id, call, {
            ok: false,
            content: toolResultContent({
              ok: false,
              error: `审批参数未通过校验：${detail}。请确认内容后重新发起`,
            }),
            summary: '审批参数校验失败',
          });
          return 'done';
        }
        parsedInput = reparsed.data;
      }
    }

    // 执行前取消检查点
    const before = await this.store.getRun(run.id);
    if (!before || before.status !== 'running') return 'cancelled';

    const ctx = await this.resolveToolContext(thread, { runId: run.id, callId: call.id });
    let result;
    try {
      result = await tool.execute(ctx, parsedInput);
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      await this.recordToolResult(thread.id, run.id, call, {
        ok: false,
        content: toolResultContent({ ok: false, error: `工具执行失败：${message}` }),
        summary: '执行失败',
      });
      return 'done';
    }

    const deferred = result.deferredRef && this.resolveDeferredTool ? result.deferredRef : undefined;
    if (!deferred) {
      await this.recordToolResult(thread.id, run.id, call, {
        ok: true,
        content: toolResultContent({ ok: true, summary: result.summary, output: result.output }),
        summary: result.summary,
      });
      // 诚实告知：用户在执行途中取消时，取消回执只能承诺「不再继续推进」，无法撤回已在执行的操作。
      // 写/外部类操作完成后必须显式告知结果已生效，避免「已取消=未生效」的误导（BE-00 事故教训：
      // 取消后副作用静默落库，用户被蒙在鼓里）。只读操作无外部副作用，不打扰。
      const postRun = await this.store.getRun(run.id);
      if (postRun && postRun.status === 'cancelled' && tool.riskLevel !== 'read') {
        await this.appendAndEmit(thread, 'system_announce', {
          announceId: this.generateId(),
          dedupeKey: `cancel-inflight-completed:${call.id}`,
          category: 'workflow',
          title: '取消前已开始的操作已完成',
          summary: `「${call.name}」在您取消前已开始执行，现已完成且结果已生效：${result.summary}。如需调整或撤销，请直接告知。`,
        });
      }
    }

    // UI 块逐块校验：非法块不入流、记 error 事件
    if (Array.isArray(result.ui)) {
      for (const uiBlock of result.ui) {
        const validation = validateUiBlock(uiBlock);
        if (validation.ok) {
          await this.appendAndEmit(thread, 'ui_block', { runId: run.id, block: uiBlock });
        } else {
          await this.appendAndEmit(thread, 'error', {
            runId: run.id,
            code: 'INVALID_UI_BLOCK',
            message: `工具「${call.name}」返回的 UI 块未通过校验，已丢弃：${validation.error}`,
            details: { component: typeof uiBlock === 'object' && uiBlock !== null ? (uiBlock as UiBlock).component : undefined },
          });
        }
      }
    }
    if (!deferred) return 'done';
    if (
      !(await this.store.updateRun(
        run.id,
        {
          status: 'waiting_tool',
          pendingTool: { ref: deferred, callId: call.id, name: call.name },
          updatedAt: this.nowIso(),
        },
        'running',
      ))
    ) {
      await this.cancelDeferredTool?.(thread, deferred).catch(() => undefined);
      return 'cancelled';
    }
    await this.appendAndEmit(thread, 'run_status', { runId: run.id, status: 'waiting_tool' });
    return 'suspended';
  }

  private async createApproval(
    thread: Thread,
    run: AgentRun,
    call: ToolCallRequest,
    tool: ToolDefinition<C>,
    prepared?: Awaited<ReturnType<NonNullable<ToolDefinition<C>['prepareApproval']>>>,
  ): Promise<Approval> {
    const approval: Approval = {
      id: this.generateId(),
      threadId: thread.id,
      runId: run.id,
      toolCallId: call.id,
      tool: call.name,
      args: prepared?.args ?? call.args,
      riskLevel: tool.riskLevel === 'external' ? 'external' : 'write',
      description:
        tool.riskLevel === 'write' && prepared?.userSummary?.trim()
          ? prepared.userSummary
          : [approvalDescription(call.name, tool), prepared?.description].filter(Boolean).join('。'),
      status: 'pending',
      createdAt: this.nowIso(),
    };
    await this.store.createApproval(approval);
    await this.appendAndEmit(thread, 'approval_request', {
      approvalId: approval.id,
      runId: run.id,
      toolCallId: call.id,
      tool: call.name,
      description: approval.description,
      args: approval.args,
      riskLevel: approval.riskLevel,
    });
    return approval;
  }

  private async recordToolResult(
    threadId: string,
    runId: string,
    call: ToolCallRequest,
    result: { ok: boolean; content: string; summary: string },
  ): Promise<void> {
    await this.appendAndEmit(
      null,
      'tool_result',
      {
        runId,
        toolCallId: call.id,
        tool: call.name,
        ok: result.ok,
        content: result.content,
        summary: result.summary,
      },
      threadId,
    );
  }

  /** 终稿后兜底：若 transcript 末尾仍是未应答的用户消息（如模型调用期间到达的 steer），自动开启新 run。 */
  private async autoContinueIfUnanswered(thread: Thread): Promise<void> {
    await this.withThreadLock(thread.id, async () => {
      const active = await this.store.getActiveRun(thread.id);
      if (active) return;
      const events = await this.store.listEvents(thread.id);
      const messages = reconstructMessages(events);
      const last = messages[messages.length - 1];
      if (last && last.role === 'user') {
        const run = await this.startRun(thread);
        void this.runLoop(run.id);
      }
    });
  }

  private async exceedMaxSteps(thread: Thread, run: AgentRun): Promise<void> {
    const notice = `这次任务已连续推进 ${run.maxSteps} 步仍未完成，为避免失控我已停止执行。你可以把任务拆小一些，或告诉我先从哪一步继续。`;
    await this.appendAndEmit(thread, 'agent_message', {
      messageId: this.generateId(),
      runId: run.id,
      step: run.steps,
      content: notice,
      toolCalls: [],
    });
    const reason = `超过最大步数限制（${run.maxSteps} 步），运行已终止`;
    const now = this.nowIso();
    await this.store.updateRun(run.id, { status: 'failed', error: reason, finishedAt: now, updatedAt: now });
    await this.appendAndEmit(null, 'run_status', { runId: run.id, status: 'failed', detail: reason }, thread.id);
    await this.appendAndEmit(null, 'error', { runId: run.id, code: 'MAX_STEPS_EXCEEDED', message: reason }, thread.id);
  }

  private async failRun(runId: string, code: string, message: string, cause?: unknown): Promise<void> {
    const run = await this.store.getRun(runId);
    if (!run || TERMINAL_STATUSES.has(run.status)) return;
    const now = this.nowIso();
    await this.store.updateRun(runId, { status: 'failed', error: message, finishedAt: now, updatedAt: now });
    await this.appendAndEmit(null, 'run_status', { runId, status: 'failed', detail: message }, run.threadId);
    await this.appendAndEmit(
      null,
      'error',
      {
        runId,
        code,
        message,
        details: cause instanceof Error ? redactSecrets(cause.message).slice(0, 300) : undefined,
      },
      run.threadId,
    );
  }

  // ------------------------------------------------------------------
  // 事件追加 + SSE 推送
  // ------------------------------------------------------------------

  /**
   * 追加事件并按契约 5.2 翻译为 AgentEvent 推送给订阅者。
   * thread 为 null 时必须显式传 threadId（部分路径手上没有 thread 对象）。
   */
  private async appendAndEmit(
    thread: Thread | null,
    type: ThreadEvent['type'],
    payload: Record<string, unknown>,
    explicitThreadId?: string,
  ): Promise<ThreadEvent> {
    const threadId = thread?.id ?? explicitThreadId;
    if (!threadId) throw new Error('appendAndEmit 缺少 threadId');
    const event = await this.store.appendEvent({
      id: this.generateId(),
      threadId,
      type,
      payload,
      createdAt: this.nowIso(),
    });
    const agentEvent = translateEvent(event);
    if (agentEvent) {
      this.emit(threadId, agentEvent, event.seq);
    }
    return event;
  }

  private emit(threadId: string, event: AgentEvent, seq?: number): void {
    const set = this.listeners.get(threadId);
    if (!set) return;
    for (const listener of set) {
      try {
        (listener as (ev: AgentEvent, seq?: number) => void)(event, seq);
      } catch {
        // 订阅者异常不影响主流程
      }
    }
  }

  // ------------------------------------------------------------------
  // 辅助
  // ------------------------------------------------------------------

  private async requireThread(threadId: string): Promise<Thread> {
    const thread = await this.store.getThread(threadId);
    if (!thread) {
      throw notFound('会话线程不存在');
    }
    return thread;
  }

  private async resolveSystemPrompt(thread: Thread): Promise<string> {
    if (typeof this.systemPromptOption === 'string') return this.systemPromptOption;
    return this.systemPromptOption(thread);
  }

  private async allowedToolSpecs(thread: Thread): Promise<ChatToolSpec[]> {
    const allowedNames = (await this.resolveAllowedToolNames?.(thread)) ?? null;
    if (!allowedNames) return this.toolSpecs;
    return this.toolSpecs.filter((spec) => allowedNames.has(spec.name));
  }

  private async resolveToolContext(thread: Thread, invocation?: ToolInvocation): Promise<C> {
    if (typeof this.toolContextOption === 'function') {
      return (this.toolContextOption as (t: Thread, invocation?: ToolInvocation) => C | Promise<C>)(thread, invocation);
    }
    return this.toolContextOption;
  }

  private async performCompaction(
    thread: Thread,
    events: ThreadEvent[],
    mode: 'auto' | 'manual',
    keepRecentTurns: number,
    topicLabel?: string,
  ): Promise<CompactThreadResult> {
    const previous = extractLatestCheckpoint(events);
    const split = findCompactionSplit(events, previous?.coveredThroughSeq ?? 0, keepRecentTurns);
    if (!split) return { compacted: false, checkpoint: previous };

    // 压缩前静默记忆落盘（OpenClaw memoryFlush）：在旧回合被总结前先把硬偏好/红线沉淀到企业长期记忆。
    if (this.beforeCompact) {
      await this.beforeCompact(thread, split.compactedEvents).catch(() => undefined);
    }

    const summary = await this.generateCompactionSummary(previous, split.compactedEvents, topicLabel);
    const compactedTurns = (previous?.compactedTurns ?? 0) + split.turnCount;
    const createdAt = this.nowIso();
    const checkpoint: ContextCheckpoint = {
      coveredThroughSeq: split.splitSeq,
      summary,
      compactedTurns,
      mode,
      ...(topicLabel ? { topicLabel } : {}),
      createdAt,
    };
    await this.appendAndEmit(thread, 'context_checkpoint', {
      coveredThroughSeq: checkpoint.coveredThroughSeq,
      summary: checkpoint.summary,
      compactedTurns: checkpoint.compactedTurns,
      mode: checkpoint.mode,
      ...(checkpoint.topicLabel ? { topicLabel: checkpoint.topicLabel } : {}),
    });
    return { compacted: true, checkpoint };
  }

  private async generateCompactionSummary(
    previous: ContextCheckpoint | null,
    eventsToCompact: ThreadEvent[],
    topicLabel?: string,
  ): Promise<string> {
    const fallback = buildDeterministicCompactionSummary(previous?.summary ?? null, eventsToCompact, topicLabel);
    if (!this.compactionProvider) return fallback;
    try {
      const digestLines: string[] = [];
      if (previous?.summary) {
        digestLines.push('【此前已有前情摘要】\n' + previous.summary);
      }
      digestLines.push('【新增待整理对话片段】');
      for (const ev of eventsToCompact) {
        if (ev.type === 'user_message' || ev.type === 'steer') {
          const content = typeof ev.payload['content'] === 'string' ? ev.payload['content'].trim() : '';
          if (content) digestLines.push(`用户：${content.slice(0, 1000)}`);
        } else if (ev.type === 'tool_result') {
          const tool = typeof ev.payload['tool'] === 'string' ? ev.payload['tool'] : '';
          const summary = typeof ev.payload['summary'] === 'string' ? ev.payload['summary'] : '';
          if (tool || summary) digestLines.push(`工具(${tool})：${summary.slice(0, 400)}`);
        } else if (ev.type === 'agent_message') {
          const content = typeof ev.payload['content'] === 'string' ? ev.payload['content'].trim() : '';
          if (content) digestLines.push(`助手：${content.slice(0, 1200)}`);
        }
      }
      const promptBody = digestLines.join('\n').slice(0, 80_000);
      const res = await this.compactionProvider.chat({
        messages: [
          {
            role: 'system',
            content:
              '你是 B2B 外贸对话记忆整理员。请把对话压缩成不超过 1500 字的中文结构化前情摘要，严格按以下 4 个加粗标题分段，每段下方用「- 」短要点列举（切勿使用 1. 2. 3. 编号标题）：\n' +
              '**已确认结论与业务进展**\n**用户偏好与约束**\n**活跃对象与关键标识**\n**未完待办与下一步**\n' +
              '要求：忠实于原对话，完整保留关键客户名称、产品型号、价格/交期/认证口径与未完待办，绝不编造数字或事实。',
          },
          { role: 'user', content: promptBody },
        ],
        tools: [],
      });
      const text = typeof res.content === 'string' ? res.content.trim() : '';
      return text.length >= 24 ? text.slice(0, 4_000) : fallback;
    } catch {
      return fallback;
    }
  }

  private nowIso(): string {
    return this.now().toISOString();
  }
}

// ----------------------------------------------------------------------
// 消息重建（transcript → ChatMessage[]）
// ----------------------------------------------------------------------

/**
 * 从 append-only 事件流重建模型消息序列（水位感知）。
 *
 * 两条核心约束：
 * 1. OpenAI tool calling 配对：assistant 的 tool_calls 必须紧跟对应 tool 消息，
 *    之后才允许出现 user 消息——user_message/steer 先缓冲，只在回合边界写入；
 * 2. 因果保真：agent_message 携带 inputWatermark（该次模型调用所见事件最大 seq）。
 *    seq 超过水位的 user/steer 事件即便在事件流中位于该 agent_message 之前，
 *    也严格排在它之后——模型当时并没有见过它们。这保证了「模型调用进行中到达的
 *    插话」在重建后仍处于未应答的消息尾部，可被自动续跑机制识别。
 */
export function reconstructMessages(events: ThreadEvent[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  // 缓冲的 user/steer 消息（携带事件 seq 用于水位判断）
  const bufferedUsers: Array<{ seq: number; message: ChatMessage }> = [];
  const openCallIds = new Set<string>();
  // 已闭合 tool 消息在 messages 中的位置（toolCallId → index），用于重复回执的原位归一化
  const closedToolPositions = new Map<string, number>();

  const atBoundary = (): boolean => openCallIds.size === 0;

  /** 回合边界 flush：缓冲全部放出（仅在无未闭合工具调用时）。 */
  const flushAtBoundary = (): void => {
    if (!atBoundary()) return;
    while (bufferedUsers.length > 0) {
      const item = bufferedUsers.shift();
      if (item) messages.push(item.message);
    }
  };

  /** agent_message 前的因果 flush：只放出该次模型调用见过的（seq <= watermark）。 */
  const flushBeforeAgentMessage = (watermark: number): void => {
    while (bufferedUsers.length > 0) {
      const first = bufferedUsers[0];
      if (!first || first.seq > watermark) break;
      bufferedUsers.shift();
      messages.push(first.message);
    }
  };

  for (const event of events) {
    switch (event.type) {
      case 'user_message':
      case 'steer': {
        const content = event.payload['content'];
        if (typeof content === 'string' && content.length > 0) {
          const reference = event.payload['reference'];
          bufferedUsers.push({
            seq: event.seq,
            message: { role: 'user', content: typeof reference === 'string' ? content + '\n[本次页面引用] ' + reference : content },
          });
        }
        break;
      }
      case 'agent_message': {
        const watermarkRaw = event.payload['inputWatermark'];
        // 无水位（如 maxSteps 终止提示等非模型应答消息）视为无穷大：因果上它在一切之后
        const watermark = typeof watermarkRaw === 'number' ? watermarkRaw : Number.POSITIVE_INFINITY;
        flushBeforeAgentMessage(watermark);
        const content = event.payload['content'];
        const toolCallsRaw = event.payload['toolCalls'];
        const toolCalls: ToolCallRequest[] = Array.isArray(toolCallsRaw)
          ? toolCallsRaw
              .filter((c): c is { id: string; name: string; args: unknown } => typeof c === 'object' && c !== null)
              .map((c) => ({ id: String(c.id), name: String(c.name), args: c.args }))
          : [];
        const reasoningRaw = event.payload['reasoningContent'];
        messages.push({
          role: 'assistant',
          content: typeof content === 'string' ? content : null,
          // 思考模式链式推理逐字恢复——缺失（历史事件）则省略，wire 层自然不回传。
          ...(typeof reasoningRaw === 'string' && reasoningRaw.length > 0 ? { reasoningContent: reasoningRaw } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        });
        for (const call of toolCalls) {
          openCallIds.add(call.id);
        }
        break;
      }
      case 'tool_result': {
        const toolCallId = event.payload['toolCallId'];
        const content = event.payload['content'];
        if (typeof toolCallId === 'string' && typeof content === 'string') {
          if (openCallIds.has(toolCallId)) {
            openCallIds.delete(toolCallId);
            closedToolPositions.set(toolCallId, messages.length);
            messages.push({ role: 'tool', toolCallId, content });
          } else if (closedToolPositions.has(toolCallId)) {
            // 同一 tool_call 的重复回执（典型场景：取消运行先补写了取消收据，后台僵尸执行
            // 的真实结果随后又到）。位置保持首次写入处、内容以后到者为准——真实执行结果
            // 比合成收据更接近事实；同时保证每个 tool_call_id 只有一条 tool 消息，
            // 否则 DeepSeek/OpenAI 会以配对不合法拒掉整轮对话（HTTP 400）。
            const index = closedToolPositions.get(toolCallId);
            if (index !== undefined) messages[index] = { role: 'tool', toolCallId, content };
          }
          // 从未开启过的孤儿 tool_result（如压缩/截断误切工具链）：直接丢弃——
          // 留着必然违反配对约束，供应商会拒绝整个请求。
        }
        flushAtBoundary();
        break;
      }
      case 'system_announce': {
        // 后台主动汇报只在回合边界进入对话上下文，保证不破坏 OpenAI tool_call 配对；
        // 注意不要先 flush bufferedUsers，避免未应答的用户 steer 被后台汇报压在下方导致漏续跑。
        if (atBoundary()) {
          const title = typeof event.payload['title'] === 'string' ? event.payload['title'].trim() : '';
          const summary = typeof event.payload['summary'] === 'string' ? event.payload['summary'].trim() : '';
          if (title || summary) {
            messages.push({
              role: 'assistant',
              content: `[后台主动汇报] ${title}${title && summary ? '：' : ''}${summary}`,
            });
          }
        }
        break;
      }
      default:
        break;
    }
  }
  flushAtBoundary();
  return messages;
}

export function extractLatestCheckpoint(events: ThreadEvent[]): ContextCheckpoint | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.type !== 'context_checkpoint') continue;
    const covered = Number(ev.payload['coveredThroughSeq']);
    const summary = typeof ev.payload['summary'] === 'string' ? ev.payload['summary'].trim() : '';
    if (!Number.isFinite(covered) || covered <= 0 || !summary) continue;
    const compactedTurns = Number(ev.payload['compactedTurns'] ?? 0);
    const mode = ev.payload['mode'] === 'manual' ? 'manual' : 'auto';
    const topicLabel =
      typeof ev.payload['topicLabel'] === 'string' && ev.payload['topicLabel'].trim() ? ev.payload['topicLabel'].trim() : undefined;
    return {
      coveredThroughSeq: covered,
      summary,
      compactedTurns: Number.isFinite(compactedTurns) ? compactedTurns : 0,
      mode,
      ...(topicLabel ? { topicLabel } : {}),
      createdAt: ev.createdAt,
    };
  }
  return null;
}

/** 从最新 context_checkpoint 之后重建活跃模型消息，确保长对话既带记忆又不重复回灌旧历史。 */
export function reconstructMessagesWithCheckpoint(events: ThreadEvent[]): {
  checkpoint: ContextCheckpoint | null;
  messages: ChatMessage[];
} {
  const checkpoint = extractLatestCheckpoint(events);
  const activeEvents = checkpoint ? events.filter((event) => event.seq > checkpoint.coveredThroughSeq) : events;
  return { checkpoint, messages: reconstructMessages(activeEvents) };
}

/**
 * 历史工具输出瘦身：最近 keepRecentTurns 轮保持完整原文，更早回合的超大 tool JSON
 * 压缩为紧凑摘要，既保留严格 tool_call/tool 配对，又砍掉 50%+ 历史冗余 Token。
 */
export function slimOlderToolResults(messages: ChatMessage[], keepRecentTurns = 4, maxOldToolChars = 480): ChatMessage[] {
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'user') userIndices.push(i);
  }
  if (userIndices.length <= keepRecentTurns) return messages;
  const verbatimFromIndex = userIndices[userIndices.length - keepRecentTurns] ?? 0;

  return messages.map((msg, idx) => {
    if (idx >= verbatimFromIndex || msg.role !== 'tool' || typeof msg.content !== 'string' || msg.content.length <= maxOldToolChars) {
      return msg;
    }
    try {
      const parsed = JSON.parse(msg.content) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const compact: Record<string, unknown> = {
          ok: parsed['ok'] !== false,
          ...(typeof parsed['summary'] === 'string' ? { summary: parsed['summary'] } : {}),
          ...(typeof parsed['error'] === 'string' ? { error: parsed['error'] } : {}),
          compactedToolOutput: true,
          hint: '早期回合的详细工具数据已自动压缩；如需最新明细请重新调用工具查询',
        };
        return { ...msg, content: JSON.stringify(compact) };
      }
    } catch {
      // 非 JSON 工具输出走截断预览
    }
    return { ...msg, content: msg.content.slice(0, 360) + '…（早期工具详细输出已压缩）' };
  });
}

/** 计算安全的压缩切分点：只在所有 tool_call 都已闭合的回合边界切分。 */
function findCompactionSplit(
  events: ThreadEvent[],
  afterSeq: number,
  keepRecentTurns: number,
): { splitSeq: number; compactedEvents: ThreadEvent[]; turnCount: number } | null {
  const candidates = events.filter((e) => e.seq > afterSeq);
  if (candidates.length === 0) return null;

  const openCallIds = new Set<string>();
  const safeUserBoundaries: number[] = [];
  let totalUserEvents = 0;

  for (const ev of candidates) {
    if (ev.type === 'user_message' || ev.type === 'steer') {
      totalUserEvents += 1;
      if (openCallIds.size === 0) safeUserBoundaries.push(ev.seq);
    } else if (ev.type === 'agent_message') {
      const toolCallsRaw = ev.payload['toolCalls'];
      if (Array.isArray(toolCallsRaw)) {
        for (const call of toolCallsRaw) {
          if (call && typeof call === 'object' && typeof (call as { id?: unknown }).id === 'string') {
            openCallIds.add(String((call as { id: string }).id));
          }
        }
      }
    } else if (ev.type === 'tool_result') {
      const id = ev.payload['toolCallId'];
      if (typeof id === 'string') openCallIds.delete(id);
    }
  }

  if (keepRecentTurns <= 0) {
    if (totalUserEvents === 0 || openCallIds.size > 0) return null;
    const lastSeq = candidates[candidates.length - 1]!.seq;
    return { splitSeq: lastSeq, compactedEvents: candidates, turnCount: totalUserEvents };
  }

  // 自动压缩至少需要保留 keepRecentTurns 轮且前面至少压缩 2 轮，避免高频小碎块压缩
  if (safeUserBoundaries.length < keepRecentTurns + 2) return null;
  const keepStartSeq = safeUserBoundaries[safeUserBoundaries.length - keepRecentTurns]!;
  const compactedEvents = candidates.filter((e) => e.seq < keepStartSeq);
  const compactedUserTurns = compactedEvents.filter((e) => e.type === 'user_message' || e.type === 'steer').length;
  if (compactedEvents.length === 0 || compactedUserTurns === 0) return null;
  const splitSeq = compactedEvents[compactedEvents.length - 1]!.seq;
  return { splitSeq, compactedEvents, turnCount: compactedUserTurns };
}

/** 确定性兜底前情摘要生成器：无 LLM 或模型不可用时仍能可靠提炼对话关键脉络。 */
function buildDeterministicCompactionSummary(previousSummary: string | null, eventsToCompact: ThreadEvent[], topicLabel?: string): string {
  const userPoints: string[] = [];
  const toolPoints: string[] = [];
  const assistantPoints: string[] = [];

  for (const ev of eventsToCompact) {
    if (ev.type === 'user_message' || ev.type === 'steer') {
      const content = typeof ev.payload['content'] === 'string' ? ev.payload['content'].replace(/\s+/g, ' ').trim() : '';
      if (content) userPoints.push(content.slice(0, 90));
    } else if (ev.type === 'tool_result') {
      const summary = typeof ev.payload['summary'] === 'string' ? ev.payload['summary'].trim() : '';
      const ok = ev.payload['ok'] !== false;
      if (summary) toolPoints.push(`${ok ? '✓' : '✕'} ${summary.slice(0, 60)}`);
    } else if (ev.type === 'agent_message') {
      const content = typeof ev.payload['content'] === 'string' ? ev.payload['content'].replace(/\s+/g, ' ').trim() : '';
      if (content) assistantPoints.push(content.slice(0, 140));
    }
  }

  const sections: string[] = [];
  if (topicLabel) sections.push(`- 归档主题：${topicLabel}`);
  if (previousSummary) {
    sections.push('【承接更早前情】\n' + previousSummary.slice(0, 420));
  }
  if (userPoints.length > 0) {
    sections.push(
      '【用户核心指令与诉求】\n' +
        userPoints
          .slice(-6)
          .map((p) => `- ${p}`)
          .join('\n'),
    );
  }
  if (toolPoints.length > 0) {
    const dedupTools = [...new Set(toolPoints)].slice(-8);
    sections.push('【已执行关键动作】\n' + dedupTools.map((p) => `- ${p}`).join('\n'));
  }
  if (assistantPoints.length > 0) {
    sections.push(
      '【阶段结论】\n' +
        assistantPoints
          .slice(-3)
          .map((p) => `- ${p}`)
          .join('\n'),
    );
  }
  return sections.join('\n').slice(0, 1300) || '已完成前期对话整理，核心业务状态保留在企业工作区中。';
}

/**
 * transcript 压缩（契约 5.3 上下文装配）：超长时从头部截断。
 * 为保证 OpenAI 工具配对完整，只在 user 消息（回合起点）处切：
 * 每个回合都是自包含单元（user → assistant/工具交互 → 回合结束），
 * 在回合起点切断不会产生孤儿 tool 消息或悬空的 tool_calls。
 * 找不到安全切点（单个超大回合）时放弃截断，宁溢出不破坏配对。
 */
export function truncateAtTurnBoundary(messages: ChatMessage[], max: number): ChatMessage[] {
  if (messages.length <= max) return messages;
  const excess = messages.length - max;
  for (let i = excess; i < messages.length; i += 1) {
    const message = messages[i];
    if (message && message.role === 'user') {
      return messages.slice(i);
    }
  }
  return messages;
}

/** 末尾未闭合的工具回合：最后一个带 toolCalls 的 assistant 消息中尚未回灌的调用。 */
function findOpenTurn(messages: ChatMessage[]): { unanswered: ToolCallRequest[] } | null {
  const answeredIds = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) break;
    if (message.role === 'tool') {
      answeredIds.add(message.toolCallId);
      continue;
    }
    if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
      const unanswered = message.toolCalls.filter((call) => !answeredIds.has(call.id));
      return unanswered.length > 0 ? { unanswered } : null;
    }
    // user / 无工具调用的 assistant / system：说明不在未闭合回合中
    return null;
  }
  return null;
}

/** 从事件流索引 toolCallId → approvalId。 */
function approvalsIndex(events: ThreadEvent[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'approval_request') {
      const toolCallId = event.payload['toolCallId'];
      const approvalId = event.payload['approvalId'];
      if (typeof toolCallId === 'string' && typeof approvalId === 'string') {
        map.set(toolCallId, approvalId);
      }
    }
  }
  return map;
}

// ----------------------------------------------------------------------
// 事件 → SSE 协议翻译（契约 5.2）
// ----------------------------------------------------------------------

export function translateEvent(event: ThreadEvent): AgentEvent | null {
  const p = event.payload;
  switch (event.type) {
    case 'user_message':
    case 'steer': {
      const { messageId, content } = p;
      if (typeof messageId !== 'string' || typeof content !== 'string') return null;
      return { type: 'message.accepted', messageId, content, steer: event.type === 'steer' };
    }
    case 'agent_message': {
      const content = p['content'];
      const messageId = p['messageId'];
      // 纯工具调用回合（无文本）不推送空气泡；回放由事件流保证完整。
      if (typeof content !== 'string' || content.length === 0 || typeof messageId !== 'string') return null;
      return { type: 'message.complete', messageId, content };
    }
    case 'tool_call':
      return {
        type: 'tool.start',
        toolCallId: String(p['toolCallId'] ?? ''),
        tool: String(p['tool'] ?? ''),
        argsSummary: String(p['argsSummary'] ?? ''),
      };
    case 'tool_result':
      return {
        type: 'tool.end',
        toolCallId: String(p['toolCallId'] ?? ''),
        tool: String(p['tool'] ?? ''),
        ok: p['ok'] === true,
        summary: String(p['summary'] ?? ''),
      };
    case 'ui_block':
      return {
        type: 'ui.block',
        block: p['block'] as UiBlock,
        ...(p['replaceBlockId'] !== undefined ? { replaceBlockId: p['replaceBlockId'] as string } : {}),
      };
    case 'approval_request':
      return {
        type: 'approval.request',
        approvalId: String(p['approvalId'] ?? ''),
        tool: String(p['tool'] ?? ''),
        description: String(p['description'] ?? ''),
        args: p['args'],
        riskLevel: p['riskLevel'] === 'external' ? 'external' : 'write',
      };
    case 'approval_resolution': {
      const decision = p['decision'];
      return {
        type: 'approval.resolved',
        approvalId: String(p['approvalId'] ?? ''),
        decision: decision === 'rejected' ? 'rejected' : decision === 'edited' ? 'edited' : 'approved',
      };
    }
    case 'run_status': {
      const status = p['status'];
      const valid = ['running', 'waiting_approval', 'waiting_input', 'waiting_tool', 'completed', 'failed', 'cancelled'];
      if (typeof status !== 'string' || !valid.includes(status)) return null;
      return { type: 'run.status', runId: String(p['runId'] ?? ''), status: status as AgentRun['status'] };
    }
    case 'context_checkpoint': {
      const coveredThroughSeq = Number(p['coveredThroughSeq']);
      const summary = typeof p['summary'] === 'string' ? p['summary'] : '';
      if (!Number.isFinite(coveredThroughSeq) || !summary) return null;
      const compactedTurns = Number(p['compactedTurns'] ?? 0);
      const mode = p['mode'] === 'manual' ? 'manual' : 'auto';
      const topicLabel = typeof p['topicLabel'] === 'string' && p['topicLabel'].trim() ? p['topicLabel'].trim() : undefined;
      return {
        type: 'context.compacted',
        coveredThroughSeq,
        summary,
        compactedTurns: Number.isFinite(compactedTurns) ? compactedTurns : 0,
        mode,
        ...(topicLabel ? { topicLabel } : {}),
      };
    }
    case 'system_announce': {
      const announceId = typeof p['announceId'] === 'string' ? p['announceId'] : event.id;
      const title = typeof p['title'] === 'string' ? p['title'] : '';
      const summary = typeof p['summary'] === 'string' ? p['summary'] : '';
      if (!title && !summary) return null;
      const rawCat = typeof p['category'] === 'string' ? p['category'] : 'workflow';
      const validCats = ['rfq', 'approval_batch', 'circuit_breaker', 'workflow', 'memory', 'digest'] as const;
      const category = (validCats as readonly string[]).includes(rawCat) ? (rawCat as SystemAnnounceCategory) : 'workflow';
      const actionPrompt = typeof p['actionPrompt'] === 'string' && p['actionPrompt'].trim() ? p['actionPrompt'].trim() : undefined;
      const link = typeof p['link'] === 'string' && p['link'].trim() ? p['link'].trim() : undefined;
      return {
        type: 'system.announce',
        announceId,
        category,
        title,
        summary,
        ...(actionPrompt ? { actionPrompt } : {}),
        ...(link ? { link } : {}),
      };
    }
    case 'error':
      return {
        type: 'error',
        code: String(p['code'] ?? 'UNKNOWN_ERROR'),
        message: String(p['message'] ?? '未知错误'),
        ...(p['details'] !== undefined ? { details: p['details'] } : {}),
      };
    default:
      return null;
  }
}

// ----------------------------------------------------------------------
// 小工具函数
// ----------------------------------------------------------------------

function coerceJsonToolArgs(raw: unknown): unknown {
  let value = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const repaired = parseToolArgsJson(trimmed);
      if (typeof repaired === 'string') {
        return raw;
      }
      value = repaired;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const key of ['blocks', 'goods', 'items', 'payload']) {
      const field = out[key];
      if (typeof field === 'string') {
        const t = field.trim();
        if (t.startsWith('{') || t.startsWith('[')) {
          out[key] = parseToolArgsJson(t);
        }
      }
    }
    if (Array.isArray(out['blocks'])) {
      out['blocks'] = (out['blocks'] as unknown[]).map((item) => {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = { ...(item as Record<string, unknown>) };
          if (typeof rec['props'] === 'string' && rec['props'].trim().startsWith('{')) {
            rec['props'] = parseToolArgsJson(rec['props'].trim());
          }
          return rec;
        }
        return item;
      });
    }
    return out;
  }
  return value;
}

/**
 * OpenAI chat completions 要求工具参数根 schema 必为 type: "object"。
 * zod 交叉类型（.and()）经 toJSONSchema 产出 allOf 且无根 type，导致上游整单 400。
 * 归一化：根对象类 schema 缺 type 时补齐；allOf 两支均为对象时合并 properties/required。
 */
function normalizeToolParameters(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...schema };
  const branches = Array.isArray(out['allOf']) ? (out['allOf'] as Array<Record<string, unknown>>) : null;
  if (branches && branches.every((b) => b && typeof b === 'object' && (b['type'] === 'object' || b['properties']))) {
    const mergedProps: Record<string, unknown> = {};
    const mergedRequired = new Set<string>();
    for (const branch of branches) {
      Object.assign(mergedProps, (branch['properties'] as Record<string, unknown>) ?? {});
      for (const key of (branch['required'] as string[]) ?? []) mergedRequired.add(key);
    }
    delete out['allOf'];
    out['type'] = 'object';
    out['properties'] = { ...((out['properties'] as Record<string, unknown>) ?? {}), ...mergedProps };
    const base = new Set((out['required'] as string[]) ?? []);
    for (const key of mergedRequired) base.add(key);
    if (base.size) out['required'] = [...base];
  }
  // 根 oneOf/anyOf（zod 交叉含联合时分配律展开的产物）：OpenAI 只接受根 type object。
  // 归并为单对象 schema——变体属性求并集、required 求交集。变体级约束由服务端 zod 在执行前严格校验。
  const variants = (Array.isArray(out['oneOf']) ? out['oneOf'] : Array.isArray(out['anyOf']) ? out['anyOf'] : null) as Array<
    Record<string, unknown>
  > | null;
  if (variants && variants.every((v) => v && typeof v === 'object' && (v['type'] === 'object' || v['properties']))) {
    const unionProps: Record<string, unknown> = {};
    let commonRequired: Set<string> | null = null;
    for (const variant of variants) {
      Object.assign(unionProps, (variant['properties'] as Record<string, unknown>) ?? {});
      const req = new Set<string>((variant['required'] as string[]) ?? []);
      const prev: Set<string> | null = commonRequired;
      commonRequired = prev === null ? req : new Set<string>([...prev].filter((k: string) => req.has(k)));
    }
    delete out['oneOf'];
    delete out['anyOf'];
    out['type'] = 'object';
    out['properties'] = unionProps;
    if (commonRequired && commonRequired.size) out['required'] = [...commonRequired];
    else delete out['required'];
  }
  if (!out['type'] && (out['properties'] || out['allOf'] || out['anyOf'])) {
    out['type'] = 'object';
  }
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 工具参数上屏摘要：内部 UUID 一律隐藏，业务参数按键值对节制呈现（最多 3 项）。 */
function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '参数已就绪';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (value === null || value === undefined || value === '') continue;
    if (typeof value === 'string' && UUID_RE.test(value)) continue;
    if (Array.isArray(value) && value.every((v) => typeof v === 'string' && UUID_RE.test(v))) continue;
    if (typeof value === 'string') {
      parts.push(`${key}：${value.length > 36 ? `${value.slice(0, 36)}…` : value}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}：${value}`);
    } else if (Array.isArray(value)) {
      const scalars = value.filter((v) => typeof v === 'string' || typeof v === 'number').slice(0, 4);
      parts.push(`${key}：${scalars.length ? scalars.join('、') : `${value.length} 项`}`);
    }
    if (parts.length >= 3) break;
  }
  return parts.length ? parts.join('；') : '参数已就绪';
}

function formatZodIssues(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string {
  const first = issues[0];
  if (!first) return '未知校验错误';
  const path = first.path.length > 0 ? first.path.map(String).join('.') : '(根)';
  return `字段 ${path} ${first.message}`;
}

function mergeApprovalArgs(original: unknown, edits: Record<string, unknown> | undefined): unknown {
  if (edits === undefined) return original;
  if (isPlainObject(original)) {
    return { ...original, ...edits };
  }
  return edits;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function approvalDescription(toolName: string, tool: { riskLevel: string; description: string }): string {
  const riskText = tool.riskLevel === 'external' ? '对外执行（产生外部副作用）' : '执行写操作';
  return `即将${riskText}：${toolName}——${tool.description}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
