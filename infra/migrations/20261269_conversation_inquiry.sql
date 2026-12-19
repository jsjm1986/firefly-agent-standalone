-- 会话询盘意向：AI 派生的会话级事实（类型/热度/摘要/依据/评估时刻）。
-- NULL=尚未评估；inquiry_assessed_at 与最新 INBOUND 时效比较得出"评估是否过期"。
ALTER TABLE customer_conversations ADD COLUMN IF NOT EXISTS inquiry_type text;
ALTER TABLE customer_conversations ADD COLUMN IF NOT EXISTS inquiry_heat text;
ALTER TABLE customer_conversations ADD COLUMN IF NOT EXISTS inquiry_summary text;
ALTER TABLE customer_conversations ADD COLUMN IF NOT EXISTS inquiry_signals jsonb;
ALTER TABLE customer_conversations ADD COLUMN IF NOT EXISTS inquiry_assessed_at timestamptz;
