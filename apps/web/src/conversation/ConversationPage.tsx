import { Pulse, LoopGaps, Monitor } from '../workbench/Brain';
import { useBench } from '../workbench/state';
/**
 * 对话主界面（/）：萤火 AI 的系统主界面。
 *
 * 布局：左侧线程栏（深色轨）+ 中央对话流 + 右侧上下文抽屉。
 * 冷启动：GET /threads 恢复最近活跃线程，无则 POST /threads 创建；
 * Agent 的问候与今日摘要由服务端在首线程自动产出（契约第 9 节）。
 */
import {
  ClearOutlined,
  FullscreenExitOutlined,
  FullscreenOutlined,
  LayoutOutlined,
  MenuOutlined,
  RollbackOutlined,
} from '@ant-design/icons';
import { App } from 'antd';
import { useWorkspace, conversationUrl } from '../WorkspaceScope';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { BusinessGuide } from '@firefly/shared';
import { AUTONOMY_LEVEL_ZH, resolveAutonomyLevel } from '@firefly/shared';
import {
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useState,
} from 'react';
import { apiRequest, ApiError } from '../api/client';
import { loadSessionUser } from '../auth/session';
import { RUN_STATUS_ZH } from '../utils/zh';
import { Composer, type ComposerControls, type ComposerSuggestion } from './Composer';
import { CompanyOnboardingCard, COMPANY_CREATED_EVENT } from './CompanyCreateForm';
import { ContextPanel, useBrief } from './ContextPanel';
import { MessageStream, type WelcomeDossierProps } from './MessageStream';
import { ThreadRail } from './ThreadRail';
import { AutopilotBar } from './AutopilotBar';
import { parseThread, parseThreadList, useThreadStream } from './useThreadStream';
import type { Thread } from '../contracts/types';
import { BusinessGuideCard, useBusinessGuide } from './business-guide';
import { BUSINESS_GUIDE_CHANGED, PROFILE_FACTS_CHANGED } from '../utils/business-guide-events';

/** 宽屏判定（纯函数）：上下文抽屉宽屏默认开、窄屏默认关。 */

const CONTEXT_MIN_WIDTH = 240;
const CONTEXT_MAX_WIDTH = 480;
const CONTEXT_DEFAULT_WIDTH = 288;

function clampContextWidth(width: number): number {
  return Math.min(CONTEXT_MAX_WIDTH, Math.max(CONTEXT_MIN_WIDTH, Math.round(width)));
}

function initialContextWidth(): number {
  try {
    const saved = Number(localStorage.getItem('firefly-context-width'));
    return saved >= CONTEXT_MIN_WIDTH && saved <= CONTEXT_MAX_WIDTH ? saved : CONTEXT_DEFAULT_WIDTH;
  } catch {
    return CONTEXT_DEFAULT_WIDTH;
  }
}

/**
 * 冷启动去重：React StrictMode 开发模式下 effect 会双跑，
 * 用模块级 inflight promise 保证「恢复或创建线程」只执行一次。
 * 结果不缓存（每次进页面重新拉取），仅去重进行中的那次。
 */
const bootInflight = new Map<string, Promise<{ threads: Thread[]; activeId: string | null }>>();

function bootWorkspace(canWrite: boolean, companyId?: string, threadId?: string): Promise<{ threads: Thread[]; activeId: string | null }> {
  const key = [canWrite, companyId, threadId].join(':');
  const pending = bootInflight.get(key);
  if (pending) return pending;
  const next = (async () => {
    const list = parseThreadList(await apiRequest('/threads'));
    const scopedActive = list.filter((thread) => thread.status !== 'archived' && (!companyId || thread.companyId === companyId));
    const explicit = threadId ? list.find((thread) => thread.id === threadId && (!companyId || thread.companyId === companyId)) : undefined;
    if (explicit) return { threads: list, activeId: explicit.id };

    // Dot / Grok Bot 单一主对话：冷启动优先进入当前企业唯一的 main 主对话，永不落入页面协助或随机空壳。
    const mainActive =
      scopedActive.find((thread) => thread.kind === 'main') ??
      scopedActive.find((thread) => thread.kind !== 'page_assist' && !thread.title.endsWith('· 页面协助'));
    if (mainActive) return { threads: list, activeId: mainActive.id };
    if (!canWrite) return { threads: list, activeId: scopedActive[0]?.id ?? null };
    const created = parseThread(
      await apiRequest('/threads', {
        method: 'POST',
        body: { ...(companyId ? { companyId } : {}), kind: 'main', reuse: true },
      }),
    );
    if (!created) throw new Error('创建对话失败，请刷新重试');
    const merged = list.some((t) => t.id === created.id) ? list.map((t) => (t.id === created.id ? created : t)) : [created, ...list];
    return { threads: merged, activeId: created.id };
  })().finally(() => bootInflight.delete(key));
  bootInflight.set(key, next);
  return next;
}

function guideCollapseKey(threadId: string, title: string): string {
  return `firefly-guide-collapsed:${threadId}:${title}`;
}

export function ConversationPage({ onLogout }: { onLogout: () => void }) {
  const { message, modal } = App.useApp();
  const [params] = useSearchParams();
  const { role, companies } = useWorkspace();
  const canWrite = !['VIEWER', 'REVIEWER'].includes(role);
  const navigate = useNavigate();
  const location = useLocation();
  const guideCompanyId = params.get('company') ?? undefined;
  const guideThreadId = params.get('thread') ?? undefined;
  const composerControls = useRef<ComposerControls>(null);
  const [boot, setBoot] = useState<'loading' | 'ready' | 'error'>('loading');
  const [bootError, setBootError] = useState('');
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  // 画像澄清待答追踪（profile-clarification 卡经 window 事件上报）——
  // 答错框被当新任务的 UX 陷阱治理：主输入框上方前置告示，不偷控制权。
  const [clarificationWaiters, setClarificationWaiters] = useState<ReadonlyMap<string, { threadId: string; question: string }>>(new Map());
  useEffect(() => {
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId: string; runId: string; waiting: boolean; question: string }>).detail;
      if (!detail?.runId) return;
      setClarificationWaiters((prev) => {
        const next = new Map(prev);
        if (detail.waiting) next.set(detail.runId, { threadId: detail.threadId, question: detail.question });
        else next.delete(detail.runId);
        return next;
      });
    };
    window.addEventListener('profile-clarification-state', onState);
    return () => window.removeEventListener('profile-clarification-state', onState);
  }, []);

  const [creatingThread, setCreatingThread] = useState(false);
  const [compactingThread, setCompactingThread] = useState(false);
  const [cleaningEmpty, setCleaningEmpty] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Escape 逐层剥离：最大化态优先退出，其次才是抽屉/侧栏
      if (maximized) {
        setMaximized(false);
        return;
      }
      setRailOpen(false);
      setContextOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [maximized]);
  const [railWidth, setRailWidth] = useState(() => {
    if (localStorage.getItem('ff-rail-collapsed') === '1') return 58;
    const saved = Number(localStorage.getItem('firefly-rail-width'));
    return saved >= 200 && saved <= 400 ? saved : 248;
  });
  // 折叠桥：ThreadRail 的折叠态通过事件同步到壳层宽度（拖拽调宽的极值形态）。
  useEffect(() => {
    const onCollapse = (event: Event) => {
      const collapsed = (event as CustomEvent<{ collapsed: boolean }>).detail?.collapsed;
      setRailWidth((width) => {
        if (collapsed) {
          if (width > 100) sessionStorage.setItem('ff-rail-restore', String(width));
          return 58;
        }
        const restore = Number(sessionStorage.getItem('ff-rail-restore'));
        return restore >= 200 && restore <= 400 ? restore : 248;
      });
    };
    window.addEventListener('ff-rail-collapse', onCollapse);
    return () => window.removeEventListener('ff-rail-collapse', onCollapse);
  }, []);
  const clampRailForViewport = useCallback((desired: number, ctxW: number, ctxOpen: boolean) => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const inFlowCtx = ctxOpen && vw > 1100 ? ctxW : 0;
    const maxAllowed = Math.max(200, Math.min(400, vw - inFlowCtx - 560));
    return Math.min(maxAllowed, Math.max(200, desired));
  }, []);
  const clampContextForViewport = useCallback((desired: number, rW: number) => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const inFlowRail = vw > 768 ? rW : 0;
    const maxAllowed = vw > 1100 ? Math.max(CONTEXT_MIN_WIDTH, Math.min(CONTEXT_MAX_WIDTH, vw - inFlowRail - 560)) : CONTEXT_MAX_WIDTH;
    return Math.min(maxAllowed, Math.max(CONTEXT_MIN_WIDTH, clampContextWidth(desired)));
  }, []);

  const railDrag = useRef<{ startX: number; startWidth: number; cleanup?: () => void } | null>(null);
  const contextDrag = useRef<{ startX: number; startWidth: number; width: number; cleanup?: () => void } | null>(null);
  const [contextWidth, setContextWidth] = useState(initialContextWidth);

  const railWidthRef = useRef(railWidth);
  const contextWidthRef = useRef(contextWidth);
  const contextOpenRef = useRef(contextOpen);
  railWidthRef.current = railWidth;
  contextWidthRef.current = contextWidth;
  contextOpenRef.current = contextOpen;

  const persistContextWidth = (width: number) => {
    try {
      localStorage.setItem('firefly-context-width', String(width));
    } catch {
      /* 隐私模式下静默 */
    }
  };

  useEffect(() => {
    return () => {
      railDrag.current?.cleanup?.();
      contextDrag.current?.cleanup?.();
    };
  }, []);

  const beginRailResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (railWidthRef.current <= 100) return;
    event.preventDefault();
    railDrag.current?.cleanup?.();
    const startX = event.clientX;
    const startWidth = railWidthRef.current;
    document.body.classList.add('rail-resizing');
    const onMove = (e: PointerEvent | MouseEvent) => {
      const next = clampRailForViewport(startWidth + e.clientX - startX, contextWidthRef.current, contextOpenRef.current);
      setRailWidth(next);
    };
    const cleanup = () => {
      document.body.classList.remove('rail-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    const onUp = () => {
      cleanup();
      try {
        localStorage.setItem('firefly-rail-width', String(railWidthRef.current));
      } catch {
        /* 隐私模式下静默 */
      }
      railDrag.current = null;
    };
    railDrag.current = { startX, startWidth, cleanup };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const resizeRailByKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (railWidth <= 100) return;
    const step = event.shiftKey ? 48 : 16;
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = clampRailForViewport(railWidth + step, contextWidth, contextOpen);
    if (event.key === 'ArrowLeft') next = clampRailForViewport(railWidth - step, contextWidth, contextOpen);
    if (event.key === 'Home') next = 200;
    if (event.key === 'End') next = clampRailForViewport(400, contextWidth, contextOpen);
    if (next === null) return;
    event.preventDefault();
    setRailWidth(next);
    try {
      localStorage.setItem('firefly-rail-width', String(next));
    } catch {
      /* 隐私模式下静默 */
    }
  };

  /* ---------- 右侧上下文宽度：与左轨同一套「拖拽极值 + 持久化」机制 ---------- */
  useEffect(() => {
    const syncViewportClamp = () => {
      if (window.innerWidth <= 1100) return;
      setContextWidth((cw) => clampContextForViewport(cw, railWidthRef.current));
      setRailWidth((rw) => (rw <= 100 ? rw : clampRailForViewport(rw, contextWidthRef.current, contextOpenRef.current)));
    };
    syncViewportClamp();
    window.addEventListener('resize', syncViewportClamp);
    return () => window.removeEventListener('resize', syncViewportClamp);
  }, [clampContextForViewport, clampRailForViewport]);

  const beginContextResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    contextDrag.current?.cleanup?.();
    const startX = event.clientX;
    const startWidth = contextWidthRef.current;
    document.body.classList.add('context-resizing');
    const onMove = (e: PointerEvent | MouseEvent) => {
      // 面板在右侧：鼠标向左拖是增宽，向右拖是收窄。
      const next = clampContextForViewport(startWidth + startX - e.clientX, railWidthRef.current);
      if (contextDrag.current) contextDrag.current.width = next;
      setContextWidth(next);
    };
    const cleanup = () => {
      document.body.classList.remove('context-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    const onUp = () => {
      cleanup();
      if (contextDrag.current) persistContextWidth(contextDrag.current.width);
      contextDrag.current = null;
    };
    contextDrag.current = { startX, startWidth, width: startWidth, cleanup };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  const resizeContextByKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16;
    let next: number | null = null;
    if (event.key === 'ArrowLeft') next = clampContextForViewport(contextWidth + step, railWidth);
    if (event.key === 'ArrowRight') next = clampContextForViewport(contextWidth - step, railWidth);
    if (event.key === 'Home') next = CONTEXT_MIN_WIDTH;
    if (event.key === 'End') next = clampContextForViewport(CONTEXT_MAX_WIDTH, railWidth);
    if (next === null) return;
    event.preventDefault();
    setContextWidth(next);
    persistContextWidth(next);
  };

  const [contextRefresh, setContextRefresh] = useState(0);
  const [reloadNonce, setReloadNonce] = useState(0);

  const {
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
  } = useThreadStream(activeThreadId, reloadNonce);

  const activeThread = threads.find((thread) => thread.id === activeThreadId) ?? null;

  const archived = activeThread?.status === 'archived';
  const selectedCompany = activeThread?.companyId ?? guideCompanyId ?? (companies.length === 1 ? companies[0]?.id : undefined);
  const companyName = companies.find((c) => c.id === selectedCompany)?.name;
  const briefResult = useBrief(selectedCompany, contextRefresh);
  const brief = briefResult?.data;
  const { dashboard, updateDashboard: setAutopilot, refresh, go, takeResearch } = useBench();
  const autopilot = dashboard?.companyId === selectedCompany ? (dashboard ?? null) : null;
  useEffect(() => {
    if (contextRefresh > 0) refresh();
  }, [contextRefresh, refresh]);
  const [sentFrom, setSentFrom] = useState('');
  const prefill = sentFrom !== location.key && typeof location.state?.prefill === 'string' ? location.state.prefill : '';
  const filled = useRef('');
  useEffect(() => {
    if (
      !prefill ||
      archived ||
      phase !== 'ready' ||
      !activeThread ||
      (guideCompanyId && activeThread.companyId !== guideCompanyId) ||
      filled.current === location.key ||
      !canWrite ||
      !composerControls.current
    )
      return;
    filled.current = location.key;
    // Only a live workbench click can start a research turn. Reloading or
    // returning via browser history cannot replay it or decide an approval.
    const token = location.state?.researchKey;
    if (token && guideCompanyId && activeThread.companyId === guideCompanyId && takeResearch?.(token, guideCompanyId, prefill)) {
      if (!['waiting_input', 'waiting_approval', 'waiting_tool', 'running'].includes(stream.runStatus ?? '')) {
        setSentFrom(location.key);
        navigate(location.pathname + location.search, { replace: true, state: null });
        const composer = composerControls.current;
        void sendMessage(prefill, false)
          .then((ok) => {
            if (!ok) message.warning('请先核对任务记录，确认请求是否已提交。');
          })
          .catch(() => {
            if (composer === composerControls.current) composer.prefill(prefill);
            message.warning('任务提交未确认，请检查会话记录后重试。');
          });
        return;
      }
      message.info('当前会话有未完成任务，已保留你的请求，请处理后再提交。');
    }
    composerControls.current.prefill(prefill);
  }, [
    prefill,
    archived,
    phase,
    activeThread,
    guideCompanyId,
    location,
    canWrite,
    takeResearch,
    navigate,
    sendMessage,
    message,
    stream.runStatus,
  ]);

  /* ---------- 冷启动：恢复或创建线程 ---------- */
  useEffect(() => {
    let cancelled = false;
    bootWorkspace(canWrite, guideCompanyId, guideThreadId)
      .then((result) => {
        if (cancelled) return;
        setThreads(result.threads);
        setActiveThreadId(result.activeId);
        setBoot('ready');
      })
      .catch((cause) => {
        if (cancelled) return;
        setBootError(cause instanceof Error ? cause.message : '工作区加载失败，请刷新重试');
        setBoot('error');
      });
    return () => {
      cancelled = true;
    };
  }, [canWrite, guideCompanyId, guideThreadId]);

  /* ---------- 线程操作（单一主对话 + 整理前情 + 清理空壳） ---------- */
  const openMainThread = useCallback(
    async (targetCompanyId?: string) => {
      if (creatingThread) return;
      const cid = targetCompanyId ?? selectedCompany;
      const existingMain = threads.find((t) => t.status !== 'archived' && t.kind === 'main' && (!cid || t.companyId === cid));
      if (existingMain) {
        setActiveThreadId(existingMain.id);
        navigate(conversationUrl(existingMain.companyId ?? cid, existingMain.id));
        setRailOpen(false);
        return;
      }
      if (!canWrite) return;
      setCreatingThread(true);
      try {
        const ensured = parseThread(
          await apiRequest('/threads', {
            method: 'POST',
            body: { ...(cid ? { companyId: cid } : {}), kind: 'main', reuse: true },
          }),
        );
        if (!ensured) throw new Error('打开主对话失败');
        setThreads((previous) =>
          previous.some((t) => t.id === ensured.id) ? previous.map((t) => (t.id === ensured.id ? ensured : t)) : [ensured, ...previous],
        );
        setActiveThreadId(ensured.id);
        navigate(conversationUrl(ensured.companyId ?? cid, ensured.id));
        setRailOpen(false);
      } catch (cause) {
        message.error(cause instanceof Error ? cause.message : '打开主对话失败，请稍后重试');
      } finally {
        setCreatingThread(false);
      }
    },
    [canWrite, creatingThread, message, navigate, selectedCompany, threads],
  );

  const compactConversation = useCallback(async () => {
    if (!activeThreadId || compactingThread) return;
    setCompactingThread(true);
    try {
      const res = await apiRequest<{ compacted: boolean; message?: string }>(`/threads/${encodeURIComponent(activeThreadId)}/compact`, {
        method: 'POST',
        body: {},
      });
      if (res.compacted) {
        message.success(res.message || '已整理前情记忆，可直接开启新话题');
        void apiRequest('/threads')
          .then((payload) => setThreads(parseThreadList(payload)))
          .catch(() => undefined);
      } else {
        message.info(res.message || '当前暂无需要整理的对话内容');
      }
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '整理前情失败，请稍后重试');
    } finally {
      setCompactingThread(false);
    }
  }, [activeThreadId, compactingThread, message]);

  const cleanupEmptyThreads = useCallback(async () => {
    if (cleaningEmpty || !canWrite) return;
    setCleaningEmpty(true);
    try {
      const res = await apiRequest<{ archivedCount: number; message?: string }>('/threads/cleanup-empty', {
        method: 'POST',
        body: selectedCompany ? { companyId: selectedCompany } : {},
      });
      const refreshed = parseThreadList(await apiRequest('/threads'));
      setThreads(refreshed);
      message.success(res.message || `已清理 ${res.archivedCount} 条空会话`);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '清理失败，请稍后重试');
    } finally {
      setCleaningEmpty(false);
    }
  }, [canWrite, cleaningEmpty, message, selectedCompany]);

  const archiveThread = useCallback(
    async (threadId: string) => {
      try {
        // 归档端点契约未列明，按 REST 语义先行实现，联调对齐。
        await apiRequest(`/threads/${encodeURIComponent(threadId)}/archive`, { method: 'POST', body: {} });
        setThreads((previous) => {
          const next = previous.map((thread) => (thread.id === threadId ? { ...thread, status: 'archived' as const } : thread));
          if (threadId === activeThreadId) {
            const fallback = next.find((thread) => thread.status !== 'archived' && thread.companyId === selectedCompany);
            setActiveThreadId(fallback ? fallback.id : null);
          }
          return next;
        });
        message.success('对话已归档');
      } catch (cause) {
        message.error(cause instanceof Error ? cause.message : '归档失败，请稍后重试');
      }
    },
    [activeThreadId, message, selectedCompany],
  );

  const handleCancel = useCallback(() => {
    void cancelRun().then((ok) => {
      if (!ok) message.warning('取消请求未送达，可能执行已结束');
    });
  }, [cancelRun, message]);

  // run 结束后刷新上下文快照与线程列表（客户数/待办/线程标题可能已变化）。
  const runActive =
    stream.runStatus === 'running' ||
    stream.runStatus === 'waiting_approval' ||
    stream.runStatus === 'waiting_input' ||
    stream.runStatus === 'waiting_tool';
  useEffect(() => {
    if (stream.runStatus !== 'completed' && stream.runStatus !== 'failed') return;
    setContextRefresh((value) => value + 1);
    void apiRequest('/threads')
      .then((payload) => setThreads(parseThreadList(payload)))
      .catch(() => undefined);
  }, [stream.runStatus]);

  useEffect(() => {
    const refresh = () => {
      setContextRefresh((value) => value + 1);
      void apiRequest('/threads')
        .then((payload) => setThreads(parseThreadList(payload)))
        .catch(() => undefined);
    };
    window.addEventListener(COMPANY_CREATED_EVENT, refresh);
    window.addEventListener(BUSINESS_GUIDE_CHANGED, refresh);
    return () => {
      window.removeEventListener(COMPANY_CREATED_EVENT, refresh);
      window.removeEventListener(BUSINESS_GUIDE_CHANGED, refresh);
    };
  }, []);

  const recentItems = [...stream.items].reverse();
  const recentBlock = recentItems.find((item) => item.kind === 'ui');
  const runs = new Map<string, { status: string; blockId: string }>();
  for (const item of recentItems) {
    if (item.kind === 'workflow' && !runs.has(item.runId)) {
      runs.set(item.runId, { status: item.status, blockId: 'workflow-' + item.runId });
    }
    if (item.kind === 'ui' && item.block.component === 'WorkflowProgress') {
      const runId = item.block.props['runId'];
      const status = item.block.props['status'];
      if (typeof runId === 'string' && typeof status === 'string' && !runs.has(runId)) runs.set(runId, { status, blockId: item.block.id });
    }
  }
  const activeRun = [...runs.values()].find((run) => ['queued', 'running', 'sleeping', 'waiting'].includes(run.status));
  const workflowKey = [...runs].map(([id, run]) => `${id}:${run.status}`).join(',');
  const guideResult = useBusinessGuide({
    threadId: activeThreadId ?? undefined,
    enabled: phase === 'ready' && Boolean(activeThreadId),
    refreshKey: `${contextRefresh}:${recentBlock?.key ?? ''}:${workflowKey}`,
    customerId: activeThread?.companyId === guideCompanyId ? (params.get('customer') ?? undefined) : undefined,
    intent: activeThread?.companyId === guideCompanyId ? (params.get('task') ?? undefined) : undefined,
  });
  const pending =
    stream.runStatus === 'waiting_approval' ? recentItems.find((item) => item.kind === 'approval' && !item.decision) : undefined;
  const guide: BusinessGuide | undefined =
    pending?.kind === 'approval'
      ? {
          title: '有一项需要你确认',
          detail: '先核对这一步的内容和范围，确认后助手才继续。',
          action: { kind: 'focus', blockId: pending.approvalId, label: '查看待确认操作' },
        }
      : activeRun
        ? {
            title: '正在处理这项任务',
            detail: '可以查看当前进度。完成后，助手会提示哪里需要你核对或选择。',
            action: { kind: 'focus', blockId: activeRun.blockId, label: '查看任务进度' },
          }
        : prefill && guideCompanyId === activeThread?.companyId
          ? { title: '继续刚才选定的任务', detail: '已将任务带入输入框。请核对企业和要求，编辑后发送。' }
          : guideResult?.guide;

  const hasItems = stream.items.length > 0;
  const guideUrgent = Boolean(pending?.kind === 'approval' || guide?.choices?.length);
  const guideKey = guide && activeThreadId ? guideCollapseKey(activeThreadId, guide.title) : null;
  const [guideCollapsed, setGuideCollapsed] = useState(() => hasItems && !guideUrgent);
  useEffect(() => {
    if (!guideKey) return;
    try {
      const saved = localStorage.getItem(guideKey);
      if (saved === '1') setGuideCollapsed(true);
      else if (saved === '0') setGuideCollapsed(false);
      else setGuideCollapsed(hasItems && !guideUrgent);
    } catch {
      setGuideCollapsed(hasItems && !guideUrgent);
    }
  }, [guideKey, hasItems, guideUrgent]);
  const setGuideCollapsedPersistent = useCallback(
    (collapsed: boolean) => {
      setGuideCollapsed(collapsed);
      if (!guideKey) return;
      try {
        localStorage.setItem(guideKey, collapsed ? '1' : '0');
      } catch {}
    },
    [guideKey],
  );

  /* ---------- 输入区 ---------- */
  const handleSend = useCallback(
    async (content: string, steer: boolean) => {
      try {
        if (/^确认入库[。！!]?$/.test(content.trim())) {
          const action = guide?.action;
          if (action?.kind !== 'focus' || action.intakeRevision === undefined || !guide?.companyId || !activeThreadId)
            throw new Error('请打开对应的资料任务，先核对文件和企业归属。');
          await apiRequest('/threads/' + activeThreadId + '/materials/' + action.blockId + '/confirm', {
            method: 'POST',
            body: { revision: action.intakeRevision, target: { type: 'existing', companyId: guide.companyId } },
          });
          window.dispatchEvent(new Event(PROFILE_FACTS_CHANGED));
          setContextRefresh((v) => v + 1);
          message.success('已确认归属，正在整理企业画像');
          return true;
        }
        const wasWaitingApproval = stream.runStatus === 'waiting_approval' && pending?.kind === 'approval';
        const isApprovalShortcut =
          /^(?:确认执行|批准执行|同意执行|确认|批准|同意|好的|行|可以|继续执行|执行吧|没问题|拒绝执行|拒绝|取消执行|不执行|算了|跳过|不用了|先不执行)[。！!~]?$/.test(
            content.trim(),
          );
        const ok = await sendMessage(content, steer);
        if (ok && wasWaitingApproval && !isApprovalShortcut) {
          message.info('已收到补充；请点击输入框上方「批准执行」或「跳过并继续」以推进这一步');
        }
        if (ok && prefill) {
          setSentFrom(location.key);
          navigate(location.pathname + location.search, { replace: true, state: null });
        }
        return ok;
      } catch (cause) {
        message.error(cause instanceof Error ? cause.message : '发送失败，输入内容已保留');
        return false;
      }
    },
    [sendMessage, message, navigate, location, prefill, guide, activeThreadId],
  );

  const sendGuidedAction = useCallback(
    async (action: Parameters<typeof dispatchAction>[0]) => {
      try {
        const claimReview = ['approve-claim', 'reject-claim', 'set-public-search-term'].includes(action.action);
        await apiRequest('/ui-actions', { method: 'POST', body: { ...action, inlineReview: claimReview } });
        if (claimReview) window.dispatchEvent(new Event(PROFILE_FACTS_CHANGED));
        setContextRefresh((value) => value + 1);
        return true;
      } catch (error) {
        message.error(error instanceof Error ? error.message : '操作没有完成，请稍后重试');
        return false;
      }
    },
    [message],
  );

  // 对话流内卡片动作统一收口：失败必须明确告知用户（绝不静默），成功后自动刷新侧栏进度本与托管条。
  const handleStreamAction = useCallback(
    async (action: Parameters<typeof dispatchAction>[0]) => {
      try {
        const res = await apiRequest<{ ok?: boolean; message?: string }>('/ui-actions', { method: 'POST', body: action });
        if (['approve-claim', 'reject-claim', 'set-public-search-term'].includes(action.action)) {
          window.dispatchEvent(new Event(PROFILE_FACTS_CHANGED));
        }
        setContextRefresh((value) => value + 1);
        if (['agent-form-submit', 'agent-choice', 'agent-table-submit'].includes(action.action) && res?.message) {
          message.success(res.message);
        }
        return true;
      } catch (error) {
        // 依据失效错误动作化：死锁复盘教训——「请重新拟稿」的纯文字指引把用户丢进
        // 三轮隐藏关卡（找框/反问/确认闸），直动按钮一键吩咐助手重拟才是出路。
        if (error instanceof ApiError && error.code === 'DRAFT_EVIDENCE_CHANGED') {
          const customerName = typeof action.payload?.['customerName'] === 'string' ? (action.payload['customerName'] as string) : '';
          modal.confirm({
            title: '草稿引用的依据已失效',
            content: (
              <div>
                <div>{error.message}</div>
                <div style={{ marginTop: 8, color: 'rgba(0,0,0,0.55)' }}>
                  {customerName
                    ? `可让助手基于当前已核准的企业事实，为「${customerName}」重新拟稿。`
                    : '可让助手基于当前已核准的企业事实重新拟稿。'}
                </div>
              </div>
            ),
            okText: '重新拟稿',
            cancelText: '稍后处理',
            onOk: () => {
              const instruction = customerName
                ? `「${customerName}」的草稿引用依据已失效，请基于当前已核准的企业事实重新拟稿`
                : '刚才复核的草稿引用依据已失效，请基于当前已核准的企业事实重新拟稿';
              void handleSend(instruction, false);
            },
          });
        } else {
          message.error(error instanceof Error ? error.message : '操作未能完成，请稍后重试');
        }
        return false;
      }
    },
    [message, modal, handleSend],
  );

  // 后台工作流完成、主动汇报到达或本轮对话完成时自动刷新右侧进度本与顶部托管栏
  const prevStreamRefreshKeyRef = useRef('');
  useEffect(() => {
    const completedWf = stream.items.filter((it) => it.kind === 'workflow' && it.status === 'completed').length;
    const announces = stream.items.filter((it) => it.kind === 'announce').length;
    const key = `${activeThreadId ?? ''}:${stream.runStatus ?? ''}:${completedWf}:${announces}`;
    if (prevStreamRefreshKeyRef.current && prevStreamRefreshKeyRef.current !== key) {
      if (stream.runStatus === 'completed' || completedWf > 0 || announces > 0) {
        setContextRefresh((v) => v + 1);
      }
    }
    prevStreamRefreshKeyRef.current = key;
  }, [activeThreadId, stream.items, stream.runStatus]);

  const handlePrompt = useCallback(
    (text: string, autoSend = false) => {
      if (!canWrite || archived || !activeThreadId) return;
      if (autoSend && !runActive) {
        void handleSend(text, false);
      } else {
        composerControls.current?.prefill(text);
      }
    },
    [canWrite, archived, activeThreadId, runActive, handleSend],
  );

  const profileReady = Boolean(brief?.products.some((p) => p.ready));
  const confirmedProductCount = brief?.products.filter((p) => p.confirmed).length ?? 0;
  // 产品已确认但无一就绪：缺的不是资料而是用途出处。此时再引导「先上传资料」是误导——
  // 正确动作是补应用场景对话（企业级用途事实一句话即可覆盖全部产品）。
  const productsAwaitingUse = !profileReady && confirmedProductCount > 0;
  const gapClosingPrompt =
    guide?.action?.kind === 'draft' && guide.action.text
      ? guide.action.text
      : '请检查本方企业画像缺少什么产品或用途信息，每次只问我一个最重要的问题。';
  const selectedMarketCount = Math.max(
    brief?.markets.filter((m) => m.selected).length ?? 0,
    brief?.marketPortfolio?.activeCount ?? 0,
    brief?.marketPortfolio?.rolloutMode === 'GLOBAL_AUTO' ? 1 : 0,
  );
  const hasOnlyStaleMarkets =
    Boolean(brief?.markets.length) && selectedMarketCount === 0 && Boolean(brief?.markets.every((m) => Boolean(m.reason)));
  const pendingApprovalCount = autopilot?.pendingApprovals.length ?? 0;
  const autopilotEnabled = Boolean(autopilot?.policy.enabled);
  const hasPriceCatalog = (autopilot?.priceCatalogCount ?? 0) > 0;
  const hasAssessment = Boolean(brief?.assessment);

  const stageSuggestions: ComposerSuggestion[] = (() => {
    if (!selectedCompany || !profileReady) {
      return [
        ...(productsAwaitingUse ? [{ label: '补齐产品用途', prompt: gapClosingPrompt }] : []),
        ...(brief?.pendingCount ? [{ label: '一键确认企业资料', prompt: '帮我一键确认企业资料' }] : []),
        { label: '查看企业资料进度', prompt: '下一步怎么走' },
        ...(productsAwaitingUse
          ? []
          : [{ label: '读取企业官网', prompt: '请读取我们的官网，整理产品和应用场景。官网地址是 ', prefill: true }]),
        { label: '导入已有客户', prompt: '请先预览我的已有客户名单：\n', prefill: true },
      ];
    }
    if (pendingApprovalCount > 0) {
      return [
        { label: `查看待拍板邮件（${pendingApprovalCount}）`, prompt: '查看今日托管进展和待拍板邮件' },
        { label: '一键放行常规开发信', prompt: '帮我一键放行今天的常规开发信' },
        { label: '立即巡检来信和跟进', prompt: '立即执行一轮外贸托管巡检' },
        hasPriceCatalog
          ? { label: '查看基础出厂价目表', prompt: '查看基础出厂价目表' }
          : { label: '录入产品出厂底价', prompt: '帮我录入底价：产品名称 出厂价 12 美元，起订量 500 件，毛利 20%', prefill: true },
      ];
    }
    if (selectedMarketCount === 0) {
      return [
        hasOnlyStaleMarkets
          ? { label: '刷新市场报告并选国家', prompt: '企业资料已确认，请按最新企业画像更新市场研究报告，帮我重新推荐出口国家' }
          : { label: '帮我选最适合卖的国家', prompt: '请研究我们的产品最适合开发哪些国家，给我推荐候选市场' },
        !hasAssessment
          ? { label: '评估企业外贸能力', prompt: '帮我做一次企业外贸能力评估' }
          : { label: '查看外贸能力评估', prompt: '查看我们最新的企业外贸能力评估报告' },
        autopilotEnabled
          ? { label: '查看今日托管进展', prompt: '查看今日托管进展和待拍板邮件' }
          : { label: '开启自动托管', prompt: '帮我开启自动托管，采用 L1 草稿待审' },
        hasPriceCatalog
          ? { label: '查看基础出厂价目表', prompt: '查看基础出厂价目表' }
          : { label: '录入产品出厂底价', prompt: '帮我录入底价：产品名称 出厂价 12 美元，起订量 500 件，毛利 20%', prefill: true },
      ];
    }
    if (!autopilotEnabled) {
      return [
        { label: '在已选市场找买家', prompt: '请在已选定市场帮我找买家候选，优先复用已有结果' },
        { label: '开启自动托管', prompt: '帮我开启自动托管，采用 L1 草稿待审' },
        hasPriceCatalog
          ? { label: '查看基础出厂价目表', prompt: '查看基础出厂价目表' }
          : { label: '录入产品出厂底价', prompt: '帮我录入底价：产品名称 出厂价 12 美元，起订量 500 件，毛利 20%', prefill: true },
        !hasAssessment
          ? { label: '评估企业外贸能力', prompt: '帮我做一次企业外贸能力评估' }
          : { label: '查看已有客户进展', prompt: '查看今天的待办和客户跟进进展' },
      ];
    }
    return [
      { label: '查看今日托管进展', prompt: '查看今日托管进展和待拍板邮件' },
      { label: '立即巡检来信和跟进', prompt: '立即执行一轮外贸托管巡检' },
      { label: '在已选市场继续找买家', prompt: '请在已选定市场继续帮我找更多买家候选' },
      !hasAssessment
        ? { label: '评估企业外贸能力', prompt: '帮我做一次企业外贸能力评估' }
        : hasPriceCatalog
          ? { label: '查看基础出厂价目表', prompt: '查看基础出厂价目表' }
          : { label: '录入产品出厂底价', prompt: '帮我录入底价：产品名称 出厂价 12 美元，起订量 500 件，毛利 20%', prefill: true },
    ];
  })();

  // 空线程时，仅当需要选企业（choices）或内联复核/聚焦任务（review/focus）时才展示顶部导读卡；
  // 普通 upload / draft 建议由单屏一体化的开卷工作台（welcomeDossier）统一承接，杜绝双层堆叠。
  const hasBlockingGuide = Boolean(
    guide && !archived && (guide.choices?.length || guide.action?.kind === 'review' || guide.action?.kind === 'focus'),
  );
  const showGuideBanner = Boolean(
    guide && !archived && (!runActive || pending || activeRun) && (stream.items.length > 0 || hasBlockingGuide),
  );

  const welcomeDossier: WelcomeDossierProps | undefined =
    stream.items.length === 0 && !archived && !hasBlockingGuide
      ? {
          heading: !selectedCompany
            ? '上传企业资料，开始建立企业画像'
            : profileReady
              ? `${companyName || '企业'}画像已就绪，下一步可以选择市场或跟进客户`
              : productsAwaitingUse
                ? `${companyName || '企业'}的 ${confirmedProductCount} 款主营产品已就位，补齐用途即可匹配买家`
                : `先上传${companyName || '企业'}的资料，整理产品与目标客户`,
          subtitle: profileReady
            ? '无需外贸经验，也不用切换页面。点下方任一项，或直接在底部打字吩咐。'
            : productsAwaitingUse
              ? '产品与规格已从资料整理确认。买家匹配还需要知道产品用在哪些场景——回答助手几个问题即可，无需重新上传资料。'
              : '上传产品手册、服务介绍或 ZIP 压缩包。资料不全时，助手会提问，你也可以下次补充。确认画像和目标市场后，再开始匹配买家。',
          inlineTextUpload:
            canWrite && (!selectedCompany || !profileReady)
              ? {
                  companyRequired: !selectedCompany,
                  disabled: runActive,
                  onUpload: (text) => composerControls.current?.uploadText(text) ?? Promise.resolve(false),
                }
              : undefined,
          milestones: [
            {
              index: '01',
              label: '企业画像',
              detail: profileReady
                ? `已确认 ${brief?.products.filter((p) => p.ready).length ?? 0} 款主营产品`
                : productsAwaitingUse
                  ? `已确认 ${confirmedProductCount} 款产品，待补应用场景`
                  : brief?.pendingCount
                    ? `${brief.pendingCount} 条信息待一键确认`
                    : '上传产品目录或介绍',
              status: profileReady ? 'done' : 'active',
            },
            {
              index: '02',
              label: '选市场找买家',
              detail: selectedMarketCount > 0 ? `已选定 ${selectedMarketCount} 个出口国家` : '对比需求并选定国家',
              status: selectedMarketCount > 0 ? 'done' : profileReady ? 'active' : 'pending',
            },
            {
              index: '03',
              label: '开启自动托管',
              detail: autopilotEnabled
                ? autopilot?.circuitOpen
                  ? '发信已暂停'
                  : autopilot?.mailReady
                    ? `${AUTONOMY_LEVEL_ZH[resolveAutonomyLevel(autopilot.policy)]}运行中`
                    : autopilot?.mailTransport === 'SMTP'
                      ? '需测试邮箱连接'
                      : '待接入邮箱'
                : '自动收信、跟进与预热',
              status: autopilotEnabled ? 'done' : selectedMarketCount > 0 ? 'active' : 'pending',
            },
            {
              index: '04',
              label: '复核与报价',
              detail: pendingApprovalCount > 0 ? `${pendingApprovalCount} 封待拍板放行` : '核对草稿与询盘价格',
              status:
                pendingApprovalCount > 0
                  ? 'active'
                  : (brief?.counts.opportunities ?? 0) > 0
                    ? 'done'
                    : autopilotEnabled
                      ? 'active'
                      : 'pending',
            },
          ],
          starters: !canWrite
            ? []
            : !selectedCompany || !profileReady
              ? [
                  productsAwaitingUse
                    ? {
                        tag: '第一步',
                        title: '回答几个问题，补齐产品用途',
                        detail: '助手每次只问一个最关键的问题，一两句话即可答完，无需重新上传资料',
                        onSelect: () => handlePrompt(gapClosingPrompt, true),
                      }
                    : {
                        tag: '第一步',
                        title: '上传企业资料包或产品手册',
                        detail: '支持 PDF、Word、Excel、图片或整个资料夹 ZIP，自动梳理产品与用途',
                        onSelect: () => composerControls.current?.openAttachment(),
                      },
                  ...(brief?.pendingCount
                    ? [
                        {
                          tag: '快速核准',
                          title: `一键确认企业资料（${brief.pendingCount} 条）`,
                          detail: '批量确认带有资料原文支持的企业事实，省去逐条点选',
                          onSelect: () => handlePrompt('帮我一键确认企业资料', true),
                        },
                      ]
                    : [
                        {
                          tag: '官网导入',
                          title: '提供企业官网自动建档',
                          detail: '贴入公司官网或产品页链接，自动整理主营产品与应用场景',
                          onSelect: () => handlePrompt('请读取我们的官网，整理产品或服务和应用场景。官网地址是 ', false),
                        },
                      ]),
                  {
                    tag: '自有资源',
                    title: '导入已有海外客户名单',
                    detail: '直接贴入客户名称、国家和邮箱，助手先做重复检查再入库',
                    onSelect: () => handlePrompt('请先预览我的已有客户名单（每行写客户名称、国家、邮箱）：\n', false),
                  },
                  {
                    tag: '不知道怎么开始',
                    title: '让助手告诉我现在先做什么',
                    detail: '根据当前资料完整度，给出一件最直接的下一步操作',
                    onSelect: () => handlePrompt('下一步怎么走', true),
                  },
                ]
              : [
                  selectedMarketCount === 0
                    ? {
                        tag: '推荐开始',
                        title: '帮我分析最适合卖到哪些国家',
                        detail: '对比全球真实进口与采购需求，挑出最容易出单的候选市场',
                        onSelect: () => handlePrompt('请研究我们的产品最适合开发哪些国家，给我推荐候选市场', true),
                      }
                    : {
                        tag: '精准获客',
                        title: '在已选定市场帮我找买家',
                        detail: '自动筛选真实采购企业、核对官网与联系人，随时准备开发',
                        onSelect: () => handlePrompt('请在已选定市场帮我找买家候选，优先复用已有结果', true),
                      },
                  pendingApprovalCount > 0
                    ? {
                        tag: '每日批示',
                        title: `查看并一键放行今日开发信（${pendingApprovalCount}）`,
                        detail: '在对话里审阅所有待发邮件摘要，确认无误后一键批量发出',
                        onSelect: () => handlePrompt('查看今日托管进展和待拍板邮件', true),
                      }
                    : !autopilotEnabled
                      ? {
                          tag: '开启托管',
                          title: '开启外贸自动托管（L1 草稿待审）',
                          detail: '系统自动找客写信并按节奏跟进，您只需每天花 1 分钟一键放行',
                          onSelect: () => handlePrompt('帮我开启自动托管，采用 L1 草稿待审', true),
                        }
                      : {
                          tag: '自动巡检',
                          title: '立即巡检海外来信与跟进',
                          detail: '同步客户回信、识别高意向询盘，自动生成下一封跟进草稿',
                          onSelect: () => handlePrompt('立即执行一轮外贸托管巡检', true),
                        },
                  {
                    tag: '自动算价',
                    title: '在对话里录入产品出厂底价',
                    detail: '告诉我单价、起订量和毛利，收到客户询盘时自动帮您算好报价',
                    onSelect: () => handlePrompt('帮我录入底价：产品名称 出厂价 12 美元，起订量 500 件，毛利 20%', false),
                  },
                  {
                    tag: '全局进展',
                    title: '查看托管进展与客户概况',
                    detail: '一屏汇总今日发信、跟进中买家、待拍板邮件与邮箱就绪状态',
                    onSelect: () => handlePrompt('查看今日托管进展和待拍板邮件', true),
                  },
                ],
        }
      : undefined;

  if (boot === 'loading') {
    return (
      <div className="boot-screen">
        <div className="boot-inner">
          <span className="boot-mark">萤</span>
          <p>正在进入工作区…</p>
        </div>
      </div>
    );
  }
  if (boot === 'error') {
    return (
      <div className="boot-screen">
        <div className="boot-inner">
          <span className="boot-mark">萤</span>
          <p>{bootError}</p>
          <div className="boot-actions">
            <button type="button" className="rg-btn rg-btn-primary" onClick={() => window.location.reload()}>
              重新加载
            </button>
            <button type="button" className="rg-btn" onClick={onLogout}>
              退出登录
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`conv-shell${maximized ? ' conv-maximized' : ''}`}
      style={
        {
          '--rail-w': `${railWidth}px`,
          '--context-w': `${contextWidth}px`,
          '--context-open-w': contextOpen ? `${contextWidth}px` : '0px',
        } as CSSProperties
      }
    >
      <div
        className="rail-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整侧栏宽度"
        aria-valuenow={railWidth}
        aria-valuemin={200}
        aria-valuemax={400}
        tabIndex={railWidth <= 100 ? -1 : 0}
        onMouseDown={beginRailResize}
        onKeyDown={resizeRailByKeyboard}
      />
      <ThreadRail
        threads={threads}
        activeThreadId={activeThreadId}
        selectedCompanyId={selectedCompany ?? ''}
        userEmail={loadSessionUser()?.email ?? ''}
        openingMain={creatingThread}
        cleaningEmpty={cleaningEmpty}
        mobileOpen={railOpen}
        onCloseMobile={() => setRailOpen(false)}
        onSelect={(threadId) => {
          const target = threads.find((t) => t.id === threadId);
          setActiveThreadId(threadId);
          navigate(conversationUrl(target?.companyId ?? '', threadId));
        }}
        onOpenMain={(cid) => void openMainThread(cid)}
        onArchive={(threadId) => void archiveThread(threadId)}
        onCleanupEmpty={() => void cleanupEmptyThreads()}
        onLogout={onLogout}
      />

      {maximized ? null : (
        <>
          <Pulse pilot={autopilot} />
          <LoopGaps />
        </>
      )}
      <div className="wb-body">
        <main className="conv-main panel">
          <header className="conv-header">
            <button
              type="button"
              className="conv-menu-btn"
              aria-label="历史会话与账号"
              title="历史会话与账号"
              onClick={() => setRailOpen(true)}
            >
              <MenuOutlined />
            </button>
            <div className="conv-title">
              <h1>
                <span className="wb-title-dot" />
                {!activeThread || activeThread.kind === 'main' || activeThread.title === '新会话' || activeThread.title === '未命名对话'
                  ? '外贸大脑主指挥流'
                  : activeThread.title}
              </h1>
              {activeThread && activeThread.kind && activeThread.kind !== 'main' ? (
                <span className="conv-thread-badge">{activeThread.kind === 'page_assist' ? '页面协助' : '历史对话'}</span>
              ) : null}
              {stream.runStatus && stream.runStatus !== 'completed' ? (
                <span
                  role="status"
                  className={`conv-run-status${stream.runStatus === 'waiting_approval' ? ' conv-run-waiting' : ''}${stream.runStatus === 'failed' ? (stream.lastErrorCode === 'MAX_STEPS_EXCEEDED' ? ' conv-run-waiting' : ' conv-run-failed') : ''}${stream.runStatus === 'cancelled' ? ' conv-run-muted' : ''}`}
                >
                  {runActive ? <span className="rg-breath-dot" /> : null}
                  {stream.runStatus === 'failed' && stream.lastErrorCode === 'MAX_STEPS_EXCEEDED'
                    ? '已主动暂停'
                    : (RUN_STATUS_ZH[stream.runStatus] ?? '')}
                </span>
              ) : null}
            </div>
            <div className="conv-header-actions">
              <button className="conv-header-btn wb-studio" onClick={() => go('/crm')}>
                打开全渠道话术台
              </button>
              {activeThread && activeThread.kind && activeThread.kind !== 'main' ? (
                <button
                  type="button"
                  className="conv-header-btn"
                  onClick={() => void openMainThread(selectedCompany)}
                  title="返回当前企业的单一主对话"
                >
                  <RollbackOutlined /> 返回主对话
                </button>
              ) : null}
              {canWrite &&
              !archived &&
              activeThreadId &&
              !runActive &&
              (() => {
                let lastCheckpointIdx = -1;
                for (let i = stream.items.length - 1; i >= 0; i -= 1) {
                  if (stream.items[i]?.kind === 'checkpoint') {
                    lastCheckpointIdx = i;
                    break;
                  }
                }
                return stream.items.slice(lastCheckpointIdx + 1).some((item) => item.kind === 'user');
              })() ? (
                <button
                  type="button"
                  className="conv-header-btn"
                  disabled={compactingThread}
                  onClick={() => void compactConversation()}
                  title="将当前对话结论整理为前情记忆，在同一窗口内开启新话题"
                >
                  <ClearOutlined /> {compactingThread ? '正在整理…' : '整理前情 · 新话题'}
                </button>
              ) : null}
              <button
                type="button"
                className={`conv-context-toggle conv-maximize-toggle${maximized ? ' active' : ''}`}
                title={maximized ? '退出全屏对话（Esc）' : '全屏对话：只保留对话框'}
                aria-label={maximized ? '退出全屏对话' : '全屏对话'}
                aria-pressed={maximized}
                onClick={() => setMaximized((value) => !value)}
              >
                {maximized ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
              </button>
              <button
                type="button"
                className={`conv-context-toggle${contextOpen ? ' active' : ''}`}
                title={contextOpen ? '收起企业概览' : '展开企业概览'}
                aria-label={contextOpen ? '收起企业概览' : '展开企业概览'}
                onClick={() => setContextOpen((value) => !value)}
              >
                <LayoutOutlined />
              </button>
            </div>
          </header>

          {notice ? <div className="conv-notice">{notice}</div> : null}

          {phase === 'loading' ? (
            <div className="stream-loading">
              <div className="context-skeleton">
                <span />
                <span />
                <span />
              </div>
            </div>
          ) : null}

          {phase === 'error' ? (
            <div className="stream-error">
              <p>{notice || '对话加载失败'}</p>
              <button type="button" className="rg-btn" onClick={() => setReloadNonce((value) => value + 1)}>
                重试
              </button>
            </div>
          ) : null}

          {!activeThreadId && boot === 'ready' ? (
            <div className="stream-error">
              <p>{canWrite ? '没有进行中的对话。' : '还没有进行中的对话。请联系运营或管理员新建，或在侧栏查看历史记录。'}</p>
              {canWrite && (
                <button type="button" className="rg-btn rg-btn-primary" onClick={() => void openMainThread(selectedCompany)}>
                  打开外贸主对话
                </button>
              )}
            </div>
          ) : null}

          {archived && <p className="conv-notice">对话已归档，仅供查看。需要继续时请打开其他对话或新建对话。</p>}
          {phase === 'ready' && activeThreadId ? (
            <>
              {showGuideBanner && guide ? (
                guideCollapsed ? (
                  <div className="conv-business-guide conv-business-guide-collapsed">
                    <button type="button" onClick={() => setGuideCollapsedPersistent(false)}>
                      <span>{guide.title}</span>
                      <em>展开下一步</em>
                    </button>
                  </div>
                ) : (
                  <div className={`conv-business-guide${hasItems && !hasBlockingGuide ? ' conv-business-guide-compact' : ''}`}>
                    <BusinessGuideCard
                      key={guide.title}
                      guide={guide}
                      onCollapse={() => setGuideCollapsedPersistent(true)}
                      conversation={{
                        threadId: activeThreadId,
                        busy: runActive,
                        dispatchAction: sendGuidedAction,
                        onUpload: () => composerControls.current?.openAttachment(),
                        onUploadText: (text) => composerControls.current?.uploadText(text) ?? Promise.resolve(false),
                        onDraft: (text) => composerControls.current?.prefill(text),
                      }}
                    />
                  </div>
                )
              ) : !guide && !welcomeDossier && stream.items.length === 0 && canWrite && !contextOpen && guideResult?.error ? (
                <div className="stream-empty">
                  <CompanyOnboardingCard />
                </div>
              ) : null}
              <MessageStream
                items={stream.items}
                threadId={activeThreadId}
                dispatchAction={handleStreamAction}
                onApprovalDecided={markApprovalDecided}
                onQuickPrompt={canWrite && !archived ? handlePrompt : undefined}
                onRetryLast={
                  canWrite && !archived && !runActive
                    ? () => {
                        const lastUser = [...stream.items]
                          .reverse()
                          .find((item): item is Extract<(typeof stream.items)[number], { kind: 'user' }> => item.kind === 'user');
                        if (lastUser?.content) handlePrompt(lastUser.content, true);
                      }
                    : undefined
                }
                welcome={welcomeDossier}
                hasMoreHistory={hasMoreHistory}
                loadingEarlier={loadingEarlier}
                onLoadEarlier={() => void loadEarlier()}
              />
              {!canWrite && (
                <div className="conv-readonly-bar" role="status">
                  <span>当前权限仅支持查看{role === 'REVIEWER' ? '和复核' : ''}。请将对话交给运营或管理员处理。</span>
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm"
                    onClick={() =>
                      navigator.clipboard
                        .writeText(window.location.origin + conversationUrl(selectedCompany, activeThreadId))
                        .then(() => message.success('对话链接已复制'))
                        .catch(() => message.error('请复制浏览器中的对话地址'))
                    }
                  >
                    复制交接链接
                  </button>
                </div>
              )}
              {(() => {
                const waiters = [...clarificationWaiters.values()].filter((w) => w.threadId === activeThreadId);
                if (!waiters.length || !canWrite || archived) return null;
                return (
                  <div className="composer-clarification-bar" role="status">
                    <span className="composer-clarification-copy">
                      {waiters.length} 个澄清问题等待回复——此处输入将作为新指令，回答请用上方问题卡
                    </span>
                    <button
                      type="button"
                      className="rg-btn rg-btn-sm"
                      onClick={() => {
                        const el = document.querySelector('[data-clarification-card]');
                        if (el instanceof HTMLElement) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                      }}
                    >
                      定位问题卡
                    </button>
                  </div>
                );
              })()}
              <Composer
                key={activeThreadId}
                controls={composerControls}
                threadId={activeThreadId}
                runStatus={stream.runStatus}
                disabled={!canWrite || archived || !activeThreadId}
                disabledHint={!canWrite ? '当前账号仅可查看，如需操作请联系管理员开通权限' : undefined}
                showSuggestions={canWrite && !archived && !runActive && (stream.items.length > 0 || !welcomeDossier)}
                suggestions={stageSuggestions}
                pendingApproval={
                  pending?.kind === 'approval'
                    ? { approvalId: pending.approvalId, description: pending.description, riskLevel: pending.riskLevel }
                    : undefined
                }
                onFocusPendingApproval={
                  pending?.kind === 'approval'
                    ? () => {
                        const el =
                          document.getElementById('conversation-task-' + pending.approvalId) ??
                          document.querySelector(`[data-focus-id="${CSS.escape(pending.approvalId)}"]`);
                        if (el instanceof HTMLElement) {
                          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                          el.focus({ preventScroll: true });
                        }
                      }
                    : undefined
                }
                onResolvePendingApproval={
                  pending?.kind === 'approval'
                    ? async (decision) => {
                        try {
                          await apiRequest(`/approvals/${encodeURIComponent(pending.approvalId)}/decision`, {
                            method: 'POST',
                            body: decision === 'rejected' ? { decision, reason: '用户选择跳过当前待确认操作并继续下一步' } : { decision },
                          });
                          markApprovalDecided(pending.approvalId, decision);
                          setContextRefresh((v) => v + 1);
                        } catch (err) {
                          message.error(err instanceof Error ? err.message : '确认操作未能完成，请重试');
                        }
                      }
                    : undefined
                }
                onSend={handleSend}
                onCancel={handleCancel}
              />
            </>
          ) : null}
        </main>
        <Monitor
          pilot={autopilot}
          controls={
            selectedCompany ? (
              <AutopilotBar
                companyId={selectedCompany}
                data={autopilot}
                canWrite={canWrite}
                isAdmin={['OWNER', 'ADMIN'].includes(role)}
                onDataChange={setAutopilot}
                onPrompt={handlePrompt}
              />
            ) : null
          }
        />
      </div>

      {contextOpen ? <div className="context-mask" aria-hidden="true" onClick={() => setContextOpen(false)} /> : null}
      <aside className={`conv-context${contextOpen ? ' conv-context-open' : ''}`}>
        {contextOpen ? (
          <>
            <div
              className="context-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整企业概览宽度"
              aria-valuemin={CONTEXT_MIN_WIDTH}
              aria-valuemax={CONTEXT_MAX_WIDTH}
              aria-valuenow={contextWidth}
              tabIndex={0}
              title="拖动调整宽度，双击恢复默认"
              onMouseDown={beginContextResize}
              onKeyDown={resizeContextByKeyboard}
              onDoubleClick={() => {
                setContextWidth(CONTEXT_DEFAULT_WIDTH);
                persistContextWidth(CONTEXT_DEFAULT_WIDTH);
              }}
            />
            <ContextPanel
              companyId={selectedCompany}
              threadId={activeThreadId ?? undefined}
              refreshKey={contextRefresh}
              briefResult={briefResult}
              autopilot={autopilot}
              canWrite={canWrite}
              onPrompt={handlePrompt}
              onRefresh={() => setContextRefresh((v) => v + 1)}
              onClose={() => setContextOpen(false)}
            />
          </>
        ) : null}
      </aside>
    </div>
  );
}
