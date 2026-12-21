/**
 * 联系方式补全系统性修复行为锁（2026-12-22 全面修复）。
 *
 * 故障原型：prod 62 家候选仅 9.7% 执行过 Stage-2 深抓——
 * ① promote 入池不触发深抓，联系方式全列「待补充」；
 * ② 深抓成果只取 primaryEmail 入池，其余邮箱/电话入池途中丢失；
 * ③ 越南语噪声（tuyendung@ 招聘邮箱）漏过滤混入成果；
 * ④ 越南联系页 /lien-he/ 不被识别为联系页。
 */
import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';
import { testEnv } from '../src/env.js';
import type { ProspectPoolItem } from '@firefly/shared';
import { PROSPECT_POOL_KIND, pickAutoEnrichCandidates, promoteFrontierPoolProspect } from '../src/workflows/discovery-frontier.js';

const FRONTIER_KEY = 'VN::低压变频调速装置';

function seedProspect(overrides: Partial<ProspectPoolItem> = {}): ProspectPoolItem {
  return {
    id: 'pr_test_hoangngan',
    legalName: 'Hoàng Ngân TEC',
    countryCode: 'VN',
    domain: 'hoangngantec.com.vn',
    websiteUrl: 'https://hoangngantec.com.vn/',
    sliceId: 'archetype:test',
    sliceDimension: 'ARCHETYPE',
    sliceLabel: '区域变频器经销商/项目集成商',
    discoveryRound: 1,
    sourceTier: 'T2_FIRST_PARTY',
    sourceName: 'DeepSeek 官方切片勘探',
    sourceUrl: 'https://hoangngantec.com.vn/bien-tan',
    summary: 'Biến tần trung thế Inovance',
    evidenceExcerpt: 'Biến tần trung thế Inovance HD90S',
    matchScore: 85,
    authorityScore: 20,
    aiVerdict: 'QUALIFIED_BUYER',
    status: 'NEW',
    discoveredAt: new Date().toISOString(),
    ...overrides,
  } as ProspectPoolItem;
}

async function seedPool(repository: MemoryRepository, principal: Principal, companyId: string, items: ProspectPoolItem[]) {
  await repository.updateWorkspaceRecord(principal, companyId, PROSPECT_POOL_KIND, FRONTIER_KEY, {
    frontierKey: FRONTIER_KEY,
    countryCode: 'VN',
    productName: '低压变频调速装置',
    items,
    updatedAt: new Date().toISOString(),
  });
}

/** 越南企业真实官网情形的 deepseek 桩：首页有 lien-he 联系页链接与明文邮箱，
 *  联系页含招聘噪声邮箱（应滤除）与电话/Zalo（应提取）。 */
function vnDeepseekStub() {
  return {
    searchWeb: vi.fn(async () => []),
    fetchUrl: vi.fn(async (url: string) => {
      if (url.includes('lien-he') || url.includes('contact')) {
        return {
          title: 'Liên hệ - Hoàng Ngân TEC',
          content:
            'Công ty Hoàng Ngân TEC. Email: sales@hoangngantec.com.vn, tuyendung@hoangngantec.com.vn. Hotline: 0903 123 456. Zalo: https://zalo.me/0912345678',
        };
      }
      return {
        title: 'Hoàng Ngân TEC',
        content: 'Biến tần Inovance. Liên hệ: https://hoangngantec.com.vn/lien-he-hoang-ngan-tec/ hoặc info@hoangngantec.com.vn',
      };
    }),
  };
}

const vnDns = {
  resolveMx: async () => [{ exchange: 'aspmx.l.google.com', priority: 10 }],
  resolveTxt: async () => [],
};

describe('联系方式补全系统性修复', () => {
  it('F4-a：越南语招聘噪声邮箱被滤除，商务邮箱保留', async () => {
    const { deepEnrichFrontierProspect } = await import('@firefly/domain');
    const enriched = await deepEnrichFrontierProspect(seedProspect(), {
      productName: '低压变频调速装置',
      deepseekWebTools: vnDeepseekStub() as never,
      fetchFn: (async () => new Response('', { status: 404 })) as typeof fetch,
      dnsResolver: vnDns as never,
      websiteReader: { fetch: async () => null } as never,
    });
    expect(enriched.discoveredEmails ?? []).toContain('sales@hoangngantec.com.vn');
    expect(enriched.discoveredEmails ?? []).not.toContain('tuyendung@hoangngantec.com.vn');
  });

  it('F4-b：官网正文电话/Zalo 被提取入 discoveredPhones', async () => {
    const { deepEnrichFrontierProspect } = await import('@firefly/domain');
    const enriched = await deepEnrichFrontierProspect(seedProspect(), {
      productName: '低压变频调速装置',
      deepseekWebTools: vnDeepseekStub() as never,
      fetchFn: (async () => new Response('', { status: 404 })) as typeof fetch,
      dnsResolver: vnDns as never,
      websiteReader: { fetch: async () => null } as never,
    });
    const phones = enriched.discoveredPhones ?? [];
    expect(phones.length).toBeGreaterThanOrEqual(1);
    expect(phones.some((p) => p.includes('0903123456') || p.includes('0912345678'))).toBe(true);
  });

  it('F2：pickAutoEnrichCandidates 只挑 NEW+未深抓+高分+有官网，按分排序且限额', () => {
    const mk = (id: string, score: number, over: Partial<ProspectPoolItem> = {}) => seedProspect({ id, matchScore: score, ...over });
    const pool = [
      mk('low', 79),
      mk('high1', 95),
      mk('high2', 88),
      mk('enriched', 99, { enrichedAt: new Date().toISOString() }),
      mk('promoted', 99, { status: 'PROMOTED' }),
      mk('nodomain', 99, { domain: undefined, websiteUrl: undefined }),
      mk('high3', 82),
    ];
    const picked = pickAutoEnrichCandidates(pool);
    expect(picked.map((p) => p.id)).toEqual(['high1', 'high2', 'high3']);
    expect(pickAutoEnrichCandidates(pool, { cap: 1 }).map((p) => p.id)).toEqual(['high1']);
    expect(pickAutoEnrichCandidates(pool, { minScore: 90 }).map((p) => p.id)).toEqual(['high1']);
  });

  it('F1：promote 未深抓候选时自动执行 Stage-2，全部邮箱与电话建成渠道', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '触点补全测试企业' });
    await seedPool(repository, principal, company.id, [seedProspect()]);

    const deps = {
      repository,
      env: testEnv(),
      deepseekWebTools: vnDeepseekStub() as never,
      fetchFn: (async () => new Response('', { status: 404 })) as never,
      dnsResolver: vnDns as never,
      websiteReader: { fetch: async () => null } as never,
    };
    const promoted = await promoteFrontierPoolProspect(deps as never, principal, company.id, FRONTIER_KEY, 'pr_test_hoangngan');

    // 深抓已执行且成果随入池持久化
    expect(promoted.prospect.enrichedAt).toBeTruthy();
    expect(promoted.prospect.discoveredEmails ?? []).toContain('sales@hoangngantec.com.vn');

    // 渠道：邮箱+电话全部落池（非仅 primaryEmail）
    const channels = await repository.listCustomerChannels(principal, promoted.customerId);
    const emailChannels = channels.filter((c) => c.type === 'EMAIL');
    const phoneChannels = channels.filter((c) => c.type === 'PHONE');
    expect(emailChannels.length).toBeGreaterThanOrEqual(1);
    expect(emailChannels.some((c) => c.address === 'sales@hoangngantec.com.vn')).toBe(true);
    expect(phoneChannels.length).toBeGreaterThanOrEqual(1);
  });

  it('F1-b：已深抓过的候选 promote 不重复深抓（成本纪律）', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '触点补全测试企业' });
    const alreadyEnriched = seedProspect({
      enrichedAt: new Date().toISOString(),
      discoveredEmails: ['info@hoangngantec.com.vn'],
    });
    await seedPool(repository, principal, company.id, [alreadyEnriched]);

    const fetchUrl = vi.fn(async () => null);
    const deps = {
      repository,
      env: testEnv(),
      deepseekWebTools: { searchWeb: vi.fn(async () => []), fetchUrl } as never,
      fetchFn: (async () => new Response('', { status: 404 })) as never,
      dnsResolver: vnDns as never,
      websiteReader: { fetch: async () => null } as never,
    };
    await promoteFrontierPoolProspect(deps as never, principal, company.id, FRONTIER_KEY, 'pr_test_hoangngan');
    // deepseek 抓取零调用——深抓未重复执行
    expect(fetchUrl).not.toHaveBeenCalled();
  });
});
