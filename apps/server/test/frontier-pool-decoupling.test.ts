/**
 * 批次 A-1：候选操作与旧勘探图谱解耦（执行方案 4.1）。
 *
 * 故障原型：调查循环（investigate_register_candidate）登记的候选进 PROSPECT_POOL，
 * 但不创建 DISCOVERY_FRONTIER 图谱——用户对该候选深挖/入池/排除/恢复时
 * 一律 404 FRONTIER_NOT_FOUND：「找到了却无法继续」。
 *
 * 方案纪律：候选操作不得依赖旧图谱存在；没有图谱时仍能访问候选原有来源和证据；
 * 不生成虚假的历史搜索记录（瞬态图谱仅内存视图，永不持久化）。
 */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';
import { testEnv } from '../src/env.js';
import {
  DISCOVERY_FRONTIER_KIND,
  PROSPECT_POOL_KIND,
  dismissFrontierPoolProspect,
  restoreFrontierPoolProspect,
  enrichFrontierPoolProspect,
  promoteFrontierPoolProspect,
} from '../src/workflows/discovery-frontier.js';

const FRONTIER_KEY = 'DE::蜀战1.2m';

function seedPoolItem() {
  return {
    id: 'DE-vogaecommercede-VOGA',
    legalName: 'VOGA eCommerce GmbH',
    countryCode: 'DE',
    domain: 'voga-ecommerce.de',
    websiteUrl: 'https://voga-ecommerce.de',
    sliceId: 'investigation',
    sliceDimension: 'INVESTIGATION',
    sliceLabel: '德国电动三轮经销商调查',
    discoveryRound: 0,
    sourceTier: 'T2_FIRST_PARTY',
    sourceName: 'VOGA 官网',
    sourceUrl: 'https://voga-ecommerce.de/about',
    summary: '德国电商企业，在售中国品牌电动三轮',
    evidenceExcerpt: 'Wir importieren Elektro-Dreiräder',
    matchScore: 74,
    authorityScore: 0,
    aiVerdict: 'QUALIFIED_BUYER',
    status: 'NEW',
  };
}

async function seedInvestigationPool(repository: MemoryRepository, principal: Principal, companyId: string) {
  await repository.updateWorkspaceRecord(principal, companyId, PROSPECT_POOL_KIND, FRONTIER_KEY, {
    frontierKey: FRONTIER_KEY,
    countryCode: 'DE',
    productName: '蜀战1.2m',
    items: [seedPoolItem()],
    updatedAt: new Date().toISOString(),
  });
}

async function frontierExists(repository: MemoryRepository, principal: Principal, companyId: string): Promise<boolean> {
  const rows = await repository.listWorkspaceRecords(principal, companyId, DISCOVERY_FRONTIER_KIND, FRONTIER_KEY);
  return rows.some((r) => r.recordKey === FRONTIER_KEY);
}

async function poolItems(repository: MemoryRepository, principal: Principal, companyId: string) {
  const rows = await repository.listWorkspaceRecords(principal, companyId, PROSPECT_POOL_KIND, FRONTIER_KEY);
  const items = (rows.find((r) => r.recordKey === FRONTIER_KEY)?.data?.['items'] as Array<Record<string, unknown>>) ?? [];
  return items;
}

describe('批次 A-1：候选操作与旧勘探图谱解耦', () => {
  it('无图谱时 dismiss/restore 可操作且状态持久化，且不生成虚假图谱', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '解耦测试企业' });
    await seedInvestigationPool(repository, principal, company.id);

    // dismiss：图谱缺失不再是阻断
    const dismissed = await dismissFrontierPoolProspect(repository, principal, company.id, FRONTIER_KEY, 'DE-vogaecommercede-VOGA');
    expect(dismissed.prospect.status).toBe('DISMISSED');
    // 持久化验证——重读 pool
    const afterDismiss = await poolItems(repository, principal, company.id);
    expect(afterDismiss[0]?.['status']).toBe('DISMISSED');
    // 纪律：不生成虚假的历史搜索记录——图谱永不因候选操作被创建
    expect(await frontierExists(repository, principal, company.id)).toBe(false);

    // restore：同样解耦
    const restored = await restoreFrontierPoolProspect(repository, principal, company.id, FRONTIER_KEY, 'DE-vogaecommercede-VOGA');
    expect(restored.prospect.status).toBe('NEW');
    const afterRestore = await poolItems(repository, principal, company.id);
    expect(afterRestore[0]?.['status']).toBe('NEW');
    expect(await frontierExists(repository, principal, company.id)).toBe(false);
  });

  it('无图谱时 enrich 可执行并持久化深挖结果', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '解耦测试企业' });
    await seedInvestigationPool(repository, principal, company.id);

    const deps = { repository, env: testEnv(), fetchFn: (async () => ({ ok: false })) as never };
    const enriched = await enrichFrontierPoolProspect(deps, principal, company.id, FRONTIER_KEY, 'DE-vogaecommercede-VOGA');
    expect(enriched.prospect.status).toBe('ENRICHED');
    const after = await poolItems(repository, principal, company.id);
    expect(after[0]?.['status']).toBe('ENRICHED');
    expect(await frontierExists(repository, principal, company.id)).toBe(false);
  });

  it('无图谱时 promote 可入客户台且双向关联持久化', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '解耦测试企业' });
    await seedInvestigationPool(repository, principal, company.id);

    const deps = { repository, env: testEnv() };
    const promoted = await promoteFrontierPoolProspect(deps, principal, company.id, FRONTIER_KEY, 'DE-vogaecommercede-VOGA');
    expect(promoted.prospect.status).toBe('PROMOTED');
    expect(promoted.customerId).toBeTruthy();
    const after = await poolItems(repository, principal, company.id);
    expect(after[0]?.['status']).toBe('PROMOTED');
    expect(await frontierExists(repository, principal, company.id)).toBe(false);
  });

  it('回归：有真实图谱时 dismiss 仍写 seenDomains 排重锁且图谱保持更新', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '解耦测试企业' });
    await seedInvestigationPool(repository, principal, company.id);
    // 预置真实图谱（勘探管道产物）
    await repository.updateWorkspaceRecord(principal, company.id, DISCOVERY_FRONTIER_KIND, FRONTIER_KEY, {
      frontierKey: FRONTIER_KEY,
      productName: '蜀战1.2m',
      offeringMode: 'STANDARD_GOODS',
      industryLabel: '电动三轮',
      countryCode: 'DE',
      countryNameZh: '德国',
      countryNameEn: 'Germany',
      languageName: '德语',
      totalRounds: 1,
      totalUniqueProspects: 1,
      verifiedDomainCount: 0,
      enrichedCount: 0,
      promotedCount: 0,
      gleifPageCursor: 0,
      slices: [],
      seenDomains: [],
      seenNames: [],
      recentRounds: [],
      updatedAt: new Date().toISOString(),
    });

    const dismissed = await dismissFrontierPoolProspect(repository, principal, company.id, FRONTIER_KEY, 'DE-vogaecommercede-VOGA');
    expect(dismissed.frontier.seenDomains).toContain('voga-ecommerce.de');
    // 图谱真实存在时照旧持久化（排重锁存活）
    const frontierRows = await repository.listWorkspaceRecords(principal, company.id, DISCOVERY_FRONTIER_KIND, FRONTIER_KEY);
    const saved = frontierRows.find((r) => r.recordKey === FRONTIER_KEY)?.data as Record<string, unknown>;
    expect((saved['seenDomains'] as string[]).includes('voga-ecommerce.de')).toBe(true);
  });
});
