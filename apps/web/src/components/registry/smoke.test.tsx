// @vitest-environment jsdom
/**
 * 注册表渲染器冒烟测试：30 个组件 mock 数据渲染不崩、无 console.error，
 * 扩展（additive optional）字段有则渲染；交互按钮派发预期 ui-action。
 *
 * 运行：npx vitest run --config 指向本文件的配置（见交付报告），
 * 该文件不参与 vite 构建产物（未被入口引用），但随 tsc 类型检查保持类型健康。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App as AntdApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UiBlock } from '@firefly/shared';
import { ComponentRenderer } from '../ComponentRenderer';
import type { UiActionDispatcher } from '../ComponentRenderer';
import { CustomerDetailPanelBlock } from './customers';
import { UiActionContext } from './context';

/* ---------- jsdom 环境补齐 ---------- */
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
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined;
  }
}

/* ---------- 渲染辅助 ---------- */
type Rendered = {
  container: HTMLDivElement;
  root: Root;
  actions: Array<{ action: string; payload?: Record<string, unknown> }>;
  unmount: () => Promise<void>;
};

let consoleErrors: unknown[][] = [];

async function renderBlock(component: string, props: Record<string, unknown>): Promise<Rendered> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const actions: Rendered['actions'] = [];
  const dispatchAction: UiActionDispatcher = async (input) => {
    actions.push({ action: input.action, ...(input.payload !== undefined ? { payload: input.payload } : {}) });
    return true;
  };
  const block: UiBlock = { id: `smoke-${component}`, component, props };
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AntdApp>
          <ComponentRenderer block={block} threadId="smoke-thread" dispatchAction={dispatchAction} />
        </AntdApp>
      </MemoryRouter>,
    );
  });
  return {
    container,
    root,
    actions,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/**
 * 直接渲染注册表实现组件（绕过 validateUiBlock 的 schema 校验）。
 * 用于 schema 并行扩展中的新字段形状：渲染层必须宽松兼容，无论服务端 schema 是否已落地。
 */
async function renderDirect(node: ReactNode): Promise<Rendered> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const actions: Rendered['actions'] = [];
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AntdApp>
          <UiActionContext.Provider
            value={{
              send: async (action, payload) => {
                actions.push({ action, ...(payload !== undefined ? { payload } : {}) });
                return true;
              },
              blockId: 'direct-block',
              threadId: 'direct-thread',
            }}
          >
            {node}
          </UiActionContext.Provider>
        </AntdApp>
      </MemoryRouter>,
    );
  });
  return {
    container,
    root,
    actions,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error('冒烟测试：待点击元素不存在');
  await act(async () => {
    (element as HTMLElement).click();
  });
}

function textOf(container: HTMLElement): string {
  return container.textContent ?? '';
}

beforeEach(() => {
  consoleErrors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    consoleErrors.push(args);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  // React 渲染崩溃/校验降级本身会走 console.error 或降级卡——两者都不能出现。
  expect(consoleErrors, `渲染期 console.error：${JSON.stringify(consoleErrors).slice(0, 400)}`).toHaveLength(0);
});

/* ---------- 通用组件（11） ---------- */
describe('通用组件冒烟', () => {
  it('MarkdownText / KeyValueGrid / MetricRow / Notice', async () => {
    const md = await renderBlock('MarkdownText', { content: '**加粗**正文\n\n- 列表项', tone: 'muted' });
    expect(textOf(md.container)).toContain('加粗');
    await md.unmount();

    const kv = await renderBlock('KeyValueGrid', {
      title: '企业基本信息',
      columns: 3,
      items: [
        { label: '成立年份', value: '2003', hint: '20 年出口经验' },
        { label: '主营产品', value: '玻璃绝缘子' },
      ],
    });
    expect(textOf(kv.container)).toContain('20 年出口经验');
    await kv.unmount();

    const metrics = await renderBlock('MetricRow', {
      metrics: [
        { label: '待跟进客户', value: 3, trend: 'up', hint: '较昨日 +1' },
        { label: '商机', value: '2', trend: 'flat' },
      ],
    });
    expect(textOf(metrics.container)).toContain('较昨日 +1');
    await metrics.unmount();

    const notice = await renderBlock('Notice', { level: 'warning', title: '注意', content: '数据已过期' });
    expect(textOf(notice.container)).toContain('数据已过期');
    await notice.unmount();
  });

  it('ProgressSteps / WorkflowProgress / ApprovalCard / ErrorRecoveryCard / ActionBar / DataTable / SchemaForm', async () => {
    const steps = await renderBlock('ProgressSteps', {
      steps: [
        { key: 'a', label: '收集资料', status: 'done' },
        { key: 'b', label: '生成断言', status: 'active', detail: '处理中' },
      ],
    });
    expect(textOf(steps.container)).toContain('生成断言');
    await steps.unmount();

    const wf = await renderBlock('WorkflowProgress', {
      workflow: 'market_research',
      status: 'running',
      currentStep: '拉取数据',
      detail: '正在比对',
      runId: 'dc1765a8-dda0-4488-82c2-15f3f8521ad3',
    });
    expect(textOf(wf.container)).toContain('市场研究');
    // FE-01④ 任务号上屏：短号（前 8 位）可见，与中央任务列表/文本引用对照
    expect(textOf(wf.container)).toContain('任务 dc1765a8');
    expect(textOf(wf.container)).not.toContain('dda0');
    await wf.unmount();

    const approval = await renderBlock('ApprovalCard', {
      approvalId: 'a1',
      title: '发送邮件',
      description: '将发送开发信',
      riskLevel: 'external',
      payloadPreview: '正文预览',
    });
    expect(textOf(approval.container)).toContain('发送邮件');
    await approval.unmount();

    const error = await renderBlock('ErrorRecoveryCard', {
      title: '模型超时',
      message: '供应商响应超时',
      code: 'TIMEOUT',
      retryable: true,
      retryAction: 'retry-workflow',
    });
    await click(error.container.querySelector('button'));
    expect(error.actions[0]?.action).toBe('retry-workflow');
    await error.unmount();

    const bar = await renderBlock('ActionBar', {
      actions: [{ action: 'start-research', label: '开始研究', style: 'primary', payload: { depth: 'full' } }],
    });
    await click(bar.container.querySelector('button'));
    expect(bar.actions[0]).toMatchObject({ action: 'start-research', payload: { depth: 'full' } });
    await bar.unmount();

    const table = await renderBlock('DataTable', {
      title: '报价版本',
      columns: [{ key: 'v', title: '版本' }],
      rows: [{ v: 1 }],
      emptyText: '暂无',
    });
    expect(textOf(table.container)).toContain('报价版本');
    await table.unmount();

    const form = await renderBlock('SchemaForm', {
      title: '补充资料',
      submitAction: 'submit-info',
      fields: [{ name: 'note', label: '备注', type: 'text' }],
    });
    expect(textOf(form.container)).toContain('补充资料');
    await form.unmount();
  });
});

/* ---------- 画像域 ---------- */
describe('画像域冒烟', () => {
  it('CompanyProfileSummary 全字段', async () => {
    const view = await renderBlock('CompanyProfileSummary', {
      companyName: '安玻玻璃',
      industry: '玻璃绝缘子制造',
      scale: '员工 200-500 人',
      mainProducts: ['U70BS', 'U120BP'],
      strengths: ['IEC 型式试验齐全'],
      completenessScore: 82,
      summary: '高压线路绝缘子制造商',
    });
    const text = textOf(view.container);
    expect(text).toContain('U120BP');
    expect(text).toContain('82');
    await view.unmount();
  });

  it('ClaimReviewList 批准动作派发', async () => {
    const view = await renderBlock('ClaimReviewList', {
      claims: [
        { claimId: 'c1', field: '主营产品', value: '主营玻璃绝缘子', confidence: 'high', status: 'pending', source: '官网' },
        { claimId: 'c2', field: '规模', value: '员工 300 人', confidence: 'low', status: 'approved' },
      ],
    });
    const approve = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('批准'));
    await click(approve);
    expect(view.actions[0]).toMatchObject({ action: 'approve-claim', payload: { claimId: 'c1' } });
    expect(textOf(view.container)).toContain('已批准');
    await view.unmount();
  });

  it('EvidenceList 来源链接可点击', async () => {
    const view = await renderBlock('EvidenceList', {
      evidence: [
        {
          title: '官网关于我们',
          url: 'https://example.com/about',
          excerpt: '成立于 2003 年',
          sourceType: 'website',
          capturedAt: '2024-11-01T02:00:00Z',
        },
      ],
    });
    const link = view.container.querySelector('a[href="https://example.com/about"]');
    expect(link).not.toBeNull();
    expect(textOf(view.container)).toContain('采集于');
    await view.unmount();
  });

  it('EvidenceList 机器格式摘录（历史冻结 JSON 碎片）不上纸面，自然语言摘录照常', async () => {
    const view = await renderBlock('EvidenceList', {
      evidence: [
        {
          title: 'UN Comtrade：2024 年沙特阿拉伯 HS 854610 进口总额',
          url: 'https://comtradeapi.un.org/public/v1/preview/C/A/HS?reporterCode=682',
          excerpt: '"netWgt":32753184.0,"isNetWgtEstimated":false,"grossWgt":0.0,"cifvalue":100123334.297',
          sourceType: 'SA · 已对照原文',
        },
        {
          title: '市场报告',
          url: 'https://example.com/report',
          excerpt: 'Total imports amounted to US$100.12M in 2024.',
        },
      ],
    });
    const text = textOf(view.container);
    expect(text).not.toContain('netWgt');
    expect(text).not.toContain('cifvalue');
    expect(text).toContain('结构化数据已对照原文');
    expect(text).toContain('Total imports amounted to US$100.12M');
    // 标题与来源链接仍然保留
    expect(text).toContain('UN Comtrade');
    expect(view.container.querySelector('a[href*="comtradeapi"]')).not.toBeNull();
    await view.unmount();
  });
});

/* ---------- 市场域 ---------- */
describe('市场域冒烟', () => {
  it('MarketComparisonTable 行展开显示理由与风险', async () => {
    const view = await renderBlock('MarketComparisonTable', {
      period: '2023 全年',
      markets: [
        {
          countryCode: 'DE',
          countryName: '德国',
          importScale: '3.2 亿美元',
          growthRate: '+8.5%',
          competition: '高',
          matchScore: 86,
          reason: '电网改造需求旺盛',
          risk: '认证门槛高',
        },
      ],
    });
    await click(view.container.querySelector('tbody tr'));
    const text = textOf(view.container);
    expect(text).toContain('电网改造需求旺盛');
    expect(text).toContain('认证门槛高');
    await view.unmount();
  });

  it('TargetMarketSelector 已有目标渲染 + 暂停派发 set-target-market-status', async () => {
    const view = await renderBlock('TargetMarketSelector', {
      markets: [{ countryCode: 'DE', countryName: '德国', matchScore: 86, reason: '推荐', selected: true }],
      targetMarkets: [
        { targetMarketId: 'tm-1', countryCode: 'BR', countryName: '巴西', status: 'ACTIVE' },
        { targetMarketId: 'tm-2', countryCode: 'SA', countryName: '沙特', status: 'PAUSED' },
      ],
    });
    const text = textOf(view.container);
    expect(text).toContain('已有目标市场');
    expect(text).toContain('开拓中');
    expect(text).toContain('已暂停');
    const rows = [...view.container.querySelectorAll('li.rg-target')];
    const brRow = rows.find((row) => row.textContent?.includes('巴西'));
    const saRow = rows.find((row) => row.textContent?.includes('沙特'));
    await click(brRow?.querySelector('button'));
    expect(view.actions[0]).toMatchObject({ action: 'set-target-market-status', payload: { targetMarketId: 'tm-1', status: 'PAUSED' } });
    await click(saRow?.querySelector('button'));
    expect(view.actions[1]).toMatchObject({ action: 'set-target-market-status', payload: { targetMarketId: 'tm-2', status: 'ACTIVE' } });
    await view.unmount();
  });

  it('TargetMarketSelector 勾选确认派发 select-markets', async () => {
    const view = await renderBlock('TargetMarketSelector', {
      companyId: 'company-1',
      reportId: 'report-1',
      reportVersion: 2,
      markets: [{ countryCode: 'DE', countryName: '德国', matchScore: 86, selected: true }],
    });
    const confirm = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('确认'));
    await click(confirm);
    expect(view.actions[0]).toMatchObject({
      action: 'select-markets',
      payload: { companyId: 'company-1', reportId: 'report-1', reportVersion: 2, countryCodes: ['DE'] },
    });
    await view.unmount();
  });
  it('TargetMarketSelector 支持 100 家并传递买家类型、优先信号和独立来源', async () => {
    const view = await renderBlock('TargetMarketSelector', {
      companyId: 'company-1',
      reportId: 'report-1',
      reportVersion: 2,
      buyerSegments: ['公开采购机构', '进口商'],
      markets: [{ countryCode: 'BR', countryName: '巴西', selected: true }],
    });
    const panel = view.container.querySelector<HTMLDetailsElement>('details.rg-market-match-options')!;
    panel.open = true;
    const count = panel.querySelector('input[type=number]')!;
    const signals = panel.querySelector('textarea')!;
    const source = panel.querySelector('select')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(count, '100');
      count.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(signals, '公开招标\n供应商准入');
      signals.dispatchEvent(new Event('input', { bubbles: true }));
      source.value = 'procurement';
      source.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(panel.querySelector('input[type=checkbox]'));
    await click([...view.container.querySelectorAll('button')].find((button) => button.textContent === '选定并开始匹配'));
    expect(view.actions).toEqual([
      {
        action: 'select-markets',
        payload: {
          companyId: 'company-1',
          reportId: 'report-1',
          reportVersion: 2,
          countryCodes: ['BR'],
          startMatching: true,
          targetCount: 100,
          buyerSegments: ['公开采购机构'],
          requiredSignals: ['公开招标', '供应商准入'],
          sourceMode: 'procurement',
        },
      },
    ]);
    await view.unmount();
  });
});

/* ---------- 客户域 ---------- */
describe('客户域冒烟', () => {
  it('LeadTable 行内展开：matchReason 全文 / 评分 / 证据计数 / DEFERRED 置灰', async () => {
    const view = await renderBlock('LeadTable', {
      leads: [
        {
          leadId: 'l1',
          jobId: 'job-1',
          companyName: 'ABC GmbH',
          country: '德国',
          website: 'abc.example.com',
          matchReason: '玻璃绝缘子进口商，年进口额约 200 万美元，近三月有中国采购记录',
          score: 88,
          evidenceCount: 3,
          fitScore: 88,
          intentScore: 61,
          reachabilityScore: 74,
        },
        {
          leadId: 'l2',
          jobId: 'job-1',
          companyName: 'VoltLines',
          country: '美国',
          matchReason: '配电网承包商',
          score: 70,
          reviewStatus: 'DEFERRED',
          reviewReason: '时机未到',
        },
      ],
    });
    // DEFERRED 行置灰且复选框禁用
    const rows = view.container.querySelectorAll('tbody tr');
    const deferredRow = [...rows].find((row) => row.textContent?.includes('VoltLines'));
    expect(deferredRow?.className).toContain('rg-lead-deferred');
    expect(textOf(deferredRow as HTMLElement)).toContain('已暂缓');
    expect(textOf(deferredRow as HTMLElement)).toContain('时机未到');
    expect((deferredRow?.querySelector('input[type=checkbox]') as HTMLInputElement).disabled).toBe(true);
    // 点击首行展开详情
    const firstRow = [...rows].find((row) => row.textContent?.includes('ABC GmbH') && !row.className.includes('detail'));
    await click(firstRow);
    const text = textOf(view.container);
    expect(text).toContain('近三月有中国采购记录');
    expect(text).toContain('证据 3 条');
    expect(text).toContain('意向 61');
    expect(text).toContain('可触达 74');
    // 暂缓交互：点 暂缓此候选 → 出现 4 个固定原因 → 选原因派发 upsert-buyer-review
    const defer = [...view.container.querySelectorAll('button')].find((button) => button.textContent === '暂缓此候选');
    await click(defer);
    const reason = [...view.container.querySelectorAll('.rg-defer-picker button')].find((button) => button.textContent === '时机未到');
    await click(reason);
    expect(view.actions[0]).toMatchObject({
      action: 'upsert-buyer-review',
      payload: { jobId: 'job-1', leadId: 'l1', status: 'DEFERRED', reason: '时机未到' },
    });
    await view.unmount();
  });

  it('LeadTable 勾选导入派发 import-leads', async () => {
    const view = await renderBlock('LeadTable', {
      leads: [{ leadId: 'l1', companyName: 'ABC', country: '德国', selected: true }],
    });
    const importButton = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('导入'));
    await click(importButton);
    expect(view.actions[0]).toMatchObject({ action: 'import-leads', payload: { leadIds: ['l1'] } });
    await view.unmount();
  });

  it('CustomerCard / CustomerTable：lastActivity 与 open-customer', async () => {
    const card = await renderBlock('CustomerCard', {
      customerId: 'c1',
      companyName: 'ABC GmbH',
      country: '德国',
      stage: 'REPLY',
      lastActivity: '昨天来信',
      nextAction: '回复报价',
    });
    expect(textOf(card.container)).toContain('有回复');
    await card.unmount();

    const table = await renderBlock('CustomerTable', {
      title: '今日队列',
      customers: [
        {
          customerId: 'c1',
          companyName: 'ABC GmbH',
          country: '德国',
          stage: 'REPLY',
          priority: 95,
          lastActivity: '昨天来信询问报价',
          nextAction: '回复报价询问',
        },
      ],
    });
    expect(textOf(table.container)).toContain('最近：昨天来信询问报价');
    await click(table.container.querySelector('tbody tr'));
    expect(table.actions[0]).toMatchObject({ action: 'open-customer', payload: { customerId: 'c1' } });
    await table.unmount();
  });

  it('CustomerDetailPanel 记忆条目 / 渠道 / 互动折叠', async () => {
    const interactions = Array.from({ length: 9 }, (_, index) => `2024年11月${index + 1}日 客户：第 ${index + 1} 封往来`);
    const view = await renderBlock('CustomerDetailPanel', {
      customerId: 'c1',
      companyName: 'ABC GmbH',
      country: '德国',
      website: 'abc.example.com',
      stage: 'FOLLOW',
      contacts: [{ name: 'Weber', role: '采购经理', email: 'weber@abc.example.com' }],
      memoryEntries: [
        { kind: 'need', key: 'mem-01', content: '需要 U120BP 的 CIF 汉堡报价', createdAt: '2024-11-20T08:00:00Z', author: '操作员' },
        {
          kind: '我方承诺',
          key: 'mem-02',
          content: '本周内发送型式试验报告',
          createdAt: '2024-11-21T08:00:00Z',
          dueAt: '2024-11-29T08:00:00Z',
        },
      ],
      channels: [
        { type: 'EMAIL', value: 'weber@abc.example.com', displayName: 'Weber', verificationStatus: 'VERIFIED' },
        { type: 'whatsapp', value: '+49 170 000000', verificationStatus: 'UNVERIFIED' },
      ],
      interactions,
    });
    const text = textOf(view.container);
    expect(text).toContain('需求');
    expect(text).toContain('记录人：操作员');
    expect(text).not.toContain('mem-01');
    expect(text).toContain('需要 U120BP 的 CIF 汉堡报价');
    expect(text).toContain('已验证');
    expect(text).toContain('未验证');
    expect(text).toContain('历史互动（9）');
    // 默认只展示前 6 条，存在展开按钮
    expect(text).toContain('展开其余 3 条互动');
    expect(text).not.toContain('第 9 封往来');
    const expand = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('展开其余'));
    await click(expand);
    expect(textOf(view.container)).toContain('第 9 封往来');
    await view.unmount();
  });

  it('CustomerDetailPanel 兼容 memoryNotes 字符串列表', async () => {
    const view = await renderBlock('CustomerDetailPanel', {
      customerId: 'c1',
      companyName: 'ABC',
      stage: 'VERIFY',
      memoryNotes: ['待办任务：核验官网'],
      interactions: ['昨天 客户：询问报价'],
    });
    expect(textOf(view.container)).toContain('待办任务：核验官网');
    await view.unmount();
  });

  it('LeadTable 扩展字段：buyerType 标签 / 子分分数条 / 证据计数 / fitScore 回落评分列', async () => {
    const view = await renderBlock('LeadTable', {
      leads: [
        {
          leadId: 'lx',
          companyName: 'GridPower AG',
          country: '德国',
          buyerType: '电网业主 / 公用事业',
          fitScore: 72,
          intentScore: 55,
          reachabilityScore: 80,
          evidenceCount: 5,
        },
      ],
    });
    // buyerType 标签在行内直接可见（无需展开）
    const row = [...view.container.querySelectorAll('tbody tr')].find((item) => item.textContent?.includes('GridPower'));
    expect(row?.textContent).toContain('电网业主 / 公用事业');
    // 无 score 时评分列回落 fitScore（ScoreBar 数字）
    const scoreCell = row?.querySelector('.rg-score-col');
    expect(scoreCell?.textContent).toContain('72');
    // 展开详情：子分以分数条呈现（标签 + 数值），证据计数在详情内
    await click(row);
    const text = textOf(view.container);
    expect(text).toContain('匹配 72');
    expect(text).toContain('意向 55');
    expect(text).toContain('可触达 80');
    expect(text).toContain('证据 5 条');
    expect(view.container.querySelectorAll('.rg-lead-detail-meta .rg-score').length).toBeGreaterThanOrEqual(3);
    await view.unmount();
  });

  it('LeadTable 缺扩展字段时行内不出现 buyerType 标签且保持原形态', async () => {
    const view = await renderBlock('LeadTable', {
      leads: [{ leadId: 'l9', companyName: 'Plain Co', country: '美国', score: 66, matchReason: '进口商' }],
    });
    expect(view.container.querySelector('.rg-lead-buyer-type')).toBeNull();
    const row = [...view.container.querySelectorAll('tbody tr')].find((item) => item.textContent?.includes('Plain Co'));
    await click(row);
    expect(textOf(view.container)).not.toContain('可触达');
    await view.unmount();
  });

  it('CustomerDetailPanel channels 确认人渲染 + interactions 对象数组（方向/渠道/时间/摘要）', async () => {
    // schema 并行扩展中：对象数组互动与 channels 契约形状直接渲染（绕过校验层，专注渲染契约）。
    const view = await renderDirect(
      <CustomerDetailPanelBlock
        customerId="c1"
        companyName="ABC GmbH"
        stage="FOLLOW"
        channels={[
          {
            type: 'EMAIL',
            value: 'weber@abc.example.com',
            displayName: 'Weber',
            verificationStatus: 'OPERATOR_CONFIRMED',
            confirmedBy: '王芳',
            confirmedAt: '2024-11-19T03:00:00Z',
          },
          { type: 'whatsapp', value: '+49 170 000000', verificationStatus: 'UNVERIFIED' },
        ]}
        interactions={[
          { direction: 'inbound', channel: 'email', at: '2024-11-20T10:02:00Z', summary: '客户询问 U120BP 的 CIF 汉堡报价' },
          { direction: 'OUTBOUND', channel: 'whatsapp', time: '2024-11-21T02:24:00Z', content: '我方发出报价单与型式试验报告' },
          { direction: 'inbound', summary: '无渠道时间的第三条摘要' },
          { note: '没有摘要字段的条目应被过滤' },
          '字符串形态互动仍然兼容',
        ]}
      />,
    );
    const text = textOf(view.container);
    // channels：确认人 + 验证状态
    expect(text).toContain('确认人 王芳');
    expect(text).toContain('已确认');
    expect(text).toContain('未验证');
    // interactions 对象：方向 / 渠道中文 / 摘要
    expect(text).toContain('客户询问 U120BP 的 CIF 汉堡报价');
    expect(text).toContain('我方发出报价单与型式试验报告');
    expect(text).toContain('客户');
    expect(text).toContain('我方');
    expect(text).toContain('邮件');
    expect(text).toContain('WhatsApp');
    // 无摘要对象被过滤、字符串形态兼容
    expect(text).toContain('无渠道时间的第三条摘要');
    expect(text).not.toContain('没有摘要字段的条目应被过滤');
    expect(text).toContain('字符串形态互动仍然兼容');
    await view.unmount();
  });

  it('CustomerDetailPanel channels 缺确认人/验证状态时不渲染对应小件', async () => {
    const view = await renderDirect(
      <CustomerDetailPanelBlock customerId="c1" companyName="ABC" stage="VERIFY" channels={[{ type: 'EMAIL', value: 'a@b.com' }]} />,
    );
    const text = textOf(view.container);
    expect(text).toContain('a@b.com');
    expect(text).not.toContain('确认人');
    await view.unmount();
  });
});

/* ---------- 客户经营域 ---------- */
describe('客户经营域冒烟', () => {
  it('ConversationTimeline 双语渲染 + 方向/渠道/时间标签', async () => {
    const view = await renderBlock('ConversationTimeline', {
      customerName: 'ABC GmbH',
      messages: [
        {
          direction: 'inbound',
          content: 'Hello, could you send us your quotation for U120BP CIF Hamburg?',
          originalText: 'Hello, could you send us your quotation for U120BP CIF Hamburg?',
          chineseText: '你好，请把 U120BP 的 CIF 汉堡报价发给我们。',
          at: '2024-11-20T10:02:00Z',
          channel: 'email',
        },
        {
          direction: 'outbound',
          content: 'Dear Mr. Weber, attached is our quotation.',
          originalText: 'Dear Mr. Weber, attached is our quotation.',
          chineseText: '尊敬的 Weber 先生，附件为我方报价。',
          at: '2024-11-21T02:24:00Z',
          channel: 'email',
          status: '已读',
        },
      ],
    });
    const text = textOf(view.container);
    // 双语同时展示：中文对照 + 原文
    expect(text).toContain('你好，请把 U120BP 的 CIF 汉堡报价发给我们。');
    expect(text).toContain('Hello, could you send us your quotation');
    expect(text).toContain('原文');
    expect(text).toContain('尊敬的 Weber 先生');
    expect(text).toContain('Dear Mr. Weber');
    // 方向 / 渠道 / 状态标签
    expect(text).toContain('客户');
    expect(text).toContain('我方');
    expect(text).toContain('邮件');
    expect(text).toContain('已读');
    await view.unmount();
  });

  it('ConversationTimeline 长历史折叠', async () => {
    const messages = Array.from({ length: 7 }, (_, index) => ({
      direction: index % 2 === 0 ? 'inbound' : 'outbound',
      content: `第 ${index + 1} 条消息`,
      at: `2024-11-1${index}T10:00:00Z`,
    }));
    const view = await renderBlock('ConversationTimeline', { messages: messages as Array<Record<string, string>> & never });
    const text = textOf(view.container);
    expect(text).toContain('查看更早的 3 条往来');
    // 折叠交互：更早消息在闭合的 details 内，最近 4 条在 details 外常驻
    const fold = view.container.querySelector('details.rg-tl-fold');
    expect(fold).not.toBeNull();
    expect(fold?.hasAttribute('open')).toBe(false);
    expect(fold?.textContent).toContain('第 1 条消息');
    const outside = text.replace(fold?.textContent ?? '', '');
    expect(outside).not.toContain('第 1 条消息');
    expect(outside).toContain('第 7 条消息');
    await view.unmount();
  });

  it('ConversationTimeline 仅 content 时向下兼容', async () => {
    const view = await renderBlock('ConversationTimeline', {
      messages: [{ direction: 'inbound', content: '只有单语言内容', at: '昨天 18:02', channel: 'email' }],
    });
    expect(textOf(view.container)).toContain('只有单语言内容');
    expect(textOf(view.container)).not.toContain('原文');
    await view.unmount();
  });

  it('OutreachDraftEditor rationale / warnings / basis 渲染，动作保留', async () => {
    const view = await renderBlock('OutreachDraftEditor', {
      draftId: 'd1',
      customerName: 'ABC GmbH',
      subject: '测试主题',
      body: '尊敬的 Weber 先生：\n\n感谢询价。',
      language: 'zh',
      status: 'DRAFT',
      purpose: '会话回复',
      rationale: ['客户明确询问 U120BP 报价', '画像显示其为中国采购活跃买家'],
      warnings: ['价格有效期需人工确认后再发送', '尚未核验决策人身份'],
      basis: {
        communicationSummary: '客户两轮询问报价与交期',
        missingInformation: ['决策人身份未核验'],
        recommendedNextAction: '发送报价后约视频会议',
        evidenceClaimIds: ['claim-1', 'claim-2'],
      },
    });
    const text = textOf(view.container);
    expect(text).toContain('生成依据');
    expect(text).toContain('客户明确询问 U120BP 报价');
    expect(text).toContain('价格有效期需人工确认后再发送');
    expect(text).toContain('通信摘要');
    expect(text).toContain('决策人身份未核验');
    expect(text).toContain('发送报价后约视频会议');
    // 复核动作保留
    const review = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('复核通过'));
    await click(review);
    expect(view.actions[0]).toMatchObject({ action: 'review-draft', payload: { draftId: 'd1' } });
    await view.unmount();
  });

  it('OutreachDraftEditor 无扩展字段时优雅降级', async () => {
    const view = await renderBlock('OutreachDraftEditor', { draftId: 'd2', body: '正文', language: 'en', status: 'REVIEWED' });
    const text = textOf(view.container);
    expect(text).not.toContain('生成依据');
    expect(text).toContain('复制正文');
    await view.unmount();
  });

  it('FollowUpList 逾期红标与完成动作', async () => {
    const view = await renderBlock('FollowUpList', {
      followUps: [
        {
          followUpId: 'f1',
          customerName: 'VoltLines',
          dueAt: '昨天',
          suggestedAction: '发第二封邮件',
          status: 'overdue',
          note: '已读未回',
        },
        { followUpId: 'f2', customerName: 'PowerNet', dueAt: '周五', status: 'pending' },
      ],
      title: '本周待跟进',
    });
    const text = textOf(view.container);
    expect(text).toContain('已逾期');
    expect(text).toContain('已读未回');
    const complete = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('标记完成'));
    await click(complete);
    expect(view.actions[0]).toMatchObject({ action: 'complete-followup', payload: { followUpId: 'f1' } });
    await view.unmount();
  });

  it('TaskChecklist 虚拟任务 complete-task + 实体任务 decide-opportunity-task', async () => {
    const view = await renderBlock('TaskChecklist', {
      title: '商机协同',
      completeAction: 'decide-opportunity-task',
      tasks: [
        { label: '虚拟清单项', done: false },
        {
          id: 'ot-1',
          label: '补充决策链信息',
          done: false,
          type: 'DECISION_CHAIN_ENRICH',
          status: 'TODO',
          dueAt: '2024-11-30T10:00:00Z',
          detail: '至少两名决策角色',
        },
        { id: 'ot-3', label: '准备技术复核材料', done: false, type: 'TECHNICAL_REVIEW', status: 'TODO' },
        { id: 'ot-2', label: '已完成任务', done: true, type: 'TECHNICAL_REVIEW', status: 'DONE' },
      ],
    });
    const text = textOf(view.container);
    expect(text).toContain('决策链补全');
    expect(text).toContain('已完成');
    // 实体任务完成按钮（第一条开放任务）
    const firstOpen = [...view.container.querySelectorAll('li.rg-task-entity')].find((row) => row.textContent?.includes('补充决策链信息'));
    await click(firstOpen?.querySelector('.rg-decision-buttons button'));
    expect(view.actions[0]).toMatchObject({ action: 'decide-opportunity-task', payload: { taskId: 'ot-1', decision: 'DONE' } });
    // 第二条开放任务点取消
    const secondOpen = [...view.container.querySelectorAll('li.rg-task-entity')].find((row) =>
      row.textContent?.includes('准备技术复核材料'),
    );
    const cancelButton = [...(secondOpen?.querySelectorAll('button') ?? [])].find((button) => button.textContent === '取消');
    await click(cancelButton);
    expect(view.actions[1]).toMatchObject({ action: 'decide-opportunity-task', payload: { taskId: 'ot-3', decision: 'CANCELLED' } });
    // 虚拟任务勾选
    const checkbox = view.container.querySelector('input[type=checkbox]');
    await click(checkbox);
    expect(view.actions.some((entry) => entry.action === 'complete-task')).toBe(true);
    await view.unmount();
  });
});

/* ---------- 交易域 ---------- */
describe('交易域冒烟', () => {
  it('OpportunityChecklist 全字段', async () => {
    const view = await renderBlock('OpportunityChecklist', {
      customerName: 'ABC GmbH',
      items: [
        { key: 'demand', label: '真实需求已确认', met: true, detail: '询价 U120BP' },
        { key: 'willingness', label: '客户愿意推进', met: false },
      ],
      eligible: false,
      conclusion: '建议先补齐决策链。',
    });
    const text = textOf(view.container);
    expect(text).toContain('暂未达到建商机门槛');
    expect(text).toContain('询价 U120BP');
    expect(text).toContain('建议先补齐决策链');
    await view.unmount();
  });

  it('QuotationIssues 分级渲染', async () => {
    const view = await renderBlock('QuotationIssues', {
      quotationId: 'q1',
      issues: [
        { severity: 'error', code: 'MISSING_INSURANCE', message: '缺少保费率', field: '保费率' },
        { severity: 'warning', message: '有效期偏短' },
      ],
    });
    const text = textOf(view.container);
    expect(text).toContain('缺少保费率');
    expect(text).toContain('MISSING_INSURANCE');
    await view.unmount();
  });

  it('DocumentChecklist 类型 / 状态 / 下载链接', async () => {
    const view = await renderBlock('DocumentChecklist', {
      incoterm: 'CIF',
      documents: [
        {
          name: '商业发票',
          type: 'COMMERCIAL_INVOICE',
          required: true,
          status: 'ready',
          url: 'https://files.example.com/invoice.pdf',
          note: '已按最新版生成',
        },
        { name: '保险单', required: true, status: 'missing' },
        { name: '装箱单', required: false, status: 'pending', downloadUrl: 'https://files.example.com/packing.pdf' },
      ],
    });
    const text = textOf(view.container);
    expect(text).toContain('商业发票');
    expect(text).toContain('已就绪');
    expect(text).toContain('缺失');
    expect(text).toContain('准备中');
    const download = view.container.querySelector('a[href="https://files.example.com/invoice.pdf"]');
    expect(download).not.toBeNull();
    expect(download?.textContent).toBe('下载');
    await view.unmount();
  });
});

/* ---------- 增长域 ---------- */
describe('增长域冒烟', () => {
  const longChinese =
    '第一段：为什么玻璃绝缘子在电网改造中重新受到青睐。\n\n第二段：相比瓷绝缘子，玻璃绝缘子自爆可见、维护成本低。\n\n第三段：安玻的 U120BP 已通过 IEC 60383 型式试验，年产能 400 万片，出口东南亚与中东十余年，覆盖 40 多个国家电网项目，支持 OEM 定制与第三方检测见证，交期稳定在 30 天以内，并提供完整英文技术文件包。'.repeat(
      2,
    );

  it('ContentProjectCard 全文折叠展开 / CTA / warnings / 分镜 / 版本状态', async () => {
    const view = await renderBlock('ContentProjectCard', {
      projectId: 'p1',
      title: '玻璃绝缘子选型指南',
      contentType: '文章 · LinkedIn',
      status: 'DRAFT',
      summary: '面向海外电网采购的选型科普',
      updatedAt: '2024-11-22T09:00:00Z',
      version: 2,
      targetLanguage: 'en',
      chineseBody: longChinese,
      localizedBody: 'Why glass insulators are back in grid retrofit projects. '.repeat(30),
      localizedTitle: 'Glass Insulator Selection Guide',
      callToAction: '私信获取完整选型手册',
      warnings: ['第三段产能数据需与最新产销核对'],
      storyboard: [
        { scene: '1', visual: '工厂全景航拍', narration: '二十年专注玻璃绝缘子', duration: '5s' },
        { scene: '2', visual: '型式试验画面', description: 'IEC 试验流程', seconds: 8 },
      ],
      visualBrief: '工厂实拍 + 试验场景',
    });
    const text = textOf(view.container);
    expect(text).toContain('v2');
    expect(text).toContain('中文正文');
    expect(text).toContain('本地化正文');
    expect(text).toContain('行动号召');
    expect(text).toContain('私信获取完整选型手册');
    expect(text).toContain('第三段产能数据需与最新产销核对');
    expect(text).toContain('视觉简报');
    // 长文默认折叠，存在展开全文
    expect(text).toContain('展开全文');
    const expand = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('展开全文'));
    await click(expand);
    expect(textOf(view.container)).toContain('收起');
    // 分镜在 details 内（DOM 中存在）
    expect(textOf(view.container)).toContain('分镜脚本（2）');
    expect(textOf(view.container)).toContain('工厂全景航拍');
    await view.unmount();
  });

  it('ContentProjectCard 无扩展字段时保持摘要卡形态', async () => {
    const view = await renderBlock('ContentProjectCard', {
      projectId: 'p2',
      title: '简单项目',
      contentType: '图文',
      status: 'published',
      summary: '摘要',
    });
    const text = textOf(view.container);
    expect(text).toContain('已发布');
    expect(text).not.toContain('中文正文');
    await view.unmount();
  });

  it('ReviewReportCard 阶段流失 / 渠道表现 / 行动按钮派发 decide-review-action', async () => {
    const view = await renderBlock('ReviewReportCard', {
      period: '2024 年 11 月',
      highlights: ['回复率提升'],
      problems: ['首触阶段流失偏高'],
      suggestions: ['加强首封邮件个性化'],
      metricsSummary: '回复率 12%',
      stageLosses: [
        { stage: '待首触', count: 18, explanation: '线索积压未处理' },
        { stage: '跟进中', count: 0, explanation: '无流失' },
      ],
      channelPerformance: [
        { channel: '邮件', replyRate: 12, sent: 120, replies: 14 },
        { channel: 'WhatsApp', replyRate: 0, sent: 8 },
      ],
      actions: [
        {
          actionId: 'ra-1',
          area: 'OUTREACH',
          title: '首封邮件加入案例引用',
          detail: '在首封开发信中引用同国别电网案例',
          expectedEffect: '回复率提升至 15%',
          status: 'PROPOSED',
          decisions: [
            { decision: 'APPLIED', label: '采纳', style: 'primary' },
            { decision: 'REJECTED', label: '搁置' },
          ],
        },
        { actionId: 'ra-2', title: '已采纳的旧行动', status: 'APPLIED' },
      ],
    });
    const text = textOf(view.container);
    expect(text).toContain('阶段流失明细');
    expect(text).toContain('线索积压未处理');
    expect(text).toContain('渠道表现明细');
    expect(text).toContain('回复率 12%');
    expect(text).toContain('已采纳');
    const adopt = [...view.container.querySelectorAll('button')].find((button) => button.textContent === '采纳');
    await click(adopt);
    expect(view.actions[0]).toMatchObject({ action: 'decide-review-action', payload: { actionId: 'ra-1', decision: 'APPLIED' } });
    await view.unmount();
  });

  it('IntegrationStatusList', async () => {
    const view = await renderBlock('IntegrationStatusList', {
      integrations: [{ key: 'zoho', name: 'Zoho 邮箱', status: 'connected', detail: '上次同步 10 分钟前' }],
    });
    expect(textOf(view.container)).toContain('Zoho 邮箱');
    await view.unmount();
  });
});

/* ---------- 防御性：扩展字段形状错误也不崩 ---------- */
describe('防御性渲染', () => {
  it('渲染层对坏项静默跳过（channels/interactions 混合好项照常渲染）', async () => {
    // channels 已进入 schema（类型/值/核验状态/确认人），schema 级坏项在校验层拦截；
    // 渲染层自身仍须宽松：坏项跳过、好项渲染（直接渲染验证渲染层契约）。
    const view = await renderDirect(
      <CustomerDetailPanelBlock
        customerId="c1"
        companyName="ABC"
        stage="VERIFY"
        memories={[{ key: 'k1', kind: '需求', content: '有效记忆条目' }]}
        channels={[null, '字符串', 42, { type: 'EMAIL', value: 'a@b.com', verificationStatus: 'VERIFIED' }] as never}
        interactions={['正常的互动摘要']}
      />,
    );
    const text = textOf(view.container);
    expect(text).toContain('ABC');
    expect(text).toContain('正常的互动摘要');
    expect(text).toContain('a@b.com');
    expect(text).toContain('已验证');
    await view.unmount();
  });

  it('schema 契约形状的结构化互动经校验层正常渲染', async () => {
    // schema 已落地：interactions 为 string | { direction: INBOUND/OUTBOUND, channelType?, summary, at } 联合。
    const view = await renderBlock('CustomerDetailPanel', {
      customerId: 'c1',
      companyName: 'ABC GmbH',
      stage: 'FOLLOW',
      channels: [{ type: 'EMAIL', value: 'weber@abc.example.com', verificationStatus: 'OPERATOR_CONFIRMED', confirmedBy: '王芳' }],
      interactions: [
        { direction: 'INBOUND', channelType: 'EMAIL', summary: '客户询问 U120BP 的 CIF 汉堡报价', at: '2024-11-20T10:02:00Z' },
        { direction: 'OUTBOUND', channelType: 'WHATSAPP', summary: '我方发出报价单', at: '2024-11-21T02:24:00Z' },
        '字符串摘要依旧兼容',
      ],
    });
    const text = textOf(view.container);
    expect(text).toContain('客户询问 U120BP 的 CIF 汉堡报价');
    expect(text).toContain('我方发出报价单');
    expect(text).toContain('确认人 王芳');
    expect(text).toContain('已确认');
    expect(text).toContain('邮件');
    expect(text).toContain('字符串摘要依旧兼容');
    await view.unmount();
  });

  it('schema 内字段形状错误走校验降级卡（不崩溃）', async () => {
    const badChannels = await renderBlock('CustomerDetailPanel', {
      customerId: 'c1',
      companyName: 'ABC',
      stage: 'VERIFY',
      channels: [null, { type: 'EMAIL', value: 'a@b.com', verificationStatus: 'VERIFIED' }] as never,
    });
    // channels 已入 schema：null 项违反契约，整块走校验降级而非错误渲染。
    expect(textOf(badChannels.container)).toContain('无法展示此内容');
    await badChannels.unmount();

    const view = await renderBlock('CustomerDetailPanel', {
      customerId: 'c1',
      companyName: 'ABC',
      stage: 'VERIFY',
      interactions: '不是数组' as never,
    });
    expect(textOf(view.container)).toContain('无法展示此内容');
    await view.unmount();
  });

  it('ReviewReportCard actions 无 decisions 配置时按 schema 契约渲染默认采纳/驳回', async () => {
    const view = await renderBlock('ReviewReportCard', {
      period: '11 月',
      highlights: ['a'],
      problems: ['b'],
      suggestions: ['c'],
      actions: [{ actionId: 'ra-x', title: '无按钮配置的行动', status: 'PROPOSED' }],
    });
    const text = textOf(view.container);
    expect(text).toContain('无按钮配置的行动');
    const adopt = [...view.container.querySelectorAll('button')].find((button) => button.textContent === '采纳');
    await click(adopt);
    expect(view.actions[0]).toMatchObject({ action: 'decide-review-action', payload: { actionId: 'ra-x', decision: 'APPLIED' } });
    await view.unmount();
  });
});

describe('跨行业通用动态 AI2UI 组件渲染与交互闭环', () => {
  it('ComparisonMatrix：渲染推荐标记、高亮维度并点击派发 agent-choice', async () => {
    const view = await renderBlock('ComparisonMatrix', {
      title: '欧盟与东南亚认证准入方案对比',
      subtitle: '按设备类出口口径整理',
      selectAction: 'agent-choice',
      options: [
        {
          key: 'de',
          title: '德国（CE + MDR）',
          badge: '高毛利',
          recommended: true,
          summary: '准入周期长但粘性高',
          actionLabel: '优先攻德国',
          payload: { countryCode: 'DE' },
        },
        {
          key: 'my',
          title: '马来西亚（MDA）',
          badge: '首单快',
          summary: '英语沟通顺畅',
          actionLabel: '优先攻马来',
          payload: { countryCode: 'MY' },
        },
      ],
      criteria: [
        { key: 'cycle', label: '认证周期', values: { de: '6–9 个月', my: '2–3 个月' }, highlightOptionKey: 'my' },
        { key: 'margin', label: '预期毛利', values: { de: '38%', my: '26%' }, highlightOptionKey: 'de' },
      ],
    });
    const text = textOf(view.container);
    expect(text).toContain('欧盟与东南亚认证准入方案对比');
    expect(text).toContain('推荐');
    expect(text).toContain('高毛利');
    const pickBtn = [...view.container.querySelectorAll('button')].find((b) => b.textContent?.includes('优先攻德国'));
    await click(pickBtn);
    expect(view.actions[0]).toMatchObject({
      action: 'agent-choice',
      payload: { choiceKey: 'de', choiceLabel: '德国（CE + MDR）', countryCode: 'DE' },
    });
    expect(textOf(view.container)).toContain('已选定');
    await view.unmount();
  });

  it('ChartBlock：支持 horizontal_bar / bar / line / radar 四种纯 SVG 图表渲染', async () => {
    const types = ['horizontal_bar', 'bar', 'line', 'radar'] as const;
    for (const chartType of types) {
      const view = await renderBlock('ChartBlock', {
        title: `测试图表 · ${chartType}`,
        subtitle: '单位：分',
        chartType,
        unit: '分',
        primaryLegend: '本企业',
        secondaryLegend: '行业均值',
        maxValue: 100,
        series: [
          { label: '市场开拓', value: 78, secondaryValue: 65, highlight: true },
          { label: '产品适贸', value: 84, secondaryValue: 70 },
          { label: '交付履约', value: 62, secondaryValue: 68 },
          { label: '合规风控', value: 74, secondaryValue: 60 },
        ],
      });
      const text = textOf(view.container);
      expect(text).toContain(`测试图表 · ${chartType}`);
      expect(text).toContain('市场开拓');
      expect(text).toContain('本企业');
      if (chartType !== 'horizontal_bar') {
        expect(view.container.querySelector('svg')).not.toBeNull();
      }
      await view.unmount();
    }
  });

  it('EditableTable：支持行内展示、新增空行并提交 agent-table-submit 回执', async () => {
    const view = await renderBlock('EditableTable', {
      title: '批量核对询盘型号与出厂底价',
      subtitle: '请核对 USD 单价与起订量',
      allowAddRow: true,
      submitAction: 'agent-table-submit',
      submitLabel: '确认并回传报价表',
      contextPayload: { customerName: 'Nordic Grid AB' },
      columns: [
        { key: 'sku', title: '型号', editable: false },
        { key: 'price', title: '底价(USD)', editable: true, type: 'number' },
        {
          key: 'term',
          title: '条款',
          editable: true,
          type: 'select',
          options: [
            { value: 'FOB', label: 'FOB' },
            { value: 'CIF', label: 'CIF' },
          ],
        },
        { key: 'ready', title: '现货', editable: true, type: 'checkbox' },
      ],
      rows: [{ sku: 'U160BL', price: 24.5, term: 'FOB', ready: true }],
    });
    expect(textOf(view.container)).toContain('批量核对询盘型号与出厂底价');
    const addBtn = [...view.container.querySelectorAll('button')].find((b) => b.textContent?.includes('新增一行'));
    await click(addBtn);
    expect(view.container.querySelectorAll('tbody tr').length).toBe(2);
    const submitBtn = [...view.container.querySelectorAll('button')].find((b) => b.textContent?.includes('确认并回传报价表'));
    await click(submitBtn);
    expect(view.actions[0]).toMatchObject({
      action: 'agent-table-submit',
      payload: {
        title: '批量核对询盘型号与出厂底价',
        customerName: 'Nordic Grid AB',
      },
    });
    expect(textOf(view.container)).toContain('已确认并提交 2 行数据');
    await view.unmount();
  });

  it('SchemaForm：支持 description、multiselect 与结构化提交回执', async () => {
    const view = await renderBlock('SchemaForm', {
      title: '目标国准入自查表',
      description: '勾选已有证书，助手将自动匹配可直发国家。',
      submitAction: 'agent-form-submit',
      submitLabel: '提交给助手',
      contextPayload: { topic: 'cert_check' },
      fields: [
        {
          name: 'certs',
          label: '已有认证',
          type: 'multiselect',
          defaultValue: ['CE'],
          options: [
            { value: 'CE', label: '欧盟 CE' },
            { value: 'UL', label: '北美 UL' },
          ],
        },
        { name: 'moq', label: '起订量', type: 'number', defaultValue: 500 },
      ],
    });
    expect(textOf(view.container)).toContain('目标国准入自查表');
    expect(textOf(view.container)).toContain('勾选已有证书');
    const submitBtn = [...view.container.querySelectorAll('button')].find((b) => b.textContent?.includes('提交给助手'));
    await click(submitBtn);
    expect(view.actions[0]).toMatchObject({
      action: 'agent-form-submit',
      payload: {
        topic: 'cert_check',
        formTitle: '目标国准入自查表',
        certs: ['CE'],
        moq: 500,
      },
    });
    expect(textOf(view.container)).toContain('已提交');
    await view.unmount();
  });
});
