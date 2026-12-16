// Only overlapping snapshots of the same device, member and binding reach this module.
// An aggregate ACK confirms counters, not which individual turns they contain.
import { bucketKey, estimateUsageUsd, MAX_BUCKET_AGE_MS, toHourBucketMs } from '../../core/src/index.mjs';

const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'thinkingTokens', 'steps'];
const sameTotals = (a, b) => fields.every(f => (a[f] || 0) === (b[f] || 0));

function totalSteps(rows) {
  const totals = [0, 0, 0, 0, 0];
  for (const [count, input, output, cache, thinking] of Object.values(rows)) {
    [input, output, cache, thinking, 1].forEach((v, i) => { totals[i] += count * v; });
  }
  return Object.fromEntries(fields.map((f, i) => [f, totals[i]]));
}

function lowerBound(a, b) {
  const bucket = { ...a };
  for (const field of fields) bucket[field] = Math.max(a[field] || 0, b[field] || 0);
  return bucket;
}

function addStep(grouped, key, entry, digest) {
  if (!grouped.has(key)) grouped.set(key, Object.create(null));
  const rows = grouped.get(key);
  const row = rows[digest] ??= [0, entry.input || 0, entry.output || 0, entry.cacheRead || 0, entry.thinking || 0];
  row[0]++;
}

// Read the scanner's stable metadata digests only for outstanding or previously divergent buckets.
// Require all counters to match the attributed scan: a partially excluded raw scan proves no overlap.
function scanEvidence(scan, keys, hashes) {
  const grouped = new Map();
  if (!keys.size) return grouped;
  scan?.visitCountedSteps?.((entry, _session, _file, digest) => {
    const key = bucketKey({ hourMs: toHourBucketMs(entry.ts), model: entry.model, source: entry.source });
    if (!keys.has(key) || grouped.get(key) === null) return;
    if (!digest) {
      grouped.set(key, null);
      return;
    }
    addStep(grouped, key, entry, digest);
  });
  for (const [key, rows] of grouped) {
    const hash = hashes[key]?.split(':').map(Number);
    if (!rows || !hash) {
      grouped.set(key, null);
      continue;
    }
    const total = totalSteps(rows);
    if (!fields.every((f, i) => total[f] === hash[i])) grouped.set(key, null);
  }
  return grouped;
}

// Old pending snapshots may include both a parent and all its physical copies.
// Keep unrelated missing turns. Without a digest journal, require an exact
// match on every old counter before replacing a queued high-water value.
function reconcileNativeCopies(previous, current, observed, copies) {
  if (!observed || !copies || previous.bucket.forkCopies) return previous;
  if (!previous.rows) {
    // Unchanged hours are omitted from a delta, so derive the counters from
    // the local scan even when no new bucket was going to be uploaded.
    const extra = totalSteps(copies);
    const exact = fields.every(f => previous.bucket[f] === current[f] + extra[f]);
    return exact ? { bucket: current, rows: observed } : previous;
  }
  const rows = { ...previous.rows };
  for (const [digest, [n]] of Object.entries(copies)) {
    const prior = rows[digest];
    const live = observed[digest];
    if (prior && live && prior[0] > live[0] && prior[0] <= live[0] + n) rows[digest] = live;
  }
  return { ...previous, rows };
}

export function pruneReplayRecords(records, now = Date.now()) {
  let changed = false;
  for (const key of Object.keys(records)) {
    if (Number(key.split('|', 1)[0]) < now - MAX_BUCKET_AGE_MS) {
      delete records[key];
      changed = true;
    }
  }
  return changed;
}

// A normal fully accepted sync never creates a digest journal. Save only unconfirmed,
// unexpired buckets after a 426, interrupted request, or partial ACK.
export function captureUnconfirmed(records, pending, scan, hashes, canReplay) {
  const keys = new Set([...pending.keys()].filter(key => !records[key] &&
    Number(key.split('|', 1)[0]) >= Date.now() - MAX_BUCKET_AGE_MS));
  const proof = scanEvidence(canReplay ? scan : null, keys, hashes);
  for (const key of keys) {
    const bucket = pending.get(key);
    const rows = proof.get(key);
    records[key] = { bucket, rows: rows && sameTotals(bucket, totalSteps(rows)) ? rows : null };
  }
  return keys.size > 0;
}

export function reconcileReplayTotals(fresh, pending, records, scan, hashes, canReplay) {
  if (!canReplay) return false;
  const local = new Map(fresh.map(b => [bucketKey(b), b]));
  const cutoff = Date.now() - MAX_BUCKET_AGE_MS;
  const keys = new Set([...pending.keys(), ...Object.keys(records)].filter(k => Number(k.split('|', 1)[0]) >= cutoff));
  const proof = scanEvidence(canReplay ? scan : null, keys, hashes);
  const copies = new Map();
  if (proof.size && scan?.complete) {
    for (const entry of scan.nativeCopies || []) {
      const key = bucketKey({ hourMs: toHourBucketMs(entry.ts), model: entry.model, source: entry.source });
      if (!proof.get(key)) continue;
      addStep(copies, key, entry, entry.digest);
    }
  }
  let changed = false;
  for (const key of keys) {
    const queued = pending.get(key);
    let previous = records[key];
    if (!canReplay) continue;
    // Older preview builds only stored a high-water mark. Retain it without guessing step identities.
    if (previous && !previous.bucket) {
      const [hour, source, ...model] = key.split('|');
      const bucket = { hourMs: Number(hour), source, model: model.join('|') };
      fields.forEach((f, i) => { bucket[f] = previous.floor?.[i] || 0; });
      previous = records[key] = { bucket, rows: null, retain: true };
      changed = true;
    }
    if (!previous && queued) previous = { bucket: queued, rows: null };
    if (!previous) continue;

    let current = local.get(key);
    if (!current && hashes[key]) {
      const values = hashes[key].split(':').map(Number);
      current = { ...previous.bucket };
      fields.forEach((f, i) => { current[f] = values[i]; });
    }
    if (!current) {
      if (queued && !previous.retain) { records[key] = { ...previous, retain: true }; changed = true; }
      continue;
    }

    const observed = proof.get(key);
    const matchesQueue = !queued || sameTotals(queued, previous.bucket);
    if (matchesQueue) previous = reconcileNativeCopies(previous, current, observed, copies.get(key));
    let rows = null;
    let bucket;
    if (previous.rows && observed && matchesQueue) {
      // Union by digest and multiplicity. Removing, restoring or renaming a file never adds its steps twice.
      rows = { ...previous.rows };
      for (const [id, row] of Object.entries(observed)) {
        if (!rows[id] || rows[id][0] < row[0]) rows[id] = row;
      }
      bucket = { ...current, ...totalSteps(rows) };
    } else {
      bucket = lowerBound(previous.bucket, current);
      if (queued) bucket = lowerBound(bucket, queued);
    }
    bucket.estUsd = estimateUsageUsd({ model: bucket.model, input: bucket.inputTokens,
      output: bucket.outputTokens, cacheRead: bucket.cacheReadTokens });
    const retain = Boolean(previous.retain || !rows || !sameTotals(bucket, current));
    if (queued || local.has(key) || !sameTotals(bucket, previous.bucket)) {
      pending.set(key, bucket);
      records[key] = { bucket, rows, retain };
      changed = true;
    }
    local.delete(key);
  }
  // Non-replayed buckets keep the existing account filter and cumulative ACK rules.
  for (const [key, b] of local) pending.set(key, pending.has(key) ? lowerBound(pending.get(key), b) : b);
  return changed;
}
