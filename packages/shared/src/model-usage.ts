/**
 * BE-12 模型用量钩子注册（harness/domain 供应商边界调用，server 装配注册实现）。
 *
 * 包依赖纪律：harness/domain 不依赖 server，故用量上报与余额闸以模块级注册解耦——
 * server 启动时 setModelBillingHooks 注入实现（ALS 上下文归属 + 落库 + 原子扣减），
 * 供应商边界只调用 emitModelUsage / assertModelCallAllowed，不感知租户上下文。
 * 未注册（测试 fake 链路/纯包消费）时两侧均为无操作，不产生任何行为变化。
 */

export type ModelUsageRecord = {
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 时长计量维度（秒）：音视频转写等无 token usage 的调用按真实时长上报。 */
  durationSeconds?: number;
  /** 按次计量维度：DeepSeek Search/Fetch 等无 token usage 的工具 API 按调用次数上报（每次调用记 1）。 */
  callCount?: number;
};

export type ModelBillingHooks = {
  /** 调用前余额闸：余额不足时抛出 AppError(402)。server 侧按 ALS 租户上下文判定。 */
  assertModelCallAllowed?: () => Promise<void>;
  /** 用量上报：供应商边界在拿到真实 usage 后调用。server 侧落库+原子扣减。 */
  recordUsage?: (record: ModelUsageRecord) => Promise<void>;
};

let hooks: ModelBillingHooks | null = null;

export function setModelBillingHooks(next: ModelBillingHooks | null): void {
  hooks = next;
}

/** 调用前闸：未注册即放行（测试与纯包环境零行为变化）。 */
export async function assertModelCallAllowed(): Promise<void> {
  if (hooks?.assertModelCallAllowed) await hooks.assertModelCallAllowed();
}

/** 用量上报：未注册即丢弃（与上线前行为一致）；实现异常不外溢——计量失败不击沉业务调用。 */
export async function emitModelUsage(record: ModelUsageRecord): Promise<void> {
  if (!hooks?.recordUsage) return;
  try {
    await hooks.recordUsage(record);
  } catch {
    // 计量写库失败不阻断业务主链——server 侧实现自行留痕日志。
  }
}
