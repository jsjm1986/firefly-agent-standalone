/**
 * BE-09 深化 · escalation 告警测试：
 * - 无对话归属的后台任务失败 → 升级主对话（dedupeKey 幂等、带任务短号与错误摘要）；
 * - 有 threadId 的任务跳过（完成回灌机制已覆盖，不重复播报）；
 * - 缺 companyId 的任务跳过（无载体）；
 * - announce 异常静默——绝不反哺错误进引擎事件循环。
 */
import { describe, expect, it } from 'vitest';
import { startFailureEscalation } from '../src/workflows/escalation.js';
import type { AnnounceDeps } from '../src/workflows/announce.js';
import type { WorkflowRunSnapshot } from '../src/workflows/runner.js';

type Listener = (event: { type: string; runId: string; workflow: string; tenantId: string; detail?: string }) => void;

function fixture(opts: { input: Record<string, unknown>; error?: string }) {
  const listeners: Listener[] = [];
  const published: Array<{ dedupeKey?: string; title: string; summary: string; actionPrompt?: string }> = [];
  const snapshot: WorkflowRunSnapshot = {
    runId: 'abcdef12-3456-7890-abcd-ef1234567890',
    workflow: 'autopilot_cycle',
    tenantId: 'tenant-1',
    status: 'failed',
    input: opts.input,
    output: null,
    error: opts.error ?? '步骤「巡检」已连续失败 3 次，重试次数耗尽，最后错误：ECONNREFUSED',
    currentStep: null,
    completedSteps: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:10:00Z',
  };
  const runner = {
    onEvent(listener: Listener) {
      listeners.push(listener);
      return () => undefined;
    },
    async queryRun() {
      return snapshot;
    },
  };
  const announce: AnnounceDeps = {
    runtime: {
      async createThread() {
        return { id: 'thread-1' } as never;
      },
      async listThreads() {
        return [{ id: 'thread-1', status: 'active', companyId: 'co-1', kind: 'main' }] as never;
      },
      async publishSystemAnnounce(
        _threadId: string,
        payload: { dedupeKey?: string; title: string; summary: string; actionPrompt?: string },
      ) {
        published.push(payload);
        return { published: true };
      },
    } as never,
    harnessStore: {} as never,
  };
  return { listeners, published, runner, announce };
}

const emitFailed = (listeners: Listener[]) =>
  listeners.forEach((l) =>
    l({ type: 'run.failed', runId: 'abcdef12-3456-7890-abcd-ef1234567890', workflow: 'autopilot_cycle', tenantId: 'tenant-1' }),
  );

const tick = () => new Promise((r) => setTimeout(r, 20));

describe('BE-09 escalation 失败升级', () => {
  it('无对话归属的后台任务失败升级主对话，带中文名+短号+错误摘要', async () => {
    const f = fixture({ input: { companyId: 'co-1', userId: 'u-1' } });
    startFailureEscalation({ runner: f.runner as never, announce: f.announce });
    emitFailed(f.listeners);
    await tick();
    expect(f.published).toHaveLength(1);
    const msg = f.published[0]!;
    expect(msg.dedupeKey).toBe('escalation-failed-abcdef12-3456-7890-abcd-ef1234567890');
    expect(msg.title).toContain('托管巡检守护');
    expect(msg.summary).toContain('abcdef12');
    expect(msg.summary).toContain('重试次数耗尽');
    expect(msg.actionPrompt).toContain('分析可能的原因');
  });

  it('有 threadId 的任务跳过——完成回灌已覆盖', async () => {
    const f = fixture({ input: { companyId: 'co-1', userId: 'u-1', threadId: '11111111-1111-4111-8111-111111111111' } });
    startFailureEscalation({ runner: f.runner as never, announce: f.announce });
    emitFailed(f.listeners);
    await tick();
    expect(f.published).toHaveLength(0);
  });

  it('缺 companyId 的任务跳过——无主对话载体', async () => {
    const f = fixture({ input: { userId: 'u-1' } });
    startFailureEscalation({ runner: f.runner as never, announce: f.announce });
    emitFailed(f.listeners);
    await tick();
    expect(f.published).toHaveLength(0);
  });

  it('非 run.failed 事件不触发', async () => {
    const f = fixture({ input: { companyId: 'co-1' } });
    startFailureEscalation({ runner: f.runner as never, announce: f.announce });
    f.listeners.forEach((l) => l({ type: 'run.completed', runId: 'x', workflow: 'w', tenantId: 'tenant-1' }));
    await tick();
    expect(f.published).toHaveLength(0);
  });

  it('announce 异常静默不抛出', async () => {
    const f = fixture({ input: { companyId: 'co-1' } });
    const badAnnounce = {
      runtime: {
        async listThreads() {
          throw new Error('store down');
        },
        async createThread() {
          throw new Error('store down');
        },
        async publishSystemAnnounce() {
          throw new Error('store down');
        },
      },
      harnessStore: {},
    } as never;
    startFailureEscalation({ runner: f.runner as never, announce: badAnnounce });
    expect(() => emitFailed(f.listeners)).not.toThrow();
    await tick();
  });
});
