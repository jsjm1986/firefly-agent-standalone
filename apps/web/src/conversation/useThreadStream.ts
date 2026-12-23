/**
 * useThreadStream —— 线程数据与实时事件的总装配。
 *
 * 职责：
 * - 切线程时加载历史（GET /threads/:id/events，响应 { events } 含事件回放）并建立 SSE 连接
 *   （GET /threads/:id/stream，服务端 text/event-stream 唯一形态）；
 * - 所有事件经 stream-reducer 折叠为渲染项；
 * - 发消息 / 插话 / 取消 / ui-actions / 审批决策回执；
 * - 竞态防护：切换线程后旧连接与迟到响应不得污染新线程状态。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PageReference } from '@firefly/shared';
import { apiRequest } from '../api/client';
import { connectSse, type SseConnection } from '../api/sse';
import type { Thread, ThreadDetail, ThreadEvent } from '../contracts/types';
import { asArray, asString, isRecord, pick } from '../utils/parse';
import { applyAgentEvent, appendLocalUserMessage, applyHistoryEvents, initialStreamState, type StreamState } from './stream-reducer';

export type StreamPhase = 'idle' | 'loading' | 'ready' | 'error';

/** GET /threads 响应防御性解析：接受数组或 { threads: [...] }。 */
export function parseThreadList(payload: unknown): Thread[] {
  const list = Array.isArray(payload) ? payload : asArray(pick(payload, 'threads'));
  const threads: Thread[] = [];
  for (const raw of list) {
    const parsed = parseThread(raw);
    if (parsed) threads.push(parsed);
  }
  threads.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return threads;
}

/** 单线程对象防御性解析（POST /threads 响应可能是 thread 本体或 { thread }）。 */
export function parseThread(payload: unknown): Thread | null {
  const candidate = isRecord(payload) && isRecord(payload.thread) ? payload.thread : payload;
  if (!isRecord(candidate) || typeof candidate.id !== 'string') return null;
  const kind = candidate.kind === 'main' || candidate.kind === 'page_assist' || candidate.kind === 'topic' ? candidate.kind : undefined;
  const category =
    candidate.category === 'profile' ||
    candidate.category === 'market' ||
    candidate.category === 'customer' ||
    candidate.category === 'autopilot' ||
    candidate.category === 'general'
      ? candidate.category
      : undefined;
  return {
    id: candidate.id,
    title: asString(candidate.title, '未命名对话'),
    ...(typeof candidate.companyId === 'string' ? { companyId: candidate.companyId } : {}),
    status: candidate.status === 'archived' ? 'archived' : 'active',
    ...(kind ? { kind } : {}),
    ...(typeof candidate.pageKey === 'string' && candidate.pageKey ? { pageKey: candidate.pageKey } : {}),
    ...(category ? { category } : {}),
    ...(typeof candidate.messageCount === 'number' && Number.isFinite(candidate.messageCount)
      ? { messageCount: candidate.messageCount }
      : {}),
    ...(typeof candidate.lastUserMessage === 'string' && candidate.lastUserMessage.trim()
      ? { lastUserMessage: candidate.lastUserMessage.trim() }
      : {}),
    ...(typeof candidate.compactedCount === 'number' && Number.isFinite(candidate.compactedCount) && candidate.compactedCount > 0
      ? { compactedCount: candidate.compactedCount }
      : {}),
    createdAt: asString(candidate.createdAt),
    updatedAt: asString(candidate.updatedAt),
  };
}

/** 初始/续页窗口大小：150 事件约覆盖十数轮重工具对话——渲染折叠闸（最近 14 轮）为第一体验层，分页为其下的传输收口。 */
export const THREAD_EVENTS_PAGE_SIZE = 150;

type EventsPage = { events: ThreadEvent[]; hasMore: boolean; oldestSeq: number | null };

/** GET /threads/:id/events 响应防御性解析：events 可能是 { events, hasMore, oldestSeq } 或直接数组（兼容全量回放形态）。 */
function parseEventsPage(payload: unknown): EventsPage {
  const events = parseThreadEvents(payload);
  const record = isRecord(payload) ? payload : {};
  const hasMore = record.hasMore === true;
  const oldestSeq = typeof record.oldestSeq === 'number' ? record.oldestSeq : (events[0]?.seq ?? null);
  return { events, hasMore, oldestSeq };
}

/** 按 seq 去重并入缓冲并保持升序——同一事件可能被相邻两页/最新窗重复覆盖。 */
function mergeEventsIntoBuffer(bufferRef: { current: ThreadEvent[] }, page: EventsPage): void {
  if (!page.events.length) return;
  const seen = new Set(bufferRef.current.map((event) => event.seq));
  const merged = [...bufferRef.current];
  for (const event of page.events) {
    if (!seen.has(event.seq)) {
      seen.add(event.seq);
      merged.push(event);
    }
  }
  merged.sort((a, b) => a.seq - b.seq);
  bufferRef.current = merged;
}

/** GET /threads/:id 响应防御性解析：events 可能是 { events: [...] } 或直接数组。 */
function parseThreadEvents(payload: unknown): ThreadEvent[] {
  const list = Array.isArray(payload) ? payload : asArray(pick(payload, 'events'));
  const events: ThreadEvent[] = [];
  for (const raw of list) {
    if (!isRecord(raw) || typeof raw.type !== 'string') continue;
    events.push({
      id: asString(raw.id),
      threadId: asString(raw.threadId),
      seq: typeof raw.seq === 'number' ? raw.seq : 0,
      type: raw.type as ThreadEvent['type'],
      payload: isRecord(raw.payload) ? raw.payload : {},
      createdAt: asString(raw.createdAt),
    });
  }
  return events;
}

export function useThreadStream(threadId: string | null, reloadNonce = 0) {
  const [stream, setStream] = useState<StreamState>(initialStreamState);
  const [phase, setPhase] = useState<StreamPhase>('idle');
  const [notice, setNotice] = useState<string>('');
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const generationRef = useRef(0);
  const sseRef = useRef<SseConnection | null>(null);
  // 事件缓冲：已落库事件的并集（seq 升序去重）——loadEarlier/resync 的全量重归并事实源；
  // SSE 增量事件不在其中（会以 ThreadEvent 形态存于服务端，续取时自然并入）。
  const eventsRef = useRef<ThreadEvent[]>([]);
  const oldestSeqRef = useRef<number | null>(null);
  const hasMoreRef = useRef(false);
  const loadingEarlierRef = useRef(false);

  useEffect(() => {
    if (!threadId) {
      setStream(initialStreamState());
      setPhase('idle');
      return;
    }
    const generation = ++generationRef.current;
    setPhase('loading');
    setNotice('');
    setStream(initialStreamState());
    eventsRef.current = [];
    oldestSeqRef.current = null;
    hasMoreRef.current = false;
    setHasMoreHistory(false);
    loadingEarlierRef.current = false;
    setLoadingEarlier(false);

    let sse: SseConnection | null = null;
    let cancelled = false;
    // 断线再同步：SSE 中断期间的事件会漏，重连成功后用历史回放补齐；
    // 再同步进行中的实时事件先排队，回放完成后按序补放（upsert 幂等兜底）。
    let interruptedOnce = false;
    let resyncing = false;
    const queuedEvents: unknown[] = [];

    const resync = async () => {
      if (resyncing || cancelled || generationRef.current !== generation) return;
      resyncing = true;
      try {
        const detail = await apiRequest<ThreadDetail | ThreadEvent[]>(
          `/threads/${encodeURIComponent(threadId)}/events?limit=${THREAD_EVENTS_PAGE_SIZE}`,
        );
        if (cancelled || generationRef.current !== generation) return;
        mergeEventsIntoBuffer(eventsRef, parseEventsPage(detail));
        let next = applyHistoryEvents(eventsRef.current);
        for (const payload of queuedEvents.splice(0)) {
          if (isRecord(payload) && typeof payload.type === 'string') {
            next = applyAgentEvent(next, payload as never);
          }
        }
        setStream(next);
      } catch {
        // 再同步失败不致命：保持现状，后续事件仍会流入。
      } finally {
        resyncing = false;
      }
    };

    const openEvents = (initialLastEventId: number) => {
      if (cancelled) return;
      sse = connectSse(
        `/v1/threads/${encodeURIComponent(threadId)}/stream`,
        {
          onEvent: (payload) => {
            if (generationRef.current !== generation) return;
            if (!isRecord(payload) || typeof payload.type !== 'string') return;
            if (resyncing) {
              queuedEvents.push(payload);
              return;
            }
            setStream((previous) => applyAgentEvent(previous, payload as never));
          },
          onOpen: () => {
            if (generationRef.current !== generation) return;
            setNotice('');
            if (interruptedOnce) void resync();
          },
          onInterrupted: () => {
            if (generationRef.current !== generation) return;
            interruptedOnce = true;
            setNotice('实时连接中断，正在重连…');
          },
          onClose: (reason) => {
            if (generationRef.current !== generation) return;
            setNotice(reason);
          },
        },
        { initialLastEventId },
      );
      sseRef.current = sse;
    };

    void (async () => {
      try {
        const detail = await apiRequest<ThreadDetail | ThreadEvent[]>(
          `/threads/${encodeURIComponent(threadId)}/events?limit=${THREAD_EVENTS_PAGE_SIZE}`,
        );
        if (cancelled || generationRef.current !== generation) return;
        const page = parseEventsPage(detail);
        eventsRef.current = [];
        mergeEventsIntoBuffer(eventsRef, page);
        oldestSeqRef.current = page.oldestSeq;
        hasMoreRef.current = page.hasMore;
        setHasMoreHistory(page.hasMore);
        const events = eventsRef.current;
        const maxSeq = events.reduce((max, ev) => (ev.seq > max ? ev.seq : max), 0);
        setStream(applyHistoryEvents(events));
        setPhase('ready');
        openEvents(maxSeq);
      } catch (cause) {
        if (cancelled || generationRef.current !== generation) return;
        setPhase('error');
        setNotice(cause instanceof Error ? cause.message : '对话加载失败，请稍后重试');
      }
    })();

    return () => {
      cancelled = true;
      sse?.close();
      if (sseRef.current === sse) sseRef.current = null;
    };
    // reloadNonce 变化（手动重试）触发完整重载与 SSE 重建。
  }, [threadId, reloadNonce]);

  /** 加载更早历史窗口：续页与最新窗并发取回，并入缓冲全量重归并——
   *  SSE 期间落库的事件由最新窗自然覆盖，进行中到达的增量经 upsert 幂等叠加，收敛正确。 */
  const loadEarlier = useCallback(async (): Promise<void> => {
    if (!threadId || loadingEarlierRef.current) return;
    const before = oldestSeqRef.current;
    if (before == null || !hasMoreRef.current) return;
    const generation = generationRef.current;
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    try {
      const [older, latest] = await Promise.all([
        apiRequest<unknown>(`/threads/${encodeURIComponent(threadId)}/events?limit=${THREAD_EVENTS_PAGE_SIZE}&beforeSeq=${before}`),
        apiRequest<unknown>(`/threads/${encodeURIComponent(threadId)}/events?limit=${THREAD_EVENTS_PAGE_SIZE}`),
      ]);
      if (generationRef.current !== generation) return;
      const olderPage = parseEventsPage(older);
      mergeEventsIntoBuffer(eventsRef, olderPage);
      mergeEventsIntoBuffer(eventsRef, parseEventsPage(latest));
      oldestSeqRef.current = olderPage.oldestSeq;
      hasMoreRef.current = olderPage.hasMore;
      setHasMoreHistory(olderPage.hasMore);
      setStream((previous) => {
        const reduced = applyHistoryEvents(eventsRef.current);
        // 保留实时运行状态——重归并可能丢失 SSE 期间到达但尚未落库入窗的瞬时状态。
        return { ...reduced, runStatus: previous.runStatus, activeRunId: previous.activeRunId };
      });
    } catch {
      // 失败保持现状：按钮可重试，不影响已加载内容。
    } finally {
      loadingEarlierRef.current = false;
      setLoadingEarlier(false);
    }
  }, [threadId]);

  /** 发送用户消息或插话。返回是否成功送达。 */
  const sendMessage = useCallback(
    async (content: string, steer: boolean, page?: PageReference): Promise<boolean> => {
      if (!threadId) return false;
      const generation = generationRef.current;
      // 只响应当前可见、尚未处理的一项审批。正常聊天或含条件的回复不会触发执行。
      const pending =
        stream.runStatus === 'waiting_approval'
          ? [...stream.items].reverse().find((item) => item.kind === 'approval' && !item.decision)
          : undefined;
      const trimmed = content.trim();
      const isApproveShorthand = /^(?:确认执行|批准执行|同意执行|确认|批准|同意|好的|行|可以|继续执行|执行吧|没问题)[。！!~]?$/.test(
        trimmed,
      );
      const isRejectShorthand = /^(?:拒绝执行|拒绝|取消执行|不执行|算了|跳过|不用了|先不执行)[。！!~]?$/.test(trimmed);
      if (pending?.kind === 'approval' && (isApproveShorthand || isRejectShorthand)) {
        const decision = isRejectShorthand ? 'rejected' : 'approved';
        if (pending.riskLevel === 'external' && decision === 'approved')
          throw new Error('涉及外发，请核对收件人和正文后，在对应审批卡确认');
        await apiRequest('/approvals/' + encodeURIComponent(pending.approvalId) + '/decision', {
          method: 'POST',
          body: decision === 'rejected' ? { decision, reason: trimmed } : { decision },
        });
        setStream((previous) => ({
          ...previous,
          items: previous.items.map((item) =>
            item.kind === 'approval' && item.approvalId === pending.approvalId ? { ...item, decision } : item,
          ),
        }));
        return generationRef.current === generation;
      }
      const result = await apiRequest<{ messageId: string; steered: boolean }>(
        '/threads/' + encodeURIComponent(threadId) + '/' + (steer && !page ? 'steer' : 'messages'),
        {
          method: 'POST',
          body: { content, page },
        },
      );
      if (generationRef.current !== generation) return false;
      if (result.messageId) setStream((previous) => appendLocalUserMessage(previous, result.messageId, content.trim(), result.steered));
      return true;
    },
    [threadId, stream.items, stream.runStatus],
  );

  const cancelRun = useCallback(async (): Promise<boolean> => {
    if (!threadId) return false;
    try {
      await apiRequest(`/threads/${encodeURIComponent(threadId)}/cancel`, { method: 'POST', body: {} });
      return true;
    } catch {
      return false;
    }
  }, [threadId]);

  /** ui-actions 分发（契约 5.2）。 */
  const dispatchAction = useCallback(
    async (action: { blockId: string; threadId: string; action: string; payload?: Record<string, unknown> }): Promise<boolean> => {
      try {
        await apiRequest('/ui-actions', { method: 'POST', body: action });
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  /** 审批决策后的乐观归并（SSE 的 approval.resolved 会再确认一次，归并幂等）。 */
  const markApprovalDecided = useCallback((approvalId: string, decision: 'approved' | 'rejected') => {
    setStream((previous) => ({
      ...previous,
      items: previous.items.map((item) => (item.kind === 'approval' && item.approvalId === approvalId ? { ...item, decision } : item)),
    }));
  }, []);

  return {
    stream,
    phase,
    notice,
    sendMessage,
    cancelRun,
    dispatchAction,
    markApprovalDecided,
    hasMoreHistory,
    loadingEarlier,
    loadEarlier,
  };
}
