#!/usr/bin/env node
/**
 * 获客质量基线评估器（重构计划 0.1）。
 *
 * 对指定企业的勘探数据产出机械指标记分卡——全部指标零模型成本、可重复执行。
 * 用途：①现行系统基线留档 ②Harness 自主调查循环的对照裁判。
 *
 * 用法：node scripts/eval-discovery-baseline.mjs <企业名模糊匹配> [frontierKey]
 * 数据源：docker 容器 firefly-agent-postgres-1 的生产库只读查询。
 */
import { execSync } from 'node:child_process';

const nameLike = process.argv[2];
if (!nameLike) {
  console.error('用法: node scripts/eval-discovery-baseline.mjs <企业名> [frontierKey]');
  process.exit(1);
}

function sql(query) {
  const out = execSync(
    `docker exec firefly-agent-postgres-1 psql -U firefly -d firefly -tA -c "${query.replace(/"/g, '\\"')}"`,
    { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 },
  );
  return out.trim();
}

// ── 数据装载 ──────────────────────────────────────────────
const tenantRow = sql(`SELECT id||'|'||name FROM tenants WHERE name LIKE '%${nameLike}%' LIMIT 1`);
if (!tenantRow) {
  console.error(`未找到企业: ${nameLike}`);
  process.exit(1);
}
const [tenantId, tenantName] = tenantRow.split('|');

const frontierRows = sql(
  `SELECT record_key||'@@@@'||encode(convert_to(record_data::text,'UTF8'),'escape') FROM workspace_business_records WHERE tenant_id='${tenantId}' AND kind='DISCOVERY_FRONTIER'`,
);
const poolRows = sql(
  `SELECT record_key||'@@@@'||encode(convert_to(record_data::text,'UTF8'),'escape') FROM workspace_business_records WHERE tenant_id='${tenantId}' AND kind='PROSPECT_POOL'`,
);

function parseRows(raw) {
  if (!raw) return [];
  return raw.split('\n').map((line) => {
    const [key, enc] = line.split('@@@@');
    return { key, data: JSON.parse(decodeURIComponent(enc.replace(/%0A/g, '\\n'))) };
  });
}
// encode/convert_to escape 通道在含非 ASCII 时不稳妥——改走直接 JSON 通道
function sqlJson(kind) {
  const raw = sql(
    `SELECT jsonb_agg(record_data) FROM workspace_business_records WHERE tenant_id='${tenantId}' AND kind='${kind}'`,
  );
  return raw ? JSON.parse(raw) : [];
}
const frontiers = sqlJson('DISCOVERY_FRONTIER');
const pools = sqlJson('PROSPECT_POOL');

// ── 指标实现 ──────────────────────────────────────────────

/** 方向去重：扩展检索变体归并母方向 */
function baseDirection(label) {
  return (label ?? '').replace(/·扩展检索$/, '').trim();
}

function scoreFrontier(f) {
  const slices = f.slices ?? [];
  const allDirections = [...new Set(slices.map((s) => baseDirection(s.label)))];
  const exploredLabels = slices.filter((s) => s.status === 'EXPLORED').map((s) => baseDirection(s.label));
  const exploredDirections = [...new Set(exploredLabels)];
  // 维度塌陷：执行的切片是否同方向变体
  const rounds = f.recentRounds ?? [];
  const collapsedRounds = rounds.filter((r) => {
    const labels = (r.sliceLabels ?? []).map(baseDirection);
    return new Set(labels).size === 1 && labels.length > 0;
  });
  return {
    country: f.countryCode,
    directionsProposed: allDirections.length,
    directionsExplored: exploredDirections.length,
    coverage: allDirections.length ? +(exploredDirections.length / allDirections.length).toFixed(3) : 0,
    unexplored: allDirections.filter((x) => !exploredDirections.includes(x)),
    roundsTotal: rounds.length,
    roundsCollapsed: collapsedRounds.length,
  };
}

/** 纯信息源机械识别（议事系统/新闻媒体/注册局目录等） */
const INFO_SOURCE_PATTERNS = [
  /ratsinfo|gremien\.info|ratsinfomanagement|sitzungsdienst/i, // 市政议事系统
  /zeitung|zeitung|news|presse|magazin|schwaebische|postillon|redaktion/i, // 新闻媒体
  /gleif|handelsregister|northdata|firmenwissen|unternehmensregister/i, // 注册目录
  /wikipedia|wikimedia/i,
  /klima-kommunen|kommunalwiki|service-bw/i, // 公共信息计划
];
function classifySource(item) {
  // 仅按域名结构判别——URL 路径不参判（企业官网的新闻稿页是一手证据而非信息中介）。
  // ratsinfo/gremien 类议事系统：站点本体即信息中介，其背后的市政主体须经采购调查另行定位。
  const dom = (item.domain ?? '').replace(/^www\./, '');
  if (INFO_SOURCE_PATTERNS.some((re) => re.test(dom))) return 'INFO_SOURCE';
  if (/^berlin\.de$|^muenchen\.de|^hamburg\.de|\.gov\.|\.gob\.|\.go\./i.test(dom)) return 'GOV_PORTAL';
  return 'ORGANIZATION';
}

function scorePool(pool) {
  const items = pool.items ?? [];
  const judged = items.filter((i) => i.aiQualificationStage !== 'HEURISTIC' && i.aiDemandReason);
  const unjudged = items.filter((i) => !judged.includes(i));
  // 评分倒挂：按分数排序前 7 名中未研判占比
  const sorted = [...items].sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0));
  const top7 = sorted.slice(0, 7);
  const top7Unjudged = top7.filter((i) => unjudged.includes(i)).length;
  // 来源混淆：候选池中的纯信息源
  const withClass = items.map((i) => ({ ...i, entityClass: classifySource(i) }));
  const infoSources = withClass.filter((i) => i.entityClass !== 'ORGANIZATION');
  // 证据锚定
  const anchored = items.filter((i) => (i.aiEvidenceQuote ?? '').trim().length >= 20);
  // 证据产品相关性：引文提及目标产品品类词（电动三轮/运输车为宽口径——基线宽松统计）
  const productTerms = /elektro.?([a-z]*\s)?(dreirad|transporter|fahrzeug|lastenrad)|三轮车/i;
  const productRelevant = items.filter((i) => productTerms.test((i.aiEvidenceQuote ?? '') + ' ' + (i.evidenceExcerpt ?? '')));
  return {
    total: items.length,
    aiJudged: judged.length,
    unjudged: unjudged.length,
    top7Unjudged,
    scoreInversion: +(top7Unjudged / 7).toFixed(3),
    infoSourceCount: infoSources.length,
    infoSourceRate: items.length ? +(infoSources.length / items.length).toFixed(3) : 0,
    infoSourceDomains: infoSources.map((i) => i.domain),
    anchoredCount: anchored.length,
    anchorRate: items.length ? +(anchored.length / items.length).toFixed(3) : 0,
    productRelevantEvidence: productRelevant.length,
    scoreRangeJudged: judged.length ? [Math.min(...judged.map((i) => i.matchScore)), Math.max(...judged.map((i) => i.matchScore))] : null,
    scoreRangeUnjudged: unjudged.length
      ? [Math.min(...unjudged.map((i) => i.matchScore)), Math.max(...unjudged.map((i) => i.matchScore))]
      : null,
  };
}

// ── 干预成本（核验点击数）──────────────────────────────
const approvals = sql(`SELECT count(*) FROM claim_approvals WHERE tenant_id='${tenantId}'`) || '0';
const claimsTotal = sql(`SELECT count(*) FROM claims WHERE tenant_id='${tenantId}' AND status != 'SUPERSEDED'`) || '0';

// ── 报告输出 ──────────────────────────────────────────────
console.log(`\n# 获客质量基线记分卡 · ${tenantName}\n`);
for (const f of frontiers) {
  const fs = scoreFrontier(f);
  console.log(`## 方向覆盖（${fs.country}）`);
  console.log(`- 模型提出方向 ${fs.directionsProposed} 个，实际探索 ${fs.directionsExplored} 个 —— 覆盖率 ${(fs.coverage * 100).toFixed(1)}%`);
  console.log(`- 执行轮次 ${fs.roundsTotal}，其中同方向变体塌陷轮 ${fs.roundsCollapsed}`);
  if (fs.unexplored.length) console.log(`- 未探索方向: ${fs.unexplored.slice(0, 8).join(' / ')}${fs.unexplored.length > 8 ? ' …' : ''}`);
}
for (const p of pools) {
  const ps = scorePool(p);
  console.log(`\n## 候选池质量（${p.countryCode}）`);
  console.log(`- 候选 ${ps.total} 家：AI 研判 ${ps.aiJudged} / 未研判 ${ps.unjudged}`);
  console.log(`- 评分倒挂：综合排序前 7 名中未研判 ${ps.top7Unjudged}/7（已研判分数带 ${ps.scoreRangeJudged} vs 未研判 ${ps.scoreRangeUnjudged}）`);
  console.log(`- 来源混淆：纯信息源混入候选池 ${ps.infoSourceCount}/${ps.total}（${(ps.infoSourceRate * 100).toFixed(0)}%）`);
  if (ps.infoSourceDomains.length) console.log(`  信息源域名: ${ps.infoSourceDomains.join(', ')}`);
  console.log(`- 证据锚定完备率 ${(ps.anchorRate * 100).toFixed(0)}%；引文提及目标产品品类 ${ps.productRelevantEvidence}/${ps.total}`);
}
console.log(`\n## 人工干预成本`);
console.log(`- 核验决策总数 ${approvals}（存活事实 ${claimsTotal} 条）`);
console.log(`\n## 结构性缺席（基线 = 0 by construction）`);
console.log(`- 采购角色验证：系统无此阶段——无字段承载「该实体是否真实买方」的验证结果`);
console.log(`- buyerRole 字段实况：存储的是方向标签（如「市政环卫与城市清洁服务商·扩展检索」）而非采购角色`);
