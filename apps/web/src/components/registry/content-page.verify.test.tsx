// @vitest-environment jsdom
/**
 * ContentPage mock 渲染回归测试：页面路由由集成方挂载（App.tsx），
 * 这里以 mock fetch 直接渲染组件，覆盖引导加载 / 项目详情 / 复核导出动作 / 双确认上传 / 生成指令组装。
 * 运行：npx vitest run --config apps/web/src/components/registry/vitest.smoke.config.ts（include 已覆盖本文件）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App as AntdApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContentPage } from '../../pages/ContentPage';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
if (typeof window !== 'undefined') {
  if (!window.matchMedia) {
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
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => undefined;
  if (!('createObjectURL' in URL)) {
    (URL as unknown as Record<string, unknown>)['createObjectURL'] = () => 'blob:mock';
    (URL as unknown as Record<string, unknown>)['revokeObjectURL'] = () => undefined;
  }
}
// 本环境 localStorage 缺实现（Node/jsdom 竞争）：补齐内存版供 api client 读令牌。
if (typeof globalThis.localStorage === 'undefined' || typeof globalThis.localStorage.getItem !== 'function') {
  const store = new Map<string, string>();
  const shim: Storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: shim, configurable: true, writable: true });
}

type FetchCall = { url: string; method: string; headers: Record<string, string>; body?: unknown };

const COMPANY_ID = 'c0mpany-1111-2222-3333-444444444444';

const PROJECT_DRAFT = {
  id: 'proj-1',
  format: 'ARTICLE',
  platform: 'LINKEDIN',
  audience: '德国电网采购决策人',
  targetLanguage: 'en',
  assetIds: [],
  status: 'DRAFT',
  version: 2,
  parentProjectId: null,
  chineseTitle: '玻璃绝缘子选型指南',
  chineseBody: '第一段：为什么玻璃绝缘子在电网改造中重新受到青睐。',
  localizedTitle: 'Glass Insulator Selection Guide',
  localizedBody: 'Why glass insulators are back in grid retrofit projects.',
  visualBrief: '工厂实拍 + 试验场景',
  storyboard: [{ order: 1, visual: '工厂全景航拍', voiceover: '二十年专注玻璃绝缘子', durationSeconds: 5 }],
  callToAction: '私信获取完整选型手册',
  warnings: ['第三段产能数据需与最新产销核对'],
  createdAt: '2024-11-20T02:00:00Z',
  updatedAt: '2024-11-22T09:00:00Z',
};

const PROJECT_REVIEWED = {
  ...PROJECT_DRAFT,
  id: 'proj-2',
  status: 'REVIEWED',
  chineseTitle: 'LinkedIn 帖子：电网改造',
  warnings: [],
  storyboard: [],
};

const ASSET = {
  id: 'asset-1',
  type: 'IMAGE',
  originalName: 'u120bp-production.jpg',
  mimeType: 'image/jpeg',
  sizeBytes: 1024 * 640,
  description: '生产线实拍',
  createdAt: '2024-11-18T02:00:00Z',
};

function workspacePayload() {
  return {
    company: { id: COMPANY_ID, displayName: '安玻玻璃', legalName: '安玻玻璃制造有限公司' },
    contentProjects: [PROJECT_DRAFT, PROJECT_REVIEWED],
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

let calls: FetchCall[] = [];

function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = (init?.headers ?? {}) as Record<string, string>;
  calls.push({ url, method, headers, body: init?.body });
  if (url.endsWith('/api/v1/workspace/open') && method === 'POST') return Promise.resolve(jsonResponse(workspacePayload()));
  if (url.includes('/content-assets/file') && method === 'POST') {
    return Promise.resolve(jsonResponse({ asset: { ...ASSET, id: 'asset-new', originalName: 'new-upload.jpg' } }, 201));
  }
  if (url.includes(`/companies/${COMPANY_ID}/content-assets`)) return Promise.resolve(jsonResponse({ items: [ASSET] }));
  if (url.includes('/content-assets/asset-1/file')) return Promise.resolve(new Response(new Blob(['x']), { status: 200 }));
  if (url.endsWith('/api/v1/ui-actions') && method === 'POST') {
    const body = JSON.parse(String(init?.body)) as { payload: { projectId: string; action: string } };
    const base = body.payload.projectId === 'proj-1' ? PROJECT_DRAFT : PROJECT_REVIEWED;
    const next = { ...base, status: body.payload.action === 'review' ? 'REVIEWED' : 'EXPORTED' };
    return Promise.resolve(
      jsonResponse({ ok: true, message: body.payload.action === 'review' ? '内容已复核通过' : '内容已标记导出', data: { project: next } }),
    );
  }
  return Promise.resolve(jsonResponse({ error: { code: 'NOT_FOUND', message: '未知接口' } }, 404));
}

async function renderPage(): Promise<{ container: HTMLDivElement; root: Root; unmount: () => Promise<void> }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AntdApp>
          <ContentPage />
        </AntdApp>
      </MemoryRouter>,
    );
  });
  // 等 boot + 列表加载完成
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  return {
    container,
    root,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error('待点击元素不存在');
  await act(async () => {
    (element as HTMLElement).click();
  });
}

const textOf = (container: HTMLElement): string => container.textContent ?? '';
const drawerText = (): string => document.querySelector('.ant-drawer')?.textContent ?? '';

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(mockFetch));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('ContentPage 临时验证', () => {
  it('引导加载：区块渲染 + 项目行与素材行展示', async () => {
    const view = await renderPage();
    const text = textOf(view.container);
    expect(text).toContain('内容工坊');
    expect(text).toContain('生成新内容');
    expect(text).toContain('内容项目');
    expect(text).toContain('素材库');
    // 项目行：标题 / 形式平台 / 状态 / 版本
    expect(text).toContain('玻璃绝缘子选型指南');
    expect(text).toContain('LinkedIn 帖子：电网改造');
    expect(text).toContain('v2');
    expect(text).toContain('草稿');
    expect(text).toContain('已复核');
    // 素材行：类型 / 名称 / 说明
    expect(text).toContain('u120bp-production.jpg');
    expect(text).toContain('生产线实拍');
    // workspace/open 用 POST 契约
    expect(calls.some((call) => call.url.endsWith('/api/v1/workspace/open') && call.method === 'POST')).toBe(true);
    expect(calls.some((call) => call.url.includes(`/companies/${COMPANY_ID}/content-assets`) && call.method === 'GET')).toBe(true);
    await view.unmount();
  });

  it('项目详情抽屉：正文/CTA/分镜/warnings + 复核动作发 ui-actions 并更新状态', async () => {
    const view = await renderPage();
    const row = [...view.container.querySelectorAll('.ct-project-row')].find((item) => item.textContent?.includes('玻璃绝缘子选型指南'));
    await click(row);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const text = drawerText();
    expect(text).toContain('中文正文');
    expect(text).toContain('本地化正文');
    expect(text).toContain('为什么玻璃绝缘子在电网改造中重新受到青睐');
    expect(text).toContain('Why glass insulators are back');
    expect(text).toContain('行动号召');
    expect(text).toContain('私信获取完整选型手册');
    expect(text).toContain('分镜脚本');
    expect(text).toContain('工厂全景航拍');
    expect(text).toContain('第三段产能数据需与最新产销核对');
    expect(text).toContain('Glass Insulator Selection Guide');
    // DRAFT → 复核通过按钮
    const reviewButton = [...document.querySelectorAll('.ant-drawer button')].find((button) => button.textContent?.includes('复核通过'));
    expect(reviewButton).toBeDefined();
    await click(reviewButton);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const actionCall = calls.find((call) => call.url.endsWith('/api/v1/ui-actions'));
    expect(actionCall).toBeDefined();
    const payload = JSON.parse(String(actionCall?.body)) as { action: string; payload: { projectId: string; action: string } };
    expect(payload).toMatchObject({ action: 'transition-content', payload: { projectId: 'proj-1', action: 'review' } });
    // 列表状态回写为已复核
    expect(textOf(view.container)).toContain('已复核');
    await view.unmount();
  });

  it('REVIEWED 项目详情展示「标记已导出」并派发 export', async () => {
    const view = await renderPage();
    const row = [...view.container.querySelectorAll('.ct-project-row')].find((item) => item.textContent?.includes('LinkedIn 帖子'));
    await click(row);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const exportButton = [...document.querySelectorAll('.ant-drawer button')].find((button) => button.textContent?.includes('标记已导出'));
    expect(exportButton).toBeDefined();
    await click(exportButton);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const payload = JSON.parse(String(calls.find((call) => call.url.endsWith('/api/v1/ui-actions'))?.body)) as {
      payload: { action: string };
    };
    expect(payload.payload.action).toBe('export');
    expect(textOf(view.container)).toContain('已导出');
    await view.unmount();
  });

  it('素材上传：双确认未勾选禁止上传，勾选后携带双确认头提交', async () => {
    const view = await renderPage();
    const openButton = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('上传素材'));
    await click(openButton);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(drawerText()).toContain('版权');
    expect(drawerText()).toContain('公开');
    // 选择文件
    const file = new File(['fake-image-bytes'], 'factory.jpg', { type: 'image/jpeg' });
    const input = document.querySelector('.ant-drawer input[type=file]') as HTMLInputElement;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(drawerText()).toContain('factory.jpg');
    // 未勾选双确认：按钮禁用
    const submit = [...document.querySelectorAll('.ant-drawer button')].find((button) =>
      button.textContent?.includes('确认上传'),
    ) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // 勾选两项确认
    const boxes = [...document.querySelectorAll('.ant-drawer .ct-confirm-row input[type=checkbox]')] as HTMLInputElement[];
    expect(boxes.length).toBe(2);
    for (const box of boxes) {
      await act(async () => {
        box.click();
      });
    }
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    await click(submit);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const upload = calls.find((call) => call.url.includes('/content-assets/file') && call.method === 'POST');
    expect(upload).toBeDefined();
    expect(upload?.headers['x-content-rights-confirmed']).toBe('true');
    expect(upload?.headers['x-content-public-approved']).toBe('true');
    await view.unmount();
  });

  it('生成入口：组装指令含受众与勾选素材名', async () => {
    const view = await renderPage();
    // 勾选素材
    const assetCheck = [...view.container.querySelectorAll('.ct-asset-check')].find((item) =>
      item.textContent?.includes('u120bp-production.jpg'),
    );
    const box = assetCheck?.querySelector('input[type=checkbox]') as HTMLInputElement | null;
    expect(box).not.toBeNull();
    await act(async () => {
      box?.click();
    });
    const generate = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('带到对话中确认'));
    await click(generate);
    expect(view.container.querySelector('.ct-instruction')).toBeNull();
    const audience = view.container.querySelector('input[maxlength="80"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(audience, '德国采购商');
      audience.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(generate);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const instruction = view.container.querySelector('.ct-instruction');
    expect(instruction).not.toBeNull();
    expect(instruction?.textContent).toContain('帮我生成内容营销素材');
    expect(instruction?.textContent).toContain('LinkedIn');
    expect(instruction?.textContent).toContain('《u120bp-production.jpg》');
    // 存在前往对话引导
    expect(instruction?.textContent).toContain('德国采购商');
    expect(instruction?.textContent).toContain('在对话中确认');
    await view.unmount();
  });
});
