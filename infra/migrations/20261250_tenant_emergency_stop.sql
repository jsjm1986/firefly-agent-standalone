-- ============================================================================
-- 20261250_tenant_emergency_stop.sql
-- BE-06 全租户急停：单表单行（每租户）记录急停状态。
-- engaged 期间：托管巡检不启动新动作、全部外发通道（含人工批示执行）硬阻断，
-- 在途后台任务由急停端点取消并出具回执。 lift 后恢复，全程留审计。
-- ============================================================================

CREATE TABLE IF NOT EXISTS tenant_emergency_stop (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  engaged_at timestamptz NOT NULL DEFAULT now(),
  engaged_by uuid,
  reason text,
  lifted_at timestamptz,
  lifted_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
