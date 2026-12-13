import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineWorkflow, StepRetriesExhaustedError } from '@firefly/durable';
import { AppError, type CarePlan, type Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { reviewRelationships } from './relationship-care.js';
import type { WorkflowRunner } from './runner.js';

const kind = 'RELATIONSHIP_CARE';
const key = 'daily';
const actor = z.object({ companyId: z.uuid(), userId: z.uuid(), activation: z.uuid(), cycles: z.number().int().min(1).max(365) });
export const careRequest = z.object({
  action: z.enum(['start', 'pause', 'resume', 'cancel']),
  days: z.number().int().min(1).max(365).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  revision: z.number().int().nonnegative().optional(),
});
type Request = z.infer<typeof careRequest>;
type Stored = CarePlan & { activation: string; userId: string; round: string };
const changed = () => new AppError(409, 'CARE_CHANGED', '客户复查进度已变化，请重新查看后确认。');
const view = ({ activation: _, userId: __, round: ___, ...plan }: Stored): CarePlan => plan;
async function current(repo: Repository, p: Principal, companyId: string): Promise<Stored> {
  const record = (await repo.listWorkspaceRecords(p, companyId, kind, key)).find((r) => r.recordKey === key);
  return record
    ? (record.data as Stored)
    : {
        status: 'IDLE',
        revision: 0,
        completed: 0,
        created: 0,
        limit: 20,
        days: 90,
        nextAt: null,
        checkedAt: null,
        last: null,
        activation: '',
        round: '',
        userId: '',
      };
}
async function authority(repo: Repository, p: Principal, companyId: string) {
  if (!(await repo.getCompany(p, companyId))) throw new AppError(404, 'COMPANY_NOT_FOUND', '找不到本方企业。');
  const user = (await repo.listTenantMembers(p)).find((m) => m.id === p.userId);
  if (!user || user.status !== 'ACTIVE' || !['OWNER', 'ADMIN', 'OPERATOR'].includes(user.role))
    throw new AppError(403, 'CARE_FORBIDDEN', '发起人已无权为客户安排复查。');
}
export async function careStatus(repo: Repository, p: Principal, companyId: string) {
  return view(await current(repo, p, companyId));
}
async function save(repo: Repository, p: Principal, companyId: string, data: Stored, event: string) {
  return repo.atomic(p, 'relationship-care:' + companyId, async () => {
    const record = await repo.writeWorkspaceRevision(p, companyId, kind, key, data.revision, data);
    if (!record) throw changed();
    const plan = record.data as Stored;
    await repo.appendAudit(p, {
      action: 'RELATIONSHIP_CARE_' + event,
      entityId: record.id,
      entityType: 'workspace_record',
      after: {
        companyId,
        status: plan.status,
        revision: plan.revision,
        created: plan.created,
        days: plan.days,
        limit: plan.limit,
        completed: plan.completed,
      },
    });
    return plan;
  });
}
export async function prepareCare(repo: Repository, p: Principal, companyId: string, request: Request) {
  await authority(repo, p, companyId);
  const prev = await current(repo, p, companyId);
  const available = {
    start: ['IDLE', 'COMPLETED', 'CANCELLED'],
    pause: ['ACTIVE'],
    resume: ['PAUSED', 'BLOCKED'],
    cancel: ['PAUSED', 'ACTIVE', 'BLOCKED'],
  };
  if (!available[request.action].includes(prev.status) || (request.revision !== undefined && request.revision !== prev.revision))
    throw changed();
  const base = { ...prev, userId: p.userId, activation: randomUUID(), round: '' };
  if (request.action === 'cancel') return { ...base, status: 'CANCELLED' as const, nextAt: null };
  if (request.action === 'pause') return { ...base, status: 'PAUSED' as const };
  if (request.action === 'resume') return { ...base, status: 'ACTIVE' as const, nextAt: prev.nextAt ?? new Date().toISOString() };
  return {
    ...base,
    status: 'ACTIVE' as const,
    days: request.days ?? 90,
    limit: request.limit ?? 20,
    completed: 0,
    created: 0,
    last: null,
    nextAt: new Date().toISOString(),
  };
}
export async function changeCare(repo: Repository, runner: WorkflowRunner, p: Principal, companyId: string, request: Request) {
  if (request.revision === undefined) throw changed();
  const next = await prepareCare(repo, p, companyId, request);
  if (next.status === 'ACTIVE' && next.days - next.completed > 1 && !runner.persistent)
    throw new AppError(409, 'SCHEDULER_REQUIRED', '持续复查需要持久化任务服务，可先单次复查。');
  const saved = await save(repo, p, companyId, next, request.action.toUpperCase());
  if (saved.status === 'ACTIVE') {
    try {
      await runner.startWorkflow(
        'relationship_care',
        { companyId, activation: saved.activation, userId: p.userId, cycles: saved.days - saved.completed },
        { tenantId: p.tenantId, idempotencyKey: saved.activation },
      );
    } catch {
      await save(repo, p, companyId, { ...saved, status: 'BLOCKED', nextAt: null }, 'BLOCKED');
      throw new AppError(503, 'CARE_START_FAILED', '客户复查未启动，可恢复重试。');
    }
  }
  return view(saved);
}
export function relationshipMonitor(repo: Repository) {
  return defineWorkflow({
    name: 'relationship_care',
    inputSchema: actor,
    async run(ctx, input) {
      const p: Principal = { tenantId: ctx.tenantId, userId: input.userId, role: 'OPERATOR', email: '' };
      const active = async () => {
        const plan = await current(repo, p, input.companyId);
        if (plan.status !== 'ACTIVE' || plan.activation !== input.activation || plan.userId !== input.userId) return null;
        await authority(repo, p, input.companyId);
        return plan;
      };
      try {
        for (let i = 0; i < input.cycles; i++) {
          const round = input.activation + '-' + i;
          const delay = await ctx.step('care-schedule-' + i, async () => {
            const plan = await active();
            return plan ? Math.max(0, Date.parse(plan.nextAt!) - Date.now()) : null;
          });
          if (delay === null) return { stopped: true };
          if (delay) await ctx.sleep(delay);
          const result = await ctx.step('care-review-' + i, async () => {
            const plan = await active();
            if (!plan) return null;
            return reviewRelationships(repo, p, input.companyId, {
              apply: true,
              limit: plan.limit,
              active: async () => !!(await active()),
            });
          });
          if (!result) return { stopped: true };
          await ctx.step('care-persist-' + i, async () => {
            const plan = await active();
            if (!plan || plan.round === round) return;
            const completed = plan.completed + 1;
            const done = completed >= plan.days;
            await save(
              repo,
              p,
              input.companyId,
              {
                ...plan,
                round,
                last: result,
                checkedAt: new Date().toISOString(),
                completed,
                created: plan.created + result.created,
                status: done ? 'COMPLETED' : 'ACTIVE',
                nextAt: done ? null : new Date(Date.now() + 86400000).toISOString(),
              },
              'RESULT',
            );
          });
        }
        return { completed: true };
      } catch (error) {
        if (!(error instanceof AppError || error instanceof StepRetriesExhaustedError)) throw error;
        const state = await current(repo, p, input.companyId);
        if (state.activation === input.activation && state.status === 'ACTIVE')
          await save(repo, p, input.companyId, { ...state, status: 'BLOCKED', nextAt: null }, 'BLOCKED');
        return { stopped: true };
      }
    },
  });
}
