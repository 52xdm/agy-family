import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { clientConfigDir, joinFamilyBoard, readClientMemberships } from '../packages/cli/src/client-state.mjs';
import {
  findMatchingHostEntries,
  readHostsRegistry,
  removeHostEntry,
  resolveHostEntry,
  resolveHostStateDir,
  upsertHostEntry,
} from '../packages/cli/src/host.mjs';
import { handlePreInvocation, handleStop, installAntigravityIntegration } from '../packages/cli/src/hook.mjs';
import {
  encodeInviteUri,
  extractLocalSubscriptionQuota,
  hashEmailSha256,
  ingestStatusLineQuotaPayload,
  isMasterBindingAmbiguous,
  listQuotaProfiles,
  masterConfigPath,
  readMasterRegistry,
  renameFileAtomic,
  resolveEffectiveMasterBindings,
  resolveMasterConfigForBoard,
  upsertMasterConfig,
  withQuotaProfileLock,
  withSqliteFileLock,
} from '../packages/core/src/index.mjs';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
const EMAIL_X = 'master-x@example.test';
const EMAIL_Y = 'master-y@example.test';
const HASH_X = hashEmailSha256(EMAIL_X);
const HASH_Y = hashEmailSha256(EMAIL_Y);

function makeTempHome(t, prefix = 'agf-port-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(clientConfigDir(home), { recursive: true });
  return home;
}

async function runCli(home, args) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GEMINI_HOME: join(home, '.gemini'),
    AGY_BIN: join(home, '.gemini', 'bin', 'nonexistent-agy'),
  };
  try {
    const res = await execFileAsync(process.execPath, [CLI, ...args], { env, timeout: 15_000 });
    return { ok: true, code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    return { ok: false, code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('multi-master portable: quota URL validation, replacedHashes, effective bindings, and unfrozen v1 ambiguity', (t) => {
  const home = makeTempHome(t, 'agf-port-q-');
  const hosts = [{ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }];

  // Invalid URL in upsertMasterConfig must throw instead of stripping to unscoped
  assert.throws(() => upsertMasterConfig({ url: 'https://board-y.example/?tab=1', emailHash: HASH_Y }, { home, hosts }));
  assert.throws(() => upsertMasterConfig({ url: 'https://board-y.example/#admin', emailHash: HASH_Y }, { home, hosts }));
  assert.equal(existsSync(masterConfigPath(home)), false);

  // Corrupted master.json entry with query URL must NOT be silently stripped to unscoped
  writeFileSync(
    masterConfigPath(home),
    JSON.stringify({ version: 2, activeKey: '', bindings: [{ url: 'https://bad.example/?x=1', emailHash: HASH_Y }] }),
  );
  assert.equal(readMasterRegistry({ home }).bindings.length, 0);

  // Non-empty invalid URL must never fall through to implicit-single
  writeFileSync(masterConfigPath(home), JSON.stringify({ emailHash: HASH_X, boundAt: 1000 }));
  assert.equal(resolveMasterConfigForBoard({ home, url: 'https://other.example/?tab=1', hosts }).status, 'unbound');
  assert.equal(resolveMasterConfigForBoard({ home, url: 'not-a-url', hosts }).status, 'unbound');
  assert.equal(resolveMasterConfigForBoard({ home, url: 'https://board-x.example', hosts }).status, 'implicit-single');

  // resolveEffectiveMasterBindings materializes only single-host implicit-single, never 2-host or 0-host
  const eff1 = resolveEffectiveMasterBindings({ home, hosts });
  assert.equal(eff1.length, 1);
  assert.equal(eff1[0].url, 'https://board-x.example');
  assert.equal(eff1[0].hostId, 'board-x');
  assert.equal(resolveEffectiveMasterBindings({ home, hosts: [] })[0].url, undefined);
  const twoHosts = [...hosts, { id: 'board-y', url: 'https://board-y.example', adminKey: 'k-y' }];
  assert.equal(resolveEffectiveMasterBindings({ home, hosts: twoHosts })[0].url, undefined);

  // Replacing binding returns replacedHashes for unreferenced cleanup
  const up1 = upsertMasterConfig({ url: 'https://board-x.example', hostId: 'board-x', emailHash: HASH_X }, { home, hosts });
  assert.deepEqual(up1.replacedHashes, []);
  const up2 = upsertMasterConfig({ url: 'https://board-x.example', hostId: 'board-x', emailHash: HASH_Y }, { home, hosts });
  assert.deepEqual(up2.replacedHashes, [HASH_X]);

  // Unfrozen v1 with 2 saved hosts must be treated as ambiguous by ingest/extract
  const home2 = makeTempHome(t, 'agf-port-amb-');
  upsertHostEntry({ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }, { home: home2 });
  upsertHostEntry({ id: 'board-y', url: 'https://board-y.example', adminKey: 'k-y' }, { home: home2 });
  writeFileSync(masterConfigPath(home2), JSON.stringify({ emailHash: HASH_X, boundAt: 1000 }));
  const ing = ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.5 } } }, { home: home2 });
  assert.equal(ing.matchedMaster, false);
  const ext = extractLocalSubscriptionQuota({ home: home2, expectedEmailHash: HASH_X });
  assert.equal(ext.isMasterExplicit, false);
});

test('multi-master portable: host URL validation, metadata reset, same-URL rename, and boardTitle exact match', (t) => {
  const home = makeTempHome(t, 'agf-port-h-');
  assert.throws(() => upsertHostEntry({ id: 'bad', url: 'https://board.example/?tab=1', adminKey: 'k' }, { home }));
  assert.throws(() => upsertHostEntry({ id: 'bad', url: 'https://board.example/#frag', adminKey: 'k' }, { home }));

  // Force repointing alias to new URL must NOT inherit old board metadata
  upsertHostEntry(
    { id: 'family', url: 'https://old.example', adminKey: 'k1', provider: 'cloudflare', databaseId: 'db-old', boardTitle: 'Old' },
    { home },
  );
  upsertHostEntry(
    { id: 'family', url: 'https://new.example', adminKey: 'k2', provider: 'self-hosted', boardTitle: 'New' },
    { home },
  );
  const repointed = readHostsRegistry({ home }).hosts[0];
  assert.equal(repointed.url, 'https://new.example');
  assert.equal(repointed.provider, 'self-hosted');
  assert.equal(repointed.databaseId, undefined);
  assert.equal(repointed.boardTitle, 'New');

  // Same-URL rename updates master.json hostId, removes old state dir, and updates active when setActive: false
  upsertMasterConfig({ url: 'https://new.example', hostId: 'family', emailHash: HASH_X }, { home, hosts: readHostsRegistry({ home }).hosts });
  const oldDir = resolveHostStateDir(home, repointed);
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, 'last-master-push.json'), '{"ts":1}');
  upsertHostEntry({ id: 'family-renamed', url: 'https://new.example', adminKey: 'k2', boardTitle: 'New' }, { home, setActive: false });
  const regAfter = readHostsRegistry({ home });
  assert.equal(regAfter.active, 'family-renamed');
  assert.equal(readMasterRegistry({ home }).bindings[0].hostId, 'family-renamed');
  assert.equal(existsSync(oldDir), false);

  // resolveHostEntry exact boardTitle matches findMatchingHostEntries
  upsertHostEntry({ id: 'other', url: 'https://other.example', adminKey: 'k3', boardTitle: 'New Extended' }, { home });
  assert.equal(findMatchingHostEntries('New', { home }).length, 1);
  assert.equal(resolveHostEntry('New', { home })?.id, 'family-renamed');
});

test('multi-master portable: renameFileAtomic retries transient win32 EPERM/EBUSY (simulated) and withSqliteFileLock fails closed on BUSY', (t) => {
  const sleeps = [];
  let attempts = 0;
  renameFileAtomic('a', 'b', {
    platform: 'win32',
    baseDelayMs: 10,
    sleepFn: (ms) => sleeps.push(ms),
    renameFn: () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('locked');
        err.code = attempts === 1 ? 'EPERM' : 'EBUSY';
        throw err;
      }
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [10, 20]);

  // Non-retryable error fails immediately; non-win32 EPERM does not retry
  let enoentTries = 0;
  assert.throws(() =>
    renameFileAtomic('a', 'b', {
      platform: 'win32',
      sleepFn: () => {},
      renameFn: () => {
        enoentTries += 1;
        const err = new Error('missing');
        err.code = 'ENOENT';
        throw err;
      },
    }),
  );
  assert.equal(enoentTries, 1);

  let posixTries = 0;
  assert.throws(() =>
    renameFileAtomic('a', 'b', {
      platform: 'linux',
      sleepFn: () => {},
      renameFn: () => {
        posixTries += 1;
        const err = new Error('eperm');
        err.code = 'EPERM';
        throw err;
      },
    }),
  );
  assert.equal(posixTries, 1);

  // withSqliteFileLock throws SQLITE_BUSY instead of running callback unlocked
  const home = makeTempHome(t, 'agf-port-lock-');
  const lockPath = join(clientConfigDir(home), 'client-config.lock.db');
  const holder = new DatabaseSync(lockPath);
  holder.exec('BEGIN IMMEDIATE;');
  let ran = false;
  try {
    assert.throws(() => withSqliteFileLock(lockPath, () => { ran = true; }, { busyTimeoutMs: 120, busyRetries: 1, retryDelayMs: 30 }));
    assert.equal(ran, false);
  } finally {
    holder.close();
  }
});

test('multi-master portable: handleStop batches multiple due unjoined boards into one sequential spawn and /family ls reports unfrozen v1', async (t) => {
  const home = makeTempHome(t, 'agf-port-stop-');
  installAntigravityIntegration({ home, cliPath: CLI });
  upsertHostEntry({ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }, { home });
  upsertHostEntry({ id: 'board-y', url: 'https://board-y.example', adminKey: 'k-y' }, { home });
  const hosts = readHostsRegistry({ home }).hosts;
  upsertMasterConfig({ url: 'https://board-x.example', hostId: 'board-x', emailHash: HASH_X }, { home, hosts });
  upsertMasterConfig({ url: 'https://board-y.example', hostId: 'board-y', emailHash: HASH_Y }, { home, hosts });

  const calls = [];
  handleStop({
    home,
    cliPath: CLI,
    spawnFn: (_exe, args) => {
      calls.push(args);
      return { on() {}, unref() {} };
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    CLI,
    'master',
    'sync',
    '--url',
    'https://board-x.example',
    '--url',
    'https://board-y.example',
    '--quiet',
    '--after-turn',
  ]);

  // /family ls reports unfrozen v1 with 2 hosts as 待确认
  const homeLs = makeTempHome(t, 'agf-port-ls-');
  upsertHostEntry({ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }, { home: homeLs });
  upsertHostEntry({ id: 'board-y', url: 'https://board-y.example', adminKey: 'k-y' }, { home: homeLs });
  writeFileSync(masterConfigPath(homeLs), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
  const resp = await handlePreInvocation({ invocationNum: 0, lastUserInput: '/family ls' }, { home: homeLs, cliPath: CLI });
  assert.match(JSON.stringify(resp || {}), /待确认/);
});

test('multi-master portable: CLI rejects invalid URLs, respects host unlink --group, and guards master unlink/sync flags', async (t) => {
  const home = makeTempHome(t, 'agf-port-cli-');
  upsertHostEntry({ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }, { home });

  // Invalid query/hash URLs rejected without modifying files
  const badBind = await runCli(home, ['master', 'bind', '--url', 'https://board-y.example/?tab=1', '--admin-key', 'k-y', '--email', EMAIL_Y, '--no-hook']);
  assert.equal(badBind.ok, false);
  assert.equal(existsSync(masterConfigPath(home)), false);

  const badLink = await runCli(home, ['host', 'link', '--url', 'https://board-y.example/?tab=1', '--admin-key', 'k-y']);
  assert.equal(badLink.ok, false);
  assert.equal(readHostsRegistry({ home }).hosts.length, 1);

  writeFileSync(masterConfigPath(home), JSON.stringify({ emailHash: HASH_X, boundAt: 1000 }));
  const badUnlink = await runCli(home, ['master', 'unlink', '--url', 'https://board-x.example/other#admin']);
  assert.equal(badUnlink.ok, false);
  assert.equal(existsSync(masterConfigPath(home)), true);

  // Stray positional, missing value, and mutually exclusive flags rejected
  for (const args of [
    ['master', 'unlink', 'board-other'],
    ['master', 'unlink', '--group'],
    ['master', 'unlink', '--group', 'board-x', '--all'],
    ['master', 'unlink', '--group', 'board-x', '--legacy'],
    ['master', 'sync', '--group', 'board-x', '--all', '--no-probe'],
    ['host', 'unlink', '--group'],
    ['host', 'unlink', '--unknown'],
  ]) {
    const r = await runCli(home, args);
    assert.equal(r.ok, false, `expected failure for ${args.join(' ')}`);
  }

  // host unlink --group board-x removes board-x, NOT active board-y
  upsertHostEntry({ id: 'board-y', url: 'https://board-y.example', adminKey: 'k-y' }, { home });
  const hu = await runCli(home, ['host', 'unlink', '--group', 'board-x']);
  assert.equal(hu.ok, true);
  assert.deepEqual(readHostsRegistry({ home }).hosts.map((h) => h.id), ['board-y']);

  // Single unbound host + unregistered --url binding refuses no-arg master unlink & shows in All Bindings
  const homeU = makeTempHome(t, 'agf-port-unreg-');
  upsertHostEntry({ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }, { home: homeU });
  upsertMasterConfig({ url: 'https://board-z.example', emailHash: HASH_Y }, { home: homeU, hosts: readHostsRegistry({ home: homeU }).hosts });
  const noArg = await runCli(homeU, ['master', 'unlink']);
  assert.equal(noArg.ok, false);
  assert.equal(readMasterRegistry({ home: homeU }).bindings.length, 1);
  const st = await runCli(homeU, ['master', 'status', '--no-probe']);
  assert.match(st.stdout, /All Bindings/);
  assert.match(st.stdout, /board-z\.example/);

  // Explicit --url --quiet (without --after-turn or --no-probe) returns non-zero on unbound board
  const sq = await runCli(homeU, ['master', 'sync', '--url', 'https://board-x.example', '--quiet']);
  assert.equal(sq.ok, false);
  const sqBg = await runCli(homeU, ['master', 'sync', '--url', 'https://board-x.example', '--quiet', '--no-probe']);
  assert.equal(sqBg.ok, true);

  // Conflicting --group/--host, repeated --group, blank positional, boolean=false, --groupp, extra positional on sync
  for (const args of [
    ['master', 'unlink', '--group', 'board-x', '--host', 'board-y'],
    ['master', 'unlink', '--host', 'board-y', '--group', 'board-x'],
    ['master', 'unlink', '--group', 'board-x', '--group', 'board-y'],
    ['master', 'unlink', '--all=false'],
    ['master', 'unlink', '--legacy=false'],
    ['master', 'sync', 'board-x', '--no-probe'],
    ['master', 'sync', '--groupp', 'board-x', '--no-probe'],
    ['host', 'unlink', ''],
    ['host', 'unlink', '   '],
    ['host', 'unlink', '--group', 'board-x', '--host', 'board-y'],
    ['master', 'unknown-sub'],
  ]) {
    const r = await runCli(homeU, args);
    assert.equal(r.ok, false, `expected failure for ${JSON.stringify(args)}`);
  }

  // Explicit whitespace/empty url in v2 master.json and unconfirmed no-host v2 are NOT treated as implicit-single
  const homeV2 = makeTempHome(t, 'agf-port-v2bad-');
  const hV2 = [{ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }];
  upsertHostEntry(hV2[0], { home: homeV2 });
  for (const badUrl of ['   ', '', 'https://board-x.example/?tab=1', 'not-a-url']) {
    writeFileSync(masterConfigPath(homeV2), JSON.stringify({ version: 2, bindings: [{ emailHash: HASH_Y, url: badUrl }] }));
    assert.equal(readMasterRegistry({ home: homeV2 }).bindings.length, 0);
  }
  writeFileSync(masterConfigPath(homeV2), JSON.stringify({ version: 2, bindings: [{ emailHash: HASH_Y, unscopedOrigin: 'no-host' }] }));
  assert.equal(resolveMasterConfigForBoard({ home: homeV2, url: 'https://board-x.example', hosts: hV2 }).status, 'ambiguous-legacy');
  const syncNoHost = await runCli(homeV2, ['master', 'sync', '--no-probe']);
  assert.equal(syncNoHost.ok, false);
  // Explicit confirmation via master unlink --legacy succeeds
  const clearNoHost = await runCli(homeV2, ['master', 'unlink', '--legacy']);
  assert.equal(clearNoHost.ok, true);
  assert.equal(existsSync(masterConfigPath(homeV2)), false);

  // Independent concurrent async callers on withSqliteFileLock serialize instead of interleaving
  const homeAsync = makeTempHome(t, 'agf-port-async-');
  const lockFile = join(homeAsync, 'mutex.db');
  const events = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const p = withSqliteFileLock(lockFile, async () => { events.push('first'); await gate; events.push('done'); });
  const q = withSqliteFileLock(lockFile, () => { events.push('second'); });
  release();
  await Promise.all([p, q]);
  assert.deepEqual(events, ['first', 'done', 'second']);
});

test('portable: parsed flags, no-host unlink guard, silentBg validation, late-context lock, and symlink check', async (t) => {
  // 1) no-arg master unlink protects unconfirmed preview v2 no-host entry when a host exists
  const home = makeTempHome(t, 'agf-port-r10-');
  upsertHostEntry({ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }, { home });
  upsertHostEntry({ id: 'board-y', url: 'https://board-y.example', adminKey: 'k-y' }, { home });
  writeFileSync(masterConfigPath(home), JSON.stringify({ version: 2, bindings: [{ emailHash: HASH_Y, unscopedOrigin: 'no-host' }] }));
  const noArgSingle = await runCli(home, ['master', 'unlink']);
  assert.equal(noArgSingle.ok, false);
  assert.equal(readMasterRegistry({ home }).bindings.length, 1);

  const homeOne = makeTempHome(t, 'agf-port-r10-one-');
  upsertHostEntry({ id: 'board-x', url: 'https://board-x.example', adminKey: 'k-x' }, { home: homeOne });
  writeFileSync(masterConfigPath(homeOne), JSON.stringify({ version: 2, bindings: [{ emailHash: HASH_Y, unscopedOrigin: 'no-host' }] }));
  const noArgOne = await runCli(homeOne, ['master', 'unlink']);
  assert.equal(noArgOne.ok, false);
  assert.equal(readMasterRegistry({ home: homeOne }).bindings.length, 1);
  const explicitLeg = await runCli(homeOne, ['master', 'unlink', '--legacy']);
  assert.equal(explicitLeg.ok, true);
  assert.equal(existsSync(masterConfigPath(homeOne)), false);

  // 2) master sync --quiet --no-probe does not swallow flag typos or invalid URLs
  for (const args of [
    ['master', 'sync', '--quiet', '--no-probe', '--groupp', 'board-x'],
    ['master', 'sync', '--quiet', '--after-turn', '--url', 'https://board-x.example/?tab=1'],
  ]) {
    const r = await runCli(home, args);
    assert.equal(r.ok, false, `expected failure for ${JSON.stringify(args)}`);
  }

  // 3) host link consumes option values once and rejects ambiguous short-flag values, duplicate --name, and stray positionals
  for (const extra of [
    ['--title', '-f'],
    ['--title=-f'],
    ['--title', '--force'],
    ['--name', 'board-x', '--force'],
    ['stray-positional'],
  ]) {
    const r = await runCli(home, ['host', 'link', '--name', 'board-y', '--url', 'https://board-z.example', '--admin-key', 'k-z', ...extra]);
    assert.equal(r.ok, false, `expected failure for host link ${JSON.stringify(extra)}`);
    const by = readHostsRegistry({ home }).hosts.find((h) => h.id === 'board-y');
    assert.equal(by?.url, 'https://board-y.example');
  }
  const okForce = await runCli(home, ['host', 'link', '--name', 'board-y', '--url', 'https://board-z.example', '--admin-key', 'k-z', '--title=-f', '--force']);
  assert.equal(okForce.ok, true);
  const byAfter = readHostsRegistry({ home }).hosts.find((h) => h.id === 'board-y');
  assert.equal(byAfter?.url, 'https://board-z.example');
  assert.equal(byAfter?.boardTitle, '-f');

  // 4) late async continuation inherited from a released lock context cannot bypass a live external lock
  const lockFile = join(home, 'late.db');
  let release;
  const gate = new Promise((r) => { release = r; });
  let later;
  let ran = false;
  withSqliteFileLock(lockFile, () => {
    later = gate.then(() => withSqliteFileLock(lockFile, () => { ran = true; }, { busyTimeoutMs: 100, busyRetries: 0 }));
  });
  const ext = new DatabaseSync(lockFile);
  try {
    ext.exec('BEGIN IMMEDIATE;');
    release();
    await assert.rejects(later, /database is locked/i);
  } finally {
    ext.close();
  }
  assert.equal(ran, false);

  // 5) withQuotaProfileLock preserves symlink guard (POSIX)
  if (process.platform !== 'win32') {
    const symHome = makeTempHome(t, 'agf-port-r10-sym-');
    const cfgDir = clientConfigDir(symHome);
    mkdirSync(cfgDir, { recursive: true });
    symlinkSync(join(symHome, 'target.db'), join(cfgDir, 'quota-profiles.lock.db'));
    assert.throws(() => withQuotaProfileLock(symHome, () => {}), /Unsafe quota profile lock/i);
  }
});

test('portable round-2 hardening: duplicate boardTitle ambiguity, unscoped whitelist, sole-host no-host freeze, lock path canonicalization, and join Branch-1 auth prune', async (t) => {
  // 1) Duplicate boardTitle must never silently pick host[0]; exact id beats boardTitle on earlier host.
  const home = makeTempHome(t, 'agf-port-r2-');
  upsertHostEntry({ id: 'board-a', url: 'https://a.example', adminKey: 'k-a', boardTitle: 'Antigravity 家庭组' }, { home });
  upsertHostEntry({ id: 'board-b', url: 'https://b.example', adminKey: 'k-b', boardTitle: 'Antigravity 家庭组' }, { home });
  assert.equal(resolveHostEntry('Antigravity 家庭组', { home }), null);
  assert.equal(findMatchingHostEntries('Antigravity 家庭组', { home }).length, 2);
  const ambUnlink = await runCli(home, ['host', 'unlink', '--group', 'Antigravity 家庭组']);
  assert.equal(ambUnlink.ok, false);
  assert.equal(readHostsRegistry({ home }).hosts.length, 2);

  upsertHostEntry({ id: 'unique-id', url: 'https://c.example', adminKey: 'k-c', boardTitle: 'Other' }, { home });
  upsertHostEntry({ id: 'board-a', url: 'https://a.example', adminKey: 'k-a', boardTitle: 'unique-id' }, { home });
  assert.equal(resolveHostEntry('unique-id', { home })?.id, 'unique-id');

  // 2) isMasterBindingAmbiguous matches resolveMasterConfigForBoard whitelist when unscopedOrigin is omitted,
  //    and sole-host unlink / force-repoint freezes & preserves unconfirmed preview `no-host` entries.
  assert.equal(isMasterBindingAmbiguous({ emailHash: HASH_X }, 1), true);
  assert.equal(isMasterBindingAmbiguous({ emailHash: HASH_X, unscopedOrigin: 'legacy' }, 1), false);
  assert.equal(isMasterBindingAmbiguous({ emailHash: HASH_X, unscopedOrigin: 'no-host-verified' }, 1), false);

  const homeUnlink = makeTempHome(t, 'agf-port-r2-nh-');
  upsertHostEntry({ id: 'sole', url: 'https://sole.example', adminKey: 'k-s' }, { home: homeUnlink });
  writeFileSync(masterConfigPath(homeUnlink), JSON.stringify({ version: 2, bindings: [{ emailHash: HASH_Y, unscopedOrigin: 'no-host' }] }));
  const rmRes = removeHostEntry('sole', { home: homeUnlink });
  assert.equal(rmRes.masterSync?.removed, null);
  assert.equal(rmRes.masterSync?.markedAmbiguous?.ambiguous, true);
  assert.equal(readMasterRegistry({ home: homeUnlink }).bindings[0]?.ambiguous, true);

  const homeRepoint = makeTempHome(t, 'agf-port-r2-rp-');
  upsertHostEntry({ id: 'sole', url: 'https://sole.example', adminKey: 'k-s' }, { home: homeRepoint });
  writeFileSync(masterConfigPath(homeRepoint), JSON.stringify({ version: 2, bindings: [{ emailHash: HASH_Y, unscopedOrigin: 'no-host' }] }));
  const upRes = upsertHostEntry({ id: 'sole', url: 'https://new.example', adminKey: 'k-n' }, { home: homeRepoint });
  assert.equal(upRes.masterSync?.removed, null);
  assert.equal(upRes.masterSync?.markedAmbiguous?.ambiguous, true);
  assert.equal(readMasterRegistry({ home: homeRepoint }).bindings[0]?.ambiguous, true);

  // 3) withSqliteFileLock canonicalizes relative vs absolute lock paths for re-entrancy.
  const absLock = join(home, 'canon.lock.db');
  const relLock = relative(process.cwd(), absLock);
  let nestedRan = false;
  withSqliteFileLock(absLock, () => {
    withSqliteFileLock(relLock, () => {
      nestedRan = true;
    }, { busyTimeoutMs: 100, busyRetries: 0 });
  });
  assert.equal(nestedRan, true);

  // 4) master status rejects unimplemented --json; master sync rejects --admin-key with multiple distinct --url.
  const badJson = await runCli(home, ['master', 'status', '--json', '--no-probe']);
  assert.equal(badJson.ok, false);
  const badMultiKey = await runCli(home, [
    'master', 'sync', '--url', 'https://a.example', '--url', 'https://b.example', '--admin-key', 'k-a', '--no-probe',
  ]);
  assert.equal(badMultiKey.ok, false);
  assert.match(badMultiKey.stderr, /--admin-key/);

  // 5) joinFamilyBoard Branch 1 (same-board replace with --force evicting cross-board seat) prunes departed quota-profiles.
  const homeJoin = makeTempHome(t, 'agf-port-r2-join-');
  const profRoot = join(clientConfigDir(homeJoin), 'quota-profiles');
  const sessDir = join(profRoot, 'session-11111111111111111111111111111111');
  mkdirSync(join(sessDir, '.gemini'), { recursive: true });
  writeFileSync(
    join(profRoot, `${HASH_Y}.json`),
    JSON.stringify({ id: 'session-11111111111111111111111111111111', emailHash: HASH_Y, maskedEmail: 'ma***@example.test', authorizedAt: Date.now() }),
  );
  const stubFetch = (memberId, expectedEmailHash) => async () =>
    new Response(JSON.stringify({ authenticated: true, memberId, memberName: memberId, expectedEmailHash }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  await joinFamilyBoard(
    encodeInviteUri({ url: 'https://a.example', token: 'tok-a1', memberName: 'A' }),
    { home: homeJoin, fetchFn: stubFetch('mem_a', HASH_X) },
  );
  await joinFamilyBoard(
    encodeInviteUri({ url: 'https://b.example', token: 'tok-b1', memberName: 'B' }),
    { home: homeJoin, fetchFn: stubFetch('mem_b', HASH_Y) },
  );
  assert.equal(readClientMemberships(homeJoin).memberships.length, 2);
  assert.deepEqual(listQuotaProfiles({ home: homeJoin }).map((p) => p.emailHash), [HASH_Y]);
  // Re-join Board A with an unbound invite + --force -> Branch 1 evicts Board B and must prune HASH_Y's profile.
  await joinFamilyBoard(
    encodeInviteUri({ url: 'https://a.example', token: 'tok-a2', memberName: 'A' }),
    { home: homeJoin, forceReplace: true, fetchFn: stubFetch('mem_a', '') },
  );
  assert.equal(readClientMemberships(homeJoin).memberships.length, 1);
  assert.deepEqual(listQuotaProfiles({ home: homeJoin }), []);
});
