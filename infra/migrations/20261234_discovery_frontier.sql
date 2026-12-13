-- ============================================================================
-- 20261234_discovery_frontier.sql
-- 全球三维非重复勘探图谱（DISCOVERY_FRONTIER）与宽网潜在客户候选池（PROSPECT_POOL）：
-- 扩展 workspace_business_records.kind 支持 DISCOVERY_FRONTIER 与 PROSPECT_POOL。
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
    'BUYER_INTELLIGENCE',
    'DISCOVERY_FRONTIER',
    'PROSPECT_POOL'
  ));
