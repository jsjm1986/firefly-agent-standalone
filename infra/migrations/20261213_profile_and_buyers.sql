ALTER TABLE claims
  ADD COLUMN product text,
  ADD COLUMN fact_key text,
  ADD COLUMN evidence_excerpt text,
  ADD COLUMN evidence_ordinal integer,
  ADD COLUMN expires_on date,
  ADD COLUMN inherited_from uuid REFERENCES claims(id) ON DELETE SET NULL;

CREATE INDEX idx_claims_company_versions ON claims (tenant_id, company_id, profile_version_id);

ALTER TABLE discovery_job_leads ADD COLUMN assessment jsonb;
