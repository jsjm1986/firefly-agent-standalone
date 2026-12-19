-- BE-11 知识库管线：解析 warnings 落库 + 冲突复核队列。
-- warnings 此前只在上传响应与审计日志出现，源头记录无痕——截断/降级解析等异常
-- 在核准界面不可见，人工核准无法知情。落库后 detail 端点与核准面可直接呈现。

ALTER TABLE source_documents ADD COLUMN IF NOT EXISTS parse_warnings jsonb NOT NULL DEFAULT '[]'::jsonb;
