/**
 * sha256 校验迁移器 —— 移植自旧系统 db/migrate.js，语义一致：
 * - 文件名必须匹配 ^\d+_.+\.sql$（含 20261120_/20261210_ 这类日期前缀，两者均被该模式覆盖）；
 * - pg_advisory_lock 串行化并发迁移；
 * - schema_migrations(filename, sha256, applied_at) 记录已应用迁移；
 * - 已应用迁移内容被修改（sha 不一致）→ 抛错「Applied migration was modified」；
 * - 每个文件在独立事务中应用，失败回滚；
 * - 已应用的迁移跳过（可重复执行，幂等）。
 *
 * 【迁移 prelude——对冻结迁移文件两个 schema 缺陷的最小补偿】
 * 新系统迁移文件是旧迁移的原样复制且按规则不可修改，但存在两个缺陷：
 *   1. 004~009 使用 model_mode 作为列类型，而全部迁移从未 CREATE TYPE model_mode，
 *      干净数据库上 004_outreach_workbench.sql 必然失败（已在 PG17 实测确认）；
 *   2. 009 的 RLS 策略引用 app_current_tenant() 函数，全部迁移从未创建该函数。
 * 由于迁移文件本身被冻结（sha256 约束 + 任务约束），唯一不修改文件且能让系统
 * 自举的方式是在应用任何迁移文件之前执行幂等 prelude。prelude 不是迁移：
 * 不进入 schema_migrations，内容永久固定，语义与 001/002 中既有 CHECK 约束
 * （model_mode IN ('live','simulated')）和其他迁移的内联策略表达式严格一致。
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';

export const MIGRATION_FILENAME_PATTERN = /^\d+_.+\.sql$/;

/**
 * 幂等 prelude（见文件头说明）。DO 块保证重复执行无副作用。
 */
export const MIGRATION_PRELUDE_SQL = `-- 迁移 prelude：补偿冻结迁移文件中缺失的 model_mode 类型与 app_current_tenant() 函数。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'model_mode') THEN
    CREATE TYPE model_mode AS ENUM ('live', 'simulated');
  END IF;
END $$;
CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;`;

export type MigrateResult = {
  /** 本次实际应用的迁移文件（按顺序）。 */
  applied: string[];
  /** 已应用而跳过的迁移文件。 */
  skipped: string[];
  /** prelude 是否执行（每次运行都会执行，幂等）。 */
  prelude: true;
};

export async function listMigrationFiles(migrationsDir: string): Promise<string[]> {
  return (await readdir(migrationsDir)).filter((name) => MIGRATION_FILENAME_PATTERN.test(name)).sort();
}

/**
 * 在给定 pool 上执行迁移。调用方负责 pool 生命周期。
 */
export async function runMigrations(pool: Pool, migrationsDir: string): Promise<MigrateResult> {
  const files = await listMigrationFiles(migrationsDir);
  const client = await pool.connect();
  const result: MigrateResult = { applied: [], skipped: [], prelude: true };
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', ['firefly-v9-migrations']);
    await client.query(MIGRATION_PRELUDE_SQL);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const filename of files) {
      const sql = await readFile(resolve(migrationsDir, filename), 'utf8');
      const sha256 = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query('SELECT sha256 FROM schema_migrations WHERE filename=$1', [filename]);
      if (existing.rows[0]) {
        if (existing.rows[0].sha256 !== sha256) throw new Error(`Applied migration was modified: ${filename}`);
        result.skipped.push(filename);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename,sha256) VALUES ($1,$2)', [filename, sha256]);
        await client.query('COMMIT');
        result.applied.push(filename);
        process.stdout.write(`applied ${filename}\n`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    // 原临时修复集（schema-fixes.ts）已于 2026-12-11 固化为正式迁移
    // 20261211_schema_fixes.sql / 20261211_security_definer.sql，随文件序列应用，此处不再追加执行。
    return result;
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', ['firefly-v9-migrations']).catch(() => undefined);
    client.release();
  }
}

/**
 * 便捷入口：按连接串创建临时 pool 执行迁移并关闭。
 */
export async function runMigrationsFromUrl(connectionString: string, migrationsDir: string): Promise<MigrateResult> {
  const pool = new Pool({ connectionString, max: 1 });
  try {
    return await runMigrations(pool, migrationsDir);
  } finally {
    await pool.end();
  }
}
