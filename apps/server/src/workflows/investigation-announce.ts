/**
 * 调查成果送达桥（升级通道拼图 2）：调查循环是后台 harness 运行而非 workflow——
 * 完成时天然无宣告，成果静默躺在 topic 线程里用户不可见。本扫描器周期巡检：
 * 终态（COMPLETED/EXHAUSTED/FAILED）且未宣告的调查 → announce 到企业唯一主对话，
 * 记录 announcedAt 幂等（dedupeKey 双保险）——进程重启、扫描重叠均不产生重复宣告。
 *
 * 诚实闭环纪律：EXHAUSTED/FAILED 同样宣告——「查过了、公开渠道不可得/中断」
 * 与「查到了」都是用户需要知道的事实，静默才是事故。
 */
import type { Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { InvestigationData } from '../tools/investigate.js';
import { INVESTIGATION_KIND } from '../tools/investigate.js';
import { announceToMainThread, type AnnounceDeps } from './announce.js';

const SCAN_USER_ID = '00000000-0000-4000-8000-000000000000';

type TerminalStatus = 'COMPLETED' | 'EXHAUSTED' | 'FAILED';

function buildAnnouncePayload(data: InvestigationData, recordKey: string): { title: string; summary: string } | null {
  const goal = data.goal.slice(0, 60);
  if (data.status === 'COMPLETED') {
    const suffSummary = data.sufficiency?.summary?.trim();
    const candidates = data.counters.candidatesRegistered;
    const gaps = data.gaps.length;
    const bits: string[] = [];
    if (suffSummary) bits.push(suffSummary);
    const stats: string[] = [];
    if (candidates > 0) stats.push(`入池候选 ${candidates} 家`);
    if (gaps > 0) stats.push(`诚实缺口 ${gaps} 项`);
    if (stats.length) bits.push(`（${stats.join('，')}）`);
    return {
      title: `调查完成：${goal}`,
      summary: bits.join('\n').slice(0, 900) || `调查「${goal}」已完成，未发现可报告成果。`,
    };
  }
  if (data.status === 'EXHAUSTED') {
    const gapNote = data.gaps.length ? `已声明 ${data.gaps.length} 项缺口。` : '';
    return {
      title: `调查预算耗尽：${goal}`,
      summary: `调查「${goal}」在预算上限内未能充分覆盖——${gapNote}宁可如实交代不足，不作填补式编造。可追加限制后重启，或换方向人工介入。`,
    };
  }
  if (data.status === 'FAILED') {
    return {
      title: `调查中断：${goal}`,
      summary: `调查「${goal}」执行中断且重驱次数耗尽——如实交代。可在调查线程内 steer 继续，或重新发起。`,
    };
  }
  return null;
}

/** 诚实闭环回写：自动触发的联络专项调查终态后，把结果分类写回候选池条目——
 * ENRICHED（联系方式已在池）/ UNAVAILABLE（公开渠道穷尽不可得）/ INCONCLUSIVE（调查未竟）。
 * 用户 UX 三态的第三态由此获得真实支撑，而非永远的「待补充」。 */
export async function writeBackProspectOutcome(
  repository: Repository,
  principal: Principal,
  companyId: string,
  data: InvestigationData,
): Promise<boolean> {
  const trigger = data.autoTrigger;
  if (!trigger || trigger.kind !== 'contact-enrichment') return true;
  const rows = await repository.listWorkspaceRecords(principal, companyId, 'PROSPECT_POOL', trigger.frontierKey).catch(() => []);
  const hit = rows.find((row) => row.recordKey === trigger.frontierKey);
  if (!hit) return true;
  const items = (hit.data?.['items'] as Array<Record<string, unknown>> | undefined) ?? [];
  const idx = items.findIndex((item) => item['id'] === trigger.prospectId);
  if (idx < 0) return true;
  const item = items[idx]!;
  if (item['contactInvestigationOutcome']) return true;
  let outcome: 'ENRICHED' | 'UNAVAILABLE' | 'INCONCLUSIVE';
  if (data.status === 'COMPLETED') {
    const emails = (item['discoveredEmails'] as unknown[] | undefined)?.length ?? 0;
    const phones = (item['discoveredPhones'] as unknown[] | undefined)?.length ?? 0;
    outcome = emails + phones > 0 ? 'ENRICHED' : 'UNAVAILABLE';
  } else {
    outcome = 'INCONCLUSIVE';
  }
  const nextItems = items.slice();
  nextItems[idx] = { ...item, contactInvestigationOutcome: outcome };
  // 写入失败即 resolved=false——扫描器不标 outcomeWrittenAt，下轮重试；
  // 静默吞错会把瞬时故障固化成永久缺失（诚实闭环纪律）。
  try {
    await repository.updateWorkspaceRecord(principal, companyId, 'PROSPECT_POOL', trigger.frontierKey, {
      ...(hit.data as Record<string, unknown>),
      items: nextItems,
    });
    return true;
  } catch {
    return false;
  }
}

/** 扫描一个企业的调查记录，宣告所有未送达的终态调查。 */
async function scanCompanyInvestigations(
  repository: Repository,
  announce: AnnounceDeps | undefined,
  principal: Principal,
  companyId: string,
): Promise<{ announced: number }> {
  const rows = await repository.listWorkspaceRecords(principal, companyId, INVESTIGATION_KIND).catch(() => []);
  let announced = 0;
  for (const row of rows) {
    const data = row.data as unknown as InvestigationData & { announcedAt?: string };
    if (!['COMPLETED', 'EXHAUSTED', 'FAILED'].includes(data.status)) continue;
    // 补丁累积单次写入：outcomeWrittenAt 闸保证回写只执行一轮——
    // 否则每条自动触发调查终态后每分钟白读一次池记录（年积千条级浪费）。
    const patch: Record<string, unknown> = {};
    if (!data.outcomeWrittenAt) {
      const resolved = await writeBackProspectOutcome(repository, principal, companyId, data).catch(() => false);
      if (resolved) patch['outcomeWrittenAt'] = new Date().toISOString();
    }
    if (data.announcedAt) {
      if (Object.keys(patch).length) {
        await repository
          .updateWorkspaceRecord(principal, companyId, INVESTIGATION_KIND, row.recordKey, {
            ...(data as unknown as Record<string, unknown>),
            ...patch,
          })
          .catch(() => undefined);
      }
      continue;
    }
    // 新鲜度闸门：终态超过 48h 的历史调查静默埋葬（标记不宣告）——
    // 上线首扫若补发全部存量会造成主对话噪音洪水；陈旧成果对用户已不是新闻。
    const FRESH_WINDOW_MS = 48 * 60 * 60 * 1000;
    const updatedMs = Date.parse(data.updatedAt ?? '') || 0;
    const stale = updatedMs > 0 && Date.now() - updatedMs > FRESH_WINDOW_MS;
    const payload = buildAnnouncePayload(data, row.recordKey);
    if (!payload) continue;
    if (stale) {
      await repository
        .updateWorkspaceRecord(principal, companyId, INVESTIGATION_KIND, row.recordKey, {
          ...(data as unknown as Record<string, unknown>),
          ...patch,
          announcedAt: new Date().toISOString(),
        })
        .catch(() => undefined);
      continue;
    }
    const res = await announceToMainThread(announce, principal, companyId, {
      dedupeKey: `inv-announce:${row.recordKey}`,
      category: 'workflow',
      title: payload.title,
      summary: payload.summary,
      actionPrompt: `查看调查线程完整过程与证据（线程「调查：${data.goal.slice(0, 30)}」），或指示下一步动作`,
    });
    // 宣告成功或 dedupe 命中（已发）都标记——避免每轮重复尝试
    const nowIso = new Date().toISOString();
    await repository
      .updateWorkspaceRecord(principal, companyId, INVESTIGATION_KIND, row.recordKey, {
        ...(data as unknown as Record<string, unknown>),
        ...patch,
        announcedAt: nowIso,
      })
      .catch(() => undefined);
    if (res.published) announced += 1;
  }
  return { announced };
}

/** 全租户巡检入口（对齐 scanDueSocialPosts 模式）：返回送达统计。 */
export async function scanCompletedInvestigations(
  repository: Repository,
  announce: AnnounceDeps | undefined,
  tenantIds: string[],
): Promise<{ announced: number; scanned: number }> {
  let announced = 0;
  let scanned = 0;
  for (const tenantId of tenantIds) {
    const principal: Principal = {
      tenantId,
      userId: SCAN_USER_ID,
      email: 'investigation-scan@firefly.local',
      role: 'OWNER',
    };
    const companies = await repository.listCompanies(principal).catch(() => []);
    for (const company of companies) {
      scanned += 1;
      const res = await scanCompanyInvestigations(repository, announce, principal, company.id).catch(() => ({ announced: 0 }));
      announced += res.announced;
    }
  }
  return { announced, scanned };
}
