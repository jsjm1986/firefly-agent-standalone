CREATE TYPE content_asset_type AS ENUM ('IMAGE','VIDEO','DOCUMENT');
CREATE TYPE content_format AS ENUM ('VIDEO','IMAGE','ARTICLE');
CREATE TYPE content_platform AS ENUM ('LINKEDIN','FACEBOOK','WEBSITE','EXHIBITION');
CREATE TYPE content_project_status AS ENUM ('DRAFT','REVIEWED','EXPORTED','SUPERSEDED');

CREATE TABLE content_assets (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, type content_asset_type NOT NULL,
  original_name text NOT NULL, mime_type text NOT NULL, storage_key text NOT NULL, sha256 text NOT NULL,
  size_bytes bigint NOT NULL CHECK(size_bytes>0), description text NOT NULL DEFAULT '', rights_confirmed boolean NOT NULL,
  public_approved boolean NOT NULL, created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,company_id,sha256)
);
CREATE INDEX idx_content_assets_company ON content_assets(tenant_id,company_id,created_at DESC);

CREATE TABLE content_projects (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, format content_format NOT NULL,
  platform content_platform NOT NULL, audience text NOT NULL, target_language text NOT NULL,
  asset_ids jsonb NOT NULL DEFAULT '[]', status content_project_status NOT NULL DEFAULT 'DRAFT', version integer NOT NULL,
  parent_project_id uuid REFERENCES content_projects(id), chinese_title text NOT NULL, chinese_body text NOT NULL,
  localized_title text NOT NULL, localized_body text NOT NULL, visual_brief text NOT NULL,
  storyboard jsonb NOT NULL DEFAULT '[]', call_to_action text NOT NULL, evidence_claim_ids jsonb NOT NULL DEFAULT '[]',
  warnings jsonb NOT NULL DEFAULT '[]', model_provider text NOT NULL, model_name text NOT NULL,
  model_mode model_mode NOT NULL, reviewed_by uuid REFERENCES users(id), reviewed_at timestamptz,
  exported_by uuid REFERENCES users(id), exported_at timestamptz, created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,company_id,format,platform,version)
);
CREATE INDEX idx_content_projects_company ON content_projects(tenant_id,company_id,created_at DESC);

DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['content_assets','content_projects'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',table_name);
  END LOOP;
END $$;
