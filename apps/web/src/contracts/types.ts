/**
 * 前端 wire 类型：对齐契约 5.1/5.2 与 harness 持久化类型。
 *
 * AgentEvent / UiBlock / UiAction 等权威定义在 @firefly/shared，此处只做类型再导出；
 * Thread / ThreadEvent 与 REST 响应形状按契约文档与 harness store 镜像，
 * 后端联调时如有出入以服务端为准（解析层已做防御性处理）。
 */
import type { AgentEvent, AgentRunStatus, UiAction, UiBlock } from '@firefly/shared';

export type { AgentEvent, AgentRunStatus, UiAction, UiBlock };

export type ThreadKind = 'main' | 'page_assist' | 'topic';
export type ThreadCategory = 'profile' | 'market' | 'customer' | 'autopilot' | 'general';

/** 会话线程（镜像 harness Thread）。 */
export type Thread = {
  id: string;
  title: string;
  companyId?: string;
  /**
   * 发起人用户 id（harness Thread 必填；服务端已保证返回）。
   * 前端解析层暂不落该字段（渲染暂不依赖），类型标可选以保持防御性解析兼容。
   */
  userId?: string;
  status: 'active' | 'archived';
  kind?: ThreadKind;
  pageKey?: string;
  category?: ThreadCategory;
  messageCount?: number;
  lastUserMessage?: string;
  compactedCount?: number;
  createdAt: string;
  updatedAt: string;
};

/** append-only 线程事件类型（镜像 harness ThreadEventType）。 */
export type ThreadEventType =
  | 'user_message'
  | 'agent_message'
  | 'tool_call'
  | 'tool_result'
  | 'ui_block'
  | 'approval_request'
  | 'approval_resolution'
  | 'run_status'
  | 'error'
  | 'steer'
  | 'context_checkpoint'
  | 'system_announce';

/** 线程事件（镜像 harness ThreadEvent，payload 按类型解释）。 */
export type ThreadEvent = {
  id: string;
  threadId: string;
  seq: number;
  type: ThreadEventType;
  payload: Record<string, unknown>;
  createdAt: string;
};

/** GET /api/v1/threads/:id 的响应（契约：含事件历史，可回放渲染）。 */
export type ThreadDetail = {
  thread: Thread;
  events: ThreadEvent[];
};

/** POST /api/v1/auth/login 、/register 与 /accept-invitation 的响应。 */
export type AuthResult = {
  token: string;
  displayName?: string;
  principal?: { email?: string; role?: string };
  member?: TenantMember;
  user?: {
    id?: string;
    email?: string;
    displayName?: string;
    role?: string;
    tenantId?: string;
  };
};

/** 集成目录条目（/api/v1/companies/:id/integrations，联调对齐前的防御性形状）。 */
export type IntegrationEntry = {
  id: string;
  name: string;
  group?: string;
  purpose?: string;
  status?: string;
  detail?: string;
  operations?: string[];
  docs?: string;
  managed?: boolean;
  updatedAt?: string | null;
  lastSyncAt?: string | null;
};

/** DNS 单项检查结果（email-connection dnsChecks 元素，detail 为服务端中文报告原文）。 */
export type EmailDnsCheck = {
  code: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
  value?: string | null;
};

/**
 * 企业邮箱连接公开视图（GET/PUT /api/v1/companies/:id/email-connection 等端点的 connection）。
 * 服务端已剥离 encryptedAccessToken / encryptedRefreshToken / oauthStateHash；
 * status 状态机：DOMAIN_PENDING / DNS_READY / OAUTH_PENDING / CONNECTED / DISCONNECTED / ERROR。
 */
export type EmailConnectionView = {
  id: string;
  domain: string;
  primarySender: string;
  replyAddress?: string | null;
  dkimSelector: string;
  status: string;
  dnsChecks: EmailDnsCheck[];
  dnsCheckedAt?: string | null;
  connectedAt?: string | null;
  lastSyncAt?: string | null;
  lastInboundCount?: number | null;
  lastError?: string | null;
  providerAccountId?: string | null;
};

/** 平台级 Zoho 授权参数就绪状态（缺失时 message 为中文说明，如实展示）。 */
export type EmailProviderReadiness = {
  configured: boolean;
  message: string;
  missing: string[];
};

/** email-connection 读/写端点统一响应形状。 */
export type EmailConnectionPayload = {
  connection: EmailConnectionView | null;
  providerReadiness: EmailProviderReadiness | null;
};

/** POST …/email-connection/sync 响应。 */
export type EmailSyncResult = {
  imported: number;
  unmatched: number;
  failed: number;
  syncedAt: string;
};

/** 租户成员（GET /api/v1/tenant/members）。 */
export type TenantMember = {
  id: string;
  email?: string;
  displayName?: string;
  role?: string;
  status?: string;
  createdAt?: string;
};

/** 账单摘要（GET /api/v1/billing/summary）。 */
export type BillingSummary = {
  plan?: {
    code?: string;
    nameZh?: string;
    descriptionZh?: string;
    memberLimit?: number;
  };
  usage?: Array<{
    kind?: string;
    used?: number;
    limit?: number;
  }>;
  quotas?: Record<string, number>;
  consumed?: Record<string, number>;
  enforcementEnabled?: boolean;
};

/** 审计事件（GET /api/v1/audit-events）。 */
export type AuditEvent = {
  id: string;
  action?: string;
  actorEmail?: string;
  actorName?: string;
  targetType?: string;
  targetId?: string;
  detail?: string;
  createdAt?: string;
};

/** 报价单只读视图（GET /api/v1/quotations/:id，联调对齐前的防御性形状）。 */
export type QuotationView = {
  id: string;
  status?: string;
  incoterm?: string;
  currency?: string;
  customerName?: string;
  title?: string;
  updatedAt?: string;
  params?: Record<string, unknown>;
  versions?: Array<{
    id?: string;
    version?: number | string;
    createdAt?: string;
    note?: string;
    status?: string;
  }>;
  issues?: Array<{
    severity?: string;
    code?: string;
    message?: string;
    field?: string;
  }>;
  lines?: Array<{
    label?: string;
    value?: string | number;
    hint?: string;
  }>;
};
