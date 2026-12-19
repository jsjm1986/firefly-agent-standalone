-- 存量来信已读回填：read_at 引入前的 INBOUND 消息用户事实上已经阅读过，
-- 全部标未读会制造蓝色噪音。回填 read_at = occurred_at（保守语义：至少在读状态存在前它们已被打开过）。
-- 仅影响 20261267 落库前已存在的行；落库后新进 INBOUND 为 NULL 保持未读语义。
UPDATE conversation_messages SET read_at = occurred_at WHERE direction = 'INBOUND' AND read_at IS NULL;
