-- ============================================================================
-- 20261240_data_source_health.sql
-- BE-02 数据源注册表：连通实测健康记录（系统级，无租户维度）。
-- 每数据源一行，记录最近一次探测时间、最近成功/失败时间与错误摘要、耗时。
-- 探测由设置页手动触发；记录仅为连通性事实缓存，不存密钥与敏感载荷。
-- ============================================================================

CREATE TABLE IF NOT EXISTS data_source_health (
  source_key text PRIMARY KEY,
  probe_count integer NOT NULL DEFAULT 0,
  last_probe_at timestamptz,
  last_success_at timestamptz,
  last_error_at timestamptz,
  last_error text,
  last_latency_ms integer,
  updated_at timestamptz NOT NULL DEFAULT now()
);
