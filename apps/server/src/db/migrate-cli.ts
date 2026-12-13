/**
 * 迁移 CLI：`npm run migrate`（根 package.json 指向本文件）。
 * 读取 DATABASE_URL（缺省时尝试加载仓库根 .env），对 infra/migrations 执行 sha256 迁移。
 */
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrationsFromUrl } from './migrate.js';

for (const candidate of [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')]) {
  if (existsSync(candidate)) {
    loadEnvFile(candidate);
    break;
  }
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required to run migrations');

// apps/server/src/db 与 apps/server/dist/db 到仓库根都是 4 级，允许 MIGRATIONS_DIR 覆盖。
const here = dirname(fileURLToPath(import.meta.url));
const migrationDir = process.env.MIGRATIONS_DIR ? resolve(process.env.MIGRATIONS_DIR) : resolve(here, '../../../../infra/migrations');

const result = await runMigrationsFromUrl(connectionString, migrationDir);
if (!result.applied.length) process.stdout.write('migrations up to date\n');
process.stdout.write(`done: ${result.applied.length} applied, ${result.skipped.length} skipped\n`);
