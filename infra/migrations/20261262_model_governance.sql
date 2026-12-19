-- BE-10 能力治理与模型网关：降级事件台账 + 槽位单价登记。
-- 模型供应商是部署级资源，两表均为系统级（无租户维度）。
-- 台账让「降级生效且时间线留痕」成为可查事实——此前 onFallback 仅落 pino 日志，重启即失。

CREATE TABLE IF NOT EXISTS model_fallback_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lane TEXT NOT NULL,                -- gateway 工作流结构化调用 / chat 主对话 / source-extractor 资料解析
  kind TEXT NOT NULL,                -- fallback 降级生效 / recovery 主供应商恢复
  operation TEXT NOT NULL DEFAULT '',
  primary_provider TEXT NOT NULL DEFAULT '',
  fallback_provider TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  failure_kind TEXT NOT NULL DEFAULT '',
  upstream_status INT,
  message TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_fallback_events_time_idx ON model_fallback_events (occurred_at DESC);

-- 槽位单价登记：模型名/端点由部署装配权威决定（env），单价属于登记簿数据——
-- BE-12 计量计费以本表单价折算成本。价格按 供应商+模型 维度登记而非按槽位，
-- 同一模型服务多个槽位时成本口径一致。
CREATE TABLE IF NOT EXISTS model_price_book (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_price_per_million NUMERIC(12, 6) NOT NULL DEFAULT 0,
  output_price_per_million NUMERIC(12, 6) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, model)
);
