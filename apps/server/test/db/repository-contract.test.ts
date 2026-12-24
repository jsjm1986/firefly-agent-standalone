/**
 * Memory/PG 仓储行为契约一致性套件（安全终审 Wave 3）。
 *
 * 事故背景：两实现各自维护平行测试文件——改一边忘另一边即漂移，而 dev
 * 测试大量跑 memory、生产跑 PG，漂移直接意味着「测试过的东西不是线上
 * 跑的东西」。本套件把漂移高危行为收敛为单一契约工厂，对两个实现跑
 * 逐字节相同的断言：以后改语义必须双实现同绿才算完成。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../../src/db/migrate.js';
import { MemoryRepository } from '../../src/db/memory-repository.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import type { Principal } from '../../src/db/types.js';

const BASE_URL = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../infra/migrations');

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

type Repo = MemoryRepository | PostgresRepository;

/** 契约主体：对任一实现断言同一组行为语义。boot 返回「宿主+外来」两个身份。 */
function defineContract(
  label: string,
  makeRepo: () => Promise<{ repo: Repo; owner: Principal; outsider: Principal; cleanup: () => Promise<void> }>,
) {
  describe(`仓储行为契约 · ${label}`, () => {
    it('跨租户读取返回 null/空数组，不泄露存在性', async () => {
      const { repo, owner, outsider, cleanup } = await makeRepo();
      try {
        const company = await repo.createCompany(owner, { legalName: '契约测试制造', displayName: '契约测试' });
        await repo.createCustomerIntake(owner, company.id, [{ legalName: 'ACME Grid', countryCode: 'BR' }], false);
        const customers = await repo.listCustomers(owner, company.id);
        expect(customers).toHaveLength(1);
        expect(await repo.getCustomer(outsider, customers[0]!.id)).toBeNull();
        expect(await repo.listCustomers(outsider, company.id)).toEqual([]);
        expect(await repo.getCompany(outsider, company.id)).toBeNull();
      } finally {
        await cleanup();
      }
    });

    it('审计事件按租户隔离', async () => {
      const { repo, owner, outsider, cleanup } = await makeRepo();
      try {
        await repo.appendAudit(owner, { action: 'contract.probe', entityType: 'company' } as never);
        expect(await repo.listAudit(outsider, 10)).toEqual([]);
        expect((await repo.listAudit(owner, 10)).length).toBeGreaterThanOrEqual(1);
      } finally {
        await cleanup();
      }
    });

    it('客户录入幂等：preview 不落库、重复录入 EXISTING、带联系人 ADD_CONTACT', async () => {
      const { repo, owner, cleanup } = await makeRepo();
      try {
        const company = await repo.createCompany(owner, { legalName: '契约测试制造', displayName: '契约测试' });
        const preview = await repo.createCustomerIntake(owner, company.id, [{ legalName: 'Beta Corp', countryCode: 'DE' }], true);
        expect(preview[0]!.action).toBe('CREATE');
        expect(await repo.listCustomers(owner, company.id)).toEqual([]);
        await repo.createCustomerIntake(owner, company.id, [{ legalName: 'Beta Corp', countryCode: 'DE' }], false);
        const again = await repo.createCustomerIntake(owner, company.id, [{ legalName: 'Beta Corp', countryCode: 'DE' }], false);
        expect(again[0]!.action).toBe('EXISTING');
        expect(await repo.listCustomers(owner, company.id)).toHaveLength(1);
        const withContact = await repo.createCustomerIntake(
          owner,
          company.id,
          [{ legalName: 'Beta Corp', countryCode: 'DE', contact: 'Hans', email: 'hans@beta.example' }],
          false,
        );
        expect(withContact[0]!.action).toBe('ADD_CONTACT');

        // 核验任务随新建落地（Groschopp 零任务死端根治）：无联系人客户三项齐全；
        // 已有客户重复 intake（EXISTING/ADD_CONTACT）不得重复发任务。
        const beta = (await repo.listCustomers(owner, company.id))[0]!;
        const betaTasks = await repo.listCustomerTasks(owner, beta.id);
        const betaTypes = betaTasks.map((t) => t.type).sort();
        expect(betaTypes).toEqual(['CHANNEL_VERIFY', 'COMPANY_REVIEW', 'CONTACT_ENRICH'].sort());
        expect(betaTasks.every((t) => t.status === 'TODO')).toBe(true);
        await repo.createCustomerIntake(owner, company.id, [{ legalName: 'Beta Corp', countryCode: 'DE' }], false);
        expect((await repo.listCustomerTasks(owner, beta.id)).length).toBe(betaTasks.length);
        // 带联系人录入的新客免 CONTACT_ENRICH（与 collectLeads 同语义）
        await repo.createCustomerIntake(
          owner,
          company.id,
          [{ legalName: 'Gamma Inc', countryCode: 'US', contact: 'Amy', email: 'amy@gamma.example' }],
          false,
        );
        const gamma = (await repo.listCustomers(owner, company.id)).find((c) => c.legalName === 'Gamma Inc')!;
        const gammaTypes = (await repo.listCustomerTasks(owner, gamma.id)).map((t) => t.type).sort();
        expect(gammaTypes).toEqual(['CHANNEL_VERIFY', 'COMPANY_REVIEW'].sort());
      } finally {
        await cleanup();
      }
    });

    it('createCustomerChannel 幂等升格：同址再登记原位升级、无重复行、已确认不降格', async () => {
      const { repo, owner, cleanup } = await makeRepo();
      try {
        const company = await repo.createCompany(owner, { legalName: '契约渠道制造', displayName: '契约渠道' });
        await repo.createCustomerIntake(owner, company.id, [{ legalName: 'Channel Corp', countryCode: 'DE' }], false);
        const customer = (await repo.listCustomers(owner, company.id))[0]!;
        const base = {
          companyId: company.id,
          customerId: customer.id,
          contactId: null,
          type: 'EMAIL',
          scope: 'COMPANY' as const,
          address: 'info@channel.example',
          displayName: 'Channel Corp · EMAIL',
          sourceUrl: 'https://channel.example/contact',
        };
        // 发现链落库：UNVERIFIED 候选
        const discovered = await repo.createCustomerChannel(owner, { ...base, verificationStatus: 'UNVERIFIED' });
        expect(discovered.verificationStatus).toBe('UNVERIFIED');
        // 一键确认 = 同址同型再登记：行 id 不变、原位升格、无重复
        const confirmed = await repo.createCustomerChannel(owner, { ...base, verificationStatus: 'OPERATOR_CONFIRMED' });
        expect(confirmed.id).toBe(discovered.id);
        expect(confirmed.verificationStatus).toBe('OPERATOR_CONFIRMED');
        const all = await repo.listCustomerChannels(owner, customer.id);
        expect(all.filter((row) => row.type === 'EMAIL' && row.address === 'info@channel.example')).toHaveLength(1);
        // 已确认渠道再次撞键不得降格回 UNVERIFIED（发现链重扫不得洗掉人工确认）
        const rescanned = await repo.createCustomerChannel(owner, { ...base, verificationStatus: 'UNVERIFIED' });
        expect(rescanned.verificationStatus).toBe('OPERATOR_CONFIRMED');
      } finally {
        await cleanup();
      }
    });

    it('decideClaim 状态机：跨租户返回 null 且不产生审批记录', async () => {
      const { repo, owner, outsider, cleanup } = await makeRepo();
      try {
        const company = await repo.createCompany(owner, { legalName: '契约测试制造', displayName: '契约测试' });
        const { claims } = await repo.createProfile(owner, {
          companyId: company.id,
          modelProvider: 'fake',
          modelName: 'fake-1',
          modelMode: 'simulated',
          profile: { summary: 'x' },
          claims: [{ category: '产能', claimText: '年产 500 万片', confidence: 0.9, sensitive: false }],
        } as never);
        // 初态的文档化遗产分歧（types.ts 明记）：memory 生 PENDING、PG 生 DRAFT——
        // 全部消费者按 ['DRAFT','PENDING'] 同义处理，契约如实编码「未决」语义而非单一字面。
        expect(['PENDING', 'DRAFT']).toContain(claims[0]!.status);
        const decided = await repo.decideClaim(owner, claims[0]!.id, 'APPROVED', '已核实');
        expect(decided?.status).toBe('APPROVED');
        // 跨租户决策必须无效
        expect(await repo.decideClaim(outsider, claims[0]!.id, 'REJECTED', '不应生效')).toBeNull();
        const after = await repo.decideClaim(owner, claims[0]!.id, 'APPROVED');
        expect(after?.status).toBe('APPROVED');
      } finally {
        await cleanup();
      }
    });
  });
}

/* memory 实现装配 */
defineContract('MemoryRepository', async () => {
  const repo = new MemoryRepository();
  const owner: Principal = {
    tenantId: randomUUID(),
    userId: randomUUID(),
    email: `c-${randomUUID().slice(0, 6)}@example.com`,
    role: 'OWNER',
  };
  const outsider: Principal = {
    tenantId: randomUUID(),
    userId: randomUUID(),
    email: `o-${randomUUID().slice(0, 6)}@example.com`,
    role: 'OWNER',
  };
  await repo.bootstrapPrincipal(owner, '契约租户A');
  await repo.bootstrapPrincipal(outsider, '契约租户B');
  return { repo, owner, outsider, cleanup: async () => undefined };
});

/* PG 实现装配（真实数据库，不可达自动跳过——不假装通过） */
if (reachable) {
  const pool = new Pool({ connectionString: BASE_URL, max: 4 });
  beforeAll(async () => {
    await runMigrations(pool, MIGRATIONS_DIR);
  });
  afterAll(async () => {
    await pool.end();
  });
  defineContract('PostgresRepository', async () => {
    const repo = new PostgresRepository(pool);
    const mk = async (tag: string) => {
      const { principal } = await repo.registerTenantOwner({
        email: `contract-${tag}-${randomUUID().slice(0, 8)}@example.com`,
        tenantName: `契约租户${tag}`,
        displayName: '契约员',
        passwordHash: 'x'.repeat(60),
      });
      return principal;
    };
    const owner = await mk('a');
    const outsider = await mk('b');
    return { repo, owner, outsider, cleanup: async () => undefined };
  });
} else {
  describe.skip('仓储行为契约 · PostgresRepository（PG 不可达，跳过）', () => {
    it('skipped', () => undefined);
  });
}
