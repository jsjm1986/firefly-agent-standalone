-- ============================================================================
-- 20261227_autopilot_hosting.sql —— B2B 外贸全自动托管扩展
--
-- 1. 扩展 workspace_business_records.kind 支持托管策略、批示包、多步序列、
--    通用 SMTP/IMAP 邮箱、基础价目表与推送通知；
-- 2. 扩展 outreach_execution_mode 与 message_origin 支持通用 SMTP/IMAP 收发；
-- 3. 更新 durable_claim_due_runs 让旧版未登记进程跳过新增 autopilot_cycle 工作流。
-- ============================================================================

ALTER TABLE workspace_business_records DROP CONSTRAINT workspace_business_records_kind_check;
ALTER TABLE workspace_business_records ADD CONSTRAINT workspace_business_records_kind_check
  CHECK (kind IN (
    'INTEGRATION', 'TARGET_MARKET', 'BUYER_REVIEW', 'MAILBOX_AUTOMATION', 'TRADE_ORDER',
    'PROFILE_GAP', 'PROFILE_PUBLIC_SEARCH_TERM', 'BUYER_MATCH_TASK', 'DISPATCH', 'MAILBOX_SYNC',
    'BUSINESS_CLOCK', 'BUYER_PLAN', 'CONTACT_PREFERENCE', 'PROCUREMENT_WATCH', 'RELATIONSHIP_CARE',
    'BUYER_FILE_REVIEW',
    'AUTOPILOT_POLICY', 'AUTOPILOT_BATCH', 'OUTREACH_SEQUENCE',
    'SMTP_MAILBOX', 'PRICE_CATALOG', 'NOTIFICATION_CHANNEL'
  ));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'outreach_execution_mode') THEN
    ALTER TYPE outreach_execution_mode ADD VALUE IF NOT EXISTS 'SMTP_API';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'message_origin') THEN
    ALTER TYPE message_origin ADD VALUE IF NOT EXISTS 'SMTP_API';
    ALTER TYPE message_origin ADD VALUE IF NOT EXISTS 'IMAP_SYNC';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.durable_claim_due_runs(p_worker_id text, p_limit integer, p_stale_ms integer)
RETURNS SETOF public.durable_runs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  registered jsonb := NULLIF(current_setting('app.durable_workflows', true), '')::jsonb;
BEGIN
  IF p_worker_id IS NULL OR length(p_worker_id) = 0 THEN
    RAISE EXCEPTION 'durable 领取失败：worker 标识不能为空';
  END IF;

  UPDATE public.durable_runs
  SET worker_id = NULL, wake_at = now(), updated_at = now()
  WHERE worker_id IS NOT NULL
    AND status IN ('queued','running','sleeping','waiting')
    AND updated_at < now() - make_interval(secs => GREATEST(p_stale_ms, 0) / 1000.0);

  RETURN QUERY
  WITH due AS (
    SELECT r.id
    FROM public.durable_runs r
    WHERE r.status IN ('queued','running','sleeping','waiting')
      AND r.wake_at <= now()
      AND r.worker_id IS NULL
      AND CASE WHEN registered IS NULL THEN r.workflow NOT IN ('procurement_watch','relationship_care','autopilot_cycle')
               ELSE registered ? r.workflow END
    ORDER BY r.wake_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(p_limit, 0)
  )
  UPDATE public.durable_runs r
  SET worker_id = p_worker_id, updated_at = now()
  FROM due
  WHERE r.id = due.id
  RETURNING r.*;
END;
$$;
