-- Keep one trusted weekly rate per pool. Old watermarks lack its plan and membership context.
ALTER TABLE quota_pool_changes ADD COLUMN baseline_json TEXT;
