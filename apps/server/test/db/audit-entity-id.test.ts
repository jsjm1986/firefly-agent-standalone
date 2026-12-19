import { approvedMarketFixture } from '../verified-fixture.js';
/**
 * 审计 entity_id 修复的真实 Postgres 集成验证（冒烟 P1 回归）。
 *
 * 背景：audit_events.entity_id 是 uuid 列。修复前 buyer_review_upsert /
 * target_market_set_status / integration_register 把复合键/文本键
 * （jobId:leadId、reportId:countryCode、provider 名）写入 entity_id，
 * PG 类型错误导致工作区记录已更新而审计 500 的部分写入。
 *
 * 本文件用真实 PostgresRepository 直接执行三个写工具，断言：
 * 1. 工具整体 resolve（修复前在 appendAudit 处抛错）；
 * 2. 审计行 entity_id 是真实 uuid（买家复核写候选 lead 主键——与 routes 层
 *    upsert-buyer-review 语义一致；目标市场/集成注册写工作区记录 id）；
 * 3. 复合键/文本键完整保留在 after_json 明细中。
 *
 * 数据库不可达时整文件 skip（不假装通过）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeModelGateway } from '@firefly/domain';
import { runMigrations } from '../../src/db/migrate.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import type { Principal } from '../../src/db/types.js';
import { createServerTools, type ServerToolContext } from '../../src/tools/index.js';
import { createMemoryMeteringStore } from '../../src/model/metering.js';
import { MemoryWorkflowRunner } from '../../src/workflows/runner.js';
import { testEnv } from '../../src/env.js';

const BASE_URL = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../infra/migrations');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function canConnect(url: string): Promise<boolean> {
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

const reachable = await canConnect(BASE_URL);

describe.skipIf(!reachable)('审计 entity_id 修复 · 真实 Postgres 集成', () => {
  let repo: PostgresRepository;
  let principal: Principal;
  let ctx: ServerToolContext;
  const tools = new Map(createServerTools().map((tool) => [tool.name, tool] as const));

  beforeAll(async () => {
    repo = new PostgresRepository(BASE_URL);
    const pool = new Pool({ connectionString: BASE_URL, max: 1 });
    await runMigrations(pool, MIGRATIONS_DIR);
    await pool.end();
    principal = { tenantId: randomUUID(), userId: randomUUID(), email: `audit-${randomUUID()}@example.com`, role: 'OWNER' };
    await repo.bootstrapPrincipal(principal, '审计集成测试租户');
    ctx = {
      principal,
      env: testEnv(),
      repository: repo,
      metering: createMemoryMeteringStore(),
      workflowRunner: new MemoryWorkflowRunner(),
      modelGateway: new FakeModelGateway(),
    };
  }, 60000);

  afterAll(async () => {
    await repo?.close();
  });

  it('buyer_review_upsert：复合键不再写入 entity_id，审计落库成功且明细完整', async () => {
    const company = await repo.createCompany(principal, { legalName: '审计买家复核测试公司', displayName: '审计测试' });
    const { profile } = await repo.createProfile(principal, {
      companyId: company.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      profile: {},
      claims: [],
    });
    const { analysis } = await repo.createMarketAnalysis(principal, {
      companyId: company.id,
      profileVersionId: profile.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      scope: { countries: ['DE'] },
      analysis: {},
      evidence: [],
    });
    const { job, leads } = await repo.createDiscoveryJob(principal, {
      companyId: company.id,
      marketAnalysisId: analysis.id,
      mode: 'ICP',
      criteria: {},
      targetCount: 1,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      leads: [
        {
          legalName: 'Audit Buyer',
          domain: null,
          countryCode: 'DE',
          buyerType: '买方',
          fitScore: 90,
          intentScore: 70,
          reachabilityScore: 50,
          dedupeKey: randomUUID(),
          profile: {},
          evidence: [],
          contacts: [],
        },
      ],
    });
    const jobId = job.id;
    const leadId = leads[0]!.id;
    // 修复前：entityId = `${jobId}:${leadId}` 非 uuid，appendAudit 抛 PG 类型错误，工具整体 500。
    const result = await tools.get('buyer_review_upsert')!.execute(ctx, {
      companyId: company.id,
      jobId,
      leadId,
      state: 'DEFERRED',
      reason: '主体待核实',
    });
    const record = (result.output as { record: { id: string; recordKey: string } }).record;
    expect(UUID_RE.test(record.id)).toBe(true);

    const audits = await repo.listAudit(principal, 10);
    const audit = audits.find((row) => row.action === 'BUYER_REVIEW_UPDATED');
    expect(audit).toBeTruthy();
    // entityId 写候选 lead 真实主键（与 routes 层 upsert-buyer-review 对齐）；
    // zod 已保证 leadId 是 uuid 形状，不可能再触发 PG 类型错误。
    expect(audit?.entityId).toBe(leadId);
    expect(UUID_RE.test(audit?.entityId ?? '')).toBe(true);
    const after = audit?.after as Record<string, unknown>;
    expect(after['recordKey']).toBe(`${jobId}:${leadId}`);
    expect(after['recordId']).toBe(record.id);
    expect(after['jobId']).toBe(jobId);
    expect(after['leadId']).toBe(leadId);
    expect(after['state']).toBe('DEFERRED');
  });

  it('target_market_set_status：真实 recordKey 入 after 明细，entity_id 为记录 uuid', async () => {
    const company = await repo.createCompany(principal, { legalName: '审计目标市场测试公司', displayName: '审计市场' });
    const profile = await approvedMarketFixture(repo, principal, company.id);
    const market = await repo.createMarketAnalysis(principal, {
      companyId: company.id,
      profileVersionId: profile.id,
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      scope: { countries: ['DE'], product: '玻璃绝缘子' },
      analysis: {},
      evidence: [],
    } as never);
    // 修复前：entityId = `${reportId}:DE` 非 uuid，appendAudit 抛错。
    const result = await tools.get('target_market_set_status')!.execute(ctx, {
      companyId: company.id,
      reportId: market.analysis.id,
      countryCode: 'DE',
      status: 'FOCUS',
    });
    const record = (result.output as { record: { id: string; recordKey: string } }).record;

    const audits = await repo.listAudit(principal, 10);
    const audit = audits.find((row) => row.action === 'TARGET_MARKET_UPDATED');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(record.id);
    expect(UUID_RE.test(audit?.entityId ?? '')).toBe(true);
    const after = audit?.after as Record<string, unknown>;
    expect(after['recordKey']).toBe(record.recordKey);
    expect(after['legacyLookupKey']).toBe(`${market.analysis.id}:DE`);
    expect(after['countryCode']).toBe('DE');
  });

  it('integration_register：provider 文本键不再写入 entity_id', async () => {
    const company = await repo.createCompany(principal, { legalName: '审计集成登记测试公司', displayName: '审计集成' });
    // 修复前：entityId = 'linkedin' 等文本键，同样非 uuid。
    const result = await tools.get('integration_register')!.execute(ctx, {
      companyId: company.id,
      provider: 'linkedin',
      prepared: true,
      accountId: 'acct-1',
    });
    const record = (result.output as { record: { id: string; recordKey: string } }).record;

    const audits = await repo.listAudit(principal, 10);
    const audit = audits.find((row) => row.action === 'INTEGRATION_REGISTERED');
    expect(audit).toBeTruthy();
    expect(audit?.entityId).toBe(record.id);
    expect(UUID_RE.test(audit?.entityId ?? '')).toBe(true);
    const after = audit?.after as Record<string, unknown>;
    expect(after['provider']).toBe('linkedin');
    expect(after['prepared']).toBe(true);
  });
});
