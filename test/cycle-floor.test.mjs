import assert from 'node:assert/strict';
import test from 'node:test';
import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const hour = 3_600_000;
const start = Date.UTC(2026, 11, 25, 10);
const resetAt = start + 48 * hour;
const email = 'manager@example.test';
const emailHash = hashEmailSha256(email);

async function fixture(t) {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let now = start;
  const app = createApp({ db, adminKey: 'fixture', nowFn: () => now });
  const request = async (path, body, token) => {
    const res = await app(new Request('http://localhost/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : { 'X-Admin-Key': 'fixture' }) },
      body: JSON.stringify(body),
    }));
    const json = await res.json();
    assert.ok(res.ok, JSON.stringify(json));
    return json;
  };
  const { token, member } = await request('admin/members', { name: 'Manager', email, role: 'manager' });
  const sync = (minute, steps, remainingFraction, deviceId = 'desktop', claude = null) => {
    now = start + Math.round(minute * 60_000);
    const resetTime = new Date(now < resetAt ? resetAt : resetAt + 168 * hour).toISOString();
    const buckets = [];
    if (steps) buckets.push({ hourMs: start, source: 'cli', model: 'Gemini 4 Neon', inputTokens: steps * 100_000, steps });
    if (claude?.steps) buckets.push({ hourMs: start, source: 'cli', model: 'Claude Opus 5.5',
      inputTokens: claude.steps * 100_000, steps: claude.steps });
    return request('sync', {
      deviceId, syncedAt: now, usageThroughAt: now, lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 200 + Math.floor(minute * 60), allTimeTokens: 200_000_000 },
      account: { emailHash },
      buckets,
      subscriptionQuota: { emailHash, planTier: 'Google AI Ultra', observedAt: now, buckets: {
        'gemini-weekly': { remainingFraction, resetTime },
        ...(claude && { '3p-weekly': { remainingFraction: claude.remainingFraction, resetTime } }),
        'gemini-5h': { remainingFraction: 0.8, resetTime: new Date(start + 4 * hour).toISOString() },
      } },
    }, token);
  };
  return {
    sync,
    board: () => request('board?period=7d'),
    overview: () => request('admin/overview'),
    detail: () => request('board/member/' + member.id + '?period=7d'),
    db,
    mark: minute => request('admin/quota/cycle-floor', {
      pool: 'gemini-weekly', floorAt: minute == null ? null : start + Math.round(minute * 60_000),
    }),
  };
}

test('#60: a same-hour cumulative update must not bring pre-reset usage back into a weekly pool', async t => {
  const { sync, board, mark, overview, db, detail } = await fixture(t);
  await sync(5, 100, 0.4);
  await sync(15, null, 1);
  await sync(20, 102, 0.98);
  await sync(25, 105, 0.96);
  const result = await board();
  const pool = result.members[0].subscriptionUsage.gemini;
  assert.equal(pool.cycleFloorAt, start + 15 * 60_000);
  assert.equal(pool.memberSteps, 5);
  assert.equal(pool.memberTokens, 500_000);
  assert.equal(result.members[0].steps, 105);
  assert.equal(result.summary.quotaWindows.find(w => w.pool === 'gemini-5h').steps, 105);
  const admin = await overview();
  const current = admin.quotaHistory.periods.current.pools.gemini;
  assert.equal(current.totalSteps, 5);
  assert.equal(current.totalTokens, 500_000);
  assert.equal(admin.auditDiagnostics.pools.find(p => p.key === 'gemini').reportedUsd, current.totalUsd);
  assert.equal(current.cycleStartMs, pool.cycleFloorAt);
  const member = await detail();
  assert.equal(member.quota.subscription.gemini.memberSteps, 5);
  assert.equal(member.quota.subscription.gemini.memberUsd, pool.memberUsd);
  assert.doesNotMatch(JSON.stringify([result, admin, member]), /quota_checkpoints/);
  const raw = await db.get('SELECT quota_checkpoints FROM usage_buckets');
  assert.equal(raw.quota_checkpoints.split('\n').length, 2);
  await sync(26, 105, 0.96);
  assert.equal((await db.get('SELECT quota_checkpoints FROM usage_buckets')).quota_checkpoints, raw.quota_checkpoints);
  await mark(null);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 105);
});

test('#60: manual mid-hour reset uses each device’s last observed counters at the selected time', async t => {
  const { sync, board, mark } = await fixture(t);
  await sync(4, 10, 0.8);
  await sync(6, 20, 0.8, 'notebook');
  await sync(12, 12, 0.78);
  await sync(25, 30, 0.75, 'notebook');
  await sync(30, 15, 0.72);
  await mark(15);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 13);
  await mark(10);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 15);
  await mark(null);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 45);
});

test('#60: independent pool resets survive a weekly rollover and late backfill', async t => {
  const { sync, overview, board } = await fixture(t);
  const both = (minute, gemini, claude, gRemaining, cRemaining) =>
    sync(minute, gemini, gRemaining, 'desktop', { steps: claude, remainingFraction: cRemaining });
  const totals = async period => {
    const { gemini, thirdParty } = (await overview()).quotaHistory.periods[period].pools;
    return [gemini.totalSteps, thirdParty.totalSteps];
  };
  await both(5, 100, 50, 0.4, 0.5);
  await both(15, 0, 0, 1, 0.5);
  await both(20, 102, 57, 0.98, 0.47);
  await both(25, 0, 0, 0.98, 1);
  await both(30, 105, 60, 0.96, 0.96);
  const member = (await board()).members[0];
  assert.equal(member.steps, 165);
  assert.equal(member.subscriptionUsage.gemini.memberSteps, 5);
  assert.equal(member.subscriptionUsage.thirdParty.memberSteps, 3);
  assert.deepEqual(await totals('current'), [5, 3]);
  await both(54 * 60, 0, 0, 1, 1);
  assert.deepEqual(await totals('previous'), [5, 3]);
  await both(54 * 60 + 15, 107, 64, 1, 1);
  assert.deepEqual(await totals('previous'), [7, 7]);
});

test('#60: a reset after 130 of 135 syncs counts exactly five new steps on the board', async t => {
  const { sync, board, mark, overview, detail } = await fixture(t);
  for (let n = 1; n <= 130; n++) await sync(n / 3, n, 0.4);
  await sync(130 / 3 + 0.1, null, 1);
  for (let n = 131; n <= 135; n++) await sync(n / 3, n, 0.98);
  const result = await board();
  const pool = result.members[0].subscriptionUsage.gemini;
  assert.equal(pool.memberSteps, 5);
  assert.equal(pool.memberTokens, 500_000);
  assert.equal(result.members[0].steps, 135);
  assert.equal((await overview()).quotaHistory.periods.current.pools.gemini.totalSteps, 5);
  assert.equal((await detail()).quota.subscription.gemini.memberSteps, 5);
  await mark(130 / 3);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 5);
  await mark(1);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 132);
  await mark(null);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 135);
});
