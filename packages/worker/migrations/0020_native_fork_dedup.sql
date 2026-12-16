-- Existing rows are eligible only when a complete client scan accounts for a fork.
-- The bucket flag also protects already corrected rows if an upload is interrupted.
ALTER TABLE usage_buckets ADD COLUMN native_forks_fixed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE device_odometers ADD COLUMN native_forks_fixed INTEGER NOT NULL DEFAULT 0;
