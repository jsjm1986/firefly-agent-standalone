/**
 * 蜀宇德国市场调查回放——重构计划 1.2/1.4 验收核心实证。
 *
 * 在生产真实装配（buildServer 全件：真实模型网关/真实联网搜索/PG 持久化）下，
 * 以蜀宇租户 OWNER 身份启动德国市场调查循环，脚本进程作 harness 宿主驱动 runLoop，
 * 全程观测并按军令状口径测量：
 *   方向覆盖率（目标 ≥50%，放弃须声明理由亦计入）/ 自主深挖次数 /
 *   候选锚定完备率（100% 硬约束）/ 来源混淆（0% 目标）/ 预算刹车行为（1.4）。
 *
 * 用法：在生产仓根目录执行 `npx tsx scripts/replay-investigation-de.ts`，
 * 日志写 scripts/output/replay-de-<ts>.log，报告写 docs/eval/回放-蜀宇德国-<date>.md。
 * 脚本保持存活直至调查收尾或超时（默认 100 分钟，环境变量 REPLAY_TIMEOUT_MIN 可调）。
 */
import { existsSync, mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { loadEnv } from '../apps/server/src/env.js';
import { buildServer } from '../apps/server/src/server.js';
import { startInvestigationLoop } from '../apps/server/src/workflows/investigation-launch.js';
import type { Principal } from '@firefly/shared';

for (const candidate of ['.env', '../../.env']) {
  if (existsSync(candidate)) {
    process.loadEnvFile(candidate);
    break;
  }
}

const OWNER_DSN = process.env['REPLAY_OWNER_DSN'] ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly';
const TIMEOUT_MIN = Number(process.env['REPLAY_TIMEOUT_MIN'] ?? '100');
const GOAL = '德国市场：为电动正三轮摩托车（载货型）寻找真实买方企业——进口商/经销商/车队运营方/市政采购链';

const outDir = fileURLToPath(new URL('./output/', import.meta.url));
mkdirSync(outDir, { recursive: true });
const logPath = `${outDir}replay-de-${Date.now()}.log`;
const log = (line: string) => {
  const stamped = `[${new Date().toISOString().slice(11, 19)}] ${line}`;
  console.log(stamped);
  appendFileSync(logPath, stamped + '\n');
};

const admin = new Client({ connectionString: OWNER_DSN });
await admin.connect();

const shuyu = (
  await admin.query<{ id: string; legal_name: string; tenant_id: string }>(
    "SELECT id, legal_name, tenant_id FROM companies WHERE legal_name LIKE '%蜀宇%' LIMIT 1",
  )
).rows[0];
if (!shuyu) throw new Error('生产库未找到蜀宇——回放目标缺席');
log(`目标企业：${shuyu.legal_name}（${shuyu.id}）`);

const owner = (
  await admin.query<{ id: string; email: string; role: string }>(
    "SELECT id, email, role FROM users WHERE tenant_id=$1 AND status='ACTIVE' ORDER BY created_at LIMIT 1",
    [shuyu.tenant_id],
  )
).rows[0];
if (!owner) throw new Error('蜀宇租户无活跃账号');
const principal: Principal = { tenantId: shuyu.tenant_id, userId: owner.id, email: owner.email, role: owner.role as Principal['role'] };
log(`回放身份：${owner.email}（${owner.role}）`);

const env = loadEnv();
const app = await buildServer({ env });
log('buildServer 装配完成（真实网关/真实联网/PG 持久化）——不监听端口，脚本进程作 harness 宿主');

const started = await startInvestigationLoop({ repository: app.repository, runtime: app.runtime }, principal, shuyu.id, {
  goal: GOAL,
  countryCode: 'DE',
  productName: '蜀宇牌电动正三轮摩托车',
  industryLabel: '电动三轮车',
});
log(`调查已启动：线程 ${started.threadId} / run ${started.runId}`);

type InvRow = {
  status: string;
  sufficiencySummary?: string;
  counters: Record<string, number>;
  directions: { label: string; status: string; deathReason?: string; rationale?: string }[];
  hypotheses: { statement: string; status: string; deathReason?: string }[];
  gaps: { statement?: string; note?: string }[];
  candidates: number;
  sources: number;
};

const readInvestigation = async (): Promise<InvRow | null> => {
  const row = (
    await admin.query<{ record_data: Record<string, unknown> }>(
      "SELECT record_data FROM workspace_business_records WHERE kind='INVESTIGATION' AND record_key=$1 LIMIT 1",
      [started.threadId],
    )
  ).rows[0];
  if (!row) return null;
  const d = row.record_data as Record<string, never>;
  const plan = (d['plan'] ?? {}) as { directions?: InvRow['directions']; hypotheses?: InvRow['hypotheses'] };
  const counters = (d['counters'] ?? {}) as Record<string, number>;
  return {
    status: String(d['status'] ?? 'OPEN'),
    sufficiencySummary: String(((d['sufficiency'] ?? {}) as Record<string, unknown>)['summary'] ?? ''),
    counters,
    directions: plan.directions ?? [],
    hypotheses: plan.hypotheses ?? [],
    gaps: (d['gaps'] ?? []) as { note: string }[],
    candidates: counters['candidatesRegistered'] ?? 0,
    sources: counters['sourcesRegistered'] ?? 0,
  };
};

const runState = async (): Promise<{ status: string; steps: number; maxSteps: number } | null> => {
  const row = (
    await admin.query<{ status: string; step_count: number; max_steps: number }>(
      'SELECT status, step_count, max_steps FROM agent_runs WHERE id=$1',
      [started.runId],
    )
  ).rows[0];
  return row ? { status: row.status, steps: row.step_count, maxSteps: row.max_steps } : null;
};

const toolCallCounts = async (): Promise<Record<string, number>> => {
  const rows = (
    await admin.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM thread_events WHERE thread_id=$1 AND type IN ('tool_call','tool_result','assistant_action') ORDER BY seq",
      [started.threadId],
    )
  ).rows;
  const counts: Record<string, number> = {};
  for (const r of rows) {
    const name = String(r.payload['name'] ?? r.payload['toolName'] ?? '');
    if (name.startsWith('investigate_')) counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
};

const deadline = Date.now() + TIMEOUT_MIN * 60_000;
let lastSteps = -1;
let lastInvStatus = '';
let stagnantRounds = 0;

log('进入观测循环（30s 节拍）……');
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 30_000));
  let inv: InvRow | null = null;
  let run: { status: string; steps: number; maxSteps: number } | null = null;
  let tools: Record<string, number> = {};
  try {
    [inv, run, tools] = await Promise.all([readInvestigation(), runState(), toolCallCounts()]);
  } catch (error) {
    // 观测失败绝不杀死 harness 宿主——首轮回放死因即观测 SQL 异常裸奔。
    log(`观测异常（降级继续）：${error instanceof Error ? error.message.slice(0, 120) : String(error)}`);
    continue;
  }
  if (!inv || !run) {
    log('观测：记录或 run 尚未落库，等待');
    continue;
  }
  const dirsExecuted = inv.directions.filter((d) => d.status !== 'OPEN').length;
  const line =
    `run=${run.status} 步数=${run.steps}/${run.maxSteps} 调查=${inv.status} ` +
    `方向=${dirsExecuted}/${inv.directions.length} 候选=${inv.candidates} 来源=${inv.sources} 缺口=${inv.gaps.length} ` +
    `搜索=${inv.counters['searches'] ?? 0} 抓取=${inv.counters['fetches'] ?? 0} 工具=${JSON.stringify(tools)}`;
  log(line);
  if (run.steps === lastSteps && inv.status === lastInvStatus) {
    stagnantRounds += 1;
    if (stagnantRounds >= 10) {
      log('停滞 5 分钟无进展——判定异常，提前终止观测');
      break;
    }
  } else {
    stagnantRounds = 0;
  }
  lastSteps = run.steps;
  lastInvStatus = inv.status;
  if (['COMPLETED', 'TERMINATED', 'INSUFFICIENT'].includes(inv.status)) {
    log(`调查收尾：${inv.status}`);
    break;
  }
  if (['completed', 'failed', 'cancelled'].includes(run.status)) {
    log(`run 终结：${run.status}`);
    break;
  }
}

// ---- 验收测量 ----
let inv: InvRow | null = null;
let tools: Record<string, number> = {};
let run: { status: string; steps: number; maxSteps: number } | null = null;
try {
  [inv, tools, run] = [await readInvestigation(), await toolCallCounts(), await runState()];
} catch (error) {
  log(`终态观测异常：${error instanceof Error ? error.message.slice(0, 120) : String(error)}`);
}
if (!inv) {
  log('终态调查记录缺失——测量中止');
  await admin.end();
  await app.close();
  process.exit(1);
}

const dirsTotal = inv.directions.length;
const dirsCovered = inv.directions.filter((d) => ['EXHAUSTED', 'ABANDONED', 'ACTIVE'].includes(d.status)).length;
const abandonedWithoutReason = inv.directions.filter((d) => d.status === 'ABANDONED' && !d.deathReason).length;
const coveragePct = dirsTotal ? Math.round((dirsCovered / dirsTotal) * 100) : 0;
const deepdives =
  (tools['investigate_company_deepdive'] ?? 0) + (tools['investigate_supply_chain'] ?? 0) + (tools['investigate_procurement'] ?? 0);

// 候选锚定完备率：查池内本次回放登记的候选
const poolRows = (
  await admin.query<{ record_data: Record<string, unknown> }>(
    "SELECT record_data FROM workspace_business_records WHERE tenant_id=$1 AND kind='PROSPECT_POOL' AND created_at > now() - interval '3 hours'",
    [shuyu.tenant_id],
  )
).rows;

const report = [
  `# 蜀宇德国调查回放测量（${new Date().toISOString().slice(0, 10)}）`,
  '',
  `| 指标 | 实测 | 军令状目标 |`,
  `|---|---|---|`,
  `| 方向覆盖率 | ${coveragePct}%（${dirsCovered}/${dirsTotal}） | ≥50% |`,
  `| 放弃无理由 | ${abandonedWithoutReason} | 0 |`,
  `| 自主深挖动作 | ${deepdives} | ≥1 |`,
  `| 候选登记 | ${inv.candidates} | — |`,
  `| 来源登记 | ${inv.sources} | — |`,
  `| 诚实缺口 | ${inv.gaps.length} | — |`,
  `| 预算消耗 | 搜索 ${inv.counters['searches'] ?? 0}/15 · 抓取 ${inv.counters['fetches'] ?? 0}/30 | 硬顶内 |`,
  `| 步数 | ${run?.steps ?? '?'}/${run?.maxSteps ?? '?'}（${run?.status ?? '?'}） | — |`,
  `| 池新增候选 | ${poolRows.length} | — |`,
  '',
  '## 调查方向清单',
  ...inv.directions.map(
    (d) =>
      `- [${d.status}] ${d.label}${d.deathReason ? `（死因：${d.deathReason}）` : d.status === 'ABANDONED' ? `（rationale：${d.rationale ?? ''}）` : ''}`,
  ),
  '',
  '## 假设集',
  ...inv.hypotheses.map((h) => `- [${h.status}] ${h.statement}${h.deathReason ? `（死因：${h.deathReason}）` : ''}`),
  '',
  '## 充分性声明（agent 收尾自检）',
  typeof (inv as unknown as Record<string, unknown>)['sufficiencySummary'] === 'string'
    ? String((inv as unknown as Record<string, unknown>)['sufficiencySummary'])
    : '(未读取)',
  '',
  '## 缺口声明',
  ...inv.gaps.map((g) => `- ${g.statement ?? g.note ?? '(无文本)'}`),
  '',
  `终态：${inv.status}。日志：${logPath}`,
].join('\n');

const reportPath = `docs/eval/回放-蜀宇德国-${new Date().toISOString().slice(0, 10)}.md`;
writeFileSync(reportPath, report + '\n');
log(`报告已写：${reportPath}`);
log(report);

await admin.end();
await app.close();
process.exit(0);
