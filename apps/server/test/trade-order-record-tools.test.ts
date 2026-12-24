/* 扁平收款/出运录入工具行为锁——判别联合 RECORD 分支在实证中被模型持续绕开（选 SCHEDULE 叙事），
 * 扁平工具把高频正确动作做成无分支形状。本测试钉死：
 * 1. revision 由工具自读自算——agent 无需也不许传版本号（消除乐观锁脚踏）
 * 2. 款项/出运以结构化 entry 落库——只有结构化记录驱动核销与欠款计算
 * 3. 水单号幂等——重复提交同一参考号不重复入账 */
import { describe, expect, it, vi } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { createServerTools } from '../src/tools/index.js';
import { createTradeOrder, tradeOrderInput } from '../src/routes/trade-orders.js';
import { savePriceCatalog } from '../src/workflows/autopilot.js';
import { loadEnv } from '../src/env.js';
import type { Principal } from '@firefly/shared';

const testEnv = loadEnv({
  ...process.env,
  NODE_ENV: 'test',
  STORAGE_BACKEND: 'memory',
  JWT_SECRET: 'record-tools-test-secret-32-chars-ok!',
  REDIS_URL: '',
  POSTGRES_URL: '',
  DATABASE_URL: '',
});

const principal: Principal = {
  tenantId: '11111111-1111-4111-8111-111111111888',
  userId: '22222222-2222-4222-8222-222222222888',
  email: 'owner@recordtools.test',
  role: 'OWNER',
};

async function setupOrderFixture() {
  const repo = new MemoryRepository();
  const company = await repo.createCompany(principal, {
    displayName: '恒光录入',
    legalName: '宁波恒光精密机械有限公司',
    industry: 'CNC 精密加工',
  });
  const intake = await repo.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: 'LTK Lineartechnik Korb GmbH', countryCode: 'DE', domain: 'ltk.de' }],
    false,
  );
  const customerId = intake[0]!.customerId!;
  await repo.updateCustomer(principal, customerId, { status: 'READY_FOR_OUTREACH' });
  await repo.createCustomerChannel(principal, {
    companyId: company.id,
    customerId,
    contactId: null,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'thomas.weber@ltk.de',
    displayName: 'Thomas Weber',
    verificationStatus: 'VERIFIED',
  });
  await savePriceCatalog(repo, principal, company.id, [
    {
      id: 'shaft-1',
      productName: '精密轴',
      hsCode: '',
      currency: 'USD',
      unit: 'pcs',
      exwUnitPrice: '8.5',
      defaultMarginPct: '18',
      moq: 500,
      leadTime: '25 天',
      paymentTerms: '30% T/T 预付 + 70% 发货前付清',
      unitsPerPackage: 1,
      packageGrossKg: '',
      packageNetKg: '',
      packageCbm: '',
      packagingConfirmed: false,
      loadingPort: 'Ningbo',
      attachmentSourceIds: [],
    },
  ]);
  const ctx = {
    repository: repo,
    principal,
    companyId: company.id,
    threadId: 'thread-1',
    env: testEnv,
    latestUserText: async () => '',
    workflowRunner: {
      startWorkflow: vi.fn(async () => ({ runId: 'run-1', status: 'running' })),
    } as never,
  };
  const tools = createServerTools();
  const quote = tools.find((t) => t.name === 'quote_create_or_update')!;
  const quoteResult = await quote.execute!(
    ctx as never,
    {
      customerId,
      term: 'EXW',
      currency: 'USD',
      packingIncluded: true,
      goods: [{ description: '精密轴', quantity: 2000, unit: 'pcs', unitCost: 8.5 }],
      marginPct: 18,
      payment: '30% T/T 预付 + 70% 发货前付清',
      leadTime: '25 天',
      loadingPort: '浙江省宁波市北仑区工厂',
      notes: '测试报价',
    } as never,
  );
  const version = (quoteResult.output as { version: { id: string } }).version;
  const order = await createTradeOrder(
    repo,
    principal,
    company.id,
    tradeOrderInput.parse({
      quoteId: version.id,
      confirmation: 'signed',
      orderRef: 'PO-LTK-2026-0847',
      paymentDueAt: '2026-12-24',
      shipDueAt: '2027-01-20',
    }),
  );
  return { repo, company, customerId, ctx, tools, order };
}

/* 生产链 harness 在 execute 前以 inputSchema.safeParse 解析入参（runtime.ts L951/L1025）——
 * 测试镜像同一边界，否则绕过 transform 的调用不等于生产姿势。 */
const asProduction = async <T extends { inputSchema: { parse: (v: unknown) => unknown } }>(tool: T, input: unknown) =>
  tool.inputSchema.parse(input);

describe('trade_order_record_payment 扁平收款录入', () => {
  it('款项以结构化 PAYMENT entry 落库，revision 自读自算无需 agent 传参', async () => {
    const { ctx, order, tools } = await setupOrderFixture();
    const record = tools.find((t) => t.name === 'trade_order_record_payment')!;

    const result = await record.execute!(
      ctx as never,
      (await asProduction(record, {
        companyId: ctx.companyId,
        orderId: order.id,
        reference: 'TT202612240088',
        occurredOn: '2026-12-24',
        amount: '6219.51',
        reason: '30% 定金',
      })) as never,
    );
    const updated = result.output as {
      revision: number;
      entries: Array<{ type: string; amount?: string; reference: string; occurredOn: string }>;
    };
    expect(updated.entries).toHaveLength(1);
    expect(updated.entries[0]).toMatchObject({
      type: 'PAYMENT',
      amount: '6219.51',
      reference: 'TT202612240088',
      occurredOn: '2026-12-24',
    });
    // revision 递增——工具内部完成了版本接力，agent 全程未触碰版本号
    expect(updated.revision).toBeGreaterThan(order.revision);
  });

  it('同一水单号重复提交幂等——不重复入账', async () => {
    const { ctx, order, tools } = await setupOrderFixture();
    const record = tools.find((t) => t.name === 'trade_order_record_payment')!;
    const input = {
      companyId: ctx.companyId,
      orderId: order.id,
      reference: 'TT202612240088',
      occurredOn: '2026-12-24',
      amount: '6219.51',
    };
    await record.execute!(ctx as never, (await asProduction(record, input)) as never);
    const second = await record.execute!(ctx as never, (await asProduction(record, input)) as never);
    const entries = (second.output as { entries: unknown[] }).entries;
    expect(entries).toHaveLength(1);
  });

  it('不存在订单如实 404——不静默错记他单', async () => {
    const { ctx, tools } = await setupOrderFixture();
    const record = tools.find((t) => t.name === 'trade_order_record_payment')!;
    await expect(
      record.execute!(
        ctx as never,
        (await asProduction(record, {
          companyId: ctx.companyId,
          orderId: '99999999-9999-4999-8999-999999999999',
          reference: 'X',
          occurredOn: '2026-12-24',
          amount: '1',
        })) as never,
      ),
    ).rejects.toThrow();
  });
});

describe('trade_order_record_shipment 扁平出运录入', () => {
  it('分批出运以结构化 SHIPMENT entry 落库，final=false 表示非尾批', async () => {
    const { ctx, order, tools } = await setupOrderFixture();
    const record = tools.find((t) => t.name === 'trade_order_record_shipment')!;

    const result = await record.execute!(
      ctx as never,
      (await asProduction(record, {
        companyId: ctx.companyId,
        orderId: order.id,
        reference: 'NGB-HAM-260120-A',
        occurredOn: '2026-12-24',
        final: false,
        items: [{ id: 'item-1', quantity: 1000 }],
      })) as never,
    );
    const updated = result.output as {
      entries: Array<{ type: string; reference: string; final?: boolean; items?: Array<{ id: string; quantity: string }> }>;
    };
    expect(updated.entries).toHaveLength(1);
    expect(updated.entries[0]).toMatchObject({ type: 'SHIPMENT', reference: 'NGB-HAM-260120-A', final: false });
    expect(updated.entries[0]!.items).toHaveLength(1);
  });
});
