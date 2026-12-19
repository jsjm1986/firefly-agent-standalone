-- 20261276 活跃运行跨租户扫描函数（SECURITY DEFINER）
--
-- 事故背景：resumeDeferredTools 每 800ms 全租户扫描——findRunsByStatus 逐租户
-- 开事务（143 租户≈180 事务/秒、审计量化 ≈750 SQL/秒空转），99.99% 扫描
-- 零命中纯浪费。扫描的本质是「探测」而非「读取」——返回的只是运行存在性
-- 与状态元数据，实际处理仍走租户事务正道。SECURITY DEFINER 函数以属主权限
-- 跨租户只读扫描，是 20261211 以来的既定模式；应用角色只有 EXECUTE 无直读。

CREATE OR REPLACE FUNCTION public.harness_scan_active_runs(p_statuses text[])
RETURNS TABLE(run_id uuid, tenant_id uuid, thread_id uuid, status text, updated_at timestamptz, has_pending_tool boolean)
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN QUERY
    SELECT r.id, r.tenant_id, r.thread_id, r.status, r.updated_at, (r.pending_tool IS NOT NULL)
    FROM public.agent_runs r
    WHERE r.status = ANY(p_statuses);
END;
$$ LANGUAGE plpgsql STABLE;

REVOKE EXECUTE ON FUNCTION public.harness_scan_active_runs(text[]) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'firefly_app') THEN
    GRANT EXECUTE ON FUNCTION public.harness_scan_active_runs(text[]) TO firefly_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'firefly_service') THEN
    GRANT EXECUTE ON FUNCTION public.harness_scan_active_runs(text[]) TO firefly_service;
  END IF;
END $$;
