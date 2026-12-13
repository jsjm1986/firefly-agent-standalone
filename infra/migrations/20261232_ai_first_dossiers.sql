-- ============================================================================
-- 20261232_ai_first_dossiers.sql
-- 全链路「优先 AI 使用、其次人工审核与锁改」作业档案体系：
-- 1. claims 表增加 locked 列，支持人工修订并锁定单条企业事实（防重跑画像被冲掉）；
-- 2. workspace_business_records.kind 扩展支持：
--    - COMPANY_AI_PROFILE（企业画像 AI 作业契约）
--    - MARKET_AI_PLAYBOOK（全球市场分国 AI 作业打法）
--    - BUYER_AI_BRIEF（潜在客户单客 AI 作业档案）
--    - ASSESSMENT_AI_DIRECTIVES（外贸能力评估 AI 执行护栏）
-- ============================================================================

ALTER TABLE claims ADD COLUMN IF NOT EXISTS locked boolean NOT NULL DEFAULT false;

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
    'ASSESSMENT_AI_DIRECTIVES'
  ));
