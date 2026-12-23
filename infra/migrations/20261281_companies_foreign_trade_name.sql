-- 企业对外贸易英文/外文注册名：legalName 的注册孪生。
-- 权威源为企业主体记录（人录入的注册资料，非 AI 生成事实，不走 claim 审批链）——
-- 与 legalName 同级。画像 companyIdentity.foreignTradeName 槽位保留作 AI 提取建议与后备。
-- 根因史：businessProfile 信任闸门把画像整体滤为 approvedFacts，画像槽位永远到不了拟稿替换层，
-- 越南语开发信被迫裸插中文注册名。本列提供不依赖画像链路的确定性署名事实源。

ALTER TABLE companies ADD COLUMN IF NOT EXISTS foreign_trade_name text;
