-- ============================================================================
-- 20261236_global_market_portfolio.sql
-- 扩展 workspace_business_records.kind 支持 GLOBAL_MARKET_PORTFOLIO
-- （企业全球目标市场组合：249 国自由增删/优先级/暂停/拉黑排除 + 全球自动滚动拓展开关）。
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
    'PROSPECT_POOL',
    'AI_MARKET_OPPORTUNITIES',
    'GLOBAL_MARKET_PORTFOLIO'
  ));
