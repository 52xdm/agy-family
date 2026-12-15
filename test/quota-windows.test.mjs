import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { hashEmailSha256 } from '../packages/core/src/account.mjs';

const start = Date.UTC(2026, 11, 15, 12);
const hour = 3600_000;
const email = 'manager@example.invalid';
const emailHash = hashEmailSha256(email);
function fixture(t) {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = start;
  const app = createApp({ db, adminKey: 'fixture', nowFn: () => clock, publicBaseUrl: 'https://board.example' });
  const request = async (
    path,
    body,
    { headers = { 'X-Admin-Key': 'fixture' }, method = body ? 'POST' : 'GET', status = 200 } = {},
  ) => {
    const response = await app(
      new Request('https://board.example' + path, {
        method,
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    const out = await response.json();
    assert.equal(response.status, status, JSON.stringify(out.error));
    return out;
  };
  return {
    request,
    setTime: (time) => {
      clock = time;
    },
    master: (buckets, source = 'agy-usage') =>
      request('/api/admin/master-quota', { buckets, observedAt: clock, emailHash, source }),
    board: () => request('/api/board?period=today', undefined, { headers: {} }),
  };
}

test('each quota window keeps its own age and origin on partial, delayed and replayed uploads', async (t) => {
  const { master, setTime, board } = fixture(t);
  await master({ 'gemini-weekly': { remainingFraction: 0.8 }, '3p-weekly': { remainingFraction: 0.4 } });
  setTime(start + 3 * hour);
  await master({ 'gemini-weekly': { remainingFraction: 0.55 } }, 'agy-family-statusline');
  const snapshot = (await board()).masterSubscriptionQuota;
  assert.equal(snapshot.windowObservedAt['3p-weekly'], start);
  assert.equal(snapshot.windowObservedAt['gemini-weekly'], start + 3 * hour);
  assert.equal(snapshot.windowSource['gemini-weekly'], 'agy-family-statusline');
  assert.equal(snapshot.windowSource['3p-weekly'], 'agy-usage');
  assert.equal(snapshot.windowStale['3p-weekly'], true);
  assert.equal(snapshot.windowStale['gemini-weekly'], false);

  // The newest Gemini sample must not prevent an out-of-order Claude update.
  await master({ '3p-weekly': { remainingFraction: 0.3, observedAt: start + 2 * hour } });
  setTime(start + 4 * hour);
  await master({ '3p-weekly': { remainingFraction: 0.9, observedAt: start }, 'gemini-5h': { remainingFraction: 0 } });
  const after = (await board()).masterSubscriptionQuota;
  assert.equal(after.windowObservedAt['3p-weekly'], start + 2 * hour);
  assert.equal(after.thirdParty.weeklyPct, 30);
  assert.equal(after.gemini.fiveHourPct, 0);
  assert.equal(after.observedAt, start + 4 * hour);
});

test('stale or unverified weekly data cannot lock a member, while a current confirmed pool still locks', async (t) => {
  const { master, board, request, setTime } = fixture(t);
  await request('/api/admin/settings', { overQuotaAction: 'auto-lock' }, { method: 'PATCH' });
  await request(
    '/api/admin/members',
    { name: 'Manager', role: 'manager', email, quotaPct: 75, usageSince: null },
    { status: 201 },
  );
  const acct = 'a@example.invalid';
  const { token, member } = await request(
    '/api/admin/members',
    { name: 'Member', email: acct, quotaPct: 25, usageSince: null },
    { status: 201 },
  );
  await request(
    '/api/sync',
    {
      account: { emailHash: hashEmailSha256(acct) },
      deviceId: 'member-dev',
      syncedAt: start,
      usageThroughAt: start,
      lookbackDays: 31,
      buckets: ['Gemini 4 Carbon', 'Claude Opus 4.6'].map((model) => ({
        model,
        source: 'cli',
        hourMs: start,
        steps: 80,
        inputTokens: 8_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
      })),
    },
    { headers: { Authorization: 'Bearer ' + token } },
  );
  const quota = { remainingFraction: 0.2, resetTime: new Date(start + 5 * 24 * hour).toISOString() };
  await master({ 'gemini-weekly': quota, '3p-weekly': quota });
  const current = async () => (await board()).members.find((m) => m.id === member.id);
  assert.equal((await current()).lock.locked, true);
  setTime(start + 3 * hour);
  assert.equal((await current()).lock.locked, false);
  assert.equal((await board()).summary.quotaWindows.find((w) => w.pool === '3p-weekly').reason, 'stale-quota');
  await master({ 'gemini-weekly': quota });
  assert.deepEqual((await current()).lock.lockedPools, ['gemini']);
  // An old, unlabeled admin payload has no evidence of ownership.
  await request('/api/admin/master-quota', { buckets: { '3p-weekly': quota } });
  assert.equal((await board()).masterSubscriptionQuota.windowVerified['3p-weekly'], false);
  assert.equal((await board()).summary.quotaWindows.find((w) => w.pool === '3p-weekly').reason, 'unverified-quota');
  assert.deepEqual((await current()).lock.lockedPools, ['gemini']);
});

test('an authenticated dashboard refresh is single-use, expires offline and exposes only safe status', async (t) => {
  const { request, setTime, board } = fixture(t);
  const path = '/api/admin/master-quota/refresh';
  await request(path, { action: 'request' }, { headers: {}, status: 401 });
  assert.equal((await request(path, { action: 'request' })).state, 'pending');
  assert.equal((await request(path, { action: 'request' })).state, 'pending');
  const replies = await Promise.all([request(path, { action: 'claim' }), request(path, { action: 'claim' })]);
  assert.equal(replies.filter((x) => x.id).length, 1);
  const id = replies.find((x) => x.id).id;
  assert.equal((await request(path)).state, 'running');
  await request(path, { action: 'finish', id: 'bad', reason: 'captured' }, { status: 409 });
  await request(path, { action: 'finish', id, reason: 'private command stderr' }, { status: 400 });
  await request(path, { action: 'finish', id, reason: 'account-mismatch' });
  const overview = await request('/api/admin/overview');
  assert.equal(overview.quotaRefresh.reason, 'account-mismatch');
  assert.equal(overview.quotaRefresh.state, 'failed');
  assert.equal(JSON.stringify(overview).includes(id), false);
  assert.equal(JSON.stringify(await board()).includes('account-mismatch'), false);
  await request(path, { action: 'request' });
  setTime(start + hour);
  assert.equal((await request(path)).state, 'expired');
  assert.equal((await request(path, { action: 'claim' })).id, undefined);
});

test('admin can request a quota refresh and inspect freshness without leaving the quota panel', async () => {
  const { renderDashboardHtml } = await import('../packages/server-core/src/ui.mjs');
  const html = renderDashboardHtml();
  assert.match(html, /id="requestQuotaRefreshBtn"/);
  assert.match(html, /id="quotaRefreshState"[^>]+role="status"/);
  assert.ok(html.includes('windowObservedAt') && html.includes('windowSource'));
  assert.ok(html.includes('/api/admin/master-quota/refresh'));
  const { Script } = await import('node:vm');
  new Script(html.split('<script>')[1].split('</script>')[0]);
});

test('a verified member refresh can replace an older, exhausted master window but keep another pool', async (t) => {
  const { master, board, request, setTime } = fixture(t);
  await request('/api/admin/members', { name: 'Owner', email, role: 'manager' }, { status: 201 });
  const peer = 'peer@example.invalid';
  const { token } = await request('/api/admin/members', { name: 'Peer', email: peer }, { status: 201 });
  const resetTime = new Date(start + 120 * hour).toISOString();
  await master({
    'gemini-weekly': { remainingFraction: 0, resetTime },
    '3p-weekly': { remainingFraction: 0.75, resetTime },
  });
  setTime(start + 3 * hour);
  await request(
    '/api/sync',
    {
      deviceId: 'peer-device',
      account: { emailHash: hashEmailSha256(peer) },
      buckets: [],
      subscriptionQuota: {
        emailHash: hashEmailSha256(peer),
        source: 'agy-family-statusline',
        buckets: { 'gemini-weekly': { remainingFraction: 0.76, resetTime } },
      },
    },
    { headers: { Authorization: 'Bearer ' + token } },
  );
  const refreshed = (await board()).masterSubscriptionQuota;
  assert.equal(refreshed.gemini.weeklyPct, 76);
  assert.equal(refreshed.windowSource['gemini-weekly'], 'agy-family-statusline');
  assert.equal(refreshed.windowStale['3p-weekly'], true);
  setTime(start + 3 * hour + 1000);
  await request('/api/admin/master-quota', { source: 'manual', thirdPartyWeeklyPct: 51 });
  const partial = (await board()).masterSubscriptionQuota;
  assert.equal(partial.gemini.weeklyPct, 76, 'manual entry must only supersede the specified window');
  assert.equal(partial.thirdParty.weeklyPct, 51);
  assert.equal(partial.windowSource['3p-weekly'], 'manual');
});

test('missing owner, malformed percentages and disabled buckets cannot replace verified data', async (t) => {
  const { master, request, board, setTime } = fixture(t);
  await request('/api/admin/members', { name: 'Owner', email, role: 'manager' }, { status: 201 });
  await master({ 'gemini-weekly': { remainingFraction: 0.4 } });
  setTime(start + 1000);
  await request('/api/admin/master-quota', { source: 'agy-usage', geminiWeeklyPct: 0 }, { status: 409 });
  for (const invalid of [false, ' ', [], -0.2, 101, 'not a number']) {
    await request(
      '/api/admin/master-quota',
      {
        source: 'agy-usage',
        emailHash,
        buckets: { 'gemini-weekly': { remainingFraction: invalid } },
      },
      { status: 400 },
    );
  }
  await request(
    '/api/admin/master-quota',
    {
      source: 'agy-usage',
      emailHash,
      buckets: { 'gemini-weekly': { remainingFraction: 0, disabled: true } },
    },
    { status: 400 },
  );
  const mq = (await board()).masterSubscriptionQuota;
  assert.equal(mq.windowObservedAt['gemini-weekly'], start);
  assert.equal(mq.gemini.weeklyPct, 40);
});

test('upgrading a populated pre-0019 database preserves the age and source of untouched pools', async (t) => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { ensureSchemaVersioned } = await import('../packages/server-core/src/schema.mjs');
  const { normalizeSubscriptionQuotaPayload, reconcileFamilySubscriptionQuota } =
    await import('../packages/server-core/src/stats/quota-reconcile.mjs');
  const { buildSubscriptionQuotaParams, UPSERT_SUBSCRIPTION_QUOTA_SQL } =
    await import('../packages/server-core/src/http-utils.mjs');
  const migrations = new URL('../packages/worker/migrations/', import.meta.url);
  for (const worker of [true, false]) {
    const db = createSqliteAdapter(':memory:');
    t.after(() => db.close());
    for (const file of readdirSync(migrations)
      .filter((f) => f.endsWith('.sql') && f < '0019')
      .sort()) {
      db.raw.exec(readFileSync(new URL(file, migrations), 'utf8'));
    }
    await db.run(
      `INSERT INTO subscription_quotas (scope, source, third_party_weekly_pct, observed_at, updated_at)
      VALUES ('master', 'manual', 42, ?, ?)`,
      [start, start],
    );
    if (worker) db.raw.exec(readFileSync(new URL('0019_quota_windows.sql', migrations), 'utf8'));
    assert.equal(await ensureSchemaVersioned(db), true);
    assert.equal(await ensureSchemaVersioned(db), false);
    const now = start + 3 * hour;
    const next = normalizeSubscriptionQuotaPayload({ source: 'agy-usage', geminiWeeklyPct: 82 }, now);
    const params = buildSubscriptionQuotaParams('master', null, { ...next, verified: true }, now);
    await db.run(UPSERT_SUBSCRIPTION_QUOTA_SQL, params);
    const rows = await db.all('SELECT * FROM subscription_quotas');
    const { masterSubscriptionQuota: quota } = reconcileFamilySubscriptionQuota(rows, [], now);
    assert.equal(quota.thirdParty.weeklyPct, 42);
    assert.equal(quota.windowObservedAt['3p-weekly'], start);
    assert.equal(quota.windowSource['3p-weekly'], 'manual');
    assert.equal(quota.windowStale['3p-weekly'], true);
    assert.equal(quota.windowSource['gemini-weekly'], 'agy-usage');
  }
});

test('outdated and unconfirmed measurements do not trigger quota alerts or accuse a member', async (t) => {
  const { maybeAlertLowMasterQuota } = await import('../packages/server-core/src/quota-alerts.mjs');
  const { formatPendingWindow } = await import('../packages/core/src/quota-display.mjs');
  const { ensureSchemaVersioned } = await import('../packages/server-core/src/schema.mjs');
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  await ensureSchemaVersioned(db);
  let alerts = 0;
  await maybeAlertLowMasterQuota({
    db,
    now: start,
    masterQuota: {
      configured: true,
      gemini: { weeklyPct: 5, fiveHourPct: null },
      thirdParty: { weeklyPct: 0, fiveHourPct: 30 },
      windowStale: { 'gemini-weekly': true },
      windowVerified: { '3p-weekly': false },
    },
    settings: { webhookUrl: 'https://example.invalid', webhookType: 'discord' },
    fetchFn: async () => {
      alerts++;
      return Response.json({});
    },
  });
  assert.equal(alerts, 0);
  const window = { pool: '3p-weekly', remainingPct: 12 };
  assert.match(formatPendingWindow({ ...window, reason: 'stale-quota' }), /过期/);
  assert.match(formatPendingWindow({ ...window, reason: 'unverified-quota' }, 'en'), /unverified/i);
});
