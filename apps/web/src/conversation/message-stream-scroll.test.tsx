// @vitest-environment jsdom
/**
 * MessageStream 滚动语义测试——抖动修复的行为锁：
 * 1. 钉底时【追加新条目】必须跟随到底（正向控制，不可过度矫正）；
 * 2. 钉底时【就地替换】（同 key 序列的 ui 块更新）严禁强制滚动——
 *    复核批准场景用户阅读位置纹丝不动；
 * 3. 非钉底（用户翻阅历史）时任何变化都不得抢滚动条。
 * jsdom 无真实布局——以 scrollTop setter 间谍精确追踪每次强制写入。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App as AntdApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageStream } from './MessageStream';
import type { StreamItem } from './stream-reducer';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
if (!('ResizeObserver' in globalThis)) {
  class ResizeObserverMock {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as Record<string, unknown>)['ResizeObserver'] = ResizeObserverMock;
}

const roots: Root[] = [];
afterEach(() => {
  document.body.innerHTML = '';
});

interface ScrollRig {
  writes: number[];
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** 给容器装上可控滚动属性+写入间谍。 */
function rigContainer(el: Element, clientHeight = 500): ScrollRig {
  const rig: ScrollRig = { writes: [], scrollTop: 0, scrollHeight: 2000, clientHeight };
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => rig.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => rig.clientHeight });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => rig.scrollTop,
    set: (v: number) => {
      rig.writes.push(v);
      rig.scrollTop = v;
    },
  });
  return rig;
}

function userMsg(key: string, content = '消息'): StreamItem {
  return { kind: 'user', key, content, steer: false } as StreamItem;
}

async function renderStream(host: HTMLElement, items: StreamItem[]): Promise<Root> {
  let root: Root | undefined;
  await act(async () => {
    root = createRoot(host);
    root.render(
      <MemoryRouter>
        <AntdApp>
          <MessageStream items={items} threadId="t1" dispatchAction={async () => true} onApprovalDecided={() => undefined} />
        </AntdApp>
      </MemoryRouter>,
    );
  });
  roots.push(root as Root);
  return root as Root;
}

async function rerender(root: Root, items: StreamItem[]): Promise<void> {
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AntdApp>
          <MessageStream items={items} threadId="t1" dispatchAction={async () => true} onApprovalDecided={() => undefined} />
        </AntdApp>
      </MemoryRouter>,
    );
  });
}

describe('MessageStream 滚动语义', () => {
  it('钉底时追加新条目——跟随到底（正向控制）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const items = [userMsg('u1'), userMsg('u2')];
    const root = await renderStream(host, items);
    const container = host.querySelector('.stream-scroll');
    expect(container).not.toBeNull();
    const rig = rigContainer(container as Element);
    // 用户钉底：滚到最底并触发 scroll 事件让 pin 状态落位
    rig.scrollTop = rig.scrollHeight - rig.clientHeight;
    rig.writes.length = 0;
    await act(async () => {
      container!.dispatchEvent(new Event('scroll'));
    });

    // 追加新条目（结构变化）
    await rerender(root, [...items, userMsg('u3')]);
    // 等待立即+rAF 两波 enforcement（不等 360/1200ms 延时——首波已足证行为）
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    const bottomValue = rig.scrollHeight - rig.clientHeight + rig.clientHeight; // scrollTop = scrollHeight 即到底
    const writesToBottom = rig.writes.filter((v) => v >= rig.scrollHeight - 1);
    expect(writesToBottom.length).toBeGreaterThan(0);
    expect(rig.scrollTop).toBeGreaterThanOrEqual(bottomValue - rig.clientHeight);
    await act(async () => root.unmount());
  });

  it('钉底时就地替换（key 序列不变）——严禁任何强制滚动写入', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const items = [userMsg('u1', '原文'), userMsg('u2')];
    const root = await renderStream(host, items);
    const container = host.querySelector('.stream-scroll') as Element;
    const rig = rigContainer(container);
    rig.scrollTop = rig.scrollHeight - rig.clientHeight;
    rig.writes.length = 0;
    await act(async () => {
      container.dispatchEvent(new Event('scroll'));
    });

    // 就地替换：key 完全相同的全新数组（复核卡批准后的快照替换）
    const replaced = [userMsg('u1', '已更新的内容快照'), userMsg('u2')];
    await rerender(root, replaced);
    // 等满整个 enforcement 窗口（1200ms+）证明连延时波也不存在
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1400));
    });
    expect(rig.writes.filter((v) => v >= rig.scrollHeight - 1)).toHaveLength(0);
    await act(async () => root.unmount());
  }, 10000);

  it('非钉底（翻阅历史）——追加新条目也不抢滚动条', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const items = [userMsg('u1'), userMsg('u2')];
    const root = await renderStream(host, items);
    const container = host.querySelector('.stream-scroll') as Element;
    const rig = rigContainer(container);
    // 用户上滚到中部翻阅
    rig.scrollTop = 200;
    await act(async () => {
      container.dispatchEvent(new Event('scroll'));
    });
    rig.writes.length = 0;

    await rerender(root, [...items, userMsg('u3')]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(rig.writes.filter((v) => v >= rig.scrollHeight - 1)).toHaveLength(0);
    expect(rig.scrollTop).toBe(200);
    await act(async () => root.unmount());
  });
});
