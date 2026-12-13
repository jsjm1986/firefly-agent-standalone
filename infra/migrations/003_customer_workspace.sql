CREATE TYPE customer_status AS ENUM ('VERIFYING', 'READY_FOR_OUTREACH', 'ACTIVE', 'NURTURING', 'DISQUALIFIED');
CREATE TYPE work_task_type AS ENUM ('COMPANY_REVIEW', 'CONTACT_ENRICH', 'CHANNEL_VERIFY', 'OUTREACH_PREP');
CREATE TYPE work_task_status AS ENUM ('TODO', 'DONE', 'CANCELLED');

CREATE TABLE customer_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  source_lead_id uuid NOT NULL REFERENCES lead_companies(id),
  legal_name text NOT NULL,
  domain text,
  country_code char(2) NOT NULL,
  buyer_type text NOT NULL,
  status customer_status NOT NULL DEFAULT 'VERIFYING',
  owner_user_id uuid NOT NULL REFERENCES users(id),
  next_action text NOT NULL,
  next_action_at timestamptz,
  tags text[] NOT NULL DEFAULT '{}',
  profile_json jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, source_lead_id)
);

CREATE TABLE customer_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE,
  full_name text NOT NULL,
  job_title text NOT NULL,
  email text,
  linkedin_url text,
  facebook_url text,
  whatsapp text,
  verification_status text NOT NULL CHECK (verification_status IN ('UNVERIFIED', 'PUBLIC_SOURCE', 'VERIFIED')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customer_work_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE,
  type work_task_type NOT NULL,
  title text NOT NULL,
  status work_task_status NOT NULL DEFAULT 'TODO',
  assignee_user_id uuid NOT NULL REFERENCES users(id),
  due_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, customer_id, type, status)
);

CREATE INDEX idx_customers_company ON customer_records(tenant_id, company_id, status, updated_at DESC);
CREATE INDEX idx_customer_contacts ON customer_contacts(tenant_id, customer_id);
CREATE INDEX idx_customer_tasks ON customer_work_tasks(tenant_id, customer_id, status, created_at);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['customer_records', 'customer_contacts', 'customer_work_tasks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name, table_name
    );
  END LOOP;
END $$;
