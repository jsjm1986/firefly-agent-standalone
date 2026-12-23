/**
 * HarnessStore —— harness 的存储抽象（存储无关）。
 *
 * MemoryHarnessStore 为内存实现（测试/demo 用）；Postgres 实现在 apps/server 侧落地。
 * 所有方法均为异步，实现方需保证：
 * - appendEvent 的 seq 分配在线程内原子单调递增；
 * - updateApproval 的 pending → resolved 迁移具备比较并设置语义（防重复审批）。
 */
import type { AgentRun, Approval, Thread, ThreadEvent } from './types.js';

export interface HarnessStore {
  createThread(thread: Thread): Promise<Thread>;
  getThread(threadId: string): Promise<Thread | null>;
  bindThreadCompany(threadId: string, companyId: string): Promise<boolean>;
  updateThread(
    threadId: string,
    patch: Partial<Pick<Thread, 'title' | 'status' | 'kind' | 'pageKey' | 'category' | 'updatedAt'>>,
  ): Promise<void>;
  /** 线程列表（GET /api/v1/threads 用），可按租户过滤，按 updatedAt 倒序。 */
  listThreads(filter?: { tenantId?: string }): Promise<Thread[]>;

  /** 追加事件，store 分配 seq 后返回完整事件。 */
  appendEvent(event: Omit<ThreadEvent, 'seq'>): Promise<ThreadEvent>;
  /** 按 seq 升序返回线程全部事件。 */
  /**
   * 线程事件读取。events 为 append-only 且 seq 单调递增（分配有锁串行化）——
   * sinceSeq 水位语义：仅返回 seq > sinceSeq 的增量事件。调用方持有水位缓存即可
   * 把每步成本从 O(全部事件) 降到 O(新增事件)（安全终审实证：agent 循环每模型步
   * 全量重读，活跃企业数月后单回合 3-20 秒事件循环阻塞的死亡螺旋）。
   */
  listEvents(threadId: string, opts?: { sinceSeq?: number; beforeSeq?: number; limit?: number }): Promise<ThreadEvent[]>;

  createRun(run: AgentRun): Promise<void>;
  getRun(runId: string): Promise<AgentRun | null>;
  updateRun(runId: string, patch: Partial<Omit<AgentRun, 'id' | 'threadId'>>, expectedStatus?: AgentRun['status']): Promise<boolean>;
  /** 返回线程当前活动 run（running / waiting_approval / waiting_input），无则 null。 */
  getActiveRun(threadId: string): Promise<AgentRun | null>;
  /** 按状态集合查询 run（崩溃恢复用）。 */
  findRunsByStatus(statuses: AgentRun['status'][]): Promise<AgentRun[]>;

  createApproval(approval: Approval): Promise<void>;
  getApproval(approvalId: string): Promise<Approval | null>;
  updateApproval(approvalId: string, patch: Partial<Omit<Approval, 'id' | 'threadId' | 'runId'>>): Promise<void>;
  /** 列出等待中的审批（恢复/审计用），可按线程过滤。 */
  findPendingApprovals(threadId?: string): Promise<Approval[]>;
}

/** 内存实现：单进程测试/demo 用。JS 单线程 + 同步检查写入，天然满足原子性要求。 */
export class MemoryHarnessStore implements HarnessStore {
  private readonly threads = new Map<string, Thread>();
  private readonly events = new Map<string, ThreadEvent[]>();
  private readonly seqCounters = new Map<string, number>();
  private readonly runs = new Map<string, AgentRun>();
  private readonly approvals = new Map<string, Approval>();

  async createThread(thread: Thread): Promise<Thread> {
    this.threads.set(thread.id, { ...thread });
    return { ...thread };
  }

  async getThread(threadId: string): Promise<Thread | null> {
    const thread = this.threads.get(threadId);
    return thread ? { ...thread } : null;
  }

  async bindThreadCompany(threadId: string, companyId: string): Promise<boolean> {
    const thread = this.threads.get(threadId);
    if (!thread || (thread.companyId && thread.companyId !== companyId)) return false;
    this.threads.set(threadId, { ...thread, companyId, updatedAt: new Date().toISOString() });
    return true;
  }

  async updateThread(
    threadId: string,
    patch: Partial<Pick<Thread, 'title' | 'status' | 'kind' | 'pageKey' | 'category' | 'updatedAt'>>,
  ): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    this.threads.set(threadId, { ...thread, ...patch });
  }

  async listThreads(filter?: { tenantId?: string }): Promise<Thread[]> {
    const all: Thread[] = [];
    for (const thread of this.threads.values()) {
      if (filter?.tenantId !== undefined && thread.tenantId !== filter.tenantId) continue;
      const evs = this.events.get(thread.id) ?? [];
      let messageCount = 0;
      let lastUserMessage: string | undefined;
      let compactedCount = 0;
      for (const ev of evs) {
        if (ev.type === 'user_message' || ev.type === 'steer') {
          messageCount += 1;
          const content = typeof ev.payload['content'] === 'string' ? ev.payload['content'].trim() : '';
          if (content) lastUserMessage = content.slice(0, 80);
        } else if (ev.type === 'context_checkpoint') {
          compactedCount += 1;
        }
      }
      all.push({
        ...thread,
        messageCount,
        ...(lastUserMessage ? { lastUserMessage } : {}),
        ...(compactedCount > 0 ? { compactedCount } : {}),
      });
    }
    all.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return all;
  }

  async appendEvent(event: Omit<ThreadEvent, 'seq'>): Promise<ThreadEvent> {
    if (event.type === 'ui_block') {
      const prior = this.events.get(event.threadId)?.find((row) => row.type === event.type && row.id === event.id);
      if (prior) return { ...prior, payload: { ...prior.payload } };
    }
    const next = (this.seqCounters.get(event.threadId) ?? 0) + 1;
    this.seqCounters.set(event.threadId, next);
    const full: ThreadEvent = { ...event, seq: next, payload: { ...event.payload } };
    const list = this.events.get(event.threadId) ?? [];
    list.push(full);
    this.events.set(event.threadId, list);
    return { ...full };
  }

  async listEvents(threadId: string, opts?: { sinceSeq?: number; beforeSeq?: number; limit?: number }): Promise<ThreadEvent[]> {
    const all = this.events.get(threadId) ?? [];
    let rows = opts?.sinceSeq != null ? all.filter((event) => event.seq > opts.sinceSeq!) : all;
    if (opts?.beforeSeq != null) rows = rows.filter((event) => event.seq < opts.beforeSeq!);
    // limit 取窗口内最新 N 条（游标回翻语义）——切片保持 seq 升序。
    if (opts?.limit != null && rows.length > opts.limit) rows = rows.slice(rows.length - opts.limit);
    return rows.map((event) => ({ ...event, payload: { ...event.payload } }));
  }

  async createRun(run: AgentRun): Promise<void> {
    this.runs.set(run.id, { ...run });
  }

  async getRun(runId: string): Promise<AgentRun | null> {
    const run = this.runs.get(runId);
    return run ? { ...run } : null;
  }

  async updateRun(runId: string, patch: Partial<Omit<AgentRun, 'id' | 'threadId'>>, expectedStatus?: AgentRun['status']): Promise<boolean> {
    const run = this.runs.get(runId);
    if (!run || (expectedStatus && run.status !== expectedStatus)) return false;
    this.runs.set(runId, { ...run, ...patch });
    return true;
  }

  async getActiveRun(threadId: string): Promise<AgentRun | null> {
    for (const run of this.runs.values()) {
      if (
        run.threadId === threadId &&
        (run.status === 'running' || run.status === 'waiting_approval' || run.status === 'waiting_input' || run.status === 'waiting_tool')
      ) {
        return { ...run };
      }
    }
    return null;
  }

  async findRunsByStatus(statuses: AgentRun['status'][]): Promise<AgentRun[]> {
    const matched: AgentRun[] = [];
    for (const run of this.runs.values()) {
      if (statuses.includes(run.status)) matched.push({ ...run });
    }
    return matched;
  }

  async createApproval(approval: Approval): Promise<void> {
    this.approvals.set(approval.id, { ...approval });
  }

  async getApproval(approvalId: string): Promise<Approval | null> {
    const approval = this.approvals.get(approvalId);
    return approval ? { ...approval } : null;
  }

  async updateApproval(approvalId: string, patch: Partial<Omit<Approval, 'id' | 'threadId' | 'runId'>>): Promise<void> {
    const approval = this.approvals.get(approvalId);
    if (!approval) return;
    this.approvals.set(approvalId, { ...approval, ...patch });
  }

  async findPendingApprovals(threadId?: string): Promise<Approval[]> {
    const pending: Approval[] = [];
    for (const approval of this.approvals.values()) {
      if (approval.status !== 'pending') continue;
      if (threadId !== undefined && approval.threadId !== threadId) continue;
      pending.push({ ...approval });
    }
    return pending;
  }
}
