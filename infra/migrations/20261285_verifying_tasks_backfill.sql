-- ============================================================================
-- 20261285_verifying_tasks_backfill.sql
-- 零任务 VERIFYING 客户回填核验清单。
--
-- 事故背景（Groschopp 死端）：collectLeads 线索入池会创建三项核验任务，
-- 而 createCustomerIntake（勘探切片/手工录入/陌生来信建档）只建客户不建任务——
-- 客户卡在 VERIFYING，核验面板空荡无事项可点，用户找不到放行路径，
-- 发现链抓取的官网邮箱也永远等不到「确认归属」的入口。
-- 本迁移为存量零任务客户补发标准核验清单：
--   · 按类型守卫：同类型任务任何状态已存在即跳过——已结案工作绝不复活，部分缺失逐类型补齐；
--   · CONTACT_ENRICH 仅对无联系人客户补发（与 intake 同语义）；
--   · 部分唯一索引 customer_work_tasks_open_unique 兜底，脚本可重复执行。
-- ============================================================================

INSERT INTO customer_work_tasks (id, tenant_id, company_id, customer_id, type, title, status, assignee_user_id)
SELECT gen_random_uuid(), cr.tenant_id, cr.company_id, cr.id, 'COMPANY_REVIEW', '复核企业真实性、业务匹配与证据来源', 'TODO', cr.owner_user_id
FROM customer_records cr
WHERE cr.status = 'VERIFYING'
  AND NOT EXISTS (SELECT 1 FROM customer_work_tasks t WHERE t.tenant_id = cr.tenant_id AND t.customer_id = cr.id AND t.type = 'COMPANY_REVIEW')
ON CONFLICT DO NOTHING;

INSERT INTO customer_work_tasks (id, tenant_id, company_id, customer_id, type, title, status, assignee_user_id)
SELECT gen_random_uuid(), cr.tenant_id, cr.company_id, cr.id, 'CHANNEL_VERIFY', '核验邮箱、LinkedIn、Facebook或WhatsApp入口', 'TODO', cr.owner_user_id
FROM customer_records cr
WHERE cr.status = 'VERIFYING'
  AND NOT EXISTS (SELECT 1 FROM customer_work_tasks t WHERE t.tenant_id = cr.tenant_id AND t.customer_id = cr.id AND t.type = 'CHANNEL_VERIFY')
ON CONFLICT DO NOTHING;

INSERT INTO customer_work_tasks (id, tenant_id, company_id, customer_id, type, title, status, assignee_user_id)
SELECT gen_random_uuid(), cr.tenant_id, cr.company_id, cr.id, 'CONTACT_ENRICH', '补充采购、技术或项目决策人', 'TODO', cr.owner_user_id
FROM customer_records cr
WHERE cr.status = 'VERIFYING'
  AND NOT EXISTS (SELECT 1 FROM customer_work_tasks t WHERE t.tenant_id = cr.tenant_id AND t.customer_id = cr.id AND t.type = 'CONTACT_ENRICH')
  AND NOT EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.tenant_id = cr.tenant_id AND cc.customer_id = cr.id)
ON CONFLICT DO NOTHING;
