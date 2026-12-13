ALTER TABLE agent_runs ADD COLUMN pending_tool jsonb;

ALTER TABLE agent_runs DROP CONSTRAINT agent_runs_status_check;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_status_check
  CHECK (status IN ('running','waiting_approval','waiting_input','waiting_tool','completed','failed','cancelled'));

CREATE INDEX idx_agent_runs_waiting_tool ON agent_runs(tenant_id) WHERE status='waiting_tool';
