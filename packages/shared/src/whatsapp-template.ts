/**
 * WhatsApp 模板正文渲染的唯一权威实现（canonical renderer）——前后端共用。
 *
 * 语义约束（Meta 模板参数语义）：
 * - 一遍式替换：单次正则扫描原模板，插入的变量值绝不二次扫描——
 *   变量值含字面 {{2}} 不会被递归替换（服务端逐个 replace 与前端逐段 split/join
 *   的旧实现都会递归腐蚀，已退役）。
 * - 函数式替换：避免 String.replace 替换串的 $&/$' 等特殊模式语义——
 *   变量值含 $ 符号必须原样呈现（审计文本=客户实收内容的证据完整性）。
 * - 占位符越界（模板有 {{3}} 但只有 2 个变量）保留原文不替换——
 *   发送端点在变量数校验处已前置拦截，此处兜底语义为如实呈现。
 */
export function renderWhatsAppTemplateBody(bodyText: string, params: readonly string[]): string {
  return bodyText.replace(/\{\{(\d+)\}\}/g, (match, indexText: string) => {
    const index = Number(indexText) - 1;
    return index >= 0 && index < params.length ? params[index]! : match;
  });
}

/**
 * Meta 模板参数内容约束（官方文档）：正文参数不允许换行/制表/回车/连续 4 个以上空格；
 * 控制字符与零宽字符一并拒绝——它们不改变客户所见却能让防重键与审计文本失真。
 */
export function whatsAppTemplateParamViolation(value: string): string | null {
  if (/[\n\r\t]/.test(value)) return '模板变量不允许换行或制表符';
  if (/ {4,}/.test(value)) return '模板变量不允许连续 4 个以上空格';
  // 控制字符（C0 全段 + DEL + C1 全段）
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return '模板变量不允许控制字符';
  // 零宽字符：ZWSP/ZWNJ/ZWJ/BOM——肉眼不可见却使防重键与审计文本失真
  if (/[\u200b\u200c\u200d\ufeff]/.test(value)) return '模板变量不允许零宽字符';
  return null;
}
