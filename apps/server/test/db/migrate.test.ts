/**
 * 迁移器集成测试：真实 Postgres（127.0.0.1:5433，docker compose postgres）。
 * - 干净库全量应用成功（含 prelude 对 model_mode/app_current_tenant 缺陷的补偿）；
 * - 重复执行为幂等 no-op；
 * - 已应用迁移被修改 → sha256 校验报错（用临时目录副本篡改验证，不动真实迁移文件）。
 * 连接失败则跳过并注明（不假装通过）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, cp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { listMigrationFiles, runMigrations } from '../../src/db/migrate.js';

const BASE_URL =
  process.env.FIREFOX_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';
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

function adminUrl(db: string): string {
  const u = new URL(BASE_URL);
  u.pathname = `/${db}`;
  return u.toString();
}

const reachable = await canConnect(BASE_URL);
const TEST_DB = `firefly_migrate_test_${Date.now().toString(36)}`;

describe.skipIf(!reachable)('migrate · 真实 Postgres 集成', () => {
  let admin: Pool;
  let testPool: Pool;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl('firefly'), max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
    testPool = new Pool({ connectionString: adminUrl(TEST_DB), max: 2 });
  }, 30000);

  afterAll(async () => {
    await testPool?.end().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });

  it('干净库全量应用成功且可重复执行（幂等）', async () => {
    const files = await listMigrationFiles(MIGRATIONS_DIR);
    expect(files.length).toBeGreaterThanOrEqual(13);
    const first = await runMigrations(testPool, MIGRATIONS_DIR);
    expect(first.applied).toEqual(files);
    // 关键表存在（含缺口修复的 email_connections 与 agent/durable 表）
    const tables = await testPool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN
       ('email_connections','quotation_versions','trade_documents','workspace_business_records','threads','thread_events','agent_runs','approvals','durable_runs','durable_steps','durable_signals')`,
    );
    expect(tables.rows).toHaveLength(11);
    // 重复执行：全部跳过，无新应用
    const second = await runMigrations(testPool, MIGRATIONS_DIR);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(files);
    // RLS 已启用抽查
    const rls = await testPool.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='email_connections'`);
    expect(rls.rows[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  }, 60000);

  it('已应用迁移被修改 → sha256 校验失败', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'firefly-migrations-'));
    try {
      await cp(MIGRATIONS_DIR, dir, { recursive: true });
      const target = join(dir, '001_core.sql');
      const original = await readFile(target, 'utf8');
      await writeFile(target, original + '\n-- tampered\n');
      await expect(runMigrations(testPool, dir)).rejects.toThrow('Applied migration was modified: 001_core.sql');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('新迁移文件会被补应用（按文件名顺序）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'firefly-migrations-'));
    try {
      await cp(MIGRATIONS_DIR, dir, { recursive: true });
      await writeFile(join(dir, '20261211_test_extra.sql'), 'CREATE TABLE IF NOT EXISTS migration_extra_probe (id int PRIMARY KEY);\n');
      const result = await runMigrations(testPool, dir);
      expect(result.applied).toEqual(['20261211_test_extra.sql']);
      const probe = await testPool.query(`SELECT 1 FROM information_schema.tables WHERE table_name='migration_extra_probe'`);
      expect(probe.rows).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe.skipIf(reachable)('migrate · 环境说明', () => {
  it('Postgres 不可达，集成测试已跳过（不假装通过）', () => {
    console.warn('postgres unreachable at', BASE_URL, '— migrate/postgres integration tests skipped');
    expect(true).toBe(true);
  });
});
