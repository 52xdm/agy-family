-- Nullable columns retain the original row timestamp for pre-upgrade snapshots.
ALTER TABLE subscription_quotas ADD COLUMN gemini_5h_observed_at INTEGER;
ALTER TABLE subscription_quotas ADD COLUMN gemini_5h_provider TEXT;
ALTER TABLE subscription_quotas ADD COLUMN gemini_5h_verified INTEGER;
ALTER TABLE subscription_quotas ADD COLUMN gemini_weekly_observed_at INTEGER;
ALTER TABLE subscription_quotas ADD COLUMN gemini_weekly_provider TEXT;
ALTER TABLE subscription_quotas ADD COLUMN gemini_weekly_verified INTEGER;
ALTER TABLE subscription_quotas ADD COLUMN third_party_5h_observed_at INTEGER;
ALTER TABLE subscription_quotas ADD COLUMN third_party_5h_provider TEXT;
ALTER TABLE subscription_quotas ADD COLUMN third_party_5h_verified INTEGER;
ALTER TABLE subscription_quotas ADD COLUMN third_party_weekly_observed_at INTEGER;
ALTER TABLE subscription_quotas ADD COLUMN third_party_weekly_provider TEXT;
ALTER TABLE subscription_quotas ADD COLUMN third_party_weekly_verified INTEGER;
