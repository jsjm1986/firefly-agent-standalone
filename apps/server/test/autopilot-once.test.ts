/**
 * autopilot_cycle_once 单轮巡检工作流（BE-00 三平面 durable 化回归）：
 * 手动巡检必须具备任务身份、可取消性，且完成后向主对话如实汇报。
 */
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { auth, registerUser } from './helpers/app.js';
import { waitForWorkflow } from './helpers/workflows.js';
import type { MemoryWorkflowRunner } from '../src/workflows/runner.js';

describe('手动单轮巡检 durable 化', () => {
  it('run-once 立即返回任务身份，完成后向主对话如实汇报巡检结果', async () => {
    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-encryption-key-for-autopilot-32b' }),
      repository,
      seedAnboDemo: false,
    });
    const user = await registerUser(app, 'once-owner@anbo.test');
    const company = await repository.createCompany(user.principal as never, { legalName: '安玻电力设备有限公司', displayName: '安玻电力' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/run-once`,
      headers: auth(user.token),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    // 任务身份：立即返回 durable runId，不再同步阻塞执行
    const { runId, started } = res.json() as { runId: string; started: boolean };
    expect(started).toBe(true);
    expect(runId).toBeTruthy();

    const snap = await waitForWorkflow(app.workflowRunner as unknown as MemoryWorkflowRunner, runId);
    expect(snap.status).toBe('completed');
    expect(snap.workflow).toBe('autopilot_cycle_once');
    const summary = (snap.output as { summary: Record<string, unknown> }).summary;
    expect(summary).toMatchObject({ syncedInbound: 0, autoImported: 0 });

    // 诚实汇报：完成后主对话必须出现 system_announce，如实写明本轮结果
    const threads = await app.runtime.listThreads({ tenantId: user.principal.tenantId });
    const main = threads.find((t) => t.companyId === company.id && t.kind === 'main');
    expect(main).toBeTruthy();
    const events = await app.runtime.listEvents(main!.id);
    const announce = events.find((e) => e.type === 'system_announce' && e.payload['dedupeKey'] === `autopilot-once:${runId}`);
    expect(announce).toBeTruthy();
    expect(announce?.payload['title']).toBe('手动巡检已完成');
    expect(String(announce?.payload['summary'])).toContain('同步来信 0 封');

    await app.close();
  });
});
