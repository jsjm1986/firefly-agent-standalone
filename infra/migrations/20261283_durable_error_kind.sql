-- 运行失败分类持久化：引擎在失败一刻即知业务护栏（4xx AppError）与系统故障之别
-- （isPermanentBusinessError 决定重试策略），但此前只落 message 字符串——分类知识
-- 在持久化时丢弃，迫使任务投影靠中文文案签名表猜测（脆弱、漂移、整族漏判实证：
-- conversation_reply 的「原渠道回复」「培育期」护栏被误标红色系统失败）。
-- error_kind：'business'（业务护栏正确拦截）/ 'system'（系统故障）/ NULL（存量行，
-- 投影层回落签名表兼容）。

ALTER TABLE durable_runs ADD COLUMN IF NOT EXISTS error_kind text;
