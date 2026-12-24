/* 单证生成审批预演行为锁——确定性校验拦截必须在批准前上浮。
 * 活体实证病因：PACKING 件数/唛头/毛净重校验只在批准后执行时爆，
 * agent 每纠正一次白烧一次审批往返（三连拒才出单）——与报价盲批同源。
 * 本测试钉死：准备段与执行共用同一 prepareTradeDocumentData（反漂移），
 * 拦截文案在批准前可见，银行注入结果在批准前可见。 */
import { describe, expect, it, vi } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { createServerTools } from '../src/tools/index.js';
import { createTradeOrder, tradeOrderInput } from '../src/routes/trade-orders.js';
import { saveCompanyBank } from '../src/lib/company-bank.js';
import { savePriceCatalog } from '../src/workflows/autopilot.js';
import { loadEnv } from '../src/env.js';
import type { Principal } from '@firefly/shared';

const testEnv = loadEnv({
  ...process.env,
  NODE_ENV: 'test',
  STORAGE_BACKEND: 'memory',
  JWT_SECRET: 'doc-preview-test-secret-32-chars-ok!!',
  REDIS_URL: '',
  POSTGRES_URL: '',
  DATABASE_URL: '',
});

const principal: Principal = {
  tenantId: '11111111-1111-4111-8111-111111111999',
  userId: '22222222-2222-4222-8222-222222222999',
  email: 'owner@docpreview.test',
  role: 'OWNER',
};

async function setupFixture() {
  const repo = new MemoryRepository();
  const company = await repo.createCompany(principal, {
    displayName: '恒光单证',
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
  // 装箱/发票链路以真实出运凭据为前提—— fixture 补齐首批出运（与生产姿势一致）
  const { updateTradeOrder } = await import('../src/routes/trade-orders.js');
  await updateTradeOrder(repo, principal, company.id, order.id, {
    revision: order.revision,
    action: 'RECORD',
    entry: {
      type: 'SHIPMENT',
      reference: 'NGB-HAM-260120-A',
      occurredOn: '2026-12-24',
      final: false,
      items: [{ id: 'item-1', quantity: '1000' }],
    },
  });
  return { repo, company, customerId, ctx, tools, order, version };
}

const packingBody = (orderRef: string, overrides: Record<string, unknown> = {}) => ({
  type: 'PACKING',
  orderRef,
  shipmentRef: 'NGB-HAM-260120-A',
  packages: '20',
  grossKg: '840',
  netKg: '770',
  marks: 'LTK/PO/NGB/NO.1-20',
  terms: 'EXW 宁波',
  ...overrides,
});

describe('trade_document_create 审批前校验预演（拦截上浮根治）', () => {
  it('合规装箱单预演呈现件数毛净重与唛头，无拦截警告', async () => {
    const { ctx, tools } = await setupFixture();
    const doc = tools.find((t) => t.name === 'trade_document_create')!;
    const prepared = await doc.prepareApproval!(ctx, {
      companyId: ctx.companyId,
      ...packingBody('PO-LTK-2026-0847'),
    } as never);
    const summary = prepared?.userSummary ?? '';
    expect(summary).toContain('装箱单');
    expect(summary).toContain('件数 20');
    expect(summary).toContain('毛重 840kg');
    expect(summary).toContain('净重 770kg');
    expect(summary).toContain('LTK/PO/NGB/NO.1-20');
    expect(summary).not.toContain('确定性拦截');
  });

  it('件数写成叙事文本——预演即亮确定性拦截而非批准后空爆', async () => {
    const { ctx, tools } = await setupFixture();
    const doc = tools.find((t) => t.name === 'trade_document_create')!;
    const prepared = await doc.prepareApproval!(ctx, {
      companyId: ctx.companyId,
      ...packingBody('PO-LTK-2026-0847', { packages: '20 个木箱（每箱 50 件）' }),
    } as never);
    const summary = prepared?.userSummary ?? '';
    expect(summary).toContain('确定性拦截');
    expect(summary).toContain('请填写实际件数、唛头和正确的净重与毛重');
  });

  it('PI 无银行入参但企业档案已登记——预演呈现自动注入的收款账户', async () => {
    const { ctx, tools } = await setupFixture();
    await saveCompanyBank(ctx.repository, principal, ctx.companyId, {
      beneficiary: '宁波恒光精密机械有限公司',
      bankName: '中国银行宁波分行',
      swift: 'BKCHCNBJ910',
      account: '376658898866',
    });
    const doc = tools.find((t) => t.name === 'trade_document_create')!;
    const prepared = await doc.prepareApproval!(ctx, {
      companyId: ctx.companyId,
      type: 'PI',
      terms: 'EXW 宁波；30% 定金',
    } as never);
    const summary = prepared?.userSummary ?? '';
    expect(summary).toContain('自动注入');
    expect(summary).toContain('宁波恒光精密机械有限公司');
    expect(summary).not.toContain('确定性拦截');
  });

  it('PI 无银行且无企业档案——预演亮 BANK_REQUIRED 拦截，指引补录路径', async () => {
    const { ctx, tools } = await setupFixture();
    const doc = tools.find((t) => t.name === 'trade_document_create')!;
    const prepared = await doc.prepareApproval!(ctx, {
      companyId: ctx.companyId,
      type: 'PI',
      terms: 'EXW 宁波',
    } as never);
    const summary = prepared?.userSummary ?? '';
    expect(summary).toContain('确定性拦截');
    expect(summary).toContain('收款银行账户');
    expect(summary).toContain('登记企业收款账户');
  });
});
