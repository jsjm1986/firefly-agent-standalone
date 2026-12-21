/**
 * 阅读理解式提取对照测量（1.3② 验收器）。
 *
 * 用真实模型网关对蜀宇 4,962 字符手册原件执行提取，测量新提示词产出形态 vs 基线：
 *   基线（2026-12-20 表单填写）：67 项人工确认噪声 / 元叙述嵌入 / 123 条 claims 总量。
 *   目标：≤20 条高密度 / 元叙述零嵌入 / productSeries 结构完整（减量不得丢结构）。
 *
 * 纯测量不入库（生产数据零污染）。可重复执行——提示词迭代的对照尺。
 * 用法：生产仓根目录 `npx tsx scripts/eval-reading-extraction.ts`。
 */
import { existsSync } from 'node:fs';
import { Client } from 'pg';
import { stripMetaNarrative, isHollowAfterStrip } from '../apps/server/src/workflows/meta-narrative-quality.js';
import { isTautologicalUseFact } from '../apps/server/src/workflows/use-fact-quality.js';
import { profileProducts, profileReadiness, seriesFamilyOf } from '../apps/server/src/workflows/profile-readiness.js';
import type { Claim } from '../apps/server/src/db/types.js';

for (const candidate of ['.env', '../../.env']) {
  if (existsSync(candidate)) {
    process.loadEnvFile(candidate);
    break;
  }
}

const admin = new Client({ connectionString: process.env['REPLAY_OWNER_DSN'] ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly' });
await admin.connect();

const src = (
  await admin.query<{ id: string; title: string; kind: string; extracted_text: string }>(
    "SELECT id, title, kind, extracted_text FROM source_documents WHERE company_id='9e5b2454-8f62-4bbd-a2d8-e8672ee29a3d' AND title LIKE '%产品手册%' LIMIT 1",
  )
).rows[0];
if (!src) throw new Error('蜀宇手册原件未找到');
console.log(`输入：${src.title}（${src.extracted_text.length} 字符）`);

const company = (await admin.query("SELECT * FROM companies WHERE id='9e5b2454-8f62-4bbd-a2d8-e8672ee29a3d'")).rows[0];

const { buildModelGateway } = await import('../apps/server/src/server.js');
const { loadEnv } = await import('../apps/server/src/env.js');
const env = loadEnv();
const gateway = buildModelGateway(env);

const t0 = Date.now();
const result = await gateway.generateEnterpriseProfile({
  company,
  sources: [{ id: src.id, title: src.title, kind: src.kind, extractedText: src.extracted_text }],
  sourceText: src.extracted_text,
} as never);
const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

const claims = (result as { claims?: Array<Record<string, unknown>> }).claims ?? [];
const profile = (result as { profile?: Record<string, unknown> }).profile ?? {};
const series = (profile['productSeries'] as Array<Record<string, unknown>>) ?? [];

// 元叙述命中率（产出原文层面——后端守卫前）
let metaHits = 0;
let hollowCount = 0;
let tautologyCount = 0;
for (const claim of claims) {
  const text = String(claim['claimText'] ?? '');
  const stripped = stripMetaNarrative(text);
  if (stripped.strippedCount > 0) {
    metaHits += 1;
    if (isHollowAfterStrip(stripped.text)) hollowCount += 1;
  }
  if (String(claim['category'] ?? '').toLowerCase() === 'application' && isTautologicalUseFact(text)) tautologyCount += 1;
}

console.log(`\n===== 阅读理解式提取测量（${elapsed}s）=====`);
console.log(`claims 总量：${claims.length}（基线 123 / 目标 ≤20 高密度）`);
console.log(`元叙述命中：${metaHits}（基线嵌入常态 / 目标 0——提示词禁令是否生效的直测）`);
console.log(`空壳（剥后弃置）：${hollowCount}`);
console.log(`重言式用途：${tautologyCount}`);
console.log(`productSeries 完整：${series.length} 系列（蜀宇结构性事实——减量不得丢失）`);
console.log(`系列明细：${series.map((r) => String(r['product'] ?? r['label'] ?? '')).join(' / ')}`);
console.log(`\n--- claims 逐条质量抽查（含 product 归属） ---`);
for (const [i, claim] of claims.entries()) {
  const prod = claim['product'] ? `〈${String(claim['product'])}〉` : '';
  console.log(
    `${String(i + 1).padStart(2)}. [${String(claim['category'] ?? '?')}]${prod} ${String(claim['claimText'] ?? '').slice(0, 90)}`,
  );
}

// coreProducts 解剖——series 挂靠链源头
const coreProducts = (profile['coreProducts'] as Array<Record<string, unknown>>) ?? [];
console.log(`\n--- coreProducts（${coreProducts.length} 条）---`);
for (const cp of coreProducts) console.log(`  - ${String(cp['nameZh'] ?? '?')} / ${String(cp['nameEn'] ?? '')}`);

// 就绪判定模拟——用途燃料的终端消费者验证（ validate-persist 后形态近似构造）
// 对齐 validate-persist 落库形态：evidenceSourceId+锚定命中才有 evidenceExcerpt——hasFactSource 的双要件
const asClaims: Claim[] = claims.map((c) => {
  const excerpt = c['evidenceExcerpt'] ? String(c['evidenceExcerpt']) : '';
  const anchored = excerpt.length >= 12 && src.extracted_text.includes(excerpt.slice(0, 60));
  return {
    id: 'eval',
    tenantId: 'eval',
    companyId: 'eval',
    profileVersionId: 'eval',
    category: String(c['category'] ?? ''),
    claimText: String(c['claimText'] ?? ''),
    confidence: 0.8,
    sensitive: false,
    status: 'confirmed',
    createdAt: '',
    updatedAt: '',
    ...(c['product'] ? { product: String(c['product']) } : {}),
    ...(c['evidenceSourceId'] && anchored ? { evidenceSourceId: String(c['evidenceSourceId']), evidenceExcerpt: excerpt } : {}),
  } as Claim;
});
const profileVersion = { profile } as never;
const products = profileProducts(asClaims, profileVersion);
const backed = asClaims.filter((c) => c.evidenceSourceId && c.evidenceExcerpt);
console.log(`\n锚定率模拟：${backed.length}/${asClaims.length} claims 带有效锚定（evidenceSourceId+excerpt 原文命中）`);
console.log(`\n===== 就绪判定模拟（终端消费者验证）=====`);
console.log(`profileProducts 识别：${products.join(' / ') || '（空——就绪判定的输入真空）'}`);
for (const product of products) {
  const r = profileReadiness(asClaims, product, seriesFamilyOf(profileVersion, product));
  console.log(`  ${product}: product=${r.hasProduct ? '✓' : '✗'} use=${r.hasUse ? '✓' : '✗'} cert=${r.hasScopedCertificate ? '✓' : '✗'}`);
}
await admin.end();
process.exit(0);
