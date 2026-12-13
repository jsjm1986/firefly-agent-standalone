import { describe, it, expect, vi, beforeEach } from 'vitest';
import { validateUiBlock, type ProcurementWatch, type SupplyTrace } from '@firefly/shared';
import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { procurementWatches, prepareWatch, changeWatch } from '../src/workflows/procurement-watch.js';
import { customerDevelopment } from '../src/workflows/customer-development.js';

vi.mock('../src/workflows/procurement-watch.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/workflows/procurement-watch.js')>()),
  procurementWatches: vi.fn(),
  prepareWatch: vi.fn(),
  changeWatch: vi.fn(),
}));
vi.mock('../src/workflows/customer-development.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/workflows/customer-development.js')>()),
  customerDevelopment: vi.fn(),
}));

const reportId = '4959e93a-9ec1-4e11-b5ca-e197bb2f9da3';
const companyId = '66bd1696-c9ed-414d-b94d-21a9ebcb9772';
const ctx = {
  companyId,
  repository: {},
  principal: { userId: 'user', tenantId: 'tenant' },
  env: { MODEL_PROVIDER: 'fake' },
} as ServerToolContext;
const tools = new Map(createServerTools().map((t) => [t.name, t]));
const history = tools.get('procurement_buyer_history')!;
const execute = (input: unknown) => history.execute(ctx, history.inputSchema.parse(input));
const checkedAt = new Date().toISOString();
const evidence = {
  kind: 'CONTRACT' as const,
  date: '2025-09-01',
  country: 'BR',
  product: 'Bomba de água',
  url: 'https://gov.br/1',
  origin: 'PUBLIC' as const,
  scope: 'PRODUCT' as const,
  supplier: 'Seller Corporation',
  buyer: 'Águas São Paulo',
  ref: 'ABC-123',
};
const trace: SupplyTrace = {
  country: 'BR',
  reportId,
  product: '水泵',
  buyer: '',
  checkedAt,
  basis: 'HISTORY',
  demands: [],
  gaps: ['交易记录仅覆盖公开来源'],
  sources: [],
  candidates: Array.from({ length: 6 }, (_, i) => ({
    company: evidence.buyer + ' ' + i,
    companyId: 'AB-' + i,
    historyStatus: 'TRADE',
    priority: 'CHECK_FIRST',
    identityChecked: false,
    reason: '查到过往合同',
    next: '核对下一轮供应商准入',
    evidence: [],
    findings: [],
    purchases: {
      checkedAt,
      gaps: ['缺少到货确认'],
      rows: [
        { ...evidence, buyer: evidence.buyer + ' ' + i, ref: '待核材料', origin: 'DOCUMENT', date: '2026-03-01' },
        { ...evidence, buyer: evidence.buyer + ' ' + i },
      ],
    },
  })),
};
const watch: ProcurementWatch = {
  reportId,
  version: 1,
  product: trace.product,
  countries: ['BR'],
  status: 'COMPLETED',
  revision: 1,
  days: 1,
  completed: 1,
  nextAt: null,
  checkedAt,
  message: '已检查',
  gaps: ['缺少近期项目'],
  changes: [],
  signals: [],
  history: [trace, { ...trace, stale: true, candidates: [{ ...trace.candidates[0]!, company: 'EXPIRED BUYER' }] }],
};

describe('历史买家只读工具', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(procurementWatches).mockResolvedValue([watch]);
  });
  it('遵循会话企业边界，分页展示历史交易，排除过时快照，保留来源、缺口及下一步', async () => {
    expect(history).toMatchObject({ riskLevel: 'read', approval: 'never' });
    const result = await execute({ reportId, country: '巴西' });
    expect(procurementWatches).toHaveBeenCalledWith(ctx.repository, ctx.principal, companyId);
    expect(result.output).toMatchObject({
      total: 6,
      offset: 0,
      limit: 5,
      nextOffset: 5,
      staleExcluded: 1,
      filters: { reportId, country: 'BR' },
      gaps: expect.arrayContaining(['交易记录仅覆盖公开来源', '缺少近期项目']),
    });
    const rendered = JSON.stringify(result.output);
    expect(rendered).toContain('核对下一轮供应商准入');
    expect(rendered).toContain('ABC-123');
    expect(rendered).not.toContain('EXPIRED BUYER');
    expect(rendered).not.toContain('待核材料');
    expect(result.summary).toContain('不能证明当前在采');
    expect(validateUiBlock(result.ui![0]!)).toEqual({ ok: true });
    expect((await execute({ country: 'BR', offset: 5 })).output).toMatchObject({ nextOffset: null, items: [{ buyerId: 'AB-5' }] });
  });
  it('名称、登记号、国家和报告范围分别生效，不匹配时给可执行的导入指引', async () => {
    expect((await execute({ buyer: 'aguas sao paulo 2' })).output).toMatchObject({
      total: 1,
      items: [{ buyerId: 'AB-2', purchases: { total: 2 } }],
    });
    expect((await execute({ country: 'br', buyer: 'ab-4' })).output).toMatchObject({ total: 1, items: [{ buyerId: 'AB-4' }] });
    for (const input of [{ country: 'VN' }, { reportId: companyId }, { buyer: 'other' }]) {
      const result = await execute(input);
      expect(result.output).toMatchObject({ total: 0, items: [] });
      expect(result.summary).toContain('采购历史.csv');
      expect(result.summary).toContain('公开 HTTPS');
    }
    expect(history.inputSchema.safeParse({ offset: -2 }).success).toBe(false);
    expect(history.inputSchema.safeParse({ limit: 6 }).success).toBe(false);
    await expect(execute({ country: '不存在的国家' })).rejects.toMatchObject({ statusCode: 422 });
  });
  it('监测列表、监测变更和经营清单只展示历史概况，不带出大批单据', async () => {
    vi.mocked(changeWatch).mockResolvedValue(watch as never);
    vi.mocked(customerDevelopment).mockResolvedValue({ accounts: [], counts: {}, total: 0, signals: [], history: watch.history } as never);
    for (const name of ['procurement_watch_list', 'procurement_watch_change', 'customer_development']) {
      const result = await tools.get(name)!.execute(ctx, { action: 'start', reportId });
      const output = JSON.stringify(result.output);
      expect(output).toContain('historySummary');
      expect(output).not.toContain('ABC-123');
    }
  });
  it('仅传入明确选择的 Hunter 查询域名，审批披露外部服务和用量', async () => {
    const tool = tools.get('procurement_watch_change')!;
    vi.mocked(prepareWatch).mockResolvedValue(watch as never);
    const domains = ['partner.com'];
    const result = await tool.prepareApproval!(ctx, { action: 'start', reportId, directoryDomains: domains });
    expect(result.args).toMatchObject({ reportId, companyId, directoryDomains: domains });
    expect(result.userSummary).toMatch(/partner\.com.+Hunter.+可能消耗额度/);
    const plain = await tool.prepareApproval!(ctx, { action: 'start', reportId });
    expect(plain.userSummary).not.toContain('Hunter');
    expect(plain.args).not.toHaveProperty('directoryDomains');
    expect(plain.args).not.toHaveProperty('licensedMarkets');
    const shipments = await tool.prepareApproval!(ctx, { action: 'start', reportId, days: 1, licensedMarkets: ['BR'] });
    expect(shipments.args).toMatchObject({ reportId, licensedMarkets: ['BR'] });
    expect(shipments.userSummary).toMatch(/BR.+Panjiva.+消耗配额/);
  });
});
