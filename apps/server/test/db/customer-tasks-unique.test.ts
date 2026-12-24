/**
 * customer_work_tasks 部分唯一索引（迁移 20261272）——真实 Postgres：
 * 同类型任务历史可无限结案（修复前第二个 DONE 撞 (tenant,customer,type,status) 全键唯一约束），
 * 开放状态去重语义保持（ON CONFLICT DO NOTHING 幂等吞掉重复 TODO）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../../src/db/migrate.js';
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

describe.skipIf(!reachable)('customer_work_tasks 部分唯一索引（真实 Postgres）', () => {
  let pool: Pool;
  let repo: PostgresRepository;
  let owner: Principal;
  let customerId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: BASE_URL, max: 4 });
    await runMigrations(pool, MIGRATIONS_DIR);
    repo = new PostgresRepository(pool);
    const registered = await repo.registerTenantOwner({
      email: `tasks-${randomUUID()}@example.com`,
      tenantName: '任务唯一索引验证租户',
      displayName: '负责人',
      passwordHash: 'scrypt:fake',
    });
    owner = registered.principal;
    const company = await repo.createCompany(owner, { legalName: '任务验证有限公司', displayName: '任务验证' });
    const [row] = await repo.createCustomerIntake(owner, company.id, [{ legalName: 'Verify Tasks Ltd', countryCode: 'GB' }], false);
    customerId = row!.customerId;
    // intake 现随建核验任务（Groschopp 根治）——本测试标的是部分唯一索引语义而非 intake，
    // 先收尾自动任务清场，否则第一条手工 COMPANY_REVIEW TODO 即被开放去重幂等吞掉。
    for (const task of await repo.listCustomerTasks(owner, customerId)) await repo.decideCustomerTask(owner, task.id, 'DONE');
  }, 60000);

  afterAll(async () => {
    await repo?.close().catch(() => undefined);
    await pool?.end().catch(() => undefined);
  });

  it('同类型双任务均可结案 DONE，开放重复仍被幂等吞掉', async () => {
    // 直写两条同类型 TODO（第一条）
    const insert = async (title: string) =>
      pool.query(
        `INSERT INTO customer_work_tasks(id,tenant_id,company_id,customer_id,type,title,status,assignee_user_id)
         SELECT $4, c.tenant_id, c.company_id, c.id, 'COMPANY_REVIEW', $5, 'TODO', $6
         FROM customer_records c WHERE c.id = $1 AND c.tenant_id = $2
         ON CONFLICT DO NOTHING RETURNING id`,
        [customerId, owner.tenantId, null, randomUUID(), title, owner.userId],
      );
    // 用 tenantTx 语境插（RLS）：借 repo 的 withTenant 通道
    const insertInTx = async (title: string) =>
      repo.withTenant(owner, async (c) => {
        const r = await c.query(
          `INSERT INTO customer_work_tasks(id,tenant_id,company_id,customer_id,type,title,status,assignee_user_id)
           SELECT $1, $2, c.company_id, c.id, 'COMPANY_REVIEW', $4, 'TODO', $5
           FROM customer_records c WHERE c.id = $3
           ON CONFLICT DO NOTHING RETURNING id`,
          [randomUUID(), owner.tenantId, customerId, title, owner.userId],
        );
        return r.rows[0]?.id as string | undefined;
      });
    void insert;
    const first = await insertInTx('任务甲');
    expect(first).toBeTruthy();
    await repo.decideCustomerTask(owner, first!, 'DONE');
    // 同类型第二条：修复前此时 (tenant,customer,type,'TODO') 可插但结案 DONE 撞键
    const second = await insertInTx('任务乙');
    expect(second).toBeTruthy();
    const decided = await repo.decideCustomerTask(owner, second!, 'DONE');
    expect(decided?.status).toBe('DONE');
    // 开放去重：再插一条 TODO 后，重复插入被 ON CONFLICT 幂等吞掉
    const third = await insertInTx('任务丙');
    expect(third).toBeTruthy();
    const dup = await insertInTx('任务丙-重复');
    expect(dup).toBeUndefined(); // 开放状态去重语义保持
  });
});
