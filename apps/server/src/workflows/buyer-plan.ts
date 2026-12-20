import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineWorkflow, StepRetriesExhaustedError, type WorkflowContext } from '@firefly/durable';
import { AppError, type BuyerPlan, type Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { loadBusinessClaims } from '../db/profile-facts.js';
import { profileReadiness } from './profile-readiness.js';
import { matchingTarget } from './market-selection.js';
import type { WorkflowRunner } from './runner.js';

const kind = 'BUYER_PLAN';
const uuid = z.string().uuid();
export const planRequest = z.object({
  targetId: uuid.describe('已选目标市场的 targetId，由 enterprise_brief 或 buyer_plan_list 返回'),
  action: z.enum(['start', 'pause', 'resume', 'cancel']),
  dailyLimit: z.number().int().min(1).max(30).optional(),
  days: z.number().int().min(1).max(30).optional(),
  revision: z.number().int().nonnegative().optional(),
  basis: z.string().optional(),
});
export const cycleInput = z.object({
  companyId: uuid,
  targetId: uuid,
  activation: uuid,
  userId: uuid,
  cycles: z.number().int().min(1).max(30),
});
type Cycle = z.output<typeof cycleInput>;
type Plan = BuyerPlan & { activation: string; userId: string; basis: string };
const publicPlan = ({ activation: _activation, userId: _user, basis: _basis, ...view }: Plan): BuyerPlan => view;
const changed = () => new AppError(409, 'PLAN_CHANGED', '计划或市场依据已变化，请刷新后重新确认');
const running = (plan: Plan | undefined, input: Cycle): plan is Plan =>
  plan?.status === 'ACTIVE' && plan.activation === input.activation && plan.userId === input.userId;

async function current(repo: Repository, p: Principal, companyId: string, targetId: string) {
  const row = (await repo.listWorkspaceRecords(p, companyId, kind, targetId)).find((r) => r.recordKey === targetId);
  return row?.data as Plan | undefined;
}

export async function buyerPlans(repo: Repository, p: Principal, companyId: string) {
  return (await repo.listWorkspaceRecords(p, companyId, kind)).map((row) => publicPlan(row.data as Plan));
}

async function save(repo: Repository, p: Principal, companyId: string, plan: Plan, event: string) {
  return repo.atomic(p, 'buyer-plan:' + plan.targetId, async () => {
    const row = await repo.writeWorkspaceRevision(p, companyId, kind, plan.targetId, plan.revision, plan);
    if (!row) throw changed();
    const saved = row.data as Plan;
    await repo.appendAudit(p, {
      action: 'BUYER_PLAN_' + event,
      entityType: 'workspace_record',
      entityId: row.id,
      after: publicPlan(saved),
    });
    return saved;
  });
}

async function authority(repo: Repository, p: Principal) {
  const member = (await repo.listTenantMembers(p)).find((m) => m.id === p.userId);
  if (!member || member.status !== 'ACTIVE' || !['OWNER', 'ADMIN', 'OPERATOR'].includes(member.role))
    throw new AppError(403, 'PLAN_FORBIDDEN', '发起人已无权执行买家研究');
}

async function scope(repo: Repository, p: Principal, companyId: string, targetId: string) {
  const selected = await matchingTarget(repo, p, companyId, { id: targetId });
  const { product, countryCode, report, fingerprint, applications, requiredSignals, buyerSegments, hsCode } = selected;
  const readiness = profileReadiness(await loadBusinessClaims(repo, p, companyId, product, 'working'), product);
  if (!readiness.hasProduct || !readiness.hasUse)
    throw new AppError(409, 'PRODUCT_NOT_READY', '请先核对本产品或服务及用途的原文，再设置自动研究');
  const basis = createHash('sha256')
    .update(
      JSON.stringify([
        targetId,
        report.id,
        report.version,
        product,
        countryCode,
        fingerprint,
        applications,
        requiredSignals,
        buyerSegments,
        hsCode,
      ]),
    )
    .digest('hex');
  return { basis, product, country: countryCode, reportId: report.id, simulated: report.modelMode === 'simulated' };
}

export async function prepareBuyerPlan(repo: Repository, p: Principal, companyId: string, request: z.infer<typeof planRequest>) {
  const input = planRequest.parse(request);
  const previous = await current(repo, p, companyId, input.targetId);
  const revision = previous?.revision ?? 0;
  if (input.revision !== undefined && input.revision !== revision) throw changed();
  if (input.action !== 'start' && !previous) throw new AppError(404, 'PLAN_NOT_FOUND', '找不到这项买家计划');
  await authority(repo, p);
  if (input.action === 'start') {
    if (previous && !['CANCELLED', 'COMPLETED'].includes(previous.status))
      throw new AppError(409, 'PLAN_EXISTS', '该市场已有计划，请先暂停、恢复或结束原计划');
    const range = await scope(repo, p, companyId, input.targetId);
    if (input.basis && input.basis !== range.basis) throw changed();
    return {
      ...range,
      targetId: input.targetId,
      dailyLimit: input.dailyLimit ?? 10,
      days: input.days ?? 7,
      completed: 0,
      total: 0,
      revision,
      userId: p.userId,
      activation: randomUUID(),
      status: 'ACTIVE' as const,
      nextAt: new Date().toISOString(),
      lastJobId: null,
      lastCount: 0,
      message: '等待首轮研究',
    } satisfies Plan;
  }
  if (!previous || ['COMPLETED', 'CANCELLED'].includes(previous.status)) throw changed();
  if (input.action === 'resume') {
    if (previous.status === 'ACTIVE' || (await scope(repo, p, companyId, input.targetId)).basis !== previous.basis) throw changed();
    return {
      ...previous,
      userId: p.userId,
      activation: randomUUID(),
      status: 'ACTIVE' as const,
      nextAt: previous.nextAt ?? new Date().toISOString(),
      message: '按原计划继续研究',
    };
  }
  if (input.action === 'pause' && previous.status !== 'ACTIVE') throw changed();
  return input.action === 'pause'
    ? { ...previous, status: 'PAUSED' as const, message: '已暂停，后续轮次暂停执行' }
    : { ...previous, status: 'CANCELLED' as const, nextAt: null, message: '计划已结束，保留历史结果' };
}

export async function changeBuyerPlan(
  repo: Repository,
  runner: WorkflowRunner,
  p: Principal,
  companyId: string,
  input: z.infer<typeof planRequest>,
) {
  if (input.revision === undefined || (input.action === 'start' && !input.basis)) throw changed();
  const next = await prepareBuyerPlan(repo, p, companyId, input);
  if (next.status === 'ACTIVE' && !runner.persistent) throw new AppError(409, 'SCHEDULER_REQUIRED', '自动计划需要启用持久化任务服务');
  const saved = await save(repo, p, companyId, next, input.action.toUpperCase());
  if (saved.status !== 'ACTIVE') return publicPlan(saved);
  try {
    await runner.startWorkflow(
      'daily_buyers',
      {
        companyId,
        userId: p.userId,
        targetId: saved.targetId,
        activation: saved.activation,
        cycles: saved.days - saved.completed,
      },
      { tenantId: p.tenantId, idempotencyKey: saved.activation },
    );
  } catch {
    await save(repo, p, companyId, { ...saved, status: 'BLOCKED', message: '任务服务未能启动，请恢复计划' }, 'BLOCKED');
    throw new AppError(503, 'PLAN_UNAVAILABLE', '任务服务未能启动，计划已暂停');
  }
  return publicPlan(saved);
}

export async function checkPlan(repo: Repository, p: Principal, companyId: string, targetId: string, activation: string) {
  const plan = await current(repo, p, companyId, targetId);
  if (!plan || plan.status !== 'ACTIVE' || plan.activation !== activation || plan.userId !== p.userId) throw changed();
  await authority(repo, p);
  if ((await scope(repo, p, companyId, targetId)).basis !== plan.basis) throw changed();
  return plan;
}

type Research = (
  ctx: WorkflowContext,
  plan: BuyerPlan,
  input: Cycle,
  jobId: string,
  round: number,
) => Promise<{ count: number; simulated: boolean; warning: string }>;

export function dailyBuyers(repo: Repository, research: Research) {
  return defineWorkflow({
    name: 'daily_buyers',
    inputSchema: cycleInput,
    async run(ctx, input) {
      const { companyId, userId, targetId } = input;
      const p: Principal = { tenantId: ctx.tenantId, userId, email: '', role: 'OPERATOR' };
      try {
        for (let round = 0; round < input.cycles; round++) {
          // 轮次、唤醒时间和批次 ID 都来自持久化检查点，重启重放时不能重新计算。
          const tick = await ctx.step('schedule-' + round, async () => {
            const plan = await current(repo, p, companyId, targetId);
            if (!running(plan, input)) return null;
            return { jobId: randomUUID(), delay: Math.max(0, Date.parse(plan.nextAt!) - Date.now()) };
          });
          if (!tick) return { stopped: true };
          if (tick.delay) await ctx.sleep(tick.delay);
          const plan = await ctx.step('authorize-' + round, async () => {
            const state = await current(repo, p, companyId, targetId);
            return running(state, input) ? checkPlan(repo, p, companyId, targetId, input.activation) : null;
          });
          if (!plan) return { stopped: true };
          const result = await research(ctx, plan, input, tick.jobId, round);
          await ctx.step('record-' + round, async () => {
            const state = await current(repo, p, companyId, targetId);
            if (!running(state, input) || state.lastJobId === tick.jobId) return;
            const completed = state.completed + 1;
            const done = completed >= state.days;
            await save(
              repo,
              p,
              companyId,
              {
                ...state,
                completed,
                total: state.total + result.count,
                lastCount: result.count,
                lastJobId: tick.jobId,
                status: done ? 'COMPLETED' : 'ACTIVE',
                simulated: result.simulated,
                nextAt: done ? null : new Date(Date.now() + 86_400_000).toISOString(),
                message: result.warning || (result.count ? '本轮新增 ' + result.count + ' 家候选，等待筛选' : '本轮没有新的合适候选'),
              },
              'RESULT',
            );
          });
        }
        return { completed: true };
      } catch (error) {
        // 持久化引擎通过控制流异常挂起/重试，不可吞掉。
        if (!(error instanceof AppError || error instanceof StepRetriesExhaustedError)) throw error;
        await ctx.step('block-plan', async () => {
          const state = await current(repo, p, companyId, targetId);
          if (running(state, input))
            await save(
              repo,
              p,
              companyId,
              {
                ...state,
                status: 'BLOCKED',
                message: error instanceof AppError ? error.message : '研究暂时失败，请检查数据源和额度后恢复',
              },
              'BLOCKED',
            );
        });
        throw error;
      }
    },
  });
}
