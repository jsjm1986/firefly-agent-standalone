ALTER TABLE market_evidence
  ADD COLUMN country_code text,
  ADD COLUMN source_excerpt text,
  ADD COLUMN verified_at timestamptz;
