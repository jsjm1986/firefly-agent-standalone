CREATE TYPE channel_type AS ENUM ('EMAIL', 'LINKEDIN', 'FACEBOOK', 'WHATSAPP', 'WEBSITE');
CREATE TYPE channel_scope AS ENUM ('COMPANY', 'CONTACT');
CREATE TYPE channel_verification_status AS ENUM ('UNVERIFIED', 'OPERATOR_CONFIRMED', 'VERIFIED');
CREATE TYPE outreach_draft_status AS ENUM ('DRAFT', 'REVIEWED', 'COPIED', 'EXECUTED', 'SUPERSEDED');
CREATE TYPE outreach_execution_mode AS ENUM ('MANUAL_COPY');

CREATE TABLE customer_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES customer_contacts(id) ON DELETE SET NULL,
  type channel_type NOT NULL,
  scope channel_scope NOT NULL,
  address text NOT NULL,
  display_name text NOT NULL,
  verification_status channel_verification_status NOT NULL DEFAULT 'UNVERIFIED',
  source_url text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, customer_id, type, address)
);

CREATE TABLE outreach_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES customer_channels(id),
  channel_type channel_type NOT NULL,
  target_language text NOT NULL,
  subject text,
  chinese_text text NOT NULL,
  localized_text text NOT NULL,
  rationale jsonb NOT NULL DEFAULT '[]',
  warnings jsonb NOT NULL DEFAULT '[]',
  evidence_claim_ids uuid[] NOT NULL DEFAULT '{}',
  model_provider text NOT NULL,
  model_name text NOT NULL,
  model_mode model_mode NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  status outreach_draft_status NOT NULL DEFAULT 'DRAFT',
  parent_draft_id uuid REFERENCES outreach_drafts(id),
  execution_mode outreach_execution_mode NOT NULL DEFAULT 'MANUAL_COPY',
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  copied_at timestamptz,
  executed_at timestamptz,
  external_reference text,
  execution_note text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, customer_id, channel_id, version)
);

CREATE INDEX idx_customer_channels ON customer_channels(tenant_id, customer_id, verification_status, type);
CREATE INDEX idx_outreach_customer ON outreach_drafts(tenant_id, customer_id, created_at DESC);
CREATE INDEX idx_outreach_status ON outreach_drafts(tenant_id, status, updated_at DESC);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['customer_channels', 'outreach_drafts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name, table_name
    );
  END LOOP;
END $$;
