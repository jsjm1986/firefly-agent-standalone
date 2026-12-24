// @vitest-environment jsdom
/**
 * MailComposer 存草稿反馈链行为锁（12-24 实测蒸发缺陷的回归闸）：
 * - 存档成功 toast 必须携带「前往查看」直达链（/inbox?customerId=…）——
 *   3 秒即逝的无链 toast 等于草稿蒸发，用户再无路径找回；
 * - 存档请求必须带 saveDraftOnly: true——锁死按钮与服务器语义的接线。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App as AntApp } from 'antd';
import { MailComposer } from './MailComposer';

const sendMail = vi.hoisted(() => vi.fn());
vi.mock('../../api/mail-center', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/mail-center')>();
  return { ...actual, sendMailCenterEmail: sendMail };
});
vi.mock('../../api/client', () => ({ getToken: () => 'test-token', apiRequest: vi.fn() }));

let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom 无布局引擎——antd 依赖的观测器/媒体查询一律空桩，行为断言不依赖布局。
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!window.matchMedia) {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
    }));
  }
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  sendMail.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const customer = {
  id: 'cust-1',
  legalName: 'LTK Lineartechnik Korb GmbH',
  countryCode: 'DE',
  domain: 'ltk.de',
  ownerUserId: '',
  nextAction: '',
  nextActionAt: '',
  tags: [],
  contacts: [],
  memory: [],
  restriction: undefined,
} as never;

const channel = {
  id: 'ch-1',
  customerId: 'cust-1',
  address: 'thomas.weber@ltk.de',
  displayName: 'Thomas Weber',
  verificationStatus: 'VERIFIED',
};

let lastLocation = '';
const LocationProbe = () => {
  const loc = useLocation();
  lastLocation = loc.pathname + loc.search;
  return null;
};

const render = () =>
  act(async () => {
    // 嵌套序刻意复刻生产：AntdApp 在外、Router 在内（App.tsx 真结构）——
    // toast portal 因此落在路由上下文之外，任何 toast 内 <Link> 都会在此炸出原形。
    root.render(
      <AntApp>
        <MemoryRouter>
          <LocationProbe />
          <MailComposer
            companyId="co-1"
            customer={customer}
            hasHistory
            emailChannels={[channel]}
            mailbox={null}
            attachableSources={[]}
            quotes={[]}
            scopedSettingsUrl="/settings"
            externalSeed={{
              nonce: 1,
              draft: {
                id: 'd-1',
                kind: 'reply',
                subject: 'CNC housing offer',
                localizedText: 'Dear Mr. Weber, …',
                chineseText: '尊敬的 Weber 先生…',
              },
            }}
            onSentOrSaved={() => {}}
          />
        </MemoryRouter>
      </AntApp>,
    );
  });

it('存档成功：toast 携带通往沟通中心对应客户会话的「前往查看」直达链', async () => {
  sendMail.mockResolvedValue({ sent: false, savedAsDraft: true, toEmail: channel.address });
  await render();
  const saveButton = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('存为草稿'));
  expect(saveButton, '存为草稿按钮应在场').toBeTruthy();
  expect(saveButton!.disabled, '已填主题正文且渠道唯一时存档键应可用').toBe(false);
  await act(async () => {
    saveButton!.click();
    await Promise.resolve();
  });
  expect(sendMail).toHaveBeenCalledWith(
    'co-1',
    expect.objectContaining({ saveDraftOnly: true, customerId: 'cust-1', subject: 'CNC housing offer' }),
  );
  // antd message 渲染在 document.body——直达链必须在toast 存活期内可点。
  const link = [...document.body.querySelectorAll('a')].find((a) => a.textContent === '前往查看');
  expect(link, '存档 toast 必须携带「前往查看」直达链——无链即蒸发回归').toBeTruthy();
  expect(link!.getAttribute('href')).toBe('/inbox?customerId=cust-1');
  // 点击必须走作曲器闭包内的 navigate（软导航不整页刷新）——直达沟通中心该客户会话。
  lastLocation = '';
  await act(async () => {
    link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(lastLocation, '点击「前往查看」须软导航到该客户的沟通中心会话').toBe('/inbox?customerId=cust-1');
});

it('存档失败：如实报错，不冒充成功', async () => {
  sendMail.mockRejectedValue(new Error('网络抖动'));
  await render();
  const saveButton = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('存为草稿'))!;
  await act(async () => {
    saveButton.click();
    await Promise.resolve();
  });
  expect([...document.body.querySelectorAll('a')].some((a) => a.textContent === '前往查看')).toBe(false);
});
