CREATE TYPE follow_up_status AS ENUM ('OPEN','COMPLETED','CANCELLED');
CREATE TYPE follow_up_priority AS ENUM ('HIGH','MEDIUM','LOW');
CREATE TYPE follow_up_reason AS ENUM ('REPLY_ACTION','WAITING_TIMEOUT','SIGNAL_REVIEW','NURTURE_WAKE');

CREATE TABLE follow_up_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES customer_conversations(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id),
  status follow_up_status NOT NULL DEFAULT 'OPEN',
  priority follow_up_priority NOT NULL,
  reason follow_up_reason NOT NULL,
  due_at timestamptz NOT NULL,
  suggested_channel_id uuid REFERENCES customer_channels(id),
  suggested_channel_type channel_type,
  communication_summary text NOT NULL,
  enterprise_signal_summary text NOT NULL,
  enterprise_signal_observed_at timestamptz,
  missing_information jsonb NOT NULL DEFAULT '[]',
  risk_assessment text NOT NULL,
  recommended_action text NOT NULL,
  message_goal text NOT NULL,
  rationale jsonb NOT NULL DEFAULT '[]',
  model_provider text NOT NULL,
  model_name text NOT NULL,
  model_mode model_mode NOT NULL,
  completed_by uuid REFERENCES users(id),
  completed_at timestamptz,
  completion_note text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_follow_up_open_conversation ON follow_up_plans(tenant_id,conversation_id) WHERE status='OPEN';
CREATE INDEX idx_follow_up_queue ON follow_up_plans(tenant_id,company_id,status,due_at,priority);

ALTER TABLE follow_up_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE follow_up_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_follow_up_plans ON follow_up_plans
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
