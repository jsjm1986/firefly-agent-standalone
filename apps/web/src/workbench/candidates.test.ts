// @vitest-environment jsdom
/**
 * candidates() 决策人呈现行为锁（2026-12-30 rich contacts 传输根治）：
 * - 结构化联系人（姓名+职位）在获客表即所见，不再一律「公开邮箱」无名无姓
 * - 未被结构化覆盖的裸邮箱殿后作「公开邮箱」兜底，不重复不虚增
 */
import { describe, expect, it } from 'vitest';
import { candidates, type Snapshot } from './state';

function snapshotWith(poolItem: Record<string, unknown>): Snapshot {
  return {
    company: { id: 'co1', name: '测试企业' },
    customers: [],
    channels: [],
    conversations: [],
    leadTotal: 0,
    leads: [],
    pools: [
      {
        key: 'DE::便携式医用彩超',
        product: '便携式医用彩超',
        items: [
          {
            id: 'pr1',
            legalName: 'LTK Medizintechnik GmbH',
            countryCode: 'DE',
            domain: 'ltk-med.de',
            sliceId: 's1',
            sliceDimension: 'ARCHETYPE',
            sliceLabel: '经销商',
            discoveryRound: 1,
            sourceTier: 'T2_FIRST_PARTY',
            sourceName: '勘探',
            sourceUrl: 'https://ltk-med.de/',
            summary: 's',
            evidenceExcerpt: 'e',
            matchScore: 88,
            authorityScore: 20,
            status: 'ENRICHED',
            discoveredAt: new Date().toISOString(),
            ...poolItem,
          },
        ],
      },
    ],
    opportunities: [],
    facts: [],
    sources: [],
    quotes: [],
    orders: [],
  } as unknown as Snapshot;
}

describe('candidates() 决策人呈现', () => {
  it('结构化联系人姓名职位上桌，覆盖邮箱不再重复出现「公开邮箱」', () => {
    const rows = candidates(
      snapshotWith({
        discoveredEmails: ['thomas.weber@ltk-med.de', 'info@ltk-med.de'],
        discoveredContacts: [
          {
            kind: 'EMAIL',
            value: 'thomas.weber@ltk-med.de',
            name: 'Thomas Weber',
            role: 'Purchasing Manager',
            sourceUrl: 'https://ltk-med.de/impressum',
          },
        ],
      }),
    );
    expect(rows).toHaveLength(1);
    const contacts = rows[0]!.contacts;
    // Thomas 在前：姓名+职位齐全
    const thomas = contacts.find((c) => c.email === 'thomas.weber@ltk-med.de');
    expect(thomas).toBeTruthy();
    expect(thomas!.fullName).toBe('Thomas Weber');
    expect(thomas!.jobTitle).toBe('Purchasing Manager');
    // 同邮箱不重复出现「公开邮箱」占位
    expect(contacts.filter((c) => c.email === 'thomas.weber@ltk-med.de')).toHaveLength(1);
    // 未覆盖的裸邮箱殿后兜底
    const bare = contacts.find((c) => c.email === 'info@ltk-med.de');
    expect(bare).toBeTruthy();
    expect(bare!.fullName).toBe('公开邮箱');
    // 排序：决策人先于公开邮箱
    expect(contacts[0]!.fullName).toBe('Thomas Weber');
  });

  it('无结构化联系人时裸邮箱照旧兜底（向后兼容）', () => {
    const rows = candidates(snapshotWith({ discoveredEmails: ['info@ltk-med.de'] }));
    expect(rows[0]!.contacts).toHaveLength(1);
    expect(rows[0]!.contacts[0]!.fullName).toBe('公开邮箱');
  });
});
