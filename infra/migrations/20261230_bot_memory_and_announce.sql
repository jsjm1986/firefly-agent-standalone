-- ============================================================================
-- 20261230_bot_memory_and_announce.sql
-- Bot 类 Harness 记忆与主动汇报基础设施：
-- 1. workspace_business_records.kind 增加 COMPANY_MEMORY（企业长期经营偏好与红线记忆块）；
-- 2. thread_events.type 增加 system_announce（后台长任务/托管/新询盘/熔断主动回传主对话）；
-- 3. 增加 thread_events(tenant_id, type, created_at DESC) 索引，加速跨线程检索（thread_search）。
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
    'COMPANY_MEMORY'
  ));

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public' AND t.relname = 'thread_events' AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%user_message%'
  LIMIT 1;

  IF constraint_name IS NOT NULL AND EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE c.conname = constraint_name AND t.relname = 'thread_events'
      AND pg_get_constraintdef(c.oid) NOT ILIKE '%system_announce%'
  ) THEN
    EXECUTE format('ALTER TABLE thread_events DROP CONSTRAINT %I', constraint_name);
    EXECUTE format(
      'ALTER TABLE thread_events ADD CONSTRAINT %I CHECK (type IN (''user_message'',''agent_message'',''tool_call'',''tool_result'',''ui_block'',''approval_request'',''approval_resolution'',''run_status'',''workflow_progress'',''error'',''steer'',''context_checkpoint'',''system_announce''))',
      constraint_name
    );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_thread_events_tenant_type_created
  ON thread_events(tenant_id, type, created_at DESC);
