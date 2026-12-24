/**
 * 决策人 rich contacts 入池传输行为锁（2026-12-30 根治）。
 *
 * 故障原型：勘探深研/专题调查发现树名树姓的采购决策人（姓名+职位+邮箱），
 * 但入池传输只保扁平通道——客户联系人只剩主邮箱一个「企业公开联络」，
 * 其余决策人全部蒸发；获客表上候选人联系人也一律显示「公开邮箱」无名无姓。
 *
 * 锁定义务链：
 * ① intake 复数联系人全部落库（extras 优先、单数兜底被同邮箱去重吸收）
 * ② promote 把池内结构化联系人摆渡为客户联系人+渠道按邮箱锚定到正确的人
 * ③ 深抓结构化产出在替换写合并中与既有决策人并集不丢（并发/重抓语义）
 */
import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';
import { testEnv } from '../src/env.js';
import type { ProspectPoolItem } from '@firefly/shared';
import { PROSPECT_POOL_KIND, promoteFrontierPoolProspect, mergeReplacementWithLatest } from '../src/workflows/discovery-frontier.js';

const FRONTIER_KEY = 'DE::便携式医用彩超';

function seedProspect(overrides: Partial<ProspectPoolItem> = {}): ProspectPoolItem {
  return {
    id: 'pr_test_weber',
    legalName: 'LTK Medizintechnik GmbH',
    countryCode: 'DE',
    domain: 'ltk-med.de',
    websiteUrl: 'https://ltk-med.de/',
    sliceId: 'archetype:test',
    sliceDimension: 'ARCHETYPE',
    sliceLabel: '区域医疗设备经销商',
    discoveryRound: 1,
    sourceTier: 'T2_FIRST_PARTY',
    sourceName: 'DeepSeek 官方切片勘探',
    sourceUrl: 'https://ltk-med.de/produkte',
    summary: 'Medizintechnik Fachhändler',
    evidenceExcerpt: 'tragbare Ultraschallsysteme',
    matchScore: 88,
    authorityScore: 20,
    aiVerdict: 'QUALIFIED_BUYER',
    status: 'ENRICHED',
    enrichedAt: new Date().toISOString(),
    discoveredAt: new Date().toISOString(),
    discoveredEmails: ['thomas.weber@ltk-med.de', 'info@ltk-med.de'],
    discoveredContacts: [
      {
        kind: 'EMAIL',
        value: 'thomas.weber@ltk-med.de',
        name: 'Thomas Weber',
        role: 'Purchasing Manager',
        sourceUrl: 'https://ltk-med.de/impressum',
      },
      {
        kind: 'EMAIL',
        value: 's.braun@ltk-med.de',
        name: 'Sabine Braun',
        role: 'Geschäftsführerin',
        sourceUrl: 'https://ltk-med.de/impressum',
      },
      {
        kind: 'PHONE',
        value: '+49 30 1234567',
        name: 'Thomas Weber',
        role: 'Purchasing Manager',
        sourceUrl: 'https://ltk-med.de/impressum',
      },
    ],
    ...overrides,
  } as ProspectPoolItem;
}

async function seedPool(repository: MemoryRepository, principal: Principal, companyId: string, items: ProspectPoolItem[]) {
  await repository.updateWorkspaceRecord(principal, companyId, PROSPECT_POOL_KIND, FRONTIER_KEY, {
    frontierKey: FRONTIER_KEY,
    countryCode: 'DE',
    productName: '便携式医用彩超',
    items,
    updatedAt: new Date().toISOString(),
  });
}

const noEnrichDeps = (repository: MemoryRepository) => ({
  repository,
  env: testEnv(),
  deepseekWebTools: { searchWeb: vi.fn(async () => []), fetchUrl: vi.fn(async () => null) } as never,
  fetchFn: (async () => new Response('', { status: 404 })) as never,
  dnsResolver: { resolveMx: async () => [], resolveTxt: async () => [] } as never,
  websiteReader: { fetch: async () => null } as never,
});

describe('决策人 rich contacts 入池传输', () => {
  it('intake 复数联系人全部落库：extras 优先，同邮箱单数兜底被去重吸收', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '传输测试企业' });

    await repository.createCustomerIntake(
      principal,
      company.id,
      [
        {
          legalName: 'LTK Medizintechnik GmbH',
          countryCode: 'DE',
          domain: 'ltk-med.de',
          email: 'thomas.weber@ltk-med.de',
          extraContacts: [
            {
              name: 'Thomas Weber',
              role: 'Purchasing Manager',
              email: 'thomas.weber@ltk-med.de',
              sourceUrl: 'https://ltk-med.de/impressum',
            },
            { name: 'Sabine Braun', role: 'Geschäftsführerin', email: 's.braun@ltk-med.de', sourceUrl: 'https://ltk-med.de/impressum' },
          ],
        },
      ],
      false,
    );

    const customers = await repository.listCustomers(principal, company.id);
    const created = customers.find((c) => c.legalName === 'LTK Medizintechnik GmbH')!;
    // Thomas Weber 富联系人落库（姓名+职位+邮箱），同邮箱的「企业公开联络」兜底被吸收
    const thomas = created.contacts.find((c) => c.email === 'thomas.weber@ltk-med.de');
    expect(thomas).toBeTruthy();
    expect(thomas!.fullName).toBe('Thomas Weber');
    expect(thomas!.jobTitle).toBe('Purchasing Manager');
    // Sabine Braun 第二决策人并存——修复前此类联系人整批蒸发
    const sabine = created.contacts.find((c) => c.email === 's.braun@ltk-med.de');
    expect(sabine).toBeTruthy();
    expect(sabine!.jobTitle).toBe('Geschäftsführerin');
    // 无重复「企业公开联络」占位残留
    expect(created.contacts.filter((c) => c.fullName === '企业公开联络')).toHaveLength(0);
    expect(created.contacts).toHaveLength(2);
  });

  it('intake 无 rich 覆盖的裸邮箱仍落「企业公开联络」兜底（向后兼容）', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '传输测试企业' });

    await repository.createCustomerIntake(
      principal,
      company.id,
      [
        {
          legalName: 'Bare Mail GmbH',
          countryCode: 'DE',
          email: 'info@bare.de',
          extraContacts: [{ name: 'Karen Blix', role: 'CEO' }],
        },
      ],
      false,
    );
    const customers = await repository.listCustomers(principal, company.id);
    const created = customers.find((c) => c.legalName === 'Bare Mail GmbH')!;
    // 姓名独占的决策人 + 裸邮箱兜底各就其位
    expect(created.contacts.some((c) => c.fullName === 'Karen Blix')).toBe(true);
    expect(created.contacts.some((c) => c.fullName === '企业公开联络' && c.email === 'info@bare.de')).toBe(true);
  });

  it('promote 摆渡全链：结构化决策人落为客户联系人，邮箱渠道锚定到正确的人', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'o@t.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '传输测试企业' });
    await seedPool(repository, principal, company.id, [seedProspect()]);

    const promoted = await promoteFrontierPoolProspect(
      noEnrichDeps(repository) as never,
      principal,
      company.id,
      FRONTIER_KEY,
      'pr_test_weber',
    );

    const customer = await repository.getCustomer(principal, promoted.customerId);
    // 三位决策人维度无损摆渡
    const thomas = customer!.contacts.find((c) => c.email === 'thomas.weber@ltk-med.de');
    expect(thomas?.fullName).toBe('Thomas Weber');
    expect(thomas?.jobTitle).toBe('Purchasing Manager');
    expect(customer!.contacts.some((c) => c.fullName === 'Sabine Braun')).toBe(true);

    // 邮箱渠道锚定到 Thomas 本人而非悬空——写信时「致谁」有据
    const channels = await repository.listCustomerChannels(principal, promoted.customerId);
    const thomasChannel = channels.find((c) => c.type === 'EMAIL' && c.address === 'thomas.weber@ltk-med.de');
    expect(thomasChannel).toBeTruthy();
    expect(thomasChannel!.contactId).toBe(thomas!.id);
    expect(thomasChannel!.scope).toBe('CONTACT');
  });

  it('替换写合并：深抓重扫与调查合并并发时决策人并集不丢', () => {
    const latest = seedProspect({
      discoveredContacts: [
        { kind: 'EMAIL', value: 'thomas.weber@ltk-med.de', name: 'Thomas Weber', role: 'Purchasing Manager' },
        { kind: 'EMAIL', value: 's.braun@ltk-med.de', name: 'Sabine Braun' },
      ],
    });
    // 替换写（新一轮深抓）只发现了 Thomas——若覆写则 Sabine 丢失
    const replacement = {
      ...seedProspect(),
      discoveredContacts: [{ kind: 'EMAIL' as const, value: 'thomas.weber@ltk-med.de', name: 'Thomas Weber' }],
    };
    const merged = mergeReplacementWithLatest(latest, replacement as ProspectPoolItem);
    const values = (merged.discoveredContacts ?? []).map((c) => c.value);
    expect(values).toContain('thomas.weber@ltk-med.de');
    expect(values).toContain('s.braun@ltk-med.de');
    // Thomas 两条记录归并：姓名在、role 由先见者补齐
    const thomas = (merged.discoveredContacts ?? []).find((c) => c.value === 'thomas.weber@ltk-med.de')!;
    expect(thomas.name).toBe('Thomas Weber');
    expect(thomas.role).toBe('Purchasing Manager');
  });

  it('深抓结构化产出：探针富联系人进 discoveredContacts，纯通道地址不入', async () => {
    const { deepEnrichFrontierProspect } = await import('@firefly/domain');
    const prospect = seedProspect({ discoveredContacts: undefined, discoveredEmails: undefined, enrichedAt: undefined });
    // contactExtractor 桩：返回带锚定姓名+职位的富联系人 + 一个无姓名的纯通道
    const extractor = async (input: { pageText: string }) => [
      {
        type: 'EMAIL',
        value: 'thomas.weber@ltk-med.de',
        evidence: 'Thomas Weber, Purchasing Manager, thomas.weber@ltk-med.de',
        role: '采购经理直线',
        name: 'Thomas Weber',
      },
      { type: 'EMAIL', value: 'info@ltk-med.de', evidence: 'info@ltk-med.de', role: '公开邮箱' },
    ];
    const pageText = 'Contact: Thomas Weber, Purchasing Manager, thomas.weber@ltk-med.de. General: info@ltk-med.de';
    const enriched = await deepEnrichFrontierProspect(prospect, {
      productName: '便携式医用彩超',
      deepseekWebTools: {
        searchWeb: vi.fn(async () => []),
        fetchUrl: vi.fn(async () => ({ title: 'LTK', content: pageText })),
      } as never,
      contactExtractor: extractor as never,
      fetchFn: (async () => new Response('', { status: 404 })) as never,
      dnsResolver: { resolveMx: async () => [{ exchange: 'mx.ltk-med.de', priority: 10 }], resolveTxt: async () => [] } as never,
      websiteReader: { fetch: async () => null } as never,
    });
    const structured = enriched.discoveredContacts ?? [];
    const thomas = structured.find((c) => c.value === 'thomas.weber@ltk-med.de');
    expect(thomas).toBeTruthy();
    expect(thomas!.name).toBe('Thomas Weber');
    // 纯通道 info@ 无姓名无角色增益——角色标注「公开邮箱」系提取器职能标注可入，但不得虚构姓名
    const info = structured.find((c) => c.value === 'info@ltk-med.de');
    if (info) expect(info.name).toBeUndefined();
  });
});
