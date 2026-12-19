/**
 * BE-09 深化 · 失败 escalation 求助：
 * 无对话归属的后台任务（daemon 守护、定时巡检、REST 触发的勘探）进入 failed 终态时
 * 完全静默——reconcile 回灌只覆盖有 threadId 绑定的任务。本模块订阅 run.failed 事件，
 * 对无对话归属的失败经 announce 机制投递企业主对话（dedupeKey 幂等，同一 run 不重复告警）。
 *
 * 设计纪律：
 * - 有 threadId 输入的任务跳过——完成回灌机制已覆盖，不重复播报；
 * - 缺 companyId 的任务跳过——主对话以企业为载体，无载体不投递；
 * - announce 本身静默优先且不抛出，escalation 失败绝不反哺错误进工作流引擎。
 */
import type { Principal } from '@firefly/shared';
import type { WorkflowRunner } from './runner.js';
import { announceToMainThread, type AnnounceDeps } from './announce.js';
import { workflowLabel } from './workflow-labels.js';

const rec = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});

export type EscalationDeps = {
  runner: Pick<WorkflowRunner, 'onEvent' | 'queryRun'>;
  announce?: AnnounceDeps;
  onLog?: (message: string) => void;
};

/** 订阅工作流失败事件并升级无对话归属的失败到企业主对话。返回退订函数。 */
export function startFailureEscalation(deps: EscalationDeps): () => void {
  return deps.runner.onEvent((event) => {
    if (event.type !== 'run.failed') return;
    void (async () => {
      try {
        const snapshot = await deps.runner.queryRun(event.runId).catch(() => null);
        if (!snapshot) return;
        const input = rec(snapshot.input);
        if (typeof input['threadId'] === 'string' && input['threadId']) return;
        const companyId = typeof input['companyId'] === 'string' ? input['companyId'] : '';
        if (!companyId) return;
        const userId = typeof input['userId'] === 'string' ? input['userId'] : undefined;
        const principal: Principal = {
          tenantId: snapshot.tenantId,
          userId: userId ?? 'system',
          email: 'escalation@firefly.local',
          role: 'OWNER',
        };
        const label = workflowLabel(snapshot.workflow);
        const shortId = snapshot.runId.slice(0, 8);
        const errorText = (snapshot.error ?? event.detail ?? '').slice(0, 160);
        const res = await announceToMainThread(deps.announce, principal, companyId, {
          dedupeKey: `escalation-failed-${snapshot.runId}`,
          category: 'workflow',
          title: `后台任务失败：${label}`,
          summary:
            `${label}（任务 ${shortId}）执行失败${errorText ? `：${errorText}` : ''}。` +
            '该任务无对话归属，失败不会自动出现在任何会话中——可在右侧任务清单查看明细，或让大脑分析原因。',
          actionPrompt: `后台任务 ${shortId}（${label}）失败了，失败信息：${errorText || '无'}。帮我分析可能的原因并建议处理方式。`,
        });
        if (res.published) deps.onLog?.(`escalation: run ${shortId}（${label}）失败已升级主对话`);
      } catch {
        /* escalation 失败静默——绝不反哺错误进引擎事件循环 */
      }
    })();
  });
}
