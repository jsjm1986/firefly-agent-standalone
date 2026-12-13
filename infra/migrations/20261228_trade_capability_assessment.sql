-- ============================================================================
-- 20261228_trade_capability_assessment.sql —— 企业外贸能力诊断评估扩展
--
-- 扩展 workspace_business_records.kind 支持 TRADE_ASSESSMENT（评估报告版本快照与 8 题补充快答）。
-- ============================================================================

ALTER TABLE workspace_business_records DROP CONSTRAINT workspace_business_records_kind_check;
ALTER TABLE workspace_business_records ADD CONSTRAINT workspace_business_records_kind_check
  CHECK (kind IN (
    'INTEGRATION', 'TARGET_MARKET', 'BUYER_REVIEW', 'MAILBOX_AUTOMATION', 'TRADE_ORDER',
    'PROFILE_GAP', 'PROFILE_PUBLIC_SEARCH_TERM', 'BUYER_MATCH_TASK', 'DISPATCH', 'MAILBOX_SYNC',
    'BUSINESS_CLOCK', 'BUYER_PLAN', 'CONTACT_PREFERENCE', 'PROCUREMENT_WATCH', 'RELATIONSHIP_CARE',
    'BUYER_FILE_REVIEW',
    'AUTOPILOT_POLICY', 'AUTOPILOT_BATCH', 'OUTREACH_SEQUENCE',
    'SMTP_MAILBOX', 'PRICE_CATALOG', 'NOTIFICATION_CHANNEL',
    'TRADE_ASSESSMENT'
  ));
