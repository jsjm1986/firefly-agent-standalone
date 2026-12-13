-- ============================================================================
-- 20261233_buyer_intelligence.sql
-- 潜在客户多源权威情报与定期/即时保鲜体系：
-- 扩展 workspace_business_records.kind 支持 BUYER_INTELLIGENCE（T1-T4 权威情报快照与保鲜状态）。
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
    'PRODUCT_AI_SPEC',
    'COMPANY_AI_PROFILE',
    'MARKET_AI_PLAYBOOK',
    'BUYER_AI_BRIEF',
    'ASSESSMENT_AI_DIRECTIVES',
    'BUYER_INTELLIGENCE'
  ));
