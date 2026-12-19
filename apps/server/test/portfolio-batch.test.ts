/**
 * 批次血缘暴露（BE-00 入池纪律配套）：池级批次汇总 + ?batch= 过滤 + 行级批次投影。
 * 12-18 事故清理靠人工 SQL 甄别批次——此后批次审查必须是产品内一等能力。
 */
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { auth, registerUser } from './helpers/app.js';

describe('客户池批次血缘暴露', () => {
  it('批次汇总去重聚合、行级投影标签、batch 过滤精确命中且支持非 UUID frontier 键', async () => {
    const repository = new MemoryRepository();
    const app = await buildServer({ env: testEnv(), repository, seedAnboDemo: false });
    const user = await registerUser(app, 'batch-owner@anbo.test');
    const company = await repository.createCompany(user.principal as never, { legalName: '测试企业', displayName: '测试' });
    const p = user.principal as never;

    // 两个不同批次入池三家客户：批次 A（frontier 非 UUID 键）两家、批次 B（UUID 键）一家
    const frontierKey = 'frontier:KZ:r2';
    const uuidBatch = 'a1b2c3d4-e5f6-4a5b-8c9d-000000000099';
    const mk = async (name: string, jobId: string, label: string, automatic: boolean) => {
      await repository.createCustomerIntake(
        p,
        company.id,
        [
          {
            legalName: name,
            countryCode: 'KZ',
            sourceType: 'DISCOVERY',
            source: label,
            researchOrigin: { jobId, batchLabel: label, automatic, collectedAt: '2026-12-18T09:00:00Z' },
          },
        ],
        false,
      );
    };
    await mk('Alpha Glass LLP', frontierKey, '「哈萨克斯坦」第 2 轮勘探', true);
    await mk('Beta Windows LLP', frontierKey, '「哈萨克斯坦」第 2 轮勘探', true);
    await mk('Gamma Facade Co', uuidBatch, '手动巡检批次', false);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio`,
      headers: auth(user.token),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      batches: Array<{ jobId: string; label: string; count: number; automatic: boolean }>;
      items: Array<{ customer: { legalName: string }; batches: Array<{ jobId: string; label: string }> }>;
    };

    // 池级汇总：两批次，frontier 批次 count=2 且标 automatic
    expect(body.batches).toHaveLength(2);
    const frontierBatch = body.batches.find((b) => b.jobId === frontierKey);
    expect(frontierBatch).toMatchObject({ count: 2, automatic: true, label: '「哈萨克斯坦」第 2 轮勘探' });

    // 行级投影：Alpha 携带批次标签
    const alpha = body.items.find((i) => i.customer.legalName === 'Alpha Glass LLP');
    expect(alpha?.batches[0]?.label).toBe('「哈萨克斯坦」第 2 轮勘探');

    // batch 过滤：非 UUID frontier 键精确命中两家（zod 不再误拒非 UUID）
    const filtered = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/customer-portfolio?batch=${encodeURIComponent(frontierKey)}`,
      headers: auth(user.token),
    });
    expect(filtered.statusCode).toBe(200);
    const filteredBody = filtered.json() as { items: Array<{ customer: { legalName: string } }>; total: number };
    expect(filteredBody.total).toBe(2);
    expect(filteredBody.items.map((i) => i.customer.legalName).sort()).toEqual(['Alpha Glass LLP', 'Beta Windows LLP']);

    await app.close();
  });
});
