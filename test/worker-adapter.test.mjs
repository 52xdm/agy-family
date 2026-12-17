import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sha256Hex } from '../packages/server-core/src/crypto.mjs';
import { SERVER_VERSION } from '../packages/server-core/src/index.mjs';
import workerEntry, { createD1Adapter } from '../packages/worker/src/index.mjs';

// Realistic Cloudflare D1 binding shim backed by node:sqlite (including d1.batch() + query counters)
function createMockD1Binding() {
  const sqlite = new DatabaseSync(':memory:');
  const stats = { ddlCount: 0, batchCalls: 0 };

  return {
    stats,
    exec: sql => sqlite.exec(sql),
    close: () => sqlite.close(),
    prepare(sql) {
      let bound = [];
      const execInBatch = () => {
        if (/^\s*CREATE\s+(TABLE|INDEX)/i.test(sql)) stats.ddlCount += 1;
        const ps = sqlite.prepare(sql);
        if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
          const results = bound.length > 0 ? ps.all(...bound) : ps.all();
          return { results, success: true };
        }
        const info = bound.length > 0 ? ps.run(...bound) : ps.run();
        return { results: [], success: true, meta: { changes: info.changes } };
      };
      const stmt = {
        _execRun: execInBatch,
        bind(...params) {
          bound = params;
          return stmt;
        },
        async all() {
          const ps = sqlite.prepare(sql);
          const results = bound.length > 0 ? ps.all(...bound) : ps.all();
          return { results, success: true };
        },
        async first() {
          const ps = sqlite.prepare(sql);
          return (bound.length > 0 ? ps.get(...bound) : ps.get()) ?? null;
        },
        async run() {
          return execInBatch();
        },
      };
      return stmt;
    },
    async batch(stmts) {
      stats.batchCalls += 1;
      const out = [];
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) out.push(s._execRun());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

test('D1 migration preserves old fork totals until the bound account can correct them (#34)', async t => {
  const migrations = new URL('../packages/worker/migrations/', import.meta.url);
  const hourMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const emailHash = 'a'.repeat(64);
  for (const useMigration of [true, false]) {
    const DB = createMockD1Binding();
    t.after(() => DB.close());
    const apply = file => DB.exec(readFileSync(new URL(file, migrations), 'utf8'));
    readdirSync(migrations).filter(f => f.endsWith('.sql') && f < '0020').sort().forEach(apply);
    const db = createD1Adapter(DB);
    await db.run(`INSERT INTO members(id, name, token_hash, expected_email_hash, created_at)
      VALUES ('m', 'Test', ?, ?, 1)`, [await sha256Hex('fixture'), emailHash]);
    DB.exec(`
      INSERT INTO member_devices(member_id, device_id, client_version, first_seen_at, last_seen_at)
        VALUES ('m', 'pc', '0.7.10', 1, 1);
      INSERT INTO device_odometers(member_id, device_id, max_db_files, max_all_time_steps, max_all_time_tokens,
        last_db_files, last_all_time_steps, last_all_time_tokens, updated_at)
        VALUES ('m', 'pc', 28, 2268, 2268000, 28, 2268, 2268000, 1);
      INSERT INTO usage_buckets(member_id, device_id, source, bucket_hour_ms, model, steps, input_tokens, updated_at)
        VALUES ('m', 'pc', 'desktop', ${hourMs}, 'Claude Sonnet 4.6', 2268, 2268000, 1);
    `);
    if (useMigration) apply('0020_native_fork_dedup.sql');
    const env = { DB, AGY_FAMILY_ADMIN_KEY: 'fixture-admin' };
    const sync = async hash => {
      const response = await workerEntry.fetch(new Request('https://board.test/api/sync', {
        method: 'POST', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'pc', client: { version: '0.7.15' }, account: { emailHash: hash, status: 'verified' },
          odometer: { dbFiles: 28, allTimeSteps: 81, allTimeTokens: 81000 },
          nativeForks: { complete: true, affected: 1, removedSteps: 2187, removedTokens: 2187000 },
          buckets: [{ source: 'desktop', model: 'Claude Sonnet 4.6', hourMs, steps: 81, inputTokens: 81000,
            forkCopies: [2187000, 0, 0, 0, 2187] }],
        }),
      }), env);
      const result = await response.json();
      assert.ok(response.ok, JSON.stringify(result.error));
      return result;
    };
    assert.equal((await sync('b'.repeat(64))).pausedByAccountMismatch, true);
    assert.equal((await db.get('SELECT steps FROM usage_buckets')).steps, 2268);
    assert.equal((await sync(emailHash)).integrityBlocked, 0);
    assert.equal((await db.get('SELECT steps FROM usage_buckets WHERE native_forks_fixed = 1')).steps, 81);
    assert.equal((await db.get('SELECT max_all_time_steps FROM device_odometers WHERE native_forks_fixed = 1')).max_all_time_steps, 81);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM integrity_events')).n, 0);
  }
});

test('Cloudflare Worker D1 adapter runs schema once per isolate, batches sync writes, and serves board identically', async () => {
  const mockD1 = createMockD1Binding();
  try {
    const env = {
      DB: mockD1,
      AGY_FAMILY_ADMIN_KEY: 'worker-admin-secret',
      BOARD_TITLE: 'Worker Test Family',
    };

    const healthRes = await workerEntry.fetch(new Request('https://demo.workers.dev/health'), env);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.version, SERVER_VERSION);
    assert.equal(health.runtime, 'cloudflare-workers');
    const ddlAfterFirstReq = mockD1.stats.ddlCount;
    assert.ok(ddlAfterFirstReq >= 5);

    const createRes = await workerEntry.fetch(
      new Request('https://demo.workers.dev/api/admin/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'worker-admin-secret' },
        body: JSON.stringify({ name: 'WorkerMember', color: '#34d399', dailyCapUsd: 12 }),
      }),
      env,
    );
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.inviteUri.startsWith('agyfam://join?d='));

    const syncRes = await workerEntry.fetch(
      new Request('https://demo.workers.dev/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.token}` },
        body: JSON.stringify({
          deviceId: 'cf_dev_1',
          client: { kind: 'extension', version: '0.2.0' },
          buckets: [
            {
              hourMs: Math.floor(Date.now() / 3_600_000) * 3_600_000,
              source: 'desktop',
              model: 'Claude Sonnet 4.6',
              inputTokens: 500_000,
              outputTokens: 50_000,
              cacheReadTokens: 0,
              steps: 4,
            },
          ],
        }),
      }),
      env,
    );
    const synced = await syncRes.json();
    assert.equal(synced.ok, true);
    assert.equal(synced.member.dailyUsedUsd, 2.25);
    assert.ok(mockD1.stats.batchCalls >= 1, 'Expected Worker sync to use native D1 batch()');

    const boardRes = await workerEntry.fetch(new Request('https://demo.workers.dev/api/board?period=today'), env);
    const board = await boardRes.json();
    assert.equal(board.boardTitle, 'Worker Test Family');
    assert.equal(board.summary.totalUsd, 2.25);
    assert.equal(board.members.length, 1);

    // Schema migration MUST have been cached per isolate across all 4 requests!
    assert.equal(mockD1.stats.ddlCount, ddlAfterFirstReq);

    // Scheduled Cron handler runs cleanly without throwing
    let waited = null;
    await workerEntry.scheduled(
      { cron: '0 */6 * * *' },
      env,
      { waitUntil: (p) => { waited = p; } },
    );
    if (waited) await waited;

    assert.throws(() => createD1Adapter(null));
  } finally {
    mockD1.close();
  }
});

test('Worker auth counters survive fresh request handlers and binding wrappers, with separate scopes, reset and expiry', async (t) => {
  const d1 = createMockD1Binding();
  t.after(() => d1.close());
  const env = { DB: d1, AGY_FAMILY_ADMIN_KEY: 'admin-test', BOARD_VIEW_KEY: 'view-test' };
  const call = (path, method = 'GET', headers = {}) => workerEntry.fetch(new Request(`https://board.test${path}`, {
    method, headers: { 'CF-Connecting-IP': '192.0.2.1', ...headers },
  }), env);
  const admin = () => call('/api/admin/overview');
  const view = () => call('/api/board');
  const ticket = () => call('/api/auth/ticket', 'POST');
  const login = () => call('/api/admin/overview', 'GET', { 'X-Admin-Key': 'admin-test' });
  for (let n = 0; n < 4; n++) assert.equal((await admin()).status, 401);
  assert.equal((await login()).status, 200);
  for (let n = 0; n < 5; n++) assert.equal((await admin()).status, 401);
  // Simulate a fresh isolate referring to the same D1 database.
  env.DB = { prepare: d1.prepare, batch: d1.batch };
  const locked = await login();
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('Retry-After')) > 0);
  assert.equal((await call('/api/admin/overview', 'GET', { 'X-Admin-Key': 'admin-test', 'CF-Connecting-IP': '192.0.2.2' })).status, 200);
  for (const attempt of [ticket, view]) {
    for (let n = 0; n < 5; n++) assert.equal((await attempt()).status, 401);
    assert.equal((await attempt()).status, 429);
  }
  await d1.prepare('UPDATE auth_failures SET last_failure_at = 0').run();
  assert.equal((await login()).status, 200);
  assert.equal((await ticket()).status, 401);
  assert.equal((await view()).status, 401);
  assert.equal((await d1.prepare('SELECT MAX(failures) AS n FROM auth_failures').first()).n, 1);
});

test('Worker prologue failures return a retryable 503 JSON response instead of throwing', async (t) => {
  const originalError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args);
  t.after(() => {
    console.error = originalError;
  });

  const brokenD1 = {
    prepare() {
      throw new Error('D1 unavailable');
    },
  };
  const env = { DB: brokenD1, AGY_FAMILY_ADMIN_KEY: 'admin-test' };

  // Preflight never needs D1, so an outage must not break CORS.
  const preflight = await workerEntry.fetch(new Request('https://board.test/health', { method: 'OPTIONS' }), env);
  assert.equal(preflight.status, 204);
  assert.equal(logs.length, 0);

  const res = await workerEntry.fetch(new Request('https://board.test/health'), env);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Retry-After'), '5');
  assert.deepEqual(await res.json(), { error: '数据库初始化失败，请稍后重试' });
  assert.equal(logs.length, 1);
  assert.match(String(logs[0][0]), /\[agy-family\] init failed/);

  // Cron failures are logged and swallowed rather than crashing the scheduled handler.
  await workerEntry.scheduled({ cron: '0 */6 * * *' }, env, {});
  assert.equal(logs.length, 2);
  assert.match(String(logs[1][0]), /\[agy-family\] init failed/);
});

test('Worker ticket consumption creates exactly one session per valid ticket under concurrent delivery', async (t) => {
  const d1 = createMockD1Binding();
  t.after(() => d1.close());
  const env = { DB: d1, AGY_FAMILY_ADMIN_KEY: 'admin-test' };
  const mint = async () => (await workerEntry.fetch(new Request('https://board.test/api/auth/ticket', {
    method: 'POST', headers: { 'X-Admin-Key': 'admin-test' },
  }), env)).json();
  const redeem = (url) => workerEntry.fetch(new Request(url), env);
  const { enterUrl } = await mint();
  const results = await Promise.all([redeem(enterUrl), redeem(enterUrl)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [302, 401]);
  assert.equal(results.filter((r) => r.headers.has('Set-Cookie')).length, 1);
  const expired = await mint();
  await d1.prepare('UPDATE web_tickets SET expires_at = 0').run();
  assert.equal((await redeem(expired.enterUrl)).status, 401);
  assert.equal((await d1.prepare('SELECT COUNT(*) AS n FROM web_sessions').first()).n, 1);
});

test('Worker D1 claims just one manager request and keeps earlier quota timestamps on a partial upload', async (t) => {
  const db = createMockD1Binding();
  t.after(() => db.close());
  const env = { DB: db, AGY_FAMILY_ADMIN_KEY: 'admin-test-only' };
  const base = 'https://quota.workers.dev/api/admin/';
  const api = async (path, body) => {
    const res = await workerEntry.fetch(
      new Request(base + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': env.AGY_FAMILY_ADMIN_KEY },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );
    assert.equal(res.status, 200);
    return res.json();
  };
  const refresh = (action, fields = {}) => api('master-quota/refresh', { action, ...fields });
  const emailHash = 'f'.repeat(64);
  const observedAt = Date.now() - 900_000;
  await api('master-quota', { emailHash, source: 'agy-family-statusline', thirdPartyWeeklyPct: 72, observedAt });
  assert.equal((await refresh('request')).state, 'pending');
  const claims = await Promise.all([refresh('claim'), refresh('claim')]);
  assert.equal(claims.filter((c) => c.id).length, 1);
  const { id } = claims.find((c) => c.id);
  await api('master-quota', { emailHash, source: 'agy-usage', geminiWeeklyPct: 61, observedAt: Date.now() });
  await refresh('finish', { id, reason: 'captured' });
  const { quotaRefresh, masterSubscriptionQuota: quota, settings } = await api('overview');
  assert.equal(quotaRefresh.state, 'captured');
  assert.equal(quota.windowObservedAt['3p-weekly'], observedAt);
  assert.equal(quota.windowSource['gemini-weekly'], 'agy-usage');
  assert.equal(settings.master_quota_refresh, undefined);
  assert.equal(JSON.stringify(quotaRefresh).includes(id), false);
});

test('#35: D1 adds an empty weekly baseline without replacing existing coverage', async t => {
  const DB = createMockD1Binding();
  t.after(() => DB.close());
  const migrations = new URL('../packages/worker/migrations/', import.meta.url);
  const apply = file => DB.exec(readFileSync(new URL(file, migrations), 'utf8'));
  apply('0011_usage_coverage.sql');
  apply('0018_pool_covered_watermark.sql');
  const db = createD1Adapter(DB);
  await db.run(`INSERT INTO quota_pool_changes (pool, remaining_pct, observed_at, covered_usd)
                VALUES ('gemini-weekly', 80, 1, 240)`);
  apply('0021_weekly_pool_baseline.sql');
  const row = await db.get('SELECT * FROM quota_pool_changes');
  assert.equal(row.covered_usd, 240);
  assert.equal(row.baseline_json, null);
});
