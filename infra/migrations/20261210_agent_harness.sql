-- Agent 原生重构新增：企业邮箱连接（补齐旧系统 Postgres 缺口）、会话 harness、持久化工作流引擎。
-- 所有租户数据表启用 FORCE ROW LEVEL SECURITY，由 API 每个事务 set_config('app.tenant_id', …, true) 注入。

CREATE TABLE email_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'ZOHO' CHECK (provider IN ('ZOHO')),
  domain text NOT NULL,
  primary_sender text NOT NULL,
  dkim_selector text NOT NULL DEFAULT 'zoho',
  status text NOT NULL DEFAULT 'DOMAIN_PENDING' CHECK (status IN ('DOMAIN_PENDING','DNS_READY','OAUTH_PENDING','CONNECTED','ERROR','DISCONNECTED')),
  dns_checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  dns_checked_at timestamptz,
  encrypted_access_token text,
  encrypted_refresh_token text,
  token_expires_at timestamptz,
  oauth_state_hash text,
  oauth_state_expires_at timestamptz,
  provider_account_id text,
  connected_at timestamptz,
  last_error text,
  sync_cursor text,
  last_sync_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, provider)
);

CREATE INDEX idx_email_connections_state_hash ON email_connections(oauth_state_hash) WHERE oauth_state_hash IS NOT NULL;

-- ============ Agent Harness：会话是一等公民 ============

CREATE TABLE threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid REFERENCES companies(id) ON DELETE SET NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL DEFAULT '新会话',
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_threads_tenant_user ON threads(tenant_id, user_id, updated_at DESC);

-- append-only 事件流：消息、工具调用、UI 块、审批、工作流进度全部可回放
CREATE TABLE thread_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  seq bigint NOT NULL,
  type text NOT NULL CHECK (type IN (
    'user_message','agent_message','tool_call','tool_result','ui_block',
    'approval_request','approval_resolution','run_status','workflow_progress','error','steer'
  )),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (thread_id, seq)
);

CREATE INDEX idx_thread_events_thread ON thread_events(thread_id, seq);

CREATE TABLE agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','waiting_approval','waiting_input','completed','failed','cancelled')),
  trigger_event_id uuid REFERENCES thread_events(id),
  step_count integer NOT NULL DEFAULT 0,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX idx_agent_runs_thread ON agent_runs(thread_id, started_at DESC);
CREATE INDEX idx_agent_runs_interrupted ON agent_runs(status) WHERE status IN ('running','waiting_input');

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  tool_name text NOT NULL,
  description text NOT NULL,
  args jsonb NOT NULL,
  risk_level text NOT NULL CHECK (risk_level IN ('write','external')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','edited','expired')),
  decision_payload jsonb,
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_approvals_pending ON approvals(tenant_id, status) WHERE status = 'pending';

-- ============ Durable Execution：持久化工作流引擎 ============

CREATE TABLE durable_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  workflow text NOT NULL,
  input jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','sleeping','waiting','completed','failed','cancelled')),
  output jsonb,
  error text,
  idempotency_key text,
  wake_at timestamptz NOT NULL DEFAULT now(),
  worker_id text,
  step_seq integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, workflow, idempotency_key)
);

-- worker 领取索引：只覆盖待执行行
CREATE INDEX idx_durable_runs_due ON durable_runs(wake_at) WHERE status IN ('queued','running','sleeping','waiting');
CREATE INDEX idx_durable_runs_tenant ON durable_runs(tenant_id, created_at DESC);

CREATE TABLE durable_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES durable_runs(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','failed')),
  result jsonb,
  error text,
  attempts integer NOT NULL DEFAULT 1,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, seq)
);

CREATE TABLE durable_signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES durable_runs(id) ON DELETE CASCADE,
  name text NOT NULL,
  payload jsonb,
  consumed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_durable_signals_run ON durable_signals(run_id, name) WHERE NOT consumed;

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'email_connections','threads','thread_events','agent_runs','approvals',
    'durable_runs','durable_steps','durable_signals'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name, table_name
    );
  END LOOP;
END $$;
