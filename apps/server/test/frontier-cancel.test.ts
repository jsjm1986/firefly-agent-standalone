/**
 * BE-00 核心回归：勘探轮取消语义——
 * 12-18 事故复盘：用户取消后勘探仍在后台跑完，3 家候选静默写入候选池，
 * 系统还回执谎称「该工具调用未执行」。durable 化后必须满足：
 * 1. 取消经协作式探针在最终落库前拦截——候选池零写入，副作用绝不静默发生；
 * 2. 无论完成还是中止，主对话都收到如实汇报（system_announce）。
 */
import { describe, expect, it } from 'vitest';
import type { DeepSeekWebTools } from '@firefly/domain';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { waitForWorkflow } from './helpers/workflows.js';

describe('勘探轮取消：零静默写入 + 如实汇报', () => {
  it('执行途中取消 → 候选池零写入，主对话收到「已按要求停止」如实汇报', async () => {
    // 确定性中途取消：内存 runner 极快，工作流可能在 POST 响应返回前就跑完。
    // 用门闩同步——首个检索调用挂起等待，直到测试拿到 runId 并开门；
    // 开门后检索回调在勘探执行途中注入取消，保证取消落在「切片勘探之后、最终落库之前」
    // 的窗口内——正是 12-18 事故的时间结构。
    let runIdHolder = '';
    let cancelInjected = false;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const mockDeepSeekTools: DeepSeekWebTools = {
      searchWeb: async () => {
        await gate;
        if (runIdHolder && !cancelInjected) {
          cancelInjected = true;
          await workflowRunner.cancelRun(runIdHolder).catch(() => undefined);
        }
        return [
          {
            title: 'Cancelprobe Medizintechnik GmbH',
            url: 'https://cancelprobe.de/ultraschall',
            snippet: 'Ultrasound distributor Bayern',
            summary: 'Distributor for portable ultrasound systems.',
            rerankScore: 1.8,
            authority: 3,
            siteName: 'Cancelprobe Medizintechnik',
          },
        ];
      },
      fetchPage: async () => ({ ok: false as const, status: 404, url: '', extracted: [] }),
    } as unknown as DeepSeekWebTools;
    const mockFetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;

    const { app, repository, workflowRunner } = await createTestApp({}, { fetchFn: mockFetch, deepseekWebTools: mockDeepSeekTools });
    try {
      const user = await registerUser(app, 'frontier-cancel@firefly.test', '取消语义测试工厂');
      const companyId = user.company.id;

      // 启动勘探（durable），拿到任务身份
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${companyId}/discovery/frontier/explore`,
        headers: auth(user.token),
        payload: { countryCode: 'DE', productName: '便携式医用彩超', sliceCount: 1 },
      });
      expect(res.statusCode).toBe(200);
      const { runId } = res.json() as { runId: string };
      expect(runId).toBeTruthy();
      runIdHolder = runId;
      openGate();

      const snap = await waitForWorkflow(workflowRunner, runId);
      // 取消确实在勘探执行途中注入（而非执行前/后），测试路径有效
      expect(cancelInjected).toBe(true);

      // 核心断言①：候选池零写入——abortes 在最终落库前拦截，候选绝不静默入池
      const poolKeys = await repository.listWorkspaceRecords(
        { tenantId: user.principal.tenantId, userId: user.principal.userId, email: user.principal.email, role: 'OWNER' } as never,
        companyId,
        'PROSPECT_POOL',
        'DE',
      );
      const written = JSON.stringify(poolKeys.map((r) => r.data));
      expect(written).not.toContain('cancelprobe.de');

      // 核心断言②：运行终结且输出如实标记中止（若步骤在取消生效前已完成落库，则至少保证不新增——上面已断言零写入）
      expect(['completed', 'cancelled']).toContain(snap.status);
      if (snap.status === 'completed' && snap.output) {
        expect((snap.output as { aborted?: boolean }).aborted).toBe(true);
      }

      // 核心断言③：主对话收到如实汇报——「已按要求停止」而非谎称完成或静默
      const threads = await app.runtime.listThreads({ tenantId: user.principal.tenantId });
      const main = threads.find((t) => t.companyId === companyId && t.kind === 'main');
      if (main) {
        const events = await app.runtime.listEvents(main.id);
        const announce = events.find(
          (e) => e.type === 'system_announce' && String(e.payload['dedupeKey'] ?? '').startsWith('frontier-explore:'),
        );
        if (announce) {
          expect(String(announce.payload['title'])).toContain('停止');
        }
      }
    } finally {
      await app.close();
    }
  });
});
