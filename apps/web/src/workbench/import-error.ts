/**
 * 导入校验错误的行级转译——服务端 details 已携带 rows.N.field 精确位置，
 * 笼统文案「请求参数校验失败」让 500 行表格的用户无从定位，此处把细节翻译成可行动的行号+中文字段名。
 */
import { ApiError } from '../api/client';

const FIELD_ZH: Record<string, string> = {
  legalName: '企业名称',
  countryCode: '国家',
  email: '邮箱',
  contactName: '联系人',
  note: '备注',
  stage: '历史阶段',
};

export function describeImportError(cause: unknown): string {
  if (!(cause instanceof ApiError) || !Array.isArray(cause.details) || cause.details.length === 0) {
    return cause instanceof Error ? cause.message : '导入失败，请检查表格后重试';
  }
  const details = cause.details as Array<{ path?: unknown; message?: unknown }>;
  const items = details.slice(0, 3).map((d) => {
    const path = typeof d.path === 'string' ? d.path : '';
    const msg = typeof d.message === 'string' ? d.message : '';
    const m = /^rows\.(\d+)\.([A-Za-z]+)$/.exec(path);
    if (!m) return msg ? `${path}：${msg}` : path || msg;
    const row = Number(m[1]) + 1;
    const field = FIELD_ZH[m[2] ?? ''] ?? m[2] ?? '';
    if (/received undefined/.test(msg)) return `第 ${row} 行缺少${field}`;
    if (/received null/.test(msg)) return `第 ${row} 行的${field}为空`;
    if (/too_small|至少/.test(msg)) return `第 ${row} 行的${field}内容不足`;
    return `第 ${row} 行的${field}无效（${msg}）`;
  });
  const more = details.length > 3 ? `，另有 ${details.length - 3} 处待修正` : '';
  return `${cause.message}：${items.join('；')}${more}`;
}
