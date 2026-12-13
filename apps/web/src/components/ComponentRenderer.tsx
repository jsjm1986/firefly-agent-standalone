/**
 * ComponentRenderer —— UI 协议渲染器（契约 5.1 / 第 9 节）。
 *
 * 防线三层：
 * 1. validateUiBlock（@firefly/shared 服务端权威 zod schema 镜像）校验不通过 → 降级错误卡；
 * 2. 组件名无本地实现 → 降级错误卡（提示前端版本过旧）；
 * 3. 渲染期异常 → ErrorBoundary 捕获，单块降级不影响整段对话流。
 *
 * interactive 组件经 UiActionContext 拿到绑定 blockId/threadId 的 send，
 * 用户操作统一发 POST /api/v1/ui-actions。
 */
import { validateUiBlock, type UiBlock } from '@firefly/shared';
import { Component, type ReactNode } from 'react';
import { componentImplementations } from './registry';
import { UiActionContext, type UiActionSend } from './registry/context';

export type UiActionDispatcher = (action: {
  blockId: string;
  threadId: string;
  action: string;
  payload?: Record<string, unknown>;
}) => Promise<boolean>;

/** 降级错误卡（未注册组件 / props 非法 / 渲染崩溃）。 */
function FallbackBlock({ title, detail }: { title: string; detail: string }) {
  return (
    <section className="rg-block rg-block-error rg-fallback">
      <div className="rg-error-main">
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
    </section>
  );
}

type BoundaryProps = { children: ReactNode; componentName: string };
type BoundaryState = { failed: boolean };

class BlockBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    // 渲染异常仅记录控制台，不向用户暴露内部细节。
    console.error(`UI 块「${this.props.componentName}」渲染失败`, error);
  }

  render(): ReactNode {
    if (this.state.failed) {
      return <FallbackBlock title="内容展示异常" detail={`组件「${this.props.componentName}」渲染时出错，可在对话中要求助手重新生成。`} />;
    }
    return this.props.children;
  }
}

export function ComponentRenderer({
  block,
  threadId,
  dispatchAction,
}: {
  block: UiBlock;
  threadId: string;
  dispatchAction: UiActionDispatcher;
}) {
  const validation = validateUiBlock(block);
  if (!validation.ok) {
    return <FallbackBlock title="无法展示此内容" detail={validation.error} />;
  }

  const Implementation = componentImplementations[block.component];
  if (!Implementation) {
    return (
      <FallbackBlock title="无法展示此内容" detail={`组件「${block.component}」尚未在当前前端版本中实现，请升级前端或在对话中继续。`} />
    );
  }

  const send: UiActionSend = (action, payload) =>
    dispatchAction({ blockId: block.id, threadId, action, ...(payload !== undefined ? { payload } : {}) });

  return (
    <BlockBoundary componentName={block.component}>
      <UiActionContext.Provider value={{ send, blockId: block.id, threadId }}>
        <Implementation {...block.props} />
      </UiActionContext.Provider>
    </BlockBoundary>
  );
}
