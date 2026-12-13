/**
 * 统一会话页共享：机器码中文映射、展示助手与归并逻辑。
 * 仅放纯函数与常量，不引入 React 依赖，便于各面板复用。
 */
import type { InboxCustomer, InboxMessage } from '../../api/inbox';

/** 会话状态中文（Conversation.state）。 */
export const CONVERSATION_STATE_ZH: Record<string, string> = {
  NEEDS_REPLY: '待回复',
  CHECK_HISTORY: '待核对往来',
  WAITING_CUSTOMER: '等待客户',
  FOLLOW_UP_DUE: '跟进到期',
  NURTURING: '长期培育',
};

/** 会话状态色阶（克制：待回复用警示，其余中性/冷色）。 */
export const CONVERSATION_STATE_TONE: Record<string, string> = {
  NEEDS_REPLY: 'warning',
  WAITING_CUSTOMER: 'info',
  FOLLOW_UP_DUE: 'error',
  NURTURING: 'default',
};

/** 客户状态中文（Customer.status）。 */
export const CUSTOMER_STATUS_ZH: Record<string, string> = {
  VERIFYING: '核验中',
  READY_FOR_OUTREACH: '可以触达',
  ACTIVE: '跟进中',
  NURTURING: '培育中',
  DISQUALIFIED: '已排除',
};

/** 渠道类型中文。 */
export const CHANNEL_TYPE_ZH: Record<string, string> = {
  EMAIL: '邮件',
  WHATSAPP: 'WhatsApp',
  LINKEDIN: 'LinkedIn',
  FACEBOOK: 'Facebook',
  URL: '网址',
  WEBSITE: '官网',
  OTHER: '其他',
};

/** 记忆类别（七类，对齐旧系统客户记忆）。 */
export const MEMORY_KINDS = ['需求', '异议', '采购周期', '决策链', '我方承诺', '客户承诺', '待确认'] as const;

/** 录入往来可选渠道（import-messages 服务端枚举 EMAIL/LINKEDIN/FACEBOOK/WHATSAPP/WEBSITE，
 *  且要求客户已登记同类型渠道，否则导入按中文错误信封拒绝）。 */
export const IMPORT_CHANNEL_TYPES = ['EMAIL', 'WHATSAPP', 'LINKEDIN', 'FACEBOOK', 'WEBSITE'] as const;

/** 登记渠道可选类型（register-channel 服务端枚举）。 */
export const CHANNEL_TYPES = ['EMAIL', 'WHATSAPP', 'LINKEDIN', 'FACEBOOK', 'WEBSITE'] as const;

export function channelZh(type: string): string {
  return CHANNEL_TYPE_ZH[type] ?? type ?? '—';
}

export function directionZh(direction: string): string {
  return direction === 'OUTBOUND' ? '我方发出' : '客户发来';
}

export function customerDisplayName(customer: Pick<InboxCustomer, 'legalName'> | null | undefined): string {
  return customer?.legalName || '未命名客户';
}

/**
 * 归并一个客户的多来源消息（服务端聚合 / 兜底探测 / 本地回声）：
 * externalReference 优先、id 其次去重；服务端真实副本优先于本地回声，升序返回。
 */
export function mergeMessageSources(...sources: (InboxMessage[] | undefined)[]): InboxMessage[] {
  const byKey = new Map<string, InboxMessage>();
  for (const source of sources) {
    for (const message of source ?? []) {
      const key = message.externalReference || message.id;
      if (!key) continue;
      const existing = byKey.get(key);
      // 真实副本覆盖回声；回声不覆盖已有真实副本。
      if (!existing || (existing.pending && !message.pending)) byKey.set(key, message);
    }
  }
  return [...byKey.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

/** 本地 datetime-local 值（分钟精度），供表单默认值。 */
export function localDateTimeInputValue(date = new Date()): string {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 16);
}

/** datetime-local 值 → ISO；非法输入返回空串（调用方校验）。 */
export function toIsoString(localValue: string): string {
  if (!localValue) return '';
  const time = Date.parse(localValue);
  if (Number.isNaN(time)) return '';
  return new Date(time).toISOString();
}
