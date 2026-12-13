CREATE TYPE market_analysis_status AS ENUM ('COMPLETED', 'FAILED');
CREATE TYPE discovery_job_status AS ENUM ('COMPLETED', 'FAILED');
CREATE TYPE discovery_mode AS ENUM ('FOCUS', 'ICP', 'BROAD');
CREATE TYPE lead_status AS ENUM ('CANDIDATE', 'QUALIFIED', 'COLLECTED', 'REJECTED');

CREATE TABLE market_analysis_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  profile_version_id uuid NOT NULL REFERENCES profile_versions(id),
  version integer NOT NULL,
  status market_analysis_status NOT NULL DEFAULT 'COMPLETED',
  model_provider text NOT NULL,
  model_name text NOT NULL,
  model_mode text NOT NULL CHECK (model_mode IN ('live', 'simulated')),
  scope_json jsonb NOT NULL DEFAULT '{}',
  analysis_json jsonb NOT NULL,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, version)
);

CREATE TABLE market_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  market_analysis_id uuid NOT NULL REFERENCES market_analysis_versions(id) ON DELETE CASCADE,
  evidence_type text NOT NULL,
  claim text NOT NULL,
  source_url text NOT NULL,
  source_title text NOT NULL,
  published_at timestamptz,
  accessed_at timestamptz NOT NULL DEFAULT now(),
  source_tier text NOT NULL CHECK (source_tier IN ('PRIMARY', 'AUTHORITATIVE', 'SECONDARY')),
  confidence numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1)
);

CREATE TABLE discovery_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  market_analysis_id uuid NOT NULL REFERENCES market_analysis_versions(id),
  mode discovery_mode NOT NULL,
  status discovery_job_status NOT NULL DEFAULT 'COMPLETED',
  criteria_json jsonb NOT NULL DEFAULT '{}',
  target_count integer NOT NULL CHECK (target_count BETWEEN 1 AND 100),
  result_count integer NOT NULL DEFAULT 0,
  model_provider text NOT NULL,
  model_name text NOT NULL,
  model_mode text NOT NULL CHECK (model_mode IN ('live', 'simulated')),
  requested_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE lead_companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  legal_name text NOT NULL,
  domain text,
  country_code char(2) NOT NULL,
  buyer_type text NOT NULL,
  fit_score numeric(5,2) NOT NULL CHECK (fit_score BETWEEN 0 AND 100),
  intent_score numeric(5,2) NOT NULL CHECK (intent_score BETWEEN 0 AND 100),
  reachability_score numeric(5,2) NOT NULL CHECK (reachability_score BETWEEN 0 AND 100),
  status lead_status NOT NULL DEFAULT 'CANDIDATE',
  dedupe_key text NOT NULL,
  profile_json jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, dedupe_key)
);

CREATE TABLE discovery_job_leads (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  discovery_job_id uuid NOT NULL REFERENCES discovery_jobs(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES lead_companies(id) ON DELETE CASCADE,
  rank integer NOT NULL,
  PRIMARY KEY (discovery_job_id, lead_id)
);

CREATE TABLE lead_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES lead_companies(id) ON DELETE CASCADE,
  evidence_type text NOT NULL,
  claim text NOT NULL,
  source_url text NOT NULL,
  source_title text NOT NULL,
  published_at timestamptz,
  accessed_at timestamptz NOT NULL DEFAULT now(),
  source_tier text NOT NULL CHECK (source_tier IN ('PRIMARY', 'AUTHORITATIVE', 'SECONDARY')),
  confidence numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  UNIQUE (tenant_id, lead_id, source_url, claim)
);

CREATE TABLE lead_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES lead_companies(id) ON DELETE CASCADE,
  full_name text NOT NULL,
  job_title text NOT NULL,
  email text,
  linkedin_url text,
  facebook_url text,
  whatsapp text,
  verification_status text NOT NULL CHECK (verification_status IN ('UNVERIFIED', 'PUBLIC_SOURCE', 'VERIFIED')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_market_company ON market_analysis_versions(tenant_id, company_id, version DESC);
CREATE INDEX idx_market_evidence ON market_evidence(tenant_id, market_analysis_id);
CREATE INDEX idx_discovery_company ON discovery_jobs(tenant_id, company_id, created_at DESC);
CREATE INDEX idx_job_leads ON discovery_job_leads(tenant_id, discovery_job_id, rank);
CREATE INDEX idx_leads_scores ON lead_companies(tenant_id, fit_score DESC, intent_score DESC);
CREATE INDEX idx_lead_evidence ON lead_evidence(tenant_id, lead_id);
CREATE INDEX idx_lead_contacts ON lead_contacts(tenant_id, lead_id);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'market_analysis_versions', 'market_evidence', 'discovery_jobs', 'lead_companies',
    'discovery_job_leads', 'lead_evidence', 'lead_contacts'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name, table_name
    );
  END LOOP;
END $$;
