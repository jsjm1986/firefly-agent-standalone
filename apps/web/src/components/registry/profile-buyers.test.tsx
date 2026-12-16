// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { ProfileBuyerRoutes } from '../../pages/ProfileBuyerRoutes';

function Draft() {
  return <output>{useLocation().state?.prefill}</output>;
}
it('changes products, displays verification steps and opens only a scoped draft', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const el = document.createElement('main'),
    root = createRoot(el);
  document.body.appendChild(el);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <ProfileBuyerRoutes
            companyId="a"
            groups={[
              {
                product: '组件',
                ready: true,
                rows: [
                  {
                    product: '组件',
                    channel: '本地服务',
                    targets: ['调试企业'],
                    roles: ['交付经理'],
                    relationship: 'PARTNER',
                    cooperation: '联合交付',
                    priority: 'B',
                    basis: 'INFERRED',
                    rationale: '需要现场组装',
                    verify: '核对验收范围',
                  },
                ],
              },
              { product: '其他', ready: false, question: '谁会采购？', rows: [] },
            ]}
          />
          <Draft />
        </MemoryRouter>,
      ),
    );
    const select = el.querySelector('select')!;
    const choose = (value: string) =>
      act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    await choose('其他');
    expect(el.textContent).toContain('谁会采购');
    expect(el.textContent).not.toContain('调试企业');
    await choose('组件');
    await act(async () => el.querySelector('summary')!.click());
    expect(el.querySelector('details')?.open).toBe(true);
    expect(el.textContent).toContain('配套伙伴');
    expect(el.textContent).toContain('核对验收范围');
    await act(async () => el.querySelector('a')!.click());
    expect(el.querySelector('output')?.textContent).toContain('产品「组件」');
    expect(el.querySelector('output')?.textContent).toContain('不导入或联系客户');
  } finally {
    await act(async () => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  }
});
