-- FE-07④ 草稿来源徽章：AI 生成 / 托管自动 / 人工修订 三元来源。
-- 版本链换版时由来的新行继承母版来源（创建点透传），历史行一律 AI 生成。
ALTER TABLE outreach_drafts ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'AI';
ALTER TABLE conversation_reply_drafts ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'AI';
