/**
 * 升级通道诚实闭环锁：writeBackProspectOutcome 终态分类——
 * COMPLETED+联系方式在池 → ENRICHED；COMPLETED 但零联系方式 → UNAVAILABLE；
 * EXHAUSTED/FAILED → INCONCLUSIVE。幂等：已标注即不重写；无 autoTrigger 的手工调查不影响池。
 */
import { describe, expect, it } from 'vitest';
import { writeBackProspectOutcome } from '../src/workflows/investigation-announce.js';
import type { InvestigationData } from '../src/tools/investigate.js';

function makeRepo(initialItems: Array<Record<string, unknown>>) {
  const writes: Array<Record<string, unknown>> = [];
  let stored: Record<string, unknown> | null = { items: initialItems };
  const repo = {
    async listWorkspaceRecords(_p: unknown, _c: unknown, kind: string, key?: string) {
      if (kind !== 'PROSPECT_POOL') return [];
      return [{ recordKey: key ?? 'SA::绝缘子', data: stored }];
    },
    async updateWorkspaceRecord(_p: unknown, _c: unknown, kind: string, key: string, data: Record<string, unknown>) {
      if (kind === 'PROSPECT_POOL') writes.push(data);
      return {};
    },
    // 行锁 delta 变异（竞态根治）——mock 复刻 memory 语义：mutation 接收最新存储态
    async mutateWorkspaceRecord(
      _p: unknown,
      _c: unknown,
      kind: string,
      _key: string,
      mutate: (current: Record<string, unknown> | null) => Record<string, unknown> | null | undefined,
    ) {
      if (kind !== 'PROSPECT_POOL') return 'noop';
      const next = mutate(stored ? (JSON.parse(JSON.stringify(stored)) as Record<string, unknown>) : null);
      if (!next) return 'noop';
      stored = next;
      writes.push(next);
      return 'written';
    },
    writes,
  };
  return repo;
}

function invData(status: 'COMPLETED' | 'EXHAUSTED' | 'FAILED'): InvestigationData {
  return {
    investigationKey: 'inv-test',
    goal: '联络专项',
    frontierKey: 'SA::绝缘子',
    scope: { countryCode: 'SA', productName: '绝缘子' },
    status,
    autoTrigger: { kind: 'contact-enrichment', prospectId: 'pr_abc', frontierKey: 'SA::绝缘子' },
  } as unknown as InvestigationData;
}

const principal = { tenantId: 't', userId: 'u', email: 'e', role: 'OWNER' as const };

describe('升级通道诚实闭环：池条目终态回写', () => {
  it('COMPLETED+池内已有联系方式 → ENRICHED', async () => {
    const items = [{ id: 'pr_abc', legalName: 'X', discoveredEmails: ['a@b.com'] }];
    const repo = makeRepo(items);
    await writeBackProspectOutcome(repo as never, principal, 'co', invData('COMPLETED'));
    expect(repo.writes.length).toBe(1);
    const written = (repo.writes[0]!['items'] as Array<Record<string, unknown>>)[0]!;
    expect(written['contactInvestigationOutcome']).toBe('ENRICHED');
  });

  it('COMPLETED 但池内零联系方式 → UNAVAILABLE（公开渠道不可得诚实标注）', async () => {
    const items = [{ id: 'pr_abc', legalName: 'X' }];
    const repo = makeRepo(items);
    await writeBackProspectOutcome(repo as never, principal, 'co', invData('COMPLETED'));
    const written = (repo.writes[0]!['items'] as Array<Record<string, unknown>>)[0]!;
    expect(written['contactInvestigationOutcome']).toBe('UNAVAILABLE');
  });

  it('EXHAUSTED → INCONCLUSIVE（调查未竟，不可谎称不可得）', async () => {
    const items = [{ id: 'pr_abc', legalName: 'X' }];
    const repo = makeRepo(items);
    await writeBackProspectOutcome(repo as never, principal, 'co', invData('EXHAUSTED'));
    const written = (repo.writes[0]!['items'] as Array<Record<string, unknown>>)[0]!;
    expect(written['contactInvestigationOutcome']).toBe('INCONCLUSIVE');
  });

  it('FAILED → INCONCLUSIVE', async () => {
    const items = [{ id: 'pr_abc', legalName: 'X' }];
    const repo = makeRepo(items);
    await writeBackProspectOutcome(repo as never, principal, 'co', invData('FAILED'));
    const written = (repo.writes[0]!['items'] as Array<Record<string, unknown>>)[0]!;
    expect(written['contactInvestigationOutcome']).toBe('INCONCLUSIVE');
  });

  it('幂等：已标注条目不重写', async () => {
    const items = [{ id: 'pr_abc', legalName: 'X', contactInvestigationOutcome: 'ENRICHED' }];
    const repo = makeRepo(items);
    await writeBackProspectOutcome(repo as never, principal, 'co', invData('COMPLETED'));
    expect(repo.writes.length).toBe(0);
  });

  it('无 autoTrigger 的手工调查不写池', async () => {
    const items = [{ id: 'pr_abc', legalName: 'X' }];
    const repo = makeRepo(items);
    const data = invData('COMPLETED');
    delete (data as { autoTrigger?: unknown }).autoTrigger;
    await writeBackProspectOutcome(repo as never, principal, 'co', data);
    expect(repo.writes.length).toBe(0);
  });

  it('目标条目不在池中（已清除/合并）静默跳过不炸', async () => {
    const items = [{ id: 'pr_other', legalName: 'Y' }];
    const repo = makeRepo(items);
    await writeBackProspectOutcome(repo as never, principal, 'co', invData('COMPLETED'));
    expect(repo.writes.length).toBe(0);
  });
});
