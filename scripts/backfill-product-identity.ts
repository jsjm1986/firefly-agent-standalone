/**
 * 产品指称归一存量迁移（重构计划 0.3）。
 *
 * 对每户企业：以最新画像的 productSeries（逐字证据验证过的规范形态）为主注册表、
 * coreProducts 与既存产品字符串为辅，把 claims.product 的空白/双语拼接变体归并到规范形态。
 * 保守阶梯——无高置信匹配原样保留，绝不制造错误合并。
 *
 * 用法：
 *   npx tsx scripts/backfill-product-identity.ts             # dry-run 报告
 *   npx tsx scripts/backfill-product-identity.ts --write     # 实际写库
 *   DATABASE_URL=postgres://... npx tsx scripts/backfill-product-identity.ts
 */
import { Client } from 'pg';
import { resolveClaimProduct } from '../apps/server/src/db/product-identity.js';

type Row = { id: string; product: string };
type Change = { id: string; from: string; to: string };

const WRITE = process.argv.includes('--write');
const ONLY = process.argv.find((a) => a.startsWith('--company='))?.slice('--company='.length);
const url = process.env['DATABASE_URL'] ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_workbench';

const asStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((row) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
        const record = row as Record<string, unknown>;
        return typeof record['product'] === 'string' && record['product'].trim() ? [record['product'].trim()] : [];
      })
    : [];
const coreNames = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((row) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
        const record = row as Record<string, unknown>;
        return typeof record['nameZh'] === 'string' && record['nameZh'].trim() ? [record['nameZh'].trim()] : [];
      })
    : [];

const client = new Client({ connectionString: url });
await client.connect();

const companies = (
  await client.query<{ id: string; legal_name: string }>(
    ONLY
      ? 'SELECT id, legal_name FROM companies WHERE legal_name LIKE $1 ORDER BY created_at'
      : 'SELECT id, legal_name FROM companies ORDER BY created_at',
    ONLY ? [`%${ONLY}%`] : [],
  )
).rows;

let totalClaims = 0;
let totalChanged = 0;
const report: string[] = [];

for (const company of companies) {
  const profile = (
    await client.query<{ profile_json: Record<string, unknown> }>(
      'SELECT profile_json FROM profile_versions WHERE company_id=$1 ORDER BY version DESC LIMIT 1',
      [company.id],
    )
  ).rows[0];
  const claims = (
    await client.query<Row>("SELECT id, product FROM claims WHERE company_id=$1 AND product IS NOT NULL AND product <> ''", [company.id])
  ).rows;
  if (!claims.length) continue;

  const seriesProducts = asStrings(profile?.profile_json?.['productSeries']);
  const existing = [...new Set(claims.map((c) => c.product.trim()))];
  const registry = [...seriesProducts, ...coreNames(profile?.profile_json?.['coreProducts'])];

  const changes: Change[] = [];
  for (const claim of claims) {
    const resolved = resolveClaimProduct(claim.product, registry, existing).slice(0, 200);
    if (resolved !== claim.product) changes.push({ id: claim.id, from: claim.product, to: resolved });
  }

  const before = new Set(claims.map((c) => c.product)).size;
  const after = new Set(claims.map((c) => changes.find((ch) => ch.id === c.id)?.to ?? c.product)).size;
  totalClaims += claims.length;
  totalChanged += changes.length;

  if (changes.length) {
    report.push(`\n${company.legal_name} — ${claims.length} 条归属事实，归并 ${changes.length} 条，distinct 产品 ${before}→${after}`);
    const byPair = new Map<string, number>();
    for (const ch of changes) {
      const pair = `  「${ch.from}」→「${ch.to}」`;
      byPair.set(pair, (byPair.get(pair) ?? 0) + 1);
    }
    for (const [pair, count] of [...byPair.entries()].sort((a, b) => b[1] - a[1])) report.push(`${pair} ×${count}`);
  }

  if (WRITE && changes.length) {
    await client.query('BEGIN');
    try {
      for (const ch of changes) await client.query('UPDATE claims SET product=$1 WHERE id=$2', [ch.to, ch.id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
}

console.log(
  `产品指称归一${WRITE ? '写库' : 'dry-run'}：${companies.length} 户企业，${totalClaims} 条归属事实，${totalChanged} 条${WRITE ? '已归并' : '可归并'}`,
);
console.log(report.join('\n') || '\n（无碎片可并）');
if (!WRITE && totalChanged) console.log('\n（dry-run——加 --write 实际写库）');
await client.end();
