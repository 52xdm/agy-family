import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { ensureSchema } from '../packages/server-core/src/schema.mjs';
import { invalidateWeeklyBaselines, recordCoveredWatermarks, recordPoolChanges } from '../packages/server-core/src/usage-coverage.mjs';
import { computeSubscriptionQuotaAllocation } from '../packages/server-core/src/stats/quota-reconcile.mjs';

const hour = 3_600_000;
const week = 168 * hour;
const reset = Date.UTC(2026, 11, 14, 0, 45);
const members = ['A', 'B', 'C'].map(id => ({ id, name: id }));
const quota = (observedAt, end, pct) => ({
  configured: true, observedAt, planTier: 'Google AI Ultra', source: 'agy-family-statusline',
  gemini: { weeklyPct: pct, weeklyResetAt: end }, thirdParty: { weeklyPct: pct, weeklyResetAt: end },
});
const previous = quota(reset - hour, reset, 20);
const current = quota(reset + 8 * hour, reset + week, 84);
const rows = db => db.all('SELECT * FROM quota_pool_changes ORDER BY pool DESC');

function allocate(q, changes, amounts, options = {}) {
  const now = q.observedAt;
  const devices = members.map(({ id }, i) => ({
    member_id: id, device_id: id, last_seen_at: now, through_at: amounts[i] == null ? now - hour : now,
  }));
  const buckets = amounts.flatMap((usd, i) => ['Gemini 4 Carbon', 'Claude Opus 5.5'].map((model, j) => ({
    member_id: members[i].id, device_id: members[i].id, model, steps: 10,
    bucket_hour_ms: Math.floor(now / hour) * hour, input_tokens: usd * 250_000 / (j + 1),
  })));
  return computeSubscriptionQuotaAllocation({ masterSubscriptionQuota: q, devices, changes, buckets, membersRaw: members, now, ...options });
}

async function save(db, q, changes, amounts) {
  const { quotaWindows } = allocate(q, changes, amounts);
  await recordCoveredWatermarks(db, { members, masterSubscriptionQuota: q, summary: { quotaWindows } }, { changes });
}

test('#35: only a trusted adjacent weekly sample can explain missing coverage', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.raw.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  await recordPoolChanges(db, previous, current);
  const changes = await rows(db);
  const partial = allocate(current, changes, [36, 18]);
  const a = partial.byMemberId.get('A');
  assert.equal(a.gemini.memberPoolPct, 5);
  for (const pool of Object.values(partial.pools)) {
    assert.equal(pool.coveredPct, null);
    assert.equal(pool.pendingCoveragePct, 8.5);
    assert.equal(pool.attributedConsumedPct + pool.pendingCoveragePct + pool.unattributedPct, 16);
    assert.ok(!('baseline_json' in pool));
  }
  assert.notEqual(changes[0].baseline_json, changes[1].baseline_json);
  const pending = (q, row, amounts = [36, 18], options) =>
    allocate(q, [row], amounts, options).pools.gemini.pendingCoveragePct;
  const [row] = changes;
  assert.equal(pending(current, {}, [1]), 0);
  assert.equal(pending(current, { ...row, baseline_json: '{' }), 0);
  assert.equal(pending({ ...current, planTier: 'Google AI Pro' }, row), 0);
  assert.equal(pending(current, row, [36, 18], { membersRaw: members.slice(0, 2).concat({ id: 'D' }) }), 0);
  for (const [delay, expected] of [[-600000, 8.5], [-600001, 0], [2 * hour, 8.5], [week - 180000, 0]]) {
    const end = reset + week + delay;
    assert.equal(pending(quota(end - week + 8 * hour, end, 84), { ...row, reset_at: end, observed_at: end - week + 8 * hour }), expected);
  }
  const watermark = { ...row, covered_at: reset + hour, covered_pct: 96, covered_usd: 24 };
  assert.equal(pending(current, watermark), 7.8);
  assert.equal(pending(current, { ...watermark, covered_pct: 95, covered_usd: 30 }), 4.3);
  assert.equal(pending(current, row, [120]), 0);
  assert.equal(pending(current, row, [0]), 0);
  assert.equal(pending(current, row, []), 16);
  const overlap = allocate(current, changes, [36, 18], { dropSnapshots: [{
    id: `unattr:gemini:${reset + hour}:${reset + 2 * hour}`, pool: 'gemini', mode: 'unattributed',
    drop_pct: 4, remaining_pct: 84, detected_at: reset + 2 * hour,
  }] }).pools.gemini;
  assert.deepEqual([overlap.unattributedPct, overlap.pendingCoveragePct, overlap.attributedConsumedPct], [4, 4.5, 7.5]);
  const late = allocate(current, changes, [36, 18, 138]);
  assert.equal(late.byMemberId.get('A').gemini.memberPoolPct, 3);
  for (const pool of Object.values(late.pools)) assert.equal(pool.pendingCoveragePct, 0);
  await save(db, current, changes, [36, 18, 138]);
  const stable = await rows(db);
  await save(db, previous, changes, [320, 320, 320]);
  await save(db, current, stable, [36, 18, 138]);
  assert.deepEqual(await rows(db), stable);
});

test('#35: a resetless full watermark only carries costs in the included hours', () => {
  const row = { pool: 'gemini-weekly', reset_at: reset + week, observed_at: current.observedAt,
    remaining_pct: 84, covered_pct: 100, covered_usd: 54 };
  const start = Math.floor(reset / hour) * hour;
  const pending = covered_at => allocate(current, [{ ...row, covered_at }], [36, 18]).pools.gemini.pendingCoveragePct;
  assert.equal(pending(start - 1), 0);
  assert.equal(pending(start), 16);
});

test('#35: old schemas still advance and clear watermarks without backfilling a rate', async t => {
  for (const version of [11, 18]) {
    const db = createSqliteAdapter();
    t.after(() => db.raw.close());
    const apply = file => db.raw.exec(readFileSync(new URL('../packages/worker/migrations/' + file, import.meta.url), 'utf8'));
    apply('0011_usage_coverage.sql');
    if (version === 18) apply('0018_pool_covered_watermark.sql');
    await recordPoolChanges(db, null, previous);
    await save(db, previous, await rows(db), [320, 320, 320]);
    if (version === 18) assert.equal((await rows(db))[0].covered_usd, 960);
    await recordPoolChanges(db, previous, current);
    if (version === 18) assert.equal((await rows(db))[0].covered_usd, null);
    await ensureSchema(db);
    await ensureSchema(db);
    assert.equal((await rows(db))[0].baseline_json, null);
  }
});

test('#35: version rejection leaves the estimate provisional until a successful backfill', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  let now = previous.observedAt;
  const base = 'https://weekly.example.test';
  const app = createApp({ db, adminKey: 'fixture', publicBaseUrl: base, nowFn: () => now,
    fetchFn: async () => { throw new Error('Unexpected network request'); } });
  async function request(path, method = 'GET', body, token, status = 200) {
    const res = await app(new Request(base + '/api/' + path, {
      method, body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : { 'X-Admin-Key': 'fixture' }) },
    }));
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data.error));
    return data;
  }
  await request('admin/settings', 'PATCH', { minClientVersion: '0.7.12', overQuotaAction: 'auto-lock' });
  const people = [];
  for (const name of ['Alice', 'Bob', 'Carol']) {
    people.push(await request('admin/members', 'POST', { name, role: name === 'Bob' ? 'manager' : 'member', quotaPct: people.length ? 46 : 8 }, null, 201));
  }
  const [a, b, c] = people;
  const sync = (person, usd, q, blocked = false) => request('sync', 'POST', {
    deviceId: 'fixture-device', client: { version: blocked ? '0.7.10' : '0.7.16' },
    syncedAt: now, usageThroughAt: now, lookbackDays: 14,
    odometer: { dbFiles: 1, allTimeSteps: 100, allTimeTokens: 200_000_000 },
    buckets: [{ source: 'cli', hourMs: Math.floor(now / hour) * hour, model: 'Gemini 4 Carbon', inputTokens: usd * 250_000, steps: 10 }],
    subscriptionQuota: q && { planTier: q.planTier, observedAt: now, geminiWeeklyPct: q.gemini.weeklyPct, geminiWeeklyResetAt: q.gemini.weeklyResetAt },
  }, person.token, blocked ? 426 : 200);

  await sync(a, 320);
  await sync(c, 320);
  await sync(b, 320, previous);
  assert.equal(JSON.parse((await rows(db))[0].baseline_json).usdPerPct, 12);
  // A stale plan replay used to inflate Alice's next allocation to 10.7 and lock her at 8%.
  await recordPoolChanges(db, null, { ...previous, observedAt: now - 1, planTier: 'Google AI Pro' });
  now = current.observedAt;
  await sync(a, 36);
  await sync(b, 18, current);
  await sync(c, 138, null, true);
  const board = await request('board');
  const alice = board.members.find(m => m.id === a.member.id);
  assert.equal(alice.subscriptionUsage.gemini.memberPoolPct, 5);
  assert.equal(alice.lock.locked, false);
  const detail = await request('board/member/' + a.member.id);
  assert.deepEqual(detail.quota.subscription.gemini, alice.subscriptionUsage.gemini);
  assert.doesNotMatch(JSON.stringify([board, detail]), /baseline_json|usdPerPct/);
  await request('admin/members/' + a.member.id, 'PATCH', { quotaPct: 4 });
  const lock = async () => (await request('board')).members.find(m => m.id === a.member.id).lock;
  assert.equal((await lock()).locked, true);
  await request('admin/settings', 'PATCH', { autoLockRequireFullSync: true });
  assert.equal((await lock()).deferred, true);
  await sync(c, 138);
  const final = (await request('board/member/' + a.member.id)).quota.subscription.gemini;
  assert.equal(final.pendingCoveragePct, 0);
  assert.equal(final.memberPoolPct, 3);

  // A pricing or membership change followed by a reversal must not resurrect a prior estimate.
  for (const [path, edit, reverse] of [
    ['admin/settings', { customPricing: { 'gemini-4-carbon': { input: 8, output: 20 } } }, { customPricing: null }],
    ['admin/members/' + c.member.id, { active: false }, { active: true }],
  ]) {
    now += 1000;
    const newer = quota(now, reset + week, path === 'admin/settings' ? 83 : 82);
    await recordPoolChanges(db, current, newer);
    const saved = await rows(db);
    await request(path, 'PATCH', edit);
    await request(path, 'PATCH', reverse);
    const invalidated = await rows(db);
    assert.equal(JSON.parse(invalidated[0].baseline_json).invalidatedAt, now);
    await save(db, newer, saved, [36, 18, 138]);
    const [covered] = await rows(db);
    assert.equal(covered.baseline_json, invalidated[0].baseline_json);
    assert.equal(covered.covered_at, now);
    assert.equal(covered.covered_pct, newer.gemini.weeklyPct);
    assert.equal(covered.covered_usd, 192);
    await save(db, newer, invalidated, [36, 18, 138]);
    assert.equal((await rows(db))[0].baseline_json, invalidated[0].baseline_json);
  }
});

test('#35: preserve the last trusted rate across idle and small drops, never across a plan switch', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  const trusted = (await rows(db))[0].baseline_json;
  const idle = quota(reset + hour, null, 100);
  const small = quota(reset + 4 * hour, reset + week + 3 * hour, 96);
  const manual = { ...small, observedAt: reset + 5 * hour, source: 'manual',
    gemini: { ...small.gemini, weeklyPct: 90 } };
  for (const [before, after] of [[previous, idle], [idle, small], [small, manual]]) {
    await recordPoolChanges(db, before, after);
    await save(db, after, await rows(db), [8, 8, 8]);
    assert.equal((await rows(db))[0].baseline_json, trusted);
  }
  const pro = { ...manual, planTier: 'Google AI Pro', observedAt: reset + 6 * hour };
  await recordPoolChanges(db, manual, pro);
  await recordPoolChanges(db, pro, { ...manual, observedAt: reset + 7 * hour });
  for (const row of await rows(db)) assert.ok(JSON.parse(row.baseline_json).invalidatedAt);
});

test('#35: a delayed tier change cannot erase newer samples or invalidate a different window', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  const trusted = await rows(db);
  const at = previous.observedAt;
  const pro = { ...previous, planTier: 'Google AI Pro' };
  for (const observedAt of [at - 1, at]) {
    await recordPoolChanges(db, null, { ...pro, observedAt });
    assert.deepEqual(await rows(db), trusted);
  }

  // Only the Gemini window has a new observation. The other pool must keep its own clock.
  const partial = { ...pro, observedAt: at + 10, windowObservedAt: { '3p-weekly': at - 1 } };
  await recordPoolChanges(db, previous, partial);
  const [gemini, thirdParty] = await rows(db);
  assert.equal(JSON.parse(gemini.baseline_json).invalidatedAt, at + 10);
  assert.deepEqual(thirdParty, trusted[1]);
  await recordPoolChanges(db, previous, { ...partial, observedAt: at + 5 });
  assert.deepEqual(await rows(db), [gemini, thirdParty]);
});

test('#35: a queued rebound loses to newer coverage, while a fresh rebound invalidates only its pool', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  const initial = quota(previous.observedAt - 2000, reset, 30);
  await recordPoolChanges(db, null, initial);
  await save(db, initial, await rows(db), [280, 280, 280]);
  const rise = { ...initial, observedAt: initial.observedAt + 1000, gemini: { ...initial.gemini, weeklyPct: 40 } };
  let delayed;
  await recordPoolChanges({ all: db.all, batch: statements => { delayed = () => db.batch(statements); } }, initial, rise);
  await recordPoolChanges(db, initial, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  const trusted = await rows(db);
  await delayed();
  assert.deepEqual(await rows(db), trusted);
  const rebound = { ...previous, gemini: rise.gemini };
  await recordPoolChanges(db, previous, rebound);
  assert.deepEqual(await rows(db), trusted);
  await recordPoolChanges(db, previous, { ...rebound, observedAt: previous.observedAt + 1 });
  const [gemini, thirdParty] = await rows(db);
  assert.equal(gemini.remaining_pct, 40);
  assert.equal(JSON.parse(gemini.baseline_json).invalidatedAt, previous.observedAt + 1);
  assert.deepEqual(thirdParty, trusted[1]);
  await recordPoolChanges(db, rebound, current);
  const member = allocate(current, await rows(db), [36, 18]).byMemberId.get('A');
  assert.equal(member.gemini.memberPoolPct, 10.7);
  assert.equal(member.thirdParty.memberPoolPct, 5);
});

test('#35: invalidation rechecks the covered time and the original sample at write time', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  const at = previous.observedAt + 100;
  const pro = { ...previous, planTier: 'Google AI Pro', observedAt: at };
  let delayed;
  await recordPoolChanges({ all: db.all, batch: statements => { delayed = () => db.batch(statements); } }, previous, pro);
  // One peer advances coverage without changing the price, the other receives an admin reset.
  await db.run("UPDATE quota_pool_changes SET covered_at = ? WHERE pool = 'gemini-weekly'", [at]);
  await db.run("UPDATE quota_pool_changes SET baseline_json = ? WHERE pool = '3p-weekly'", [JSON.stringify({ invalidatedAt: at + 1 })]);
  const newer = await rows(db);
  await delayed();
  assert.deepEqual(await rows(db), newer);
});

for (const event of ['later drop', 'admin invalidation']) {
  test(`#35: ${event} blocks stale rate learning but preserves the #30 coverage checkpoint`, async t => {
    const db = createSqliteAdapter();
    t.after(() => db.close());
    await ensureSchema(db);
    const t1 = quota(reset - 2 * hour, reset, 80);
    const t2 = quota(reset - hour, reset, 70);
    await recordPoolChanges(db, null, t1);
    const snapshot = await rows(db);
    if (event === 'later drop') {
      await recordPoolChanges(db, t1, t2);
    } else {
      const statements = [];
      await invalidateWeeklyBaselines(db, statements, t2.observedAt);
      await db.batch(statements);
      // An older observation must not roll back the admin's invalidation time.
      await recordPoolChanges(db, t1, { ...t1, observedAt: t1.observedAt + 1000, planTier: 'Google AI Pro' });
    }
    await save(db, t1, snapshot, [80, 80, 80]);
    const [row] = await rows(db);
    assert.deepEqual([row.covered_pct, row.covered_at, row.covered_usd], [80, t1.observedAt, 240]);
    if (event === 'later drop') {
      assert.equal(row.baseline_json, null);
      assert.equal(allocate(t2, await rows(db), [120, 120]).pools.gemini.pendingCoveragePct, 10);
      await save(db, t2, await rows(db), [120, 120, 120]);
      const newer = await rows(db);
      assert.equal(newer[0].covered_pct, 70);
      assert.equal(JSON.parse(newer[0].baseline_json).usdPerPct, 12);
      await save(db, t1, snapshot, [80, 80, 80]);
      assert.deepEqual(await rows(db), newer);
    } else {
      assert.deepEqual(JSON.parse(row.baseline_json), { invalidatedAt: t2.observedAt });
    }
  });
}
