CREATE TABLE IF NOT EXISTS workspace_business_records (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL REFERENCES companies(id),
    kind text NOT NULL CHECK (kind IN ('INTEGRATION','TARGET_MARKET','BUYER_REVIEW')),
    record_key text NOT NULL,
    record_data jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid NOT NULL,
    UNIQUE (tenant_id,company_id,kind,record_key)
);
ALTER TABLE workspace_business_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_business_records FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname=current_schema() AND tablename='workspace_business_records' AND policyname='workspace_business_tenant') THEN
        CREATE POLICY workspace_business_tenant ON workspace_business_records
        USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
        WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
    END IF;
END $$;

