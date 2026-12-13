// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BuyerFiles } from '../../pages/BuyerFiles';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../api/client', () => ({ apiRequest: request }));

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

function Destination() {
  const { state } = useLocation();
  return <output>{state?.prefill}</output>;
}
const render = (canWrite = true, companyId = 'seller') =>
  act(async () => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <BuyerFiles key={companyId + canWrite} companyId={companyId} canWrite={canWrite} refreshKey={0} />
        <Destination />
      </MemoryRouter>,
    );
  });
const expand = (selector: string) =>
  act(async () => {
    const details = el.querySelector<HTMLDetailsElement>(selector)!;
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
const enter = (selector: string, value: string) =>
  act(async () => {
    const input = el.querySelector(selector)!;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const click = (text: string) =>
  act(async () => {
    const button = [...el.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!button) throw new Error(text);
    button.click();
  });
const writes = () => request.mock.calls.filter(([, opts]) => opts.method === 'POST');

const item = {
  id: 'a'.repeat(64),
  revision: 3,
  basis: 'b'.repeat(64),
  country: 'BR',
  name: 'Acme Serviços',
  status: 'DUE',
  products: ['服务'],
  reviewAt: '2026-12-01',
  firstSeen: '2026-11-01',
  lastSeen: '2026-11-15',
  why: '已有准入公告',
  next: '查看登记要求',
  value: '准备资质',
  missing: ['采购权'],
  sources: ['公开公告'],
  suppliers: [],
  contacts: ['采购岗'],
  events: [],
  evidence: [{ url: 'javascript:void(0)', title: '原文' }],
};
const page = { items: [item], due: 1, total: 1, held: 0, offset: 0, nextOffset: null };
it('仅在打开后读取，推迟必须选择未来日期，保留版本和内部备注', async () => {
  request.mockImplementation(async (_url, opts) => (opts.method === 'POST' ? { item: { ...item, reviewAt: '2099-10-01' } } : page));
  await render();
  expect(request).not.toHaveBeenCalled();
  await expand('.buyer-files');
  await expand('.buyer-file');
  await click('推迟复核');
  expect(writes()).toHaveLength(0);
  await enter('textarea', ' 核对资质 ');
  await enter('input[type=date]', '2099-10-01');
  await click('推迟复核');
  expect(writes()[0]?.[1].body).toEqual({
    companyId: 'seller',
    id: item.id,
    revision: 3,
    basis: item.basis,
    action: 'DEFER',
    reviewAt: '2099-10-01',
    note: '核对资质',
  });
  expect(el.textContent).toContain('已推迟复核');
});
it('只读可带档案编号进入对话，暂缓档案不展示联系入口', async () => {
  request.mockResolvedValue(page);
  await render(false);
  await expand('.buyer-files');
  await expand('.buyer-file');
  expect(el.querySelector('textarea')).toBeNull();
  expect(el.querySelectorAll('a')).toHaveLength(1);
  await act(async () => el.querySelector('a')!.click());
  expect(el.querySelector('output')!.textContent).toContain('档案编号 ' + item.id);
  request.mockResolvedValue({ ...page, items: [{ ...item, status: 'HOLD' }] });
  await render(true, 'other');
  await expand('.buyer-files');
  await expand('.buyer-file');
  expect(el.querySelector('.buyer-file a')).toBeNull();
  expect(el.querySelector('.buyer-file')!.textContent).not.toContain('采购岗');
  expect(writes()).toHaveLength(0);
});

it('失败保留未提交备注，按企业日历选择日期，筛选时标题仍是全局数量', async () => {
  request.mockImplementation(async (_url, opts) => {
    if (opts.method === 'POST') throw new Error('版本已变化');
    return { ...page, totalDue: 9, tomorrow: '2030-05-02', items: [{ ...item, suggestedReviewAt: '2030-05-08' }] };
  });
  await render();
  await expand('.buyer-files');
  await expand('.buyer-file');
  expect(el.querySelector('.buyer-files > summary')?.textContent).toContain('9 家待复核');
  expect(el.querySelector('input[type=date]')?.getAttribute('min')).toBe('2030-05-02');
  expect(el.textContent).toContain('2030-05-08');
  await enter('textarea', '需核对交期');
  await click('标记已复核');
  expect(el.querySelector('textarea')?.value).toBe('需核对交期');
  expect(el.querySelector('[role=alert]')?.textContent).toContain('版本已变化');
});
