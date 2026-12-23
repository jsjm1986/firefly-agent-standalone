-- 草稿附件存续：附件选择是草稿内容的组成部分，必须随草稿链（保存→复核→送发/复制）存活。
-- 根因史：makeDraft 只落正文，quoteAttachment/attachmentSourceIds 无列可存——
-- 用户选好的报价单在复核链静默蒸发，买家收到「见附件」却无附件的外贸经典事故。
-- attachment_source_ids：企业资料库源文件 id 数组（jsonb list，上限 3 由应用层约束）；
-- quote_attachment：{quoteVersionId, documentType?} 单对象——引用不可变报价版本而非快照，
-- 发送时按版本现场渲染，与邮件中心直发链同源同事。

ALTER TABLE conversation_reply_drafts ADD COLUMN IF NOT EXISTS attachment_source_ids jsonb;
ALTER TABLE conversation_reply_drafts ADD COLUMN IF NOT EXISTS quote_attachment jsonb;
ALTER TABLE outreach_drafts ADD COLUMN IF NOT EXISTS attachment_source_ids jsonb;
ALTER TABLE outreach_drafts ADD COLUMN IF NOT EXISTS quote_attachment jsonb;
