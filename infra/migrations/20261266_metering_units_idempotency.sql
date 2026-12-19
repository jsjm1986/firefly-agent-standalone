-- 计量计费加固（多维度审查修复批次）：
-- 1) metering_events.duration_seconds：音视频转写按时长计量（无 token usage 字段的诚实计量维度）；
-- 2) model_price_book.price_per_minute：转写类模型按分钟单价（与每百万 token 单价互斥使用）；
-- 3) balance_transactions.idempotency_key：充值幂等——双击/重试不得重复入账（真金白银路径防重）。

ALTER TABLE metering_events ADD COLUMN IF NOT EXISTS duration_seconds double precision;
ALTER TABLE model_price_book ADD COLUMN IF NOT EXISTS price_per_minute double precision;
ALTER TABLE balance_transactions ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_balance_tx_idempotency
  ON balance_transactions(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
