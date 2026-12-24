/**
 * durable 净土清扫（vitest setupFiles——每个测试文件起跑前执行一次）。
 *
 * 竞态族根因实证（2026-12 五度复发后确诊）：
 * db 测试共享 firefly_test 库，文件内启动的 autopilot_cycle / profile_clarification
 * 等工作流在测试结束时处于 sleeping/waiting——这些「僵尸运行」永不终结，跨文件堆积
 * （实测一次套件后残留 1483 条非终结运行）。后续每个文件的 server 工作器都会把
 * 到期僵尸领走重放：占满并发槽、耗尽 pg 连接池、在测试进程内持续 churn——本文件
 * 新入队的运行被挤在 queued 状态超过断言预算，表现为「工作流执行超时」。
 * 隔离复跑全绿、全量重载时复发的诡异 pattern 正源于此。
 *
 * 根治：串行套件（--maxWorkers=1）里每个文件起跑前把非终结运行清零，
 * 文件只面对自己产生的负载。僵尸不再跨文件累积，饥饿机制从根上消失。
 *
 * 安全性：
 * - 仅删非终结状态（queued/running/sleeping/waiting）；completed/failed 历史不动。
 * - durable_steps/durable_signals 随 ON DELETE CASCADE 一并清除。
 * - 测试库专用——test-database-guard 已保证 DATABASE_URL 必带 test/workbench 标记。
 * - 库不可达时静默放过（纯内存环境与 db 测试自身的 skipIf 语义一致）。
 */
import { beforeAll } from 'vitest';
import { Pool } from 'pg';

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';

export async function purgeDurableZombies(url: string = databaseUrl): Promise<number> {
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 800 });
  try {
    const result = await pool.query(`DELETE FROM durable_runs WHERE status IN ('queued','running','sleeping','waiting')`);
    return result.rowCount ?? 0;
  } catch {
    return 0;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

beforeAll(async () => {
  await purgeDurableZombies();
});
