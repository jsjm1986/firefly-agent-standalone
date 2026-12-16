// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcurementWatch, PurchaseRecord, SupplyTrace } from '@firefly/shared';
import { TodayBusiness } from '../../pages/TodayBusiness';
import { ProcurementWatchPanel } from '../../pages/ProcurementWatch';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../api/client', () => ({ apiRequest: request }));
vi.mock('../../WorkspaceScope', () => ({ useWorkspace: () => ({ role: 'OWNER' }), conversationUrl: () => '/' }));
vi.mock('../../conversation/ContextPanel', () => ({ useBrief: () => undefined }));

const endpoint = '/workspace/procurement-watches';
const watch: ProcurementWatch = {
  reportId: 'report',
  version: 3,
  product: '工业水泵',
  countries: ['BR'],
  status: 'IDLE',
  revision: 2,
  days: 7,
  completed: 0,
  checkedAt: null,
  nextAt: null,
  message: '可复查',
  gaps: [],
  changes: [],
  signals: [],
};
const sale: PurchaseRecord = {
  buyer: 'Pump Works',
  supplier: 'North Machinery',
  kind: 'CONTRACT',
  ref: 'C-22',
  date: '2026-09-02',
  product: '工业水泵',
  country: 'GB',
  url: 'https://buyer.example/contracts/C-22',
  scope: 'PRODUCT',
  origin: 'PUBLIC',
};
const checkedAt = '2026-12-12T01:00:00Z';
const history: SupplyTrace = {
  basis: 'HISTORY',
  country: 'GB',
  product: '工业水泵',
  buyer: '',
  reportId: 'report',
  demands: [],
  gaps: [],
  sources: [],
  checkedAt,
  candidates: [
    {
      company: 'Pump Works',
      historyStatus: 'TRADE',
      knownVia: 'CUSTOMER',
      identityChecked: false,
      findings: [],
      evidence: [],
      priority: 'CHECK',
      reason: '历史同产品签约',
      next: '核对备选供应商资格',
      purchases: {
        checkedAt,
        gaps: [],
        rows: [
          sale,
          { ...sale, supplier: 'South Machinery', ref: 'C-21', date: '2026-04-15' },
          { ...sale, period: 'MONTH', kind: 'SHIPMENT', date: '2026-05', supplier: '', scope: 'CATEGORY', ref: 'M-1' },
          { ...sale, period: 'MONTH', kind: 'SHIPMENT', date: '2026-05', supplier: '', scope: 'CATEGORY', ref: 'M-2' },
          { ...sale, kind: 'AWARD', ref: 'A-7' },
          { ...sale, origin: 'DOCUMENT', sourceName: '采购历史.csv', ref: 'DOC-61' },
        ],
      },
    },
  ],
};

describe('今日业务的采购跟踪与获客排序', () => {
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
  const render = (canWrite: boolean, refreshKey = 0) =>
    act(async () => {
      root.render(
        <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <ProcurementWatchPanel canWrite={canWrite} companyId="seller" refreshKey={refreshKey} />
        </MemoryRouter>,
      );
    });
  const click = (text: string) =>
    act(async () => {
      const btn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === text);
      if (!btn) throw new Error(text);
      btn.click();
    });
  const writes = () => request.mock.calls.filter(([, opts]) => opts.method === 'POST');
  const expand = (selector: string) =>
    act(async () => {
      const details = el.querySelector<HTMLDetailsElement>(selector)!;
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });

  it('单次复查需主动勾选商业货运市场，按天跟踪不提交付费查询', async () => {
    request.mockImplementation(async (_path, opts) =>
      opts.method === 'POST'
        ? { plan: { ...watch, revision: 3, status: 'COMPLETED' } }
        : { enabled: true, licensedEnabled: true, items: [watch] },
    );
    await render(true);
    await click('按天跟踪');
    expect(el.textContent).not.toContain('Panjiva');
    await click('返回');
    await click('复查一次');
    const domain = Array.from(el.querySelectorAll('label'))
      .find((l) => l.textContent?.includes('巴西'))
      ?.querySelector('input');
    expect(domain?.checked).toBe(false);
    await act(async () => domain!.click());
    expect(writes()).toHaveLength(0);
    await click('确认复查');
    expect(writes()[0]?.[1].body).toMatchObject({ days: 1, licensedMarkets: ['BR'] });
  });
  it('历史买方区分进口月与单据，呈现既有客户、授标和补充来源，不推断更换供应商', async () => {
    request.mockResolvedValue({ enabled: true, items: [{ ...watch, history: [history] }] });
    await render(true);
    expect(el.textContent).toContain('历史买方 · 1 家');
    expect(el.querySelector<HTMLDetailsElement>('.historical-buyers')?.open).toBe(false);
    await expand('.historical-buyers');
    expect(el.textContent).toContain('已有客户');
    expect(el.textContent).toContain('核对备选供应商资格');
    expect(el.textContent).toContain('是否更换供应商待核实');
    expect(el.textContent).toContain('4 条记录 · 1 个进口月');
    await expand('.purchase-history');
    expect(el.textContent).toContain('2026-05 · 进口月份 · 品类参考');
    expect(el.textContent).toContain('中标方 North Machinery');
    expect(el.textContent).toContain('用户补充，待核原件');
    expect(el.querySelector('.purchase-history a')?.getAttribute('href')).toBe(sale.url);
    expect(el.querySelector('a[download]')?.getAttribute('download')).toBe('采购历史.csv');
    expect(writes()).toHaveLength(0);
  });

  it('今日业务中旧记录不计入近期买方，已暂缓的记录不提供联系或复核操作', async () => {
    request.mockImplementation(async (url) =>
      url.startsWith('/workspace/development')
        ? { total: 0, accounts: [], counts: {}, signals: [], gaps: [], history: [{ ...history, stale: true }] }
        : { enabled: false, items: [], plans: [] },
    );
    await act(async () =>
      root.render(
        <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <TodayBusiness refreshKey={0} companyId="seller" onRefresh={() => {}} />
        </MemoryRouter>,
      ),
    );
    await expand('.historical-buyers');
    expect(el.textContent).not.toContain('1 家近三年');
    expect(el.textContent).toContain('旧记录，待复查');
    expect(el.textContent).not.toContain('请助手核对这家买方');
    expect(writes()).toHaveLength(0);
  });

  it('历史买方具名邮箱仅在单次复查时可选且默认不向第三方提交', async () => {
    const person = {
      email: 'lead@buyer.example',
      mail: 'DOMAIN',
      job: 'CORROBORATED',
      name: 'Alex Smith',
      role: '采购总监',
      urls: ['https://buyer.example/team'],
      reasons: [],
      checkedAt: new Date().toISOString(),
    };
    const item = { ...history.candidates[0], identityChecked: true, website: 'https://buyer.example', assurance: [person] };
    request.mockResolvedValue({
      enabled: true,
      mailboxEnabled: true,
      items: [{ ...watch, history: [{ ...history, candidates: [item] }] }],
    });
    await render(true);
    await click('复查一次');
    expect(el.textContent).toContain('可选的邮箱核验');
    const field = Array.from(el.querySelectorAll('label')).find((l) => l.textContent?.includes(person.email));
    expect(field?.querySelector('input')?.checked).toBe(false);
    expect(writes()).toHaveLength(0);
  });

  it('公告的具名负责人可选择核验，项目咨询地址不提交', async () => {
    const now = new Date().toISOString(),
      sourceUrl = 'https://buyer.example/procurement/team';
    const email = 'alex@buyer.example';
    const contact = {
      countryCode: 'GB',
      sourceUrl,
      anchorUrl: 'https://buyer.example',
      kind: 'PERSON_EMAIL',
      name: 'Alex Smith',
      role: 'Head of Procurement',
      sourceExcerpt: 'Alex Smith Head of Procurement alex@buyer.example',
      email,
      checkedAt: now,
      mx: 'FOUND',
      authority: 'PURCHASING_HEAD',
      tenure: 'CURRENT_DIRECTORY',
    };
    const signal = {
      title: 'Pump supply',
      buyer: 'Pump Works',
      country: 'GB',
      reportId: 'report',
      stage: 'deadline',
      websiteChecked: true,
      buyerWebsite: 'https://buyer.example',
      deadline: new Date(Date.now() + 864000000).toISOString().slice(0, 10),
      checked: now.slice(0, 10),
      note: '请复核原文',
      url: 'https://buyer.example/bids',
      details: [contact, { ...contact, name: 'Anne Miller', email: 'project@buyer.example', purpose: 'PROJECT_ONLY' }],
    };
    request.mockResolvedValue({ enabled: true, mailboxEnabled: true, items: [{ ...watch, signals: [signal] }] });
    await render(true);
    await click('复查一次');
    const labels = [...el.querySelectorAll('label')];
    expect(labels.find((l) => l.textContent?.includes(email))?.querySelector('input')?.checked).toBe(false);
    expect(labels.some((l) => l.textContent?.includes('project@buyer.example'))).toBe(false);
    expect(writes()).toHaveLength(0);
  });

  it('联网补查需主动选择，调整天数后保留设置，确认前不产生任务', async () => {
    request.mockImplementation((_url, opts) =>
      Promise.resolve(opts.method === 'POST' ? { plan: watch } : { enabled: true, items: [watch] }),
    );
    await render(true);
    await click('按天跟踪');
    const checkbox = el.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(checkbox.checked).toBe(false);
    await act(async () => checkbox.click());
    const select = el.querySelector('select')!;
    await act(async () => {
      select.value = '3';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(writes()).toHaveLength(0);
    await click('确认开启监测');
    expect(writes()[0]?.[1].body).toMatchObject({ days: 3, deepSearch: true });
  });

  it('未开定时服务时允许单次复查，确认前不写入，写入带报告版本保护', async () => {
    const done = { ...watch, revision: 3, days: 1, completed: 1, status: 'COMPLETED' };
    let current: ProcurementWatch | typeof done = watch;
    request.mockImplementation((url, opts) => {
      if (opts.method === 'POST') {
        current = done;
        return Promise.resolve({ plan: done });
      }
      return Promise.resolve({ enabled: false, items: [current] });
    });
    await render(true);
    expect(request.mock.calls[0]?.[0]).toBe(endpoint + '?companyId=seller');
    expect(el.textContent).not.toContain('按天跟踪');
    await click('复查一次');
    expect(writes()).toHaveLength(0);
    await click('确认复查');
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.[1].body).toEqual({ companyId: 'seller', reportId: 'report', revision: 2, action: 'start', days: 1 });
    expect(el.textContent).toContain('已完成 · 已查 1/1 轮');
  });

  it('默认七天，预览期间服务端已更新时阻止继续提交，只读角色仅看变化', async () => {
    request.mockResolvedValue({ enabled: true, items: [watch] });
    await render(true);
    await click('按天跟踪');
    expect(el.querySelector('select')?.value).toBe('7');
    request.mockResolvedValue({
      enabled: true,
      items: [
        {
          ...watch,
          status: 'ACTIVE',
          revision: 3,
          changes: [
            { kind: 'DEADLINE', title: '新公告', note: '核实时间', date: '2026-12-11', url: 'https://buyer.example/tender', country: 'BR' },
          ],
        },
      ],
    });
    await render(true, 1);
    expect(el.textContent).toContain('监测状态已更新');
    expect(el.textContent).not.toContain('确认开启监测');
    await click('返回');
    await render(false, 2);
    expect(el.querySelector('button')).toBeNull();
    expect(el.textContent).toContain('截止提醒');
    expect(el.querySelector('.watch-change a')?.getAttribute('href')).toBe('https://buyer.example/tender');
    expect(writes()).toHaveLength(0);
  });

  it('同一产品市场的反馈按买家类型解释，明确排除与优先查找', async () => {
    const row = { product: '工业水泵', countryCode: 'BR', buyerType: '工程商', priority: 'PREFER', qualified: 1, rfqs: 2 };
    request.mockImplementation(async (url) => {
      if (url.startsWith('/workspace/development'))
        return {
          total: 0,
          accounts: [],
          counts: {},
          signals: [],
          gaps: [],
          learning: [row, { ...row, buyerType: '个人零售', priority: 'EXCLUDED', qualified: 0, rfqs: 0, noFit: 1 }],
        };
      return { enabled: false, items: [], plans: [] };
    });
    await act(async () =>
      root.render(
        <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <TodayBusiness refreshKey={0} companyId="seller" onRefresh={() => {}} />
        </MemoryRouter>,
      ),
    );
    expect(el.textContent).toContain('1 类优先查找');
    expect(el.textContent).toContain('工业水泵 · 巴西 · 工程商');
    expect(el.textContent).toContain('询价 2 家');
    expect(el.textContent).toContain('已按设置排除');
    expect(writes()).toHaveLength(0);
  });
});
