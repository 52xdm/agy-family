// Privacy-safe hourly bucket aggregator.
// Converts individual numeric step entries into compact, idempotent hourly buckets.
// Output contains ZERO session IDs, ZERO workspace paths, ZERO prompts, ZERO replies.

import { normalizeUsageSource } from './usage-sources.mjs';

import { estimateUsageUsd } from './pricing.mjs';

export const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_LOOKBACK_DAYS = 31;
export const MAX_BUCKET_AGE_MS = 400 * 24 * HOUR_MS;
export const MAX_BUCKETS_PER_SYNC = 1000;

export function toHourBucketMs(ts) {
  return Math.floor(Number(ts) / HOUR_MS) * HOUR_MS;
}

export function aggregateHourlyBuckets(
  entries,
  { sinceMs = null, now = Date.now(), preserveSurface = false } = {},
) {
  // Keep the oldest hour intact until the whole bucket ages out of the window.
  const minTs = toHourBucketMs(sinceMs ?? now - DEFAULT_LOOKBACK_DAYS * 24 * HOUR_MS);
  const maxTs = now + 24 * HOUR_MS;
  const map = new Map();

  for (const e of entries || []) {
    if (!e || typeof e.ts !== 'number' || !Number.isFinite(e.ts)) continue;
    if (e.ts < minTs || e.ts > maxTs) continue;

    const hourMs = toHourBucketMs(e.ts);
    const source = normalizeUsageSource(e.source);
    const surface =
      preserveSurface && source === 'desktop' && (e.surface === 'ide' || e.surface === 'desktopApp')
        ? e.surface
        : '';
    const model = String(e.model || 'Unknown').trim().slice(0, 64) || 'Unknown';
    const key = surface ? `${hourMs}|${source}:${surface}|${model}` : `${hourMs}|${source}|${model}`;

    let bucket = map.get(key);
    if (!bucket) {
      bucket = {
        hourMs,
        source,
        ...(surface ? { surface } : {}),
        model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        thinkingTokens: 0,
        steps: 0,
        estUsd: 0,
      };
      map.set(key, bucket);
    }

    const input = Math.max(0, Math.floor(Number(e.input) || 0));
    const output = Math.max(0, Math.floor(Number(e.output) || 0));
    const cacheRead = Math.max(0, Math.floor(Number(e.cacheRead) || 0));
    const thinking = Math.max(0, Math.floor(Number(e.thinking) || 0));

    bucket.inputTokens += input;
    bucket.outputTokens += output;
    bucket.cacheReadTokens += cacheRead;
    bucket.thinkingTokens += thinking;
    bucket.steps += 1;
  }

  const buckets = [];
  for (const b of map.values()) {
    b.estUsd = estimateUsageUsd({
      model: b.model,
      input: b.inputTokens,
      output: b.outputTokens,
      cacheRead: b.cacheReadTokens,
    });
    buckets.push(b);
  }

  buckets.sort((a, b) => a.hourMs - b.hourMs || a.source.localeCompare(b.source) || a.model.localeCompare(b.model));
  return buckets;
}
