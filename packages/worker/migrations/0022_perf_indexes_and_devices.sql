-- Add downgrade watermark to member_devices, backfill historical device rows once so
-- POST /api/sync checks device caps via O(1) member_devices lookup instead of scanning usage_buckets,
-- and add composite indexes for solo-rate invalidation, integrity event lookups, and ticket rotation.

ALTER TABLE member_devices ADD COLUMN downgraded_at INTEGER;
ALTER TABLE member_devices ADD COLUMN retired_at INTEGER;

INSERT OR IGNORE INTO member_devices (member_id, device_id, platform, client_kind, client_version, last_seen_at, first_seen_at)
SELECT member_id, device_id, '', '', '', updated_at, updated_at
FROM device_odometers
WHERE device_id != '__removed__'
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'devices_backfilled_v1');

INSERT OR IGNORE INTO member_devices (member_id, device_id, platform, client_kind, client_version, last_seen_at, first_seen_at)
SELECT member_id, device_id, '', '', '', MAX(updated_at), MIN(updated_at)
FROM usage_buckets
WHERE device_id != '__removed__'
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'devices_backfilled_v1')
GROUP BY member_id, device_id;

UPDATE member_devices
SET downgraded_at = (
  SELECT MAX(e.detected_at)
  FROM integrity_events e
  WHERE e.member_id = member_devices.member_id
    AND e.device_id = member_devices.device_id
    AND e.kind = 'version.downgrade'
)
WHERE downgraded_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM integrity_events e
    WHERE e.member_id = member_devices.member_id
      AND e.device_id = member_devices.device_id
      AND e.kind = 'version.downgrade'
  );

INSERT OR REPLACE INTO settings (key, value, updated_at)
VALUES ('devices_backfilled_v1', '1', CAST(strftime('%s', 'now') AS INTEGER) * 1000);

CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_pool_time ON quota_solo_samples (pool, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_member ON quota_solo_samples (member_id, window_start_at);
CREATE INDEX IF NOT EXISTS idx_integrity_events_member_kind_time ON integrity_events (member_id, kind, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_web_tickets_member ON web_tickets (member_id);
