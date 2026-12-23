import { jsonrepair } from 'jsonrepair';

/**
 * 工具入参泛化修复解析。
 *
 * 模型按协议以字符串形式发射 tool_call.arguments，幻觉/截断/深度嵌套错位会使其成为
 * 畸形 JSON（代码围栏、Python 字面量、尾逗号、括号错配等全谱系）。此helper 先严格解析，
 * 失败后以 jsonrepair 做确定性修复再解析——修复只解决「解析不到」，随后 zod schema
 * 仍是执行语义闸：结构语义错误照旧拒绝，绝不因可解析而放行不该执行的调用。
 *
 * 修复不能时返回原始字符串，由上层 zod 校验拒绝并把带上下文的错误回灌模型自愈。
 */
export function parseToolArgsJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    /* 进入修复阶梯 */
  }
  try {
    return JSON.parse(jsonrepair(raw)) as unknown;
  } catch {
    return raw;
  }
}

/**
 * 诊断 malformed 入参字符串——供运行时组装带上下文的自愈反馈。
 * 返回首个严格解析错误的消息与错误位置附近的摘录；非字符串或可解析时返回 null。
 */
export function diagnoseMalformedArgs(raw: unknown): { error: string; excerpt: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    JSON.parse(trimmed);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const posMatch = /position (\d+)/.exec(message) ?? /column (\d+)/.exec(message);
    const pos = posMatch ? Number.parseInt(posMatch[1] ?? '0', 10) : -1;
    const excerpt = pos >= 0 && pos < trimmed.length ? trimmed.slice(Math.max(0, pos - 30), pos + 30) : trimmed.slice(0, 60);
    return { error: message, excerpt };
  }
}
