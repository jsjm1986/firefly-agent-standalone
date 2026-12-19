// @vitest-environment jsdom
/**
 * TaskList 中央任务清单组件：活跃优先排序、状态文案、取消流转、空态。
 * 仓库无 testing-library，沿用 createRoot + act 原生渲染模式。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskList } from './TaskList';

vi.mock('../api/tasks', () => ({
  fetchTasks: vi.fn(),
  cancelTask: vi.fn(),
}));
import { cancelTask, fetchTasks } from '../api/tasks';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const base = {
  error: null,
  stepSeq: 2,
  wakeAt: null,
  retryable: false,
  updatedAt: new Date().toISOString(),
  createdAt: new Date(Date.now() - 90_000).toISOString(),
};
const activeTask = {
  ...base,
  runId: 'run-active',
  workflow: 'frontier_explore_round',
  label: '公开渠道勘探',
  status: 'running' as const,
  active: true,
  cancellable: true,
};
const failedTask = {
  ...base,
  runId: 'run-failed',
  workflow: 'market_research',
  label: '全球市场研究',
  status: 'failed' as const,
  active: false,
  cancellable: false,
  error: '检索服务暂不可用',
  retryable: true,
};

let container: HTMLDivElement;
let root: Root;

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<TaskList />);
  });
}

beforeEach(() => {
  vi.mocked(fetchTasks).mockResolvedValue({ tasks: [failedTask, activeTask], counts: { active: 1, failed: 1, total: 2 } });
  vi.mocked(cancelTask).mockResolvedValue({
    runId: 'run-active',
    status: 'cancelled',
    alreadyTerminal: false,
    message: '已取消；若有在途步骤，完成时会在原对话如实汇报',
  });
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  vi.clearAllMocks();
});

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

describe('TaskList 中央任务清单', () => {
  it('活跃任务排前并带取消入口，失败任务展示错误', async () => {
    await mount();
    await flush();
    const items = container.querySelectorAll('.border-b');
    expect(items.length).toBe(2);
    expect(items[0]!.textContent).toContain('公开渠道勘探');
    expect(items[0]!.textContent).toContain('运行中');
    expect(items[1]!.textContent).toContain('全球市场研究');
    expect(items[1]!.textContent).toContain('检索服务暂不可用');
    expect(container.textContent).toContain('取消');
  });

  it('取消流转：调用取消端点、展示如实汇报文案并重新加载', async () => {
    await mount();
    await flush();
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === '取消');
    expect(button).toBeTruthy();
    await act(async () => {
      button!.click();
    });
    await flush();
    expect(vi.mocked(cancelTask)).toHaveBeenCalledWith('run-active');
    expect(container.textContent).toContain('已取消');
    expect(container.textContent).toContain('原对话如实汇报');
  });

  it('空态引导文案', async () => {
    vi.mocked(fetchTasks).mockResolvedValue({ tasks: [], counts: { active: 0, failed: 0, total: 0 } });
    await mount();
    await flush();
    expect(container.textContent).toContain('暂无后台任务');
  });
});
