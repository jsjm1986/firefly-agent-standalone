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
  mergeReplacementWithLatest,
  batchFrontierProspectAction,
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

  it('批量操作失败明细锁：部分失败必须带逐项 prospectId 与原因，不得静默吞错', async () => {
    // 故障原型：批量循环 catch{failed+=1} 吞掉全部失败上下文——用户只见「成功 N 家」绿色回执，
    // 既不知道哪几家失败也不知原因，部分失败等于静默丢失（Groschopp 同族断点）。
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'batch@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '批量明细测试企业' });
    await seedInvestigationPool(repository, principal, company.id);

    const deps = { repository, env: testEnv() };
    const res = await batchFrontierProspectAction(
      deps,
      principal,
      company.id,
      FRONTIER_KEY,
      ['DE-vogaecommercede-VOGA', 'prospect-not-exist'],
      'dismiss',
    );
    expect(res.succeeded).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.failures.length).toBe(1);
    expect(res.failures[0]?.prospectId).toBe('prospect-not-exist');
    expect(typeof res.failures[0]?.reason).toBe('string');
    expect(res.failures[0]!.reason.length).toBeGreaterThan(0);
  });

  it('mergeReplacementWithLatest 直测：陈旧替换写不丢并发 merge 的联系方式与调查状态（非空虚）', () => {
    // 竞态时序：深抓读取快照 → 调查 merge 落库（最新）→ 深抓替换写到达。
    // replacement 系快照衍生物（无 merge 成果），latest 系 merge 后状态——
    // 合并层必须把 latest 的升级通道字段与联系方式并集进替换写，否则并发 merge 成果被冲掉。
    const latest = {
      ...seedPoolItem(),
      status: 'NEW',
      contactInvestigationAt: '2026-01-01T00:00:00.000Z',
      contactInvestigationOutcome: 'ENRICHED',
      discoveredEmails: ['merge@found.de'],
      discoveredPhones: ['+49 30 123456'],
    } as never;
    const replacement = {
      ...seedPoolItem(),
      status: 'ENRICHED',
      enrichedAt: '2026-01-01T02:00:00.000Z',
      discoveredPhones: ['030 123456', '+49 170 999'], // 本地等价同号 + 深抓新号
    } as never;
    const merged = mergeReplacementWithLatest(latest, replacement) as unknown as Record<string, unknown>;
    // 管线字段替换写胜（深抓成果生效）
    expect(merged['status']).toBe('ENRICHED');
    // 升级通道字段只进不退——latest 为准
    expect(merged['contactInvestigationOutcome']).toBe('ENRICHED');
    expect(merged['contactInvestigationAt']).toBe('2026-01-01T00:00:00.000Z');
    // 联系方式并集：merge 邮箱不丢
    expect(merged['discoveredEmails']).toEqual(['merge@found.de']);
    // 电话并集+等价去重：'+49 30 123456' 与 '030 123456' 同号异写不并存，深抓新号保留
    const phones = merged['discoveredPhones'] as string[];
    expect(phones.length).toBe(2);
    expect(phones).toContain('+49 170 999');
  });

  it('升级通道字段存活锁：dismiss/restore 语义替换不丢调查状态机与联系方式（竞态根治回归）', async () => {
    // 病灶原型：replace-item 覆写若按调用方快照整体回填——调查进行中（contactInvestigationAt）
    // 或已合并的联系方式在深抓/排重/恢复写后被静默冲掉，诚实闭环断裂+重复 spawn。
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 't@t.com', role: 'OWNER' };
    const companyId = randomUUID();
    const item = {
      ...seedPoolItem(),
      contactInvestigationAt: '2026-01-01T00:00:00.000Z',
      contactInvestigationId: 'inv-1',
      contactInvestigationThreadId: 'th-1',
      contactInvestigationOutcome: 'ENRICHED',
      contactEnrichedAt: '2026-01-01T01:00:00.000Z',
      contactEnrichedBy: 'inv-1',
      discoveredEmails: ['sales@voga-ecommerce.de'],
      discoveredPhones: ['+49 30 123456'],
    };
    await repository.updateWorkspaceRecord(principal, companyId, PROSPECT_POOL_KIND, FRONTIER_KEY, {
      frontierKey: FRONTIER_KEY,
      countryCode: 'DE',
      productName: '蜀战1.2m',
      items: [item],
      updatedAt: new Date().toISOString(),
    });
    await dismissFrontierPoolProspect(repository, principal, companyId, FRONTIER_KEY, item.id);
    await restoreFrontierPoolProspect(repository, principal, companyId, FRONTIER_KEY, item.id);
    const rows = await repository.listWorkspaceRecords(principal, companyId, PROSPECT_POOL_KIND);
    const stored = (rows[0]!.data['items'] as Array<Record<string, unknown>>)[0]!;
    expect(stored['contactInvestigationAt']).toBe('2026-01-01T00:00:00.000Z');
    expect(stored['contactInvestigationOutcome']).toBe('ENRICHED');
    expect(stored['contactEnrichedBy']).toBe('inv-1');
    expect(stored['discoveredEmails']).toEqual(['sales@voga-ecommerce.de']);
    expect(stored['discoveredPhones']).toEqual(['+49 30 123456']);
    expect(stored['status']).toBe('NEW'); // restore 语义本身不回归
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
