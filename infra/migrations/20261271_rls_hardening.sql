-- ============================================================================
-- 20261271_rls_hardening.sql
-- 安全终审 Wave 1 纵深整改：
-- 1. 为计费/社媒/急停等租户域裸表补 RLS（迁移 20261240 后纪律断裂，这批最敏感
--    的表从未启用行级安全——余额流水、社媒令牌、急停状态此前仅靠应用层 WHERE 单防）。
-- 2. 创建受限角色：firefly_app（业务流量，NOBYPASSRLS——RLS 真正生效）与
--    firefly_service（平台跨租户运维，BYPASSRLS——仅平台后台/ provisioning 使用）。
--    角色口令不入库不入 git，由部署工序 ALTER ROLE 注入（同集群 dev/prod 共享角色）。
--
-- 边界说明（有意排除，与迁移 010 同一纪律）：
--   · auth_identities / tenant_invitations——登录前凭证索引，无租户上下文可用；
--   · harness_*_index——durable 引擎内部表，跨租户扫描是引擎正当职责；
--   · model_price_book / model_fallback_events / data_source_health——平台级参考
--     数据/遥测，无租户列或全局共享。
-- ============================================================================

-- ① 角色创建（幂等；口令由部署工序注入，不入库）
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'firefly_app') THEN
    CREATE ROLE firefly_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'firefly_service') THEN
    CREATE ROLE firefly_service LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

-- ② 对象级授权：应用需要全表 DML（RLS 负责行级收束），service 同等
-- （数据库级 CONNECT 由 PUBLIC 默认持有，且 dev/prod 库名不同，不在此硬编码）
GRANT USAGE ON SCHEMA public TO firefly_app;
GRANT USAGE ON SCHEMA public TO firefly_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO firefly_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO firefly_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO firefly_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO firefly_service;
-- 未来新建表默认授权（迁移以 firefly 身份执行）
ALTER DEFAULT PRIVILEGES FOR ROLE firefly IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO firefly_app;
ALTER DEFAULT PRIVILEGES FOR ROLE firefly IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO firefly_service;
ALTER DEFAULT PRIVILEGES FOR ROLE firefly IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO firefly_app;
ALTER DEFAULT PRIVILEGES FOR ROLE firefly IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO firefly_service;

-- ③ 租户域裸表补 RLS（与既有表同一策略形状：app.tenant_id 事务级 GUC 收束）
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'tenant_balances', 'balance_transactions', 'metering_events', 'tenant_emergency_stop',
    'social_accounts', 'social_posts', 'social_post_metrics', 'social_comments'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON %I', table_name, table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name,
      table_name
    );
  END LOOP;
END $$;
