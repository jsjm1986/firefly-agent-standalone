-- ============================================================================
-- 20261235_ai_market_opportunities.sql
-- 1. 扩展 workspace_business_records.kind 支持 AI_MARKET_OPPORTUNITIES（AI 跨行业选国推荐缓存）；
-- 2. 为 harness_run_index(tenant_id) 与 agent_runs(tenant_id, status) 补齐高频轮询索引。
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
    'AI_MARKET_OPPORTUNITIES'
  ));

CREATE INDEX IF NOT EXISTS idx_harness_run_index_tenant ON harness_run_index (tenant_id);
CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant_status ON agent_runs (tenant_id, status)
  WHERE status IN ('running', 'waiting_input', 'waiting_tool', 'waiting_approval');
