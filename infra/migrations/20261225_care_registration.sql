-- 旧版 worker 无工作流清单，不得领取后新增的采购监测和客户复查任务。
CREATE OR REPLACE FUNCTION public.durable_claim_due_runs(p_worker_id text, p_limit integer, p_stale_ms integer)
RETURNS SETOF public.durable_runs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  registered jsonb := NULLIF(current_setting('app.durable_workflows',true),'')::jsonb;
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
      AND CASE WHEN registered IS NULL THEN r.workflow NOT IN ('procurement_watch','relationship_care')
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
