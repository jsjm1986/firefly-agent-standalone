/**
 * PostgresHarnessStore 集成测试（真实 Postgres，127.0.0.1:5433）。
 * 覆盖线程归属精确化重点：
 * - createThread 把 user_id 写为真实发起人（同租户两成员各自归属，不再是「最早活跃成员」凑数）；
 * - 发起人非本租户成员时拒绝写入（中文错误），含跨租户错挂场景；
 * - getThread / listThreads 回读保持 userId。
 * 测试用随机租户/邮箱天然隔离；连接失败则跳过并注明（不假装通过）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../../src/db/migrate.js';
import { PostgresRepository } from '../../src/db/postgres-repository.js';
import { PostgresHarnessStore } from '../../src/harness/postgres-store.js';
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

const newThreadInput = (tenantId: string, userId: string) => ({
  id: randomUUID(),
  title: '归属测试会话',
  tenantId,
  userId,
  status: 'active' as const,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

describe.skipIf(!reachable)('PostgresHarnessStore · 线程归属（真实 Postgres）', () => {
  let repo: PostgresRepository;
  let store: PostgresHarnessStore;
  let pool: Pool;
  let owner: Principal;
  let operator: Principal;
  let outsider: Principal;

  beforeAll(async () => {
    pool = new Pool({ connectionString: BASE_URL, max: 4 });
    await runMigrations(pool, MIGRATIONS_DIR);
    repo = new PostgresRepository(pool);
    store = new PostgresHarnessStore(pool);

    // 同租户两成员：OWNER（注册）+ OPERATOR（邀请接受）；外加一个其它租户用户用于跨租户错挂验证
    const registered = await repo.registerTenantOwner({
      email: `owner-${randomUUID()}@example.com`,
      tenantName: '归属测试租户',
      displayName: '负责人',
      passwordHash: 'scrypt:fake',
    });
    owner = registered.principal;
    // 注意：Postgres 实现不回读令牌哈希（契约注释），测试自行持有 tokenHash 用于 acceptInvitation。
    const tokenHash = `th-${randomUUID()}`;
    await repo.createInvitation(owner, {
      email: `op-${randomUUID()}@example.com`,
      role: 'OPERATOR',
      tokenHash,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const accepted = await repo.acceptInvitation({ tokenHash, displayName: '运营', passwordHash: 'scrypt:fake' });
    operator = accepted.principal;
    const outside = await repo.registerTenantOwner({
      email: `out-${randomUUID()}@example.com`,
      tenantName: '外部租户',
      displayName: '外部人',
      passwordHash: 'scrypt:fake',
    });
    outsider = outside.principal;
  }, 60000);

  afterAll(async () => {
    await repo?.close();
    if (pool) await pool.end().catch(() => undefined);
  });

  it('同一张任务卡并发重放只分配一个序号，后续操作仍可追加', async () => {
    const thread = await store.createThread(newThreadInput(owner.tenantId, owner.userId));
    const event = {
      id: randomUUID(),
      threadId: thread.id,
      type: 'ui_block' as const,
      payload: { block: { id: randomUUID(), component: 'Notice', props: { title: '完成' } } },
      createdAt: new Date().toISOString(),
    };
    const saved = await Promise.all([store.appendEvent(event), new PostgresHarnessStore(pool).appendEvent(event)]);
    expect(saved.map((e) => e.seq)).toEqual([1, 1]);
    expect((await store.appendEvent({ ...event, id: randomUUID() })).seq).toBe(2);
    expect(await store.listEvents(thread.id)).toHaveLength(2);
  });

  it('同租户两成员各自建线程：user_id 写真实发起人并原样回读', async () => {
    expect(operator.tenantId).toBe(owner.tenantId);

    const ownerThread = await store.createThread(newThreadInput(owner.tenantId, owner.userId));
    const operatorThread = await store.createThread(newThreadInput(owner.tenantId, operator.userId));

    // 回读保持归属（旧实现在此会把两条都写成最早活跃成员 OWNER）
    const rereadOwner = await store.getThread(ownerThread.id);
    const rereadOperator = await store.getThread(operatorThread.id);
    expect(rereadOwner?.userId).toBe(owner.userId);
    expect(rereadOperator?.userId).toBe(operator.userId);
    expect(rereadOperator?.userId).not.toBe(rereadOwner?.userId);

    // 数据库行直查：user_id 列就是发起人本人
    const rows = await pool.query('SELECT user_id FROM threads WHERE id = ANY($1::uuid[]) ORDER BY user_id', [
      [ownerThread.id, operatorThread.id],
    ]);
    const dbUserIds = rows.rows.map((row) => String(row.user_id)).sort();
    expect(dbUserIds).toEqual([owner.userId, operator.userId].sort());

    // listThreads 按租户过滤同样携带归属
    const listed = await store.listThreads({ tenantId: owner.tenantId });
    expect(listed.find((row) => row.id === ownerThread.id)?.userId).toBe(owner.userId);
    expect(listed.find((row) => row.id === operatorThread.id)?.userId).toBe(operator.userId);
  });

  it('发起人不是该租户成员时拒绝创建（中文错误）', async () => {
    // 情形一：userId 根本不是任何用户
    await expect(store.createThread(newThreadInput(owner.tenantId, randomUUID()))).rejects.toThrow('发起人不是该租户成员');
    // 情形二：userId 是其它租户的有效成员（跨租户错挂必须拦截）
    await expect(store.createThread(newThreadInput(owner.tenantId, outsider.userId))).rejects.toThrow('发起人不是该租户成员');
  });

  it('禁用成员的历史线程归属仍可回读（执行侧拦截不归存储层管）', async () => {
    // 存储层只要求用户存在且属于该租户；禁用拦截在 server toolContext 解析侧（内存测试已覆盖）。
    // 这里验证：即便成员后来被禁用，既有线程的 userId 回读不受影响。
    // 注意 users 表是 FORCE RLS：UPDATE 必须在租户事务内执行，否则静默命中 0 行。
    const thread = await store.createThread(newThreadInput(owner.tenantId, operator.userId));
    const setStatus = async (status: 'ACTIVE' | 'DISABLED') => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [owner.tenantId]);
        const result = await client.query('UPDATE users SET status=$1 WHERE id=$2', [status, operator.userId]);
        expect(result.rowCount).toBe(1);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
    await setStatus('DISABLED');
    try {
      const reread = await store.getThread(thread.id);
      expect(reread?.userId).toBe(operator.userId);
    } finally {
      await setStatus('ACTIVE');
    }
  });
});
