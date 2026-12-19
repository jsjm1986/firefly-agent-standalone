-- 20261274 计量闭合：按次计费维度（DeepSeek Search/Fetch API）
--
-- 事故背景：DeepSeek /v1/tools/search 与 /v1/tools/fetch 是「按次计费、无 token
-- usage」的官方 API，找客循环批量调用却完全无余额闸、无计量事件——租户零余额
-- 照样烧平台资金，账单无事实。token/分钟两个维度表达不了按次成本，仿照
-- 20261266 的 price_per_minute 范式扩展 price_per_call + metering_events.call_count。
-- 登记价格属于运营动作；计量事实（调用次数）与扣费策略解耦——即使价格未登记，
-- call_count 事实也如实落库。

ALTER TABLE model_price_book ADD COLUMN IF NOT EXISTS price_per_call double precision;
ALTER TABLE metering_events ADD COLUMN IF NOT EXISTS call_count integer;
