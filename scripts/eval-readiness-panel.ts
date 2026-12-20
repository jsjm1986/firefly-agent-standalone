/**
 * 0.1b 全面板就绪率扫描：16+1 户逐户测量产品就绪（hasProduct+hasUse，族谱继承线程化）。
 * 军令状「产品就绪率」指标的复测装置——零模型成本，可重复执行。
 * 口径：型号级=series 内车型或最细粒度指称；聚合级=族名/品类/系列/服务条目（不要求型号就绪语义）。
 */
import { Client } from 'pg';
import { profileProducts, profileReadiness, seriesFamilyOf } from '../apps/server/src/workflows/profile-readiness.js';

const url = process.env['DATABASE_URL'] ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly';
const client = new Client({ connectionString: url });
await client.connect();

const companies = (await client.query('SELECT id, legal_name FROM companies ORDER BY legal_name')).rows;

type Row = {
  company: string;
  distinct: number;
  leaf: number;
  leafReady: number;
  leafNoUse: number;
  aggregate: number;
  detail: string[];
};
const rows: Row[] = [];

for (const c of companies) {
  const claims = (await client.query('SELECT * FROM claims WHERE company_id=$1', [c.id])).rows;
  if (!claims.length) continue;
  const pv = (await client.query('SELECT * FROM profile_versions WHERE company_id=$1 ORDER BY version DESC LIMIT 1', [c.id])).rows[0];
  const facts = claims.map((r) => ({
    ...r,
    claimText: r.claim_text,
    evidenceSourceId: r.source_id,
    evidenceExcerpt: r.evidence_excerpt,
    expiresOn: r.expires_on,
  })) as never[];
  const profileVersion = pv ? ({ ...pv, profile: pv.profile_json } as never) : undefined;

  const products = profileProducts(facts, profileVersion);
  const families = new Set<string>();
  const leafSet = new Set<string>();
  for (const p of products) {
    const fam = seriesFamilyOf(profileVersion, p);
    if (fam && fam === p) families.add(p);
    if (fam && fam !== p) leafSet.add(p);
  }
  // 分类：series 内型号=型号级；族名/无族谱的聚合词（系列/服务/牌）=聚合级；其余按型号级计
  const isAggregate = (p: string) => families.has(p) || /系列|服务|解决方案$/.test(p) || (/牌/.test(p) && p.length > 6);
  const leafs = products.filter((p) => !isAggregate(p));
  const aggs = products.filter((p) => isAggregate(p));

  let leafReady = 0;
  let leafNoUse = 0;
  const detail: string[] = [];
  for (const p of leafs) {
    const r = profileReadiness(facts, p, seriesFamilyOf(profileVersion, p));
    if (r.hasProduct && r.hasUse) leafReady++;
    else if (!r.hasUse) {
      leafNoUse++;
      detail.push(`${p}(缺用途)`);
    } else detail.push(`${p}(缺产品)`);
  }
  rows.push({
    company: c.legal_name.slice(0, 14),
    distinct: products.length,
    leaf: leafs.length,
    leafReady,
    leafNoUse,
    aggregate: aggs.length,
    detail,
  });
}

console.log('# 全面板产品就绪率扫描（族谱继承后语义）\n');
console.log('| 企业 | distinct | 型号级 | 就绪 | 就绪率 | 聚合级 |');
console.log('|---|---|---|---|---|---|');
let sumLeaf = 0;
let sumReady = 0;
for (const r of rows) {
  const pct = r.leaf ? Math.round((r.leafReady / r.leaf) * 100) : 0;
  sumLeaf += r.leaf;
  sumReady += r.leafReady;
  console.log(`| ${r.company} | ${r.distinct} | ${r.leaf} | ${r.leafReady} | ${pct}% | ${r.aggregate} |`);
}
console.log(`\n合计：型号级 ${sumLeaf}，就绪 ${sumReady}，就绪率 ${sumLeaf ? Math.round((sumReady / sumLeaf) * 100) : 0}%`);
console.log('\n## 缺用途型号明细（真缺口清单——诚实呈现）');
for (const r of rows) if (r.detail.length) console.log(`- ${r.company}: ${r.detail.join('、')}`);
await client.end();
