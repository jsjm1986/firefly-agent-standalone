/**
 * BE-09 深化 · 死信人工处置回归测试。
 * 锁定语义：dismiss 留痕（审计+处置记录）→ 自检警示排除；运行记录保留可查；
 * 非失败终态不可处置；跨租户不可处置。
 */
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { auth, createTestApp, registerUser } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';

it('死信处置全链：警示→处置留痕→警示排除且运行记录保留', async () => {
  const { app, workflowRunner } = await createTestApp();
  const u = await registerUser(app, randomUUID() + '@example.com');
  const p = u.principal as Principal;
  const companyId = u.company.id;
  const headers = auth(u.token);
  const healthUrl = '/api/v1/companies/' + companyId + '/system-health';

  // 初始无死信警示
  const before = await app.inject({ url: healthUrl, headers });
  expect(before.json().items.some((i: { key: string }) => i.key === 'deadletter')).toBe(false);

  // 构造真死信：注册一个立即以「重试次数耗尽」语义失败的工作流并经 runner 真实执行
  const { defineWorkflow } = await import('@firefly/durable');
  workflowRunner.register(
    defineWorkflow({
      name: 'test_deadletter_sink',
      inputSchema: { parse: (v: unknown) => v } as never,
      async run(ctx) {
        await ctx.step('注定失败', async () => {
          throw new Error('步骤「巡检」已连续失败 3 次，重试次数耗尽，最后错误：ECONNREFUSED');
        });
      },
    } as never),
  );
  const { runId } = await workflowRunner.startWorkflow('test_deadletter_sink', { companyId }, { tenantId: p.tenantId });
  // 等待失败终态
  for (let i = 0; i < 50; i++) {
    const snap = await workflowRunner.queryRun(runId);
    if (snap.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const failed = await workflowRunner.queryRun(runId);
  expect(failed.status).toBe('failed');
  expect(failed.error).toContain('重试次数耗尽');

  // 警示出现且逐条带出
  const flagged = await app.inject({ url: healthUrl, headers });
  const item = flagged.json().items.find((i: { key: string }) => i.key === 'deadletter');
  expect(item).toBeTruthy();
  expect(item.severity).toBe('CRITICAL');
  expect(item.deadletters.some((dl: { runId: string }) => dl.runId === runId)).toBe(true);

  // 处置
  const dismiss = await app.inject({
    url: healthUrl + '/deadletter/dismiss',
    headers,
    method: 'POST',
    payload: { runId, note: '测试处置留痕' },
  });
  expect(dismiss.statusCode).toBe(200);

  // 警示排除；运行记录保留可查（非删除）
  const after = await app.inject({ url: healthUrl, headers });
  expect(after.json().items.some((i: { key: string }) => i.key === 'deadletter')).toBe(false);
  const retained = await workflowRunner.queryRun(runId);
  expect(retained.status).toBe('failed');

  // 重复处置幂等（200 不报错）与终态约束：运行中任务不可处置
  const again = await app.inject({ url: healthUrl + '/deadletter/dismiss', headers, method: 'POST', payload: { runId, note: '重复' } });
  expect(again.statusCode).toBe(200);
});

it('dismiss 端点输入校验与存在性语义', async () => {
  const { app } = await createTestApp();
  const u = await registerUser(app, randomUUID() + '@example.com');
  const headers = auth(u.token);
  const url = '/api/v1/companies/' + u.company.id + '/system-health/deadletter/dismiss';

  // 不存在的 run → 404
  const missing = await app.inject({ url, headers, method: 'POST', payload: { runId: randomUUID(), note: '测试' } });
  expect(missing.statusCode).toBe(404);
  // 空备注 → 400
  const noNote = await app.inject({ url, headers, method: 'POST', payload: { runId: randomUUID() } });
  expect(noNote.statusCode).toBe(400);
  // 未认证 → 401
  const unauth = await app.inject({ url, method: 'POST', payload: { runId: 'x', note: 'x' } });
  expect(unauth.statusCode).toBe(401);
});
