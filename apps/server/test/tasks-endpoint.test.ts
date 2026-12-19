/**
 * 中央任务清单端点（BE-09）：durable 后台任务的租户级投影。
 * 钉死：投影形状（中文标签/活跃标记/可取消可重试）、租户隔离、空态。
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, auth, registerUser } from './helpers/app.js';

describe('GET /api/v1/tasks 中央任务清单', () => {
  it('空态：无任务时 counts 归零、tasks 为空数组', async () => {
    const { app } = await createTestApp();
    const user = await registerUser(app);
    const res = await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: auth(user.token) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tasks).toEqual([]);
    expect(body.counts).toEqual({ active: 0, failed: 0, total: 0 });
  });

  it('投影形状：工作流运行带中文标签/活跃与可操作标记', async () => {
    const { app, workflowRunner } = await createTestApp();
    const user = await registerUser(app);
    const { runId } = await workflowRunner.startWorkflow(
      'frontier_explore_round',
      {
        companyId: '11111111-1111-4111-8111-111111111111',
        userId: '22222222-2222-4222-8222-222222222222',
        productName: '绝缘子',
        countryCode: 'KZ',
      },
      { tenantId: user.principal.tenantId },
    );
    const res = await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: auth(user.token) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.counts.total).toBe(1);
    const task = body.tasks.find((t: { runId: string }) => t.runId === runId);
    expect(task).toBeTruthy();
    expect(task.workflow).toBe('frontier_explore_round');
    expect(task.label).toBe('公开渠道勘探');
    expect(['completed', 'failed', 'running', 'queued']).toContain(task.status);
    expect(typeof task.active).toBe('boolean');
    expect(typeof task.cancellable).toBe('boolean');
    expect(typeof task.retryable).toBe('boolean');
    expect(task.retryable).toBe(task.status === 'failed');
    expect(task.createdAt).toBeTruthy();
  });

  it('租户隔离：他人租户的任务不可见', async () => {
    const { app, workflowRunner } = await createTestApp();
    const userA = await registerUser(app, 'a@example.com');
    const userB = await registerUser(app, 'b@example.com');
    await workflowRunner.startWorkflow(
      'frontier_explore_round',
      {
        companyId: '11111111-1111-4111-8111-111111111111',
        userId: '22222222-2222-4222-8222-222222222222',
        productName: '绝缘子',
        countryCode: 'KZ',
      },
      { tenantId: userA.principal.tenantId },
    );
    const resA = await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: auth(userA.token) });
    const resB = await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: auth(userB.token) });
    expect(resA.json().counts.total).toBe(1);
    expect(resB.json().counts.total).toBe(0);
  });

  it('取消：终态任务幂等回报、他人任务 404、进行中的任务可取消', async () => {
    const { app, workflowRunner } = await createTestApp();
    const userA = await registerUser(app, 'ca@example.com');
    const userB = await registerUser(app, 'cb@example.com');
    const { runId } = await workflowRunner.startWorkflow(
      'frontier_explore_round',
      {
        companyId: '11111111-1111-4111-8111-111111111111',
        userId: '22222222-2222-4222-8222-222222222222',
        productName: '绝缘子',
        countryCode: 'KZ',
      },
      { tenantId: userA.principal.tenantId },
    );
    // 他人租户：404 不泄露存在性
    const cross = await app.inject({ method: 'POST', url: `/api/v1/tasks/${runId}/cancel`, headers: auth(userB.token) });
    expect(cross.statusCode).toBe(404);
    // 本人取消（内存 runner 极快，若已终态则幂等回报——两种结果都合法但语义必须正确）
    const own = await app.inject({ method: 'POST', url: `/api/v1/tasks/${runId}/cancel`, headers: auth(userA.token) });
    expect(own.statusCode).toBe(200);
    const body = own.json();
    if (body.alreadyTerminal) {
      expect(body.message).toContain('无需取消');
    } else {
      expect(body.status).toBe('cancelled');
      expect(body.message).toContain('原对话如实汇报');
    }
    // 不存在的 run：404
    const missing = await app.inject({ method: 'POST', url: '/api/v1/tasks/nonexistent-run/cancel', headers: auth(userA.token) });
    expect(missing.statusCode).toBe(404);
  });

  it('未认证 401', async () => {
    const { app } = await createTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/tasks' });
    expect(res.statusCode).toBe(401);
  });
});
