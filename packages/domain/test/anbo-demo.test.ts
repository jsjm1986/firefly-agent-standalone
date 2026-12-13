/**
 * 安玻演练种子测试 —— 移植自旧系统 `test/anbo-demo.test.js` 的数量断言，
 * 适配为 domain 级（内存 stub 实现最小写入接口，不走 HTTP）。
 * 锁定：discovery leads 25、customers 8、conversations 6、followUps 6、opportunities 3、
 * review actions 3、幂等、全部 .invalid 域。
 */
import { describe, expect, it } from 'vitest';
import { seedAnboDemo, type DemoPrincipal } from '../src/demo/anbo-demo.js';
import { MemoryDemoRepository } from './memory-stub.js';

const principal: DemoPrincipal = {
  tenantId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  userId: 'demo-user',
  role: 'OWNER',
};

async function seed() {
  const repository = new MemoryDemoRepository();
  const first = await seedAnboDemo(repository, principal);
  return { repository, first };
}

describe('seedAnboDemo', () => {
  it('首遍种子数量与旧系统一致', async () => {
    const { repository, first } = await seed();
    expect(first.created).toBe(true);
    const job = repository.all('discoveryJobs')[0];
    expect(job).toBeTruthy();
    expect(repository.all('discoveryLeads').filter((l) => l['jobId'] === job?.['id']).length).toBe(25);
    expect(repository.count('customers')).toBe(8);
    expect(repository.count('conversations')).toBe(6);
    expect(repository.all('followUpPlans').filter((p) => p['status'] === 'OPEN').length).toBe(6);
    expect(repository.count('opportunities')).toBe(3);
    const review = repository.all('reviews')[0];
    expect(review).toBeTruthy();
    expect((review?.['actions'] as unknown[])?.length ?? (review?.['analysis'] as { actions?: unknown[] })?.actions?.length).toBe(3);
    // 演示客户与渠道全部 .invalid，禁止真实外发
    for (const customer of repository.all('customers')) {
      expect(String(customer['domain'] ?? '')).toMatch(/\.invalid$/);
    }
    expect(first.counts.customers).toBe(8);
  }, 30_000);

  it('幂等：重复种子不产生重复数据', async () => {
    const { repository } = await seed();
    const before = {
      customers: repository.count('customers'),
      conversations: repository.count('conversations'),
      opportunities: repository.count('opportunities'),
      sources: repository.count('sources'),
    };
    const second = await seedAnboDemo(repository, principal);
    expect(second.created).toBe(false);
    expect(repository.count('customers')).toBe(before.customers);
    expect(repository.count('conversations')).toBe(before.conversations);
    expect(repository.count('opportunities')).toBe(before.opportunities);
    expect(repository.count('sources')).toBe(before.sources);
  }, 30_000);

  it('触达与回复草稿走完 DRAFT→REVIEWED→COPIED→EXECUTED', async () => {
    const { repository } = await seed();
    const executedOutreach = repository.all('outreachDrafts').filter((d) => d['status'] === 'EXECUTED');
    expect(executedOutreach.length).toBeGreaterThan(0);
    const executedReplies = repository.all('replyDrafts').filter((d) => d['status'] === 'EXECUTED');
    expect(executedReplies.length).toBeGreaterThan(0);
  }, 30_000);
});
