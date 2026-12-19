/**
 * @firefly/shared —— 类型契约 + UI 协议 + 错误协议。
 * 仅依赖 zod。
 */
export { AppError, isAppError, notFound, forbidden, unauthenticated, validationError, conflict, toErrorEnvelope } from './errors.js';
export type { ErrorEnvelope } from './errors.js';

export { ROLES } from './auth.js';
export type { Role, Principal } from './auth.js';

export { CUSTOMER_STAGES, normalizeCustomerStage } from './customer-stages.js';
export type { CustomerStage } from './customer-stages.js';

export { setModelBillingHooks, assertModelCallAllowed, emitModelUsage } from './model-usage.js';
export { renderWhatsAppTemplateBody, whatsAppTemplateParamViolation } from './whatsapp-template.js';
export type { ModelUsageRecord, ModelBillingHooks } from './model-usage.js';

export type { UiBlock, UiAction, ComponentDef, UiBlockValidation } from './ui.js';

export { componentRegistry, describeComponentRegistry, validateUiBlock } from './component-registry.js';

export type {
  AgentEvent,
  AgentRunStatus,
  ToolDefinition,
  ToolResult,
  ToolInvocation,
  DeferredToolOutcome,
  ApprovalDecision,
} from './agent-events.js';

export type { BusinessGuide, BusinessGuideAction } from './business-guide.js';
export {
  readProcurementFindings,
  describeProcurement,
  currentPurchasingHead,
  procurementProviders,
  type ProcurementFinding,
} from './procurement.js';
export type { Development, AccountReview, ProcurementClue, ProcurementWatch } from './development.js';
export type { BuyerPlan, EnterpriseBrief } from './enterprise-brief.js';
export { pageReferenceSchema, type PageReference } from './page-reference.js';

export * from './supply-chain.js';
export type { RelationshipReview, CarePlan } from './development.js';
export * from './buyer-files.js';
export * from './autopilot.js';
export * from './trade-assessment.js';
export * from './product-spec.js';
export * from './ai-dossiers.js';
export * from './buyer-intelligence.js';
export * from './discovery-frontier.js';
export { tradeAmountInWords } from './trade-amount.js';

export * from './outreach-focus.js';
export * from './digital-asset.js';
