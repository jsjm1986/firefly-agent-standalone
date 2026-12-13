CREATE TYPE review_action_area AS ENUM ('MARKET','ACQUISITION','OUTREACH','FOLLOW_UP','OPPORTUNITY');
CREATE TYPE review_action_status AS ENUM ('PROPOSED','APPLIED','REJECTED');

CREATE TABLE review_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, period_start timestamptz NOT NULL, period_end timestamptz NOT NULL,
  metrics jsonb NOT NULL, buyer_segments jsonb NOT NULL DEFAULT '[]', channel_performance jsonb NOT NULL DEFAULT '[]', stage_losses jsonb NOT NULL DEFAULT '[]',
  executive_conclusion text NOT NULL, limitations jsonb NOT NULL DEFAULT '[]', model_provider text NOT NULL, model_name text NOT NULL,
  model_mode model_mode NOT NULL, created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
  CHECK(period_end>period_start)
);
CREATE INDEX idx_review_snapshots ON review_snapshots(tenant_id,company_id,created_at DESC);

CREATE TABLE review_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, review_id uuid NOT NULL REFERENCES review_snapshots(id) ON DELETE CASCADE,
  area review_action_area NOT NULL, title text NOT NULL, detail text NOT NULL, expected_effect text NOT NULL,
  status review_action_status NOT NULL DEFAULT 'PROPOSED', applied_by uuid REFERENCES users(id), applied_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_review_actions ON review_actions(tenant_id,company_id,status,created_at DESC);

DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['review_snapshots','review_actions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid) WITH CHECK (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid)',table_name,table_name);
  END LOOP;
END $$;
