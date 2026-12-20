/**
 * 0.3 验收：蜀宇样本在克隆库上的归集与继承验证。
 * 用仓储真身加载事实，跑真实消费函数 profileProducts/profileReadiness/useFactsForProduct。
 */
import { Client } from 'pg';
import { profileProducts, profileReadiness, useFactsForProduct, seriesFamilyOf } from '../apps/server/src/workflows/profile-readiness.js';

const url = process.env['DATABASE_URL'] ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_backfill_test';
const client = new Client({ connectionString: url });
await client.connect();

const company = (await client.query("SELECT id, legal_name FROM companies WHERE legal_name LIKE '%蜀宇%'")).rows[0];
const claims = (await client.query('SELECT * FROM claims WHERE company_id=$1', [company.id])).rows;
const profile = (await client.query('SELECT * FROM profile_versions WHERE company_id=$1 ORDER BY version DESC LIMIT 1', [company.id]))
  .rows[0];
// 适配仓储行到 Claim 类型（snake→camel 关键字段）
const facts = claims.map((r) => ({
  ...r,
  claimText: r.claim_text,
  evidenceSourceId: r.source_id,
  evidenceExcerpt: r.evidence_excerpt,
  expiresOn: r.expires_on,
})) as never[];
const profileVersion = { ...profile, profile: profile.profile_json } as never;

const products = profileProducts(facts, profileVersion);
console.log('== 归集后产品清单（distinct） ==');
for (const p of products) console.log(' -', p);

const FIVE = ['蜀战1.2m', '蜀凯1.6m增程版', '蜀峰2.0m折叠', '蜀驰1.6m', '蜀途1.6m'];
console.log('\n== 5 款车型归集检查 ==');
for (const model of FIVE) {
  const variants = new Set(claims.filter((c) => c.product?.includes(model.slice(0, 2)) && c.product !== model).map((c) => c.product));
  const readiness = profileReadiness(facts, model, seriesFamilyOf(profileVersion, model));
  const family = seriesFamilyOf(profileVersion, model);
  console.log(
    ` ${model}: 就绪产品=${readiness.hasProduct} 用途=${readiness.hasUse} 族=${family ?? '无'} 残留变体=${variants.size ? [...variants].join('|') : '无'}`,
  );
}

console.log('\n== 族谱继承模拟：品类级用途一次挂载 ==');
// 模拟业主一次回答：品类级用途事实
const simulated = [
  ...facts,
  {
    product: '蜀宇牌电动正三轮摩托车',
    category: 'APPLICATION',
    claimText: '用于乡镇物流配送、农资运输与短途接驳',
    evidenceSourceId: 'sim',
    evidenceExcerpt: '用于乡镇物流配送、农资运输与短途接驳',
    status: 'APPROVED',
    sensitive: false,
  },
] as never[];
for (const model of FIVE) {
  const family = seriesFamilyOf(profileVersion, model);
  const inherited = useFactsForProduct(simulated, model, family).length;
  const noFamily = useFactsForProduct(simulated, model).length;
  console.log(` ${model}: 无族谱命中=${noFamily} 族谱继承命中=${inherited}`);
}
await client.end();
