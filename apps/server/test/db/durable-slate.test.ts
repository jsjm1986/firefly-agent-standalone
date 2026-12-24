/**
 * durable 净土清扫的行为锁——非终结僵尸清零、终结历史保留。
 * 竞态族根治的基建本体见 helpers/durable-slate.ts 头注。
 */
import { describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { purgeDurableZombies } from '../helpers/durable-slate.js';

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';

async function reachable(): Promise<boolean> {
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 800 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

describe('durable 净土清扫（测试竞态族根治基建）', async () => {
  if (!(await reachable())) {
    it.skip('firefly_test 不可达——跳过', () => undefined);
    return;
  }

  it('非终结运行清零、终结运行保留', async () => {
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      // 先清场再各插一条终结/非终结桩运行
      await purgeDurableZombies();
      await pool.query(`DELETE FROM durable_runs WHERE workflow = 'slate_probe'`);
      const tenant = await pool.query(`SELECT id FROM tenants LIMIT 1`);
      const tenantId = tenant.rows[0]?.id ?? '00000000-0000-4000-8000-000000000000';
      for (const status of ['sleeping', 'completed'] as const) {
        await pool.query(
          `INSERT INTO durable_runs (workflow, input, status, tenant_id, wake_at)
           VALUES ('slate_probe', '{}'::jsonb, $1, $2, now() + interval '1 hour')`,
          [status, tenantId],
        );
      }
      const purged = await purgeDurableZombies();
      expect(purged).toBeGreaterThanOrEqual(1);
      const remaining = await pool.query(`SELECT status FROM durable_runs WHERE workflow = 'slate_probe'`);
      expect(remaining.rows.map((r) => r.status)).toEqual(['completed']);
      await pool.query(`DELETE FROM durable_runs WHERE workflow = 'slate_probe'`);
    } finally {
      await pool.end();
    }
  });

  it('库不可达时静默返回零（不炸测试进程）', async () => {
    const purged = await purgeDurableZombies('postgres://firefly:firefly@127.0.0.1:5999/nonexistent');
    expect(purged).toBe(0);
  });
});
