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
  const generationRef = useRef(0);
  const sseRef = useRef<SseConnection | null>(null);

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
        const detail = await apiRequest<ThreadDetail | ThreadEvent[]>(`/threads/${encodeURIComponent(threadId)}/events`);
        if (cancelled || generationRef.current !== generation) return;
        let next = applyHistoryEvents(parseThreadEvents(detail));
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
        const detail = await apiRequest<ThreadDetail | ThreadEvent[]>(`/threads/${encodeURIComponent(threadId)}/events`);
        if (cancelled || generationRef.current !== generation) return;
        const events = parseThreadEvents(detail);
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

  return { stream, phase, notice, sendMessage, cancelRun, dispatchAction, markApprovalDecided };
}
