/**
 * UI 协议类型（契约 5.1 节，firefly-ui / a2ui 思想）。
 *
 * Agent 只能通过组件注册表输出结构化 UI 块，绝不输出 HTML/JSX/任意代码。
 */
import type { ZodType } from 'zod';

/** Agent 输出的 UI 块。component 必须在注册表中，props 由该组件的 zod schema 校验。 */
export type UiBlock = {
  /** 块 id（uuid），用于替换、交互回指。 */
  id: string;
  /** 注册表 key，如 'MarketComparisonTable'。 */
  component: string;
  /** 组件入参，必须通过对应 propsSchema 校验。 */
  props: Record<string, unknown>;
  /** 为什么展示（中文，调试/审计用）。 */
  intent?: string;
};

/** 用户与 UI 块交互产生的动作，经 POST /api/v1/ui-actions 回传服务端。 */
export type UiAction = {
  blockId: string;
  threadId: string;
  /** 动作名，如 'approve-claim' | 'start-research' | 'select-leads'。 */
  action: string;
  payload?: Record<string, unknown>;
};

/**
 * 组件注册表条目（服务端权威，前端镜像渲染）。
 * description 是给模型看的决策性中文描述：什么时候用这个组件。
 */
export type ComponentDef = {
  name: string;
  /** 中文决策性描述，给模型读：什么时候用、什么时候不用。 */
  description: string;
  /** props 的 zod 校验 schema（服务端权威）。 */
  propsSchema: ZodType;
  /** 是否可发出 UiAction（含按钮/表单等交互）。 */
  interactive: boolean;
};

/** validateUiBlock 的结果类型。 */
export type UiBlockValidation = { ok: true } | { ok: false; error: string };
