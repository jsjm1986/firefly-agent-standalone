ALTER TABLE market_analysis_versions DROP CONSTRAINT market_analysis_versions_model_mode_check;
ALTER TABLE market_analysis_versions ADD CONSTRAINT market_analysis_versions_model_mode_check
  CHECK (model_mode IN ('live', 'simulated', 'curated-demo', 'archived-public', 'official-statistics', 'public-procurement'));

ALTER TABLE discovery_jobs DROP CONSTRAINT discovery_jobs_model_mode_check;
ALTER TABLE discovery_jobs ADD CONSTRAINT discovery_jobs_model_mode_check
  CHECK (model_mode IN ('live', 'simulated', 'curated-demo', 'archived-public', 'official-statistics', 'public-procurement'));
