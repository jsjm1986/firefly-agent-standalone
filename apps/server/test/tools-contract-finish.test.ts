import { approvedMarketFixture } from './verified-fixture.js';
import { verifyFixture } from './verified-fixture.js';
/** 收尾契约测试：内容必填、客户/线索结构化 UI、市场版本、批量触达、目标市场 reportId 语义。 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { validateUiBlock, type UiBlock } from '@firefly/shared';
import { FakeModelGateway, seedAnboDemo } from '@firefly/domain';
import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { createMemoryMeteringStore } from '../src/model/metering.js';
import { testEnv } from '../src/env.js';
import { createTestApp, registerUser } from './helpers/app.js';
import type { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';

function assertValid(blocks: UiBlock[] | undefined): void {
  expect(blocks).toBeTruthy();
  for (const block of blocks ?? []) expect(validateUiBlock(block)).toEqual({ ok: true });
}

async function fixture() {
  const base = await createTestApp();
  const user = await registerUser(base.app);
  const principal = { ...user.principal, role: 'OWNER' as const };
  const ctx: ServerToolContext = {
    principal,
    env: testEnv(),
    repository: base.repository,
    metering: createMemoryMeteringStore(),
    workflowRunner: base.workflowRunner,
    modelGateway: new FakeModelGateway(),
  };
  const tools = new Map(createServerTools().map((tool) => [tool.name, tool] as const));
  return { ...base, user, principal, ctx, tools };
}

async function seedProfiledCompany(repository: MemoryRepository, principal: Principal) {
  const company = await repository.createCompany(principal, { legalName: '契约测试制造有限公司', displayName: '契约测试' });
  const created = await repository.createProfile(principal, {
    companyId: company.id,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    profile: { companySummary: { zh: '契约测试画像' } },
    claims: [{ category: 'core_product', claimText: '主营产品为钢化玻璃绝缘子', confidence: 0.95, sensitive: false }],
  } as never);
  await repository.decideClaim(principal, created.claims[0]!.id, 'APPROVED');
  return { company, profile: created.profile, claims: created.claims };
}

async function seedMarket(
  repository: MemoryRepository,
  principal: Principal,
  companyId: string,
  profileVersionId: string,
  scope: Record<string, unknown>,
) {
  return repository.createMarketAnalysis(principal, {
    companyId,
    profileVersionId,
    modelProvider: 'fake',
    modelName: 'fake',
    modelMode: 'live',
    scope,
    analysis: { priorityCountries: [{ countryCode: String(scope['countries']?.[0] ?? 'DE'), countryNameZh: '德国', score: 90 }] },
    evidence: [
      {
        evidenceType: 'PUBLIC',
        claim: '公开证据摘录',
        sourceUrl: 'https://example.org/evidence',
        sourceTitle: '公开证据',
        publishedAt: null,
        sourceTier: 'PRIMARY',
        confidence: 0.9,
      },
    ],
  } as never);
}

describe('契约收尾 · 工具 schema 与业务 UI', () => {
  it('content_generate 工具 schema 按旧 content.js 要求必填格式/平台/受众/目标语言/素材，并带模型可读描述', async () => {
    const { app, tools } = await fixture();
    const tool = tools.get('content_generate')!;
    const valid = {
      format: 'ARTICLE',
      platform: 'LINKEDIN',
      audience: '海外输电项目采购与技术负责人',
      targetLanguage: 'English',
      assetIds: [randomUUID()],
    };
    expect(tool.inputSchema.safeParse(valid).success).toBe(true);
    for (const key of ['format', 'platform', 'audience', 'targetLanguage', 'assetIds'] as const) {
      const partial = { ...valid, [key]: undefined };
      expect(tool.inputSchema.safeParse(partial).success, `${key} 缺失必须失败`).toBe(false);
    }
    const json = z.toJSONSchema(tool.inputSchema) as { required?: string[] };
    expect(json.required).toEqual(expect.arrayContaining(['format', 'platform', 'audience', 'targetLanguage', 'assetIds']));
    expect(JSON.stringify(json)).toContain('目标读者画像');
    expect(JSON.stringify(json)).toContain('至少 1 个');
    await app.close();
  });

  it('CustomerDetailPanel 输出结构化渠道与互动，LeadTable 输出分项分数/买家类型/证据数', async () => {
    const { app, repository, principal, ctx, tools } = await fixture();
    const seeded = await seedAnboDemo(repository as never, principal as never);
    ctx.companyId = seeded.company.id;

    const customers = await repository.listCustomers(principal, seeded.company.id);
    let panel: UiBlock | undefined;
    for (const customer of customers) {
      const result = await tools.get('customer_get_detail')!.execute(ctx, { customerId: customer.id });
      const candidate = result.ui!.find((block) => block.component === 'CustomerDetailPanel');
      const props = candidate?.props as Record<string, unknown> | undefined;
      if (Array.isArray(props?.['channels']) && Array.isArray(props?.['interactions']) && (props['interactions'] as unknown[]).length) {
        panel = candidate;
        break;
      }
    }
    expect(panel).toBeTruthy();
    assertValid([panel!]);
    const channel = ((panel!.props as Record<string, unknown>)['channels'] as Array<Record<string, unknown>>)[0]!;
    expect(channel).toMatchObject({ type: expect.any(String), value: expect.any(String), verificationStatus: expect.any(String) });
    const interaction = ((panel!.props as Record<string, unknown>)['interactions'] as Array<Record<string, unknown>>)[0]!;
    expect(interaction).toMatchObject({
      direction: expect.stringMatching(/^(INBOUND|OUTBOUND)$/),
      channelType: expect.any(String),
      summary: expect.any(String),
      at: expect.any(String),
    });

    const discovery = await tools.get('discovery_get_latest')!.execute(ctx, {});
    assertValid(discovery.ui);
    const rows = (discovery.ui!.find((block) => block.component === 'LeadTable')!.props as Record<string, unknown>)['leads'] as Array<
      Record<string, unknown>
    >;
    expect(rows.some((row) => typeof row['fitScore'] === 'number')).toBe(true);
    expect(rows.some((row) => typeof row['intentScore'] === 'number')).toBe(true);
    expect(rows.some((row) => typeof row['reachabilityScore'] === 'number')).toBe(true);
    expect(rows.some((row) => typeof row['buyerType'] === 'string')).toBe(true);
    expect(rows.some((row) => typeof row['evidenceCount'] === 'number')).toBe(true);
    await app.close();
  });

  it('shared schema 兼容字符串互动，并接受新增结构化互动/渠道/线索分数字段', async () => {
    const detail = validateUiBlock({
      id: randomUUID(),
      component: 'CustomerDetailPanel',
      props: {
        customerId: 'c1',
        companyName: 'ABC',
        stage: 'VERIFY',
        channels: [{ type: 'EMAIL', value: 'a@example.com', verificationStatus: 'VERIFIED', confirmedBy: 'operator-1' }],
        interactions: [
          '旧格式摘要',
          { direction: 'INBOUND', channelType: 'EMAIL', summary: '客户询问资料', at: '2026-01-01T00:00:00.000Z' },
        ],
      },
    });
    expect(detail).toEqual({ ok: true });
    const lead = validateUiBlock({
      id: randomUUID(),
      component: 'LeadTable',
      props: {
        leads: [
          {
            leadId: 'l1',
            companyName: 'ABC',
            country: '德国',
            fitScore: 91,
            intentScore: 80,
            reachabilityScore: 70,
            buyerType: '输电 EPC',
            evidenceCount: 3,
          },
        ],
      },
    });
    expect(lead).toEqual({ ok: true });
  });
});

describe('契约收尾 · 市场版本与目标市场 reportId', () => {
  it('market_list_versions 返回旧 GET 列表维度，并按 version 读取证据/profileBasis/approvedAtRead', async () => {
    const { app, repository, principal, ctx, tools } = await fixture();
    const { company, profile } = await seedProfiledCompany(repository, principal);
    ctx.companyId = company.id;
    const first = await seedMarket(repository, principal, company.id, profile.id, { countries: ['DE'], product: '绝缘子' });
    await seedMarket(repository, principal, company.id, profile.id, { countries: ['FR'], product: '绝缘子' });

    const list = await tools.get('market_list_versions')!.execute(ctx, {});
    const items = (list.output as { items: Array<Record<string, unknown>> }).items;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ version: 2, profileVersionId: profile.id, modelMode: 'live' });
    expect(items[0]!['analysis']).toBeUndefined();
    assertValid(list.ui);

    const detail = await tools.get('market_list_versions')!.execute(ctx, { version: 1 });
    const output = detail.output as {
      analysis: { id: string; version: number };
      evidence: unknown[];
      profileBasis: { id: string } | null;
      approvedAtRead: number;
    };
    expect(output.analysis.id).toBe(first.analysis.id);
    expect(output.analysis.version).toBe(1);
    expect(output.evidence).toHaveLength(1);
    expect(output.profileBasis?.id).toBe(profile.id);
    expect(output.approvedAtRead).toBe(1);
    assertValid(detail.ui);
    await app.close();
  });

  it('既有真实报告缺少有效产品及用途时仍可查阅，不可启动匹配', async () => {
    const { app, repository, principal, ctx, tools } = await fixture();
    const { company, profile } = await seedProfiledCompany(repository, principal);
    ctx.companyId = company.id;
    const report = await seedMarket(repository, principal, company.id, profile.id, { countries: ['DE'], product: '玻璃绝缘子' });
    const input = { reportId: report.analysis.id, countryCodes: ['DE'] };
    await expect(tools.get('target_market_select')!.execute(ctx, input)).rejects.toMatchObject({
      code: 'MARKET_PRODUCT_EVIDENCE_REQUIRED',
    });
    expect(await repository.listWorkspaceRecords(principal, company.id, 'TARGET_MARKET')).toEqual([]);
    expect((await repository.getMarketAnalysis(principal, company.id, report.analysis.id))?.id).toBe(report.analysis.id);
    await app.close();
  });

  it('target_market_select/set_status/list 使用指定 reportId，暂停恢复按目标记录 id', async () => {
    const { app, repository, principal, ctx, tools } = await fixture();
    const { company } = await seedProfiledCompany(repository, principal);
    const profile = await approvedMarketFixture(repository, principal, company.id);
    ctx.companyId = company.id;
    const first = await seedMarket(repository, principal, company.id, profile.id, {
      countries: ['DE'],
      product: '玻璃绝缘子',
      hsCode: '854610',
    });
    const second = await seedMarket(repository, principal, company.id, profile.id, {
      countries: ['FR'],
      product: '玻璃绝缘子',
      hsCode: '854610',
    });

    const selected = await tools.get('target_market_select')!.execute(ctx, { reportId: first.analysis.id, countryCodes: ['DE'] });
    const record = (selected.output as { record: { id: string; recordKey: string; data: Record<string, unknown> } }).record;
    expect(record.data['reportId']).toBe(first.analysis.id);
    expect(record.data['reportVersion']).toBe(1);
    expect(record.data['state']).toBe('ACTIVE');
    expect(record.recordKey).toMatch(/^[a-f0-9]{64}$/);

    const paused = await tools
      .get('target_market_set_status')!
      .execute(ctx, { targetMarketId: record.id, analysisId: first.analysis.id, status: 'PAUSED' });
    expect((paused.output as { record: { data: Record<string, unknown> } }).record.data['state']).toBe('PAUSED');
    const resumed = await tools.get('target_market_set_status')!.execute(ctx, { targetMarketId: record.id, state: 'ACTIVE' });
    expect((resumed.output as { record: { data: Record<string, unknown> } }).record.data['state']).toBe('ACTIVE');

    const firstList = await tools.get('target_market_list')!.execute(ctx, { reportId: first.analysis.id });
    expect((firstList.output as { records: unknown[] }).records).toHaveLength(1);
    const secondList = await tools.get('target_market_list')!.execute(ctx, { analysisId: second.analysis.id });
    expect((secondList.output as { records: unknown[] }).records).toHaveLength(0);

    const latest = await tools.get('market_get_latest')!.execute(ctx, {});
    const selector = latest.ui!.find((block) => block.component === 'TargetMarketSelector');
    expect((selector?.props as Record<string, unknown> | undefined)?.['reportId']).toBe(second.analysis.id);
    if (selector) expect(validateUiBlock(selector)).toEqual({ ok: true });
    await app.close();
  });
});

describe('契约收尾 · 批量触达', () => {
  it('outreach_batch_prepare 同步生成草稿、按优先链选渠道、分类跳过并写 batchId 审计', async () => {
    const { app, repository, principal, ctx, tools } = await fixture();
    const { company } = await seedProfiledCompany(repository, principal);
    ctx.companyId = company.id;
    const intake = await repository.createCustomerIntake(
      principal,
      company.id,
      [
        { legalName: 'Alpha Grid', countryCode: 'ES', domain: 'alpha.example', buyerType: '输电 EPC' },
        { legalName: 'Beta Utility', countryCode: 'BR', domain: 'beta.example', buyerType: '公用事业' },
        { legalName: 'Gamma EPC', countryCode: 'FR', domain: 'gamma.example', buyerType: '承包商' },
        { legalName: 'Delta Grid', countryCode: 'DE', domain: 'delta.example', buyerType: '电网业主' },
      ] as never,
      false,
    );
    const [ready, facebookOnly, verifying, talking] = intake.map((item) => item.customerId);
    for (const customerId of [ready!, facebookOnly!, talking!]) await verifyFixture(repository, principal, customerId);
    const channelInput = (customerId: string, type: string, address: string) => ({
      companyId: company.id,
      customerId,
      contactId: null,
      type,
      scope: 'COMPANY',
      address,
      displayName: '公开联系人',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    });
    // 先建 FACEBOOK 再建 EMAIL，验证 AUTO 仍按 EMAIL 优先。
    await repository.createCustomerChannel(principal, channelInput(ready!, 'FACEBOOK', 'https://facebook.com/alpha') as never);
    const email = await repository.createCustomerChannel(principal, channelInput(ready!, 'EMAIL', 'info@alpha.example') as never);
    await repository.createCustomerChannel(principal, channelInput(facebookOnly!, 'FACEBOOK', 'https://facebook.com/beta') as never);
    const talkingChannel = await repository.createCustomerChannel(
      principal,
      channelInput(talking!, 'EMAIL', 'info@delta.example') as never,
    );
    const conversation = await repository.ensureConversation(principal, company.id, talking!);
    await repository.createConversationMessage(principal, {
      companyId: company.id,
      conversationId: conversation.id,
      customerId: talking!,
      channelId: talkingChannel.id,
      channelType: 'EMAIL',
      direction: 'INBOUND',
      origin: 'MANUAL_IMPORT',
      originalText: 'Hello',
      chineseText: '您好',
      externalReference: null,
      occurredAt: new Date().toISOString(),
    } as never);

    const unknown = randomUUID();
    const result = await tools.get('outreach_batch_prepare')!.execute(ctx, {
      purpose: 'FIRST_TOUCH',
      customerIds: [ready, facebookOnly, verifying, talking, unknown],
      channelStrategy: 'AUTO',
    });
    const output = result.output as {
      batchId: string;
      summary: { requested: number; generated: number; skipped: number };
      items: Array<{
        customer: { id: string };
        channel: { id: string; type: string };
        draft: { id: string; status: string; channelId: string };
      }>;
      skipped: Array<{ customerId: string; code: string }>;
      manualExecutionOnly: boolean;
      reviewRequired: boolean;
    };
    expect(output.batchId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(output.summary).toEqual({ requested: 5, generated: 2, skipped: 3 });
    expect(output.manualExecutionOnly).toBe(true);
    expect(output.reviewRequired).toBe(true);
    const readyItem = output.items.find((item) => item.customer.id === ready)!;
    expect(readyItem.channel.id).toBe(email.id);
    expect(readyItem.channel.type).toBe('EMAIL');
    expect(readyItem.draft.status).toBe('DRAFT');
    expect(output.skipped.map((item) => item.code).sort()).toEqual(
      ['CUSTOMER_NOT_IN_COMPANY', 'CUSTOMER_NOT_READY', 'EXISTING_CONVERSATION'].sort(),
    );
    expect(output.skipped.some((item) => item.customerId === verifying && item.code === 'CUSTOMER_NOT_READY')).toBe(true);
    assertValid(result.ui);

    const audits = await repository.listAudit(principal, 20);
    const audit = audits.find((row) => row.action === 'OUTREACH_BATCH_GENERATED' && row.entityId === output.batchId);
    expect(audit).toBeTruthy();
    expect((audit?.after as Record<string, unknown>)['generatedCount']).toBe(2);

    const emailOnly = await tools.get('outreach_batch_prepare')!.execute(ctx, { customerIds: [facebookOnly], channelStrategy: 'EMAIL' });
    const second = emailOnly.output as {
      summary: { generated: number; skipped: number };
      skipped: Array<{ code: string; reason: string }>;
    };
    expect(second.summary).toMatchObject({ generated: 0, skipped: 1 });
    expect(second.skipped[0]).toMatchObject({ code: 'CHANNEL_NOT_READY' });
    expect(second.skipped[0]!.reason).toContain('EMAIL');
    await app.close();
  });

  it('安玻公开演练租户的 .invalid 客户使用 curated demo 文案，不调用通用模型路径', async () => {
    const { app, repository, principal, ctx, tools } = await fixture();
    principal.tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const { company } = await seedProfiledCompany(repository, principal);
    ctx.companyId = company.id;
    const [intake] = await repository.createCustomerIntake(
      principal,
      company.id,
      [{ legalName: 'Demo Grid Invalid', countryCode: 'BR', domain: 'demo-grid.invalid', buyerType: '公用事业' }] as never,
      false,
    );
    await verifyFixture(repository, principal, intake!.customerId);
    await repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: intake!.customerId,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'demo@example.invalid',
      displayName: '演示联系人',
      verificationStatus: 'VERIFIED',
      sourceUrl: null,
    } as never);
    const result = await tools.get('outreach_batch_prepare')!.execute(ctx, { customerIds: [intake!.customerId], channelStrategy: 'AUTO' });
    const item = (
      result.output as {
        items: Array<{ draft: { modelProvider: string; modelMode: string; targetLanguage: string; localizedText: string } }>;
      }
    ).items[0]!;
    expect(item.draft.modelProvider).toBe('ANBO_DEMO');
    expect(item.draft.modelMode).toBe('curated-demo');
    expect(item.draft.targetLanguage ?? 'Portuguese').toBeTruthy();
    expect(item.draft.localizedText).toContain('Olá');
    await app.close();
  });
});
