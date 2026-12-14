-- Track the last full-coverage (`ready`) watermark per subscription quota pool so unverified drops
-- while teammates are offline can be isolated as pending coverage instead of inflating synced members (#30).
ALTER TABLE quota_pool_changes ADD COLUMN covered_pct REAL;
ALTER TABLE quota_pool_changes ADD COLUMN covered_at INTEGER;
ALTER TABLE quota_pool_changes ADD COLUMN covered_usd REAL;
