// Each percentage belongs to its own provider reset window. Keep its last change
// so another device can catch up without chasing identical quota observations.
const HOUR = 3_600_000;
const RESET_TOLERANCE = 10 * 60_000;
const windows = [
  ['gemini-weekly', 'gemini', 'weekly', 168], ['3p-weekly', 'thirdParty', 'weekly', 168],
  ['gemini-5h', 'gemini', 'fiveHour', 5], ['3p-5h', 'thirdParty', 'fiveHour', 5],
];
const sameReset = (a, b) => (!a && !b) || (a && b && Math.abs(a - b) <= RESET_TOLERANCE);

export function acceptedCoverage(body, { accountStatus, count, blocked, now }) {
  const at = body.usageThroughAt;
  if (!Number.isSafeInteger(at) || at <= 0 || at !== body.syncedAt || at > now + 300_000 ||
      !Array.isArray(body.buckets) || count !== body.buckets.length || blocked ||
      !Number.isFinite(body.lookbackDays) || body.lookbackDays < 7 || !['verified', 'unbound', 'mismatch'].includes(accountStatus)) return null;
  if (accountStatus !== 'mismatch' &&
      !['dbFiles', 'allTimeSteps', 'allTimeTokens'].every((k) => Number.isSafeInteger(body.odometer?.[k]) && body.odometer[k] >= 0)) return null;
  return Math.min(at, now);
}

export async function recordPoolChanges(db, before, after) {
  if (!after?.configured) return;
  const saved = await db.all('SELECT * FROM quota_pool_changes');
  const updates = [];
  for (const [pool, family, period, hours] of windows) {
    const prev = before?.[family];
    const next = after[family];
    const pct = next?.[period + 'Pct'];
    if (pct == null) continue;
    const reset = next[period + 'ResetAt'] || null;
    const prevPct = prev?.[period + 'Pct'];
    const prevReset = prev?.[period + 'ResetAt'];
    const at = after.windowObservedAt?.[pool] || after.observedAt;
    const prevAt = before?.windowObservedAt?.[pool] || before?.observedAt;
    // A reset may synthesize 100% between observations. Only compare measured values.
    const prior = saved.find((row) => row.pool === pool);
    const measuredBefore = !prior || (prior.remaining_pct === prevPct && sameReset(prior.reset_at, prevReset));
    const comparable = measuredBefore && prevPct != null && prevPct > pct && prevAt < at && after.source !== 'manual' && before?.source !== 'manual' &&
      ((prevReset && reset && sameReset(prevReset, reset)) || (prevPct === 100 && !prevReset && reset) ||
       (!prevReset && !reset && at - prevAt < hours * HOUR));
    updates.push({
      sql: `INSERT INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, previous_pct, previous_at)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(pool) DO UPDATE SET remaining_pct=excluded.remaining_pct,
            reset_at=excluded.reset_at, observed_at=excluded.observed_at, previous_pct=excluded.previous_pct, previous_at=excluded.previous_at
            WHERE excluded.observed_at >= quota_pool_changes.observed_at AND (excluded.remaining_pct != quota_pool_changes.remaining_pct
              OR abs(coalesce(excluded.reset_at, 0) - coalesce(quota_pool_changes.reset_at, 0)) > ?)`,
      params: [pool, pct, reset, at, comparable ? prevPct : null, comparable ? prevAt : null, RESET_TOLERANCE],
    });
  }
  if (updates.length && db.batch) await db.batch(updates);
  else for (const { sql, params } of updates) await db.run(sql, params);
}

export const deviceCoverageSql = `SELECT d.*, c.through_at FROM member_devices d LEFT JOIN device_sync_coverage c
  ON c.member_id=d.member_id AND c.device_id=d.device_id ORDER BY d.last_seen_at DESC`;

export function assessQuotaWindows({ quota, changes, devices, members, buckets, classify, costOf, now, quotasMap = null, quotasByPool = null }) {
  const byMember = new Map(members.map((m) => [m.id, new Map()]));
  const memberNameById = new Map(members.map((m) => [m.id, String(m.name || m.id).trim() || m.id]));
  for (const d of devices) {
    const known = byMember.get(d.member_id);
    if (!known || !d.device_id) continue;
    const throughAt = Number(d.through_at) || 0;
    const rawSeen = d.last_seen_at ?? d.lastSeenAt;
    const lastSeenAt = rawSeen != null && Number.isFinite(Number(rawSeen)) && Number(rawSeen) > 0 ? Number(rawSeen) : null;
    known.set(d.device_id, { throughAt, lastSeenAt });
  }
  const out = {};
  if (!quota?.configured) return out;
  for (const [pool, family, period, hours] of windows) {
    const fam = quota[family];
    const pct = fam?.[period + 'Pct'];
    if (pct == null) continue;
    const resetAt = fam[period + 'ResetAt'] || null;
    const change = changes.find((r) => r.pool === pool && r.remaining_pct === pct && sameReset(r.reset_at, resetAt));
    const observedAt = change?.observed_at || quota.windowObservedAt?.[pool] || quota.observedAt;
    const previousPct = change?.previous_pct ?? null;
    const prevAt = Number(change?.previous_at) || 0;
    const cycleStartMs = Math.floor(((resetAt || observedAt) - hours * HOUR) / HOUR) * HOUR;
    const evidenceStart = prevAt > 0 ? Math.floor(prevAt / HOUR) * HOUR : cycleStartMs;
    // Shares are per pool family (`gemini` / `thirdParty`), so a member disabled in one pool still counts in the other.
    const poolQuotas = quotasByPool?.[family] || quotasMap;
    const usage = new Map();
    const cycleDevicesByMember = new Map();
    let usd = 0, tokens = 0, steps = 0, matchingActivity = false;
    for (const b of buckets) {
      if (!byMember.has(b.member_id) || b.bucket_hour_ms < cycleStartMs || b.bucket_hour_ms > Math.min(observedAt, now)) continue;
      if (b.device_id) {
        let devSet = cycleDevicesByMember.get(b.member_id);
        if (!devSet) {
          devSet = new Set();
          cycleDevicesByMember.set(b.member_id, devSet);
        }
        devSet.add(b.device_id);
      }
      if (classify(b.model) !== family) continue;
      const t = (b.input_tokens || 0) + (b.output_tokens || 0) + (b.cache_read_tokens || 0);
      const s = b.steps || 0;
      const rawUsd = typeof costOf === 'function' ? Number(costOf(b)) : 0;
      const u = Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0;
      if (!u && !t && !s) continue;
      const member = usage.get(b.member_id) || { usd: 0, tokens: 0, steps: 0 };
      member.usd += u; member.tokens += t; member.steps += s;
      usage.set(b.member_id, member);
      usd += u; tokens += t; steps += s;
      // Buckets finalized in the same hour as `previous_at` (with `updated_at <= previous_at`) predated the drop;
      // only strictly later hours or buckets updated after `previous_at` count as matching activity (#29).
      const hasFreshUpdate =
        !prevAt ||
        b.bucket_hour_ms > evidenceStart ||
        (b.bucket_hour_ms === evidenceStart &&
          (b.updated_at == null || !Number.isFinite(Number(b.updated_at)) || Number(b.updated_at) > prevAt));
      if (hasFreshUpdate) matchingActivity = true;
    }
    let coveredMembers = 0;
    let expectedMembers = 0;
    const uncoveredMemberIds = [];
    const uncoveredMembers = [];
    for (const [memberId, knownDevices] of byMember.entries()) {
      const cycleUsedIds = cycleDevicesByMember.get(memberId) || new Set();
      // Members explicitly assigned 0% in this pool (e.g. web-only Google Family members or admins with 0% share)
      // with zero usage in THIS pool during the current cycle should not stall family pool reconciliation — even if
      // they previously registered a device or actively use the OTHER pool. If they do consume this pool,
      // `usage.has(memberId)` immediately brings them back into coverage and triggers over-quota alerts.
      const isZeroQuota = poolQuotas?.get(memberId)?.quotaPct === 0;
      if (isZeroQuota && !usage.has(memberId)) continue;
      expectedMembers++;
      const relevant = [];
      for (const [devId, meta] of knownDevices.entries()) {
        // Ignore retired devices that had no sync or usage in the current cycle.
        const isActiveInCycle = meta.lastSeenAt === null || meta.lastSeenAt >= cycleStartMs || meta.throughAt >= cycleStartMs || cycleUsedIds.has(devId);
        if (isActiveInCycle) relevant.push(meta.throughAt);
      }
      // A database predating device telemetry can still contain hourly rows from an unconfirmed device.
      for (const devId of cycleUsedIds) {
        if (!knownDevices.has(devId)) relevant.push(0);
      }
      if (relevant.length > 0 && relevant.every((at) => at >= observedAt)) {
        coveredMembers++;
      } else {
        uncoveredMemberIds.push(memberId);
        uncoveredMembers.push(memberNameById.get(memberId) || memberId);
      }
    }
    const coverageDenom = expectedMembers > 0 ? expectedMembers : members.length;
    const reason = pct >= 100 ? null : coveredMembers < coverageDenom ? 'coverage' : !matchingActivity ? 'no-matching-usage' : null;
    out[pool] = { info: { pool, remainingPct: pct, previousPct, previousAt: prevAt || null, dropPct: previousPct == null ? null : Math.round((previousPct - pct) * 10) / 10,
      observedAt, resetAt, cycleStartMs, evidenceStart, coveredMembers, memberCount: coverageDenom,
      uncoveredMemberIds: reason === 'coverage' ? uncoveredMemberIds : [],
      uncoveredMembers: reason === 'coverage' ? uncoveredMembers : [],
      usd: Math.round(usd * 10_000) / 10_000, tokens, steps,
      status: reason ? 'pending' : 'ready', reason }, totals: { usd, tokens, steps }, usage };
  }
  return out;
}
