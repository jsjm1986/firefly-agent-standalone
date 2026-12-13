CREATE TYPE opportunity_status AS ENUM ('ACTIVE','ON_HOLD','WON','LOST');
CREATE TYPE opportunity_stage AS ENUM ('NEED_DISCOVERY','NEED_CLARIFICATION','TECHNICAL_VALIDATION','SOLUTION_COORDINATION','MUTUAL_ACTION');
CREATE TYPE opportunity_task_type AS ENUM ('DECISION_CHAIN_ENRICH','TECHNICAL_REVIEW','COMMERCIAL_REVIEW','DOCUMENT_PREP','MEETING_PREP');
CREATE TYPE opportunity_task_status AS ENUM ('TODO','DONE','CANCELLED');

CREATE TABLE opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES customer_conversations(id), title text NOT NULL, owner_user_id uuid NOT NULL REFERENCES users(id),
  status opportunity_status NOT NULL DEFAULT 'ACTIVE', stage opportunity_stage NOT NULL DEFAULT 'NEED_CLARIFICATION',
  demand_summary text NOT NULL, customer_next_step text NOT NULL, seller_next_step text NOT NULL, next_step_at timestamptz NOT NULL,
  demand_confirmed boolean NOT NULL, customer_willing_next_step boolean NOT NULL, quantity_or_timeline_confirmed boolean NOT NULL DEFAULT false,
  technical_fit_verified boolean NOT NULL DEFAULT false, decision_chain jsonb NOT NULL DEFAULT '[]', missing_conditions jsonb NOT NULL DEFAULT '[]',
  risk_summary text NOT NULL, model_provider text NOT NULL, model_name text NOT NULL, model_mode model_mode NOT NULL,
  lost_reason text, created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_active_customer_opportunity ON opportunities(tenant_id,customer_id) WHERE status IN ('ACTIVE','ON_HOLD');
CREATE INDEX idx_opportunity_queue ON opportunities(tenant_id,company_id,status,next_step_at);

CREATE TABLE opportunity_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, opportunity_id uuid NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE, type opportunity_task_type NOT NULL, title text NOT NULL,
  assignee_user_id uuid NOT NULL REFERENCES users(id), status opportunity_task_status NOT NULL DEFAULT 'TODO', due_at timestamptz,
  result text, completed_by uuid REFERENCES users(id), completed_at timestamptz, created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_opportunity_tasks ON opportunity_tasks(tenant_id,opportunity_id,status,due_at);

DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['opportunities','opportunity_tasks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid) WITH CHECK (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid)',table_name,table_name);
  END LOOP;
END $$;
