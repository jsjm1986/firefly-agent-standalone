#!/usr/bin/env node
/**
 * 企业画像提取质量基线评估器（重构计划 0.1 提取侧面板）。
 *
 * 对试点 16 户逐户测量：产品指称碎片化、标点级伪重复、元叙述污染、人工干预成本。
 * 零模型成本，可重复执行；改造后重跑即见指标移动。
 *
 * 用法：node scripts/eval-extraction-baseline.mjs [--json]
 */
import { execSync } from 'node:child_process';

const PILOT16 = [
  '宏明华瓷', '海英', '英创力', '利普芯', '飞亚', '鸿鹏', '大英新代', '久大',
  '之江', '晁禾', '王力安防', '南大', '联恺', '铭泰顺', '舍得', '奕东',
];

function sql(query) {
  return execSync(
    `docker exec firefly-agent-postgres-1 psql -U firefly -d firefly -tA -c "${query.replace(/"/g, '\\"')}"`,
    { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 },
  ).trim();
}

const META_RE = /（[^）]*(?:企业自述|未披露|待确认|未说明|待核实|未明确|未见|无量化|是否|比例未|时间未)[^）]*）|\(self-reported\)|企业口径/;
/** 伪重复：NFKC+剥标点空白后相同的多条事实 */
function normalize(t) {
  return (t ?? '').normalize('NFKC').replace(/[\s，。：；、,．:;·""'']/g, '').toLowerCase();
}
/** 0.3 后哨兵：product 字段的碎片变体对数（空白/双语拼接形态）。
 * 归一迁移后应为 0；新提取若再引入碎片则回升——持续回归哨兵。 */
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff]/u;
const ckey = (s) => (s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '');
function productFieldFragments(products) {
  const keys = [...new Set(products.map((p) => ckey(p)).filter(Boolean))];
  let fragments = 0;
  const detail = [];
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const [a, b] = keys[i].length > keys[j].length ? [keys[j], keys[i]] : [keys[i], keys[j]];
      if (a.length < 2 || !b.startsWith(a)) continue;
      const rest = b.slice(a.length);
      const bilingual = !CJK_RE.test(rest) && rest.length >= 2 && (/^[a-z]/u.test(rest) && /[a-z]{3}/u.test(rest) || /^\([a-z]{2,}\)$/u.test(rest));
      if (bilingual) { fragments++; detail.push(`${a}~${rest}`); }
    }
  }
  // 空白变体：product 原文去空白后相同但原文不同
  const rawByKey = new Map();
  for (const p of products) {
    const k = ckey(p);
    if (!k) continue;
    if (!rawByKey.has(k)) rawByKey.set(k, new Set());
    rawByKey.get(k).add(p.trim());
  }
  let wsVariants = 0;
  for (const raws of rawByKey.values()) if (raws.size > 1) wsVariants += raws.size - 1;
  return { fragments: fragments + wsVariants, detail: detail.slice(0, 4) };
}

/** 产品指称形态：提取 claim 开头的「供应X/ X系列/X型号」类产品词头 */
function productForms(claims) {
  const forms = new Set();
  for (const c of claims) {
    const m = c.match(/^(?:供应|在供)?\s*([一-龥A-Za-z0-9.]{2,20}?(?:\d+(?:\.\d+)?m|系列|型号|牌[^\s，。：]{0,10}))/);
    if (m) forms.add(m[1].replace(/\s+/g, ''));
  }
  return forms;
}

const report = [];
for (const name of PILOT16) {
  const row = sql(`SELECT id||'|'||name FROM tenants WHERE name LIKE '%${name}%' LIMIT 1`);
  if (!row) { report.push({ name, missing: true }); continue; }
  const [tenantId, fullName] = row.split('|');
  const claimsJson = sql(
    `SELECT jsonb_agg(claim_text) FROM claims WHERE tenant_id='${tenantId}' AND status != 'SUPERSEDED'`,
  );
  const claims = claimsJson ? JSON.parse(claimsJson) : [];
  const approvals = +(sql(`SELECT count(*) FROM claim_approvals WHERE tenant_id='${tenantId}'`) || 0);
  const drafts = +(sql(`SELECT count(*) FROM claims WHERE tenant_id='${tenantId}' AND status='DRAFT'`) || 0);

  // 伪重复对
  const seen = new Map();
  let dupes = 0;
  for (const c of claims) {
    const n = normalize(c);
    if (!n) continue;
    if (seen.has(n)) dupes++;
    else seen.set(n, c);
  }
  // 元叙述污染
  const metaPolluted = claims.filter((c) => META_RE.test(c)).length;
  // 产品指称形态数
  const forms = productForms(claims);
  // 0.3 哨兵：product 字段碎片变体
  const productsJson = sql(
    `SELECT jsonb_agg(DISTINCT product) FROM claims WHERE tenant_id='${tenantId}' AND product IS NOT NULL AND product <> '' AND status != 'SUPERSEDED'`,
  );
  const products = productsJson ? JSON.parse(productsJson) : [];
  const frag = productFieldFragments(products);

  report.push({
    name: fullName,
    facts: claims.length,
    approvals,
    drafts,
    dupes,
    dupeRate: claims.length ? +(dupes / claims.length).toFixed(3) : 0,
    metaPolluted,
    metaRate: claims.length ? +(metaPolluted / claims.length).toFixed(3) : 0,
    productForms: forms.size,
    formsList: [...forms].slice(0, 8),
    fieldFragments: frag.fragments,
    fragDetail: frag.detail,
    distinctProducts: products.length,
  });
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 1));
} else {
  console.log('\n# 提取质量基线面板 · 试点 16 户\n');
  console.log('| 企业 | 事实 | 人工决策 | 待确认 | 伪重复 | 元叙述污染 | 产品指称形态 | product碎片 |');
  console.log('|---|---|---|---|---|---|---|---|');
  let sumDupes = 0, sumMeta = 0, sumFacts = 0, sumApprovals = 0;
  for (const r of report) {
    if (r.missing) { console.log(`| ${r.name} | 未找到 | | | | | |`); continue; }
    sumFacts += r.facts; sumDupes += r.dupes; sumMeta += r.metaPolluted; sumApprovals += r.approvals;
    console.log(
      `| ${r.name.slice(0, 12)} | ${r.facts} | ${r.approvals} | ${r.drafts} | ${r.dupes} (${(r.dupeRate * 100).toFixed(0)}%) | ${r.metaPolluted} (${(r.metaRate * 100).toFixed(0)}%) | ${r.productForms} | ${r.fieldFragments} |`,
    );
  }
  console.log(`\n合计：事实 ${sumFacts}，人工决策 ${sumApprovals}，伪重复 ${sumDupes}，元叙述污染 ${sumMeta}`);
  // 蜀宇对照行（用户实测案例）
  const syRow = sql(`SELECT id FROM tenants WHERE name LIKE '%蜀宇%' LIMIT 1`);
  if (syRow) {
    const syClaims = JSON.parse(sql(`SELECT jsonb_agg(claim_text) FROM claims WHERE tenant_id='${syRow}' AND status != 'SUPERSEDED'`) || '[]');
    const syForms = productForms(syClaims);
    const syProducts = JSON.parse(sql(`SELECT jsonb_agg(DISTINCT product) FROM claims WHERE tenant_id='${syRow}' AND product IS NOT NULL AND product <> '' AND status != 'SUPERSEDED'`) || '[]');
    const syFrag = productFieldFragments(syProducts);
    console.log(`\n蜀宇对照：事实 ${syClaims.length}，产品指称形态 ${syForms.size} 种——${[...syForms].slice(0, 6).join(' / ')}`);
    console.log(`蜀宇 product 字段：distinct ${syProducts.length}，碎片变体 ${syFrag.fragments}（0.3 后应为 0）`);
  }
}
