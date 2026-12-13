/**
 * UI 块交互上下文（契约 5.1：interactive 组件交互发 POST /api/v1/ui-actions）。
 *
 * ComponentRenderer 为每个块提供绑定了 blockId/threadId 的 send 函数；
 * interactive 组件通过 useUiAction 取用，返回值标识是否成功送达（用于 busy 状态收敛）。
 */
import { createContext, useContext } from 'react';

export type UiActionSend = (action: string, payload?: Record<string, unknown>) => Promise<boolean>;

export type UiActionContextValue = {
  send: UiActionSend;
  blockId: string;
  threadId: string;
};

export const UiActionContext = createContext<UiActionContextValue | null>(null);

/** 取当前块的交互发送器。不在交互上下文时退化为始终失败的空实现（防御性渲染）。 */
export function useUiAction(): UiActionContextValue {
  const context = useContext(UiActionContext);
  if (context) return context;
  return {
    send: async () => false,
    blockId: '',
    threadId: '',
  };
}
