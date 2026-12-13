/**
 * 组件注册表（服务端权威，契约 5.1）。
 *
 * Agent 只能输出注册表内的组件；props 必须通过对应 zod schema 校验，
 * 非法块不入流（由 harness 记 error 事件）。
 */
import { genericComponents } from './components/generic.js';
import { businessComponents } from './components/business.js';
import type { ComponentDef, UiBlock, UiBlockValidation } from './ui.js';

/** v1 组件注册表：key 为组件名。服务端权威，前端镜像渲染。 */
export const componentRegistry: Map<string, ComponentDef> = new Map(
  [...genericComponents, ...businessComponents].map((def) => [def.name, def]),
);

/** 供模型阅读的中文组件能力清单（可注入 system prompt）。 */
export function describeComponentRegistry(): string {
  const lines: string[] = [];
  for (const def of componentRegistry.values()) {
    lines.push(`- ${def.name}${def.interactive ? '（可交互）' : ''}：${def.description}`);
  }
  return lines.join('\n');
}

/**
 * 校验一个 UI 块是否合法：
 * 1. 结构上是对象且含 id/component/props；
 * 2. component 在注册表中；
 * 3. props 通过该组件 zod schema 校验。
 *
 * 错误消息为中文，供 error 事件与日志使用。
 */
export function validateUiBlock(block: unknown): UiBlockValidation {
  if (typeof block !== 'object' || block === null) {
    return { ok: false, error: 'UI 块必须是对象' };
  }
  const candidate = block as Partial<UiBlock>;
  if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
    return { ok: false, error: 'UI 块缺少有效的 id 字段' };
  }
  if (typeof candidate.component !== 'string' || candidate.component.length === 0) {
    return { ok: false, error: 'UI 块缺少有效的 component 字段' };
  }
  const def = componentRegistry.get(candidate.component);
  if (!def) {
    return { ok: false, error: `组件「${candidate.component}」未在注册表中登记` };
  }
  if (typeof candidate.props !== 'object' || candidate.props === null) {
    return { ok: false, error: `组件「${candidate.component}」的 props 必须是对象` };
  }
  const result = def.propsSchema.safeParse(candidate.props);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first && first.path.length > 0 ? first.path.join('.') : '(根)';
    const reason = first ? first.message : '未知校验错误';
    return {
      ok: false,
      error: `组件「${candidate.component}」props 校验失败：字段 ${path} ${reason}`,
    };
  }
  return { ok: true };
}
