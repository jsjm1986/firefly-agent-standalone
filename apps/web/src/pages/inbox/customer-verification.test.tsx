// @vitest-environment jsdom
/**
 * 核验面板交互行为锁（Groschopp 事故根治固化）：
 * ①发现的未验证邮箱必须可见可一键确认 ②确认走 register-channel 幂等升格链
 * ③零候选时给出深研援手指引 ④零任务客户有空态引导而非死端。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CustomerVerification } from './CustomerVerification';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../api/client', () => ({ apiRequest: request }));
vi.mock('../../api/inbox', () => ({ updateCustomer: vi.fn() }));
vi.mock('../../utils/business-guide-events', () => ({ refreshBusinessGuide: vi.fn() }));

let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  request.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});

const render = () =>
  act(async () => {
    root.render(<CustomerVerification customerId="cust-1" revision={0} onRegisterChannel={() => undefined} onReady={() => undefined} />);
  });

const verificationPayload = {
  tasks: [
    { id: 't1', title: '复核企业真实性、业务匹配与证据来源', type: 'COMPANY_REVIEW', status: 'TODO' },
    { id: 't2', title: '核验邮箱、LinkedIn、Facebook或WhatsApp入口', type: 'CHANNEL_VERIFY', status: 'TODO' },
  ],
  unverifiedChannels: [
    { id: 'ch1', type: 'EMAIL', address: 'info@groschopp.de', displayName: 'Groschopp', sourceUrl: 'https://www.groschopp.de/contact' },
    { id: 'ch2', type: 'EMAIL', address: 'andric@groschopp.de', displayName: 'Groschopp', sourceUrl: null },
  ],
  hasConfirmedChannel: false,
  pendingTasks: 2,
  canReview: true,
  canWrite: true,
};

it('发现的未验证邮箱可见并带官网出处，一键确认走幂等升格链', async () => {
  request.mockImplementation((path: string) => {
    if (String(path).includes('/verification')) return Promise.resolve(verificationPayload);
    return Promise.resolve({});
  });
  await render();
  // 候选邮箱逐条可见，官网出处如实标注，无出处的不冒标
  expect(el.textContent).toContain('info@groschopp.de');
  expect(el.textContent).toContain('andric@groschopp.de');
  expect(el.textContent).toContain('出自客户官网');
  const confirmButtons = [...el.querySelectorAll('button')].filter((b) => b.textContent === '确认归属');
  expect(confirmButtons.length).toBe(2);
  // 点击确认 → register-channel 同址同型+confirmOwnership（服务端幂等原位升格）
  await act(async () => {
    confirmButtons[0]!.click();
  });
  const posts = request.mock.calls.filter(([, opts]) => (opts as { method?: string })?.method === 'POST');
  expect(posts.length).toBe(1);
  const body = (posts[0]![1] as { body: { action: string; payload: Record<string, unknown> } }).body;
  expect(body.action).toBe('register-channel');
  expect(body.payload).toMatchObject({ customerId: 'cust-1', type: 'EMAIL', value: 'info@groschopp.de', confirmOwnership: true });
});

it('确认归属成功后触发 onChannelsChanged——页级数据须即时重取，防下游持过期快照', async () => {
  request.mockImplementation((path: string) => {
    if (String(path).includes('/verification')) return Promise.resolve(verificationPayload);
    return Promise.resolve({});
  });
  const onChannelsChanged = vi.fn();
  await act(async () => {
    root.render(
      <CustomerVerification
        customerId="cust-1"
        revision={0}
        onRegisterChannel={() => undefined}
        onReady={() => undefined}
        onChannelsChanged={onChannelsChanged}
      />,
    );
  });
  const confirmButtons = [...el.querySelectorAll('button')].filter((b) => b.textContent === '确认归属');
  expect(confirmButtons.length).toBeGreaterThan(0);
  await act(async () => {
    confirmButtons[0]!.click();
  });
  expect(onChannelsChanged).toHaveBeenCalledTimes(1);
});

it('零候选客户给出深研援手指引而非死端', async () => {
  request.mockImplementation((path: string) => {
    if (String(path).includes('/verification')) return Promise.resolve({ ...verificationPayload, unverifiedChannels: [] });
    return Promise.resolve({});
  });
  await render();
  expect(el.textContent).toContain('外贸大脑');
  expect(el.textContent).toContain('深研');
  expect(el.textContent).toContain('登记客户渠道');
});

it('零任务客户显示空态引导文案', async () => {
  request.mockImplementation((path: string) => {
    if (String(path).includes('/verification')) return Promise.resolve({ ...verificationPayload, tasks: [], pendingTasks: 0 });
    return Promise.resolve({});
  });
  await render();
  expect(el.textContent).toContain('系统尚未列出具体核对事项');
});

it('CHANNEL_VERIFY 任务提示包含深研路径', async () => {
  request.mockImplementation((path: string) => {
    if (String(path).includes('/verification')) return Promise.resolve(verificationPayload);
    return Promise.resolve({});
  });
  await render();
  expect(el.textContent).toContain('深研这家客户');
});
