// @vitest-environment jsdom
/**
 * 对话流与 Markdown 回归测试：
 * 1. Markdown 支持站内相对链接（/assessment?...）走 SPA 导航，拦截协议相对地址 //；
 * 2. MessageStream 将用户消息独立右置，将工具/UI/正文归入统一左侧助手回合（方案 B 严格时序），
 *    单回合仅展示一次头像与时间、中文工具名，且完整呈现长正文不截断。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntdApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { Markdown } from '../components/Markdown';
import { MessageStream } from './MessageStream';
import type { StreamItem } from './stream-reducer';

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
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Markdown 链接与排版', () => {
  it('正确渲染站内相对链接与外链，同时拒绝协议相对地址', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Markdown
            content={'[打开诊断报告](/assessment?company=c1&thread=t1)\n\n[官网](https://example.com)\n\n[危险链接](//evil.example/phish)'}
          />
        </MemoryRouter>,
      );
    });

    const links = [...container.querySelectorAll('a')];
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toBe('/assessment?company=c1&thread=t1');
    expect(links[0]?.getAttribute('target')).toBeNull();
    expect(links[1]?.getAttribute('href')).toBe('https://example.com');
    expect(links[1]?.getAttribute('target')).toBe('_blank');
    expect(container.textContent).toContain('[危险链接](//evil.example/phish)');

    await act(async () => root.unmount());
  });

  it('任务短号渲染为可点击引用，点击滚动定位到任务锚点并高亮', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    // 预埋任务卡锚点（id 前缀匹配 conversation-task-workflow-<runId>）
    const anchorEl = document.createElement('div');
    anchorEl.id = 'conversation-task-workflow-dc1765a8fullrunid';
    anchorEl.tabIndex = -1;
    let scrolled = false;
    anchorEl.scrollIntoView = () => {
      scrolled = true;
    };
    document.body.appendChild(anchorEl);

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Markdown content={'已完成首轮勘探，详情见任务 dc1765a8 的进度卡。另一个任务 abc123 不足八位不命中。'} />
        </MemoryRouter>,
      );
    });

    const ref = container.querySelector<HTMLButtonElement>('.md-task-ref');
    expect(ref).toBeTruthy();
    expect(ref?.textContent).toBe('任务 dc1765a8');
    // 不足 8 位 hex 的不渲染为引用
    expect(container.querySelectorAll('.md-task-ref')).toHaveLength(1);
    expect(container.textContent).toContain('任务 abc123 不足八位不命中');

    await act(async () => {
      ref?.click();
    });
    expect(scrolled).toBe(true);
    expect(anchorEl.classList.contains('md-task-ref-flash')).toBe(true);

    await act(async () => root.unmount());
  });

  it('任务短号未命中锚点时按钮呈现 miss 反馈而非静默', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <Markdown content={'后台仍在执行，见任务 ff001122。'} />
        </MemoryRouter>,
      );
    });
    const ref = container.querySelector<HTMLButtonElement>('.md-task-ref');
    expect(ref).toBeTruthy();
    await act(async () => {
      ref?.click();
    });
    expect(ref?.classList.contains('md-task-ref-miss')).toBe(true);
    await act(async () => root.unmount());
  });

  it('正确渲染 GFM 管道表格与引用块，不拼接成纯文本管道墙', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const md = [
      '| 能力 | 分数 | 判断 |',
      '|---|---|---|',
      '| 技术质量力 | 57 | **ISO 9001** 已齐备 |',
      '| 市场开拓力 | 40 | 尚无海外客户 |',
      '',
      '可以回复我：',
      '> 「我有产品规格书，帮我补进企业资料」',
    ].join('\n');

    await act(async () => {
      root.render(
        <MemoryRouter>
          <Markdown content={md} />
        </MemoryRouter>,
      );
    });

    const ths = [...container.querySelectorAll('table.md-table th')].map((el) => el.textContent);
    const rows = container.querySelectorAll('table.md-table tbody tr');
    const quote = container.querySelector('blockquote.md-quote');
    expect(ths).toEqual(['能力', '分数', '判断']);
    expect(rows).toHaveLength(2);
    expect(container.querySelector('table.md-table strong')?.textContent).toBe('ISO 9001');
    expect(quote?.textContent).toContain('我有产品规格书');
    expect(container.textContent).not.toContain('|---|---|---|');

    await act(async () => root.unmount());
  });
});

describe('MessageStream 方案 B 回合归并', () => {
  it('旧回合报错不会重试新消息，同一错误只展示一次', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const items: StreamItem[] = [
      { kind: 'user', key: 'a', content: '旧问题', steer: false },
      { kind: 'error', key: 'e1', message: '历史失败', code: 'CHAT_PROVIDER_ERROR' },
      { kind: 'user', key: 'b', content: '新问题', steer: false },
      { kind: 'error', key: 'e2', message: '模型服务暂时不可用', code: 'CHAT_PROVIDER_ERROR' },
      { kind: 'error', key: 'e3', message: '新问题失败', code: 'CHAT_PROVIDER_ERROR' },
    ];
    const render = async () =>
      act(async () =>
        root.render(
          <MemoryRouter>
            <AntdApp>
              <MessageStream
                items={[...items]}
                threadId="test"
                dispatchAction={async () => true}
                onApprovalDecided={() => undefined}
                onRetryLast={() => undefined}
              />
            </AntdApp>
          </MemoryRouter>,
        ),
      );
    await render();
    expect(host.querySelectorAll('.stream-error-note')).toHaveLength(2);
    expect(host.querySelectorAll('.stream-error-note button')).toHaveLength(1);
    expect(host.querySelector('.stream-error-note button')?.closest('section')?.textContent).toContain('新问题失败');
    items.push({ kind: 'agent', key: 'reply', messageId: 'reply', content: '已完成', streaming: false });
    await render();
    expect(host.querySelector('.stream-error-note button')).toBeNull();
    await act(async () => root.unmount());
  });
  it('右置用户消息、合并助手回合、保留时序、显示中文工具名且不截断长回复', async () => {
    const longReply = '## 核心结论\n\n' + '- **结论要点**：企业已具备出口基础，可先采用外综服模式完成首单闭环。\n'.repeat(12);
    const items: StreamItem[] = [
      { kind: 'user', key: 'user:1', content: '查看最新的企业外贸能力评估报告', steer: false, time: '2026-12-13T03:21:00.000Z' },
      {
        kind: 'tool',
        key: 'tool:1',
        toolCallId: '1',
        tool: 'trade_assessment_get',
        argsSummary: '',
        state: 'ok',
        summary: '已读取评估报告 V2',
        time: '2026-12-13T03:21:01.000Z',
      },
      {
        kind: 'ui',
        key: 'block:b1',
        blockId: 'b1',
        block: { id: 'b1', component: 'MarkdownText', props: { content: '[打开完整报告](/assessment?company=c1)' } },
        time: '2026-12-13T03:21:02.000Z',
      },
      {
        kind: 'agent',
        key: 'agent:1',
        messageId: '1',
        content: longReply,
        streaming: false,
        time: '2026-12-13T03:21:03.000Z',
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AntdApp>
            <MessageStream items={items} threadId="t1" dispatchAction={async () => true} onApprovalDecided={() => undefined} />
          </AntdApp>
        </MemoryRouter>,
      );
    });

    expect(container.querySelectorAll('.turn-user')).toHaveLength(1);
    expect(container.querySelectorAll('.turn-assistant')).toHaveLength(1);
    // 助手回合只显示 1 个头像和 1 个时间，不重复贴满每个卡片
    expect(container.querySelectorAll('.turn-assistant .msg-avatar')).toHaveLength(1);
    expect(container.querySelectorAll('.turn-assistant .turn-time')).toHaveLength(1);
    // 工具条显示中文，不泄漏英文原名
    expect(container.textContent).toContain('查看外贸能力评估报告');
    expect(container.textContent).not.toContain('trade_assessment_get');
    // 严格保持方案 B 时序：toolGroup → ui → agent
    const entries = [...container.querySelectorAll('.turn-assistant-body > .turn-entry')].map((el) => el.className);
    expect(entries).toEqual(['turn-entry turn-entry-toolGroup', 'turn-entry turn-entry-ui', 'turn-entry turn-entry-agent']);
    // 站内链接可点击；仅含 MarkdownText 链接块（无结构化数据卡片）时，长正文默认完整展示不折叠
    expect(container.querySelector('a[href="/assessment?company=c1"]')).not.toBeNull();
    expect(container.textContent).toContain('核心结论');
    expect(container.querySelector('.msg-agent-toggle')).toBeNull();
    expect(container.textContent).not.toContain('卷宗索引');

    await act(async () => root.unmount());
  });

  it('同回合已渲染结构化 AI2UI 卡片时，伴随长文字默认折叠预览，支持一键展开与收起', async () => {
    const longCompanion = '## 详细文字解读\n\n' + '- **重点解读**：卡片已展示六维得分与核心堵点，这里仅作展开后的补充说明。\n'.repeat(8);
    const items: StreamItem[] = [
      { kind: 'user', key: 'user:2', content: '帮我做一次企业外贸能力评估', steer: false, time: '2026-12-13T03:25:00.000Z' },
      {
        kind: 'ui',
        key: 'block:m1',
        blockId: 'm1',
        block: {
          id: 'm1',
          component: 'MetricRow',
          props: { metrics: [{ label: '综合得分', value: '75 分' }] },
        },
        time: '2026-12-13T03:25:01.000Z',
      },
      {
        kind: 'agent',
        key: 'agent:2',
        messageId: '2',
        content: longCompanion,
        streaming: false,
        time: '2026-12-13T03:25:02.000Z',
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AntdApp>
            <MessageStream items={items} threadId="t2" dispatchAction={async () => true} onApprovalDecided={() => undefined} />
          </AntdApp>
        </MemoryRouter>,
      );
    });

    const toggle = container.querySelector('button.msg-agent-toggle') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toContain('展开文字解读');
    expect(container.querySelector('.msg-agent-folded .msg-agent-preview')).not.toBeNull();

    await act(async () => {
      toggle?.click();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(toggle?.textContent).toContain('收起文字解读');
    expect(container.querySelector('.msg-agent-folded')).toBeNull();

    await act(async () => {
      toggle?.click();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');

    await act(async () => root.unmount());
  });

  it('渲染上下文压缩检查点分隔条，默认收起前情记忆，点击可展开查看摘要', async () => {
    const items: StreamItem[] = [
      { kind: 'user', key: 'user:10', content: '先看马来西亚市场', steer: false, time: '2026-12-13T03:00:00.000Z' },
      { kind: 'agent', key: 'agent:10', messageId: '10', content: '已确认马来西亚作为优先开发市场。', streaming: false },
      {
        kind: 'checkpoint',
        key: 'checkpoint:2',
        coveredThroughSeq: 2,
        summary: '- 已确定主攻马来西亚电力 EPC 客户\n- 邮件语气保持简洁专业',
        compactedTurns: 1,
        mode: 'manual',
        time: '2026-12-13T03:10:00.000Z',
      },
      { kind: 'user', key: 'user:11', content: '开始录入产品底价', steer: false, time: '2026-12-13T03:11:00.000Z' },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AntdApp>
            <MessageStream items={items} threadId="t3" dispatchAction={async () => true} onApprovalDecided={() => undefined} />
          </AntdApp>
        </MemoryRouter>,
      );
    });

    const pill = container.querySelector('button.stream-checkpoint-pill') as HTMLButtonElement | null;
    expect(pill).not.toBeNull();
    expect(pill?.getAttribute('aria-expanded')).toBe('false');
    expect(pill?.textContent).toContain('已整理前情（涵盖此前 1 轮）· 新话题起点');
    expect(container.querySelector('.stream-checkpoint-body')).toBeNull();

    await act(async () => {
      pill?.click();
    });
    expect(pill?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.stream-checkpoint-body')?.textContent).toContain('主攻马来西亚电力 EPC 客户');

    await act(async () => root.unmount());
  });

  it('渲染后台主动汇报卡片（Announce），支持点击在当前对话中立即处理', async () => {
    const triggered: string[] = [];
    const items: StreamItem[] = [
      {
        kind: 'announce',
        key: 'announce:a1',
        announceId: 'a1',
        category: 'rfq',
        title: '收到真实客户询盘 · VoltGrid Power',
        summary: '买家询问 500 件 U120B 玻璃绝缘子 FOB 上海报价与交期。',
        actionPrompt: '帮我查看并处理客户「VoltGrid Power」刚发来的询盘',
        link: '/inbox?company=c1',
        time: '2026-12-13T05:10:00.000Z',
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AntdApp>
            <MessageStream
              items={items}
              threadId="t4"
              dispatchAction={async () => true}
              onApprovalDecided={() => undefined}
              onQuickPrompt={(prompt) => triggered.push(prompt)}
            />
          </AntdApp>
        </MemoryRouter>,
      );
    });

    const card = container.querySelector('.stream-announce-urgent');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('新询盘提醒');
    expect(card?.textContent).toContain('VoltGrid Power');
    const actionBtn = card?.querySelector('button.rg-btn-primary') as HTMLButtonElement | null;
    expect(actionBtn).not.toBeNull();
    await act(async () => {
      actionBtn?.click();
    });
    expect(triggered).toEqual(['帮我查看并处理客户「VoltGrid Power」刚发来的询盘']);

    await act(async () => root.unmount());
  });
});
