-- Apply through the host application's migration process; not run by the public simulator.
CREATE TABLE IF NOT EXISTS quotation_versions (
 id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL,
 company_id uuid NOT NULL,
 revision integer NOT NULL CHECK (revision > 0),
 idempotency_key varchar(128) NOT NULL,
 request_hash char(64) NOT NULL,
 snapshot jsonb NOT NULL,
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL,
 UNIQUE(tenant_id,company_id,revision),
 UNIQUE(tenant_id,company_id,idempotency_key)
);
CREATE TABLE IF NOT EXISTS quotation_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 tenant_id uuid NOT NULL,
 company_id uuid NOT NULL,
 quote_id uuid NOT NULL REFERENCES quotation_versions(id),
 actor_id uuid NOT NULL,
 action text NOT NULL,
 occurred_at timestamptz NOT NULL
);
CREATE OR REPLACE FUNCTION quotation_reject_mutation() RETURNS trigger AS $$
BEGIN
 RAISE EXCEPTION 'Quotation versions are immutable; create a new revision';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS quotation_versions_immutable ON quotation_versions;
CREATE TRIGGER quotation_versions_immutable BEFORE UPDATE OR DELETE ON quotation_versions
 FOR EACH ROW EXECUTE FUNCTION quotation_reject_mutation();
ALTER TABLE quotation_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotation_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE quotation_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotation_audit FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS quotation_versions_tenant ON quotation_versions;
CREATE POLICY quotation_versions_tenant ON quotation_versions
 USING (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
DROP POLICY IF EXISTS quotation_audit_tenant ON quotation_audit;
CREATE POLICY quotation_audit_tenant ON quotation_audit
 USING (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);


ALTER TABLE customer_records ALTER COLUMN source_lead_id DROP NOT NULL;
CREATE TABLE IF NOT EXISTS trade_documents (id uuid PRIMARY KEY,tenant_id uuid NOT NULL,company_id uuid NOT NULL,version_id uuid NOT NULL,document_key text NOT NULL,snapshot jsonb NOT NULL,UNIQUE(tenant_id,company_id,document_key));
ALTER TABLE trade_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE trade_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY trade_documents_tenant ON trade_documents USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);

