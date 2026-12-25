// @vitest-environment jsdom
/* 订单履约空态三分支行为锁——独立订单页曾是发现性死角：
 * 「暂无订单」无路径引导，用户不知道订单只能从报价版本页登记。
 * 锁定：dueOnly 健康态 / 版本作用域裸空态 / 独立页引导态（含智能制单链接）。 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { TradeOrdersPanel } from '../../quotation/TradeOrders';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
if (!('ResizeObserver' in globalThis)) {
  class ResizeObserverMock {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as Record<string, unknown>)['ResizeObserver'] = ResizeObserverMock;
}

type PanelState = Parameters<typeof TradeOrdersPanel>[0]['state'];
const stateOf = (overrides: Partial<PanelState> = {}): PanelState =>
  ({
    items: [],
    loading: false,
    error: '',
    load: () => Promise.resolve(),
    base: '/api/v1/companies/c/trade-orders',
    today: '2026-12-23',
    timeZone: 'Asia/Shanghai',
    ...overrides,
  }) as PanelState;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

async function render(props: Partial<Parameters<typeof TradeOrdersPanel>[0]>): Promise<string> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <MemoryRouter>
        <TradeOrdersPanel companyId="c" canWrite state={stateOf()} {...props} />
      </MemoryRouter>,
    );
  });
  await act(async () => {});
  return host.textContent ?? '';
}

describe('订单履约空态', () => {
  it('独立页空态给出智能制单引导路径而非死胡同', async () => {
    const text = await render({});
    expect(text).toContain('订单在正式报价版本页登记');
    expect(text).toContain('报价制单');
    const link = host!.querySelector('a');
    expect(link?.getAttribute('href')).toContain('/quotation');
    expect(link?.getAttribute('href')).toContain('company=c');
  });

  it('版本作用域空态保持裸事实——登记按钮就在上方', async () => {
    const text = await render({ quoteId: 'q1' });
    expect(text).toContain('暂无订单');
    expect(text).not.toContain('报价制单');
  });

  it('仅看到期无逾期是健康态文案', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter>
          <TradeOrdersPanel companyId="c" canWrite state={stateOf()} />
        </MemoryRouter>,
      );
    });
    await act(async () => {});
    // 勾选仅看到期——无订单时 dueOnly 过滤后仍空
    const checkbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).toBeTruthy();
    act(() => checkbox.click());
    await act(async () => {});
    expect(host.textContent).toContain('暂无到期订单待办');
  });
});
