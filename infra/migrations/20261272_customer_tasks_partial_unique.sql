-- ============================================================================
-- 20261272_customer_tasks_partial_unique.sql
-- customer_work_tasks 唯一约束修正：原 UNIQUE(tenant_id, customer_id, type, status)
-- 把 status 纳入键——真实语义变成「每客户每类型最多各一条 TODO/DONE/CANCELLED」。
-- 第二个同类型任务完成时 UPDATE 到 DONE 即撞唯一约束：客服核实类任务无法结案。
-- 本意是「同类型开放任务不重复」——改为仅覆盖 TODO 的部分唯一索引，
-- DONE/CANCELLED 历史不再设限。
-- ============================================================================

ALTER TABLE customer_work_tasks DROP CONSTRAINT IF EXISTS customer_work_tasks_tenant_id_customer_id_type_status_key;

DROP INDEX IF EXISTS customer_work_tasks_tenant_id_customer_id_type_status_key;

CREATE UNIQUE INDEX IF NOT EXISTS customer_work_tasks_open_unique
  ON customer_work_tasks (tenant_id, customer_id, type)
  WHERE status = 'TODO';
