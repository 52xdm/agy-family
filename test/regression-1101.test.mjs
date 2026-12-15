import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../packages/server-core/src/index.mjs';
import { jsonRes } from '../packages/server-core/src/http-utils.mjs';
import { ensureSchema, ensureSchemaVersioned, SCHEMA_VERSION, SCHEMA_VERSION_SETTING_KEY } from '../packages/server-core/src/schema.mjs';
import { loadSettings } from '../packages/server-core/src/stats/caps-lock.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import workerEntry from '../packages/worker/src/index.mjs';

// Cloudflare D1 shim backed by node:sqlite that counts queries the way the Workers runtime
// counts D1 round-trips: every all()/first()/run() is 1, and batch() is 1 regardless of size.
function createCountingD1() {
  const sqlite = new DatabaseSync(':memory:');
  const stats = { roundTrips: 0 };

  const makeStmt = (sql) => {
    let bound = [];
    const execNow = () => {
      const ps = sqlite.prepare(sql);
      return bound.length > 0 ? ps.run(...bound) : ps.run();
    };
    const execInBatch = () => {
      const ps = sqlite.prepare(sql);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
        return { results: bound.length > 0 ? ps.all(...bound) : ps.all(), success: true };
      }
      const info = bound.length > 0 ? ps.run(...bound) : ps.run();
      return { results: [], success: true, meta: { changes: info.changes } };
    };
    const stmt = {
      _execNow: execInBatch,
      bind(...params) {
        bound = params;
        return stmt;
      },
      async all() {
        stats.roundTrips += 1;
        const ps = sqlite.prepare(sql);
        return { results: bound.length > 0 ? ps.all(...bound) : ps.all(), success: true };
      },
      async first() {
        stats.roundTrips += 1;
        const ps = sqlite.prepare(sql);
        return (bound.length > 0 ? ps.get(...bound) : ps.get()) ?? null;
      },
      async run() {
        stats.roundTrips += 1;
        const info = execNow();
        return { success: true, meta: { changes: info.changes } };
      },
    };
    return stmt;
  };

  return {
    stats,
    close: () => sqlite.close(),
    prepare: makeStmt,
    async batch(stmts) {
      stats.roundTrips += 1;
      const out = [];
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) out.push(s._execNow());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

test('OPTIONS preflight returns 204 with no body even when the database is unavailable', async () => {
  const brokenDb = {
    async all() {
      throw new Error('database unavailable');
    },
    async get() {
      throw new Error('database unavailable');
    },
    async run() {
      throw new Error('database unavailable');
    },
  };
  const app = createApp({ db: brokenDb, adminKey: 'preflight-admin-key' });
  for (const path of ['/', '/health', '/api/board', '/api/member/status', '/api/admin/x', '/api/auth/x']) {
    const res = await app(new Request(`https://board.test${path}`, { method: 'OPTIONS' }));
    assert.equal(res.status, 204, `OPTIONS ${path} must be 204`);
    assert.equal(await res.text(), '', `OPTIONS ${path} must not carry a body`);
  }

  const publicRes = await app(new Request('https://board.test/api/board', { method: 'OPTIONS' }));
  assert.equal(publicRes.headers.get('access-control-allow-origin'), '*');

  // jsonRes itself must never attach a body to any null-body status.
  for (const status of [204, 205, 304]) {
    const res = jsonRes({ ok: true }, status);
    assert.equal(res.status, status);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(await res.text(), '');
  }
});

test('first Worker request on an empty D1 creates every table, the legacy migration, and the version sentinel', async () => {
  const d1 = createCountingD1();
  try {
    const res = await workerEntry.fetch(new Request('https://board.test/health'), { DB: d1 });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);

    const tables = (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map(
      (row) => row.name,
    );
    for (const name of [
      'settings',
      'members',
      'usage_buckets',
      'device_odometers',
      'member_devices',
      'subscription_quotas',
      'web_sessions',
      'device_version_state',
    ]) {
      assert.ok(tables.includes(name), `missing table ${name}`);
    }

    const version = await d1.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
    assert.equal(version.value, SCHEMA_VERSION);
  } finally {
    d1.close();
  }
});

test('a fresh Worker isolate on a migrated database skips ensureSchema (<= 3 D1 round-trips) and serves HTTP', async () => {
  const d1 = createCountingD1();
  try {
    const env = { DB: d1, AGY_FAMILY_ADMIN_KEY: 'admin-test' };
    assert.equal((await workerEntry.fetch(new Request('https://board.test/health'), env)).status, 200);

    // A new binding wrapper is a new WeakSet key, i.e. a brand-new cold isolate sharing D1.
    env.DB = { prepare: (sql) => d1.prepare(sql), batch: (stmts) => d1.batch(stmts) };
    d1.stats.roundTrips = 0;

    const health = await workerEntry.fetch(new Request('https://board.test/health'), env);
    assert.equal(health.status, 200);
    assert.ok(
      d1.stats.roundTrips <= 3,
      `cold-start prologue should use at most 3 D1 round-trips, used ${d1.stats.roundTrips}`,
    );

    assert.equal((await workerEntry.fetch(new Request('https://board.test/'), env)).status, 200);
    assert.equal((await workerEntry.fetch(new Request('https://board.test/api/board'), env)).status, 200);
  } finally {
    d1.close();
  }
});

test('concurrent first requests on a cold isolate all succeed without sharing a migration promise', async () => {
  const d1 = createCountingD1();
  try {
    const env = { DB: d1 };
    assert.equal((await workerEntry.fetch(new Request('https://board.test/health'), env)).status, 200);

    // A new binding wrapper plus 20 simultaneous requests models an isolate that receives a
    // burst before any request has finished migrating. Sharing one promise across request
    // contexts triggers Cloudflare's cross-request promise error, so each request must check
    // the cheap sentinel itself.
    env.DB = { prepare: (sql) => d1.prepare(sql), batch: (stmts) => d1.batch(stmts) };
    d1.stats.roundTrips = 0;
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => workerEntry.fetch(new Request('https://board.test/health'), env)),
    );
    assert.deepEqual(
      responses.map((res) => res.status),
      Array(20).fill(200),
    );
    assert.ok(d1.stats.roundTrips <= 20 * 3, `unexpected D1 load: ${d1.stats.roundTrips} round-trips`);
  } finally {
    d1.close();
  }
});

test('legacy self-hosted SQLite databases still receive the column upgrades', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-family-legacy-'));
  const dbPath = join(dir, 'legacy.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE members (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE device_odometers (
      member_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      max_db_files INTEGER NOT NULL DEFAULT 0,
      max_all_time_steps INTEGER NOT NULL DEFAULT 0,
      max_all_time_tokens INTEGER NOT NULL DEFAULT 0,
      last_db_files INTEGER NOT NULL DEFAULT 0,
      last_all_time_steps INTEGER NOT NULL DEFAULT 0,
      last_all_time_tokens INTEGER NOT NULL DEFAULT 0,
      last_nonzero_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (member_id, device_id)
    );
  `);
  raw.close();

  const db = createSqliteAdapter(dbPath);
  try {
    await ensureSchemaVersioned(db);
    const memberCols = (await db.all('PRAGMA table_info(members)')).map((row) => row.name);
    for (const col of [
      'role',
      'quota_pct',
      'expected_email_hash',
      'email_hint',
      'email_address',
      'last_email_hash',
      'last_account_status',
      'lock_mode',
      'lock_reason',
      'lock_until',
      'locked_at',
      'usage_since',
      // v0.7.7 upstream per-pool shares must land in the same one-time upgrade.
      'quota_pct_gemini',
      'quota_pct_3p',
    ]) {
      assert.ok(memberCols.includes(col), `legacy members is missing ${col}`);
    }
    const odometerCols = (await db.all('PRAGMA table_info(device_odometers)')).map((row) => row.name);
    assert.ok(odometerCols.includes('session_watermarks_json'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale stored schema version re-runs the full migration once and then stays cheap', async () => {
  const db = createSqliteAdapter(':memory:');
  try {
    assert.equal(await ensureSchemaVersioned(db), true);
    // Simulate a database that ran an older sentinel (e.g. pre-v0.7.7 fork hotfix).
    await db.run("UPDATE settings SET value = '2026-12-13' WHERE key = 'schema_version'");
    assert.equal(await ensureSchemaVersioned(db), true);
    const row = await db.get("SELECT value FROM settings WHERE key = 'schema_version'");
    assert.equal(row.value, SCHEMA_VERSION);
    // Subsequent cold starts take the cheap path again.
    assert.equal(await ensureSchemaVersioned(db), false);
  } finally {
    db.close();
  }
});

test('createApp reuses the schema version sentinel on a migrated database', async () => {
  const base = createSqliteAdapter(':memory:');
  const stats = { roundTrips: 0 };
  const counted = {
    all: (...args) => {
      stats.roundTrips += 1;
      return base.all(...args);
    },
    get: (...args) => {
      stats.roundTrips += 1;
      return base.get(...args);
    },
    run: (...args) => {
      stats.roundTrips += 1;
      return base.run(...args);
    },
    batch: (...args) => {
      stats.roundTrips += 1;
      return base.batch(...args);
    },
  };
  try {
    const first = createApp({ db: counted });
    assert.equal((await first(new Request('https://board.test/health'))).status, 200);
    assert.equal((await counted.get("SELECT value FROM settings WHERE key = 'schema_version'")).value, SCHEMA_VERSION);

    stats.roundTrips = 0;
    const cold = createApp({ db: counted });
    assert.equal((await cold(new Request('https://board.test/health'))).status, 200);
    assert.ok(
      stats.roundTrips <= 3,
      `migrated app startup should use at most 3 round-trips, used ${stats.roundTrips}`,
    );
  } finally {
    base.close();
  }
});

test('first cold /api/board request on a fresh or pre-sentinel D1 stays well under Cloudflare 50-subrequest limit', async () => {
  const d1 = createCountingD1();
  try {
    const env = { DB: d1, AGY_FAMILY_ADMIN_KEY: 'admin-test' };

    // Case 1: brand-new empty D1 receiving /api/board as the very first request.
    d1.stats.roundTrips = 0;
    const firstBoard = await workerEntry.fetch(new Request('https://board.test/api/board'), env);
    assert.equal(firstBoard.status, 200);
    assert.ok(
      d1.stats.roundTrips < 30,
      `fresh-DB cold /api/board must stay well below 50 D1 subrequests, used ${d1.stats.roundTrips}`,
    );

    // Case 2: existing v0.7.7 D1 upgrading to sentinel (schema_version absent) on a fresh isolate.
    await d1.prepare('DELETE FROM settings WHERE key = ?').bind(SCHEMA_VERSION_SETTING_KEY).run();
    env.DB = { prepare: (sql) => d1.prepare(sql), batch: (stmts) => d1.batch(stmts) };
    d1.stats.roundTrips = 0;
    const upgradeBoard = await workerEntry.fetch(new Request('https://board.test/api/board'), env);
    assert.equal(upgradeBoard.status, 200);
    assert.ok(
      d1.stats.roundTrips < 30,
      `pre-sentinel upgrade cold /api/board must stay well below 50 D1 subrequests, used ${d1.stats.roundTrips}`,
    );
  } finally {
    d1.close();
  }
});

test('loadSettings and /api/admin/overview do not expose internal schema_version sentinel', async () => {
  const db = createSqliteAdapter(':memory:');
  try {
    await ensureSchemaVersioned(db);
    const settings = await loadSettings(db);
    assert.equal(Object.hasOwn(settings, SCHEMA_VERSION_SETTING_KEY), false);

    const app = createApp({ db, adminKey: 'admin-secret' });
    const res = await app(
      new Request('https://board.test/api/admin/overview', {
        headers: { 'X-Admin-Key': 'admin-secret' },
      }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(Object.hasOwn(body.settings, SCHEMA_VERSION_SETTING_KEY), false);
  } finally {
    db.close();
  }
});

test('transient ALTER TABLE or sentinel SELECT errors abort cleanly without poisoning schema_version or causing DDL storms', async () => {
  // 1. Transient failure during ALTER TABLE must throw and NOT stamp schema_version.
  const base = createSqliteAdapter(':memory:');
  try {
    base.raw.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE members (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE device_odometers (member_id TEXT NOT NULL, device_id TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (member_id, device_id));
    `);
    let failAlterOnce = true;
    const flakyDb = {
      all: (...args) => base.all(...args),
      get: (...args) => base.get(...args),
      run: async (sql, params) => {
        if (failAlterOnce && /^ALTER TABLE/i.test(sql)) {
          failAlterOnce = false;
          throw new Error('D1_ERROR: D1 DB is overloaded');
        }
        return base.run(sql, params);
      },
      batch: async (stmts) => {
        if (failAlterOnce && stmts.some((s) => /^ALTER TABLE/i.test(s.sql))) {
          failAlterOnce = false;
          throw new Error('D1_ERROR: D1 DB is overloaded');
        }
        return base.batch(stmts);
      },
    };
    await assert.rejects(() => ensureSchemaVersioned(flakyDb), /overloaded/);
    const poisoned = await base.get('SELECT value FROM settings WHERE key = ?', [SCHEMA_VERSION_SETTING_KEY]);
    assert.equal(poisoned, null, 'schema_version must NOT be stamped after a transient ALTER TABLE failure');

    // Retry succeeds cleanly and adds all missing columns.
    assert.equal(await ensureSchemaVersioned(flakyDb), true);
    const stamped = await base.get('SELECT value FROM settings WHERE key = ?', [SCHEMA_VERSION_SETTING_KEY]);
    assert.equal(stamped?.value, SCHEMA_VERSION);
    const cols = (await base.all("PRAGMA table_info('members')")).map((r) => r.name);
    assert.ok(cols.includes('quota_pct_gemini') && cols.includes('quota_pct_3p'));
  } finally {
    base.close();
  }

  // 2. Transient D1 outage on sentinel SELECT must rethrow immediately without running DDL batch.
  let batchCalls = 0;
  const outageDb = {
    async get() {
      throw new Error('D1_ERROR: Network connection lost');
    },
    async batch() {
      batchCalls += 1;
      return [];
    },
    async run() {
      batchCalls += 1;
    },
  };
  await assert.rejects(() => ensureSchemaVersioned(outageDb), /Network connection lost/);
  assert.equal(batchCalls, 0, 'transient sentinel lookup failure must not trigger DDL write storm');
});

test('packages/worker/migrations/*.sql stays in schema parity with ensureSchema()', async () => {
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'worker', 'migrations');
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  assert.ok(files.length >= 17);

  const migRaw = new DatabaseSync(':memory:');
  const codeDb = createSqliteAdapter(':memory:');
  try {
    for (const file of files) {
      migRaw.exec(readFileSync(join(migrationsDir, file), 'utf8'));
    }
    await ensureSchema(codeDb);

    const inspect = (raw) => {
      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map((r) => r.name);
      const schema = {};
      for (const tbl of tables) {
        schema[tbl] = raw
          .prepare(`PRAGMA table_info('${tbl}')`)
          .all()
          .map((c) => c.name)
          .sort();
      }
      return schema;
    };
    assert.deepEqual(inspect(codeDb.raw), inspect(migRaw), 'ensureSchema() tables/columns must match worker migrations');
  } finally {
    migRaw.close();
    codeDb.close();
  }
});

test('CORS, null-body Content-Type, missing DB preflight, /api/member/status, and init 503 boundaries hold', async (t) => {
  const originalError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalError;
  });

  // 1. OPTIONS preflight works even when env.DB is completely missing/unbound, with no Content-Type on 204
  //    and zero ACAO on same-origin routes (/api/admin*, /api/auth*, /api/member/status).
  for (const p of ['/api/admin', '/api/admin/overview', '/api/auth', '/api/auth/me', '/api/member/status']) {
    const res = await workerEntry.fetch(new Request(`https://board.test${p}`, { method: 'OPTIONS' }), {});
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), null, `OPTIONS ${p} must not emit wildcard CORS`);
    assert.equal(res.headers.get('content-type'), null, '204 response should not emit Content-Type');
    assert.ok(res.headers.get('strict-transport-security'));
  }
  const pubOpt = await workerEntry.fetch(new Request('https://board.test/api/board', { method: 'OPTIONS' }), {});
  assert.equal(pubOpt.status, 204);
  assert.equal(pubOpt.headers.get('access-control-allow-origin'), '*');
  assert.equal(pubOpt.headers.get('content-type'), null);

  // 2. Worker 503 init failure respects same-origin CORS boundary and emits security headers + HSTS.
  const admin503 = await workerEntry.fetch(new Request('https://board.test/api/admin/overview'), {});
  assert.equal(admin503.status, 503);
  assert.equal(admin503.headers.get('retry-after'), '5');
  assert.equal(admin503.headers.get('access-control-allow-origin'), null);
  assert.equal(admin503.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(admin503.headers.get('referrer-policy'), 'no-referrer');
  assert.ok(admin503.headers.get('strict-transport-security'));

  const status503 = await workerEntry.fetch(new Request('https://board.test/api/member/status'), {});
  assert.equal(status503.status, 503);
  assert.equal(status503.headers.get('access-control-allow-origin'), null);

  const pub503 = await workerEntry.fetch(new Request('https://board.test/health'), {});
  assert.equal(pub503.status, 503);
  assert.equal(pub503.headers.get('access-control-allow-origin'), '*');

  // 3. createApp({ autoMigrate: true }) returns retryable 503 instead of rejecting when initIfNeeded fails.
  const brokenDb = {
    async get() { throw new Error('SQLITE_BUSY: database is locked'); },
    async all() { throw new Error('SQLITE_BUSY: database is locked'); },
    async run() { throw new Error('SQLITE_BUSY: database is locked'); },
  };
  const nodeApp = createApp({ db: brokenDb, adminKey: 'k' });
  const node503 = await nodeApp(new Request('https://board.test/api/admin/overview'));
  assert.equal(node503.status, 503);
  assert.equal(node503.headers.get('retry-after'), '5');
  assert.equal(node503.headers.get('access-control-allow-origin'), null);

  // 4. GET /api/member/status omits ACAO on 401 and 429 (closing cross-origin token oracle).
  const memDb = createSqliteAdapter(':memory:');
  t.after(() => memDb.close());
  const okApp = createApp({ db: memDb, adminKey: 'k', authRateLimit: { maxFailures: 2, windowMs: 60_000, lockMs: 60_000 } });
  const unauth1 = await okApp(new Request('https://board.test/api/member/status', { headers: { Authorization: 'Bearer bad' } }));
  assert.equal(unauth1.status, 401);
  assert.equal(unauth1.headers.get('access-control-allow-origin'), null);
  await okApp(new Request('https://board.test/api/member/status', { headers: { Authorization: 'Bearer bad' } }));
  const limited = await okApp(new Request('https://board.test/api/member/status', { headers: { Authorization: 'Bearer bad' } }));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('access-control-allow-origin'), null);
});

test('v0.7.11 P0-1 & P2-6: warm Worker POST /api/sync (auto-lock + acute drop rebuild) and /api/admin/master-quota stay well below 50 D1 subrequests, and upgrade cooldown persists across fresh adapters', async () => {
  const d1 = createCountingD1();
  try {
    const env = { DB: d1, AGY_FAMILY_ADMIN_KEY: 'adm-secret', BOARD_TITLE: 'Budget Test' };
    const call = (path, { method = 'GET', headers = {}, body } = {}) =>
      workerEntry.fetch(
        new Request(`https://budget.test${path}`, {
          method,
          headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        env,
      );
    const admin = { 'X-Admin-Key': 'adm-secret' };

    // Warm up schema migration + create 3 members + enable auto-lock
    assert.equal((await call('/health')).status, 200);
    await call('/api/admin/settings', { method: 'PATCH', headers: admin, body: { overQuotaAction: 'auto-lock' } });
    const mgr = await (await call('/api/admin/members', { method: 'POST', headers: admin, body: { name: 'Mgr', role: 'manager', email: 'mgr@gmail.com', quotaPct: 40 } })).json();
    const bob = await (await call('/api/admin/members', { method: 'POST', headers: admin, body: { name: 'Bob', role: 'member', email: 'bob@gmail.com', quotaPct: 30 } })).json();
    const carol = await (await call('/api/admin/members', { method: 'POST', headers: admin, body: { name: 'Carol', role: 'member', email: 'carol@gmail.com', quotaPct: 30 } })).json();

    const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');
    const mgrHash = hashEmailSha256('mgr@gmail.com');
    const bobHash = hashEmailSha256('bob@gmail.com');
    const carolHash = hashEmailSha256('carol@gmail.com');
    const now = Date.now();
    const curHour = Math.floor(now / 3_600_000) * 3_600_000;
    const resetIso = new Date(now + 5 * 86_400_000).toISOString();

    // Baseline syncs so all 3 members have history and coverage
    await call('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mgr.token}` },
      body: {
        deviceId: 'dev_mgr',
        syncedAt: now - 300_000,
        usageThroughAt: now - 300_000,
        lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: 5, allTimeTokens: 500_000 },
        account: { emailHash: mgrHash },
        buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 500_000, outputTokens: 50_000, cacheReadTokens: 0, steps: 5 }],
        subscriptionQuota: {
          emailHash: mgrHash,
          planTier: 'Google AI Ultra',
          observedAt: now - 300_000,
          buckets: {
            'gemini-weekly': { remainingFraction: 0.95, resetTime: resetIso },
            '3p-weekly': { remainingFraction: 1.0, resetTime: resetIso },
          },
        },
      },
    });
    await call('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bob.token}` },
      body: {
        deviceId: 'dev_bob',
        syncedAt: now - 240_000,
        usageThroughAt: now - 240_000,
        lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 1_000_000 },
        account: { emailHash: bobHash },
        buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, steps: 10 }],
      },
    });
    await call('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${carol.token}` },
      body: {
        deviceId: 'dev_carol',
        syncedAt: now - 240_000,
        usageThroughAt: now - 240_000,
        lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: 2, allTimeTokens: 100_000 },
        account: { emailHash: carolHash },
        buckets: [],
      },
    });

    // 1. Worst-case POST /api/sync: auto-lock bypass preBoard + acute -25% unattributed drop + 2nd board rebuild + soloSamples
    d1.stats.roundTrips = 0;
    const heavySync = await call('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bob.token}` },
      body: {
        deviceId: 'dev_bob',
        syncedAt: now,
        usageThroughAt: now,
        lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: 14, allTimeTokens: 1_400_000 },
        account: { emailHash: bobHash },
        buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_400_000, outputTokens: 140_000, cacheReadTokens: 0, steps: 14 }],
        subscriptionQuota: {
          emailHash: bobHash,
          planTier: 'Google AI Ultra',
          observedAt: now,
          buckets: {
            'gemini-weekly': { remainingFraction: 0.7, resetTime: resetIso },
            '3p-weekly': { remainingFraction: 0.85, resetTime: resetIso },
          },
        },
      },
    });
    assert.equal(heavySync.status, 200);
    assert.ok(
      d1.stats.roundTrips <= 35,
      `Heavy Worker POST /api/sync must stay well below Cloudflare 50-subrequest limit, used ${d1.stats.roundTrips}`,
    );

    // 2. Worst-case POST /api/admin/master-quota with acute -20% drop + 2nd rebuild
    d1.stats.roundTrips = 0;
    const masterQuotaRes = await call('/api/admin/master-quota', {
      method: 'POST',
      headers: admin,
      body: {
        emailHash: mgrHash,
        planTier: 'Google AI Ultra',
        observedAt: now + 60_000,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.45, resetTime: resetIso },
          '3p-weekly': { remainingFraction: 0.6, resetTime: resetIso },
        },
      },
    });
    assert.equal(masterQuotaRes.status, 200);
    assert.ok(
      d1.stats.roundTrips <= 35,
      `Worker POST /api/admin/master-quota must stay well below 50 subrequests, used ${d1.stats.roundTrips}`,
    );

    // 3. Read routes (/api/board, /api/board/member/:id, /api/member/status, /api/admin/overview) stay tiny
    for (const [label, path, headers, maxRt] of [
      ['GET /api/board', '/api/board?period=today', {}, 8],
      ['GET /api/board/member/:id', `/api/board/member/${bob.member.id}?period=today`, {}, 8],
      ['GET /api/member/status', '/api/member/status', { Authorization: `Bearer ${bob.token}` }, 8],
      ['GET /api/admin/overview', '/api/admin/overview', admin, 15],
    ]) {
      d1.stats.roundTrips = 0;
      const r = await call(path, { headers });
      assert.equal(r.status, 200, `${label} must return 200`);
      assert.ok(d1.stats.roundTrips <= maxRt, `${label} should use <= ${maxRt} D1 round-trips, used ${d1.stats.roundTrips}`);
    }

    // 4. P2-6: POST /api/admin/upgrade cooldown persists across fresh Worker request adapters on same D1 binding
    await call('/api/admin/settings', {
      method: 'PATCH',
      headers: admin,
      body: { deployHookUrl: 'https://api.cloudflare.com/client/v4/pages/webhooks/deploy_hooks/test-hook' },
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('ok', { status: 200 });
    try {
      const up1 = await call('/api/admin/upgrade', { method: 'POST', headers: admin });
      assert.equal(up1.status, 200);
      const up2 = await call('/api/admin/upgrade', { method: 'POST', headers: admin });
      assert.equal(up2.status, 429, 'Second Worker upgrade within 30s must hit cooldown across fresh D1 adapter');
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    d1.close();
  }
});
