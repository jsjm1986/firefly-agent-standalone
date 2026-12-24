// @vitest-environment jsdom
/* 使用说明频道结构行为锁——说明书面向非技术企业用户，其承诺必须与系统行为一致。
 * 锁定：七章齐备 / 实战六式卡全数在册 / FAQ 覆盖托管与触达护栏 /
 * 诚实口径（报价单≠发票、实收术语对齐 UI）不因后续编辑漂移。 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import GuidePage from '../../pages/GuidePage';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
if (!('IntersectionObserver' in globalThis)) {
  class IntersectionObserverMock {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as Record<string, unknown>)['IntersectionObserver'] = IntersectionObserverMock;
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

function render(): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(<GuidePage />));
  return host;
}

describe('使用说明频道结构', () => {
  it('七章导航齐备', () => {
    const el = render();
    const links = el.querySelectorAll('.gd-toc a');
    expect(links.length).toBe(7);
    const labels = Array.from(links).map((a) => a.textContent);
    for (const want of [
      '一分钟看懂',
      '开张前的准备',
      '日常怎么用',
      '做一单生意的全过程',
      '几件关于钱的要紧事',
      '各个页面是干什么的',
      '常见问题',
    ])
      expect(labels).toContain(want);
  });

  it('实战六式卡片全数在册', () => {
    const el = render();
    const moves = el.querySelectorAll('.gd-move');
    expect(moves.length).toBe(6);
    const text = el.textContent ?? '';
    for (const want of [
      '一句话交代一整件事',
      '一次布置几件事',
      '把客户的来信原样转给它',
      '看原因，补料，让它重来',
      '点拒绝，说结果不说过程',
      '拿不准就问它',
    ])
      expect(text).toContain(want);
  });

  it('FAQ 覆盖自动托管与触达护栏（真实使用困惑）', () => {
    const el = render();
    const faqs = el.querySelectorAll('details.gd-faq');
    expect(faqs.length).toBeGreaterThanOrEqual(12);
    const text = el.textContent ?? '';
    expect(text).toContain('自动托管');
    expect(text).toContain('先验人、再磨刀、后写信');
  });

  it('诚实口径不漂移：报价单≠发票，收款术语对齐 UI 实标', () => {
    const el = render();
    const text = el.textContent ?? '';
    // 批准前所见=正式报价单（发票按批次开，口径不同——曾混淆被校对修正）
    expect(text).toContain('跟正式报价单上的价钱一模一样');
    expect(text).not.toContain('跟最后开出去的发票上的价钱一模一样');
    // UI 实标为「实收/订单金额」与「已收齐」，禁用旧误称
    expect(text).toContain('实收');
    expect(text).toContain('已收齐');
    expect(text).not.toContain('已付清');
    // 伪规则禁令：系统没有「没有图纸不报价」硬规矩，手册不得虚构
    expect(text).not.toContain('没有图纸不报价');
  });
});
