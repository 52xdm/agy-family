// Buckets are cumulative. The most recent observation at or before a reset
// is the part of that hour which must not be charged to the new cycle.
const HOUR = 3_600_000;

// Append the previous reading only on growth, in the same atomic UPSERT as
// the new totals. Newline-delimited arrays avoid parsing and rebuilding a
// JSON document on each sync. Normal syncs (15s or slower) retain every point.
// For very fast manual bursts, coalesce within a second after the first 8 KiB.
// This bounds the row by time without ever freezing the history mid-hour.
export const checkpointOnIncreaseSql = `CASE
  WHEN usage_buckets.updated_at >= usage_buckets.bucket_hour_ms
   AND usage_buckets.updated_at < usage_buckets.bucket_hour_ms + 3600000
   AND usage_buckets.updated_at < excluded.updated_at
   AND (usage_buckets.updated_at / 1000 < excluded.updated_at / 1000
        OR coalesce(length(CAST(usage_buckets.quota_checkpoints AS BLOB)), 0) < 8192)
  THEN coalesce(usage_buckets.quota_checkpoints || char(10), '') ||
       json_array(usage_buckets.updated_at - usage_buckets.bucket_hour_ms,
                  usage_buckets.input_tokens, usage_buckets.output_tokens, usage_buckets.cache_read_tokens,
                  usage_buckets.thinking_tokens, usage_buckets.steps)
  ELSE usage_buckets.quota_checkpoints END`;

// Only bring boundary hours across D1, including the previous cycle for late syncs.
export const quotaCheckpointColumn = `CASE WHEN quota_checkpoints IS NOT NULL AND bucket_hour_ms IN (
  SELECT cycle_floor_at - cycle_floor_at % 3600000 FROM quota_pool_changes WHERE cycle_floor_at IS NOT NULL
  UNION SELECT cycle_start_ms - cycle_start_ms % 3600000 FROM weekly_pool_snapshots WHERE cycle_start_ms % 3600000 != 0
) THEN quota_checkpoints END AS quota_checkpoints`;

const counters = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'thinking_tokens', 'steps'];

function observationAt(history, offset) {
  // updated_at is monotone, even when two uploads commit out of order.
  const rows = history.split('\n');
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const time = Number(rows[mid].slice(1, rows[mid].indexOf(',')));
    if (time <= offset) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return null;
  try {
    const sample = JSON.parse(rows[lo - 1]);
    return Array.isArray(sample) && sample.length === counters.length + 1 &&
      sample.every(n => Number.isSafeInteger(n) && n >= 0) && sample[0] <= offset ? sample : null;
  } catch {
    return null;
  }
}

export function usageAfterFloor(row, floorAt) {
  if (!floorAt) return row;
  const offset = floorAt - row.bucket_hour_ms;
  if (offset < 0) return row;
  if (offset >= HOUR || (row.updated_at != null && Number(row.updated_at) <= floorAt)) return null;
  // Legacy rows and first uploads after a reset have no earlier observation.
  if (!row.quota_checkpoints) return row;
  const prior = observationAt(row.quota_checkpoints, offset);
  if (!prior) return row;
  // Price only the delta. Historical reports still use the unmodified row.
  const delta = { ...row };
  counters.forEach((key, i) => { delta[key] = Math.max(0, (Number(row[key]) || 0) - prior[i + 1]); });
  return delta;
}
