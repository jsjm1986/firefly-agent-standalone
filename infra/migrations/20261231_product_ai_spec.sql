-- ============================================================================
-- 20261231_product_ai_spec.sql
-- 企业专属「给 AI 用的产品作业说明书」（跨行业固定 AI 行动骨架 + 动态行业规格槽）
--
-- 扩展 workspace_business_records.kind 支持 PRODUCT_AI_SPEC。
-- ============================================================================

ALTER TABLE workspace_business_records DROP CONSTRAINT IF EXISTS workspace_business_records_kind_check;
ALTER TABLE workspace_business_records ADD CONSTRAINT workspace_business_records_kind_check
  CHECK (kind IN (
    'INTEGRATION', 'TARGET_MARKET', 'BUYER_REVIEW', 'MAILBOX_AUTOMATION', 'TRADE_ORDER',
    'PROFILE_GAP', 'PROFILE_PUBLIC_SEARCH_TERM', 'BUYER_MATCH_TASK', 'DISPATCH', 'MAILBOX_SYNC',
    'BUSINESS_CLOCK', 'BUYER_PLAN', 'CONTACT_PREFERENCE', 'PROCUREMENT_WATCH', 'RELATIONSHIP_CARE',
    'BUYER_FILE_REVIEW',
    'AUTOPILOT_POLICY', 'AUTOPILOT_BATCH', 'OUTREACH_SEQUENCE',
    'SMTP_MAILBOX', 'PRICE_CATALOG', 'NOTIFICATION_CHANNEL',
    'TRADE_ASSESSMENT',
    'COMPANY_MEMORY',
    'PRODUCT_AI_SPEC'
  ));
