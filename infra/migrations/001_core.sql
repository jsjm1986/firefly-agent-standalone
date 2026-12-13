CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE user_role AS ENUM ('OWNER', 'ADMIN', 'OPERATOR', 'REVIEWER', 'VIEWER');
CREATE TYPE source_status AS ENUM ('INGESTED', 'PROCESSING', 'READY', 'FAILED');
CREATE TYPE profile_status AS ENUM ('DRAFT', 'APPROVED', 'PUBLISHED', 'ARCHIVED');
CREATE TYPE claim_status AS ENUM ('DRAFT', 'APPROVED', 'REJECTED', 'SUPERSEDED');

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email text NOT NULL,
  display_name text NOT NULL,
  role user_role NOT NULL DEFAULT 'OPERATOR',
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  legal_name text NOT NULL,
  display_name text NOT NULL,
  country_code char(2),
  industry text,
  website_url text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE source_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  source_url text,
  storage_key text,
  mime_type text NOT NULL,
  sha256 text NOT NULL,
  extracted_text text NOT NULL DEFAULT '',
  status source_status NOT NULL DEFAULT 'INGESTED',
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, sha256)
);

CREATE TABLE source_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  source_id uuid NOT NULL REFERENCES source_documents(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  content text NOT NULL,
  token_estimate integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, ordinal)
);

CREATE TABLE profile_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  version integer NOT NULL,
  status profile_status NOT NULL DEFAULT 'DRAFT',
  model_provider text NOT NULL,
  model_name text NOT NULL,
  model_mode text NOT NULL CHECK (model_mode IN ('live', 'simulated')),
  profile_json jsonb NOT NULL,
  created_by uuid REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  UNIQUE (tenant_id, company_id, version)
);

CREATE TABLE claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  profile_version_id uuid NOT NULL REFERENCES profile_versions(id) ON DELETE CASCADE,
  source_id uuid REFERENCES source_documents(id) ON DELETE SET NULL,
  source_chunk_id uuid REFERENCES source_chunks(id) ON DELETE SET NULL,
  category text NOT NULL,
  claim_text text NOT NULL,
  confidence numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  status claim_status NOT NULL DEFAULT 'DRAFT',
  sensitive boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE claim_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  claim_id uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  decision claim_status NOT NULL CHECK (decision IN ('APPROVED', 'REJECTED')),
  comment text,
  decided_by uuid NOT NULL REFERENCES users(id),
  decided_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES users(id),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  request_id text,
  before_json jsonb,
  after_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_companies_tenant ON companies(tenant_id);
CREATE INDEX idx_sources_company ON source_documents(tenant_id, company_id, created_at DESC);
CREATE INDEX idx_chunks_source ON source_chunks(tenant_id, source_id, ordinal);
CREATE INDEX idx_profiles_company ON profile_versions(tenant_id, company_id, version DESC);
CREATE INDEX idx_claims_profile ON claims(tenant_id, profile_version_id, status);
CREATE INDEX idx_audit_tenant_time ON audit_events(tenant_id, created_at DESC);

-- 双重租户隔离：应用层查询条件 + PostgreSQL RLS。
-- API 每个事务通过 set_config('app.tenant_id', tenant_id, true) 注入当前租户。
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'users', 'companies', 'source_documents', 'source_chunks',
    'profile_versions', 'claims', 'claim_approvals', 'audit_events'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name,
      table_name
    );
  END LOOP;
END $$;
