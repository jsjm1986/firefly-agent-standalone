/** 批次标记回归（BE-00/BE-04）：自动入池必须带结构化批次血缘，批次过滤可用，手工与自动可区分。 */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';

describe('入池批次血缘', () => {
  it('createCustomerIntake 写入 researchOrigins 批次结构且幂等去重', async () => {
    const repository = new MemoryRepository();
    const principal: Principal = { tenantId: randomUUID(), userId: randomUUID(), email: 'batch@test.example', role: 'OWNER' };
    const company = await repository.createCompany(principal, { legalName: '批次测试有限公司', displayName: '批次测试' });

    const batch = { batchId: 'autopilot-cycle:run-test-1', batchLabel: '托管巡检自动入池（2026-12-19）' };
    await repository.createCustomerIntake(
      principal,
      company.id,
      [
        {
          legalName: 'Batch Probe GmbH',
          countryCode: 'DE',
          domain: 'batch-probe.de',
          sourceType: 'DISCOVERY',
          researchOrigin: {
            jobId: batch.batchId,
            batchLabel: batch.batchLabel,
            leadId: 'pr_test_1',
            automatic: true,
            collectedAt: new Date().toISOString(),
          },
        },
      ],
      false,
    );

    const customers = await repository.listCustomers(principal, company.id);
    const created = customers.find((c) => c.legalName === 'Batch Probe GmbH');
    expect(created).toBeTruthy();
    const origins = (created!.profile as Record<string, unknown>)['researchOrigins'] as Array<Record<string, unknown>>;
    expect(origins).toHaveLength(1);
    expect(origins[0]!['jobId']).toBe('autopilot-cycle:run-test-1');
    expect(origins[0]!['automatic']).toBe(true);

    // 幂等：同键重复入池不重复追加
    await repository.createCustomerIntake(
      principal,
      company.id,
      [
        {
          legalName: 'Batch Probe GmbH',
          countryCode: 'DE',
          domain: 'batch-probe.de',
          sourceType: 'DISCOVERY',
          researchOrigin: {
            jobId: batch.batchId,
            batchLabel: batch.batchLabel,
            leadId: 'pr_test_1',
            automatic: true,
            collectedAt: new Date().toISOString(),
          },
        },
      ],
      false,
    );
    const reloaded = await repository.listCustomers(principal, company.id);
    const target = reloaded.find((c) => c.legalName === 'Batch Probe GmbH');
    expect(((target!.profile as Record<string, unknown>)['researchOrigins'] as unknown[]).length).toBe(1);
  });
});
