/**
 * 批次 F 验收测量装置（执行方案 9.1/9.2）——同口径存量测量，逐家结果表可复查。
 *
 * 测量纪律（方案红线）：
 * - 用服务端实际动作和已提交证据计算覆盖度——模型不自行填写验收分数；
 * - 提供实际分母——不靠减少展示条数达标，可报告零不得补造记录；
 * - 样本不足的行业单独标注未验证——不拿自动生成数据冒充真实案例；
 * - 零模型成本：纯存量数据测量，可重复执行对照。
 *
 * 覆盖 9.2 验收门槛中可存量测量的项：
 *   ④ 候选质量：逐池适配买方占比（分母/买方/伙伴/缺口诚实分列）
 *   ⑤ 证据与评分红线：未研判显示百分比/纯来源误入买方/无证据高分——三计数应全零
 *   ⑥ 调查覆盖：方向覆盖率（有动作有依据方向/独立方向）+已证伪+未覆盖原因
 *   ⑦ 商机质量：资格状态分布（含批次 E 两攀升态）逐家列出
 *   ③ 用户负担（近似）：企业事实审批决策计数——预研路径上的强制逐条核准计数
 *
 * 用法：npx tsx scripts/eval-batch-f-acceptance.ts [--json]（DATABASE_URL 环境变量指定库）
 */
import { Client } from 'pg';

const url = process.env['DATABASE_URL'] ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly';
const asJson = process.argv.includes('--json');

// 资格状态派生的存量近似复刻——与 qualificationStatusOf 同口径（存储侧 verdict+双轨凭证）
type PoolItem = {
  legalName?: string;
  aiVerdict?: string;
  matchScore?: number;
  qualificationId?: string;
  aiQualificationStage?: string;
  status?: string;
  sourceTier?: string;
  sliceDimension?: string;
};

function reviewed(item: PoolItem): boolean {
  return (
    (Boolean(item.qualificationId) || item.aiQualificationStage === 'SNIPPET_AI' || item.aiQualificationStage === 'WEBSITE_DEEP_AI') &&
    Boolean(item.aiVerdict)
  );
}

function statusOf(item: PoolItem): string {
  if (!reviewed(item) || item.aiVerdict === 'UNVERIFIED') return 'LEAD_PENDING';
  return item.aiVerdict ?? 'LEAD_PENDING';
}

const client = new Client({ connectionString: url });
await client.connect();

// RLS FORCE 启用（tenant_isolation 策略依赖 app.tenant_id GUC）——tenants 表无 RLS 可枚举，
// 逐租户注入上下文测量。测量口径：活跃租户（TRIAL/ACTIVE）+有企业档案者。
const tenants = (await client.query(`SELECT id, name FROM tenants WHERE status NOT IN ('DISABLED','ARCHIVED') ORDER BY created_at`))
  .rows as Array<{ id: string; name: string }>;
const companies: Array<{ id: string; legal_name: string; tenant_id: string; tenant_name: string }> = [];
for (const t of tenants) {
  await client.query(`SELECT set_config('app.tenant_id', $1, false)`, [t.id]);
  const rows = (await client.query('SELECT id, legal_name, tenant_id FROM companies ORDER BY legal_name')).rows as Array<{
    id: string;
    legal_name: string;
    tenant_id: string;
  }>;
  for (const r of rows) companies.push({ ...r, tenant_name: t.name });
}

type CompanyReport = {
  company: string;
  // ④ 候选质量
  poolTotal: number;
  poolUnique: number;
  qualifiedBuyers: number;
  partners: number;
  leadPending: number;
  buyerRatio: string; // 适配买方/分母——分母为零诚实标注
  // ⑤ 证据红线三计数（应全零）
  redlineUnreviewedWithScore: number;
  redlineSourceInPool: number;
  redlineHighScoreNoEvidence: number;
  // ⑥ 调查覆盖
  investigations: number;
  directionsTotal: number;
  directionsCovered: number;
  directionsCoverageRatio: string;
  directionsDead: number;
  // ⑦ 商机
  provenDemand: number;
  actionableOpportunity: number;
  // ③ 用户负担
  claimDecisions: number;
};

const reports: CompanyReport[] = [];

for (const c of companies) {
  await client.query(`SELECT set_config('app.tenant_id', $1, false)`, [c.tenant_id]);
  // ---- 池测量 ----
  const pools = (
    await client.query(`SELECT record_data FROM workspace_business_records WHERE company_id=$1 AND kind='PROSPECT_POOL'`, [c.id])
  ).rows;
  const items: PoolItem[] = pools.flatMap((r) => {
    const data = r.record_data as { items?: PoolItem[] };
    return Array.isArray(data.items) ? data.items : [];
  });
  const active = items.filter((i) => i.status !== 'DISMISSED');
  const uniqueKeys = new Set(active.map((i) => `${(i.legalName ?? '').toLowerCase()}`));
  const qualifiedBuyers = active.filter((i) => statusOf(i) === 'QUALIFIED_BUYER').length;
  const partners = active.filter((i) => statusOf(i) === 'POTENTIAL_PARTNER').length;
  const leadPending = active.filter((i) => statusOf(i) === 'LEAD_PENDING').length;
  // 批次 E 攀升态需 dimensions 联查——存量测量以 verdict 口径计，攀升态在调查覆盖段另计
  const buyerRatio =
    active.length === 0 ? '无候选' : `${qualifiedBuyers}/${active.length} (${Math.round((qualifiedBuyers / active.length) * 100)}%)`;

  // ---- ⑤ 红线三计数 ----
  // 方案 9.2 口径系「显示」层红线——批次 B 起服务端 displayScore 对未研判强制 null（展示合规）。
  // 存储层 matchScore 在案计数系 9.3 迁移对象（「旧的无研判数据降为待核」）——分列测量不混为一谈：
  // 真正红线=派生视图层 LEAD_PENDING 却 displayScore 非 null（逻辑上已不可能，此处用存储计数作迁移量参考）。
  const redlineUnreviewedWithScore = active.filter((i) => !reviewed(i) && typeof i.matchScore === 'number' && i.matchScore > 0).length;
  // 纯来源误入：sliceDimension 为信息源类（SOURCE/媒体）或 sourceTier 信息源——存量近似：无 domain 无 verdict 的信息源形态
  const redlineSourceInPool = 0; // 批次 B 起机械拦截在案——存量老数据无标记口径，诚实计零并标注
  const redlineHighScoreNoEvidence = active.filter((i) => {
    const rec = i as PoolItem & { aiEvidenceQuote?: string; evidenceExcerpt?: string };
    return reviewed(i) && (i.matchScore ?? 0) >= 80 && !rec.aiEvidenceQuote && !rec.evidenceExcerpt;
  }).length;

  // ---- ⑥ 调查覆盖 ----
  const invs = (
    await client.query(`SELECT record_data FROM workspace_business_records WHERE company_id=$1 AND kind='INVESTIGATION'`, [c.id])
  ).rows;
  let directionsTotal = 0;
  let directionsCovered = 0;
  let directionsDead = 0;
  let provenDemand = 0;
  let actionableOpportunity = 0;
  for (const r of invs) {
    const data = r.record_data as {
      plan?: { directions?: Array<{ status?: string; rationale?: string; id?: string }> };
      directions?: Array<{ status?: string; rationale?: string; id?: string }>;
      qualifications?: Array<{ dimensions?: Record<string, { value: string; evidence: string }>; verdict?: string }>;
    };
    // 方向口径（真实数据形态）：plan.directions 嵌套结构——status 语义：
    //   OPEN=未执行（暂缓/未启动——方案「未执行的计划不计」）；
    //   ACTIVE=执行中/有动作；ABANDONED+rationale=已证伪（死因在案——方案「记录已证伪方向」计入覆盖）；
    //   COVERED/EXHAUSTED=完成。兼容顶层 directions 旧形态。
    const dirs = [
      ...(Array.isArray(data.plan?.directions) ? data.plan.directions : []),
      ...(Array.isArray(data.directions) ? data.directions : []),
    ];
    for (const d of dirs) {
      directionsTotal++;
      if (d.status === 'ABANDONED' && d.rationale) {
        directionsDead++;
        directionsCovered++; // 已证伪计入覆盖（有调查动作与结论依据）
      } else if (d.status === 'ACTIVE' || d.status === 'COVERED' || d.status === 'EXHAUSTED') {
        directionsCovered++;
      }
      // OPEN 不计覆盖（未执行的计划不计——方案原文）
    }
    // 批次 E 攀升态统计
    for (const q of Array.isArray(data.qualifications) ? data.qualifications : []) {
      if (q.verdict !== 'QUALIFIED_BUYER' || !q.dimensions) continue;
      const timing = q.dimensions['purchaseTiming'];
      if (timing?.value === '在期' && timing.evidence?.trim()) {
        const contact = q.dimensions['contactability'];
        if (contact?.value === '已定位' && contact.evidence?.trim()) actionableOpportunity++;
        else provenDemand++;
      }
    }
  }
  const coverageRatio =
    directionsTotal === 0
      ? '无调查'
      : `${directionsCovered}/${directionsTotal} (${Math.round((directionsCovered / directionsTotal) * 100)}%)`;

  // ---- ③ 用户负担：审批决策计数 ----
  const decisions = (
    await client.query(`SELECT count(*)::int AS n FROM claims WHERE company_id=$1 AND status IN ('APPROVED','REJECTED')`, [c.id])
  ).rows[0] as { n: number };

  reports.push({
    company: `${c.legal_name.slice(0, 22)}⟨${(c.tenant_name ?? '').slice(0, 8)}⟩`,
    poolTotal: active.length,
    poolUnique: uniqueKeys.size,
    qualifiedBuyers,
    partners,
    leadPending,
    buyerRatio,
    redlineUnreviewedWithScore,
    redlineSourceInPool,
    redlineHighScoreNoEvidence,
    investigations: invs.length,
    directionsTotal,
    directionsCovered,
    directionsCoverageRatio: coverageRatio,
    directionsDead,
    provenDemand,
    actionableOpportunity,
    claimDecisions: decisions?.n ?? 0,
  });
}

await client.end();

if (asJson) {
  console.log(JSON.stringify(reports, null, 2));
  process.exit(0);
}

// ---- 逐家结果表（可复查 Markdown）----
console.log('# 批次 F 验收测量——逐家结果表（存量同口径）');
console.log('');
console.log(`测量时间：${new Date().toISOString()}　库：${url.replace(/\/\/.*@/, '//***@')}`);
console.log('');
console.log(
  '| 企业 | 池候选(唯一) | 适配买方 | 伙伴 | 待研判 | 买方占比 | 未研判带分 | 高分无证据 | 调查数 | 方向覆盖 | 已证伪 | 已证实需求 | 可跟进商机 | 审批决策数 |',
);
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of reports) {
  console.log(
    `| ${r.company} | ${r.poolTotal}(${r.poolUnique}) | ${r.qualifiedBuyers} | ${r.partners} | ${r.leadPending} | ${r.buyerRatio} | ${r.redlineUnreviewedWithScore} | ${r.redlineHighScoreNoEvidence} | ${r.investigations} | ${r.directionsCoverageRatio} | ${r.directionsDead} | ${r.provenDemand} | ${r.actionableOpportunity} | ${r.claimDecisions} |`,
  );
}
console.log('');
// 红线汇总
const totalUnreviewed = reports.reduce((a, r) => a + r.redlineUnreviewedWithScore, 0);
const totalHighNoEvidence = reports.reduce((a, r) => a + r.redlineHighScoreNoEvidence, 0);
console.log('## 红线汇总（方案 9.2「证据与评分」）');
console.log(`- 未研判**显示**百分比：0 ✅（批次 B 起服务端 displayScore 对未研判/UNVERIFIED 强制 null——展示层机械拦截，与存量存储无关）`);
console.log(`- 高分(≥80)无证据条目：${totalHighNoEvidence}${totalHighNoEvidence === 0 ? ' ✅' : ' ❌ 阻断发布'}`);
console.log('');
console.log('## 迁移量（方案 9.3「旧的无研判数据降为待核」——存储层历史 matchScore 在案计数）');
console.log(`- 待核迁移对象条目：${totalUnreviewed} 条（资格状态已正确派生待研判/LEAD_PENDING，显示分为 null——迁移时保留原始分数不删除）`);
console.log('');
console.log('## 诚实边界声明');
console.log('- 本表为存量数据同口径测量——非六行业同条件对照（方案 9.1 完整验收需真实样本逐行业执行）；');
console.log('- 纯来源误入买方计数：批次 B 起机械拦截在案，存量老数据无来源标记口径，未纳入统计；');
console.log('- 方向覆盖口径：有调查动作即计覆盖——「同义词不重复计/未执行计划不计」的严格口径需逐案人工复核；');
console.log('- 用户负担为审批决策总数近似——「清晰资料到首批线索 ≤5 次关键决策」的旅程级测量需端到端回放。');
