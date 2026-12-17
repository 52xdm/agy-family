import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildSyncPayload, HOUR_MS, pushSyncPayload } from '../packages/core/src/index.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { pushClientSync } from '../packages/cli/src/client-state.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const now = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
const step = n => makeStepMetadata({ tsMs: now - HOUR_MS + n * 1000, input: 1000 + n });

async function board(t, options = {}) {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = now;
  const url = 'https://board.example';
  const app = createApp({ db, adminKey: 'fixture', publicBaseUrl: url, nowFn: () => ++clock });
  async function request(path, body, token) {
    const response = await app(new Request(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : { 'X-Admin-Key': 'fixture' }), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }));
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result.error));
    return result;
  }
  const { token } = await request('/api/admin/members', { name: 'Fork test', ...options });
  return {
    sync: payload => request('/api/sync', payload, token),
    member: async () => (await request('/api/board?period=7d')).members[0],
    events: async () => (await request('/api/admin/overview')).integrityEvents.map(e => e.kind),
    token, url, app, db,
  };
}

function fixture(t, product = 'antigravity') {
  const home = mkdtempSync(join(tmpdir(), 'agf-native-forks-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = (name, target = product) => {
    const dir = join(home, '.gemini', target, 'conversations');
    mkdirSync(dir, { recursive: true });
    return join(dir, name + '.db');
  };
  function append(path, numbers) {
    const db = new DatabaseSync(path);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS steps(step_type INTEGER, status INTEGER, metadata BLOB)');
      const insert = db.prepare('INSERT INTO steps VALUES(?, ?, ?)');
      db.exec('BEGIN');
      try {
        for (const n of numbers) insert.run(n === 2 ? 23 : 15, n === 1 ? 5 : 3, step(n));
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    } finally {
      db.close();
    }
  }
  const build = (options = {}) => buildSyncPayload({
    home, now, deviceId: 'fork-device', activeEmailHash: 'a'.repeat(64), refreshPersonalQuota: false, ...options,
  });
  return { home, file, append, build };
}

test('native forks contribute only new turns to hourly usage, replay and the odometer (#34)', async t => {
  for (const product of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
    const { file, append, build } = fixture(t, product);
    const parent = file('z-parent');
    const fork = file('m-child');
    const grandchild = file('a-grandchild');
    append(parent, [1, 2, 3]);
    copyFileSync(parent, fork);
    append(fork, [4, 5]);
    copyFileSync(fork, grandchild);
    append(grandchild, [6, 7]);
    const cold = await build();
    assert.equal(cold.payload.buckets[0].steps, 7, product);
    assert.equal(cold.payload.buckets[0].inputTokens, 7028);
    assert.equal(cold.payload.odometer.allTimeSteps, 7);
    assert.equal(cold.payload.odometer.dbFiles, 3);
    assert.deepEqual(cold.payload.sessionWatermarks.map(s => s.steps).sort(), [2, 2, 3]);
    const digests = [];
    cold.scan.visitCountedSteps((_entry, _session, _file, digest) => digests.push(digest));
    assert.equal(digests.length, 7);
    assert.equal(new Set(digests).size, 7);
    assert.doesNotMatch(JSON.stringify(cold.payload), /z-parent|m-child|a-grandchild|\.db|fingerprints/);
    const warm = await build({ fileCache: cold.scan.nextCache, syncedHashes: cold.nextSyncedHashes });
    assert.equal(warm.scan.cachedDbs, 3);
    assert.deepEqual(warm.payload.buckets, []);
    assert.deepEqual(warm.payload.sessionWatermarks, cold.payload.sessionWatermarks);
    rmSync(parent);
    const survivor = await build({ fileCache: warm.scan.nextCache });
    const [before, after] = [cold, survivor].map(({ payload }) => {
      const { forkCopies, ...billable } = payload.buckets[0];
      return { copies: forkCopies[4], billable };
    });
    assert.deepEqual(after.billable, before.billable);
    assert.deepEqual([before.copies, after.copies], [8, 5]);
    assert.deepEqual(survivor.payload.sessionWatermarks, cold.payload.sessionWatermarks);
    append(fork, [8]);
    const grown = await build({ fileCache: survivor.scan.nextCache });
    const childId = cold.payload.sessionWatermarks.find(s => s.lastTsMs === now - HOUR_MS + 5000).id;
    assert.equal(grown.payload.sessionWatermarks.find(s => s.id === childId).steps, 3);
    assert.equal(grown.payload.odometer.allTimeSteps, 8);
  }
});

test('keep repetitions within a conversation and isolate identical history by account surface', async t => {
  const { file, append, build } = fixture(t);
  for (const product of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
    append(file('original', product), [1, 1, 2]);
    copyFileSync(file('original', product), file('branch', product));
    append(file('branch', product), [3]);
  }
  const { payload, scan } = await build();
  assert.equal(scan.entries.filter(e => e.surface === 'ide').length, 4);
  assert.equal(scan.entries.filter(e => e.surface === 'desktopApp').length, 4);
  assert.equal(scan.entries.filter(e => e.source === 'cli').length, 4);
  assert.deepEqual(payload.buckets.map(b => [b.source, b.steps]), [['cli', 4], ['desktop', 8]]);
  assert.equal(payload.odometer.allTimeSteps, 12);
  // A correction carries only the copied numeric counters, never local step identifiers.
  assert.equal(payload.nativeForks.removedSteps, 9);
  assert.equal(payload.nativeForks.removedTokens, 3 * (3004 + 3 * (4000 + 200000)));
  assert.deepEqual(payload.buckets.map(b => b.forkCopies), [
    [3004, 12000, 600000, 3000, 3],
    [6008, 24000, 1200000, 6000, 6],
  ]);
  assert.ok(Object.values(scan.nextCache).every(r => r.fingerprints.every(fp => !JSON.stringify(payload).includes(fp))));
});

test('an excluded personal fork contributes no correction counters after switching back to the family', async t => {
  const { file, append, build } = fixture(t);
  const expectedEmailHash = 'a'.repeat(64);
  append(file('personal'), [1, 2, 3]);
  copyFileSync(file('personal'), file('copy'));
  const paused = await build({ expectedEmailHash, activeEmailHash: 'b'.repeat(64) });
  assert.equal(paused.payload.nativeForks, undefined);
  assert.deepEqual(paused.payload.buckets, []);
  append(file('copy'), [4]);
  const family = { expectedEmailHash, accountLedger: paused.nextAccountLedger };
  const resumed = await build(family);
  assert.equal(resumed.payload.buckets[0].steps, 1);
  assert.equal(resumed.payload.buckets[0].forkCopies, undefined);
  assert.equal(resumed.payload.nativeForks, undefined);
  append(file('family', 'antigravity-cli'), [5, 6]);
  copyFileSync(file('family', 'antigravity-cli'), file('branch', 'antigravity-cli'));
  const both = await build(family);
  assert.equal(both.payload.nativeForks.removedSteps, 2);
  assert.equal(both.payload.nativeForks.affected, 1);
  assert.equal(both.payload.buckets.find(b => b.forkCopies).source, 'cli');
  const partial = await build({ ...family, sourceFilter: 'cli' });
  assert.equal(partial.payload.nativeForks, undefined);
  assert.equal(partial.payload.odometer, null);
});

async function forkUpgrade(t, product = 'antigravity') {
  const { home, file, append, build } = fixture(t, product);
  append(file('parent'), Array.from({ length: 120 }, (_, n) => n + 1));
  copyFileSync(file('parent'), file('branch'));
  append(file('branch'), [121, 122]);
  const { payload: corrected } = await build({ clientVersion: '0.7.15' });
  // A 0.7.14 client counted both the 120-step parent and the entire 122-step child.
  const old = structuredClone(corrected);
  old.client.version = '0.7.14';
  delete old.nativeForks;
  const b = old.buckets[0];
  delete b.forkCopies;
  Object.assign(b, {
    steps: 242, inputTokens: 242000 + 7260 + 7503, outputTokens: 242 * 4000,
    cacheReadTokens: 242 * 200000, thinkingTokens: 242 * 1000,
  });
  old.odometer.allTimeSteps = 242;
  old.odometer.allTimeTokens = b.inputTokens + b.outputTokens + b.cacheReadTokens;
  const priorFork = old.sessionWatermarks.find(s => s.steps === 2);
  priorFork.steps = 122;
  priorFork.tokens = corrected.odometer.allTimeTokens;
  return { old, corrected, build, home };
}

test('a verified scanner upgrade corrects inflated native usage once without rollback or wipe alarms', async t => {
  for (const product of ['antigravity', 'antigravity-cli']) {
    const { old, corrected } = await forkUpgrade(t, product);
    const service = await board(t);
    await service.sync(old);
    const inflated = await service.member();
    assert.equal(inflated.steps, 242);
    const result = await service.sync(corrected);
    assert.equal(result.integrityBlocked, 0);
    const revised = await service.member();
    assert.equal(revised.steps, 122);
    assert.equal(revised.usedTokens, corrected.odometer.allTimeTokens);
    assert.ok(revised.usedUsd < inflated.usedUsd);
    assert.equal((await service.sync(corrected)).integrityBlocked, 0);
    assert.deepEqual(await service.events(), []);
  }
});

test('missing files, downgrade history and unsupported copy counts cannot lower totals or hide integrity events', async t => {
  const { old, corrected } = await forkUpgrade(t);
  for (const scenario of ['file-loss', 'downgrade', 'legacy-client', 'wrong-model', 'unknown-source', 'short-copy', 'missing-proof', 'no-forks', 'partial']) {
    const service = await board(t);
    await service.sync(old);
    const data = structuredClone(corrected);
    if (scenario === 'file-loss') data.odometer.dbFiles = 1;
    if (scenario === 'downgrade') await service.sync({ ...old, client: { ...old.client, version: '0.7.12' } });
    if (scenario === 'legacy-client') data.client.version = old.client.version;
    if (scenario === 'wrong-model') data.buckets[0].model = 'Gemini 4 Hydrogen';
    if (scenario === 'unknown-source') data.buckets[0].source = 'invalid';
    if (scenario === 'short-copy') data.buckets[0].forkCopies[0]--;
    if (scenario === 'missing-proof') delete data.buckets[0].forkCopies;
    if (scenario === 'no-forks') data.nativeForks = { removedSteps: 0, removedTokens: 0, affected: 0, complete: true };
    if (scenario === 'partial') data.incompleteSync = true;
    await service.sync(data);
    assert.ok((await service.member()).steps >= 242, scenario);
    assert.ok((await service.events()).includes('odometer.shrink'), scenario);
    if (scenario === 'partial') continue;
    await service.sync(corrected);
    assert.ok((await service.member()).steps >= 242, scenario + ' followed by a replay');
  }
});

test('two different hours cannot both spend the same reported copy counters', async t => {
  const { old, corrected } = await forkUpgrade(t);
  const service = await board(t);
  for (const data of [old, corrected]) {
    data.buckets.push({ ...data.buckets[0], hourMs: now - 2 * HOUR_MS });
    data.odometer.allTimeSteps *= 2;
    data.odometer.allTimeTokens *= 2;
  }
  await service.sync(old);
  // Other legitimate activity may now cover the previous odometer on its own.
  corrected.odometer = old.odometer;
  corrected.nativeForks.affected = 2;
  await service.sync(corrected);
  assert.equal((await service.member()).steps, 484);
});

test('new shorter turns can replace the copied step count while tokens still need correction', async t => {
  const { old, corrected } = await forkUpgrade(t);
  const service = await board(t);
  await service.sync(old);
  const bucket = corrected.buckets[0];
  bucket.steps += 120;
  bucket.inputTokens += 1200;
  bucket.outputTokens += 120;
  corrected.odometer.allTimeSteps += 120;
  corrected.odometer.allTimeTokens += 1320;
  const branch = corrected.sessionWatermarks.find(s => s.steps === 2);
  branch.steps += 120;
  branch.tokens += 1320;
  await service.sync(corrected);
  assert.equal((await service.member()).usedTokens, corrected.odometer.allTimeTokens);
  assert.deepEqual(await service.events(), []);
});

test('a later high-water mark is protected even when the first correction is replayed', async t => {
  const { old, corrected } = await forkUpgrade(t);
  const service = await board(t);
  await service.sync(old);
  await service.sync(corrected);
  assert.equal((await service.member()).steps, 122);
  await service.sync({ ...old, client: corrected.client });
  await service.sync(corrected);
  assert.equal((await service.member()).steps, 242);
  assert.ok((await service.events()).includes('odometer.shrink'));
});

test('a scan that races a newer sync cannot lower the newer odometer or bucket', async t => {
  const { old, corrected } = await forkUpgrade(t);
  const { sync, member, db } = await board(t);
  await sync(old);
  const newer = structuredClone(old);
  newer.buckets[0].steps++;
  newer.odometer.allTimeSteps++;
  const batch = db.batch;
  db.batch = async statements => {
    db.batch = batch;
    await sync(newer);
    return batch(statements);
  };
  await sync(corrected);
  assert.equal((await member()).steps, 243);
  assert.equal((await db.get('SELECT max_all_time_steps FROM device_odometers')).max_all_time_steps, 243);
});

test('a newly upgraded board asks for forked hours already acknowledged by an older board', async t => {
  const { old, corrected, build } = await forkUpgrade(t);
  const service = await board(t);
  await service.sync(old);
  const latest = await build({ clientVersion: corrected.client.version });
  const syncedHashes = latest.nextSyncedHashes;
  const delta = await build({ syncedHashes, clientVersion: corrected.client.version });
  assert.deepEqual(delta.payload.buckets, []);
  const result = await service.sync(delta.payload);
  assert.equal(result.resendNativeForks, true);
  assert.equal((await service.member()).steps, 242);
  assert.deepEqual(await service.events(), []);
  const retry = await build({ syncedHashes, clientVersion: corrected.client.version, resendNativeForks: result.resendNativeForks });
  assert.equal(retry.payload.buckets.length, 1);
  assert.equal((await service.sync(retry.payload)).integrityBlocked, 0);
  assert.equal((await service.member()).steps, 122);
  assert.equal((await service.sync(delta.payload)).resendNativeForks, undefined);
  assert.deepEqual(await service.events(), []);
});

test('a native correction in the first of two batches survives interruption without re-opening that hour', async t => {
  const { old, corrected } = await forkUpgrade(t);
  const service = await board(t);
  await service.sync(old);
  const other = Array.from({ length: 1000 }, (_, i) => ({
    hourMs: now - (200 + i) * HOUR_MS, model: 'Gemini 4 Neon', source: 'cli',
    inputTokens: 1500, outputTokens: 300, steps: 1,
  }));
  const payload = {
    ...corrected,
    odometer: { ...corrected.odometer, allTimeSteps: 1122, allTimeTokens: corrected.odometer.allTimeTokens + 1800000 },
    buckets: [...corrected.buckets, ...other],
  };
  const send = stopEarly => pushSyncPayload({
    ...service, payload,
    fetchFn: async (url, init) => {
      if (stopEarly && !JSON.parse(init.body).incompleteSync) throw Error('connection lost');
      return service.app(new Request(url, init));
    },
  });
  await assert.rejects(send(true), /connection lost/);
  assert.equal((await service.member()).steps, 122);
  assert.equal((await send(false)).integrityBlocked, 0);
  assert.deepEqual(await service.events(), []);
  const deleted = structuredClone(corrected);
  deleted.odometer.dbFiles = 1;
  await service.sync(deleted);
  assert.ok((await service.events()).includes('odometer.shrink'));
});

test('an offline pre-upgrade retry cannot put the duplicated parent back into the corrected hour', async t => {
  const { old, corrected, build, home } = await forkUpgrade(t);
  const service = await board(t);
  const cfg = { url: service.url, token: service.token, memberId: 'member' };
  await service.sync(old);
  await assert.rejects(pushClientSync({
    cfg, home, payload: old, nextSyncedHashes: {},
    fetchFn: async () => { throw Error('offline'); },
  }), /offline/);
  const fresh = await build({ clientVersion: corrected.client.version });
  await pushClientSync({
    ...fresh, cfg, home,
    fetchFn: (url, init) => service.app(new Request(url, init)),
  });
  assert.equal((await service.member()).steps, 122);
  assert.deepEqual(await service.events(), []);
});

test('a fork made offline cannot inflate a previously acknowledged unchanged hour on upgrade', async t => {
  const { old, corrected, build, home } = await forkUpgrade(t);
  const service = await board(t);
  const cfg = { url: service.url, token: service.token, memberId: 'member' };
  const original = structuredClone(corrected);
  delete original.nativeForks;
  delete original.buckets[0].forkCopies;
  original.client = old.client;
  original.odometer.dbFiles = 1;
  await service.sync(original);
  await assert.rejects(pushClientSync({
    cfg, home, payload: old, nextSyncedHashes: {},
    fetchFn: async () => { throw Error('offline'); },
  }), /offline/);
  const { nextSyncedHashes } = await build();
  const fresh = await build({ syncedHashes: nextSyncedHashes, clientVersion: corrected.client.version });
  assert.deepEqual(fresh.payload.buckets, []);
  await pushClientSync({
    ...fresh, cfg, home,
    fetchFn: (url, init) => service.app(new Request(url, init)),
  });
  assert.equal((await service.member()).steps, 122);
  assert.deepEqual(await service.events(), []);
});
