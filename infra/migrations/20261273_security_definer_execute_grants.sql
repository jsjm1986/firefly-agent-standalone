-- 20261273 SECURITY DEFINER 函数 EXECUTE 授权补齐
--
-- 事故教训：20261271 收 RLS 时只授了表 DML，遗漏函数 EXECUTE——20261211 的
-- 加固迁移把所有 SECURITY DEFINER 函数从 PUBLIC 收回后，受限角色 firefly_app
-- 启动即在 durable_claim_due_runs 撞 42501 崩溃循环。函数是受限角色访问这些
-- 通道的唯一合法门径，EXECUTE 授权本就是设计的一部分。
--
-- 授权面与 20261211 REVOKE 面一一对应；firefly_service（BYPASSRLS 运维角色）
-- 同步授权，避免平台通道走函数时再踩同一颗雷。

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'firefly_app') THEN
    GRANT EXECUTE ON FUNCTION public.durable_claim_due_runs(text, integer, integer) TO firefly_app;
    GRANT EXECUTE ON FUNCTION public.durable_run_lookup(uuid) TO firefly_app;
    GRANT EXECUTE ON FUNCTION public.durable_signal_insert(uuid, text, jsonb) TO firefly_app;
    GRANT EXECUTE ON FUNCTION public.durable_prune_terminal_runs(timestamp with time zone) TO firefly_app;
    GRANT EXECUTE ON FUNCTION public.email_connection_by_state_hash(text) TO firefly_app;
    GRANT EXECUTE ON FUNCTION public.email_connection_update_internal(uuid, jsonb) TO firefly_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'firefly_service') THEN
    GRANT EXECUTE ON FUNCTION public.durable_claim_due_runs(text, integer, integer) TO firefly_service;
    GRANT EXECUTE ON FUNCTION public.durable_run_lookup(uuid) TO firefly_service;
    GRANT EXECUTE ON FUNCTION public.durable_signal_insert(uuid, text, jsonb) TO firefly_service;
    GRANT EXECUTE ON FUNCTION public.durable_prune_terminal_runs(timestamp with time zone) TO firefly_service;
    GRANT EXECUTE ON FUNCTION public.email_connection_by_state_hash(text) TO firefly_service;
    GRANT EXECUTE ON FUNCTION public.email_connection_update_internal(uuid, jsonb) TO firefly_service;
  END IF;
END $$;
