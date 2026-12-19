-- 会话消息已读状态：INBOUND 客户来信的未读/已读（团队共享语义——任一成员看过即已读）。
-- read_at NULL = 未读；仅对 INBOUND 方向有语义，OUTBOUND 恒为 NULL 不参与判定。
ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS read_at timestamptz;
-- 未读收件索引：按会话扫未读来信（列表行蓝点/未读计数的读取面）。
CREATE INDEX IF NOT EXISTS idx_conversation_unread ON conversation_messages(tenant_id,conversation_id,direction) WHERE read_at IS NULL AND direction='INBOUND';
