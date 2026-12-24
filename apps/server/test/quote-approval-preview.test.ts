import { describe, expect, it, vi } from 'vitest';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { createServerTools } from '../src/tools/index.js';
import { savePriceCatalog } from '../src/workflows/autopilot.js';
import { loadEnv } from '../src/env.js';
import type { Principal } from '@firefly/shared';

const testEnv = loadEnv({
  ...process.env,
  NODE_ENV: 'test',
  STORAGE_BACKEND: 'memory',
  JWT_SECRET: 'quote-preview-test-secret-32-chars-ok',
  REDIS_URL: '',
  POSTGRES_URL: '',
  DATABASE_URL: '',
});

const principal: Principal = {
  tenantId: '11111111-1111-4111-8111-111111111777',
  userId: '22222222-2222-4222-8222-222222222777',
  email: 'owner@quotepreview.test',
  role: 'OWNER',
};

async function setupFixture() {
  const repo = new MemoryRepository();
  const company = await repo.createCompany(principal, {
    displayName: '恒光预览',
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
  return { repo, company, customerId, ctx };
}

const quoteInput = (customerId: string) => ({
  customerId,
  term: 'EXW' as const,
  currency: 'USD' as const,
  packingIncluded: true,
  goods: [{ description: '精密轴', quantity: 2000, unit: 'pcs', unitCost: 8.5 }],
  marginPct: 18,
  payment: '30% T/T 预付 + 70% 发货前付清',
  leadTime: '25 天',
  loadingPort: '浙江省宁波市北仑区工厂',
  notes: '测试报价',
});

describe('quote_create_or_update 审批前价格预演（盲批根治）', () => {
  it('批准前 userSummary 呈现确定性引擎试算的单价与合计', async () => {
    const { ctx, customerId } = await setupFixture();
    const tools = createServerTools();
    const quote = tools.find((t) => t.name === 'quote_create_or_update')!;
    expect(quote.prepareApproval).toBeDefined();

    const prepared = await quote.prepareApproval!(ctx, quoteInput(customerId));
    const summary = prepared?.userSummary ?? '';
    // 售价口径毛利：8.5 / (1 - 0.18) = 10.365855
    expect(summary).toContain('10.365855');
    // 合计 10.365855 × 2000 = 20,731.71（千分位格式化）
    expect(summary).toContain('20,731.71');
    expect(summary).toContain('精密轴');
    expect(summary).toContain('正式报价试算');
    expect(summary).toContain('宁波恒光精密机械有限公司');
  });

  it('反漂移不变式：预演数字与批准后正式生成的版本分文不差', async () => {
    const { ctx, customerId } = await setupFixture();
    const tools = createServerTools();
    const quote = tools.find((t) => t.name === 'quote_create_or_update')!;

    const prepared = await quote.prepareApproval!(ctx, quoteInput(customerId));
    const summary = prepared?.userSummary ?? '';
    expect(summary).toContain('20,731.71');

    const input = quoteInput(customerId);
    const result = await quote.execute!(ctx as never, input as never);
    const version = (result.output as { version: Record<string, unknown> }).version;
    // 版本行与快照两种形态兼容：QuoteSnapshot.result 是确定性引擎核算结果
    const evaluation = (version['result'] ?? (version['snapshot'] as Record<string, unknown> | undefined)?.['result'] ?? {}) as {
      computedTotal?: string;
      items?: Array<{ unitPrice?: string }>;
    };
    expect(evaluation.computedTotal?.replace(/,/g, '')).toBe('20731.71');
    expect(evaluation.items?.[0]?.unitPrice).toBe('10.365855');
  });

  it('入参不完整时校验错误在审批创建前原样上浮（提前一轮往返）', async () => {
    const { ctx, customerId } = await setupFixture();
    const tools = createServerTools();
    const quote = tools.find((t) => t.name === 'quote_create_or_update')!;
    // 缺货物明细时构建器在审批创建前即拒绝——marginPct 有目录兜底属正确产品行为
    const badInput = { ...quoteInput(customerId), goods: undefined };
    await expect(quote.prepareApproval!(ctx, badInput)).rejects.toMatchObject({ code: 'QUOTE_GOODS_REQUIRED' });
  });

  it('幂等参数透传：approval args 保留原入参供批准后重放', async () => {
    const { ctx, customerId, company } = await setupFixture();
    const tools = createServerTools();
    const quote = tools.find((t) => t.name === 'quote_create_or_update')!;
    const prepared = await quote.prepareApproval!(ctx, quoteInput(customerId));
    expect(prepared?.args).toMatchObject({ companyId: company.id, customerId, marginPct: 18 });
  });
});
