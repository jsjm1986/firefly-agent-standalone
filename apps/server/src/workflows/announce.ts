/**
 * 主动回传主对话（OpenClaw Announce 机制）：
 * 将后台长任务、自动托管批示包、真实买家 RFQ 询盘、邮箱熔断等高优事件，
 * 按静默优先与 dedupeKey 幂等去重原则，投递回企业的唯一 main 主对话流。
 */
import type { Principal, UiBlock } from '@firefly/shared';
import type { AgentRuntime, HarnessStore, SystemAnnounceCategory } from '@firefly/harness';

export type AnnounceDeps = {
  runtime: Pick<AgentRuntime<unknown>, 'createThread' | 'listThreads' | 'publishSystemAnnounce'>;
  harnessStore: HarnessStore;
};

export type MainThreadAnnounceInput = {
  dedupeKey?: string;
  category: SystemAnnounceCategory;
  title: string;
  summary: string;
  actionPrompt?: string;
  link?: string;
  blocks?: UiBlock[];
};

/** 定位或创建企业唯一的 main 主对话线程（无副作用，不会创建重复窗口）。 */
export async function ensureMainThreadForCompany(deps: AnnounceDeps, principal: Principal, companyId: string): Promise<string> {
  const existing = await deps.runtime.listThreads({ tenantId: principal.tenantId });
  const scoped = existing.filter((t) => t.status === 'active' && t.companyId === companyId);
  const currentMain = scoped.find((t) => t.kind === 'main');
  if (currentMain) return currentMain.id;

  const candidate = scoped.find((t) => t.kind !== 'page_assist' && !t.title.endsWith('· 页面协助'));
  if (candidate) {
    await deps.harnessStore.updateThread(candidate.id, { kind: 'main' }).catch(() => undefined);
    return candidate.id;
  }

  const created = await deps.runtime.createThread({
    title: '外贸主对话',
    companyId,
    kind: 'main',
    tenantId: principal.tenantId,
    userId: principal.userId,
  });
  return created.id;
}

/**
 * 向企业唯一主对话推送一条后台主动汇报（失败不抛出，绝不阻断后台托管或工作流主流程）。
 */
export async function announceToMainThread(
  deps: AnnounceDeps | undefined,
  principal: Principal,
  companyId: string,
  payload: MainThreadAnnounceInput,
): Promise<{ published: boolean; threadId?: string }> {
  if (!deps) return { published: false };
  try {
    const threadId = await ensureMainThreadForCompany(deps, principal, companyId);
    const res = await deps.runtime.publishSystemAnnounce(threadId, payload);
    return { published: res.published, threadId };
  } catch {
    return { published: false };
  }
}
